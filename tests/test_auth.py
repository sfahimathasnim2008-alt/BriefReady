import gzip
import json
import os
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from email.utils import formatdate
from http.client import HTTPResponse as WireResponse
from io import BytesIO
from threading import Barrier
from unittest.mock import Mock, patch

import firebase_admin
import jwt
import requests
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID
from firebase_admin import auth as firebase_auth
from flask import g
from google.auth.credentials import AnonymousCredentials
from google.auth.exceptions import DefaultCredentialsError
from urllib3.response import HTTPResponse

from backend import auth as auth_module
from backend.app import app, validate_request_text


ENDPOINT = "/api/auth/me"
PROJECT_ID = "briefready-963b9"
TOKEN_HEADER = {"Authorization": "Bearer client-id-token"}
UNAUTHORIZED = {"error": "Authentication required.", "code": "UNAUTHORIZED"}
EXPIRED = {"error": "Session expired.", "code": "TOKEN_EXPIRED"}
UNAVAILABLE = {"error": "Authentication service unavailable.", "code": "AUTH_UNAVAILABLE"}
PROTECTED_ROUTES = (
    ("GET", ENDPOINT),
    ("POST", "/api/analyze"),
    ("GET", "/api/analysis-config"),
    ("POST", "/api/validate-analysis"),
    ("POST", "/api/fallback-analysis"),
    ("POST", "/api/brief/create"),
    ("POST", "/api/brief/validate"),
    ("GET", "/api/questions/config"),
    ("POST", "/api/questions/validate"),
    ("POST", "/api/questions/fallback"),
)


class AuthEndpointTestCase(unittest.TestCase):
    def setUp(self):
        self.client = app.test_client()
        environment = patch.dict(os.environ, {"FIREBASE_PROJECT_ID": PROJECT_ID, "FIREBASE_AUTH_EMULATOR_HOST": ""})
        environment.start()
        self.addCleanup(environment.stop)
        self.addCleanup(self.delete_firebase_app)

    @staticmethod
    def delete_firebase_app():
        try:
            firebase_app = firebase_admin.get_app(auth_module._APP_NAME)
        except ValueError:
            return
        firebase_admin.delete_app(firebase_app)

    def assert_auth_error(self, response, status, body):
        self.assertEqual(response.status_code, status)
        self.assertEqual(response.get_json(), body)


