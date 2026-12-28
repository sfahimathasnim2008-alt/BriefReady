ENTRY_FIELDS = {
    "confirmed": ("requirement", "evidence"),
    "unclear": ("requirement", "evidence", "reason"),
    "missing": ("requirement", "reason"),
}
ANALYSIS_FIELDS = {"project_type", *ENTRY_FIELDS}
SERVER_FIELDS = {"original_text", "analysis_mode"}


class AnalysisValidationError(ValueError):
    """The submitted analysis does not match the supported schema."""


def require_non_empty_string(value, path):
    if not isinstance(value, str) or not value.strip():
        raise AnalysisValidationError(f"{path} must be a non-empty string.")


def validate_analysis(request_text, analysis):
    """Validate structure and literal evidence against already validated request text."""
    if not isinstance(analysis, dict):
        raise AnalysisValidationError("analysis must be a JSON object.")

    if analysis.keys() - ANALYSIS_FIELDS - SERVER_FIELDS:
        raise AnalysisValidationError("analysis contains unsupported fields.")

    require_non_empty_string(analysis.get("project_type"), "analysis.project_type")
    for section, fields in ENTRY_FIELDS.items():
        entries = analysis.get(section)
        if not isinstance(entries, list):
            raise AnalysisValidationError(f"analysis.{section} must be an array.")

        for index, entry in enumerate(entries):
            path = f"analysis.{section}[{index}]"
            if not isinstance(entry, dict) or entry.keys() != set(fields):
                expected = ", ".join(fields)
                raise AnalysisValidationError(f"{path} must be an object with fields {expected}.")

            for field in fields:
                require_non_empty_string(entry[field], f"{path}.{field}")

            if "evidence" in fields and entry["evidence"] not in request_text:
                raise AnalysisValidationError(
                    f"{path}.evidence must be an exact substring of request_text."
                )

    return {
        "original_text": request_text,
        "analysis_mode": "ai",
        **{field: analysis[field] for field in ANALYSIS_FIELDS},
    }
