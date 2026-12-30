"""Owner management and anonymous retrieval for F7 sharing links."""

import re
import secrets
from hashlib import sha256

from flask import Blueprint, g, jsonify, request
from werkzeug.exceptions import BadRequest, RequestEntityTooLarge

from .auth import require_authentication
from .projects import PROJECT_ID, ProjectStorageUnavailable, project_storage_call

sharing = Blueprint("sharing", __name__)
SHARE_TOKEN = re.compile(r"[A-Za-z0-9_-]{43}", re.ASCII)
_PUBLIC_ERRORS = {
    "invalid": ("This sharing link is invalid.", "SHARE_INVALID", 404),
    "expired": ("This sharing link has expired.", "SHARE_EXPIRED", 410),
    "revoked": ("This sharing link has been revoked.", "SHARE_REVOKED", 410),
}


def share_digest(token):
    return sha256(token.encode("ascii")).hexdigest()


@sharing.after_request
def prevent_caching(response):
    response.headers["Cache-Control"] = "no-store"
    response.headers["Referrer-Policy"] = "no-referrer"
    return response


@sharing.errorhandler(ProjectStorageUnavailable)
def storage_unavailable(_error):
    return jsonify(error="Project storage unavailable."), 503


@sharing.route("/api/projects/<project_id>/share", methods=["GET", "POST", "DELETE"])
@require_authentication
def manage_share(project_id):
    if not PROJECT_ID.fullmatch(project_id):
        return jsonify(error="Project not found."), 404

    owner = g.auth_user["uid"]
    if request.method == "POST":
        token = secrets.token_urlsafe(32)
        result = project_storage_call("generate_share", owner, project_id, share_digest(token))
        if result is not None:
            return jsonify(**result, token=token), 201
    elif request.method == "DELETE":
        result = project_storage_call("revoke_share", owner, project_id)
    else:
        result = project_storage_call("share_status", owner, project_id)
    if result is None:
        return jsonify(error="Project not found."), 404
    return jsonify(result)


@sharing.post("/api/shared-projects/resolve")
def resolve_share():
    # Tokens travel in a small JSON body, so they never appear in request URLs.
    request.max_content_length = 1024
    try:
        data = request.get_json(silent=True)
    except (BadRequest, RequestEntityTooLarge, RecursionError):
        data = None
    token = data.get("token") if isinstance(data, dict) and data.keys() == {"token"} else None
    status, content = "invalid", None
    if isinstance(token, str) and SHARE_TOKEN.fullmatch(token):
        status, content = project_storage_call("resolve_share", share_digest(token))
    if status == "active":
        return jsonify(content)
    return public_share_error(status)


def public_share_error(status):
    error, code, http_status = _PUBLIC_ERRORS[status]
    return jsonify(error=error, code=code), http_status
