import unittest
from copy import deepcopy

from backend.validator import AnalysisValidationError, validate_analysis
from tests.auth_fixtures import authenticated_client

REQUEST_TEXT = "  I need a bakery website with online orders.\n"
ANALYSIS = {
    "project_type": "Website",
    "confirmed": [{"requirement": "Bakery website", "evidence": "bakery website"}],
    "unclear": [
        {
            "requirement": "Order payment",
            "evidence": "online orders",
            "reason": "Payment workflow is unspecified.",
        }
    ],
    "missing": [{"requirement": "Launch date", "reason": "No schedule is given."}],
}
EMPTY_ANALYSIS = {"project_type": "Website", "confirmed": [], "unclear": [], "missing": []}


class ValidatorTests(unittest.TestCase):
    def test_valid_analysis_and_empty_sections(self):
        for analysis in (ANALYSIS, EMPTY_ANALYSIS):
            with self.subTest(analysis=analysis):
                self.assertEqual(
                    validate_analysis(REQUEST_TEXT, analysis),
                    {**analysis, "original_text": REQUEST_TEXT, "analysis_mode": "ai"},
                )

    def test_rejects_missing_sections_and_project_type(self):
        for field in ANALYSIS:
            with self.subTest(field=field):
                analysis = {key: value for key, value in ANALYSIS.items() if key != field}
                with self.assertRaisesRegex(AnalysisValidationError, f"analysis.{field}"):
                    validate_analysis(REQUEST_TEXT, analysis)

    def test_rejects_unsupported_structures(self):
        for analysis in (
            None,
            [],
            "{}",
            {**ANALYSIS, "unexpected": True},
            {**ANALYSIS, "confirmed": {}},
            {**ANALYSIS, "confirmed": ["bakery website"]},
            {**ANALYSIS, "confirmed": [{"requirement": "Bakery website"}]},
            {**ANALYSIS, "missing": [{**ANALYSIS["missing"][0], "evidence": "bakery"}]},
        ):
            with self.subTest(analysis=analysis):
                with self.assertRaises(AnalysisValidationError):
                    validate_analysis(REQUEST_TEXT, analysis)

    def test_rejects_blank_or_non_string_values(self):
        for value in ("", " \n", None, 1, [], {}):
            with self.subTest(value=value):
                with self.assertRaisesRegex(AnalysisValidationError, "project_type"):
                    validate_analysis(REQUEST_TEXT, {**ANALYSIS, "project_type": value})

                for section in ("confirmed", "unclear", "missing"):
                    for field in ANALYSIS[section][0]:
                        with self.subTest(section=section, field=field):
                            analysis = deepcopy(ANALYSIS)
                            analysis[section][0][field] = value
                            with self.assertRaisesRegex(AnalysisValidationError, field):
                                validate_analysis(REQUEST_TEXT, analysis)

    def test_evidence_must_match_exactly_in_both_sections(self):
        for section in ("confirmed", "unclear"):
            for evidence in ("BAKERY", "bakery  website", "mobile app"):
                with self.subTest(section=section, evidence=evidence):
                    analysis = deepcopy(ANALYSIS)
                    analysis[section][0]["evidence"] = evidence
                    with self.assertRaisesRegex(AnalysisValidationError, "exact substring"):
                        validate_analysis(REQUEST_TEXT, analysis)


class ValidateAnalysisEndpointTests(unittest.TestCase):
    def setUp(self):
        self.client = authenticated_client(self)
        self.url = "/api/validate-analysis"

    def assert_error(self, response, message):
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.mimetype, "application/json")
        self.assertEqual(response.get_json(), {"error": message})

    def test_success_uses_server_owned_fields(self):
        response = self.client.post(
            self.url,
            json={
                "request_text": REQUEST_TEXT,
                "analysis": {**ANALYSIS, "original_text": "Fake text", "analysis_mode": "fallback"},
            },
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.mimetype, "application/json")
        self.assertEqual(
            response.get_json(),
            {**ANALYSIS, "original_text": REQUEST_TEXT, "analysis_mode": "ai"},
        )

    def test_accepts_empty_arrays_at_request_limit(self):
        request_text = "🍞" * 5_000
        response = self.client.post(
            self.url, json={"request_text": request_text, "analysis": EMPTY_ANALYSIS}
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.get_json(),
            {**EMPTY_ANALYSIS, "original_text": request_text, "analysis_mode": "ai"},
        )

    def test_rejects_invalid_request_text(self):
        for data in ([], {}, {"request_text": None}, {"request_text": 10}, {"request_text": " \t"}):
            with self.subTest(data=data):
                response = self.client.post(self.url, json=data)
                self.assert_error(response, "Enter a project request.")

        response = self.client.post(
            self.url, json={"request_text": "🍞" * 5_000 + "a", "analysis": EMPTY_ANALYSIS}
        )
        self.assert_error(response, "Project request must not exceed 10,000 characters.")

    def test_rejects_malformed_json(self):
        response = self.client.post(self.url, data="{", content_type="application/json")
        self.assert_error(response, "Enter a project request.")

    def test_rejects_missing_or_malformed_analysis(self):
        for data in ({}, {"analysis": None}, {"analysis": []}, {"analysis": "{}"}):
            with self.subTest(data=data):
                response = self.client.post(self.url, json={"request_text": REQUEST_TEXT, **data})
                self.assert_error(response, "analysis must be a JSON object.")

        response = self.client.post(
            self.url, json={"request_text": REQUEST_TEXT, "analysis": {}}
        )
        self.assert_error(response, "analysis.project_type must be a non-empty string.")

    def test_rejects_evidence_found_only_in_browser_supplied_original_text(self):
        response = self.client.post(
            self.url,
            json={
                "request_text": "I need a logo.",
                "analysis": {**ANALYSIS, "original_text": REQUEST_TEXT},
            },
        )
        self.assert_error(
            response, "analysis.confirmed[0].evidence must be an exact substring of request_text."
        )
