from pathlib import Path

from flask import Flask, jsonify, request

FRONTEND_DIR = Path(__file__).resolve().parents[1] / "frontend"
app = Flask(__name__, static_folder=str(FRONTEND_DIR), static_url_path="")


@app.get("/")
def index():
    return app.send_static_file("index.html")


@app.get("/api/health")
def health():
    return jsonify(status="ok")


@app.post("/api/analyze")
def analyze():
    data = request.get_json(silent=True)
    request_text = data.get("request_text") if isinstance(data, dict) else None

    if not isinstance(request_text, str) or not request_text.strip():
        return jsonify(error="Enter a project request."), 400

    return jsonify(original_text=request_text)
