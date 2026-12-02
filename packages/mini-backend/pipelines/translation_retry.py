from __future__ import annotations

from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from typing import Final, Literal

from core.cancellation import raise_if_cancelled

type RetryMode = Literal[
    "default",
    "temp_up",
    "temp_high",
    "no_history",
    "single_item",
]

TARGETED_RETRY_MODES: Final[tuple[RetryMode, ...]] = (
    "default",
    "temp_up",
    "temp_high",
    "no_history",
    "single_item",
)


@dataclass(frozen=True, slots=True)
class TargetedRetryPolicy:
    mode: RetryMode
    temperature: float
    include_history: bool


def policy_for_retry_mode(mode: RetryMode) -> TargetedRetryPolicy:
    if mode == "temp_up":
        return TargetedRetryPolicy(mode=mode, temperature=0.4, include_history=True)
    if mode == "temp_high":
        return TargetedRetryPolicy(mode=mode, temperature=0.8, include_history=True)
    if mode == "no_history":
        return TargetedRetryPolicy(mode=mode, temperature=0.4, include_history=False)
    if mode == "single_item":
        return TargetedRetryPolicy(mode=mode, temperature=0.6, include_history=False)
    return TargetedRetryPolicy(mode="default", temperature=0.2, include_history=True)


async def translate_with_halving_retry[T](
    regions: Sequence[T],
    translate_batch: Callable[[Sequence[T], TargetedRetryPolicy], Awaitable[dict[str, str]]],
    *,
    id_fn: Callable[[T], str],
    max_halving_rounds: int = 2,
) -> dict[str, str]:
    items = list(regions)
    if not items:
        return {}

    async def _recurse(batch: list[T], depth: int) -> dict[str, str]:
        raise_if_cancelled()
        expected_ids = [id_fn(item) for item in batch]
        if len(batch) == 1:
            rid = expected_ids[0]
            for mode in ("default", "temp_up", "temp_high", "no_history", "single_item"):
                raise_if_cancelled()
                try:
                    res = await translate_batch(batch, policy_for_retry_mode(mode))
                    if str(res.get(rid, "")).strip():
                        return {rid: res[rid]}
                except Exception:  # noqa: BLE001
                    continue
            return {}

        try:
            res = await translate_batch(batch, policy_for_retry_mode("default"))
        except Exception:  # noqa: BLE001
            res = {}

        recovered: dict[str, str] = {
            rid: res[rid]
            for rid in expected_ids
            if rid in res and str(res[rid]).strip()
        }
        missing = [item for item in batch if id_fn(item) not in recovered]
        if not missing:
            return recovered

        if depth >= max_halving_rounds:
            for single in missing:
                recovered.update(await _recurse([single], depth + 1))
            return recovered

        mid = max(1, len(missing) // 2)
        left_res = await _recurse(missing[:mid], depth + 1)
        right_res = await _recurse(missing[mid:], depth + 1)
        recovered.update(left_res)
        recovered.update(right_res)
        return recovered

    return await _recurse(items, 0)
