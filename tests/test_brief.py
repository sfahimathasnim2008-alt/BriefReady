import copy
import unittest

from backend.app import app
from backend.brief import MAX_ANALYSIS_BODY_BYTES, MAX_BRIEF_BODY_BYTES
from tests.auth_fixtures import authenticated_client


CREATE = "/api/brief/create"
VALIDATE = "/api/brief/validate"

ANALYSIS = {
    "original_text": "Build a bakery website with a menu. Online orders might come later.",
    "analysis_mode": "ai",
    "project_type": "Bakery Website",
    "confirmed": [{"requirement": "Show the menu", "evidence": "a menu"}],
    "unclear": [{
        "requirement": "Online orders",
        "evidence": "Online orders might come later",
        "reason": "Timing is uncertain",
    }],
    "missing": [{"requirement": "Hosting", "reason": "Hosting is unspecified"}],
}


class BriefEndpointTests(unittest.TestCase):
    def setUp(self):
        self.client = authenticated_client(self)

    def assert_invalid(self, response):
        self.assertEqual(response.status_code, 400, response.get_data(as_text=True))
        self.assertIsInstance(response.get_json()["error"], str)

    def create(self, analysis=ANALYSIS):
        response = self.client.post(CREATE, json=analysis)
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        return response.get_json()

    def validate(self, brief):
        response = self.client.post(VALIDATE, json=brief)
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        return response.get_json()

    def test_create_from_real_f2_responses(self):
        responses = (
            self.client.post("/api/validate-analysis", json={
                "request_text": ANALYSIS["original_text"], "analysis": ANALYSIS,
            }),
            self.client.post("/api/fallback-analysis", json={
                "request_text": ANALYSIS["original_text"],
            }),
        )
        for response, mode in zip(responses, ("ai", "fallback")):
            with self.subTest(mode=mode):
                self.assertEqual(response.status_code, 200)
                analysis = response.get_json()
                brief = self.create(analysis)
                self.assertEqual(set(brief), {"project_title", "original_analysis", "requirements"})
                self.assertEqual(brief["project_title"], analysis["project_type"])
                self.assertEqual(brief["original_analysis"], analysis)
                expected = []
                for category in ("confirmed", "unclear", "missing"):
                    for entry in analysis[category]:
                        entry_id = f"req-{len(expected) + 1}"
                        expected.append({
                            "id": entry_id,
                            "requirement": entry["requirement"],
                            "category": category,
                            "source": mode,
                            "original_requirement_id": entry_id,
                            "evidence": entry.get("evidence"),
                            "reason": entry.get("reason"),
                        })
                self.assertEqual(brief["requirements"], expected)
                self.assertEqual(self.validate(brief), brief)

    def test_title_reorder_delete_edit_recategorize_and_add(self):
        brief = self.create()
        confirmed, unclear, _ = brief["requirements"]
        confirmed["requirement"] = "Show prices alongside the menu"
        unclear["category"] = "missing"
        new = {
            "id": "custom-1",
            "requirement": "Add contact details",
            "category": "confirmed",
            "source": "fallback",
            "original_requirement_id": None,
            "evidence": "Client-supplied evidence",
            "reason": None,
        }
        brief["project_title"] = "Bakery Launch"
        brief["requirements"] = [unclear, new, confirmed]

        output = self.validate(brief)
        self.assertEqual(output["project_title"], "Bakery Launch")
        self.assertEqual(output["original_analysis"], ANALYSIS)
        self.assertEqual(output["requirements"], [
            {**entry, "source": "manual", "evidence": None}
            for entry in brief["requirements"]
        ])
        self.assertEqual(self.validate(output), output)

    def test_current_source_and_evidence_are_derived_from_original(self):
        brief = self.create({**ANALYSIS, "analysis_mode": "fallback"})
        brief["requirements"][0].update(source="manual", evidence="Altered evidence")
        brief["requirements"][1]["reason"] = "Ask the client about launch timing"

        confirmed, unclear, _ = self.validate(brief)["requirements"]
        self.assertEqual(confirmed["source"], "fallback")
        self.assertEqual(confirmed["evidence"], "a menu")
        self.assertEqual(unclear["source"], "manual")
        self.assertIsNone(unclear["evidence"])
        self.assertEqual(unclear["original_requirement_id"], "req-2")

    def test_empty_analysis_and_deleting_every_requirement(self):
        empty = {**ANALYSIS, "confirmed": [], "unclear": [], "missing": []}
        self.assertEqual(self.create(empty)["requirements"], [])
        brief = self.create()
        brief["requirements"] = []
        self.assertEqual(self.validate(brief), brief)

    def test_rejects_invalid_original_analysis_in_both_endpoints(self):
        invalid = [
            {**ANALYSIS, "extra": True},
            {**ANALYSIS, "analysis_mode": "manual"},
            {**ANALYSIS, "analysis_mode": []},
            {**ANALYSIS, "original_text": "   "},
            {**ANALYSIS, "project_type": "x" * 201},
            {**ANALYSIS, "confirmed": {}},
            {**ANALYSIS, "confirmed": [{"requirement": "Menu", "evidence": "fabricated"}]},
            {**ANALYSIS, "confirmed": [{"requirement": "Menu", "evidence": "a menu", "extra": 1}]},
            {**ANALYSIS, "unclear": [{**ANALYSIS["unclear"][0], "reason": None}]},
            {**ANALYSIS, "missing": ANALYSIS["missing"] * 201},
        ]
        for field in ANALYSIS:
            missing = ANALYSIS.copy()
            del missing[field]
            invalid.append(missing)
        brief = self.create()
        for index, analysis in enumerate(invalid):
            with self.subTest(index=index):
                self.assert_invalid(self.client.post(CREATE, json=analysis))
                self.assert_invalid(self.client.post(VALIDATE, json={**brief, "original_analysis": analysis}))

    def test_rejects_malformed_requirements_and_briefs(self):
        brief = self.create()
        first, second, _ = brief["requirements"]
        invalid_entries = [
            None,
            {**first, "category": "other"},
            {**first, "category": []},
            {**first, "source": "other"},
            {**first, "source": {}},
            {**first, "id": " "},
            {**first, "id": "x" * 65},
            {**first, "original_requirement_id": "req-9"},
            {**first, "original_requirement_id": []},
            {**first, "requirement": "  "},
            {**first, "requirement": "x" * 2001},
            {**first, "reason": "x" * 2001},
            {**first, "evidence": "x" * 10001},
            {**first, "evidence": 1},
            {**first, "extra": 1},
            {key: value for key, value in first.items() if key != "reason"},
        ]
        invalid_briefs = [
            {**brief, "extra": 1},
            {**brief, "project_title": "  "},
            {**brief, "project_title": "x" * 201},
            {**brief, "requirements": {}},
            {**brief, "requirements": [first] * 201},
            {**brief, "requirements": [first, {**second, "id": first["id"]}]},
            {**brief, "requirements": [first, {**second, "original_requirement_id": first["original_requirement_id"]}]},
            *({**brief, "requirements": [entry]} for entry in invalid_entries),
        ]
        for index, invalid in enumerate(invalid_briefs):
            with self.subTest(index=index):
                self.assert_invalid(self.client.post(VALIDATE, json=invalid))

    def test_request_limit_counts_utf16_code_units(self):
        analysis = {
            **ANALYSIS,
            "original_text": "😀" * 5000,
            "confirmed": [],
            "unclear": [],
        }
        brief = self.create(analysis)
        self.assertEqual(self.validate(brief), brief)
        oversized = copy.deepcopy(brief)
        oversized["original_analysis"]["original_text"] += "!"
        self.assert_invalid(self.client.post(CREATE, json=oversized["original_analysis"]))
        self.assert_invalid(self.client.post(VALIDATE, json=oversized))

    def test_rejects_invalid_json_and_oversized_bodies(self):
        for endpoint, limit in ((CREATE, MAX_ANALYSIS_BODY_BYTES), (VALIDATE, MAX_BRIEF_BODY_BYTES)):
            for body in ("null", "[]", "{", "", "[" * 2000 + "]" * 2000, " " * limit + "{}"):
                with self.subTest(endpoint=endpoint, length=len(body)):
                    self.assert_invalid(self.client.post(endpoint, data=body, content_type="application/json"))

    def post_bytes(self, endpoint, body):
        return self.client.post(endpoint, data=body, content_type="application/json")

    def test_unicode_heavy_brief_can_replay_exact_response_bytes(self):
        created = self.client.post(CREATE, json=ANALYSIS)
        self.assertEqual(created.status_code, 200)
        self.assertEqual(self.post_bytes(VALIDATE, created.data).data, created.data)

        brief = created.get_json()
        multilingual = "தமிழ் 日本語 😀"
        requirement = multilingual + "😀" * (2_000 - len(multilingual))
        brief["requirements"] = [
            {
                "id": f"manual-{index}",
                "requirement": requirement,
                "category": "confirmed",
                "source": "manual",
                "original_requirement_id": None,
                "evidence": None,
                "reason": "😀" * 2_000,
            }
            for index in range(200)
        ]
        response = self.post_bytes(VALIDATE, app.json.dumps(brief, ensure_ascii=False).encode("utf-8"))
        self.assertEqual(response.status_code, 200)
        self.assertIn(multilingual.encode("utf-8"), response.data)
        self.assertEqual(response.get_json(), brief)
        self.assertLessEqual(len(response.data), MAX_BRIEF_BODY_BYTES)

        for _ in range(2):
            replay = self.post_bytes(VALIDATE, response.data)
            self.assertEqual(replay.status_code, 200)
            self.assertEqual(replay.data, response.data)

    def test_serialized_size_accounts_for_restoring_original_evidence(self):
        evidence = "😀" * 5_000  # 10,000 UTF-16 units and 20,000 UTF-8 bytes.
        for count, expected_status in ((102, 200), (105, 400)):
            with self.subTest(count=count):
                analysis = {
                    **ANALYSIS,
                    "original_text": evidence,
                    "confirmed": [{"requirement": "Display the text", "evidence": evidence}] * count,
                    "unclear": [],
                    "missing": [],
                }
                brief = {
                    "project_title": analysis["project_type"],
                    "original_analysis": analysis,
                    "requirements": [
                        {
                            "id": f"req-{index}",
                            "requirement": "Display the text",
                            "category": "confirmed",
                            "source": "manual",
                            "original_requirement_id": f"req-{index}",
                            "evidence": None,
                            "reason": None,
                        }
                        for index in range(1, count + 1)
                    ],
                }
                raw = app.json.dumps(brief, ensure_ascii=False).encode("utf-8")
                self.assertLess(len(raw), MAX_BRIEF_BODY_BYTES)
                response = self.post_bytes(VALIDATE, raw)
                self.assertEqual(response.status_code, expected_status)
                if expected_status == 400:
                    self.assertIn("normalized brief", response.get_json()["error"])
                else:
                    self.assertGreater(len(response.data), 4_000_000)
                    self.assertLessEqual(len(response.data), MAX_BRIEF_BODY_BYTES)
                    self.assertEqual(response.get_json()["requirements"][0]["evidence"], evidence)
                    replay = self.post_bytes(VALIDATE, response.data)
                    self.assertEqual(replay.status_code, 200)
                    self.assertEqual(replay.data, response.data)

    def test_restoring_original_values_restores_original_source_and_evidence(self):
        brief = self.create({**ANALYSIS, "analysis_mode": "fallback"})
        original_entry = brief["requirements"][1].copy()
        brief["requirements"][1].update(
            requirement="Pre-orders", category="confirmed", reason="Launch requirement",
        )
        edited = self.validate(brief)
        self.assertEqual(edited["requirements"][1]["source"], "manual")
        self.assertIsNone(edited["requirements"][1]["evidence"])

        for field in ("requirement", "category", "reason"):
            edited["requirements"][1][field] = original_entry[field]
        restored = self.validate(edited)
        self.assertEqual(restored["requirements"][1], original_entry)
        self.assertEqual(self.validate(restored), restored)

    def test_truncated_request_body_returns_json_error(self):
        for endpoint in (CREATE, VALIDATE):
            with self.subTest(endpoint=endpoint):
                response = self.client.post(
                    endpoint,
                    data=b'{"partial":',
                    content_type="application/json",
                    environ_overrides={"CONTENT_LENGTH": "20"},
                )
                self.assert_invalid(response)
                self.assertIn("read completely", response.get_json()["error"])
