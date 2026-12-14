from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Literal

import numpy as np
from numpy.typing import NDArray

from models.geometry import BBox

type Embedding = NDArray[np.float32]
type Register = Literal["formal", "informal", "neutral"]


@dataclass(frozen=True, slots=True)
class CharacterProfile:
    id: str
    name: str
    pronouns: str = ""
    register: Register = "neutral"
    embedding: Embedding | None = None


@dataclass(frozen=True, slots=True)
class CharacterDetection:
    page_index: int
    detection_id: str
    bbox: BBox
    embedding: Embedding


@dataclass(frozen=True, slots=True)
class BalloonGeometry:
    id: str
    page_index: int
    bbox: BBox
    tail_point: tuple[int, int] | None = None


@dataclass(frozen=True, slots=True)
class SpeakerAssignment:
    balloon_id: str
    character_id: str
    character_name: str
    pronouns: str
    register: Register
    confidence: float


def _cosine_similarity(a: Embedding, b: Embedding) -> float:
    na = float(np.linalg.norm(a))
    nb = float(np.linalg.norm(b))
    if na <= 1e-8 or nb <= 1e-8:
        return 0.0
    return float(np.dot(a, b) / (na * nb))


def _solve_with_scipy_milp(
    scores: NDArray[np.float64],
    detections: Sequence[CharacterDetection],
) -> dict[str, int]:
    from scipy.optimize import Bounds, LinearConstraint, milp

    num_det, num_prof = scores.shape
    num_vars = num_det * num_prof
    c = -scores.reshape(-1)
    constraints: list[LinearConstraint] = []

    for d_idx in range(num_det):
        row = np.zeros(num_vars, dtype=np.float64)
        row[d_idx * num_prof : (d_idx + 1) * num_prof] = 1.0
        constraints.append(LinearConstraint(row, -np.inf, 1.0))

    by_page: dict[int, list[int]] = {}
    for d_idx, det in enumerate(detections):
        by_page.setdefault(det.page_index, []).append(d_idx)

    for page_dets in by_page.values():
        if len(page_dets) <= 1:
            continue
        for c_idx in range(num_prof):
            row = np.zeros(num_vars, dtype=np.float64)
            for d_idx in page_dets:
                row[d_idx * num_prof + c_idx] = 1.0
            constraints.append(LinearConstraint(row, -np.inf, 1.0))

    res = milp(
        c=c,
        integrality=np.ones(num_vars, dtype=np.int8),
        bounds=Bounds(0.0, 1.0),
        constraints=constraints,
    )
    assigned: dict[str, int] = {}
    if not res.success or res.x is None:
        return assigned
    sol = res.x.reshape((num_det, num_prof))
    for d_idx, det in enumerate(detections):
        c_idx = int(np.argmax(sol[d_idx]))
        if sol[d_idx, c_idx] > 0.5 and scores[d_idx, c_idx] > 0.0:
            assigned[det.detection_id] = c_idx
    return assigned


def _get_legacy_pulp_cbc_solver() -> object | None:
    try:
        import pulp
    except ImportError:
        return None

    solver_cls = getattr(pulp, "PULP_CBC_CMD", None)
    if not callable(solver_cls):
        return None

    solver = solver_cls(msg=False)
    available = getattr(solver, "available", None)
    if not callable(available) or not available():
        return None
    return solver


