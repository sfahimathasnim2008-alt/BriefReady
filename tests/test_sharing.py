"""Exercise F7 routes and the actual storage adapter without network access."""

import copy
import unittest
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from unittest.mock import Mock, patch

from google.api_core.exceptions import ServiceUnavailable

from backend import auth
from backend.app import app
from backend.project_storage import FirestoreProjectStore
from tests.test_projects import bakery


def digest(token):
    return sha256(token.encode("ascii")).hexdigest()


class MemoryFirestore:
    """Model the document and transaction operations used by the adapter."""

    def __init__(self):
        self.documents = {}

    def collection(self, name):
        return MemoryReference(self.documents, (name,))

    def transaction(self, *, read_only=False):
        operations = []

        class Transaction:
            def create(self, ref, data):
                operations.append(lambda: ref.create(data))

            def set(self, ref, data, *, merge):
                self.update(ref, data) if merge else operations.append(
                    lambda: ref.documents.__setitem__(ref.path, data),
                )

            def update(self, ref, data):
                def apply():
                    record = ref.documents[ref.path]
                    for key, value in data.items():
                        top, _, nested = key.partition(".")
                        if nested:
                            record[top][nested] = value
                        else:
                            record[top] = value

                operations.append(apply)

            def delete(self, ref):
                operations.append(lambda: ref.documents.pop(ref.path))

            def commit(self):
                for operation in operations:
                    operation()

        return Transaction()


class MemoryReference:
    def __init__(self, documents, path):
        self.documents = documents
        self.path = path
        self.id = path[-1]

    def __deepcopy__(self, _memo):
        # Like the SDK, references identify documents rather than copying them.
        return self

    def document(self, name):
        return MemoryReference(self.documents, (*self.path, name))

    collection = document

    def create(self, data, **_kwargs):
        assert self.path not in self.documents
        self.documents[self.path] = copy.deepcopy(data)

    def get(self, field_paths=None, **_kwargs):
        data = copy.deepcopy(self.documents.get(self.path))
        if data is None:
            return Mock(exists=False, id=self.id)
        if field_paths is not None:
            data = {key: data[key] for key in field_paths if key in data}
        return Mock(exists=True, id=self.id, to_dict=Mock(return_value=data), get=Mock(side_effect=data.__getitem__))


def commit_after(function):
    def run(transaction):
        result = function(transaction)
        transaction.commit()
        return result
    return run


