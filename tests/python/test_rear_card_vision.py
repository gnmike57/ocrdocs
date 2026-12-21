"""Tests for top-right rear-licence card-number vision detection."""
from __future__ import annotations

import json
import sys
from pathlib import Path

from PIL import Image


REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "scripts"))

import rear_card_vision as rcv  # noqa: E402
import ocr_rear_crop_evidence as orce  # noqa: E402


def test_parse_vision_json_handles_fences_and_prose():
    assert rcv.parse_vision_json('{"card_number":"P1234567"}') == {"card_number": "P1234567"}
    assert rcv.parse_vision_json('```json\n{"card_number":"P1234567"}\n```') == {"card_number": "P1234567"}
    assert rcv.parse_vision_json('Here: {"card_number":"P1234567","confidence":0.9}')["card_number"] == "P1234567"
    assert rcv.parse_vision_json("not json") is None


def test_score_ocr_text_prefers_upright_licence_text():
    upright = "VICTORIA DRIVER LICENCE CARD NO. P1234567 EXPIRY 03-03-2029"
    sideways = "V1CT0R1A DRI VER L1CENCE CARD NO P1234567"  # still text-heavy but fewer keywords
    blank = ""
    assert rcv.score_ocr_text(upright) > rcv.score_ocr_text(sideways) > rcv.score_ocr_text(blank)


def test_choose_upright_angle_uses_scores():
    img = Image.new("RGB", (400, 250), "white")
    calls = []

    def fake_ocr(image, psm="6"):
        calls.append(image.size)
        # Only the 90-degree clockwise rotation yields useful upright text.
        if image.height > image.width:
            return "VICTORIA DRIVER LICENCE CARD NO P1234567 EXPIRY 03-03-2029"
        return ""

    angle, scores = rcv.choose_upright_angle(img, ocr=fake_ocr)
    assert angle == 90
    assert scores[90] > 0
    assert len(calls) == 4


def test_validate_card_candidate_shapes_and_guards():
    good = {"card_number": "p 123-4567", "is_single_licence_card": True, "confidence": 0.9}
    assert rcv.validate_card_candidate(good, {}) == ("P1234567", "")
    # Low confidence / multi-card / invalid shape / date-shaped.
    assert rcv.validate_card_candidate({**good, "confidence": 0.2}, {})[1] == "low_confidence"
    assert rcv.validate_card_candidate({**good, "is_single_licence_card": False}, {})[1] == "not_single_card"
    assert rcv.validate_card_candidate({"card_number": "12345", "is_single_licence_card": True, "confidence": 0.9}, {})[1] == "format_invalid"
    assert rcv.validate_card_candidate({"card_number": "20290303", "is_single_licence_card": True, "confidence": 0.9}, {})[1] == "format_invalid"
    # A card read equal to the holder's licence number is rejected.
    assert rcv.validate_card_candidate(good, {"licenceNumber": "P1234567"})[1] == "equals_licence_number"
    assert rcv.validate_card_candidate(good, {"licenceNumber": "123456789"}) == ("P1234567", "")
    assert rcv.validate_card_candidate(good, {}, known_licence_keys={"P1234567"})[1] == "equals_licence_number"
    # Explicit opt-in allows a multi-card crop.
    assert rcv.validate_card_candidate({**good, "is_single_licence_card": False}, {}, allow_multi_card=True) == ("P1234567", "")


