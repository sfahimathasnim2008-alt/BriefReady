"""F6 contract tests using verified test identities and isolated storage."""

import json
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

from google.api_core.exceptions import Aborted, ServiceUnavailable

from backend import auth
from backend.app import app
from backend.brief import create_brief
from backend.project_storage import FirestoreProjectStore
from backend.projects import MAX_PROJECT_BYTES, MAX_PROJECT_REQUEST_BYTES


def bakery():
    original = {
        "original_text": "I need a bakery website.",
        "analysis_mode": "fallback",
        "project_type": "Website",
        "confirmed": [{"requirement": "bakery website", "evidence": "bakery website"}],
        "unclear": [],
        "missing": [{"requirement": "Timeline", "reason": "When should the website launch?"}],
    }
    brief = create_brief(original, original["original_text"])
    brief["project_title"] = "Bakery website"
    return {
        "brief": brief,
        "questions": [
            {"id": "q-1", "requirement_ids": ["req-2"], "question": "When should the website launch?",
             "source": "fallback", "selected": True},
            {"id": "manual-1", "requirement_ids": [], "question": "Who is the main contact?",
             "source": "manual", "selected": False},
        ],
    }


class FakeStore:
    def __init__(self):
        self.documents = {}
        self.revision = 0

    def now(self):
        self.revision += 1
        return f"2026-12-30T09:00:00.{self.revision:06d}Z"

    def create(self, uid, payload, title):
        project_id = uuid4().hex
        now = self.now()
        value = {"id": project_id, **json.loads(payload), "created_at": now, "updated_at": now}
        self.documents[uid, project_id] = value
        return value

    def list(self, uid):
        projects = []
        for (owner, _), value in self.documents.items():
            if owner == uid:
                projects.append({
                    "id": value["id"], "project_title": value["brief"]["project_title"],
                    "created_at": value["created_at"], "updated_at": value["updated_at"],
                })
        return sorted(projects, key=lambda item: item["updated_at"], reverse=True)

    def get(self, uid, project_id):
        return self.documents.get((uid, project_id))

    def replace(self, uid, project_id, payload, title):
        previous = self.get(uid, project_id)
        if previous is None:
            return None
        value = {**previous, **json.loads(payload), "updated_at": self.now()}
        self.documents[uid, project_id] = value
        return value

    def delete(self, uid, project_id):
        return self.documents.pop((uid, project_id), None) is not None


