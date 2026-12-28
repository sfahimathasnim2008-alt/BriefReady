from pathlib import Path

from flask import Flask, jsonify, request

from .analysis import ANALYSIS_JSON_SCHEMA, MODEL_ID, SYSTEM_PROMPT
from .fallback import build_fallback_analysis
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


@app.get("/api/analysis-config")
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
def analyze():
    try:
        request_text = validate_request_text(request.get_json(silent=True))
    except ValueError as error:
        return jsonify(error=str(error)), 400

    return jsonify(original_text=request_text)


@app.post("/api/validate-analysis")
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
def fallback_analysis_endpoint():
    try:
        request_text = validate_request_text(request.get_json(silent=True))
    except ValueError as error:
        return jsonify(error=str(error)), 400

    return jsonify(build_fallback_analysis(request_text))
