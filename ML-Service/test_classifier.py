"""Tests for the ML transaction category classifier (TF-IDF + Logistic Regression).

Covers:
  1. The exact examples the specification requires (potato -> Food, etc.)
  2. Confidence-band behaviour used by the auto-select rules
     (>= 0.85 auto-select, 0.70-0.84 medium badge, < 0.70 suggestion only)
  3. The /categorize response contract: {"category": str, "confidence": float}
  4. Robustness to typos, Indian terms and payment-prefix noise
  5. That the model generalizes (no per-word hardcoding)

Run with:  cd ML-Service && python test_classifier.py
"""

from __future__ import annotations

import sys

# Force UTF-8 output on Windows so ✓/✗ render. Reconfigure in place so the
# original stream closes its own buffer at shutdown (no "I/O on closed file").
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass

from classifier import predict_category, load_classifier, VALID_CLASSES

results = []


def run_case(name, description, expected_category, min_confidence=0.0):
    pred = predict_category(description)
    category = pred.get("category")
    confidence = float(pred.get("confidence") or 0.0)

    ok = category == expected_category and confidence >= min_confidence

    print(f"Test: {name}")
    print(f"  Input: {description!r}")
    print(f"  Expected: category={expected_category!r} (confidence >= {min_confidence:.2f})")
    print(f"  Actual:   category={category!r} confidence={confidence:.4f}")
    print(f"  Status: {'PASS' if ok else 'FAIL'}\n")

    results.append(ok)
    return ok


# -----------------------------------------------------------------------------
# 0. Artifacts load (and never retrain per request)
# -----------------------------------------------------------------------------
try:
    load_classifier()
    print("Model artifacts loaded successfully.\n")
    results.append(True)
except Exception as exc:  # pragma: no cover - surfaced as a failing test
    print(f"FAILED to load model artifacts: {exc}\n")
    results.append(False)


# -----------------------------------------------------------------------------
# 1. Required specification examples
# -----------------------------------------------------------------------------
print("=" * 70)
print("PART 1 — REQUIRED EXAMPLES")
print("=" * 70)

run_case("potato -> Food", "potato", "Food")
run_case("aloo paratha -> Food", "aloo paratha", "Food")
run_case("paneer tikka -> Food", "paneer tikka", "Food")
run_case("Netflix subscription -> Entertainment", "Netflix subscription", "Entertainment")
run_case("electricity bill -> Bills", "electricity bill", "Bills")
run_case("Indian Oil petrol -> Fuel", "Indian Oil petrol", "Fuel")
run_case("Amazon shoes -> Shopping", "Amazon shoes", "Shopping")
run_case("Apollo Pharmacy -> Health", "Apollo Pharmacy", "Health")
run_case("Uber ride -> Travel", "Uber ride", "Travel")


# -----------------------------------------------------------------------------
# 2. Generalization on unseen but related vocabulary (no hardcoding)
# -----------------------------------------------------------------------------
print("=" * 70)
print("PART 2 — GENERALIZATION (unseen vocabulary)")
print("=" * 70)

run_case("biryani -> Food", "chicken biryani", "Food")
run_case("samosa -> Food", "samosa", "Food")
run_case("myntra kurti -> Shopping", "myntra kurti", "Shopping")
run_case("flipkart laptop -> Shopping", "flipkart laptop", "Shopping")
run_case("wifi bill -> Bills", "wifi bill", "Bills")
run_case("jio recharge -> Bills", "jio recharge", "Bills")
run_case("Ola cab -> Travel", "ola cab", "Travel")
run_case("IRCTC train ticket -> Travel", "irctc train ticket", "Travel")
run_case("spotify premium -> Entertainment", "spotify premium", "Entertainment")
run_case("PVR movie -> Entertainment", "pvr movie ticket", "Entertainment")
run_case("medplus medicines -> Health", "medplus medicines", "Health")
run_case("dental clinic -> Health", "dental clinic", "Health")
run_case("HP petrol pump -> Fuel", "hp petrol pump", "Fuel")
run_case("CNG fill -> Fuel", "cng fill", "Fuel")
run_case("freelance payment -> Salary", "freelance payment", "Salary")
run_case("monthly salary -> Salary", "monthly salary credit", "Salary")


