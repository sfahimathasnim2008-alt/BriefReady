"""Firestore persistence for projects, scoped to a verified Firebase UID."""

import json
import os
from base64 import urlsafe_b64encode
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from uuid import uuid4

from google.cloud import firestore

_TIMEOUT = 10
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

    def replace(self, uid, project_id, payload, title):
        reference = self._projects(uid).document(project_id)

        @firestore.transactional
        def replace_existing(transaction):
            snapshot = reference.get(
                field_paths=("created_at", "updated_at"), transaction=transaction, timeout=_TIMEOUT,
            )
            if not snapshot.exists:
                return None
            document = {
                "payload": payload,
                "project_title": json.dumps(title),
                "created_at": snapshot.get("created_at"),
                "updated_at": max(
                    snapshot.get("updated_at") + timedelta(microseconds=1),
                    datetime.now(timezone.utc),
                ),
            }
            transaction.set(reference, document, merge=True)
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

    def resolve_share(self, digest):
        link = self.client.collection("project_share_links").document(digest).get(timeout=_TIMEOUT)
        if not link.exists:
            return "invalid", None
        # The lookup is immutable. The project read determines both access and
        # the published content from the same document version.
        project = link.get("project").get(field_paths=("share", "payload"), timeout=_TIMEOUT)
        if not project.exists:
            return "revoked", None
        document = project.to_dict()
        share = document.get("share")
        if not share or share["digest"] != digest or share["revoked"]:
            return "revoked", None
        if share["expires_at"] <= datetime.now(timezone.utc):
            return "expired", None
        payload = json.loads(document["payload"])
        return "active", {
            "project_title": payload["brief"]["project_title"],
            "questions": [card["question"] for card in payload["questions"] if card["selected"] is True],
        }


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
