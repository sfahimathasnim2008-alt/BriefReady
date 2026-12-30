"""Firestore persistence for projects, scoped to a verified Firebase UID."""

import json
import os
from base64 import urlsafe_b64encode
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from uuid import uuid4

from google.cloud import firestore

from .response_data import (
    MAX_RESPONSE_BYTES,
    ResponseConflict,
    ResponseInputError,
    ResponseTooLarge,
    answer_is_stale,
    apply_answer,
    fingerprint,
    make_answers,
    packed,
    response_view,
    review_state,
    selected_cards,
    version_key,
)

_TIMEOUT = 10
MAX_PROJECT_BYTES = 1_000_000
_RESPONSE_PAGE_SIZE = 20
_SUMMARY_FIELDS = ("project_title", "created_at", "updated_at")


@lru_cache(maxsize=1)
def _firestore_store(project_id):
    # The server client resolves ADC independently of F5's verification app.
    return FirestoreProjectStore(firestore.Client(project=project_id, database="(default)"))


def get_project_store():
    project_id = os.environ.get("FIREBASE_PROJECT_ID", "").strip()
    if not project_id or os.environ.get("FIRESTORE_EMULATOR_HOST"):
        raise RuntimeError("Live Firestore project configuration is required.")
    return _firestore_store(project_id)


def _timestamp(value):
    return value.isoformat(timespec="microseconds").replace("+00:00", "Z")


def _summary(project_id, document):
    return {
        "id": project_id,
        "project_title": json.loads(document["project_title"]),
        "created_at": _timestamp(document["created_at"]),
        "updated_at": _timestamp(document["updated_at"]),
    }


def _full_project(project_id, document):
    result = _summary(project_id, document)
    del result["project_title"]
    return {**result, **json.loads(document["payload"])}


