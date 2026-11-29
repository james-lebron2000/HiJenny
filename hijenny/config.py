"""Runtime configuration (frozen contract, Lead-owned).

All paths are relative to the repository root unless overridden by env vars.
No external services are required for the default offline mode.
"""
from __future__ import annotations

import os
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.getenv("HIJENNY_DATA_DIR", REPO_ROOT / "data"))
DB_PATH = Path(os.getenv("HIJENNY_DB_PATH", DATA_DIR / "hijenny.db"))
WEB_DIR = REPO_ROOT / "web"
RULES_DIR = Path(os.getenv("HIJENNY_RULES_DIR", REPO_ROOT / "hijenny" / "rules"))
SAMPLE_PACKAGE_DIR = REPO_ROOT / "data" / "sample_package"

# ---------------------------------------------------------------------------
# LLM adapter.  Empty key => deterministic rule-based extraction (offline mode).
# Works with any OpenAI-compatible endpoint (vLLM, Azure, DeepSeek, ...).
# ---------------------------------------------------------------------------
LLM_BASE_URL = os.getenv("HIJENNY_LLM_BASE_URL", "https://api.openai.com/v1")
LLM_API_KEY = os.getenv("HIJENNY_LLM_API_KEY", "")
LLAMA_CPP_SCHEMA = os.getenv("HIJENNY_LLAMA_CPP_SCHEMA", "0") == "1"
PUBLIC_COMPARISON_LLM = os.getenv("HIJENNY_PUBLIC_COMPARISON_LLM", "0") == "1"
LLM_MODEL = os.getenv("HIJENNY_LLM_MODEL", "gpt-4o-mini")
LLM_TIMEOUT_S = float(os.getenv("HIJENNY_LLM_TIMEOUT", "120"))
LLM_MAX_PAGES_PER_CALL = int(os.getenv("HIJENNY_LLM_MAX_PAGES", "6"))
LLM_MAX_RETRIES = int(os.getenv("HIJENNY_LLM_RETRIES", "2"))

# "rules" (default, offline) | "hybrid" (rules first, LLM fills gaps) | "llm"
EXTRACT_MODE = os.getenv("HIJENNY_EXTRACT_MODE", "rules").lower()

def _enabled(name: str) -> bool:
    value = os.getenv(name, "0").strip()
    if value not in {"0", "1"}:
        raise ValueError(f"{name} must be 0 or 1")
    return value == "1"


REQUIRE_REVIEW_ACTOR = _enabled("HIJENNY_REQUIRE_REVIEW_ACTOR")
REQUIRE_PROJECT_GRANTS = _enabled("HIJENNY_REQUIRE_PROJECT_GRANTS")
REQUIRE_PROJECT_ROLE = _enabled("HIJENNY_REQUIRE_PROJECT_ROLE") or REQUIRE_PROJECT_GRANTS or REQUIRE_REVIEW_ACTOR
REQUIRE_ORG_HEADER = _enabled("HIJENNY_REQUIRE_ORG_HEADER") or REQUIRE_PROJECT_ROLE

# Capabilities / limits
PDF_WORKERS = int(os.getenv("HIJENNY_PDF_WORKERS", "0"))
SQLITE_BUSY_TIMEOUT_MS = int(os.getenv("HIJENNY_SQLITE_BUSY_TIMEOUT_MS", "8000"))
MAX_UPLOAD_MB = int(os.getenv("HIJENNY_MAX_UPLOAD_MB", "200"))
MAX_PAGES_PER_DOC = int(os.getenv("HIJENNY_MAX_PAGES", "2500"))
PARSER_VERSION = "parser-1.0.0"
SCHEMA_VERSION = "schema-1.0.0"

# Export / report output
EXPORT_SUBDIR = "exports"


def ensure_dirs() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)


def llm_available() -> bool:
    return bool(LLM_API_KEY) and EXTRACT_MODE in {"hybrid", "llm"}


def comparison_llm_available() -> bool:
    return llm_available() or (PUBLIC_COMPARISON_LLM and bool(LLM_API_KEY))