class FirebaseAuthTests(AuthEndpointTestCase):
    def setUp(self):
        super().setUp()
        verifier = patch.object(firebase_auth, "verify_id_token")
        self.verify = verifier.start()
        self.addCleanup(verifier.stop)

    def test_missing_authorization_header_does_not_initialize_firebase(self):
        with patch.object(firebase_admin, "initialize_app") as initialize:
            self.assert_auth_error(self.client.get(ENDPOINT), 401, UNAUTHORIZED)
            initialize.assert_not_called()
        self.verify.assert_not_called()

    def test_malformed_headers_are_rejected(self):
        for value in ("Basic abc", "Bearer", "Bearer  ", "Bearer two tokens", "Bearer abc, Bearer def", "Bearer abc$"):
            with self.subTest(value=value):
                response = self.client.get(ENDPOINT, headers={"Authorization": value})
                self.assert_auth_error(response, 401, UNAUTHORIZED)
        self.verify.assert_not_called()

    def test_invalid_token_returns_unauthorized(self):
        self.verify.side_effect = firebase_auth.InvalidIdTokenError("Bad ID token")
        self.assert_auth_error(self.client.get(ENDPOINT, headers=TOKEN_HEADER), 401, UNAUTHORIZED)

    def test_expired_token_returns_session_expired(self):
        self.verify.side_effect = firebase_auth.ExpiredIdTokenError("Token expired", cause=ValueError())
        self.assert_auth_error(self.client.get(ENDPOINT, headers=TOKEN_HEADER), 401, EXPIRED)

    def test_valid_token_uses_only_verified_claims(self):
        self.verify.return_value = {"uid": "verified-uid", "email": "verified@example.com", "extra": "private"}
        response = self.client.get(
            ENDPOINT,
            headers={"Authorization": "bEaReR client-id-token"},
            query_string={"uid": "forged-query"},
            json={"uid": "forged-body", "email": "forged@example.com"},
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json(), {"uid": "verified-uid", "email": "verified@example.com"})
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        self.verify.assert_called_once_with(
            "client-id-token", app=firebase_admin.get_app(auth_module._APP_NAME), check_revoked=False,
        )

    def test_valid_token_without_email_returns_null(self):
        self.verify.return_value = {"uid": "phone-user"}
        response = self.client.get(ENDPOINT, headers=TOKEN_HEADER)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json(), {"uid": "phone-user", "email": None})

    def test_wrong_project_token_is_rejected_by_project_scoped_verifier(self):
        def verify_wrong_project(token, *, app, check_revoked):
            self.assertEqual(app.project_id, PROJECT_ID)
            self.assertIsInstance(app.credential.get_credential(), AnonymousCredentials)
            self.assertFalse(check_revoked)
            raise firebase_auth.InvalidIdTokenError("Token audience belongs to a different project")

        self.verify.side_effect = verify_wrong_project
        self.assert_auth_error(self.client.get(ENDPOINT, headers=TOKEN_HEADER), 401, UNAUTHORIZED)
        self.verify.assert_called_once()

    def test_missing_or_invalid_uid_fails_closed(self):
        for claims in ({}, {"uid": ""}, {"uid": "  "}, {"uid": 123}, None):
            with self.subTest(claims=claims):
                self.verify.return_value = claims
                self.assert_auth_error(self.client.get(ENDPOINT, headers=TOKEN_HEADER), 401, UNAUTHORIZED)

    def test_missing_project_and_emulator_configuration_fail_closed(self):
        for environment in (
            {"FIREBASE_PROJECT_ID": ""},
            {"FIREBASE_AUTH_EMULATOR_HOST": "127.0.0.1:9099"},
        ):
            with self.subTest(environment=environment), patch.dict(os.environ, environment):
                self.assert_auth_error(self.client.get(ENDPOINT, headers=TOKEN_HEADER), 503, UNAVAILABLE)
        self.verify.assert_not_called()

    def test_initialization_failure_returns_unavailable_and_can_recover(self):
        with patch.object(firebase_admin, "initialize_app", side_effect=RuntimeError("Initialization failed")):
            self.assert_auth_error(self.client.get(ENDPOINT, headers=TOKEN_HEADER), 503, UNAVAILABLE)
            self.verify.assert_not_called()
        self.verify.return_value = {"uid": "verified-uid"}
        self.assertEqual(self.client.get(ENDPOINT, headers=TOKEN_HEADER).status_code, 200)

    def test_verification_service_failures_return_unavailable(self):
        failures = (
            firebase_auth.CertificateFetchError("Certificate request failed", cause=OSError()),
            DefaultCredentialsError("Missing credentials"),
            RuntimeError("Verification service failed"),
        )
        for failure in failures:
            with self.subTest(failure=type(failure).__name__):
                self.verify.side_effect = failure
                with self.assertLogs(app.logger, level="WARNING") as captured:
                    response = self.client.get(ENDPOINT, headers=TOKEN_HEADER)
                self.assert_auth_error(response, 503, UNAVAILABLE)
                self.assertNotIn(str(failure), " ".join(captured.output))

    def test_threads_share_one_firebase_initialization(self):
        start = Barrier(6)

        def get_app():
            start.wait(timeout=5)
            return auth_module._get_firebase_app()

        with patch.object(firebase_admin, "initialize_app", wraps=firebase_admin.initialize_app) as initialize:
            with ThreadPoolExecutor(max_workers=6) as pool:
                futures = [pool.submit(get_app) for _ in range(6)]
                apps = [future.result(timeout=5) for future in futures]
        self.assertTrue(all(item is apps[0] for item in apps))
        initialize.assert_called_once()

    def test_every_project_route_requires_a_token_before_reading_the_body(self):
        with patch("flask.Request.get_json", side_effect=AssertionError("Unauthenticated body parsing")) as read_json:
            for method, path in PROTECTED_ROUTES:
                with self.subTest(method=method, path=path):
                    response = self.client.open(path, method=method, data="{", content_type="application/json")
                    self.assert_auth_error(response, 401, UNAUTHORIZED)
            read_json.assert_not_called()
        self.verify.assert_not_called()

    def test_all_protected_routes_reject_invalid_and_expired_tokens(self):
        for failure, body in (
            (firebase_auth.InvalidIdTokenError("Invalid token"), UNAUTHORIZED),
            (firebase_auth.ExpiredIdTokenError("Expired token", cause=ValueError()), EXPIRED),
        ):
            self.verify.side_effect = failure
            with patch("flask.Request.get_json", side_effect=AssertionError("Rejected body parsing")) as read_json:
                for method, path in PROTECTED_ROUTES:
                    with self.subTest(method=method, path=path, code=body["code"]):
                        response = self.client.open(path, method=method, headers=TOKEN_HEADER, json={})
                        self.assert_auth_error(response, 401, body)
                read_json.assert_not_called()

    def test_public_routes_do_not_call_firebase(self):
        with patch.object(auth_module, "_get_firebase_app") as get_app:
            for path in ("/", "/app.js", "/styles.css", "/api/health"):
                with self.subTest(path=path):
                    with self.client.get(path) as response:
                        self.assertEqual(response.status_code, 200)
            get_app.assert_not_called()
        self.verify.assert_not_called()

    def test_project_processing_sees_verified_identity_and_existing_response_format(self):
        self.verify.return_value = {"uid": "verified-project-user", "email": "verified@example.com"}

        def check_identity(data):
            self.assertEqual(g.auth_user, {"uid": "verified-project-user", "email": "verified@example.com"})
            return validate_request_text(data)

        with patch("backend.app.validate_request_text", side_effect=check_identity):
            response = self.client.post(
                "/api/analyze",
                headers={**TOKEN_HEADER, "X-User-Id": "untrusted-header"},
                query_string={"uid": "untrusted-query"},
                json={"request_text": "Build a scheduling tool.", "uid": "untrusted-body"},
            )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json(), {"original_text": "Build a scheduling tool."})


