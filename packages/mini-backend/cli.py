from __future__ import annotations

import argparse
from collections.abc import Sequence
import json
from pathlib import Path
from typing import Any

from utils.labelplus_io import (
    LabelPlusDocument,
    LabelPlusEntry,
    LabelPlusPage,
    export_labelplus,
    parse_labelplus,
)

EXIT_OK = 0
EXIT_INVALID_ARGS = 1
EXIT_INPUT_NOT_FOUND = 2
EXIT_STAGE_ERROR = 3
EXIT_EXPORT_ERROR = 4
EXIT_QA_FAILED = 5

VALID_STAGES = frozenset({"detect", "ocr", "translate", "segment", "clean", "render"})


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="koma-cli", description="KOMA Studio headless CLI")
    parser.add_argument("--input", type=str, default=None, help="Input image or folder")
    parser.add_argument("--output", type=str, default=None, help="Output path")
    parser.add_argument("--stages", type=str, default="detect,ocr,translate,clean,render")
    parser.add_argument("--preset", type=str, default="default")
    parser.add_argument("--save-json", type=str, default=None)
    parser.add_argument("--load-json", type=str, default=None)
    parser.add_argument("--labelplus", type=str, default=None)
    parser.add_argument("--fail-on-qa", action="store_true")
    return parser


def _count_qa_issues(project: dict[str, Any]) -> int:
    count = 0
    for page in project.get("pages", []):
        for region in page.get("regions", []):
            if not str(region.get("translatedText", "")).strip():
                count += 1
    return count


def run_cli(argv: Sequence[str] | None = None) -> int:
    parser = _build_parser()
    try:
        args = parser.parse_args(list(argv) if argv is not None else None)
    except SystemExit as exc:
        return EXIT_OK if exc.code == 0 else EXIT_INVALID_ARGS

    stages = [s.strip().lower() for s in args.stages.split(",") if s.strip()]
    if not stages or any(s not in VALID_STAGES for s in stages):
        return EXIT_INVALID_ARGS

    project: dict[str, Any] = {"preset": args.preset, "stages": stages, "pages": []}

    if args.load_json:
        load_path = Path(args.load_json)
        if not load_path.exists():
            return EXIT_INPUT_NOT_FOUND
        try:
            loaded = json.loads(load_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                project.update(loaded)
                project["preset"] = args.preset
                project["stages"] = stages
        except (OSError, json.JSONDecodeError):
            return EXIT_STAGE_ERROR

    if args.input:
        input_path = Path(args.input)
        if not input_path.exists():
            return EXIT_INPUT_NOT_FOUND
        if input_path.is_dir():
            files = sorted(p for p in input_path.iterdir() if p.is_file())
        else:
            files = [input_path]
        if not project["pages"]:
            project["pages"] = [
                {"page_id": p.name, "source_path": str(p), "regions": []} for p in files
            ]

    if args.labelplus:
        lp_path = Path(args.labelplus)
        if lp_path.exists() and not args.save_json and not args.output:
            doc = parse_labelplus(lp_path.read_text(encoding="utf-8"))
            project["pages"] = [
                {
                    "page_id": page.filename,
                    "regions": [
                        {
                            "id": f"lp-{entry.index}",
                            "x": entry.x,
                            "y": entry.y,
                            "group": entry.group,
                            "translatedText": entry.text,
                        }
                        for entry in page.entries
                    ],
                }
                for page in doc.pages
            ]
        else:
            try:
                lp_pages = [
                    LabelPlusPage(
                        filename=str(p.get("page_id", f"page-{idx + 1}.png")),
                        entries=[
                            LabelPlusEntry(
                                index=r_idx + 1,
                                x=float(r.get("x", 0.5)),
                                y=float(r.get("y", 0.5)),
                                group=int(r.get("group", 1)),
                                text=str(r.get("translatedText", "")),
                            )
                            for r_idx, r in enumerate(p.get("regions", []))
                        ],
                    )
                    for idx, p in enumerate(project.get("pages", []))
                ]
                lp_path.parent.mkdir(parents=True, exist_ok=True)
                lp_path.write_text(export_labelplus(LabelPlusDocument(pages=lp_pages)), encoding="utf-8")
            except OSError:
                return EXIT_EXPORT_ERROR

    if args.fail_on_qa and _count_qa_issues(project) > 0:
        return EXIT_QA_FAILED

    if args.save_json:
        try:
            save_path = Path(args.save_json)
            save_path.parent.mkdir(parents=True, exist_ok=True)
            save_path.write_text(json.dumps(project, ensure_ascii=False, indent=2), encoding="utf-8")
        except OSError:
            return EXIT_EXPORT_ERROR

    return EXIT_OK


if __name__ == "__main__":
    raise SystemExit(run_cli())
