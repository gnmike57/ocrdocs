"""Unit tests for the automatic identifier bbox OCR matcher (synthetic data only)."""
from __future__ import annotations

import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "scripts"))

from auto_identifier_bboxes import (  # noqa: E402
    match_bbox_in_lines,
    norm_confusable,
    parse_tsv_words,
    parse_vlm_bbox,
)


def tsv_row(block: int, par: int, line: int, word: int, left: int, top: int, w: int, h: int, text: str, conf: float = 92.0) -> str:
    return "\t".join(
        [
            "5",
            "1",
            str(block),
            str(par),
            str(line),
            str(word),
            str(left),
            str(top),
            str(w),
            str(h),
            str(conf),
            text,
        ]
    )


HEADER = "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext"


def test_match_bbox_exact_identifier_words():
    tsv = "\n".join(
        [
            HEADER,
            tsv_row(1, 1, 1, 1, 50, 80, 120, 20, "DRIVER"),
            tsv_row(1, 1, 1, 2, 190, 80, 120, 20, "LICENCE"),
            tsv_row(1, 1, 2, 1, 100, 300, 80, 30, "PAB1234567"),
        ]
    )
    lines = parse_tsv_words(tsv)
    box = match_bbox_in_lines(lines, "PAB1234567", 1000, 1000)
    assert box is not None
    # Padded around word at left=100,top=300,w=80,h=30 with 12% width / 35% height padding.
    assert 0.08 < box["x"] < 0.10
    assert 0.28 < box["y"] < 0.30
    assert 0.09 < box["w"] < 0.12
    assert 0.04 < box["h"] < 0.06
    assert box["confidence"] == 92.0


def test_match_bbox_handles_split_words_and_confusables():
    # Licence number printed as spaced groups; OCR reads 0 as O and 1 as I.
    tsv = "\n".join(
        [
            HEADER,
            tsv_row(1, 1, 1, 1, 100, 400, 60, 30, "O38"),
            tsv_row(1, 1, 1, 2, 170, 400, 60, 30, "6O8"),
            tsv_row(1, 1, 1, 3, 240, 400, 80, 30, "335"),
        ]
    )
    lines = parse_tsv_words(tsv)
    box = match_bbox_in_lines(lines, "038608335", 800, 1000)
    assert box is not None
    assert box["x"] < 0.2 and box["w"] > 0.2
    assert norm_confusable("O38-6O8-335") == "038608335"


def test_match_bbox_none_when_absent_and_vlm_bbox_validation():
    tsv = "\n".join([HEADER, tsv_row(1, 1, 1, 1, 10, 10, 40, 12, "SOMETHING", 60)])
    lines = parse_tsv_words(tsv)
    assert match_bbox_in_lines(lines, "999999999", 1000, 1000) is None

    box = parse_vlm_bbox({"found": True, "x1": 100, "y1": 200, "x2": 500, "y2": 260})
    assert box == {"x": 0.1, "y": 0.2, "w": 0.4, "h": 0.06}
    assert parse_vlm_bbox({"found": True, "x1": 10, "y1": 10, "x2": 15, "y2": 15}) is None
    assert parse_vlm_bbox({"found": True, "x1": 900, "y1": 0, "x2": 1000, "y2": 900}) is None
    assert parse_vlm_bbox({"found": False, "x1": None, "y1": None, "x2": None, "y2": None}) is None
    assert parse_vlm_bbox(None) is None
