"""Authenticated F6 API and saved-project validation."""

import json
import re

from flask import Blueprint, current_app, g, jsonify, request
from google.api_core.exceptions import Aborted, GoogleAPIError
from google.auth.exceptions import GoogleAuthError
from werkzeug.exceptions import BadRequest, RequestEntityTooLarge

from .auth import require_authentication
from .brief import validate_brief
from .project_storage import MAX_PROJECT_BYTES, get_project_store
from .response_data import ResponseConflict

MAX_PROJECT_REQUEST_BYTES = 4 * 1024 * 1024
PROJECT_ID = re.compile(r"[0-9a-f]{32}")
_QUESTION_FIELDS = {"id", "requirement_ids", "question", "source", "selected"}


def _validate_questions(questions, brief):
    if not isinstance(questions, list):
        raise ValueError("questions must be an array.")
    linkable = {item["id"] for item in brief["requirements"] if item["category"] in ("unclear", "missing")}
    seen = set()
    for index, card in enumerate(questions):
        path = f"questions[{index}]"
        if not isinstance(card, dict) or card.keys() != _QUESTION_FIELDS:
            raise ValueError(f"{path} must contain exactly id, requirement_ids, question, source and selected.")
        card_id = card["id"]
        if not isinstance(card_id, str) or not card_id.strip() or card_id in seen:
            raise ValueError(f"{path}.id must be unique nonblank text.")
        seen.add(card_id)
        if not isinstance(card["question"], str) or not card["question"].strip():
            raise ValueError(f"{path}.question must be nonblank text.")
        if card["source"] not in ("ai", "fallback", "manual"):
            raise ValueError(f"{path}.source must be ai, fallback or manual.")
        if not isinstance(card["selected"], bool):
            raise ValueError(f"{path}.selected must be a boolean.")
        links = card["requirement_ids"]
        if not isinstance(links, list) or (not links and card["source"] != "manual"):
            raise ValueError(f"{path}.requirement_ids must be an array with links for generated cards.")
        if any(not isinstance(link, str) or link not in linkable for link in links):
            raise ValueError(f"{path}.requirement_ids must reference current unclear or missing requirements.")
        if len(set(links)) != len(links):
            raise ValueError(f"{path}.requirement_ids must be distinct.")


def _read_project(validate_request_text):
    request.max_content_length = MAX_PROJECT_REQUEST_BYTES
    try:
        data = request.get_json(silent=True)
    except (BadRequest, RecursionError) as error:
        raise ValueError("Invalid JSON request body.") from error
    if not isinstance(data, dict) or data.keys() != {"brief", "questions"}:
        raise ValueError("Expected a JSON object with exactly brief and questions.")
    brief = data["brief"]
    analysis = brief.get("original_analysis") if isinstance(brief, dict) else None
    if not isinstance(analysis, dict):
        raise ValueError("original_analysis must be an F2 analysis object.")
    request_text = validate_request_text({"request_text": analysis.get("original_text")})
    brief = validate_brief(brief, request_text)
    questions = data["questions"]
    _validate_questions(questions, brief)
    # Store compact JSON as a single bytes field. This preserves F3's escaped
    # lone surrogates and avoids Firestore indexing each nested array/map field.
    payload = json.dumps(
        {"brief": brief, "questions": questions}, ensure_ascii=False, separators=(",", ":"),
    ).encode("utf-8", errors="backslashreplace")
    if len(payload) > MAX_PROJECT_BYTES:
        raise RequestEntityTooLarge()
    return payload, brief["project_title"]


class ProjectStorageUnavailable(Exception):
    """The authenticated Firestore client could not complete an operation."""


def project_storage_call(operation, *args, **kwargs):
    try:
        store = current_app.config.get("PROJECT_STORE")
        if store is None:
            store = get_project_store()
        return getattr(store, operation)(*args, **kwargs)
    except (GoogleAPIError, GoogleAuthError, RuntimeError, ValueError) as error:
        # Firestore wraps exhausted transaction retries in ValueError.
        if isinstance(error, ValueError) and not isinstance(error.__cause__, Aborted):
            raise
        current_app.logger.warning("Project storage unavailable (%s)", type(error).__name__)
        raise ProjectStorageUnavailable() from error


def _storage_call(operation, *args, **kwargs):
    return project_storage_call(operation, g.auth_user["uid"], *args, **kwargs)


def _not_found():
    return jsonify(error="Project not found."), 404


def create_projects_blueprint(validate_request_text):
    routes = Blueprint("projects", __name__, url_prefix="/api/projects")

    @routes.errorhandler(ProjectStorageUnavailable)
    def storage_error(_error):
        return jsonify(error="Project storage unavailable."), 503

    @routes.after_request
    def prevent_caching(response):
        response.headers["Cache-Control"] = "no-store"
        return response

    @routes.route("", methods=["GET", "POST"])
    @require_authentication
    def projects():
        if request.method in ("GET", "HEAD"):
            return jsonify(projects=_storage_call("list"))
        return save_project()

    @routes.route("/<path:project_id>", methods=["GET", "PUT", "DELETE"])
    @require_authentication
    def project(project_id):
        if not PROJECT_ID.fullmatch(project_id):
            return _not_found()
        if request.method == "PUT":
            return save_project(project_id)
        result = _storage_call("delete" if request.method == "DELETE" else "get", project_id)
        if not result:
            return _not_found()
        if request.method == "DELETE":
            return jsonify(message="Project deleted successfully.")
        return jsonify(result)

    def save_project(project_id=None):
        try:
            payload, title = _read_project(validate_request_text)
        except RequestEntityTooLarge:
            return jsonify(error="Project is too large to store."), 413
        except ValueError as error:
            return jsonify(error=str(error)), 400
        if project_id is None:
            result = _storage_call("create", payload, title)
        else:
            expected = request.headers.get("If-Match")
            kwargs = {}
            if expected is not None:
                if not re.fullmatch(r'"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z"', expected):
                    return jsonify(error="If-Match must contain the quoted project updated_at."), 400
                kwargs["expected_updated_at"] = expected[1:-1]
            try:
                result = _storage_call("replace", project_id, payload, title, **kwargs)
            except ResponseConflict as error:
                return jsonify(error=str(error), code="PROJECT_STALE"), 409
        if result is None:
            return _not_found()
        return jsonify(result), 201 if project_id is None else 200

    return routes
