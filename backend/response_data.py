"""Validation, immutable review snapshots, and safe brief edits for F8."""

import json
from hashlib import sha256

from .brief import REQUIREMENT_ID, validate_brief

MAX_ANSWERS = 50
MAX_ANSWER_LENGTH = 2_000
MAX_RESPONSE_BYTES = 800_000


class ResponseInputError(ValueError):
    """Invalid client form or owner decision input."""


class ResponseConflict(Exception):
    """The requested review or save no longer matches the saved state."""


class ResponseTooLarge(Exception):
    """The validated response or resulting project exceeds its storage limit."""


def packed(value, *, canonical=False):
    return json.dumps(
        value, ensure_ascii=False, separators=(",", ":"), sort_keys=canonical,
    ).encode("utf-8", errors="backslashreplace")


def fingerprint(value):
    return sha256(packed(value, canonical=True)).hexdigest()


def question_key(card):
    # F6 allows arbitrary card IDs. Publish fixed-size opaque identifiers, not
    # requirement associations or identifiers chosen by the owner.
    return fingerprint(card["id"])


def selected_cards(payload):
    return {question_key(card): card for card in payload["questions"] if card["selected"] is True}


def read_answers(items, is_key):
    if not isinstance(items, list) or not 1 <= len(items) <= MAX_ANSWERS:
        raise ResponseInputError(f"Send between 1 and {MAX_ANSWERS} answers.")
    answers = {}
    for item in items:
        if not isinstance(item, dict) or item.keys() != {"question_id", "answer"}:
            raise ResponseInputError("Each answer must have question_id and answer.")
        key, answer = item["question_id"], item["answer"]
        if not is_key(key) or key in answers:
            raise ResponseInputError("Use unique question IDs from the shared form.")
        if not isinstance(answer, str) or len(answer) > MAX_ANSWER_LENGTH:
            raise ResponseInputError(f"Answers must be text of up to {MAX_ANSWER_LENGTH:,} characters.")
        answers[key] = answer
    if not any(answer.strip() for answer in answers.values()):
        raise ResponseInputError("Enter at least one answer.")
    return answers


def read_decision(data):
    if not isinstance(data, dict) or data.keys() != {"decision", "changes"}:
        raise ResponseInputError("Send exactly decision and changes.")
    decision, changes = data["decision"], data["changes"]
    if decision not in ("accepted", "rejected") or not isinstance(changes, list) or len(changes) > 200:
        raise ResponseInputError("Choose accepted or rejected and provide a changes array.")
    if decision == "rejected" and changes:
        raise ResponseInputError("Rejecting an answer cannot change requirements.")
    edited = {}
    for change in changes:
        if not isinstance(change, dict) or change.keys() != {"requirement_id", "requirement"}:
            raise ResponseInputError("Each change must have requirement_id and requirement.")
        key, text = change["requirement_id"], change["requirement"]
        if not isinstance(key, str) or not REQUIREMENT_ID.fullmatch(key) or key in edited:
            raise ResponseInputError("Use unique linked requirement IDs.")
        if not isinstance(text, str) or not text.strip() or len(text) > MAX_ANSWER_LENGTH:
            raise ResponseInputError("Proposed requirements must be nonblank and at most 2,000 characters.")
        edited[key] = text
    return decision, edited


def version_key(requirement_id):
    return f"req_{requirement_id}"


def _requirement_fingerprint(item, versions):
    return fingerprint([item, versions.get(version_key(item["id"]))])


def make_answers(payload, submitted, cards, versions):
    if submitted.keys() - cards.keys():
        raise ResponseInputError("One or more questions are not available on this form.")
    requirements = {item["id"]: item for item in payload["brief"]["requirements"]}
    return [
        {
            "question_id": key,
            "question": card["question"],
            "question_fingerprint": fingerprint(card),
            "answer": submitted[key],
            "requirements": [
                {"id": link, "requirement": requirements[link]["requirement"],
                 "fingerprint": _requirement_fingerprint(requirements[link], versions)}
                for link in card["requirement_ids"]
            ],
            "status": "pending",
            "decided_at": None,
            "changes": [],
        }
        for key, card in cards.items() if key in submitted and submitted[key].strip()
    ]


def review_state(payload, versions):
    return (
        {key: fingerprint(card) for key, card in selected_cards(payload).items()},
        {item["id"]: _requirement_fingerprint(item, versions) for item in payload["brief"]["requirements"]},
    )


def answer_is_stale(state, answer, *, same_epoch):
    cards, requirements = state
    if not same_epoch or cards.get(answer["question_id"]) != answer["question_fingerprint"]:
        return True
    return any(
        requirements.get(item["id"]) != item["fingerprint"]
        for item in answer["requirements"]
    )


def apply_answer(payload, answer, edits, *, same_epoch, versions):
    if answer_is_stale(review_state(payload, versions), answer, same_epoch=same_epoch):
        raise ResponseConflict("The saved question or a linked requirement changed. Reject this answer or request a new response.")
    linked = {item["id"] for item in answer["requirements"]}
    if edits.keys() - linked or (linked and not edits):
        raise ResponseInputError("Approve at least one linked requirement change, or reject this answer.")
    if not edits:
        return None

    brief = payload["brief"]
    brief["requirements"] = [
        {**item, "requirement": edits[item["id"]]} if item["id"] in edits else item
        for item in brief["requirements"]
    ]
    payload["brief"] = validate_brief(brief, brief["original_analysis"]["original_text"])
    return packed(payload)


def response_view(response_id, document, *, stale):
    answers = json.loads(document["answers"])
    return {
        "id": response_id,
        "created_at": document["created_at"].isoformat(timespec="microseconds").replace("+00:00", "Z"),
        "answers": [
            {
                "question_id": item["question_id"],
                "question": item["question"],
                "answer": item["answer"],
                "requirements": [{"id": req["id"], "requirement": req["requirement"]} for req in item["requirements"]],
                "status": item["status"],
                "decided_at": item["decided_at"],
                "changes": item["changes"],
                "stale": item["status"] == "pending" and stale(item),
            }
            for item in answers
        ],
    }
