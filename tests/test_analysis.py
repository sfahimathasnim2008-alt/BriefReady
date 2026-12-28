import unittest

from backend.analysis import SYSTEM_PROMPT
from backend.app import app


class AnalysisConfigTests(unittest.TestCase):
    def setUp(self):
        self.client = app.test_client()

    def test_returns_selected_model_and_shared_prompt(self):
        response = self.client.get("/api/analysis-config")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.mimetype, "application/json")
        self.assertEqual(
            response.get_json(),
            {"model_id": "Qwen2.5-3B-Instruct-q4f16_1-MLC", "system_prompt": SYSTEM_PROMPT},
        )
        self.assertTrue(response.get_json()["system_prompt"].strip())

    def test_rejects_post(self):
        response = self.client.post("/api/analysis-config")

        self.assertEqual(response.status_code, 405)