def _solve_with_pulp(
    scores: NDArray[np.float64],
    detections: Sequence[CharacterDetection],
    *,
    solver: object | None = None,
) -> dict[str, int]:
    import pulp

    if solver is None:
        solver = pulp.PULP_CBC_CMD(msg=False)

    num_det, num_prof = scores.shape
    prob = pulp.LpProblem("speaker_ilp", pulp.LpMaximize)
    x = {
        (d, c): pulp.LpVariable(f"x_{d}_{c}", cat="Binary")
        for d in range(num_det)
        for c in range(num_prof)
    }
    prob += pulp.lpSum(float(scores[d, c]) * x[(d, c)] for d in range(num_det) for c in range(num_prof))

    for d in range(num_det):
        prob += pulp.lpSum(x[(d, c)] for c in range(num_prof)) <= 1

    by_page: dict[int, list[int]] = {}
    for d_idx, det in enumerate(detections):
        by_page.setdefault(det.page_index, []).append(d_idx)

    for page_dets in by_page.values():
        if len(page_dets) <= 1:
            continue
        for c in range(num_prof):
            prob += pulp.lpSum(x[(d, c)] for d in page_dets) <= 1

    prob.solve(solver)
    assigned: dict[str, int] = {}
    for d_idx, det in enumerate(detections):
        for c_idx in range(num_prof):
            val = pulp.value(x[(d_idx, c_idx)])
            if val is not None and val > 0.5 and scores[d_idx, c_idx] > 0.0:
                assigned[det.detection_id] = c_idx
                break
    return assigned


def solve_chapter_character_ilp(
    detections: Sequence[CharacterDetection],
    profiles: Sequence[CharacterProfile],
    *,
    min_similarity: float = 0.35,
) -> dict[str, CharacterProfile]:
    if not detections or not profiles:
        return {}
    num_det = len(detections)
    num_prof = len(profiles)
    scores = np.zeros((num_det, num_prof), dtype=np.float64)

    for d_idx, det in enumerate(detections):
        for c_idx, prof in enumerate(profiles):
            if prof.embedding is None:
                continue
            sim = _cosine_similarity(det.embedding, prof.embedding)
            if sim >= min_similarity:
                scores[d_idx, c_idx] = sim

    pulp_solver = _get_legacy_pulp_cbc_solver()
    if pulp_solver is not None:
        choice = _solve_with_pulp(scores, detections, solver=pulp_solver)
    else:
        choice = _solve_with_scipy_milp(scores, detections)

    return {
        det_id: profiles[prof_idx]
        for det_id, prof_idx in choice.items()
    }


def attribute_balloons_to_speakers(
    balloons: Sequence[BalloonGeometry],
    detections: Sequence[CharacterDetection],
    character_by_detection: dict[str, CharacterProfile],
    *,
    max_distance_px: float = 600.0,
) -> list[SpeakerAssignment]:
    det_by_page: dict[int, list[CharacterDetection]] = {}
    for det in detections:
        if det.detection_id in character_by_detection:
            det_by_page.setdefault(det.page_index, []).append(det)

    assignments: list[SpeakerAssignment] = []
    for balloon in balloons:
        page_dets = det_by_page.get(balloon.page_index, [])
        if not page_dets:
            continue
        if balloon.tail_point is not None:
            anchor_x, anchor_y = float(balloon.tail_point[0]), float(balloon.tail_point[1])
        else:
            anchor_x = 0.5 * (balloon.bbox[0] + balloon.bbox[2])
            anchor_y = 0.5 * (balloon.bbox[1] + balloon.bbox[3])

        best_det: CharacterDetection | None = None
        best_dist = float("inf")
        for det in page_dets:
            cx = 0.5 * (det.bbox[0] + det.bbox[2])
            cy = 0.5 * (det.bbox[1] + det.bbox[3])
            dist = math.hypot(cx - anchor_x, cy - anchor_y)
            if dist < best_dist:
                best_dist = dist
                best_det = det

        if best_det is None or best_dist > max_distance_px:
            continue
        profile = character_by_detection[best_det.detection_id]
        confidence = max(0.1, min(1.0, 1.0 - (best_dist / max(1.0, max_distance_px))))
        assignments.append(
            SpeakerAssignment(
                balloon_id=balloon.id,
                character_id=profile.id,
                character_name=profile.name,
                pronouns=profile.pronouns,
                register=profile.register,
                confidence=round(confidence, 3),
            )
        )
    return assignments