class ProjectAPITests(unittest.TestCase):
    def setUp(self):
        self.store = FakeStore()
        self.enterContext(patch.dict(app.config, PROJECT_STORE=self.store))
        self.enterContext(patch.object(auth, "_get_firebase_app", return_value=object()))
        self.verify = self.enterContext(patch.object(
            auth.firebase_auth, "verify_id_token", side_effect=lambda token, **_: {"uid": token},
        ))
        self.client = app.test_client()
        self.client.environ_base["HTTP_AUTHORIZATION"] = "Bearer owner-a"

    def test_lifecycle_and_sorted_summaries(self):
        self.assertEqual(self.client.get("/api/projects").json, {"projects": []})
        body = bakery()
        created = self.client.post("/api/projects", json=body)
        self.assertEqual(created.status_code, 201)
        self.assertEqual(created.headers["Cache-Control"], "no-store")
        first = created.json
        url = "/api/projects/" + first["id"]
        self.assertEqual(first, {**body, "id": first["id"], "created_at": first["created_at"],
                                 "updated_at": first["created_at"]})
        self.assertEqual(self.client.get(url).json, first)
        second = self.client.post("/api/projects", json=body).json
        self.assertEqual([p["id"] for p in self.client.get("/api/projects").json["projects"]],
                         [second["id"], first["id"]])
        body["brief"]["requirements"][1]["requirement"] = "Launch deadline"
        body["brief"]["project_title"] = "Bakery redesign"
        body["questions"].reverse()
        body["questions"][0]["selected"] = True
        body["questions"][1]["question"] = "When should the redesign launch?"
        updated = self.client.put(url, json=body)
        self.assertEqual(updated.status_code, 200)
        self.assertEqual(updated.json["created_at"], first["created_at"])
        self.assertGreater(updated.json["updated_at"], first["updated_at"])
        body["brief"]["requirements"][1]["source"] = "manual"
        self.assertEqual(self.client.get(url).json, {**updated.json, **body})
        self.assertEqual(self.client.get("/api/projects").json["projects"][0], {
            "id": first["id"], "project_title": "Bakery redesign",
            "created_at": first["created_at"], "updated_at": updated.json["updated_at"],
        })
        deleted = self.client.delete(url)
        self.assertEqual(deleted.status_code, 200)
        self.assertEqual(deleted.json, {"message": "Project deleted successfully."})
        for method in ("get", "put", "delete"):
            self.assertEqual(self.client.open(url, method=method, json=body).status_code, 404)

    def test_other_account_and_invalid_paths(self):
        body = bakery()
        first = self.client.post("/api/projects", json=body).json
        url = "/api/projects/" + first["id"]
        other = {"Authorization": "Bearer owner-b"}
        self.assertEqual(self.client.get("/api/projects", headers=other).json, {"projects": []})
        for method in ("get", "put", "delete"):
            response = self.client.open(url, method=method, headers=other, json=body)
            missing = self.client.open("/api/projects/" + uuid4().hex, method=method, json=body)
            self.assertEqual((response.status_code, response.json), (404, missing.json))
            for suffix in ("..", "__bad__", "nested/id", "x" * 2000):
                self.assertEqual(self.client.open("/api/projects/" + suffix, method=method).status_code, 404)
        self.assertEqual(self.client.get(url).json, first)

    def test_f5_authentication_on_every_endpoint(self):
        url = "/api/projects/" + uuid4().hex
        for method, path in (("post", "/api/projects"), ("get", "/api/projects"),
                             ("get", url), ("put", url), ("delete", url)):
            self.verify.side_effect = auth.firebase_auth.ExpiredIdTokenError("expired", None)
            for headers, code in (({"Authorization": ""}, "UNAUTHORIZED"), ({}, "TOKEN_EXPIRED")):
                response = self.client.open(path, method=method, headers=headers)
                self.assertEqual((response.status_code, response.json["code"]), (401, code))
            self.verify.side_effect = RuntimeError("private details")
            response = self.client.open(path, method=method)
            self.assertEqual((response.status_code, response.json["code"]), (503, "AUTH_UNAVAILABLE"))
        self.assertEqual(self.store.documents, {})

    def test_storage_failures_are_generic_for_all_operations(self):
        url = "/api/projects/" + uuid4().hex
        for operation, method, path in (("create", "post", "/api/projects"), ("list", "get", "/api/projects"),
                                        ("get", "get", url), ("replace", "put", url), ("delete", "delete", url)):
            with patch.object(self.store, operation, side_effect=ServiceUnavailable("private details")):
                response = self.client.open(path, method=method, json=bakery())
                self.assertEqual((response.status_code, response.json), (503, {"error": "Project storage unavailable."}))

    def test_exhausted_transaction_retries_return_503(self):
        def exhausted(*args):
            raise ValueError("retry limit") from Aborted("write contention")

        url = "/api/projects/" + uuid4().hex
        with patch.object(self.store, "replace", side_effect=exhausted):
            response = self.client.put(url, json=bakery())
        self.assertEqual((response.status_code, response.json), (503, {"error": "Project storage unavailable."}))

    def test_invalid_payloads(self):
        for data, content_type in (("{", "application/json"), ("[]", "application/json"), ("{}", "text/plain")):
            self.assertEqual(self.client.post("/api/projects", data=data, content_type=content_type).status_code, 400)
        for field in ("uid", "owner", "email", "id", "created_at", "updated_at"):
            self.assertEqual(self.client.post("/api/projects", json={**bakery(), field: "forged"}).status_code, 400)
        for field, value in (
            ("id", "manual-1"), ("id", "\t"), ("id", 123), ("question", "   "), ("question", None),
            ("source", "other"), ("selected", 1), ("requirement_ids", []), ("requirement_ids", "req-2"),
            ("requirement_ids", ["req-1"]), ("requirement_ids", ["unknown"]), ("requirement_ids", [{}]),
            ("requirement_ids", ["req-2", "req-2"]), ("unknown", True),
        ):
            with self.subTest(field=field, value=value):
                body = bakery()
                body["questions"][0][field] = value
                self.assertEqual(self.client.post("/api/projects", json=body).status_code, 400)
        invalid_brief = bakery()
        invalid_brief["brief"]["original_analysis"]["confirmed"][0]["evidence"] = "invented evidence"
        self.assertEqual(self.client.post("/api/projects", json=invalid_brief).status_code, 400)
        for questions in (None, {}, [None], [{}]):
            self.assertEqual(self.client.post("/api/projects", json={**bakery(), "questions": questions}).status_code, 400)
        self.assertEqual(self.store.documents, {})

    def test_empty_and_long_saved_questions(self):
        body = bakery()
        body["questions"][0]["question"] = "Q" * 2032
        response = self.client.post("/api/projects", json=body)
        self.assertEqual(response.status_code, 201)
        url = "/api/projects/" + response.json["id"]
        self.assertEqual(self.client.get(url).json["questions"], body["questions"])
        body["questions"] = []
        self.assertEqual(self.client.put(url, json=body).status_code, 200)
        self.assertEqual(self.client.get(url).json["questions"], [])

    def test_normalized_limit_and_failed_update_preserve_old_copy(self):
        body = bakery()
        body["questions"][0]["question"] = ""
        overhead = len(json.dumps(body, separators=(",", ":")))
        count, remainder = divmod(MAX_PROJECT_BYTES - overhead, 4)
        body["questions"][0]["question"] = "🍞" * count + "a" * remainder
        response = self.client.post("/api/projects", json=body)
        self.assertEqual(response.status_code, 201)
        url = "/api/projects/" + response.json["id"]
        body["questions"][0]["question"] += "a"
        self.assertEqual(self.client.put(url, json=body).status_code, 413)
        self.assertEqual(self.client.post("/api/projects", json=body).status_code, 413)
        self.assertEqual(self.client.get(url).json, response.json)
        response = self.client.post("/api/projects", data=b" " * (MAX_PROJECT_REQUEST_BYTES + 1),
                                    content_type="application/json")
        self.assertEqual(response.status_code, 413)
        self.assertIn("error", response.json)


