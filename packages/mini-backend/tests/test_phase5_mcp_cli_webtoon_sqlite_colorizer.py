from __future__ import annotations

import base64
from io import BytesIO
import json
from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient
import numpy as np
from PIL import Image

from cli import (
    EXIT_INPUT_NOT_FOUND,
    EXIT_INVALID_ARGS,
    EXIT_OK,
    EXIT_QA_FAILED,
    run_cli,
)
from models.colorization import ColorizationHistoryBuffer, colorize_inknhue_cielab
from pipelines.virtual_page import (
    SeamBalloon,
    StripPageInput,
    build_virtual_windows,
    compute_virtual_viewport_window,
    map_window_bbox_to_pages,
    stitch_seam_crossing_balloons,
)
from routers.colorization import router as colorization_router
from routers.mcp_server import get_mcp_state, reset_mcp_state
from routers.mcp_server import router as mcp_router
from utils.koma_sqlite_project import (
    KomaSqlitePageInput,
    decode_sparse_tiles_64,
    encode_sparse_tiles_64,
    load_koma_sqlite_project,
    materialize_koma_page,
    save_koma_sqlite_project,
)


def _make_mcp_app(*, enabled: bool = True, secret: str = "test-secret") -> TestClient:
    reset_mcp_state(enabled=enabled)
    app = FastAPI()
    app.state.mcp_session_secret = secret
    app.include_router(mcp_router)
    app.include_router(colorization_router)
    return TestClient(app)


def test_mcp_security_and_nine_tools_contract() -> None:
    disabled_client = _make_mcp_app(enabled=False, secret="sec")
    res_disabled = disabled_client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 1, "method": "initialize"},
        headers={"x-koma-local-session": "sec"},
    )
    assert res_disabled.status_code == 403

    client = _make_mcp_app(enabled=True, secret="sec")
    bad_origin = client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 1, "method": "initialize"},
        headers={"Origin": "https://evil.example", "x-koma-local-session": "sec"},
    )
    assert bad_origin.status_code == 403

    bad_session = client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 1, "method": "initialize"},
        headers={"Origin": "http://127.0.0.1:5173", "x-koma-local-session": "wrong"},
    )
    assert bad_session.status_code == 401

    headers = {"Origin": "http://127.0.0.1:5173", "x-koma-local-session": "sec"}
    init_res = client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 1, "method": "initialize"},
        headers=headers,
    )
    assert init_res.status_code == 200
    assert init_res.json()["result"]["serverInfo"]["name"] == "koma-studio-mcp"

    tools_res = client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
        headers=headers,
    )
    tool_names = [t["name"] for t in tools_res.json()["result"]["tools"]]
    assert len(tool_names) == 9
    assert "koma_view_page" in tool_names and "koma_put_lore" in tool_names

    state = get_mcp_state()
    state.pages["p1"] = {
        "width": 1600,
        "height": 2400,
        "original_image": Image.new("RGB", (1600, 2400), (240, 240, 240)),
        "regions": [{"id": "r1", "recognizedText": "こんにちは", "translatedText": ""}],
    }

    lore_res = client.post(
        "/mcp",
        json={
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {"name": "koma_put_lore", "arguments": {"glossary": {"Ken": "ケン"}, "locked": True}},
        },
        headers=headers,
    )
    assert json.loads(lore_res.json()["result"]["content"][0]["text"])["lore_locked"] is True

    view_res = client.post(
        "/mcp",
        json={
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {"name": "koma_view_page", "arguments": {"page_id": "p1", "layer": "original"}},
        },
        headers=headers,
    )
    view_payload = json.loads(view_res.json()["result"]["content"][0]["text"])
    assert max(view_payload["width"], view_payload["height"]) <= 1280
    raw_jpg = base64.b64decode(view_payload["jpeg_base64"])
    assert raw_jpg[:2] == b"\xff\xd8"

    qa_res = client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "koma_qa_report", "arguments": {}}},
        headers=headers,
    )
    assert json.loads(qa_res.json()["result"]["content"][0]["text"])["issue_count"] == 1

    edit_res = client.post(
        "/mcp",
        json={
            "jsonrpc": "2.0",
            "id": 6,
            "method": "tools/call",
            "params": {
                "name": "koma_edit_regions",
                "arguments": {"page_id": "p1", "regions": [{"id": "r1", "translatedText": "Olá"}]},
            },
        },
        headers=headers,
    )
    assert json.loads(edit_res.json()["result"]["content"][0]["text"])["region_count"] == 1
    undo_res = client.post(
        "/mcp",
        json={
            "jsonrpc": "2.0",
            "id": 7,
            "method": "tools/call",
            "params": {"name": "koma_edit_regions", "arguments": {"page_id": "p1", "undo": True}},
        },
        headers=headers,
    )
    assert json.loads(undo_res.json()["result"]["content"][0]["text"])["undone"] is True


