from pathlib import Path

from flask import Flask, g, jsonify, request
from werkzeug.exceptions import BadRequest, RequestEntityTooLarge

from .analysis import ANALYSIS_JSON_SCHEMA, MODEL_ID, SYSTEM_PROMPT
from .auth import require_authentication
from .brief import MAX_ANALYSIS_BODY_BYTES, MAX_BRIEF_BODY_BYTES, create_brief, validate_brief
from .fallback import build_fallback_analysis
from .projects import create_projects_blueprint
from .questions import (
    QUESTIONS_JSON_SCHEMA,
    QUESTIONS_SYSTEM_PROMPT,
    build_fallback_questions,
    validate_ai_questions,
)
from .responses import responses
from .sharing import sharing
from .validator import AnalysisValidationError, validate_analysis

FRONTEND_DIR = Path(__file__).resolve().parents[1] / "frontend"
MAX_REQUEST_LENGTH = 10_000
app = Flask(__name__, static_folder=str(FRONTEND_DIR), static_url_path="")


@app.get("/")
def index():
    return app.send_static_file("index.html")


@app.get("/api/health")
def health():
    return jsonify(status="ok")


@app.get("/api/auth/me")
@require_authentication
def auth_me():
    response = jsonify(g.auth_user)
    response.headers["Cache-Control"] = "no-store"
    return response


@app.get("/api/analysis-config")
@require_authentication
def analysis_config():
    return jsonify(model_id=MODEL_ID, system_prompt=SYSTEM_PROMPT, json_schema=ANALYSIS_JSON_SCHEMA)


def validate_request_text(data):
    request_text = data.get("request_text") if isinstance(data, dict) else None

    if isinstance(request_text, str):
        # Textarea maxlength and JavaScript string length count UTF-16 code units.
        length = len(request_text.encode("utf-16-le", errors="surrogatepass")) // 2
        if length > MAX_REQUEST_LENGTH:
            raise ValueError("Project request must not exceed 10,000 characters.")

    if not isinstance(request_text, str) or not request_text.strip():
        raise ValueError("Enter a project request.")

    return request_text


@app.post("/api/analyze")
@require_authentication
def analyze():
    try:
        request_text = validate_request_text(request.get_json(silent=True))
    except ValueError as error:
        return jsonify(error=str(error)), 400

    return jsonify(original_text=request_text)


@app.post("/api/validate-analysis")
@require_authentication
def validate_analysis_endpoint():
    data = request.get_json(silent=True)
    try:
        request_text = validate_request_text(data)
    except ValueError as error:
        return jsonify(error=str(error)), 400

    try:
        result = validate_analysis(request_text, data.get("analysis"))
    except AnalysisValidationError as error:
        return jsonify(error=str(error)), 400

    return jsonify(result)


@app.post("/api/fallback-analysis")
@require_authentication
def fallback_analysis_endpoint():
    try:
        request_text = validate_request_text(request.get_json(silent=True))
    except ValueError as error:
        return jsonify(error=str(error)), 400

    return jsonify(build_fallback_analysis(request_text))


def _read_brief_json(limit):
    request.max_content_length = limit
    try:
        data = request.get_json(silent=True)
    except RequestEntityTooLarge as error:
        raise ValueError("The JSON body exceeds the size limit for this endpoint.") from error
    except BadRequest as error:
        raise ValueError("The JSON request body could not be read completely.") from error
    except RecursionError as error:
        raise ValueError("The JSON body is nested too deeply.") from error
    if not isinstance(data, dict):
        raise ValueError("Expected a JSON object.")
    return data


def _brief_request_text(analysis):
    if not isinstance(analysis, dict):
        raise ValueError("original_analysis must be an F2 analysis object.")
    return validate_request_text({"request_text": analysis.get("original_text")})


def _serialize_brief(brief):
    # Preserve lone surrogates accepted by F2 as JSON escapes, since they
    # cannot be encoded directly in UTF-8.
    body = app.json.dumps(brief, ensure_ascii=False, separators=(",", ":")).encode(
        "utf-8", errors="backslashreplace",
    )
    if len(body) > MAX_BRIEF_BODY_BYTES:
        raise ValueError("The normalized brief exceeds the size limit for validation.")
    return body


def _brief_response(brief):
    return app.response_class(_serialize_brief(brief), mimetype="application/json")


@app.post("/api/brief/create")
@require_authentication
def create_brief_endpoint():
    try:
        analysis = _read_brief_json(MAX_ANALYSIS_BODY_BYTES)
        return _brief_response(create_brief(analysis, _brief_request_text(analysis)))
    except ValueError as error:
        return jsonify(error=str(error)), 400


@app.post("/api/brief/validate")
@require_authentication
def validate_brief_endpoint():
    try:
        brief = _read_brief_json(MAX_BRIEF_BODY_BYTES)
        request_text = _brief_request_text(brief.get("original_analysis"))
        return _brief_response(validate_brief(brief, request_text))
    except ValueError as error:
        return jsonify(error=str(error)), 400


def _validate_question_brief(brief):
    if not isinstance(brief, dict):
        raise ValueError("brief must be an F3 brief object.")
    request_text = _brief_request_text(brief.get("original_analysis"))
    normalized = validate_brief(brief, request_text)
    _serialize_brief(normalized)
    return normalized


@app.get("/api/questions/config")
@require_authentication
def questions_config():
    return jsonify(model_id=MODEL_ID, system_prompt=QUESTIONS_SYSTEM_PROMPT, json_schema=QUESTIONS_JSON_SCHEMA)


@app.post("/api/questions/fallback")
@require_authentication
def fallback_questions_endpoint():
    try:
        brief = _validate_question_brief(_read_brief_json(MAX_BRIEF_BODY_BYTES))
    except ValueError as error:
        return jsonify(error=str(error)), 400
    return jsonify(build_fallback_questions(brief))


@app.post("/api/questions/validate")
@require_authentication
def validate_questions_endpoint():
    try:
        data = _read_brief_json(MAX_BRIEF_BODY_BYTES)
        if data.keys() != {"brief", "questions"}:
            raise ValueError("Expected an object with exactly brief and questions.")
        brief = _validate_question_brief(data["brief"])
        result = validate_ai_questions(brief, data["questions"])
    except ValueError as error:
        return jsonify(error=str(error)), 400
    return jsonify(result)


app.register_blueprint(create_projects_blueprint(validate_request_text))

app.register_blueprint(sharing)
app.register_blueprint(responses)


@app.get("/share")
@app.get("/share.html")
def shared_project_page():
    response = app.send_static_file("share.html")
    response.headers["Cache-Control"] = "no-store"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["Content-Security-Policy"] = (
        "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
    )
    return response