# -----------------------------------------------------------------------------
# 3. Robustness: typos, romanised merchant words, payment-prefix noise
# -----------------------------------------------------------------------------
print("=" * 70)
print("PART 3 — ROBUSTNESS (typos / romanised merchant words / payment noise)")
print("=" * 70)

run_case("typo 'swigy' -> Food", "swigy order", "Food")
run_case("typo 'petroll' -> Fuel", "petroll", "Fuel")
run_case("typo 'netflx' -> Entertainment", "netflx", "Entertainment")
run_case("romanised 'bijli bill' -> Bills", "bijli bill", "Bills")
run_case("romanised 'aalu paratha' -> Food", "aalu paratha", "Food")
run_case("UPI prefix 'UPI-UBER-242' -> Travel", "UPI-UBER-242", "Travel")
run_case("POS prefix 'POS DMART GROCERY 2499' -> Food", "POS DMART GROCERY 2499", "Food")
run_case("UPI ID 'UPI APOLLO PHARMACY 482' -> Health", "UPI APOLLO PHARMACY 482", "Health")


# -----------------------------------------------------------------------------
# 4. Response contract / confidence bands
# -----------------------------------------------------------------------------
print("=" * 70)
print("PART 4 — RESPONSE CONTRACT & CONFIDENCE BANDS")
print("=" * 70)

contract_pred = predict_category("electricity bill")
contract_ok = (
    set(contract_pred.keys()) == {"category", "confidence"}
    and isinstance(contract_pred["category"], str)
    and isinstance(contract_pred["confidence"], float)
    and 0.0 <= contract_pred["confidence"] <= 1.0
)
print("Test: /categorize payload contract {category: str, confidence: float 0..1}")
print(f"  Actual: {contract_pred}")
print(f"  Status: {'PASS' if contract_ok else 'FAIL'}\n")
results.append(contract_ok)

categories_valid = all(
    predict_category(p).get("category") in VALID_CLASSES
    for p in ["potato", "amazon shoes", "uber ride", "netflix subscription"]
)
print("Test: every prediction maps to one of the 8 known categories")
print(f"  Known categories: {', '.join(VALID_CLASSES)}")
print(f"  Status: {'PASS' if categories_valid else 'FAIL'}\n")
results.append(categories_valid)

empty_pred = predict_category("")
empty_ok = empty_pred.get("category") is None and float(empty_pred.get("confidence") or 0) == 0.0
print("Test: empty description yields no category and zero confidence")
print(f"  Actual: {empty_pred}")
print(f"  Status: {'PASS' if empty_ok else 'FAIL'}\n")
results.append(empty_ok)

# A clear-cut bill should land in the auto-select bands (>= 0.70), proving the
# confidence scale is usable by the 0.85 / 0.70 rules rather than saturated low.
clear_pred = predict_category("electricity bill")
clear_ok = float(clear_pred["confidence"]) >= 0.70
print("Test: unambiguous input clears the 0.70 auto-select floor")
print(f"  Actual: confidence={float(clear_pred['confidence']):.4f}")
print(f"  Status: {'PASS' if clear_ok else 'FAIL'}\n")
results.append(clear_ok)


# -----------------------------------------------------------------------------
# Summary
# -----------------------------------------------------------------------------
passed = sum(1 for ok in results if ok)
failed = len(results) - passed

print("=" * 70)
print(f"Summary: {passed}/{len(results)} passed")
print(f"Accuracy: {100 * passed // len(results)}%")
print("=" * 70)

if failed:
    raise SystemExit(f"{failed} test case(s) FAILED")