def test_detect_card_requires_two_agreeing_passes(monkeypatch, tmp_path):
    card = tmp_path / "card.png"
    Image.new("RGB", (300, 200), "white").save(card)
    monkeypatch.setattr(rcv, "prepare_views", lambda p, ocr=None: {
        "angle": 90,
        "scores": {},
        "full_url": "data:image/jpeg;base64,FULL",
        "topright_url": "data:image/jpeg;base64,TR",
    })
    calls = []

    def fake_call(endpoint, models, images, prompt, **kwargs):
        calls.append((images, prompt))
        return (
            "deepseek-ai/deepseek-v4.1-flash-1214",
            {"card_number": "P1234567", "is_single_licence_card": True, "confidence": 0.92},
            [],
        )

    monkeypatch.setattr(rcv, "call_vision", fake_call)
    res = rcv.detect_card(
        card,
        "http://x/v1/chat/completions",
        ["deepfrost"],
        {},
        accept_model_prefix="deepseek-ai/",
    )
    assert res["ok"] is True and res["verified"] is True and res["card_number"] == "P1234567"
    assert len(calls) == 2
    # First pass sends full card then top-right crop; verify flips the order.
    assert calls[0][0] == ["data:image/jpeg;base64,FULL", "data:image/jpeg;base64,TR"]
    assert calls[1][0] == ["data:image/jpeg;base64,TR", "data:image/jpeg;base64,FULL"]
    assert calls[0][1] == rcv.PROMPT_FULL_FIRST
    assert calls[1][1] == rcv.PROMPT_CROP_FIRST

    def disagree_call(endpoint, models, images, prompt, **kwargs):
        n = "P1234567" if len(calls) % 2 == 0 else "P7654321"
        calls.append((images, prompt))
        return (
            "deepseek-ai/deepseek-v4.1-flash-1214",
            {"card_number": n, "is_single_licence_card": True, "confidence": 0.95},
            [],
        )

    calls.clear()
    monkeypatch.setattr(rcv, "call_vision", disagree_call)
    res = rcv.detect_card(card, "http://x/v1/chat/completions", ["deepfrost"], {})
    assert res["ok"] is False and res["reason"] == "verify_disagree"


def test_tesseract_card_label_normalisation_handles_ocr_misreads():
    assert orce._card_label_tokens("CARDN0 : P1234567") == {"P1234567"}
    assert orce._card_label_tokens("CARD NO.\nP1234567") == {"P1234567"}
    assert orce._card_label_tokens("LICENCE CARD NUMBER Q7654321") == {"Q7654321"}
    # A bare number without a CARD label is never accepted by the OCR path.
    assert orce._card_label_tokens("P1234567") == set()


def test_apply_decisions_fills_missing_only_and_backs_up(tmp_path):
    index = tmp_path / "index.jsonl"
    rows = [
        {"occurrenceKey": "a", "extractedFields": {}},
        {"occurrenceKey": "b", "extractedFields": {"cardNumber": "Q9999999"}},
        {"occurrenceKey": "c", "extractedFields": {}},
        {"occurrenceKey": "d", "extractedFields": {}},
    ]
    index.write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")
    decisions = {
        "a": {"ok": True, "verified": True, "card_number": "p1234567"},
        "b": {"ok": True, "verified": True, "card_number": "q9999999"},  # same as existing
        "c": {"ok": True, "verified": False, "card_number": "R1234567"},  # not verified -> skip
        "d": {"ok": False, "reason": "no_card_number"},
    }
    stats, updated = rcv.apply_decisions(index, rows, decisions, apply=True)
    assert updated == 1 and stats["card_added"] == 1
    assert stats["existing_card"] == 1 and stats["existing_agree"] == 1
    assert stats["not_accepted"] == 2
    assert stats["reject:no_card_number"] == 1
    saved = [json.loads(line) for line in index.read_text(encoding="utf-8").splitlines()]
    assert saved[0]["extractedFields"]["cardNumber"] == "P1234567"
    assert saved[1]["extractedFields"]["cardNumber"] == "Q9999999"  # never overwritten
    assert "cardNumber" not in saved[2]["extractedFields"]
    assert "cardNumber" not in saved[3]["extractedFields"]
    backups = list(tmp_path.glob("index.jsonl.bak-*"))
    assert len(backups) == 1
    # A second run is idempotent: the row now has an existing card and agrees.
    stats2, updated2 = rcv.apply_decisions(index, saved, decisions, apply=False)
    assert updated2 == 0 and stats2["existing_agree"] == 2
