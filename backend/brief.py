"""Build and normalize stateless editable briefs from F2 analysis responses."""

import re

from .validator import ANALYSIS_FIELDS, ENTRY_FIELDS, SERVER_FIELDS, validate_analysis

MAX_ANALYSIS_BODY_BYTES = 512 * 1024
MAX_BRIEF_BODY_BYTES = 4 * 1024 * 1024
MAX_REQUIREMENTS = 200
MAX_TITLE_LENGTH = 200
MAX_REQUIREMENT_LENGTH = 2_000
MAX_REASON_LENGTH = 2_000
MAX_EVIDENCE_LENGTH = 10_000

BRIEF_FIELDS = {"project_title", "original_analysis", "requirements"}
REQUIREMENT_FIELDS = {
    "id", "requirement", "category", "source", "original_requirement_id",
    "evidence", "reason",
}
ANALYSIS_SOURCES = ("ai", "fallback")
REQUIREMENT_ID = re.compile(r"[A-Za-z0-9_-]{1,64}")


def _require_fields(value, fields, path):
    if not isinstance(value, dict) or value.keys() != fields:
        raise ValueError(f"{path} must be an object with exactly: {', '.join(sorted(fields))}.")


def _check_text(value, limit, path, *, nullable=False):
    if nullable and value is None:
        return
    if not isinstance(value, str) or len(value) > limit or not value.strip():
        raise ValueError(f"{path} must be non-blank text of at most {limit:,} characters.")


def _original_requirements(analysis, request_text):
    _require_fields(analysis, ANALYSIS_FIELDS | SERVER_FIELDS, "original_analysis")
    if analysis["analysis_mode"] not in ANALYSIS_SOURCES:
        raise ValueError("original_analysis.analysis_mode must be ai or fallback.")
    _check_text(analysis["project_type"], MAX_TITLE_LENGTH, "original_analysis.project_type")

    requirements = {}
    for category, fields in ENTRY_FIELDS.items():
        entries = analysis[category]
        if not isinstance(entries, list):
            raise ValueError(f"original_analysis.{category} must be an array.")
        if len(requirements) + len(entries) > MAX_REQUIREMENTS:
            raise ValueError(f"original_analysis may contain at most {MAX_REQUIREMENTS} requirements.")
        for index, entry in enumerate(entries):
            path = f"original_analysis.{category}[{index}]"
            _require_fields(entry, set(fields), path)
            _check_text(entry["requirement"], MAX_REQUIREMENT_LENGTH, f"{path}.requirement")
            _check_text(entry.get("reason"), MAX_REASON_LENGTH, f"{path}.reason", nullable=True)
            requirement_id = f"req-{len(requirements) + 1}"
            requirements[requirement_id] = {
                "id": requirement_id,
                "requirement": entry["requirement"],
                "category": category,
                "source": analysis["analysis_mode"],
                "original_requirement_id": requirement_id,
                "evidence": entry.get("evidence"),
                "reason": entry.get("reason"),
            }

    # F2 checks nested field types and requires literal evidence from the request.
    validate_analysis(request_text, analysis)
    return requirements


def create_brief(analysis, request_text):
    originals = _original_requirements(analysis, request_text)
    return {
        "project_title": analysis["project_type"],
        "original_analysis": analysis,
        "requirements": list(originals.values()),
    }


def validate_brief(brief, request_text):
    _require_fields(brief, BRIEF_FIELDS, "brief")
    _check_text(brief["project_title"], MAX_TITLE_LENGTH, "project_title")
    originals = _original_requirements(brief["original_analysis"], request_text)
    requirements = brief["requirements"]
    if not isinstance(requirements, list) or len(requirements) > MAX_REQUIREMENTS:
        raise ValueError(f"requirements must be an array with at most {MAX_REQUIREMENTS} entries.")

    seen_ids = set()
    seen_refs = set()
    normalized = []
    for index, entry in enumerate(requirements):
        path = f"requirements[{index}]"
        _require_fields(entry, REQUIREMENT_FIELDS, path)
        requirement_id = entry["id"]
        if not isinstance(requirement_id, str) or not REQUIREMENT_ID.fullmatch(requirement_id):
            raise ValueError(f"{path}.id must contain 1–64 ASCII letters, digits, underscores or hyphens.")
        if requirement_id in seen_ids:
            raise ValueError(f"{path}.id is duplicated.")
        seen_ids.add(requirement_id)

        ref = entry["original_requirement_id"]
        if ref is not None:
            if not isinstance(ref, str) or ref not in originals:
                raise ValueError(f"{path}.original_requirement_id is invalid.")
            if ref in seen_refs:
                raise ValueError(f"{path}.original_requirement_id is duplicated.")
            seen_refs.add(ref)

        if not isinstance(entry["category"], str) or entry["category"] not in ENTRY_FIELDS:
            raise ValueError(f"{path}.category must be confirmed, unclear or missing.")
        if entry["source"] not in (*ANALYSIS_SOURCES, "manual"):
            raise ValueError(f"{path}.source must be ai, fallback or manual.")
        _check_text(entry["requirement"], MAX_REQUIREMENT_LENGTH, f"{path}.requirement")
        _check_text(entry["reason"], MAX_REASON_LENGTH, f"{path}.reason", nullable=True)
        _check_text(entry["evidence"], MAX_EVIDENCE_LENGTH, f"{path}.evidence", nullable=True)

        original = originals.get(ref)
        unchanged = original is not None and all(
            entry[field] == original[field] for field in ("requirement", "category", "reason")
        )
        normalized.append({
            **entry,
            "source": original["source"] if unchanged else "manual",
            "evidence": original["evidence"] if unchanged else None,
        })

    return {**brief, "requirements": normalized}