class FirestoreAdapterTests(unittest.TestCase):
    def test_scoped_paths_projection_and_missing_transaction_writes(self):
        client = Mock()
        store = FirestoreProjectStore(client)
        owners = client.collection.return_value
        projects = owners.document.return_value.collection.return_value
        document = projects.document.return_value
        document.get.return_value.exists = False
        transaction = client.transaction.return_value
        project_id = uuid4().hex

        with patch("backend.project_storage.firestore.transactional", side_effect=lambda func: func):
            self.assertIsNone(store.replace("a/b", project_id, b"{}", "Title"))
            self.assertFalse(store.delete("a/b", project_id))
        transaction.update.assert_not_called()
        transaction.delete.assert_not_called()
        owners.document.assert_called_with("uid_YS9i")
        owners.document.return_value.collection.assert_called_with("projects")
        projects.document.assert_called_with(project_id)
        client.collection.assert_called_with("project_owners")
        ordered = projects.order_by.return_value
        ordered.select.return_value.stream.return_value = []
        self.assertEqual(store.list("a/b"), [])
        projects.order_by.assert_called_once_with("updated_at", direction="DESCENDING")
        ordered.select.assert_called_once_with(("project_title", "created_at", "updated_at"))

    def test_writes_round_trip_payload_and_preserve_creation_timestamp(self):
        client = Mock()
        store = FirestoreProjectStore(client)
        projects = client.collection.return_value.document.return_value.collection.return_value
        document = projects.document.return_value
        document.id = uuid4().hex
        body = bakery()
        body["brief"]["project_title"] = "Bakery \ud800"
        payload = json.dumps(body).encode()
        created = store.create("owner-a", payload, body["brief"]["project_title"])
        self.assertEqual(created["brief"], body["brief"])
        self.assertEqual(created["questions"], body["questions"])
        record = document.create.call_args.args[0]
        self.assertEqual(record["payload"], payload)

        snapshot = document.get.return_value
        snapshot.exists = True
        snapshot.to_dict.return_value = record
        snapshot.get.side_effect = record.__getitem__
        self.assertEqual(store.get("owner-a", document.id), created)

        body["questions"] = []
        replacement = json.dumps(body).encode()
        transaction = client.transaction.return_value
        with patch("backend.project_storage.firestore.transactional", side_effect=lambda func: func):
            updated = store.replace("owner-a", document.id, replacement, body["brief"]["project_title"])
            self.assertTrue(store.delete("owner-a", document.id))
        self.assertEqual(updated["id"], created["id"])
        self.assertEqual(updated["created_at"], created["created_at"])
        self.assertGreater(updated["updated_at"], created["updated_at"])
        self.assertEqual(updated["questions"], [])
        self.assertEqual(transaction.update.call_args.args[1]["payload"], replacement)
        transaction.delete.assert_called_once_with(document)

    def test_storage_client_has_explicit_project_and_separate_adc(self):
        from backend import project_storage

        self.addCleanup(project_storage._firestore_store.cache_clear)
        project_storage._firestore_store.cache_clear()
        with patch.dict("os.environ", FIREBASE_PROJECT_ID="offline-test", FIRESTORE_EMULATOR_HOST=""):
            with patch.object(project_storage.firestore, "Client") as constructor:
                store = project_storage.get_project_store()
                self.assertIs(store, project_storage.get_project_store())
                constructor.assert_called_once_with(project="offline-test", database="(default)")
            with patch.dict("os.environ", FIRESTORE_EMULATOR_HOST="localhost:8080"):
                with self.assertRaises(RuntimeError):
                    project_storage.get_project_store()
