import unittest

from backend.fallback import build_fallback_analysis
from backend.validator import validate_analysis
from tests.auth_fixtures import authenticated_client


class FallbackTests(unittest.TestCase):
    def test_bakery_website(self):
        result = build_fallback_analysis("I need a bakery website. Include a contact form.")
        self.assertEqual(result["project_type"], "Website")
        self.assertEqual(
            [entry["evidence"] for entry in result["confirmed"]],
            ["a bakery website", "a contact form"],
        )
        self.assertIn("Pages and content", [entry["requirement"] for entry in result["missing"]])

    def test_ecommerce_website(self):
        result = build_fallback_analysis("I need an e-commerce website. Add a shopping cart.")
        self.assertEqual(result["project_type"], "E-commerce")
        self.assertEqual(result["confirmed"][-1]["evidence"], "a shopping cart")
        self.assertIn("Products", [entry["requirement"] for entry in result["missing"]])

    def test_food_delivery_application(self):
        result = build_fallback_analysis("I need a food delivery application. Include order tracking.")
        self.assertEqual(result["project_type"], "Mobile application")
        self.assertEqual(result["confirmed"][-1]["evidence"], "order tracking")
        self.assertIn("Target platforms", [entry["requirement"] for entry in result["missing"]])

    def test_iot_monitoring_system(self):
        result = build_fallback_analysis("Build an IoT monitoring system. Include temperature monitoring.")
        self.assertEqual(result["project_type"], "IoT system")
        self.assertEqual(result["confirmed"][-1]["evidence"], "temperature monitoring")
        topics = [entry["requirement"] for entry in result["missing"]]
        self.assertIn("Connectivity", topics)
        self.assertNotIn("Devices and measurements", topics)

    def test_management_system(self):
        result = build_fallback_analysis("I need an inventory management system.")
        self.assertEqual(result["project_type"], "Management system")
        self.assertIn("User roles", [entry["requirement"] for entry in result["missing"]])

    def test_extremely_vague_request(self):
        result = build_fallback_analysis("I need something.")
        self.assertEqual(result["project_type"], "Unknown")
        self.assertEqual(result["confirmed"], [])
        self.assertEqual(result["unclear"], [])
        self.assertIn("Project goal", [entry["requirement"] for entry in result["missing"]])

    def test_unknown_project_domain(self):
        result = build_fallback_analysis("Please create a sculpture for our garden.")
        self.assertEqual(result["project_type"], "Unknown")
        self.assertEqual(result["confirmed"], [])

    def test_negation_uncertainty_and_questions_are_not_confirmed(self):
        text = (
            "I need a bakery website. Don't\ninclude a shopping cart. "
            "We might want online ordering. Add a contact form and no user logins. "
            "Add push notifications only if needed. Include a menu page? "
            "We don't need it to be fast."
        )
        result = build_fallback_analysis(text)
        self.assertEqual([entry["evidence"] for entry in result["confirmed"]], ["a bakery website"])
        self.assertEqual(result["unclear"][0]["evidence"], "fast")

    def test_exact_evidence_and_deterministic_result(self):
        text = (
            "  I need a Bakery Website! Include a Contact Form, and order tracking.\n"
            "It should be AFFORDABLE, Modern, fast, reliable, secure, and user-friendly.  "
        )
        result = build_fallback_analysis(text)
        self.assertEqual(result, build_fallback_analysis(text))
        self.assertEqual(result["original_text"], text)
        self.assertEqual(
            [entry["evidence"] for entry in result["unclear"]],
            ["AFFORDABLE", "Modern", "fast", "reliable", "secure", "user-friendly"],
        )
        for entry in result["confirmed"] + result["unclear"]:
            self.assertIn(entry["evidence"], text)


class FallbackEndpointTests(unittest.TestCase):
    def setUp(self):
        self.client = authenticated_client(self)
        self.url = "/api/fallback-analysis"

    def test_response_structure_and_server_owned_mode(self):
        text = "I need a modern bakery website."
        response = self.client.post(
            self.url, json={"request_text": text, "analysis_mode": "ai", "original_text": "Fake"}
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.mimetype, "application/json")
        result = response.get_json()
        self.assertEqual(
            set(result), {"original_text", "analysis_mode", "project_type", "confirmed", "unclear", "missing"}
        )
        self.assertEqual(result["original_text"], text)
        self.assertEqual(result["analysis_mode"], "fallback")
        self.assertEqual(result, {**validate_analysis(text, result), "analysis_mode": "fallback"})

    def test_invalid_input(self):
        for data in ([], {}, {"request_text": None}, {"request_text": 5}, {"request_text": " \t"}):
            with self.subTest(data=data):
                response = self.client.post(self.url, json=data)
                self.assertEqual(response.status_code, 400)
                self.assertEqual(response.get_json(), {"error": "Enter a project request."})

        response = self.client.post(self.url, data="{", content_type="application/json")
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.get_json(), {"error": "Enter a project request."})

    def test_request_length_limit(self):
        text = "🍞" * 5_000
        accepted = self.client.post(self.url, json={"request_text": text})
        self.assertEqual(accepted.status_code, 200)
        self.assertEqual(accepted.get_json()["original_text"], text)

        rejected = self.client.post(self.url, json={"request_text": text + "a"})
        self.assertEqual(rejected.status_code, 400)
        self.assertEqual(
            rejected.get_json(), {"error": "Project request must not exceed 10,000 characters."}
        )
