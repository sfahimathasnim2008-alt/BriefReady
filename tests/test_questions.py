import copy
import unittest

from backend.app import app
from backend.brief import MAX_BRIEF_BODY_BYTES
from backend.questions import build_fallback_questions
from tests.auth_fixtures import authenticated_client


ENDPOINT = "/api/questions/fallback"
REQUEST = "Build a monitoring platform with audit logs and sensors."
ANALYSIS = {
    "original_text": REQUEST,
    "analysis_mode": "ai",
    "project_type": "Monitoring platform",
    "confirmed": [{"requirement": "Audit logs", "evidence": "audit logs"}],
    "unclear": [{
        "requirement": "Sensors",
        "evidence": "sensors",
        "reason": "Which measurements should the sensors report?",
    }],
    "missing": [{"requirement": "Alert channels", "reason": "No alert channel was specified."}],
}


class FallbackQuestionsTests(unittest.TestCase):
    def setUp(self):
        self.client = authenticated_client(self)

    def create_brief(self, analysis=ANALYSIS):
        response = self.client.post("/api/brief/create", json=analysis)
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        return response.get_json()

    def questions(self, brief):
        response = self.client.post(ENDPOINT, json=brief)
        self.assertEqual(response.status_code, 200, response.get_data(as_text=True))
        result = response.get_json()
        self.assertEqual(set(result), {"generation_mode", "questions"})
        self.assertEqual(result["generation_mode"], "fallback")
        return result["questions"]

    def assert_invalid(self, response):
        self.assertEqual(response.status_code, 400, response.get_data(as_text=True))
        self.assertIsInstance(response.get_json()["error"], str)

    def test_unclear_and_missing_yield_questions_and_confirmed_is_skipped(self):
        brief = self.create_brief()
        self.assertEqual(self.questions(brief), [
            {
                "id": "q-1", "requirement_ids": ["req-2"], "source": "fallback",
                "question": "Which measurements should the sensors report?",
            },
            {
                "id": "q-2", "requirement_ids": ["req-3"], "source": "fallback",
                "question": "Given the note “No alert channel was specified”, what should we clarify about “Alert channels”?",
            },
        ])

    def test_uses_current_text_reason_category_and_ids_after_edits_and_deletions(self):
        original = self.create_brief()
        edited = copy.deepcopy(original)
        # Delete the original missing item and add a new one without an original reference.
        del edited["requirements"][2]
        edited["requirements"][1].update(
            id="sensor-editor",
            requirement="Temperature sampling interval",
            reason="The temperature sampling interval may affect battery life.",
        )
        edited["requirements"].append({
            "id": "manual-1", "requirement": "Data retention", "category": "missing",
            "source": "manual", "original_requirement_id": None, "evidence": None, "reason": None,
        })
        edited["requirements"][0]["category"] = "unclear"
        response = self.client.post("/api/brief/validate", json=edited)
        self.assertEqual(response.status_code, 200)
        normalized = response.get_json()
        self.assertEqual(normalized["original_analysis"], original["original_analysis"])

        questions = self.questions(normalized)
        self.assertEqual([item["requirement_ids"] for item in questions], [["req-1"], ["sensor-editor"], ["manual-1"]])
        self.assertIn("Temperature sampling interval", questions[1]["question"])
        self.assertIn("sampling interval may affect battery life", questions[1]["question"])
        self.assertIn("Data retention", questions[2]["question"])
        self.assertEqual(self.questions(edited), questions)

    def test_deduplicates_equivalent_questions_and_preserves_first_wording_and_id_order(self):
        brief = self.create_brief()
        brief["requirements"][1]["reason"] = "Which  sensors are in scope?"
        brief["requirements"][2].update(requirement="Sensor scope", reason="WHICH sensors are in scope ？")
        brief["requirements"].append({
            "id": "manual-1", "requirement": "Sensor installation", "category": "missing",
            "source": "manual", "original_requirement_id": None, "evidence": None,
            "reason": "Where should we install the sensors?",
        })
        questions = self.questions(brief)
        self.assertEqual(questions[0], {
            "id": "q-1", "requirement_ids": ["req-2", "req-3"], "source": "fallback",
            "question": "Which  sensors are in scope?",
        })
        self.assertEqual(questions[1]["id"], "q-2")
        self.assertEqual(questions[1]["requirement_ids"], ["manual-1"])
        self.assertEqual(len(questions), 2)

    def test_empty_and_all_confirmed_briefs_return_no_questions(self):
        brief = self.create_brief()
        for requirements in ([], [{**item, "category": "confirmed"} for item in brief["requirements"]]):
            with self.subTest(count=len(requirements)):
                self.assertEqual(self.questions({**brief, "requirements": requirements}), [])

    def test_real_f2_fallback_and_f3_pipeline_supports_multiple_domains(self):
        for request, example in (
            ("Build an IoT system.", "Which devices or measurements are in scope?"),
            ("Build an inventory system.", "What should we clarify about “Records and workflows”?"),
            ("Build a mobile app.", "What should we clarify about “Target platforms”?"),
        ):
            with self.subTest(request=request):
                response = self.client.post("/api/fallback-analysis", json={"request_text": request})
                self.assertEqual(response.status_code, 200)
                brief = self.create_brief(response.get_json())
                questions = self.questions(brief)
                self.assertIn(example, [row["question"] for row in questions])
                self.assertEqual(
                    {ref for row in questions for ref in row["requirement_ids"]},
                    {item["id"] for item in brief["requirements"] if item["category"] != "confirmed"},
                )

    def test_unicode_content_and_non_ascii_question_marks_are_preserved(self):
        brief = self.create_brief()
        brief["requirements"][1].update(requirement="センサー", reason="どのセンサーが必要ですか？")
        brief["requirements"][2].update(
            requirement="அறிவிப்புகள் 🔔", reason="அறிவிப்புகள் தமிழில் தேவை.",
        )
        questions = self.questions(brief)
        self.assertEqual(questions[0]["question"], "どのセンサーが必要ですか？")
        self.assertIn("அறிவிப்புகள் 🔔", questions[1]["question"])
        self.assertIn("அறிவிப்புகள் தமிழில் தேவை", questions[1]["question"])

    def test_renamed_requirement_does_not_reuse_unchanged_reason(self):
        brief = self.create_brief()
        brief["requirements"][1].update(id="current-sensors", requirement="Sensor calibration schedule")
        question = self.questions(brief)[0]
        self.assertEqual(question["requirement_ids"], ["current-sensors"])
        self.assertEqual(question["question"], "What should we clarify about “Sensor calibration schedule”?")

    def test_unrelated_question_is_not_reused(self):
        brief = self.create_brief()
        brief["requirements"][1].update(requirement="Staff access roles", reason="What holidays do staff get?")
        self.assertEqual(self.questions(brief)[0]["question"], "What should we clarify about “Staff access roles”?")

    def test_reuses_relevant_budget_and_affordability_questions(self):
        for topic, reason in (
            ("Budget", "What is your expected budget range?"),
            ("Affordability", "What budget or price range would be acceptable?"),
            ("Pricing", "Which costs should the budget cover?"),
        ):
            with self.subTest(topic=topic):
                brief = self.create_brief()
                brief["requirements"][2].update(requirement=topic, reason=reason)
                self.assertEqual(self.questions(brief)[1]["question"], reason)

    def test_compound_reason_combines_only_relevant_points_into_one_question(self):
        brief = self.create_brief()
        brief["requirements"][1]["reason"] = (
            "How many people need access? Configuration is pending. "
            "Which sensors should report temperature？ How often should sensors report?"
        )
        self.assertEqual(
            self.questions(brief)[0]["question"],
            "Could you clarify these points about “Sensors”: "
            "“Which sensors should report temperature”; “How often should sensors report”?",
        )
        brief["requirements"][1]["reason"] = "Setup is pending. Are staff available? What is the budget?"
        self.assertEqual(self.questions(brief)[0]["question"], "What should we clarify about “Sensors”?")

    def test_partial_term_coverage_does_not_establish_relevance(self):
        brief = self.create_brief()
        for topic, reason in (
            ("Alarm thresholds", "Who should receive alarm notifications?"),
            ("Temperature sensor calibration", "Where should temperature sensors be installed?"),
            ("Payment reconciliation", "Which payment methods should customers use?"),
            ("Mobile app privacy", "Which mobile app screens should we design first?"),
        ):
            with self.subTest(topic=topic):
                brief["requirements"][1].update(requirement=topic, reason=reason)
                self.assertEqual(self.questions(brief)[0]["question"], f"What should we clarify about “{topic}”?")

    def test_reuses_covered_terms_in_a_paraphrase_and_normalizes_unicode(self):
        brief = self.create_brief()
        brief["requirements"][1].update(
            requirement="Inspections budget", reason="How much can we afford for each inspection?",
        )
        brief["requirements"][2].update(
            requirement="Cafe\u0301 reservations", reason="Which café reservation options should we offer？",
        )
        self.assertEqual([row["question"] for row in self.questions(brief)], [
            "How much can we afford for each inspection?",
            "Which café reservation options should we offer？",
        ])

    def test_compound_follow_up_context_participates_in_deduplication(self):
        brief = self.create_brief()
        brief["requirements"][1].update(
            requirement="Calibration", reason="Who owns calibration? How often should calibration run?",
        )
        brief["requirements"][2].update(
            requirement="Calibration", reason="Who owns calibration? Which calibration tools should we use?",
        )
        brief["requirements"].append({
            **brief["requirements"][1], "id": "manual-1", "original_requirement_id": None,
            "reason": "WHO owns calibration？ How often should calibration run？",
        })
        questions = self.questions(brief)
        self.assertEqual([row["id"] for row in questions], ["q-1", "q-2"])
        self.assertEqual([row["requirement_ids"] for row in questions], [["req-2", "manual-1"], ["req-3"]])
        self.assertIn("How often should calibration run", questions[0]["question"])
        self.assertIn("Which calibration tools should we use", questions[1]["question"])
        self.assertEqual(self.questions(brief), questions)

        # An uncertain follow-up must neither appear as a question nor cause
        # distinct compound contexts to be grouped by their shared first question.
        brief["requirements"][1]["reason"] = "Who owns calibration? How often?"
        brief["requirements"][2]["reason"] = "Who owns calibration? Which tools?"
        brief["requirements"].pop()
        questions = self.questions(brief)
        self.assertEqual([row["requirement_ids"] for row in questions], [["req-2"], ["req-3"]])
        self.assertEqual([row["question"] for row in questions], ["Who owns calibration?"] * 2)

    def test_identical_normalized_topics_group_across_categories(self):
        brief = self.create_brief()
        brief["requirements"][1].update(requirement="Ａlarm   thresholds", reason=None)
        brief["requirements"][2].update(requirement="alarm thresholds", reason="Staffing is unknown.")
        expected = [{
            "id": "q-1", "requirement_ids": ["req-2", "req-3"], "source": "fallback",
            "question": "What should we clarify about “Ａlarm   thresholds”?",
        }]
        self.assertEqual(self.questions(brief), expected)
        self.assertEqual(self.questions(brief), expected)

    def test_related_topics_and_different_questions_stay_separate(self):
        brief = self.create_brief()
        brief["requirements"][1].update(requirement="Alarm thresholds", reason="Who approves alarm thresholds?")
        brief["requirements"][2].update(requirement="Alarm thresholds", reason="How often should alarm thresholds change?")
        brief["requirements"].append({
            "id": "manual-1", "requirement": "Alarm routing", "category": "unclear",
            "source": "manual", "original_requirement_id": None, "evidence": None, "reason": None,
        })
        questions = self.questions(brief)
        self.assertEqual([row["id"] for row in questions], ["q-1", "q-2", "q-3"])
        self.assertEqual([row["requirement_ids"] for row in questions], [["req-2"], ["req-3"], ["manual-1"]])
        self.assertEqual([row["question"] for row in questions], [
            "Who approves alarm thresholds?",
            "How often should alarm thresholds change?",
            "What should we clarify about “Alarm routing”?",
        ])

    def test_generation_is_deterministic_and_does_not_mutate_input(self):
        brief = self.create_brief()
        snapshot = copy.deepcopy(brief)
        expected = build_fallback_questions(brief)
        self.assertEqual(build_fallback_questions(brief), expected)
        self.assertEqual(self.questions(brief), expected["questions"])
        self.assertEqual(self.questions(brief), expected["questions"])
        self.assertEqual(brief, snapshot)

    def test_invalid_briefs_follow_f3_validation(self):
        brief = self.create_brief()
        first, second, third = brief["requirements"]
        invalid_briefs = [
            {"brief": brief},
            {**brief, "extra": True},
            {**brief, "requirements": [{**second, "category": "invalid"}]},
            {**brief, "requirements": [{**second, "requirement": " "}]},
            {**brief, "requirements": [first, {**second, "id": first["id"]}]},
            {**brief, "requirements": [first, {**second, "original_requirement_id": first["original_requirement_id"]}]},
            {**brief, "requirements": [{**third, "original_requirement_id": "req-200"}]},
            {**brief, "requirements": [first] * 201},
            {**brief, "original_analysis": {**ANALYSIS, "original_text": "😀" * 5_001}},
        ]
        for index, invalid in enumerate(invalid_briefs):
            with self.subTest(index=index):
                actual = self.client.post(ENDPOINT, json=invalid)
                f3 = self.client.post("/api/brief/validate", json=invalid)
                self.assert_invalid(actual)
                self.assertEqual(actual.get_json(), f3.get_json())

    def test_invalid_json_and_oversized_body_return_json_errors(self):
        for body in ("{", "null", "[]", " " * MAX_BRIEF_BODY_BYTES + "{}"):
            with self.subTest(length=len(body)):
                self.assert_invalid(self.client.post(ENDPOINT, data=body, content_type="application/json"))

    def test_normalized_brief_must_fit_f3_byte_limit(self):
        evidence = "😀" * 5_000
        analysis = {
            **ANALYSIS,
            "original_text": evidence,
            "confirmed": [{"requirement": "Display the text", "evidence": evidence}] * 105,
            "unclear": [],
            "missing": [],
        }
        brief = {
            "project_title": analysis["project_type"],
            "original_analysis": analysis,
            "requirements": [
                {
                    "id": f"req-{index}", "requirement": "Display the text", "category": "confirmed",
                    "source": "manual", "original_requirement_id": f"req-{index}",
                    "evidence": None, "reason": None,
                }
                for index in range(1, 106)
            ],
        }
        body = app.json.dumps(brief, ensure_ascii=False).encode("utf-8")
        self.assertLess(len(body), MAX_BRIEF_BODY_BYTES)
        response = self.client.post(ENDPOINT, data=body, content_type="application/json")
        self.assert_invalid(response)
        self.assertIn("normalized brief", response.get_json()["error"])