class SharingTests(unittest.TestCase):
    def setUp(self):
        self.database = MemoryFirestore()
        self.store = FirestoreProjectStore(self.database)
        self.enterContext(patch("backend.project_storage.firestore.transactional", side_effect=commit_after))
        self.enterContext(patch.dict(app.config, PROJECT_STORE=self.store))
        self.enterContext(patch.object(auth, "_get_firebase_app", return_value=object()))
        self.verifier = self.enterContext(patch.object(
            auth.firebase_auth, "verify_id_token", side_effect=lambda token, **_: {"uid": token},
        ))
        self.client = app.test_client()
        self.owner = {"Authorization": "Bearer owner-a"}
        self.other = {"Authorization": "Bearer owner-b"}
        result = self.client.post("/api/projects", json=bakery(), headers=self.owner)
        self.assertEqual(result.status_code, 201)
        self.project = result.json
        self.project_url = "/api/projects/" + self.project["id"]
        self.manage_url = self.project_url + "/share"

    def generate(self):
        response = self.client.post(self.manage_url, headers=self.owner)
        self.assertEqual(response.status_code, 201)
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        return response.json

    def resolve(self, token):
        return self.client.post("/api/shared-projects/resolve", json={"token": token})

    def test_management_requires_authentication_and_the_project_owner(self):
        for method in ("GET", "POST", "DELETE"):
            with self.subTest(method=method):
                response = self.client.open(self.manage_url, method=method)
                self.assertEqual((response.status_code, response.json["code"]), (401, "UNAUTHORIZED"))
                response = self.client.open(self.manage_url, method=method, headers=self.other)
                self.assertEqual((response.status_code, response.json), (404, {"error": "Project not found."}))
        self.assertEqual(self.client.get(self.manage_url, headers=self.owner).json,
                         {"status": "inactive", "expires_at": None})
        self.assertEqual(len(self.database.documents), 1)

    def test_generation_hashes_token_and_public_projection_is_exact(self):
        link = self.generate()
        self.assertEqual(set(link), {"status", "expires_at", "token"})
        self.assertEqual(link["status"], "active")
        self.assertRegex(link["token"], r"^[A-Za-z0-9_-]{43}$")
        expires = datetime.fromisoformat(link["expires_at"])
        self.assertAlmostEqual((expires - datetime.now(timezone.utc)).total_seconds(),
                               timedelta(days=7).total_seconds(), delta=5)
        lookup_path = ("project_share_links", digest(link["token"]))
        self.assertEqual(set(self.database.documents[lookup_path]), {"project"})
        self.assertNotIn(link["token"], repr(self.database.documents))
        self.assertEqual(self.client.get(self.manage_url, headers=self.owner).json,
                         {"status": "active", "expires_at": link["expires_at"]})
        self.verifier.reset_mock()
        response = self.resolve(link["token"])
        self.verifier.assert_not_called()
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        self.assertEqual(response.headers["Referrer-Policy"], "no-referrer")
        self.assertEqual(response.json, {
            "project_title": "Bakery website", "questions": ["When should the website launch?"],
        })
        self.assertEqual(self.client.get(self.project_url, headers=self.owner).json, self.project)

    def test_replacement_revocation_and_project_deletion_disable_old_links(self):
        first = self.generate()
        second = self.generate()
        self.assertNotEqual(first["token"], second["token"])
        self.assertEqual(self.resolve(first["token"]).json["code"], "SHARE_REVOKED")
        for _ in range(2):
            response = self.client.delete(self.manage_url, headers=self.owner)
            self.assertEqual((response.status_code, response.json), (200, {
                "status": "revoked", "expires_at": second["expires_at"],
            }))
        self.assertEqual(self.resolve(second["token"]).status_code, 410)
        third = self.generate()
        self.assertEqual(self.client.delete(self.project_url, headers=self.owner).status_code, 200)
        response = self.resolve(third["token"])
        self.assertEqual((response.status_code, response.json["code"]), (410, "SHARE_REVOKED"))

    def test_expiration_is_enforced_at_boundary(self):
        link = self.generate()
        expiry = datetime.fromisoformat(link["expires_at"])
        with patch("backend.project_storage.datetime") as clock:
            clock.now.return_value = expiry - timedelta(microseconds=1)
            self.assertEqual(self.resolve(link["token"]).status_code, 200)
            clock.now.return_value = expiry
            self.assertEqual(self.client.get(self.manage_url, headers=self.owner).json["status"], "expired")
            response = self.resolve(link["token"])
        self.assertEqual((response.status_code, response.json["code"]), (410, "SHARE_EXPIRED"))

    def test_saved_updates_keep_link_and_publish_current_selection_in_order(self):
        link = self.generate()
        body = bakery()
        body["brief"]["project_title"] = "Updated bakery"
        body["questions"][1]["selected"] = True
        body["questions"].reverse()
        self.assertEqual(self.client.put(self.project_url, headers=self.owner, json=body).status_code, 200)
        self.assertEqual(self.resolve(link["token"]).json, {
            "project_title": "Updated bakery",
            "questions": ["Who is the main contact?", "When should the website launch?"],
        })
        body["questions"] = []
        self.assertEqual(self.client.put(self.project_url, headers=self.owner, json=body).status_code, 200)
        self.assertEqual(self.resolve(link["token"]).json, {"project_title": "Updated bakery", "questions": []})

    def test_invalid_requests_and_storage_failures_do_not_disclose_details(self):
        for body in ({}, {"token": "a" * 42}, {"token": "x" * 43}, {"token": "a" * 5000},
                     {"token": 42}, {"token": "a" * 43, "owner": "owner-a"}):
            response = self.client.post("/api/shared-projects/resolve", json=body)
            self.assertEqual((response.status_code, response.json["code"]), (404, "SHARE_INVALID"))
        for method, operation in (("GET", "share_status"), ("POST", "generate_share"), ("DELETE", "revoke_share")):
            with patch.object(self.store, operation, side_effect=ServiceUnavailable("private details")):
                response = self.client.open(self.manage_url, method=method, headers=self.owner)
                self.assertEqual((response.status_code, response.json), (503, {"error": "Project storage unavailable."}))
        with patch.object(self.store, "resolve_share", side_effect=ServiceUnavailable("private details")):
            response = self.resolve("a" * 43)
        self.assertEqual((response.status_code, response.json), (503, {"error": "Project storage unavailable."}))

    def test_page_is_public_and_sets_privacy_headers(self):
        with self.client.get("/share") as response:
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.headers["Cache-Control"], "no-store")
            self.assertEqual(response.headers["Referrer-Policy"], "no-referrer")
            self.assertIn("frame-ancestors 'none'", response.headers["Content-Security-Policy"])
            self.assertIn(b"/share.js", response.data)
            self.assertNotIn(b"/auth.js", response.data)