def test_mcp_protocol_notifications_ping_and_config_auth() -> None:
    client = _make_mcp_app(enabled=False, secret="sec")
    bad_origin_cfg = client.get(
        "/mcp/config",
        headers={"Origin": "https://evil.example", "x-koma-local-session": "sec"},
    )
    assert bad_origin_cfg.status_code == 403

    bad_session_cfg = client.get(
        "/mcp/config",
        headers={"Origin": "http://127.0.0.1:5173", "x-koma-local-session": "wrong"},
    )
    assert bad_session_cfg.status_code == 401

    headers = {"Origin": "http://127.0.0.1:5173", "x-koma-local-session": "sec"}
    cfg_get = client.get("/mcp/config", headers=headers)
    assert cfg_get.status_code == 200
    cfg_body = cfg_get.json()
    assert cfg_body["enabled"] is False
    assert set(cfg_body["unimplemented_tools"]) == {"koma_run_stage", "koma_export"}

    cfg_post = client.post("/mcp/config", json={"enabled": True}, headers=headers)
    assert cfg_post.status_code == 200
    assert cfg_post.json() == {"enabled": True}

    notif_res = client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "method": "notifications/initialized"},
        headers=headers,
    )
    assert notif_res.status_code == 202
    assert notif_res.content == b""

    ping_res = client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 99, "method": "ping"},
        headers=headers,
    )
    assert ping_res.status_code == 200
    assert ping_res.json() == {"jsonrpc": "2.0", "id": 99, "result": {}}


def test_mcp_unimplemented_stage_and_export_fail_closed() -> None:
    client = _make_mcp_app(enabled=True, secret="sec")
    headers = {"Origin": "http://127.0.0.1:5173", "x-koma-local-session": "sec"}
    state = get_mcp_state()

    stage_res = client.post(
        "/mcp",
        json={
            "jsonrpc": "2.0",
            "id": 10,
            "method": "tools/call",
            "params": {
                "name": "koma_run_stage",
                "arguments": {"stage": "ingest", "urls": ["https://example.invalid/a.png"]},
            },
        },
        headers=headers,
    )
    assert stage_res.status_code == 200
    stage_result = stage_res.json()["result"]
    assert stage_result["isError"] is True
    stage_payload = json.loads(stage_result["content"][0]["text"])
    assert stage_payload["code"] == "NOT_IMPLEMENTED"
    assert "koma_run_stage" in stage_payload["error"]
    assert len(state.jobs) == 0
    assert len(state.pages) == 0

    export_res = client.post(
        "/mcp",
        json={
            "jsonrpc": "2.0",
            "id": 11,
            "method": "tools/call",
            "params": {"name": "koma_export", "arguments": {"format": "json"}},
        },
        headers=headers,
    )
    assert export_res.status_code == 200
    export_result = export_res.json()["result"]
    assert export_result["isError"] is True
    export_payload = json.loads(export_result["content"][0]["text"])
    assert export_payload["code"] == "NOT_IMPLEMENTED"
    assert "koma_export" in export_payload["error"]

    unknown_job = client.post(
        "/mcp",
        json={
            "jsonrpc": "2.0",
            "id": 12,
            "method": "tools/call",
            "params": {"name": "koma_job_status", "arguments": {"job_id": "job-missing"}},
        },
        headers=headers,
    )
    assert unknown_job.status_code == 200
    assert unknown_job.json()["error"]["code"] == -32602