class FirestoreProjectStore:
    def __init__(self, client):
        self.client = client

    def _projects(self, uid):
        # Encode the entire UID so even custom UIDs cannot form a path component
        # such as ".." or embed a path separator.
        encoded = urlsafe_b64encode(uid.encode("utf-8")).decode("ascii").rstrip("=")
        return self.client.collection("project_owners").document(f"uid_{encoded}").collection("projects")

    def create(self, uid, payload, title):
        reference = self._projects(uid).document(uuid4().hex)
        now = datetime.now(timezone.utc)
        document = {
            "payload": payload,
            "project_title": json.dumps(title),
            "created_at": now,
            "updated_at": now,
        }
        reference.create(document, timeout=_TIMEOUT)
        return _full_project(reference.id, document)

    def list(self, uid):
        query = self._projects(uid).order_by("updated_at", direction=firestore.Query.DESCENDING)
        return [
            _summary(snapshot.id, snapshot.to_dict())
            for snapshot in query.select(_SUMMARY_FIELDS).stream(timeout=_TIMEOUT)
        ]

    def get(self, uid, project_id):
        snapshot = self._projects(uid).document(project_id).get(timeout=_TIMEOUT)
        return _full_project(project_id, snapshot.to_dict()) if snapshot.exists else None

    def replace(self, uid, project_id, payload, title, *, expected_updated_at=None):
        reference = self._projects(uid).document(project_id)

        @firestore.transactional
        def replace_existing(transaction):
            snapshot = reference.get(
                field_paths=("created_at", "updated_at"), transaction=transaction, timeout=_TIMEOUT,
            )
            if not snapshot.exists:
                return None
            previous = snapshot.get("updated_at")
            if expected_updated_at is not None and expected_updated_at != _timestamp(previous):
                raise ResponseConflict("This project changed. Reopen it before saving again.")
            updated_at = _next_update(previous)
            document = {
                "payload": payload,
                "project_title": json.dumps(title),
                "created_at": snapshot.get("created_at"),
                "updated_at": updated_at,
                "review_epoch": updated_at,
                "review_versions": {},
            }
            transaction.update(reference, document)
            return _full_project(project_id, document)

        return replace_existing(self.client.transaction())

    def delete(self, uid, project_id):
        reference = self._projects(uid).document(project_id)

        @firestore.transactional
        def delete_existing(transaction):
            snapshot = reference.get(
                field_paths=("created_at",), transaction=transaction, timeout=_TIMEOUT,
            )
            if not snapshot.exists:
                return False
            transaction.delete(reference)
            return True

        return delete_existing(self.client.transaction())

    def share_status(self, uid, project_id):
        reference = self._projects(uid).document(project_id)
        snapshot = reference.get(field_paths=("share",), timeout=_TIMEOUT)
        return _share_status(snapshot.to_dict().get("share")) if snapshot.exists else None

    def generate_share(self, uid, project_id, digest):
        reference = self._projects(uid).document(project_id)
        link = self.client.collection("project_share_links").document(digest)

        @firestore.transactional
        def generate(transaction):
            snapshot = reference.get(field_paths=("share",), transaction=transaction, timeout=_TIMEOUT)
            if not snapshot.exists:
                return None
            share = {
                "digest": digest,
                "expires_at": datetime.now(timezone.utc) + timedelta(days=7),
                "revoked": False,
            }
            transaction.create(link, {"project": reference})
            transaction.update(reference, {"share": share})
            return _share_status(share)

        return generate(self.client.transaction())

    def revoke_share(self, uid, project_id):
        reference = self._projects(uid).document(project_id)

        @firestore.transactional
        def revoke(transaction):
            snapshot = reference.get(field_paths=("share",), transaction=transaction, timeout=_TIMEOUT)
            if not snapshot.exists:
                return None
            share = snapshot.to_dict().get("share")
            if share and not share["revoked"]:
                share["revoked"] = True
                transaction.update(reference, {"share.revoked": True})
            return _share_status(share)

        return revoke(self.client.transaction())

    def _shared_reference(self, digest):
        link = self.client.collection("project_share_links").document(digest).get(timeout=_TIMEOUT)
        return link.get("project") if link.exists else None

    def _read_shared(self, digest):
        reference = self._shared_reference(digest)
        if reference is None:
            return "invalid", None
        project = reference.get(field_paths=("share", "payload", "updated_at"), timeout=_TIMEOUT)
        status = _link_status(project, digest)
        return status, project if status == "active" else None

    def resolve_share(self, digest):
        status, project = self._read_shared(digest)
        if status != "active":
            return status, None
        payload = json.loads(project.get("payload"))
        return "active", {
            "project_title": payload["brief"]["project_title"],
            "questions": [card["question"] for card in payload["questions"] if card["selected"] is True],
        }

    def response_form(self, digest):
        status, project = self._read_shared(digest)
        if status != "active":
            return status, None
        payload = json.loads(project.get("payload"))
        return "active", {
            "project_title": payload["brief"]["project_title"],
            "revision": _form_revision(project, digest),
            "questions": [{"id": key, "question": card["question"]} for key, card in selected_cards(payload).items()],
        }

    def submit_response(self, digest, revision, submitted):
        reference = self._shared_reference(digest)
        if reference is None:
            return "invalid", None
        # Identical submissions, including a retry after a lost response, share
        # one document. The key is bound to the link and form, not the client.
        nonblank = {key: value for key, value in submitted.items() if value.strip()}
        response_id = fingerprint([digest, revision, nonblank])
        response = reference.collection("client_responses").document(response_id)

        @firestore.transactional
        def submit(transaction):
            project = reference.get(transaction=transaction, timeout=_TIMEOUT)
            status = _link_status(project, digest)
            if status != "active":
                return status, None
            existing = response.get(transaction=transaction, timeout=_TIMEOUT)
            if existing.exists:
                # A retry of the submitted answers stays idempotent after
                # the form changes. Validate extra blank keys against the
                # live form only if it is still the same revision.
                known_ids = set(existing.get("submitted_question_ids"))
                if submitted.keys() - known_ids and revision == _form_revision(project, digest):
                    known_ids = selected_cards(json.loads(project.get("payload"))).keys()
                if submitted.keys() - known_ids:
                    raise ResponseInputError("One or more questions are not available on this form.")
                return "duplicate", {"id": response_id, "created_at": _timestamp(existing.get("created_at"))}
            if revision != _form_revision(project, digest):
                raise ResponseConflict("The questions or brief changed. Reload the form before submitting.")
            document = project.to_dict()
            payload = json.loads(document["payload"])
            cards = selected_cards(payload)
            answers = make_answers(payload, submitted, cards, document.get("review_versions", {}))
            contents = _pack_review_answers(answers)
            now = datetime.now(timezone.utc)
            transaction.create(response, {
                "created_at": now, "epoch": _review_epoch(document),
                "answers": contents, "submitted_question_ids": sorted(submitted),
            })
            counts = _response_counts(document)
            counts["pending"] += len(answers)
            transaction.update(reference, {"response_counts": counts})
            return "created", {"id": response_id, "created_at": _timestamp(now)}

        return submit(self.client.transaction())

    def list_responses(self, uid, project_id, after):
        reference = self._projects(uid).document(project_id)
        responses = reference.collection("client_responses")

        @firestore.transactional
        def read(transaction):
            project = reference.get(transaction=transaction, timeout=_TIMEOUT)
            if not project.exists:
                return None
            document = project.to_dict()
            state = review_state(json.loads(document["payload"]), document.get("review_versions", {}))
            # Match Firestore's default document-ID direction so pagination
            # works with the built-in descending created_at index.
            newest = firestore.Query.DESCENDING
            query = responses.order_by("created_at", direction=newest).order_by("__name__", direction=newest)
            if after:
                cursor = responses.document(after).get(transaction=transaction, timeout=_TIMEOUT)
                if not cursor.exists:
                    raise ResponseInputError("The response page cursor is invalid.")
                query = query.start_after(cursor)
            # Bound both the number of records and the uncompressed response.
            page = list(query.limit(_RESPONSE_PAGE_SIZE + 1).stream(transaction=transaction, timeout=_TIMEOUT))
            items, total_bytes = [], 0
            for item in page[:_RESPONSE_PAGE_SIZE]:
                record = item.to_dict()
                viewed = response_view(item.id, record, stale=lambda answer: answer_is_stale(
                    state, answer, same_epoch=record["epoch"] == _review_epoch(document),
                ))
                total_bytes += len(packed(viewed))
                if items and total_bytes > MAX_RESPONSE_BYTES:
                    break
                items.append(viewed)
            return {
                "responses": items, "counts": _response_counts(document),
                "next_cursor": items[-1]["id"] if len(page) > len(items) else None,
            }

        return read(self.client.transaction(read_only=True))

    def decide_response(self, uid, project_id, response_id, question_id, decision, edits):
        reference = self._projects(uid).document(project_id)
        response = reference.collection("client_responses").document(response_id)

        @firestore.transactional
        def review(transaction):
            project = reference.get(transaction=transaction, timeout=_TIMEOUT)
            item = response.get(transaction=transaction, timeout=_TIMEOUT)
            if not project.exists or not item.exists:
                return None
            document = project.to_dict()
            record = item.to_dict()
            answers = json.loads(record["answers"])
            answer = next((value for value in answers if value["question_id"] == question_id), None)
            if answer is None:
                return None
            if answer["status"] != "pending":
                raise ResponseConflict("This answer was already reviewed. Reload the responses.")
            project_update = {}
            if decision == "accepted":
                versions = document.get("review_versions", {})
                updated = apply_answer(
                    json.loads(document["payload"]), answer, edits,
                    same_epoch=record["epoch"] == _review_epoch(document), versions=versions,
                )
                if updated is not None:
                    if len(updated) > MAX_PROJECT_BYTES:
                        raise ResponseTooLarge()
                    next_update = _next_update(document["updated_at"])
                    project_update = {
                        "payload": updated, "updated_at": next_update,
                        "review_epoch": _review_epoch(document),
                        "review_versions": {**versions, **{version_key(key): _timestamp(next_update) for key in edits}},
                    }
            answer.update(
                status=decision, decided_at=_timestamp(datetime.now(timezone.utc)),
                changes=[{"requirement_id": key, "requirement": text} for key, text in edits.items()],
            )
            contents = _pack_review_answers(answers)
            counts = _response_counts(document)
            counts["pending"] -= 1
            counts[decision] += 1
            transaction.update(response, {"answers": contents})
            transaction.update(reference, {**project_update, "response_counts": counts})
            return {"status": decision, "counts": counts,
                    "project_updated_at": _timestamp(project_update.get("updated_at", document["updated_at"]))}

        return review(self.client.transaction())


