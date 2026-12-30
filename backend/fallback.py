import re

from .brief import MAX_REQUIREMENT_LENGTH, MAX_REQUIREMENTS
from .validator import validate_analysis


# Prefer specific domains when a request mentions more than one domain keyword.
DOMAINS = (
    ("E-commerce", r"e[- ]?commerce|online (?:store|shop)|shopping (?:site|website)"),
    ("IoT system", r"iot|internet of things|sensor monitoring|connected devices"),
    ("Mobile application", r"(?:(?:mobile|android|ios|food delivery) (?:apps?|applications?)|apps?)"),
    ("Management system", r"management (?:system|software|platform)|(?:inventory|booking) system"),
    ("Website", r"websites?|web sites?|landing pages?"),
)
DOMAIN_PATTERNS = [
    (domain, re.compile(rf"\b(?:{pattern})\b", re.IGNORECASE))
    for domain, pattern in DOMAINS
]

AMBIGUOUS_TERMS = {
    "affordable": "What budget or price range would be acceptable?",
    "modern": "What visual style or reference examples should guide the design?",
    "fast": "What response time or load time would be acceptable?",
    "reliable": "What availability or failure tolerance is expected?",
    "secure": "What data and actions need protection, and against which risks?",
    "user-friendly": "Who will use it, and which tasks should be easy to complete?",
}

GENERAL_TOPICS = (
    ("Target users", r"audience|users?|customers?|staff", "Who is the project for?"),
    ("Budget", r"budget|affordable|cost", "Is there a budget range to work within?"),
    ("Timeline", r"timeline|deadline|launch date", "Is there a target date or timeline?"),
)
DOMAIN_TOPICS = {
    "Website": (
        ("Pages and content", r"pages?|content|menu|catalog", "What pages or content should the site have?"),
    ),
    "E-commerce": (
        ("Products", r"products?|catalog|items?", "What products or services will be sold?"),
        ("Checkout and fulfilment", r"checkout|payments?|shipping|delivery|pickup",
         "If orders will be taken online, how should purchases be completed and fulfilled?"),
    ),
    "Mobile application": (
        ("Target platforms", r"ios|android|platforms?", "Which devices or platforms should the app support?"),
        ("Main workflows", r"workflows?|ordering|tracking|booking|sign[- ]?in",
         "Which tasks should people be able to complete in the app?"),
    ),
    "Management system": (
        ("Records and workflows", r"records?|workflows?|processes",
         "What records or processes should the system manage?"),
        ("User roles", r"roles?|permissions?|admins?", "Will different users need different access?"),
    ),
    "IoT system": (
        ("Devices and measurements", r"devices?|sensors?|temperature|humidity|measurements?",
         "Which devices or measurements are in scope?"),
        ("Connectivity", r"wi[- ]?fi|bluetooth|cellular|network|connectivity",
         "How will devices connect, if they need to communicate remotely?"),
    ),
    "Unknown": (
        ("Project goal", r"goal|objective|purpose", "What should the project achieve?"),
    ),
}

# Recognize simple affirmative requests for known features. Leave more complex
# statements unconfirmed, including clauses that contain negation or uncertainty.
NON_ASSERTIVE = re.compile(
    r"\b(?:no|not|never|without|except|excluding|exclude|avoid|skip|omit|remove|neither|nor|"
    r"maybe|perhaps|possibly|potentially|optional|if|unless|might|may|could|would|"
    r"consider(?:ing)?|unsure|uncertain|whether|instead|alternatively|or|but|"
    r"depending|pending)\b|"
    r"n['’]t\b",
    re.IGNORECASE,
)
FEATURE = (
    r"(?:(?:a |an |the )?(?:contact form|product catalog|shopping cart|"
    r"online (?:orders|ordering|payments?)|order tracking|user logins?|"
    r"inventory management|temperature monitoring|temperature sensors?|"
    r"real[- ]time alerts?|push notifications?|menu pages?))"
)
FEATURE_LIST = re.compile(
    rf"(?:(?:please\s+)?(?:add|include)\s+|"
    rf"(?:i|we)\s+(?:need|want)\s+|"
    rf"(?:it|the (?:site|website|app|system|store))\s+(?:must|should|needs to)\s+(?:have|include|support)\s+)"
    rf"(?P<features>{FEATURE}(?:(?:\s*,\s*(?:and\s+)?|\s+and\s+){FEATURE})*)",
    re.IGNORECASE,
)
PROJECT_REQUEST = re.compile(
    r"(?:please\s+)?(?:(?:i|we)\s+(?:need|want)\s+|(?:build|create|develop)\s+)"
    r"(?P<project>[\w -]+)",
    re.IGNORECASE,
)
SENTENCE_BREAK = re.compile(r"(?<=[.!?;])\s+")


def build_fallback_analysis(request_text):
    """Generate and validate a deterministic set of clarification suggestions."""
    statements = [
        sentence.strip().rstrip(".!;").strip()
        for sentence in SENTENCE_BREAK.split(request_text)
        if "?" not in sentence and not NON_ASSERTIVE.search(sentence)
    ]
    project_type = next(
        (domain for domain, pattern in DOMAIN_PATTERNS if any(pattern.search(s) for s in statements)),
        "Unknown",
    )

    confirmed = []
    for statement in statements:
        match = FEATURE_LIST.fullmatch(statement)
        if match:
            evidence = match["features"]
        else:
            match = PROJECT_REQUEST.fullmatch(statement)
            if not match or not any(
                pattern.search(match["project"]) for _, pattern in DOMAIN_PATTERNS
            ):
                continue
            evidence = match["project"]

        # Keep the user's own wording, including any qualifications in the quote.
        entry = {"requirement": evidence, "evidence": evidence}
        if len(evidence) <= MAX_REQUIREMENT_LENGTH and entry not in confirmed:
            confirmed.append(entry)

    unclear = []
    for term, reason in AMBIGUOUS_TERMS.items():
        pattern = r"user[- ]friendly" if term == "user-friendly" else term
        match = re.search(rf"\b(?:{pattern})\b", request_text, re.IGNORECASE)
        if match:
            unclear.append({"requirement": term, "evidence": match.group(), "reason": reason})

    missing = [
        {"requirement": topic, "reason": question}
        for topic, pattern, question in (*DOMAIN_TOPICS[project_type], *GENERAL_TOPICS)
        if not re.search(rf"\b(?:{pattern})\b", request_text, re.IGNORECASE)
    ]

    # Keep space for uncertainty and gaps when a request contains many clauses.
    confirmed = confirmed[:MAX_REQUIREMENTS - len(unclear) - len(missing)]

    result = validate_analysis(
        request_text,
        {"project_type": project_type, "confirmed": confirmed, "unclear": unclear, "missing": missing},
    )
    result["analysis_mode"] = "fallback"
    return result
