"""Scoped Firebase verification for backend business-logic tests."""

from unittest.mock import patch

from backend import auth as auth_module
from backend.app import app


def authenticated_client(test_case):
    """Exercise the real decorator without loading credentials or calling Firebase."""
    app_patch = patch.object(auth_module, "_get_firebase_app", return_value=object())
    verifier_patch = patch.object(
        auth_module.firebase_auth, "verify_id_token",
        return_value={"uid": "business-test-user", "email": "test@example.com"},
    )
    app_patch.start()
    test_case.addCleanup(app_patch.stop)
    verifier_patch.start()
    test_case.addCleanup(verifier_patch.stop)
    client = app.test_client()
    client.environ_base["HTTP_AUTHORIZATION"] = "Bearer business-test-token"
    return client