def _share_status(share):
    if share is None:
        return {"status": "inactive", "expires_at": None}
    if share["revoked"]:
        status = "revoked"
    elif share["expires_at"] <= datetime.now(timezone.utc):
        status = "expired"
    else:
        status = "active"
    return {"status": status, "expires_at": _timestamp(share["expires_at"])}


def _link_status(project, digest):
    if not project.exists:
        return "revoked"
    share = project.to_dict().get("share")
    if not share or share["digest"] != digest or share["revoked"]:
        return "revoked"
    return "expired" if share["expires_at"] <= datetime.now(timezone.utc) else "active"


def _next_update(previous):
    return max(previous + timedelta(microseconds=1), datetime.now(timezone.utc))


def _form_revision(project, digest):
    return fingerprint([digest, _timestamp(project.get("updated_at"))])


def _review_epoch(document):
    return document.get("review_epoch", document["updated_at"])


def _response_counts(document):
    return dict(document.get("response_counts", {"pending": 0, "accepted": 0, "rejected": 0}))


def _pack_review_answers(answers):
    contents = packed(answers)
    # Keep space for a rejection and its timestamp on every pending answer.
    reserve = 128 * sum(answer["status"] == "pending" for answer in answers)
    if len(contents) + reserve > MAX_RESPONSE_BYTES:
        raise ResponseTooLarge()
    return contents