def test_mcp_qa_report_uses_real_translation_qa_evaluators() -> None:
    client = _make_mcp_app(enabled=True, secret="sec")
    headers = {"Origin": "http://127.0.0.1:5173", "x-koma-local-session": "sec"}
    state = get_mcp_state()
    state.glossary["Sensei"] = "Master"
    state.pages["p1"] = {
        "width": 800,
        "height": 1200,
        "regions": [
            {"id": "r1", "recognizedText": "Sensei goes?", "translatedText": "He leaves without title"},
            {"id": "r2", "recognizedText": "大丈夫だよ", "translatedText": "Great great great"},
            {"id": "r3", "recognizedText": "太郎さん", "translatedText": "Taro"},
        ],
    }
    state.pages["p2"] = {
        "width": 800,
        "height": 1200,
        "regions": [
            {"id": "r4", "recognizedText": "太郎さん", "translatedText": "Taro"},
            {"id": "r5", "recognizedText": "太郎さん", "translatedText": "Tarou"},
        ],
    }

    qa_res = client.post(
        "/mcp",
        json={
            "jsonrpc": "2.0",
            "id": 20,
            "method": "tools/call",
            "params": {"name": "koma_qa_report", "arguments": {"target_language": "en"}},
        },
        headers=headers,
    )
    assert qa_res.status_code == 200
    qa_payload = json.loads(qa_res.json()["result"]["content"][0]["text"])
    assert qa_payload["truncated"] is False
    kinds = {issue["kind"] for issue in qa_payload["issues"]}
    assert "PUNCTUATION_MISMATCH" in kinds
    assert "glossary_missing" in kinds
    assert "repeated_word" in kinds
    assert "name_inconsistency" in kinds

    # Verify flag-to-note pairing does not misalign when multiple flags fire together.
    state.pages.clear()
    state.glossary.clear()
    state.pages["a::b"] = {
        "width": 800,
        "height": 1200,
        "regions": [
            {
                "id": "c",
                "recognizedText": "こんにちは?",
                "translatedText": "Hello こんにちは hello hello",
            },
            {"id": "dup", "recognizedText": "太郎さん", "translatedText": "Taro"},
        ],
    }
    state.pages["a"] = {
        "width": 800,
        "height": 1200,
        "regions": [
            {"id": "b::c", "recognizedText": "太郎さん", "translatedText": "Taro"},
            {"id": "dup", "recognizedText": "太郎さん", "translatedText": "Tarou"},
        ],
    }
    qa_multi = client.post(
        "/mcp",
        json={
            "jsonrpc": "2.0",
            "id": 21,
            "method": "tools/call",
            "params": {"name": "koma_qa_report", "arguments": {"target_language": "en"}},
        },
        headers=headers,
    )
    multi_issues = json.loads(qa_multi.json()["result"]["content"][0]["text"])["issues"]
    by_kind = {issue["kind"]: issue for issue in multi_issues}
    assert "Pontuação" in by_kind["PUNCTUATION_MISMATCH"]["note"]
    assert "Resíduo" in by_kind["foreign_residue"]["note"]
    assert "eco" in by_kind["repeated_word"]["note"].lower()
    assert by_kind["name_inconsistency"]["page_id"] == "a"
    assert by_kind["name_inconsistency"]["region_id"] == "dup"

    # Preserve exact-copy untranslated detection for same-script Latin translations.
    state.pages.clear()
    state.pages["p_latin"] = {
        "width": 800,
        "height": 1200,
        "regions": [
            {
                "id": "r_latin",
                "recognizedText": "Where are you going?",
                "translatedText": "Where are you going?",
            }
        ],
    }
    qa_latin = client.post(
        "/mcp",
        json={
            "jsonrpc": "2.0",
            "id": 24,
            "method": "tools/call",
            "params": {"name": "koma_qa_report", "arguments": {"target_language": "es"}},
        },
        headers=headers,
    )
    latin_issues = json.loads(qa_latin.json()["result"]["content"][0]["text"])["issues"]
    assert any(
        issue["page_id"] == "p_latin"
        and issue["region_id"] == "r_latin"
        and issue["kind"] == "untranslated"
        for issue in latin_issues
    )

    # Enforce storage bounds on glossary/region inputs.
    oversized_glossary = {f"term_{i}": f"val_{i}" for i in range(501)}
    bounded_res = client.post(
        "/mcp",
        json={
            "jsonrpc": "2.0",
            "id": 22,
            "method": "tools/call",
            "params": {"name": "koma_put_lore", "arguments": {"glossary": oversized_glossary}},
        },
        headers=headers,
    )
    assert bounded_res.json()["error"]["code"] == -32602

    oversized_term_res = client.post(
        "/mcp",
        json={
            "jsonrpc": "2.0",
            "id": 23,
            "method": "tools/call",
            "params": {"name": "koma_put_lore", "arguments": {"glossary": {"k": "x" * 201}}},
        },
        headers=headers,
    )
    assert oversized_term_res.json()["error"]["code"] == -32602


