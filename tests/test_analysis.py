import unittest

from backend.analysis import ANALYSIS_JSON_SCHEMA, SYSTEM_PROMPT
from tests.auth_fixtures import authenticated_client


class AnalysisConfigTests(unittest.TestCase):
    def setUp(self):
        self.client = authenticated_client(self)

    def test_returns_selected_model_and_shared_prompt(self):
        response = self.client.get("/api/analysis-config")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.mimetype, "application/json")
        self.assertEqual(
            response.get_json(),
            {
                "model_id": "Qwen2.5-3B-Instruct-q4f16_1-MLC",
                "system_prompt": SYSTEM_PROMPT,
                "json_schema": ANALYSIS_JSON_SCHEMA,
            },
        )
        self.assertTrue(response.get_json()["system_prompt"].strip())

    def test_rejects_post(self):
        response = self.client.post("/api/analysis-config")

        self.assertEqual(response.status_code, 405)


class AnalysisSchemaTests(unittest.TestCase):
    def assert_non_empty_string_schema(self, schema):
        self.assertEqual(schema, {"type": "string", "minLength": 1})

    def test_root_requires_exactly_four_fields(self):
        schema = ANALYSIS_JSON_SCHEMA
        fields = {"project_type", "confirmed", "unclear", "missing"}
        self.assertEqual(schema["type"], "object")
        self.assertEqual(set(schema["required"]), fields)
        self.assertEqual(set(schema["properties"]), fields)
        self.assertIs(schema["additionalProperties"], False)
        self.assert_non_empty_string_schema(schema["properties"]["project_type"])

    def test_sections_allow_empty_arrays_and_require_exact_entry_fields(self):
        expected_fields = {
            "confirmed": {"requirement", "evidence"},
            "unclear": {"requirement", "evidence", "reason"},
            "missing": {"requirement", "reason"},
        }
        for section, fields in expected_fields.items():
            with self.subTest(section=section):
                array = ANALYSIS_JSON_SCHEMA["properties"][section]
                self.assertEqual(array["type"], "array")
                self.assertEqual(array.get("minItems", 0), 0)
                entry = array["items"]
                self.assertEqual(entry["type"], "object")
                self.assertEqual(set(entry["required"]), fields)
                self.assertEqual(set(entry["properties"]), fields)
                self.assertIs(entry["additionalProperties"], False)
                for schema in entry["properties"].values():
                    self.assert_non_empty_string_schema(schema)
