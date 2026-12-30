"""Public client submission and authenticated review APIs."""

import re

from flask import Blueprint, g, jsonify, request
from werkzeug.exceptions import BadRequest, RequestEntityTooLarge

from .auth import require_authentication
from .projects import PROJECT_ID, ProjectStorageUnavailable, project_storage_call
from .response_data import ResponseConflict, ResponseInputError, ResponseTooLarge, read_answers, read_decision
from .sharing import SHARE_TOKEN, public_share_error, share_digest

responses = Blueprint("responses", __name__)
_KEY = re.compile(r"[0-9a-f]{64}")
_PUBLIC_LIMIT = 1024 * 1024
_REVIEW_LIMIT = 5 * 1024 * 1024


def _is_key(value):
    return isinstance(value, str) and _KEY.fullmatch(value) is not None


def _read_body(limit):
    request.max_content_length = limit
    try:
        return request.get_json(silent=True)
    except (BadRequest, RecursionError) as error:
        raise ResponseInputError("Invalid JSON request body.") from error


def _token_digest(data):
    token = data.get("token") if isinstance(data, dict) else None
    return share_digest(token) if isinstance(token, str) and SHARE_TOKEN.fullmatch(token) else None


def _not_found():
    return jsonify(error="Project or response not found."), 404


@responses.after_request
def prevent_caching(response):
    response.headers["Cache-Control"] = "no-store"
    response.headers["Referrer-Policy"] = "no-referrer"
    return response


@responses.errorhandler(ProjectStorageUnavailable)
def unavailable(_error):
    return jsonify(error="Project storage unavailable."), 503


@responses.errorhandler(ResponseConflict)
def conflict(error):
    return jsonify(error=str(error), code="RESPONSE_STALE"), 409


@responses.errorhandler(ResponseInputError)
def invalid(error):
    return jsonify(error=str(error)), 400


@responses.errorhandler(RequestEntityTooLarge)
@responses.errorhandler(ResponseTooLarge)
def too_large(_error):
    return jsonify(error="This response or resulting brief is too large to store."), 413


@responses.post("/api/shared-projects/response-form")
def response_form():
    data = _read_body(1024)
    digest = _token_digest(data)
    if digest is None or data.keys() != {"token"}:
        return public_share_error("invalid")
    status, form = project_storage_call("response_form", digest)
    return jsonify(form) if status == "active" else public_share_error(status)


@responses.post("/api/shared-projects/responses")
def submit_response():
    data = _read_body(_PUBLIC_LIMIT)
    digest = _token_digest(data)
    if digest is None:
        return public_share_error("invalid")
    if data.keys() != {"token", "revision", "answers"} or not _is_key(data["revision"]):
        raise ResponseInputError("Send exactly token, revision and answers from the current form.")
    answers = read_answers(data["answers"], _is_key)
    status, result = project_storage_call("submit_response", digest, data["revision"], answers)
    if status in ("created", "duplicate"):
        return jsonify(**result, duplicate=status == "duplicate"), 201 if status == "created" else 200
    return public_share_error(status)


@responses.get("/api/projects/<project_id>/responses")
@require_authentication
def list_responses(project_id):
    if not PROJECT_ID.fullmatch(project_id):
        return _not_found()
    cursor = request.args.get("after")
    if cursor is not None and not _is_key(cursor):
        raise ResponseInputError("The response page cursor is invalid.")
    result = project_storage_call("list_responses", g.auth_user["uid"], project_id, cursor)
    return jsonify(result) if result is not None else _not_found()


@responses.put("/api/projects/<project_id>/responses/<response_id>/answers/<question_id>")
@require_authentication
def decide_response(project_id, response_id, question_id):
    if not PROJECT_ID.fullmatch(project_id) or not _is_key(response_id) or not _is_key(question_id):
        return _not_found()
    decision, edits = read_decision(_read_body(_REVIEW_LIMIT))
    result = project_storage_call(
        "decide_response", g.auth_user["uid"], project_id, response_id, question_id, decision, edits,
    )
    return jsonify(result) if result is not None else _not_found()
