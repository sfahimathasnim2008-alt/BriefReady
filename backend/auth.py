"""Authenticate protected Flask routes using Firebase ID tokens."""

import json
import os
import re
from functools import partial, wraps
from http import HTTPStatus
from io import BytesIO
from threading import Lock
from weakref import ReferenceType

import firebase_admin
from cachecontrol import CacheControl
from cachecontrol.controller import CacheController
from cryptography import x509
from cryptography.exceptions import UnsupportedAlgorithm
from cryptography.hazmat.primitives.asymmetric.rsa import RSAPublicKey
from firebase_admin import auth as firebase_auth
from flask import current_app, g, jsonify, request
from google.auth.credentials import AnonymousCredentials
from google.auth.exceptions import TransportError
from urllib3.exceptions import HTTPError
from urllib3.response import HTTPResponse


_APP_NAME = "briefready-id-token-verifier"
_SUPPORTED_ADMIN_VERSION = "7.8.0"
_HTTP_TIMEOUT_SECONDS = 10
_INIT_LOCK = Lock()
_BEARER = re.compile(r"Bearer +([A-Za-z0-9._~+/\-]+=*)", re.IGNORECASE | re.ASCII)


def _validate_certificates(body):
    certificates = json.loads(body.decode("utf-8"))
    if not isinstance(certificates, dict) or not certificates:
        raise ValueError("Expected a nonempty certificate map.")
    for key_id, pem in certificates.items():
        if not key_id.strip() or not isinstance(pem, str):
            raise ValueError("Invalid certificate map entry.")
        key = x509.load_pem_x509_certificate(pem.encode("ascii")).public_key()
        if not isinstance(key, RSAPublicKey):
            raise ValueError("Expected an RSA certificate.")


class _CertificateCacheController(CacheController):
    def cache_response(self, request, response_or_ref, body=None, status_codes=None):
        response = response_or_ref() if isinstance(response_or_ref, ReferenceType) else response_or_ref
        if response is None:
            return
        if response.status == HTTPStatus.OK:
            if body is None:
                return
            # CacheControl supplies raw wire bytes. Decode a copy for validation
            # and leave the original bytes and headers intact for the cache.
            encoding = response.headers.get("Content-Encoding", "")
            try:
                with HTTPResponse(
                    body=BytesIO(body), headers={"Content-Encoding": encoding}, preload_content=False,
                ) as buffered:
                    _validate_certificates(buffered.read(decode_content=True))
            except (ValueError, UnsupportedAlgorithm, HTTPError):
                return
        super().cache_response(request, response, body, status_codes)


def _checked_certificate_request(delegate, url, **kwargs):
    response = delegate(url, **kwargs)
    if response.status != HTTPStatus.OK:
        return response  # The SDK already classifies non-200 responses as transport errors.
    try:
        _validate_certificates(response.data)
    except (ValueError, UnsupportedAlgorithm) as error:
        # Admin wraps TransportError as CertificateFetchError before handling token errors.
        raise TransportError("Firebase returned unusable signing certificates.") from error
    return response


def _initialize_verification_app(project_id):
    if firebase_admin.__version__ != _SUPPORTED_ADMIN_VERSION:
        raise RuntimeError("Firebase Admin version has not been verified for this transport.")
    app = firebase_admin.initialize_app(
        AnonymousCredentials(),
        {"projectId": project_id, "httpTimeout": _HTTP_TIMEOUT_SECONDS},
        name=_APP_NAME,
    )
    try:
        # Admin 7.8.0 has no public certificate transport hook. Adapt only this
        # app's certificate session and leave requests and verification to the SDK.
        verifier = firebase_auth._get_client(app)._token_verifier
        CacheControl(verifier.request.session, controller_class=_CertificateCacheController)
        verifier.request = partial(_checked_certificate_request, verifier.request)
    except Exception:
        firebase_admin.delete_app(app)
        raise
    return app


def _get_firebase_app():
    # The Admin SDK relaxes token verification in Auth emulator mode.
    if os.environ.get("FIREBASE_AUTH_EMULATOR_HOST"):
        raise RuntimeError("Firebase Auth emulator mode is unsupported.")
    project_id = os.environ.get("FIREBASE_PROJECT_ID", "").strip()
    if not project_id:
        raise RuntimeError("FIREBASE_PROJECT_ID is required.")

    with _INIT_LOCK:
        try:
            app = firebase_admin.get_app(_APP_NAME)
        except ValueError:
            app = _initialize_verification_app(project_id)
        if app.project_id != project_id:
            raise RuntimeError("Firebase Auth project configuration has changed.")
        return app


def _unauthorized():
    return jsonify(error="Authentication required.", code="UNAUTHORIZED"), 401


def _unavailable(error):
    # SDK exception details can contain information about tokens or credentials.
    current_app.logger.warning("Firebase authentication unavailable (%s)", type(error).__name__)
    return jsonify(error="Authentication service unavailable.", code="AUTH_UNAVAILABLE"), 503


def require_authentication(view):
    """Require a Firebase ID token and expose the verified identity as g.auth_user."""
    @wraps(view)
    def protected_view(*args, **kwargs):
        match = _BEARER.fullmatch(request.headers.get("Authorization", ""))
        if match is None:
            return _unauthorized()

        try:
            app = _get_firebase_app()
        except Exception as error:
            return _unavailable(error)

        try:
            # F5 does not check revocation before the ID token expires.
            claims = firebase_auth.verify_id_token(match[1], app=app, check_revoked=False)
        except firebase_auth.ExpiredIdTokenError:
            return jsonify(error="Session expired.", code="TOKEN_EXPIRED"), 401
        except firebase_auth.CertificateFetchError as error:
            return _unavailable(error)
        except firebase_auth.InvalidIdTokenError:
            return _unauthorized()
        except Exception as error:
            return _unavailable(error)

        uid = claims.get("uid") if isinstance(claims, dict) else None
        if not isinstance(uid, str) or not uid.strip():
            return _unauthorized()

        email = claims.get("email")
        g.auth_user = {"uid": uid, "email": email if isinstance(email, str) else None}
        return view(*args, **kwargs)

    return protected_view
