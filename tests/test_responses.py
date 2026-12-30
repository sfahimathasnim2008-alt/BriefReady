"""F8 routes against the real storage adapter with an isolated document store."""

import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from backend import auth
from backend.app import app
from backend.project_storage import FirestoreProjectStore
from tests.test_projects import bakery
from tests.test_sharing import MemoryFirestore, MemoryReference, commit_after


class ResponseQuery:
    def __init__(self, reference):
        self.reference = reference
        self.after = None
        self.size = None

    def order_by(self, field, direction="ASCENDING"):
        assert (field, direction) == ("__name__", "DESCENDING")
        return self

    def start_after(self, snapshot):
        self.after = snapshot.id
        return self

    def limit(self, size):
        self.size = size
        return self

    def stream(self, **_kwargs):
        ref = self.reference
        children = [
            ref.document(path[-1]).get() for path in ref.documents
            if path[:-1] == ref.path
        ]
        children.sort(key=lambda item: item.id, reverse=True)
        children.sort(key=lambda item: item.get("created_at"), reverse=True)
        if self.after:
            start = next(index for index, child in enumerate(children) if child.id == self.after)
            children = children[start + 1:]
        return iter(children[:self.size])


class ResponsesTests(unittest.TestCase):
    def setUp(self):
        self.database = MemoryFirestore()
        self.store = FirestoreProjectStore(self.database)
        self.enterContext(patch.object(
            MemoryReference, "order_by", lambda ref, field, direction: ResponseQuery(ref), create=True,
        ))
        self.enterContext(patch("backend.project_storage.firestore.transactional", side_effect=commit_after))
        self.enterContext(patch.dict(app.config, PROJECT_STORE=self.store))
        self.enterContext(patch.object(auth, "_get_firebase_app", return_value=object()))
        self.enterContext(patch.object(auth.firebase_auth, "verify_id_token", side_effect=lambda token, **_: {"uid": token}))
        self.client = app.test_client()
        self.owner = {"Authorization": "Bearer owner-a"}
        self.other = {"Authorization": "Bearer owner-b"}
        self.body = bakery()
        self.body["questions"][1]["selected"] = True
        self.body["questions"].append({
            "id": "unselected", "question": "Private unanswered question", "requirement_ids": ["req-2"],
            "source": "fallback", "selected": False,
        })
        saved = self.client.post("/api/projects", headers=self.owner, json=self.body).json
        self.project = "/api/projects/" + saved["id"]
        self.responses = self.project + "/responses"
        self.updated_at = saved["updated_at"]
        self.link = self.client.post(self.project + "/share", headers=self.owner).json
        self.form = self.read_form().json
        self.linked, self.manual = [item["id"] for item in self.form["questions"]]

    def read_form(self, token=None):
        return self.client.post("/api/shared-projects/response-form", json={
            "token": self.link["token"] if token is None else token,
        })

    def submit(self, answers, *, revision=None, token=None):
        return self.client.post("/api/shared-projects/responses", json={
            "token": self.link["token"] if token is None else token,
            "revision": self.form["revision"] if revision is None else revision,
            "answers": [{"question_id": key, "answer": value} for key, value in answers],
        })

    def listing(self):
        return self.client.get(self.responses, headers=self.owner).json

    def decide(self, response_id, key, decision, changes=(), headers=None):
        return self.client.put(f"{self.responses}/{response_id}/answers/{key}",
                               headers=self.owner if headers is None else headers,
                               json={"decision": decision, "changes": list(changes)})

    def saved(self):
        return self.client.get(self.project, headers=self.owner).json

    def test_partial_unicode_answers_exact_and_duplicate_is_idempotent(self):
        self.assertEqual(set(self.form), {"project_title", "questions", "revision"})
        self.assertEqual(len(self.form["questions"]), 2)
        self.assertEqual(set(self.form["questions"][0]), {"id", "question"})
        self.assertNotEqual(self.linked, "q-1")
        text = " \nJune 5?\t🥐  "
        submitted = self.submit([(self.linked, text), (self.manual, " \t ")])
        self.assertEqual(submitted.status_code, 201)
        self.assertEqual(submitted.headers["Cache-Control"], "no-store")
        repeat = self.submit([(self.linked, text)])
        self.assertEqual((repeat.status_code, repeat.json), (200, {**submitted.json, "duplicate": True}))
        self.assertNotIn(self.link["token"], repr(self.database.documents))
        listing = self.listing()
        self.assertEqual(listing["counts"], {"pending": 1, "accepted": 0, "rejected": 0})
        answer = listing["responses"][0]["answers"][0]
        self.assertEqual(answer["answer"], text)
        self.assertEqual(answer["requirements"], [{"id": "req-2", "requirement": "Timeline"}])
        self.assertEqual(answer["status"], "pending")
        self.assertNotIn("fingerprint", repr(listing))
        self.assertEqual(self.saved()["brief"], self.body["brief"])

    def test_bad_ids_blanks_and_oversize_leave_no_submission(self):
        for answers in ([(self.linked, " ")], [(self.linked, "x"), (self.linked, "y")],
                        [("a" * 64, "x")], [(self.linked, "x" * 2001)], [(self.linked, False)]):
            with self.subTest(answers=len(answers)):
                self.assertEqual(self.submit(answers).status_code, 400)
        self.assertEqual(self.listing()["responses"], [])

    def test_expired_invalid_revoked_rotated_and_deleted_links(self):
        for action in (self.read_form, lambda token=None: self.submit([(self.linked, "x")], token=token)):
            self.assertEqual(action("x" * 43).json["code"], "SHARE_INVALID")
        with patch("backend.project_storage.datetime") as clock:
            clock.now.return_value = datetime.fromisoformat(self.link["expires_at"])
            self.assertEqual(self.read_form().json["code"], "SHARE_EXPIRED")
            self.assertEqual(self.submit([(self.linked, "x")]).json["code"], "SHARE_EXPIRED")
        self.client.post(self.project + "/share", headers=self.owner)
        self.assertEqual(self.submit([(self.linked, "x")]).json["code"], "SHARE_REVOKED")
        self.link = self.client.post(self.project + "/share", headers=self.owner).json
        self.client.delete(self.project + "/share", headers=self.owner)
        self.assertEqual(self.read_form().json["code"], "SHARE_REVOKED")
        self.link = self.client.post(self.project + "/share", headers=self.owner).json
        self.client.delete(self.project, headers=self.owner)
        self.assertEqual(self.submit([(self.linked, "x")]).json["code"], "SHARE_REVOKED")
        self.assertEqual(self.client.get(self.responses, headers=self.owner).status_code, 404)

    def test_review_is_private_and_only_explicit_linked_changes_apply(self):
        response_id = self.submit([(self.linked, "Maybe June 5?"), (self.manual, "Pat")]).json["id"]
        change = {"requirement_id": "req-2", "requirement": "Confirm the proposed June 5 launch with Pat."}
        self.assertEqual(self.client.get(self.responses).status_code, 401)
        self.assertEqual(self.client.get(self.responses, headers=self.other).status_code, 404)
        self.assertEqual(self.decide(response_id, self.linked, "accepted", [change], headers=self.other).status_code, 404)
        self.assertEqual(self.decide(response_id, self.linked, "accepted", [change], headers={}).status_code, 401)
        self.assertEqual(self.decide(response_id, self.linked, "accepted").status_code, 400)
        unrelated = {**change, "requirement_id": "req-1"}
        self.assertEqual(self.decide(response_id, self.linked, "accepted", [unrelated]).status_code, 400)
        self.assertEqual(self.decide(response_id, self.manual, "accepted", [change]).status_code, 400)
        approved = self.decide(response_id, self.linked, "accepted", [change])
        self.assertEqual(approved.status_code, 200)
        self.assertEqual(approved.json["status"], "accepted")
        self.assertNotEqual(approved.json["project_updated_at"], self.updated_at)
        self.assertEqual(self.decide(response_id, self.linked, "accepted", [change]).status_code, 409)
        ignored = self.decide(response_id, self.manual, "rejected")
        self.assertEqual(ignored.json["counts"], {"pending": 0, "accepted": 1, "rejected": 1})
        saved = self.saved()
        self.assertEqual(saved["brief"]["original_analysis"], self.body["brief"]["original_analysis"])
        self.assertEqual(saved["brief"]["requirements"][0], self.body["brief"]["requirements"][0])
        self.assertEqual(saved["questions"], self.body["questions"])
        item = saved["brief"]["requirements"][1]
        self.assertEqual((item["requirement"], item["category"], item["source"]),
                         (change["requirement"], "missing", "manual"))
        reviewed = self.listing()["responses"][0]["answers"]
        self.assertEqual((reviewed[0]["answer"], reviewed[0]["status"], reviewed[0]["changes"]),
                         ("Maybe June 5?", "accepted", [change]))
        self.assertEqual(reviewed[1]["status"], "rejected")
        self.assertEqual(self.read_form().json["questions"], self.form["questions"])

    def test_manual_unlinked_acknowledgment_does_not_modify_brief(self):
        response_id = self.submit([(self.manual, "Pat")]).json["id"]
        before = self.saved()
        accepted = self.decide(response_id, self.manual, "accepted")
        self.assertEqual(accepted.json["status"], "accepted")
        self.assertEqual(self.saved(), before)

    def test_f6_updates_invalidate_forms_and_reviews_and_conditionally_prevent_undo(self):
        response_id = self.submit([(self.linked, "Monday")]).json["id"]
        self.body["questions"][0]["question"] = "Which day and time?"
        newer = self.client.put(self.project, headers=self.owner, json=self.body)
        self.assertEqual(newer.status_code, 200)
        self.assertEqual(self.submit([(self.linked, "Tuesday")]).status_code, 409)
        self.assertTrue(self.listing()["responses"][0]["answers"][0]["stale"])
        edit = {"requirement_id": "req-2", "requirement": "Launch Monday"}
        self.assertEqual(self.decide(response_id, self.linked, "accepted", [edit]).status_code, 409)
        self.assertEqual(self.decide(response_id, self.linked, "rejected").status_code, 200)
        old = {**self.owner, "If-Match": '"' + self.updated_at + '"'}
        self.assertEqual(self.client.put(self.project, headers=old, json=self.body).json["code"], "PROJECT_STALE")
        self.assertEqual(self.saved(), newer.json)

    def test_overlapping_requirements_make_other_answers_stale_but_not_unlinked_answers(self):
        first = self.submit([(self.linked, "Monday"), (self.manual, "Pat")]).json["id"]
        second = self.submit([(self.linked, "Tuesday")]).json["id"]
        edit = {"requirement_id": "req-2", "requirement": "Launch Monday"}
        self.assertEqual(self.decide(first, self.linked, "accepted", [edit]).status_code, 200)
        self.assertEqual(self.decide(second, self.linked, "accepted", [edit]).status_code, 409)
        self.assertEqual(self.decide(first, self.manual, "accepted").status_code, 200)
        self.assertEqual(self.listing()["counts"], {"pending": 1, "accepted": 2, "rejected": 0})

    def test_a_requirement_changed_and_restored_is_still_a_new_version(self):
        old = self.submit([(self.linked, "An older proposal")]).json["id"]
        first = self.submit([(self.linked, "Friday")]).json["id"]
        self.assertEqual(self.decide(first, self.linked, "accepted", [
            {"requirement_id": "req-2", "requirement": "Friday"},
        ]).status_code, 200)
        revision = self.read_form().json["revision"]
        restore = self.submit([(self.linked, "Reconsider timing")], revision=revision).json["id"]
        self.assertEqual(self.decide(restore, self.linked, "accepted", [
            {"requirement_id": "req-2", "requirement": "Timeline"},
        ]).status_code, 200)
        self.assertEqual(self.saved()["brief"], self.body["brief"])
        self.assertEqual(self.decide(old, self.linked, "accepted", [
            {"requirement_id": "req-2", "requirement": "An older proposal"},
        ]).status_code, 409)

    def test_pagination_retains_global_counts_and_scopes_cursor(self):
        for index in range(22):
            self.assertEqual(self.submit([(self.manual, str(index))]).status_code, 201)
        first = self.listing()
        self.assertEqual(len(first["responses"]), 20)
        self.assertEqual(first["counts"]["pending"], 22)
        second = self.client.get(self.responses, headers=self.owner, query_string={"after": first["next_cursor"]}).json
        self.assertEqual(len(second["responses"]), 2)
        self.assertIsNone(second["next_cursor"])
        self.assertEqual(second["counts"], first["counts"])
        self.assertFalse(set(item["id"] for item in first["responses"]) &
                         set(item["id"] for item in second["responses"]))
        self.assertEqual(self.client.get(self.responses, headers=self.owner, query_string={"after": "f" * 64}).status_code, 400)

    def test_storage_unavailable_error_is_generic(self):
        from google.api_core.exceptions import ServiceUnavailable

        with patch.object(self.store, "submit_response", side_effect=ServiceUnavailable("private details")):
            response = self.submit([(self.linked, "Monday")])
        self.assertEqual((response.status_code, response.json), (503, {"error": "Project storage unavailable."}))

    def test_pagination_at_identical_timestamps_uses_descending_id_tiebreaker(self):
        with patch("backend.project_storage.datetime") as clock:
            # Keep the frozen time within the active link's seven-day window.
            clock.now.return_value = datetime.fromisoformat(self.link["expires_at"]) - timedelta(days=1)
            for index in range(22):
                self.assertEqual(self.submit([(self.manual, str(index))]).status_code, 201)
        first = self.listing()
        second = self.client.get(self.responses, headers=self.owner, query_string={"after": first["next_cursor"]}).json
        ids = [item["id"] for page in (first, second) for item in page["responses"]]
        self.assertEqual(ids, sorted(set(ids), reverse=True))
        self.assertEqual(len(ids), 22)
