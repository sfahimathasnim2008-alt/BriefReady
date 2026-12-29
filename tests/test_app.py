import unittest

from backend.app import FRONTEND_DIR
from tests.auth_fixtures import authenticated_client


class AppTests(unittest.TestCase):
    def setUp(self):
        self.client = authenticated_client(self)

    def assert_invalid_request(self, response):
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.mimetype, "application/json")
        self.assertEqual(response.get_json(), {"error": "Enter a project request."})

    def test_analyze_preserves_valid_text(self):
        for text in ("I need a bakery website.", "  I need a bakery website.\n"):
            with self.subTest(text=text):
                response = self.client.post("/api/analyze", json={"request_text": text})
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.mimetype, "application/json")
                self.assertEqual(response.get_json(), {"original_text": text})

    def test_analyze_accepts_text_at_limit(self):
        for text in (" " + "a" * 9_998 + "\n", "🍞" * 5_000):
            with self.subTest(length=len(text)):
                response = self.client.post("/api/analyze", json={"request_text": text})
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.mimetype, "application/json")
                self.assertEqual(response.get_json(), {"original_text": text})

    def test_analyze_rejects_text_over_limit(self):
        for text in ("a" * 10_001, "🍞" * 5_000 + "a"):
            with self.subTest(length=len(text)):
                response = self.client.post("/api/analyze", json={"request_text": text})
                self.assertEqual(response.status_code, 400)
                self.assertEqual(response.mimetype, "application/json")
                self.assertEqual(
                    response.get_json(),
                    {"error": "Project request must not exceed 10,000 characters."},
                )

    def test_analyze_rejects_blank_text(self):
        for text in ("", " \t\n"):
            with self.subTest(text=text):
                response = self.client.post("/api/analyze", json={"request_text": text})
                self.assert_invalid_request(response)

    def test_analyze_rejects_missing_field(self):
        self.assert_invalid_request(self.client.post("/api/analyze", json={}))

    def test_analyze_rejects_non_string_field(self):
        for value in (None, [], {}, 42, True):
            with self.subTest(value=value):
                response = self.client.post("/api/analyze", json={"request_text": value})
                self.assert_invalid_request(response)

    def test_analyze_rejects_non_object_json(self):
        for body in ('null', '[]', '"bakery website"', '42', 'true'):
            with self.subTest(body=body):
                response = self.client.post(
                    "/api/analyze", data=body, content_type="application/json"
                )
                self.assert_invalid_request(response)

    def test_analyze_rejects_malformed_json(self):
        response = self.client.post(
            "/api/analyze", data='{"request_text":', content_type="application/json"
        )
        self.assert_invalid_request(response)

    def test_analyze_rejects_missing_body(self):
        self.assert_invalid_request(self.client.post("/api/analyze"))

    def test_frontend_routes_serve_existing_files(self):
        for url, filename in (
            ("/", "index.html"),
            ("/styles.css", "styles.css"),
            ("/app.js", "app.js"),
        ):
            with self.subTest(url=url), self.client.get(url) as response:
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.data, (FRONTEND_DIR / filename).read_bytes())

    def test_health_returns_ok(self):
        response = self.client.get("/api/health")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.mimetype, "application/json")
        self.assertEqual(response.get_json(), {"status": "ok"})