class FirebaseSDKVerificationTests(AuthEndpointTestCase):
    @classmethod
    def setUpClass(cls):
        # An in-memory signing fixture only. No Firebase or service account keys.
        cls.signing_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "Firebase test signing key")])
        now = datetime.now(timezone.utc)
        certificate = (
            x509.CertificateBuilder()
            .subject_name(name)
            .issuer_name(name)
            .public_key(cls.signing_key.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - timedelta(days=1))
            .not_valid_after(now + timedelta(days=1))
            .sign(cls.signing_key, hashes.SHA256())
        )
        cls.certificate_pem = certificate.public_bytes(serialization.Encoding.PEM).decode("ascii")

    def setUp(self):
        super().setUp()
        self.certificate_body = json.dumps({"test-key": self.certificate_pem}).encode()
        self.certificate_status = 200
        self.transport_patch = patch.object(requests.Session, "request", side_effect=self.certificate_response)
        self.transport = self.transport_patch.start()
        self.addCleanup(self.transport_patch.stop)

    def certificate_response(self, method, url, *, timeout, **kwargs):
        response = requests.Response()
        response.url = url
        response.status_code = self.certificate_status
        response._content = self.certificate_body
        return response

    def token(self, *, key_id="test-key", **overrides):
        now = datetime.now(timezone.utc)
        return jwt.encode({
            "aud": PROJECT_ID,
            "iss": f"https://securetoken.google.com/{PROJECT_ID}",
            "sub": "sdk-verified-user",
            "email": "sdk@example.com",
            "iat": now - timedelta(minutes=10),
            "exp": now + timedelta(minutes=10),
            **overrides,
        }, self.signing_key, algorithm="RS256", headers={"kid": key_id})

    def authenticate(self, token):
        return self.client.get(ENDPOINT, headers={"Authorization": f"Bearer {token}"})

    def test_sdk_verifies_signature_and_passes_ten_second_timeout_to_transport(self):
        response = self.authenticate(self.token())
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json(), {"uid": "sdk-verified-user", "email": "sdk@example.com"})
        self.transport.assert_called_once()
        self.assertEqual(self.transport.call_args.kwargs["timeout"], 10)
        self.assertEqual(
            self.transport.call_args.args[1],
            "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com",
        )

    def test_sdk_rejects_wrong_issuer_and_audience_without_fetching_certificates(self):
        for overrides in ({"iss": "https://securetoken.google.com/other-project"}, {"aud": "other-project"}):
            with self.subTest(overrides=overrides):
                self.assert_auth_error(self.authenticate(self.token(**overrides)), 401, UNAUTHORIZED)
        self.transport.assert_not_called()

    def test_sdk_rejects_an_expired_signed_token(self):
        expired = self.token(exp=datetime.now(timezone.utc) - timedelta(minutes=1))
        self.assert_auth_error(self.authenticate(expired), 401, EXPIRED)
        self.transport.assert_called_once()

    def test_sdk_rejects_a_token_with_a_signature_that_does_not_match(self):
        header, payload, _ = self.token().split(".")
        wrong_signature = self.token(sub="different-user").split(".")[2]
        self.assert_auth_error(self.authenticate(f"{header}.{payload}.{wrong_signature}"), 401, UNAUTHORIZED)
        self.transport.assert_called_once()

    def test_sdk_verifies_without_application_default_credentials(self):
        with patch("google.auth.default", side_effect=DefaultCredentialsError("No ADC")) as adc:
            response = self.authenticate(self.token())
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["uid"], "sdk-verified-user")
        adc.assert_not_called()
        self.transport.assert_called_once()

    def test_sdk_rejects_unknown_key_id_against_usable_certificates(self):
        self.assert_auth_error(self.authenticate(self.token(key_id="unknown-key")), 401, UNAUTHORIZED)
        self.transport.assert_called_once()

    def test_sdk_maps_unusable_certificate_responses_to_service_unavailable(self):
        for body in (
            b"<html>upstream error</html>",
            b'{"test-key":',
            b"\xff",
            b"[]",
            b"{}",
            b'{"test-key":null}',
            b'{"test-key":"invalid PEM"}',
        ):
            with self.subTest(body=body):
                self.certificate_body = body
                self.transport.reset_mock()
                with self.assertLogs(app.logger, level="WARNING") as captured:
                    self.assert_auth_error(self.authenticate(self.token()), 503, UNAVAILABLE)
                self.transport.assert_called_once()
                self.assertEqual(self.transport.call_args.kwargs["timeout"], 10)
                self.assertNotIn(body.decode("utf-8", errors="replace"), " ".join(captured.output))

    def test_sdk_maps_certificate_http_failure_to_service_unavailable(self):
        self.certificate_status = 502
        with self.assertLogs(app.logger, level="WARNING"):
            self.assert_auth_error(self.authenticate(self.token()), 503, UNAVAILABLE)
        self.transport.assert_called_once()

    def test_sdk_maps_certificate_transport_timeout_to_service_unavailable(self):
        self.transport.side_effect = requests.exceptions.Timeout("stubbed certificate timeout")
        with self.assertLogs(app.logger, level="WARNING") as captured:
            self.assert_auth_error(self.authenticate(self.token()), 503, UNAVAILABLE)
        self.transport.assert_called_once()
        self.assertEqual(self.transport.call_args.kwargs["timeout"], 10)
        self.assertNotIn("stubbed certificate timeout", " ".join(captured.output))

    def test_cache_recovers_from_unusable_responses_and_keeps_usable_certificates(self):
        self.transport_patch.stop()
        usable_body = self.certificate_body
        for unusable_body in (b"{}", b'{"test-key":"invalid PEM"}'):
            with self.subTest(body=unusable_body):
                self.delete_firebase_app()
                self.certificate_body = unusable_body
                with patch.object(
                    requests.adapters.HTTPAdapter, "send", autospec=True, side_effect=self.cacheable_response,
                ) as upstream:
                    with self.assertLogs(app.logger, level="WARNING"):
                        self.assert_auth_error(self.authenticate(self.token()), 503, UNAVAILABLE)
                    upstream.assert_called_once()

                    self.certificate_body = usable_body
                    self.assertEqual(self.authenticate(self.token()).status_code, 200)
                    self.assertEqual(upstream.call_count, 2)
                    self.assertNotIn("If-None-Match", upstream.call_args.args[1].headers)
                    # Another fetch would fail. Valid certificates must be served from cache.
                    upstream.side_effect = AssertionError("Unexpected certificate fetch")
                    self.assertEqual(self.authenticate(self.token()).status_code, 200)
                    self.assert_auth_error(self.authenticate(self.token(key_id="unknown-key")), 401, UNAUTHORIZED)
                    self.assertEqual(upstream.call_count, 2)

    def cacheable_response(self, adapter, request, stream, timeout, verify, cert, proxies):
        self.assertEqual(timeout, 10)
        # Stub below CacheControl so the SDK consumes and caches an actual
        # HTTP response, including decoding the compressed upstream body.
        body = gzip.compress(self.certificate_body)
        headers = {
            "Date": formatdate(usegmt=True),
            "Cache-Control": "public, max-age=600",
            "ETag": '"fixture"',
            "Content-Length": str(len(body)),
            "Content-Encoding": "gzip",
        }
        wire_headers = "".join(f"{name}: {value}\r\n" for name, value in headers.items())
        wire_stream = BytesIO(f"HTTP/1.1 200 OK\r\n{wire_headers}\r\n".encode("ascii") + body)
        wire_response = WireResponse(Mock(makefile=Mock(return_value=wire_stream)))
        wire_response.begin()
        raw_response = HTTPResponse(
            body=wire_response, original_response=wire_response, status=200, headers=headers, preload_content=False,
        )
        return adapter.build_response(request, raw_response)