def test_cli_headless_exit_codes_and_json_labelplus(tmp_path: Path) -> None:
    assert run_cli(["--stages", "invalid_stage"]) == EXIT_INVALID_ARGS
    assert run_cli(["--input", str(tmp_path / "missing.png")]) == EXIT_INPUT_NOT_FOUND

    img_path = tmp_path / "001.png"
    Image.new("RGB", (64, 64), (255, 255, 255)).save(img_path)
    json_path = tmp_path / "project.json"
    lp_path = tmp_path / "script.txt"
    assert (
        run_cli(["--input", str(img_path), "--stages", "detect,ocr", "--save-json", str(json_path)])
        == EXIT_OK
    )
    assert json_path.exists()

    proj = json.loads(json_path.read_text(encoding="utf-8"))
    proj["pages"][0]["regions"] = [{"id": "r1", "translatedText": ""}]
    json_path.write_text(json.dumps(proj), encoding="utf-8")
    assert run_cli(["--load-json", str(json_path), "--fail-on-qa"]) == EXIT_QA_FAILED
    assert run_cli(["--load-json", str(json_path), "--labelplus", str(lp_path)]) == EXIT_OK
    assert lp_path.read_text(encoding="utf-8").startswith("1,0")


def test_webtoon_virtual_page_seam_stitching_and_viewport() -> None:
    p1 = StripPageInput("p1", Image.new("RGB", (400, 1000), (250, 250, 250)))
    p2 = StripPageInput("p2", Image.new("RGB", (400, 1000), (245, 245, 245)))
    windows = build_virtual_windows([p1, p2], window_height=1200, overlap=300)
    assert len(windows) >= 2

    mapped = map_window_bbox_to_pages((100, 960, 220, 1040), windows[0], region_id="b1", text="Cross")
    assert len(mapped) == 2
    assert mapped[0].seam_group_id is not None
    assert mapped[0].seam_group_id == mapped[1].seam_group_id

    merged = stitch_seam_crossing_balloons(
        [
            [SeamBalloon("a", 0, (100, 980, 220, 1000), text="Top")],
            [SeamBalloon("b", 1, (105, 0, 215, 22), text="Bottom")],
        ],
        [1000, 1000],
    )
    assert len(merged) == 1
    assert merged[0].text == "Top Bottom"

    assert compute_virtual_viewport_window([1000, 1000, 1000, 1000], 1950, 800, overscan_px=200) == [1, 2]


def test_koma_sqlite_dedup_and_sparse_tiles(tmp_path: Path) -> None:
    rgba = np.zeros((128, 128, 4), dtype=np.uint8)
    rgba[0:64, 0:64] = (10, 20, 30, 255)
    tiles, skipped = encode_sparse_tiles_64(rgba)
    assert len(tiles) == 1 and skipped == 3
    restored = decode_sparse_tiles_64(128, 128, tiles)
    assert np.array_equal(restored, rgba)

    shared_png = b"identical-page-png-bytes"
    db_path = tmp_path / "volume.koma"
    stats = save_koma_sqlite_project(
        db_path,
        {"title": "Vol 1"},
        [
            KomaSqlitePageInput("p1", 128, 128, original_bytes=shared_png, sparse_layers={"paint": rgba}),
            KomaSqlitePageInput("p2", 128, 128, original_bytes=shared_png, sparse_layers={"paint": rgba}),
        ],
    )
    assert stats.deduplicated_hits >= 2
    loaded = load_koma_sqlite_project(db_path)
    assert len(loaded.pages) == 2
    mat = materialize_koma_page(db_path, "p2", "paint")
    assert mat is not None and np.array_equal(mat, rgba)


def test_colorizer_inknhue_and_models_endpoint() -> None:
    manga = np.full((64, 64, 3), 255, dtype=np.uint8)
    manga[16:48, 16:48] = 140
    manga[0:8, 0:8] = 0
    ref = np.full((64, 64, 3), (220, 80, 60), dtype=np.uint8)
    hist = ColorizationHistoryBuffer(max_pages=4)
    colored = colorize_inknhue_cielab(manga, reference_rgb=ref, history=hist, saturation=1.0)
    assert len(hist) == 1
    assert int(colored[32, 32, 0]) > int(colored[32, 32, 2])
    assert int(colored[2, 2, 0]) < 20

    client = _make_mcp_app()
    models_res = client.get("/colorize/models")
    assert models_res.status_code == 200
    assert len(models_res.json()["models"]) == 3