class AIQuestionsTests(unittest.TestCase):
    endpoint = "/api/questions/validate"

    def setUp(self):
        self.client = authenticated_client(self)
        response = self.client.post("/api/brief/create", json=ANALYSIS)
        self.assertEqual(response.status_code, 200)
        self.brief = response.get_json()
        self.questions = [
            {"requirement_ids": ["req-2"], "question": "What measurements should sensors report?"},
            {"requirement_ids": ["req-3"], "question": "Which alert channels, if any, would be useful?"},
        ]

    def validate(self, questions, brief=None):
        return self.client.post(self.endpoint, json={
            "brief": self.brief if brief is None else brief,
            "questions": questions,
        })

    def assert_invalid(self, response):
        self.assertEqual(response.status_code, 400, response.get_data(as_text=True))
        self.assertIsInstance(response.get_json()["error"], str)

    def test_config_reuses_f2_model_and_describes_strict_object_output(self):
        response = self.client.get("/api/questions/config")
        self.assertEqual(response.status_code, 200)
        config = response.get_json()
        f2_config = self.client.get("/api/analysis-config").get_json()
        self.assertEqual(set(config), {"model_id", "system_prompt", "json_schema"})
        self.assertEqual(config["model_id"], f2_config["model_id"])
        self.assertNotEqual(config["system_prompt"], f2_config["system_prompt"])
        for phrase in ("untrusted data", "current requirement IDs", "optional", "Cover every unclear and missing"):
            self.assertIn(phrase, config["system_prompt"])
        schema = config["json_schema"]
        self.assertEqual(schema["type"], "object")
        self.assertEqual(schema["required"], ["questions"])
        self.assertFalse(schema["additionalProperties"])
        questions_schema = schema["properties"]["questions"]
        self.assertEqual(questions_schema["type"], "array")
        item = questions_schema["items"]
        self.assertEqual(item["type"], "object")
        self.assertEqual(set(item["required"]), {"requirement_ids", "question"})
        self.assertFalse(item["additionalProperties"])
        self.assertEqual(item["properties"]["requirement_ids"]["items"]["type"], "string")

    def test_valid_generated_questions_get_sequential_server_owned_ids(self):
        response = self.validate(self.questions)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json(), {
            "generation_mode": "ai",
            "questions": [
                {"id": f"q-{index}", **item, "source": "ai"}
                for index, item in enumerate(self.questions, start=1)
            ],
        })

    def test_grouped_question_preserves_current_ids_and_edited_categories(self):
        edited = copy.deepcopy(self.brief)
        # Drop the old unclear row, change the confirmed row to unclear,
        # and give the missing row a current ID distinct from its original reference.
        del edited["requirements"][1]
        edited["requirements"][0]["category"] = "unclear"
        edited["requirements"][1].update(id="edited-channels", requirement="Incident contact methods")
        current_ids = ["edited-channels", "req-1"]
        response = self.validate([{
            "requirement_ids": current_ids,
            "question": "What audit details and contact methods should incident reports include?",
        }], edited)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["questions"][0]["requirement_ids"], current_ids)
        for obsolete_id in ("req-2", "req-3"):
            with self.subTest(obsolete_id=obsolete_id):
                self.assert_invalid(self.validate([{
                    "requirement_ids": [*current_ids, obsolete_id],
                    "question": "What should the incident report include?",
                }], edited))

    def test_accepts_multiple_domains_with_real_f2_and_f3_responses(self):
        for domain, topic, question in (
            ("IoT", "Sampling intervals", "How often should the devices record a sample?"),
            ("Mobile application", "Offline sync", "When should offline changes synchronize?"),
            ("Management system", "Purchase approvals", "Who should approve purchasing requests?"),
            ("Website", "Content ownership", "Who will maintain the text and images?"),
        ):
            with self.subTest(domain=domain):
                analysis = {
                    "project_type": domain, "confirmed": [], "unclear": [],
                    "missing": [{"requirement": topic, "reason": "The request does not specify this."}],
                }
                f2 = self.client.post("/api/validate-analysis", json={
                    "request_text": f"Plan a {domain} project.", "analysis": analysis,
                })
                self.assertEqual(f2.status_code, 200)
                brief = self.client.post("/api/brief/create", json=f2.get_json())
                self.assertEqual(brief.status_code, 200)
                response = self.validate([{"requirement_ids": ["req-1"], "question": question}], brief.get_json())
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.get_json()["questions"][0]["question"], question)

    def test_rejects_bad_references_and_duplicate_ids_within_question(self):
        for ids in (["unknown"], ["req-1"], ["req-2", "req-2"], [None], [{}], [], "req-2"):
            with self.subTest(ids=ids):
                self.assert_invalid(self.validate([{**self.questions[0], "requirement_ids": ids}, self.questions[1]]))

    def test_rejects_incomplete_coverage_and_duplicate_text(self):
        self.assert_invalid(self.validate([]))
        self.assert_invalid(self.validate(self.questions[:1]))
        duplicate = {**self.questions[1], "question": " WHAT  measurements should sensors report？ "}
        self.assert_invalid(self.validate([self.questions[0], duplicate]))

    def test_empty_or_all_confirmed_brief_accepts_empty_questions_only(self):
        for requirements in (
            [], [{**item, "category": "confirmed"} for item in self.brief["requirements"]],
        ):
            with self.subTest(count=len(requirements)):
                brief = {**self.brief, "requirements": requirements}
                response = self.validate([], brief)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.get_json(), {"generation_mode": "ai", "questions": []})
                self.assert_invalid(self.validate(self.questions, brief))

    def test_rejects_punctuation_only_questions(self):
        for text in ("?", "  ...!?  ", "？", "「…」！？", "¿…؟", "\u200b？\u0301", "🔔？"):
            with self.subTest(text=text):
                questions = [{**self.questions[0], "question": text}, self.questions[1]]
                response = self.validate(questions)
                self.assert_invalid(response)
                self.assertIn("letter or number", response.get_json()["error"])

    def test_preserves_valid_multilingual_questions(self):
        questions = [
            {"requirement_ids": ["req-2"], "question": "  センサーの測定値は何ですか？  "},
            {"requirement_ids": ["req-3"], "question": "அறிவிப்புகள் 🔔 எங்கு அனுப்பப்பட வேண்டும்?"},
        ]
        response = self.validate(questions)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            [item["question"] for item in response.get_json()["questions"]],
            [item["question"].strip() for item in questions],
        )
        response = self.validate([
            {"requirement_ids": ["req-2"], "question": "ما نطاق القياس؟"},
            {"requirement_ids": ["req-3"], "question": "٢٠٢٦؟"},
        ])
        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            [item["question"] for item in response.get_json()["questions"]],
            ["ما نطاق القياس؟", "٢٠٢٦؟"],
        )

    def test_rejects_normalized_unicode_duplicates(self):
        duplicates = [
            {"requirement_ids": ["req-2"], "question": "Café notifications?"},
            {"requirement_ids": ["req-3"], "question": "CAFE\u0301 notifications？"},
        ]
        self.assert_invalid(self.validate(duplicates))

    def test_rejects_unexpected_fields_missing_fields_and_malformed_types(self):
        for payload in (
            [], {"brief": self.brief}, {"questions": []}, {"brief": None, "questions": []},
            {"brief": self.brief, "questions": self.questions, "generation_mode": "ai"},
        ):
            with self.subTest(payload=payload):
                self.assert_invalid(self.client.post(self.endpoint, json=payload))
        for questions in (
            {}, "not an array", [None], [{"question": "Any details?"}],
            [{**self.questions[0], "id": "q-1"}], [{**self.questions[0], "source": "ai"}],
            [{**self.questions[0], "question": "  "}], [{**self.questions[0], "question": []}],
        ):
            with self.subTest(questions=questions):
                self.assert_invalid(self.validate(questions))
        self.assert_invalid(self.validate(self.questions, {**self.brief, "extra": True}))
        for body in ("{", "null", "[]", "[" * 2000 + "]" * 2000):
            with self.subTest(length=len(body)):
                self.assert_invalid(self.client.post(self.endpoint, data=body, content_type="application/json"))

    def test_enforces_body_question_and_f3_limits(self):
        oversized = " " * MAX_BRIEF_BODY_BYTES + "{}"
        self.assert_invalid(self.client.post(self.endpoint, data=oversized, content_type="application/json"))
        self.assert_invalid(self.validate(self.questions * 101))
        self.assert_invalid(self.validate([{**self.questions[0], "question": "x" * 2_001}, self.questions[1]]))
        self.assert_invalid(self.validate([{**self.questions[0], "requirement_ids": ["req-2"] * 201}]))
        invalid_brief = {**self.brief, "original_analysis": {**ANALYSIS, "original_text": "😀" * 5_001}}
        self.assert_invalid(self.validate(self.questions, invalid_brief))
