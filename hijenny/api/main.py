"""HiJenny — HTTP API + review web UI host (app-dev owned).

Run locally:

    uvicorn hijenny.api.main:app --reload --port 8123

The app is deliberately tolerant of pipeline modules that are not yet present:
ingestion/reporting imports are lazy and missing modules surface as clear
``503``/stage errors instead of breaking app startup.
"""
from __future__ import annotations

import asyncio
import hashlib
import inspect
import json
import mimetypes
import os
import subprocess
import sys
from threading import BoundedSemaphore
import re
from contextlib import asynccontextmanager
from decimal import Decimal
from datetime import date
from uuid import UUID
from pathlib import Path
from typing import Annotated, Any, Literal
from urllib.parse import quote

from fastapi import APIRouter, Depends, Request, FastAPI, File, Header, HTTPException, Path as PathParam, Query, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, StringConstraints, field_validator

from hijenny import config, exports, pipeline, reporting, store
from sqlalchemy import text
from hijenny.api.discovery import CandidateReviewSnapshot, ComparisonRequest, Nomination, RightsRoute, SupplyRoute
from hijenny.api.org_scope import PrivateProjectCachePolicy, check_project_role, gateway_user, project_grants, request_org, require_project, review_actor
from hijenny.parse_coverage import pdf_review_ranges
from hijenny import diligence
from hijenny.schemas import Owner, Priority, QuestionDraft, utcnow

_OCR_SLOTS = BoundedSemaphore(2)

SERVICE_NAME = "HiJenny API"
VERSION = "0.1.0"
# git archive expands this marker when packaging a specific commit.
_ARCHIVE_COMMIT = "$Format:%H$"
RELEASE_COMMIT = _ARCHIVE_COMMIT if re.fullmatch(r"[0-9a-f]{40}|[0-9a-f]{64}", _ARCHIVE_COMMIT) else None

MAX_UPLOAD_BYTES = max(1, int(config.MAX_UPLOAD_MB)) * 1024 * 1024
_WEB_DIR = Path(config.WEB_DIR)

_DOC_TYPE_ORDER = [
    ("csr", "CSR"),
    ("clinical study report", "CSR"),
    ("protocol", "PROTOCOL"),
    ("sap", "SAP"),
    ("statistical analysis plan", "SAP"),
    ("investigator", "IB"),
    ("investigator's brochure", "IB"),
    ("safety", "SAFETY"),
    ("disposition", "DISPOSITION"),
    ("cmc", "CMC"),
    ("manufactur", "CMC"),
    ("nonclinical", "PRECLINICAL"),
    ("preclinical", "PRECLINICAL"),
    ("regulatory", "REGULATORY"),
    ("patent", "PATENT"),
    ("commercial", "COMMERCIAL"),
    ("forecast", "COMMERCIAL"),
]

# ---------------------------------------------------------------------------
# Dependencies / helpers
# ---------------------------------------------------------------------------


def _data_dir() -> Path:
    return Path(config.DATA_DIR)


def _project_dir(project_id: str) -> Path:
    return exports.project_dir(project_id)


def _documents_dir(project_id: str) -> Path:
    return exports.documents_dir(project_id)


def _exports_dir(project_id: str) -> Path:
    return exports.exports_dir(project_id)


def _project_or_404(session, project_id: str, org_id: str | None = None) -> dict:
    project = store.get_project(session, project_id)
    if not project:
        raise HTTPException(status_code=404, detail=f"Project not found: {project_id}")
    if org_id and project.get("org_id") != org_id:
        raise HTTPException(status_code=404, detail=f"Project not found: {project_id}")
    return project


def _document_or_404(session, document_id: str, project_id: str | None = None) -> dict:
    document = store.get_document(session, document_id)
    if not document or (project_id and document.get("project_id") != project_id):
        raise HTTPException(status_code=404, detail=f"Document not found: {document_id}")
    return document


def _finding_or_404(session, finding_id: str) -> dict:
    finding = store.get_finding(session, finding_id)
    if not finding:
        raise HTTPException(status_code=404, detail=f"Finding not found: {finding_id}")
    return finding


def _question_or_404(session, question_id: str) -> dict:
    question = store.get_question(session, question_id)
    if not question:
        raise HTTPException(status_code=404, detail=f"Question not found: {question_id}")
    return question


def _evidence_or_404(session, evidence_id: str) -> dict:
    rows = store.get_evidence_by_ids(session, [evidence_id])
    if not rows:
        raise HTTPException(status_code=404, detail=f"Evidence not found: {evidence_id}")
    return rows[0]


def _rel_to_data(path: str | Path) -> str | None:
    """Return the POSIX path relative to DATA_DIR, or None when outside it."""
    try:
        return Path(path).resolve().relative_to(_data_dir().resolve()).as_posix()
    except (ValueError, OSError):
        return None


def file_url(path: str | Path) -> str:
    """Public URL for a file under DATA_DIR ('' when outside/serving unsafe)."""
    rel = _rel_to_data(path)
    if rel is None:
        return ""
    return "/api/files/" + quote(rel, safe="/")


def _stored_path_url(document: dict) -> str:
    stored = (document.get("stored_path") or "").strip()
    if not stored:
        return ""
    candidate = Path(stored)
    if not candidate.is_absolute():
        candidate = _data_dir() / candidate
    return file_url(candidate)


def _doc_json(document: dict) -> dict:
    out = dict(document)
    url = _stored_path_url(document)
    name = str(document.get("filename") or "")
    out["pdf_review_ranges"] = pdf_review_ranges(document)
    out["file_url"] = url
    out["pdf_url"] = url if name.lower().endswith(".pdf") else ""
    out["is_pdf"] = name.lower().endswith(".pdf")
    return out


def _safe_filename(raw: str | None) -> str:
    name = Path(raw or "upload.bin").name
    name = re.sub(r"[\x00-\x1f<>:\"/\\|?*]+", "_", name).strip(" .")
    return name or "upload.bin"


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _group_counts(rows: list[dict], field: str) -> dict[str, int]:
    counts: dict[str, int] = {}
    for row in rows:
        key = str(row.get(field) or "unknown")
        counts[key] = counts.get(key, 0) + 1
    return dict(sorted(counts.items(), key=lambda kv: (-kv[1], kv[0])))


def _guess_doc_type(filename: str) -> str:
    """Classification fallback until ``hijenny.ingestion`` exists (heuristic)."""
    try:  # pragma: no cover - depends on parser-dev module availability
        from hijenny import ingestion  # type: ignore

        for attr in ("classify_filename", "classify_document", "classify"):
            func = getattr(ingestion, attr, None)
            if callable(func):
                try:
                    result = func(filename)
                except Exception:
                    continue
                if isinstance(result, (tuple, list)) and result:
                    result = result[0]
                if isinstance(result, str) and result:
                    return result.upper()
    except Exception:
        pass
    lowered = filename.lower()
    for needle, doc_type in _DOC_TYPE_ORDER:
        if needle in lowered:
            return doc_type
    return "OTHER"


def _document_detail(session, project_id: str, document_id: str) -> dict:
    document = _document_or_404(session, document_id, project_id)
    pages = store.get_pages(session, document_id)
    evidence = store.get_evidence(session, project_id, document_id=document_id)
    doc = _doc_json(document)
    doc["pages"] = [
        {"page_no": page["page_no"], "char_count": page.get("char_count", len(page.get("text") or ""))}
        for page in pages
    ]
    doc["evidence_count"] = len(evidence)
    return {"document": doc, "project_id": project_id}


def _page_payload(session, project_id: str, document_id: str, page: int) -> dict:
    document = _document_or_404(session, document_id, project_id)
    page_data = store.get_page(session, document_id, page)
    if page_data is None:
        raise HTTPException(
            status_code=404,
            detail=f"Page {page} of document {document_id} is not parsed/available",
        )
    pages = store.get_pages(session, document_id)
    evidence = store.get_evidence(session, project_id, document_id=document_id)
    page_evidence = [ev for ev in evidence if int(ev.get("page") or 0) == page]
    return {
        "project_id": project_id,
        "document": _doc_json(document),
        "page": page_data,
        "page_no": page_data["page_no"],
        "total_pages": len(pages) or document.get("page_count") or 0,
        "blocks": page_data.get("blocks", []),
        "text": page_data.get("text", ""),
        "evidence": page_evidence,
    }


def _outputs_info(project_id: str) -> dict:
    md = exports.export_filename(project_id, "md")
    docx = exports.export_filename(project_id, "docx")
    xlsx = exports.export_filename(project_id, "questions")
    return {
        "report_md": {"exists": md.is_file(), "url": file_url(md), "name": md.name},
        "report_docx": {"exists": docx.is_file(), "url": file_url(docx), "name": docx.name},
        "questions_xlsx": {"exists": xlsx.is_file(), "url": file_url(xlsx), "name": xlsx.name},
    }


def _progress(run: dict) -> dict:
    """Progress summary for a run row.

    ``pipeline.progress`` indexes every stage key directly, so partial stats
    (a run between stages) would raise; normalise missing stage keys first and
    fall back to an equivalent local calculation.
    """
    stats = dict(run.get("stats") or {})
    for stage in pipeline.STAGES:
        stats.setdefault(f"stage_{stage.lower()}", {})
    normalized = dict(run)
    normalized["stats"] = stats
    try:
        return pipeline.progress(normalized)
    except Exception:  # noqa: BLE001 - keep the UI alive on unexpected stats shapes
        done = sum(
            1
            for stage in pipeline.STAGES
            if isinstance(stats.get(f"stage_{stage.lower()}"), dict)
            and stats[f"stage_{stage.lower()}"].get("state") == "done"
        )
        return {
            "run_id": run.get("run_id"),
            "state": run.get("state"),
            "status": run.get("status"),
            "stages_done": done,
            "stages_total": len(pipeline.STAGES),
            "percent": round(100 * done / len(pipeline.STAGES)),
            "error": run.get("error"),
        }


def _run_json(run: dict) -> dict:
    return {"run": run, "progress": _progress(run)}


# ---------------------------------------------------------------------------
# Lazy pipeline glue (modules may not exist yet)
# ---------------------------------------------------------------------------


def _ingest_file_handler():
    """Return ``hijenny.ingestion.ingest_file`` when available, else None."""
    try:
        from hijenny.ingestion import ingest_file  # type: ignore

        return ingest_file
    except Exception:
        return None


def _call_ingest_file(handler, session, project_id: str, document: dict):
    """Call parser-dev's ``ingest_file`` with whatever signature it exposes."""
    document_id = document["document_id"]
    try:
        params = list(inspect.signature(handler).parameters.values())
    except (TypeError, ValueError):  # pragma: no cover - builtins only
        params = []

    kwargs: dict[str, Any] = {}
    for param in params:
        if param.kind in (param.VAR_POSITIONAL, param.VAR_KEYWORD):
            continue
        name = param.name
        if name == "session":
            kwargs[name] = session
        elif name in {"project_id", "project"}:
            kwargs[name] = project_id
        elif name == "document_id":
            kwargs[name] = document_id
        elif name == "document":
            kwargs[name] = document
        elif name in {"force", "reparse"}:
            kwargs[name] = False
        elif name in {"file_path", "path"}:
            kwargs[name] = document.get("stored_path")
        elif param.default is inspect.Parameter.empty:
            # Unknown required parameter: fall through to positional attempts.
            kwargs = {}
            break
    if kwargs:
        try:
            return handler(**kwargs)
        except TypeError as exc:
            message = str(exc)
            if "argument" not in message and "positional" not in message:
                raise
    # Signature fallbacks (defensive; parser-dev owns the real signature).
    attempts = (
        lambda: handler(session, project_id, document_id),
        lambda: handler(session, document_id),
        lambda: handler(session, document),
        lambda: handler(document, force=False),
    )
    last_error: Exception | None = None
    for attempt in attempts:
        try:
            return attempt()
        except TypeError as exc:
            last_error = exc
            continue
    if last_error:
        raise last_error
    raise RuntimeError("could not call hijenny.ingestion.ingest_file")  # pragma: no cover


def _ingest_one(handler, session, project_id: str, document: dict) -> dict:
    result: dict[str, Any] = {
        "document_id": document["document_id"],
        "filename": document.get("filename"),
        "ok": False,
        "result": None,
        "error": None,
    }
    try:
        parsed = _call_ingest_file(handler, session, project_id, document)
        result["ok"] = True
        if isinstance(parsed, dict):
            result["result"] = parsed
        elif parsed is not None:
            result["result"] = {"detail": str(parsed)}
    except Exception as exc:  # noqa: BLE001 - surfaced to the client
        result["error"] = f"{type(exc).__name__}: {exc}"
        current = store.get_document(session, document["document_id"])
        if current and current.get("status") in {"uploaded", "parsing"}:
            store.update_document(
                session,
                document["document_id"],
                status="failed",
                parse_error=result["error"][:2000],
            )
    return result


# ---------------------------------------------------------------------------
# Request / response models
# ---------------------------------------------------------------------------

FindingStatusLit = Literal["open", "confirmed", "dismissed", "resolved", "needs_review"]
SeverityLit = Literal["critical", "high", "medium", "low", "info"]
PriorityLit = Literal["critical", "high", "medium", "low"]
QuestionStatusLit = Literal["draft", "reviewed", "approved", "sent", "answered", "closed", "dismissed"]
ReviewStatusLit = Literal["pending", "approved", "edited", "rejected"]
VerificationLit = Literal["pending", "verified", "failed", "unverifiable"]
CoverageStatusLit = Literal["sufficient", "partial", "not_found", "not_applicable", "not_reviewed"]


class PartnerOpportunity(BaseModel):
    submission_id: UUID
    source_reference: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=1000)]
    rationale: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=3000)]
    nomination: Nomination


class ProjectCreate(BaseModel):
    partner_opportunity: PartnerOpportunity | None = None
    name: str = Field(min_length=1, max_length=200)
    asset_name: str = Field(default="", max_length=200)
    indication: str = Field(default="", max_length=200)
    phase: str = Field(default="", max_length=40)
    org_id: str = Field(default="ORG_DEFAULT", max_length=64)
    meta: dict[str, Any] = Field(default_factory=dict)


class ProjectPatch(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=200)
    asset_name: str | None = None
    indication: str | None = None
    phase: str | None = None
    status: str | None = None
    meta: dict[str, Any] | None = None
    actor: str = "reviewer"


class AnalyzeRequest(BaseModel):
    force: bool = False


class FindingPatch(BaseModel):
    status: FindingStatusLit | None = None
    severity: SeverityLit | None = None
    title: str | None = None
    explanation: str | None = None
    recommended_action: str | None = None
    actor: str = "reviewer"


class QuestionPatch(BaseModel):
    question: str | None = Field(default=None, min_length=10)
    rationale: str | None = None
    category: str | None = None
    priority: PriorityLit | None = None
    owner: str | None = None
    status: QuestionStatusLit | None = None
    review_status: ReviewStatusLit | None = None
    required_documents: list[str] | None = None
    locked: bool | None = None
    actor: str = "reviewer"

    @field_validator("owner")
    @classmethod
    def _owner(cls, value: str | None) -> str | None:
        if value is None:
            return None
        allowed = {owner.value for owner in Owner}
        if value not in allowed:
            raise ValueError(f"owner must be one of {sorted(allowed)}")
        return value


class EvidencePatch(BaseModel):
    expected_review_token: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    verification_status: VerificationLit
    note: str | None = None
    actor: str = "reviewer"


# ---------------------------------------------------------------------------
# App factory
# ---------------------------------------------------------------------------


@asynccontextmanager
async def _lifespan(app: FastAPI):  # pragma: no cover - exercised by TestClient
    config.ensure_dirs()
    try:
        store.init_db()
    except Exception:  # noqa: BLE001 - app must still boot to report health
        pass
    else:
        pipeline.recover_interrupted_runs()
    try:
        yield
    finally:
        if config.PDF_WORKERS > 0:
            from hijenny.parsers import close_pdf_workers
            close_pdf_workers()


def _check_org_scope(request: Request):
    scope = request_org(request.headers.get("X-Org-Id"))
    if not scope:
        return
    params = request.path_params
    with store.session_scope() as session:
        project_id = params.get("project_id")
        if project_id is None:
            getters = {"document_id": store.get_document, "finding_id": store.get_finding,
                       "question_id": store.get_question, "run_id": store.get_run,
                       "evidence_id": _evidence_or_404}
            for key, lookup in getters.items():
                if key in params:
                    row = lookup(session, params[key])
                    project_id = row["project_id"] if row else None
                    break
        if not project_id:
            raise HTTPException(404, "Project resource not found")
        require_project(project_grants(request.headers.get("X-Project-Ids")), project_id)
        _project_or_404(session, project_id, scope)


PlanText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=3000)]


class CandidateQuestionReview(BaseModel):
    nct: str = Field(pattern=r"^NCT[0-9]{8}$")
    verdict: Literal["investigate", "answered", "irrelevant"]
    basis: PlanText
    actor: str = Field(min_length=1, max_length=120)
    submission_id: UUID


class ValidationCash(BaseModel):
    amount: Decimal = Field(ge=0, max_digits=16, decimal_places=2)
    currency: Literal["CNY", "USD", "EUR"]


class ValidationSpend(ValidationCash):
    reference: PlanText


class JointDevelopmentTerms(BaseModel):
    status: Literal["proposed", "confirmed"]
    buyer_role: PlanText
    partner_role: PlanText
    cost_share: PlanText
    result_rights: PlanText
    decision_authority: PlanText
    reference: PlanText


class ClinicalAssessment(BaseModel):
    population: PlanText
    treatment: PlanText
    comparator: PlanText
    endpoint: PlanText
    timepoint: PlanText
    decision_rule: PlanText
    reference: PlanText


class ValidationPlan(BaseModel):
    clinical_assessment: ClinicalAssessment | None = None
    joint_development: JointDevelopmentTerms | None = None
    cash_budget: ValidationCash | None = None
    milestone: Literal["preclinical", "early", "poc", "pivotal", "marketed"] | None = None
    reply_id: str = Field(default="", max_length=100)
    expected_version: int = Field(ge=0)
    actor: str = Field(min_length=1, max_length=120)
    question: PlanText
    materials: PlanText
    owner: PlanText
    criteria: PlanText
    cost: PlanText
    deadline: PlanText
    favorable: PlanText
    unfavorable: PlanText
    inconclusive: PlanText


class ClinicalComparisonReview(BaseModel):
    alignment: Literal["matched", "different", "uncertain"]
    basis: PlanText


class ValidationResult(BaseModel):
    clinical_comparison: ClinicalComparisonReview | None = None
    actual_spend: ValidationSpend | None = None
    document_id: str = Field(default="", max_length=120)
    submission_id: UUID
    actor: str = Field(min_length=1, max_length=120)
    data_cutoff: date
    observations: PlanText
    source: PlanText
    permission_basis: PlanText
    deviations: PlanText
    outcome: Literal["favorable", "unfavorable", "inconclusive"]


class ValidationReview(BaseModel):
    comparison_reply_id: str = Field(default="", max_length=120)
    revision_id: str = Field(default="", max_length=120)
    actor: str = Field(min_length=1, max_length=120)
    assessment: Literal["agree", "disagree", "insufficient"]
    reference: PlanText
    reasoning: PlanText


class DecisionPosition(BaseModel):
    product_profile: PlanText
    asset_risk: PlanText
    deal_assumptions: PlanText
    next_milestone: PlanText


class PartnerStatement(BaseModel):
    submission_id: UUID
    recipient: PlanText
    wording: PlanText
    scope: PlanText
    locator: PlanText
    permission_reference: PlanText
    actor: str = Field(min_length=1, max_length=120)


class PriorityAssessment(BaseModel):
    outcome: Literal["keep", "switch", "hold_both", "uncertain"]
    basis: PlanText


class ValidationDecision(BaseModel):
    priority: PriorityAssessment | None = None
    actor: str = Field(min_length=1, max_length=120)
    signer: PlanText
    signed_reference: PlanText
    action: Literal["negotiate", "adjust", "develop", "verify", "terminate", "nominate"]
    nominated_candidate: PlanText | None = None
    reason: PlanText
    expected_version: int = Field(ge=0)
    review_ids: list[str] = Field(min_length=1)
    previous: DecisionPosition
    updated: DecisionPosition


def create_app() -> FastAPI:
    app = FastAPI(
        title="HiJenny",
        version=VERSION,
        description="Evidence-first pharma BD due-diligence API and review UI.",
        lifespan=_lifespan,
    )
    from .public_events import router as public_events_router
    app.include_router(public_events_router)
    from .research import router as research_router
    from .discovery import nomination_questions, signed_alternative, router as discovery_router
    app.include_router(discovery_router)
    from .pilot import router as pilot_router
    app.include_router(pilot_router)
    from .clinical import router as clinical_router
    app.include_router(research_router)
    from .brief import router as brief_router
    app.include_router(brief_router)
    app.include_router(clinical_router)
    from .medical import router as medical_router
    app.include_router(medical_router)
    from .study import router as study_router
    app.include_router(study_router)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    app.add_middleware(PrivateProjectCachePolicy)

    if _WEB_DIR.is_dir():
        app.mount("/static", StaticFiles(directory=str(_WEB_DIR)), name="static")

    # -- UI -----------------------------------------------------------------
    @app.get("/", include_in_schema=False)
    def index():
        index_file = Path(config.WEB_DIR) / "index.html"
        if index_file.is_file():
            return FileResponse(index_file, media_type="text/html")
        return HTMLResponse(
            "<h1>HiJenny</h1><p>Review UI not installed (web/index.html missing).</p>",
            status_code=200,
        )

    @app.get("/favicon.ico", include_in_schema=False)
    def favicon():
        return Response(status_code=204)

    project_api = APIRouter(dependencies=[Depends(check_project_role), Depends(_check_org_scope)])

    # -- Health -------------------------------------------------------------
    @app.get("/api/health")
    def health():
        database = "ok"
        try:
            store.get_engine()
        except Exception as exc:  # noqa: BLE001
            database = f"error: {type(exc).__name__}: {exc}"
        return {
            "status": "ok" if database == "ok" else "degraded",
            "service": SERVICE_NAME,
            "version": VERSION,
            "release_commit": RELEASE_COMMIT,
            "database": database,
            "db_path": str(config.DB_PATH),
            "data_dir": str(_data_dir()),
            "web_available": (Path(config.WEB_DIR) / "index.html").is_file(),
            "ingestion_available": _ingest_file_handler() is not None,
            "time": utcnow(),
        }

    @app.get("/api/llm-status")
    def llm_status():
        available = config.llm_available()
        return {
            "available": available,
            "comparison_model": config.LLM_MODEL if config.comparison_llm_available() else None,
            "mode": config.EXTRACT_MODE,
            "model": config.LLM_MODEL if available else None,
            "base_url": config.LLM_BASE_URL if available else None,
            "offline_default": True,
            "note": (
                "LLM mode is enabled; evidence is still human-verifiable."
                if available
                else "Project extraction uses deterministic rules."
            ),
        }

    # -- Projects -----------------------------------------------------------
    @app.post("/api/projects", status_code=201, dependencies=[Depends(check_project_role)])
    def create_project(request: Request, payload: ProjectCreate, x_org_id: str | None = Header(default=None, alias="X-Org-Id")):
        if project_grants(request.headers.get("X-Project-Ids")) is not None:
            raise HTTPException(403, "新建项目需要组织级编辑授权。")
        org = request_org(x_org_id) or payload.org_id
        meta = dict(payload.meta)
        with store.session_scope() as session:
            if partner := payload.partner_opportunity:
                if not all(v.strip() for v in (payload.asset_name, payload.indication, payload.phase)):
                    raise HTTPException(422, "请填写合作资产名称、适应症和当前成熟度。")
                if partner.nomination.alternative_trial:
                    raise HTTPException(422, "同批试验比较请从候选快照发起。")
                session.execute(text("BEGIN IMMEDIATE"))
                submission = str(partner.submission_id)
                opportunity = {"kind": "partner", "asset": payload.asset_name.strip(), "phase": payload.phase.strip(),
                               "source_reference": partner.source_reference, "rationale": partner.rationale,
                               "nomination": partner.nomination.model_dump(exclude_defaults=True)}
                for prior in store.list_projects(session, org):
                    if prior["meta"].get("partner_submission") == submission:
                        if (prior["meta"].get("opportunity") != opportunity or prior["name"] != payload.name.strip()
                                or prior["indication"] != payload.indication.strip()):
                            raise HTTPException(409, "此草稿编号已用于其他内容。")
                        return {"project": prior}
                meta.update(partner_submission=submission, opportunity=opportunity)
            project = store.create_project(
                session,
                name=payload.name.strip(),
                org_id=org,
                asset_name=payload.asset_name.strip(),
                indication=payload.indication.strip(),
                phase=payload.phase.strip(),
                meta=meta,
            )
        return {"project": project}

    @app.get("/api/projects", dependencies=[Depends(check_project_role)])
    def list_projects(
        request: Request,
        org_id: str | None = Query(default=None),
        x_org_id: str | None = Header(default=None, alias="X-Org-Id"),
    ):
        grants = project_grants(request.headers.get("X-Project-Ids"))
        scope = request_org(x_org_id) or (org_id or "").strip() or None
        with store.session_scope() as session:
            projects = store.list_projects(session, org_id=scope)
            enriched = []
            for project in projects:
                if grants is not None and project["project_id"] not in grants:
                    continue
                stats = store.project_stats(session, project["project_id"])
                enriched.append(
                    {
                        **project,
                        "stats": stats,
                        "outputs": _outputs_info(project["project_id"]),
                    }
                )
        can_edit = not config.REQUIRE_PROJECT_ROLE or request.headers.get("X-Project-Role") == "editor"
        return {"projects": enriched, "count": len(enriched),
                "permissions": {"edit": can_edit, "create": can_edit and grants is None}}

    @project_api.get("/api/projects/{project_id}")
    def get_project(
        project_id: str,
        x_org_id: str | None = Header(default=None, alias="X-Org-Id"),
    ):
        with store.session_scope() as session:
            project = _project_or_404(session, project_id, request_org(x_org_id))
            stats = store.project_stats(session, project_id)
            runs = store.list_runs(session, project_id, limit=5)
            documents = store.list_documents(session, project_id)
            assets = store.list_assets(session, project_id)
            trials = store.list_trials(session, project_id)
        return {
            "project": project,
            "stats": stats,
            "latest_run": _run_json(runs[0]) if runs else None,
            "runs": [_run_json(r) for r in runs],
            "documents": [_doc_json(d) for d in documents],
            "assets": assets,
            "trials": trials,
            "outputs": _outputs_info(project_id),
        }

    @project_api.patch("/api/projects/{project_id}")
    def patch_project(request: Request, project_id: str, payload: ProjectPatch):
        with store.session_scope() as session:
            _project_or_404(session, project_id)
            fields = payload.model_dump(exclude_none=True)
            actor = review_actor(request, fields.pop("actor", "reviewer"))
            before = store.get_project(session, project_id) or {}
            project = store.update_project(session, project_id, **fields)
            after = store.get_project(session, project_id) or {}
            if after != before:
                store.log_review_event(session, project_id, "project", project_id, actor, "update", before, after)
        return {"project": project}

    # -- Documents ----------------------------------------------------------
    @project_api.get("/api/projects/{project_id}/documents")
    def list_documents(
        project_id: str,
        latest_only: bool = Query(default=False),
        x_org_id: str | None = Header(default=None, alias="X-Org-Id"),
    ):
        with store.session_scope() as session:
            _project_or_404(session, project_id, request_org(x_org_id))
            documents = store.list_documents(session, project_id, latest_only=latest_only)
            evidence = store.get_evidence(session, project_id, limit=10000)
        evidence_counts: dict[str, int] = {}
        for ev in evidence:
            evidence_counts[ev["document_id"]] = evidence_counts.get(ev["document_id"], 0) + 1
        docs = []
        for document in documents:
            doc = _doc_json(document)
            doc["evidence_count"] = evidence_counts.get(document["document_id"], 0)
            docs.append(doc)
        return {"documents": docs, "count": len(docs)}

    @project_api.post("/api/projects/{project_id}/documents")
    async def upload_documents(
        project_id: str,
        files: list[UploadFile] = File(...),
        parse: bool = Query(default=True),
        doc_type: str | None = Query(default=None),
        x_org_id: str | None = Header(default=None, alias="X-Org-Id"),
    ):
        if not files:
            raise HTTPException(status_code=400, detail="No files supplied")

        handler = _ingest_file_handler()
        registered: list[dict] = []
        ingestion_results: list[dict] = []
        duplicates: list[str] = []
        warnings: list[str] = []

        with store.session_scope() as session:
            project = _project_or_404(session, project_id, request_org(x_org_id))
            docs_dir = _documents_dir(project_id)
            docs_dir.mkdir(parents=True, exist_ok=True)

            for upload in files:
                raw_name = _safe_filename(upload.filename)
                content = await upload.read()
                if not content:
                    warnings.append(f"{raw_name}: empty file skipped")
                    continue
                if len(content) > MAX_UPLOAD_BYTES:
                    warnings.append(f"{raw_name}: exceeds {config.MAX_UPLOAD_MB} MB limit, skipped")
                    continue
                sha = _sha256(content)
                target = docs_dir / raw_name
                if target.exists():
                    stem, suffix = target.stem, target.suffix
                    counter = 1
                    while target.exists():
                        target = docs_dir / f"{stem}-{counter}{suffix}"
                        counter += 1
                target.write_bytes(content)
                rel_path = target.relative_to(_data_dir()).as_posix()
                document, created = store.create_document(
                    session,
                    project_id=project_id,
                    filename=raw_name,
                    sha256=sha,
                    stored_path=rel_path,
                    doc_type=(doc_type or _guess_doc_type(raw_name)).upper(),
                    status="uploaded",
                    meta={"size_bytes": len(content), "content_type": upload.content_type},
                )
                if not created:
                    duplicates.append(raw_name)
                    warnings.append(f"{raw_name}: identical file already registered (sha256 match)")
                    # Do not leave an orphaned duplicate copy on disk (keep the
                    # canonical stored file untouched).
                    try:
                        stored = (document.get("stored_path") or "").strip()
                        stored_abs = Path(stored) if stored else None
                        if stored_abs is not None and not stored_abs.is_absolute():
                            stored_abs = _data_dir() / stored_abs
                        if stored_abs is None or stored_abs.resolve() != target.resolve():
                            target.unlink(missing_ok=True)
                    except OSError:  # pragma: no cover - best-effort cleanup
                        pass
                    registered.append(_doc_json(document))
                    continue
                registered.append(_doc_json(document))

                if not parse:
                    continue
                if handler is None:
                    continue
                ingestion_results.append(_ingest_one(handler, session, project_id, document))

            if project.get("status") == "CREATED":
                store.update_project(session, project_id, status="UPLOADING")

            # Refresh persisted rows after ingestion updates.
            refreshed = {
                d_id: store.get_document(session, d_id)
                for d_id in {d["document_id"] for d in registered}
            }

        documents_out = [_doc_json(refreshed[d["document_id"]] or d) for d in registered]

        ingestion_payload = {
            "available": handler is not None,
            "attempted": bool(parse) and handler is not None,
            "results": ingestion_results,
            "errors": [r for r in ingestion_results if r.get("error")],
            "message": None,
        }
        payload = {
            "project_id": project_id,
            "count": len(documents_out),
            "created": len(registered) - len(duplicates),
            "duplicates": duplicates,
            "documents": documents_out,
            "ingestion": ingestion_payload,
            "warnings": warnings,
        }

        if parse and handler is None:
            msg = (
                "Documents were registered and saved, but the parsing module "
                "(hijenny.ingestion) is not available yet, so pages were not extracted. "
                "Re-upload or run analysis once the parser is installed."
            )
            ingestion_payload["message"] = msg
            payload["detail"] = msg
            raise HTTPException(status_code=503, detail=payload)
        if not parse:
            ingestion_payload["message"] = "parse=false: documents registered only; run analysis to parse."
        return payload

    @project_api.get("/api/projects/{project_id}/documents/{document_id}")
    def get_document(project_id: str, document_id: str):
        with store.session_scope() as session:
            _project_or_404(session, project_id)
            return _document_detail(session, project_id, document_id)

    @project_api.get("/api/projects/{project_id}/documents/{document_id}/pages/{page}")
    def get_page(project_id: str, document_id: str, page: int = PathParam(..., ge=1)):
        with store.session_scope() as session:
            _project_or_404(session, project_id)
            return _page_payload(session, project_id, document_id, page)

    @project_api.post("/api/projects/{project_id}/documents/{document_id}/pages/{page}/ocr")
    def ocr_scan_page(project_id: str, document_id: str, page: int = PathParam(..., ge=1),
                      language: Literal["eng", "chi_sim+eng", "chi_tra+eng", "jpn+eng"] = "eng", preview: bool = False):
        with store.session_scope() as session:
            document = _document_or_404(session, document_id, project_id)
        if page not in (document.get("meta") or {}).get("scanned_pages", []):
            raise HTTPException(422, "请选择标记为疑似扫描的原页。")
        path = (_data_dir() / document["stored_path"]).resolve()
        root = (_data_dir() / "projects" / project_id / "documents").resolve()
        if not path.is_relative_to(root) or not path.is_file():
            raise HTTPException(404, "原始文件不可用。")
        directory = os.getenv("TESSDATA_PREFIX")
        if not directory or not all((Path(directory) / (lang + ".traineddata")).is_file()
                                    for lang in language.split("+")):
            raise HTTPException(503, "部署环境尚未安装所选 OCR 语言。")
        if not _OCR_SLOTS.acquire(blocking=False):
            raise HTTPException(429, "已有页面正在识别，请稍后重试。")
        try:
            result = subprocess.run([sys.executable, "-m", "hijenny.page_ocr", str(path), str(page),
                                     language, directory] + (["--preview"] if preview else []), capture_output=True, timeout=60)
        except subprocess.TimeoutExpired:
            raise HTTPException(504, "单页识别超时，请核对原页。") from None
        finally:
            _OCR_SLOTS.release()
        if result.returncode:
            raise HTTPException(422, "该页识别失败，请核对原页。")
        return {"project_id": project_id, "document_id": document_id, "filename": document["filename"],
                "registered_sha256": document["sha256"], "page": page, "language": language,
                **json.loads(result.stdout)}

    # Convenience aliases (document id is globally unique).
    @project_api.get("/api/documents/{document_id}")
    def get_document_alias(document_id: str):
        with store.session_scope() as session:
            document = _document_or_404(session, document_id)
            return _document_detail(session, document["project_id"], document_id)

    @project_api.get("/api/documents/{document_id}/pages/{page}")
    def get_page_alias(document_id: str, page: int = PathParam(..., ge=1)):
        with store.session_scope() as session:
            document = _document_or_404(session, document_id)
            return _page_payload(session, document["project_id"], document_id, page)

    @project_api.post("/api/projects/{project_id}/documents/{document_id}/parse")
    def parse_document(project_id: str, document_id: str):
        handler = _ingest_file_handler()
        if handler is None:
            raise HTTPException(
                status_code=503,
                detail="Parsing module (hijenny.ingestion) is not available yet; document left registered only.",
            )
        with store.session_scope() as session:
            _project_or_404(session, project_id)
            document = _document_or_404(session, document_id, project_id)
            result = _ingest_one(handler, session, project_id, document)
            if result.get("error"):
                store.update_document(session, document_id, status="failed", parse_error=result["error"][:2000])
            refreshed = store.get_document(session, document_id) or document
        return {"document": _doc_json(refreshed), "ingestion": result}

    # -- Analysis runs ------------------------------------------------------
    @project_api.post("/api/projects/{project_id}/analyze")
    def analyze_project(project_id: str, payload: AnalyzeRequest | None = None):
        force = bool(payload.force) if payload else False
        with store.session_scope() as session:
            _project_or_404(session, project_id)
            run = store.running_run(session, project_id)
        already_running = True
        if run is None:
            try:
                run_id = pipeline.start_pipeline(project_id, force=force)
            except store.AnalysisAlreadyRunning as exc:
                run = exc.run
            else:
                already_running = False
                with store.session_scope() as session:
                    run = store.get_run(session, run_id)
        return {
            "run_id": run["run_id"] if run else run_id,
            "project_id": project_id,
            "already_running": already_running,
            "progress": _progress(run) if run else {"run_id": run_id, "percent": 0, "status": "running"},
        }

    @project_api.get("/api/runs/{run_id}")
    def get_run(run_id: str):
        with store.session_scope() as session:
            run = store.get_run(session, run_id)
        if not run:
            raise HTTPException(status_code=404, detail=f"Run not found: {run_id}")
        return _run_json(run)

    @project_api.get("/api/projects/{project_id}/runs")
    def list_runs(project_id: str, limit: int = Query(default=20, ge=1, le=100)):
        with store.session_scope() as session:
            _project_or_404(session, project_id)
            runs = store.list_runs(session, project_id, limit=limit)
        return {"runs": [_run_json(r) for r in runs], "count": len(runs)}

    # -- Evidence -----------------------------------------------------------
    @project_api.get("/api/projects/{project_id}/evidence")
    def list_evidence(
        request: Request,
        project_id: str,
        field_name: str | None = Query(default=None),
        category: str | None = Query(default=None),
        document_id: str | None = Query(default=None),
        verification_status: VerificationLit | None = Query(default=None),
        trial_key: str | None = Query(default=None),
        asset_id: str | None = Query(default=None),
        search: str | None = Query(default=None),
        limit: int = Query(default=2000, ge=1, le=10000),
    ):
        with store.session_scope() as session:
            _project_or_404(session, project_id)
            rows = store.get_evidence(
                session,
                project_id,
                field_name=field_name,
                category=category,
                document_id=document_id,
                asset_id=asset_id,
                trial_key=trial_key,
                verification_status=verification_status,
                limit=limit,
            )
        if search:
            needle = search.strip().lower()
            rows = [
                ev
                for ev in rows
                if needle in str(ev.get("quote") or "").lower()
                or needle in str(ev.get("value_text") or "").lower()
                or needle in str(ev.get("filename") or "").lower()
                or needle in str(ev.get("field_name") or "").lower()
            ]
        return {
            "evidence": rows,
            "count": len(rows),
            "gateway_identity_required": config.REQUIRE_REVIEW_ACTOR,
            "gateway_user": gateway_user(request) if config.REQUIRE_REVIEW_ACTOR else None,
            "facets": {
                "field_name": _group_counts(rows, "field_name"),
                "category": _group_counts(rows, "category"),
                "document_id": _group_counts(rows, "document_id"),
                "verification_status": _group_counts(rows, "verification_status"),
            },
        }

    @project_api.get("/api/evidence/{evidence_id}")
    def get_evidence(evidence_id: str):
        with store.session_scope() as session:
            evidence = _evidence_or_404(session, evidence_id)
            document = store.get_document(session, evidence["document_id"])
            findings = [
                f
                for f in store.list_findings(session, evidence["project_id"])
                if evidence_id in (f.get("evidence_ids") or [])
            ]
            questions = [
                q
                for q in store.list_questions(session, evidence["project_id"])
                if evidence_id in (q.get("evidence_ids") or [])
            ]
        return {
            "evidence": evidence,
            "document": _doc_json(document) if document else None,
            "findings": findings,
            "questions": questions,
        }

    @project_api.patch("/api/evidence/{evidence_id}")
    def patch_evidence(request: Request, evidence_id: str, payload: EvidencePatch):
        actor = review_actor(request, payload.actor)
        with store.session_scope() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            evidence = _evidence_or_404(session, evidence_id)
            if payload.expected_review_token is not None and payload.expected_review_token != evidence["review_token"]:
                raise HTTPException(409, detail={
                    "message": "这条证据已有新的复核结果，请对照后再保存。",
                    "evidence": evidence,
                })
            before = dict(evidence)
            updated = store.update_evidence_verification(
                session,
                evidence_id,
                status=payload.verification_status,
                note=payload.note,
                by=actor,
            )
            if updated:
                store.log_review_event(
                    session,
                    evidence["project_id"],
                    "evidence",
                    evidence_id,
                    actor,
                    "verify",
                    before,
                    updated,
                )
        return {"evidence": updated}

    # -- Findings -----------------------------------------------------------
    @project_api.get("/api/projects/{project_id}/findings")
    def list_findings(
        project_id: str,
        severity: SeverityLit | None = Query(default=None),
        status: FindingStatusLit | None = Query(default=None),
        finding_type: str | None = Query(default=None),
        domain: str | None = Query(default=None),
    ):
        with store.session_scope() as session:
            _project_or_404(session, project_id)
            rows = store.list_findings(
                session, project_id, status=status, severity=severity, finding_type=finding_type
            )
        if domain:
            rows = [row for row in rows if row.get("domain") == domain]
        return {
            "findings": rows,
            "count": len(rows),
            "facets": {
                "severity": _group_counts(rows, "severity"),
                "status": _group_counts(rows, "status"),
                "finding_type": _group_counts(rows, "finding_type"),
                "domain": _group_counts(rows, "domain"),
            },
        }

    @project_api.get("/api/findings/{finding_id}")
    def get_finding(finding_id: str):
        with store.session_scope() as session:
            finding = _finding_or_404(session, finding_id)
            evidence = store.get_evidence_by_ids(session, finding.get("evidence_ids") or [])
            questions = [
                q
                for q in store.list_questions(session, finding["project_id"])
                if finding_id in (q.get("finding_ids") or [])
            ]
        return {"finding": finding, "evidence": evidence, "questions": questions}

    @project_api.patch("/api/findings/{finding_id}")
    def patch_finding(request: Request, finding_id: str, payload: FindingPatch):
        fields = payload.model_dump(exclude_none=True)
        actor = review_actor(request, fields.pop("actor", "reviewer"))
        with store.session_scope() as session:
            _finding_or_404(session, finding_id)
            updated = store.update_finding(session, finding_id, actor=actor, **fields)
        return {"finding": updated}

    # -- Questions ----------------------------------------------------------
    @project_api.get("/api/projects/{project_id}/questions")
    def list_questions(
        project_id: str,
        status: QuestionStatusLit | None = Query(default=None),
        priority: PriorityLit | None = Query(default=None),
        owner: str | None = Query(default=None),
        review_status: ReviewStatusLit | None = Query(default=None),
    ):
        with store.session_scope() as session:
            _project_or_404(session, project_id)
            rows = store.list_questions(session, project_id, status=status, priority=priority)
        if owner:
            rows = [row for row in rows if row.get("owner") == owner]
        if review_status:
            rows = [row for row in rows if row.get("review_status") == review_status]
        order = {"critical": 0, "high": 1, "medium": 2, "low": 3}
        rows.sort(key=lambda r: (order.get(str(r.get("priority")), 9), str(r.get("created_at") or "")))
        return {
            "questions": rows,
            "count": len(rows),
            "facets": {
                "priority": _group_counts(rows, "priority"),
                "status": _group_counts(rows, "status"),
                "owner": _group_counts(rows, "owner"),
                "category": _group_counts(rows, "category"),
            },
        }

    @project_api.get("/api/questions/{question_id}")
    def get_question(question_id: str):
        with store.session_scope() as session:
            question = _question_or_404(session, question_id)
            evidence = store.get_evidence_by_ids(session, question.get("evidence_ids") or [])
        return {"question": question, "evidence": evidence}

    @project_api.patch("/api/questions/{question_id}")
    def patch_question(request: Request, question_id: str, payload: QuestionPatch):
        fields = payload.model_dump(exclude_none=True)
        actor = review_actor(request, fields.pop("actor", "reviewer"))
        with store.session_scope() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            question = _question_or_404(session, question_id)
            if diligence.terminal_stage(question) and not diligence.terminal_stage({**question, **fields}):
                raise HTTPException(409, "请前往本问题的 BD 复核台账，填写原因后重新打开。")
            updated = store.update_question(session, question_id, actor=actor, **fields)
        return {"question": updated}

    @project_api.delete("/api/questions/{question_id}")
    def delete_question(request: Request, question_id: str, actor: str = Query(default="reviewer")):
        actor = review_actor(request, actor)
        with store.session_scope() as session:
            _question_or_404(session, question_id)
            deleted = store.delete_question(session, question_id, actor=actor)
        if not deleted:
            raise HTTPException(status_code=404, detail=f"Question not found: {question_id}")
        return {"deleted": True, "question_id": question_id, "actor": actor}

    # -- Coverage / stats / review -----------------------------------------
    @project_api.get("/api/projects/{project_id}/coverage")
    def get_coverage(project_id: str, status: CoverageStatusLit | None = Query(default=None)):
        with store.session_scope() as session:
            _project_or_404(session, project_id)
            rows = store.list_coverage(session, project_id, status=status)
        return {
            "coverage": rows,
            "count": len(rows),
            "facets": {"status": _group_counts(rows, "status"), "priority": _group_counts(rows, "priority")},
        }

    @project_api.get("/api/projects/{project_id}/stats")
    def get_stats(project_id: str):
        with store.session_scope() as session:
            project = _project_or_404(session, project_id)
            stats = store.project_stats(session, project_id)
            documents = store.list_documents(session, project_id)
            runs = store.list_runs(session, project_id, limit=5)
        return {
            "project": project,
            "stats": stats,
            "documents_by_type": _group_counts(documents, "doc_type"),
            "documents_by_status": _group_counts(documents, "status"),
            "latest_run": _run_json(runs[0]) if runs else None,
            "runs": [_run_json(r) for r in runs],
            "outputs": _outputs_info(project_id),
        }

    @project_api.get("/api/projects/{project_id}/validation-plans")
    def validation_plans(request: Request, project_id: str):
        with store.session_scope() as session:
            _project_or_404(session, project_id)
            events = store.list_review_events(session, project_id, limit=None, entity_type="validation_plan")
            results = store.list_review_events(session, project_id, limit=None, entity_type="validation_result")
            reviews = store.list_review_events(session, project_id, limit=None, entity_type="validation_review")
            decisions = store.list_review_events(session, project_id, limit=None, entity_type="validation_decision")
            history = diligence.histories(session, project_id)
            replies = sorted((e for events in history.values() for e in events if e["action"] == "reply"),
                             key=lambda e: e["ts"], reverse=True)
            comparison_questions = {}
            nomination_followups = {}
            for q in store.list_questions(session, project_id):
                if (q["dedup_key"] or "").startswith("clinical_comparison:"):
                    comparison_questions[q["dedup_key"].split(":", 1)[1]] = q["question_id"]
                if q["dedup_key"] not in {"nomination:rights", "nomination:validation"}:
                    continue
                question_events = history.get(q["question_id"], [])
                latest_reply = next((e for e in reversed(diligence.active_cycle(question_events)) if e["action"] == "reply"), None)
                nomination_followups[q["dedup_key"]] = {
                    "question_id": q["question_id"], "stage": diligence.followup_stage(q, question_events),
                    "latest_reply_id": latest_reply["event_id"] if latest_reply else None,
                }
            documents = [dict(file_url=_stored_path_url(doc), **{k: doc[k] for k in
                              ("document_id", "filename", "version", "is_latest", "supersedes")})
                         for doc in store.list_documents(session, project_id)]
            partner_statements = store.list_review_events(session, project_id, limit=None, entity_type="partner_statement")
        return {"comparison_questions": comparison_questions, "partner_statements": partner_statements, "nomination_followups": nomination_followups, "documents": documents, "seller_replies": replies, "decisions": sorted(decisions, key=lambda e: e["after"]["version"], reverse=True), "reviews": reviews, "results": results, "versions": sorted(events, key=lambda e: e["after"]["version"], reverse=True),
                "can_edit": not config.REQUIRE_PROJECT_ROLE or request.headers.get("X-Project-Role") == "editor",
                "gateway_user": gateway_user(request) if config.REQUIRE_REVIEW_ACTOR else None}

    @project_api.post("/api/projects/{project_id}/validation-plans")
    def freeze_validation_plan(request: Request, project_id: str, payload: ValidationPlan):
        actor = review_actor(request, payload.actor.strip())
        if not actor:
            raise HTTPException(422, "请填写登记人。")
        version = payload.expected_version + 1
        fields = payload.model_dump(mode="json", exclude={"expected_version", "actor", "reply_id"}, exclude_none=True)
        fields["version"] = version
        with store.session_scope() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            _project_or_404(session, project_id)
            if payload.reply_id:
                replies = store.list_review_events(session, project_id, limit=1, entity_type="bd_followup",
                                                  action="reply", event_id=payload.reply_id)
                if not replies:
                    raise HTTPException(422, "请选择本项目已登记的卖方答复。")
                fields["seller_reply"] = replies[0]
            events = store.list_review_events(session, project_id, limit=None, entity_type="validation_plan")
            current = max((e["after"]["version"] for e in events), default=0)
            if payload.expected_version != current:
                for event in events:
                    if event["after"] == fields and event["actor"] == actor:
                        return event
                raise HTTPException(409, "方案已有新版本。请对照最新版本后重新提交。")
            return store.log_review_event(session, project_id, "validation_plan", project_id, actor,
                                          "freeze_plan", after=fields)

    @project_api.post("/api/projects/{project_id}/validation-plans/{plan_id}/results")
    def record_validation_result(request: Request, project_id: str, plan_id: str, payload: ValidationResult):
        actor = review_actor(request, payload.actor.strip())
        if not actor:
            raise HTTPException(422, "请填写结果登记人。")
        fields = payload.model_dump(mode="json", exclude={"actor", "document_id"}, exclude_none=True)
        with store.session_scope() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            _project_or_404(session, project_id)
            plans = store.list_review_events(session, project_id, limit=None, entity_type="validation_plan")
            plan = next((p for p in plans if p["event_id"] == plan_id), None)
            if plan is None:
                raise HTTPException(404, "未找到本项目的冻结方案。")
            if payload.clinical_comparison and not plan["after"].get("clinical_assessment"):
                raise HTTPException(422, "本版方案未冻结临床主要比较。")
            budget = plan["after"].get("cash_budget")
            if payload.actual_spend and budget and payload.actual_spend.currency == budget["currency"]:
                difference = payload.actual_spend.amount - Decimal(budget["amount"])
                fields["cash_variance"] = format(difference, ".2f")
            fields.update(plan_version=plan["after"]["version"], planned_action=plan["after"][payload.outcome])
            for event in store.list_review_events(session, project_id, limit=None, entity_type="validation_result"):
                if event["after"]["submission_id"] == fields["submission_id"]:
                    saved = dict(event["after"])
                    citation = saved.pop("source_document", {})
                    if (event["entity_id"] == plan_id and event["actor"] == actor and saved == fields
                            and citation.get("document_id", "") == payload.document_id):
                        return event
                    raise HTTPException(409, "此回执编号已有其他内容，请核对已登记结果。")
            if payload.document_id:
                doc = store.get_document(session, payload.document_id)
                if not doc or doc["project_id"] != project_id:
                    raise HTTPException(422, "请选择本项目资料库中的文件版本。")
                fields["source_document"] = {key: doc[key] for key in ("document_id", "filename", "version", "sha256")}
            return store.log_review_event(session, project_id, "validation_result", plan_id, actor,
                                          "record_result", after=fields)

    @project_api.post("/api/projects/{project_id}/validation-results/{result_id}/comparison-question")
    def prepare_comparison_question(project_id: str, result_id: str):
        with store.session_scope() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            _project_or_404(session, project_id)
            results = store.list_review_events(session, project_id, entity_type="validation_result", event_id=result_id)
            if not results:
                raise HTTPException(404, "未找到本项目的结果回执。")
            result = results[0]
            review = result["after"].get("clinical_comparison") or {}
            if review.get("alignment") not in {"different", "uncertain"}:
                raise HTTPException(409, "该回执没有登记临床比较差异或待核项。")
            key = f"clinical_comparison:{result_id}"
            for question in store.list_questions(session, project_id):
                if question["dedup_key"] == key:
                    return question
            plans = store.list_review_events(session, project_id, entity_type="validation_plan", event_id=result["entity_id"])
            assessment = plans[0]["after"]["clinical_assessment"]
            request = ("请对照实际报告，列明主要比较的差异、原因和对结果解释的影响。"
                       if review["alignment"] == "different" else "请补充可核对主要比较的原文及定义，并列明仍无法核实的项目。")
            draft = QuestionDraft(
                dedup_key=key, source="clinical_comparison", category="临床比较复核", priority=Priority.HIGH,
                owner=Owner.CLINICAL,
                question=f"就{assessment['population']}中{assessment['treatment']}相对{assessment['comparator']}的"
                         f"{assessment['timepoint']}观察结果（{assessment['endpoint']}），{request}",
                rationale=f"冻结方案 v{result['after']['plan_version']}，结果回执 {result_id}。",
                required_documents=["主要比较对应的方案、统计分析计划及报告表格位置和版本",
                                    "各组分析分母、观察窗、终点定义及偏差说明；无法提供时请说明原因"],
            )
            return store.save_questions(session, project_id, [draft])["questions"][0]

    @project_api.post("/api/projects/{project_id}/validation-results/{result_id}/reviews")
    def review_validation_result(request: Request, project_id: str, result_id: str, payload: ValidationReview):
        actor = review_actor(request, payload.actor.strip())
        if not actor:
            raise HTTPException(422, "请填写复核人。")
        fields = payload.model_dump(exclude={"actor", "revision_id", "comparison_reply_id"})
        with store.session_scope() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            _project_or_404(session, project_id)
            results = store.list_review_events(session, project_id, limit=None, entity_type="validation_result")
            result = next((r for r in results if r["event_id"] == result_id), None)
            if result is None:
                raise HTTPException(404, "未找到本项目的验证结果回执。")
            if actor.casefold() == result["actor"].strip().casefold():
                raise HTTPException(403, "请由结果登记人以外的人员复核。")
            if payload.comparison_reply_id:
                replies = store.list_review_events(session, project_id, entity_type="bd_followup", action="reply",
                                                  event_id=payload.comparison_reply_id)
                question = store.get_question(session, replies[0]["entity_id"]) if replies else None
                if not question or question["dedup_key"] != f"clinical_comparison:{result_id}":
                    raise HTTPException(422, "请选择本次临床比较问题下登记的答复版本。")
                fields["comparison_reply"] = replies[0]
            for review in store.list_review_events(session, project_id, limit=None, entity_type="validation_review"):
                saved = dict(review["after"])
                citation = saved.pop("reviewed_document", {})
                if (review["entity_id"] == result_id and review["actor"] == actor and saved == fields
                        and citation.get("document_id", "") == payload.revision_id):
                    return review
            if payload.revision_id:
                original = result["after"].get("source_document", {}).get("document_id")
                documents = {d["document_id"]: d for d in store.list_documents(session, project_id)}
                selected = documents.get(payload.revision_id)
                parent = selected and selected["supersedes"]
                seen = {payload.revision_id}
                while parent and parent != original and parent not in seen:
                    seen.add(parent)
                    parent = documents.get(parent, {}).get("supersedes")
                if not original or original == payload.revision_id or parent != original:
                    raise HTTPException(422, "请选择该结果引用文件的后续版本。")
                fields["reviewed_document"] = {k: selected[k] for k in ("document_id", "filename", "version", "sha256")}
            return store.log_review_event(session, project_id, "validation_review", result_id, actor,
                                          "review_result", after=fields)

    @project_api.post("/api/projects/{project_id}/validation-results/{result_id}/decisions")
    def register_decision(request: Request, project_id: str, result_id: str, payload: ValidationDecision):
        actor = review_actor(request, payload.actor.strip())
        if not actor:
            raise HTTPException(422, "请填写登记人。")
        fields = payload.model_dump(exclude={"actor", "expected_version"}, exclude_none=True)
        fields["review_ids"] = sorted(set(payload.review_ids))
        fields["version"] = payload.expected_version + 1
        with store.session_scope() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            project = _project_or_404(session, project_id)
            results = store.list_review_events(session, project_id, entity_type="validation_result", event_id=result_id)
            if not results:
                raise HTTPException(404, "未找到本项目的结果回执。")
            if payload.action == "nominate":
                plans = store.list_review_events(session, project_id, entity_type="validation_plan",
                                                 event_id=results[0]["entity_id"])
                if not plans or plans[0]["after"].get("milestone") != "preclinical":
                    raise HTTPException(422, "批准候选提名须引用候选提名里程碑的验证回执。")
                if not payload.nominated_candidate:
                    raise HTTPException(422, "请填写已签文件中的候选物标识。")
            elif payload.nominated_candidate:
                raise HTTPException(422, "候选物标识仅用于批准候选提名的签决。")
            decisions = store.list_review_events(session, project_id, limit=None, entity_type="validation_decision")
            for event in decisions:
                submitted = {k: v for k, v in event["after"].items() if k != "asset_context"}
                if event["entity_id"] == result_id and event["actor"] == actor and submitted == fields:
                    return event
            latest = max(decisions, key=lambda e: e["after"]["version"], default=None)
            if payload.expected_version != (latest["after"]["version"] if latest else 0):
                raise HTTPException(409, "项目决定已更新，请刷新后核对。")
            if latest and latest["after"]["updated"] != fields["previous"]:
                raise HTTPException(409, "变更前判断须与上一版决定一致。")
            reviews = store.list_review_events(session, project_id, limit=None, entity_type="validation_review")
            if fields["review_ids"] != sorted(e["event_id"] for e in reviews if e["entity_id"] == result_id):
                raise HTTPException(409, "请刷新并核对该回执的全部独立复核意见。")
            opportunity = project["meta"].get("opportunity") or {}
            nomination = opportunity.get("nomination") or {}
            if payload.priority and not nomination.get("alternative_trial"):
                raise HTTPException(422, "本项目未登记备选资产，无法关联候选排序结论。")
            fields["asset_context"] = {
                "project_name": project["name"], "asset": project.get("asset_name") or opportunity.get("asset"),
                "indication": project.get("indication"), "phase": project.get("phase"),
                **{k: opportunity[k] for k in ("nct", "snapshot_id", "rationale", "retrieved", "source_reference") if opportunity.get(k)},
                **{k: nomination[k] for k in ("team_capability", "capability_reference", "resource_gap",
                    "alternative_trial", "alternative_asset", "preference_reason", "reversal_condition",
                    "counterargument", "decision_evidence", "rights_needed", "rights_unknown", "public_terms",
                    "public_reference", "confirmed_terms", "confirmation_reference") if nomination.get(k)},
            }
            return store.log_review_event(session, project_id, "validation_decision", result_id, actor,
                                          "register_signed_decision", after=fields)

    @project_api.post("/api/projects/{project_id}/decisions/{decision_id}/partner-statements")
    def record_partner_statement(request: Request, project_id: str, decision_id: str, payload: PartnerStatement):
        actor = review_actor(request, payload.actor.strip())
        if not actor:
            raise HTTPException(422, "请填写登记人。")
        fields = payload.model_dump(mode="json", exclude={"actor"})
        with store.session_scope() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            _project_or_404(session, project_id)
            decisions = store.list_review_events(session, project_id, entity_type="validation_decision", event_id=decision_id)
            if not decisions:
                raise HTTPException(404, "本项目中找不到指定签决。")
            result_id = decisions[0]["entity_id"]
            results = store.list_review_events(session, project_id, entity_type="validation_result", event_id=result_id)
            if not results:
                raise HTTPException(409, "签决引用的验证结果缺失。")
            fields.update(result_id=result_id, source=results[0]["after"]["source"],
                          source_document=results[0]["after"].get("source_document"),
                          decision_version=decisions[0]["after"]["version"])
            prior = store.list_review_events(session, project_id, limit=None, entity_type="partner_statement", entity_id=decision_id)
            for event in prior:
                if event["after"]["submission_id"] == fields["submission_id"]:
                    if event["after"] == fields and event["actor"] == actor:
                        return event
                    raise HTTPException(409, "此登记编号已用于其他内容。")
            return store.log_review_event(session, project_id, "partner_statement", decision_id, actor,
                                          "record_disclosure_wording", after=fields)

    @project_api.get("/api/projects/{project_id}/decisions/{decision_id}/alternative")
    def alternative_handoff(project_id: str, decision_id: str):
        with store.session_scope() as session:
            _project_or_404(session, project_id)
            return signed_alternative(session, project_id, decision_id)

    @project_api.get("/api/projects/{project_id}/candidate-sets")
    def list_candidate_sets(project_id: str):
        with store.session_scope() as session:
            _project_or_404(session, project_id)
            return store.list_candidate_sets(session, project_id)

    @project_api.get("/api/projects/{project_id}/candidate-sets/{snapshot_id}")
    def get_candidate_set(project_id: str, snapshot_id: UUID):
        with store.session_scope() as session:
            _project_or_404(session, project_id)
            snapshot = store.get_candidate_set(session, project_id, str(snapshot_id))
            if snapshot is None:
                raise HTTPException(404, "此项目中找不到指定候选集。")
            return snapshot

    comparison_route = "/api/projects/{project_id}/candidate-sets/{snapshot_id}/comparison-questions"

    @project_api.post(comparison_route)
    async def generate_project_questions(request: Request, project_id: str, snapshot_id: UUID, payload: ComparisonRequest):
        from .discovery import comparison_questions

        snapshot = get_candidate_set(project_id, snapshot_id)
        if not {c.nct for c in payload.candidates} <= {row["id"] for row in snapshot["items"]}:
            raise HTTPException(422, "候选试验须来自本项目的同版候选集。")
        answer = await comparison_questions(payload)
        with store.session_scope() as session:
            event = store.log_review_event(session, project_id, "comparison_run", str(snapshot_id),
                                           gateway_user(request) or "project-editor", "generate", after=answer)
        return {**answer, "run_id": event["event_id"]}

    @project_api.post(comparison_route + "/{run_id}/reviews")
    def review_candidate_question(request: Request, project_id: str, snapshot_id: UUID, run_id: str,
                                  payload: CandidateQuestionReview):
        actor = review_actor(request, payload.actor.strip())
        if not actor:
            raise HTTPException(422, "请填写评审人。")
        get_candidate_set(project_id, snapshot_id)
        fields = payload.model_dump(mode="json", exclude={"actor"})
        with store.session_scope() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            runs = store.list_review_events(session, project_id, entity_type="comparison_run",
                                            entity_id=str(snapshot_id), event_id=run_id)
            if not runs:
                raise HTTPException(404, "此候选集内找不到该次模型建议。")
            answer = runs[0]["after"]
            question = next((q for q in answer["questions"] if q["nct"] == payload.nct), None)
            if not question:
                raise HTTPException(422, "该次模型建议未包含此试验。")
            fields.update(question=question, model=answer["model"], run_id=run_id)
            for event in store.list_review_events(session, project_id, limit=None, entity_type="question_appraisal",
                                                  entity_id=str(snapshot_id)):
                if event["after"]["submission_id"] == fields["submission_id"]:
                    if event["actor"] == actor and event["after"] == fields:
                        return event
                    raise HTTPException(409, "评审内容已变化，请核对已登记意见。")
            return store.log_review_event(session, project_id, "question_appraisal", str(snapshot_id),
                                          actor, payload.verdict, after=fields)

    @project_api.get(comparison_route + "/reviews")
    def candidate_question_reviews(project_id: str, snapshot_id: UUID):
        get_candidate_set(project_id, snapshot_id)
        with store.session_scope() as session:
            return store.list_review_events(session, project_id, limit=None, entity_type="question_appraisal",
                                            entity_id=str(snapshot_id))

    @project_api.get(comparison_route + "/queue")
    def candidate_question_queue(project_id: str, snapshot_id: UUID):
        get_candidate_set(project_id, snapshot_id)
        with store.session_scope() as session:
            runs = store.list_review_events(session, project_id, limit=None, entity_type="comparison_run",
                                           entity_id=str(snapshot_id))
            reviews = store.list_review_events(session, project_id, limit=None, entity_type="question_appraisal",
                                              entity_id=str(snapshot_id))
        assessed = {(r["after"]["run_id"], r["after"]["nct"]) for r in reviews}
        pending = []
        for run in runs:
            for question in run["after"]["questions"]:
                if (run["event_id"], question["nct"]) not in assessed:
                    pending.append({"run_id": run["event_id"], "ts": run["ts"], "model": run["after"]["model"],
                                    "question": question})
        return {"pending": pending, "reviews": reviews, "reviewed_questions": len(assessed)}

    trial_check_route = "/api/projects/{project_id}/candidate-sets/{snapshot_id}/trial-checks/{nct}"

    def trial_receipts(session, project_id, snapshot_id, nct):
        events = store.list_review_events(session, project_id, entity_type="trial_check",
                                          entity_id=f"{snapshot_id}/{nct}", limit=None)
        return {e["action"]: {"at": e["ts"], "value": e["after"]} for e in events}

    @project_api.get(trial_check_route)
    def read_trial_check(project_id: str, snapshot_id: UUID, nct: str):
        snapshot = get_candidate_set(project_id, snapshot_id)
        if not any(row["id"] == nct for row in snapshot["items"]):
            raise HTTPException(404, "此快照未收录该登记号。")
        with store.session_scope() as session:
            return trial_receipts(session, project_id, snapshot_id, nct)

    @project_api.post(trial_check_route)
    async def continue_trial_check(request: Request, project_id: str, snapshot_id: UUID, nct: str):
        from . import research

        receipts = read_trial_check(project_id, snapshot_id, nct)
        failed = []

        async def obtain(source):
            if source in receipts:
                return
            try:
                if source == "results":
                    value = await research.posted_results(nct)
                else:
                    value = await research.search_public_records(research.SearchRequest(query=nct, source=source))
            except HTTPException as error:
                failed.append({"source": source, "detail": error.detail})
                return
            with store.session_scope() as session:
                session.execute(text("BEGIN IMMEDIATE"))
                existing = trial_receipts(session, project_id, snapshot_id, nct)
                if source in existing:
                    receipts[source] = existing[source]
                    return
                event = store.log_review_event(session, project_id, "trial_check", f"{snapshot_id}/{nct}",
                                               gateway_user(request) or "project-editor", source, after=value)
                receipts[source] = {"at": event["ts"], "value": value}

        await asyncio.gather(obtain("trials"), obtain("pubmed"))
        trials = receipts.get("trials", {}).get("value", {}).get("items", [])
        if any(row["id"] == nct and row.get("has_results") for row in trials):
            await obtain("results")
        return {"receipts": receipts, "failed": failed}

    @project_api.post("/api/projects/{project_id}/candidate-sets")
    def share_candidate_set(project_id: str, payload: CandidateReviewSnapshot):
        snapshot = payload.model_dump(mode="json", exclude_unset=True)
        with store.session_scope() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            _project_or_404(session, project_id)
            existing = store.get_candidate_set(session, project_id, str(payload.id))
            if existing is None:
                store.save_candidate_set(session, project_id, snapshot)
            elif existing != snapshot:
                raise HTTPException(409, "同编号候选集已保存其他内容。")
        return {"snapshot_id": str(payload.id)}

    @project_api.get("/api/projects/{project_id}/screening-snapshot")
    def screening_snapshot(project_id: str):
        with store.session_scope() as session:
            _project_or_404(session, project_id)
            snapshot = store.get_screening_snapshot(session, project_id)
            if snapshot is None:
                raise HTTPException(404, "此项目尚无共享候选快照。")
            return snapshot

    @project_api.get("/api/projects/{project_id}/overview")
    def project_overview(project_id: str):
        """Aggregated asset-discovery + evaluation data for the interactive dashboard."""
        from hijenny.overview import build_overview

        with store.session_scope() as session:
            _project_or_404(session, project_id)
            return build_overview(session, project_id)

    @project_api.get("/api/projects/{project_id}/review-events")
    def list_review_events(project_id: str, limit: int = Query(default=200, ge=1, le=1000)):
        with store.session_scope() as session:
            _project_or_404(session, project_id)
            events = store.list_review_events(session, project_id, limit=limit)
        return {"events": events, "count": len(events)}

    @project_api.get("/api/projects/{project_id}/followup")
    def followup(request: Request, project_id: str):
        with store.session_scope() as session:
            _project_or_404(session, project_id)
            history = diligence.histories(session, project_id)
            questions = store.list_questions(session, project_id)
            return {"questions": questions, "history": history, "stages": diligence.question_stages(questions, history),
                    "gateway_identity_required": config.REQUIRE_REVIEW_ACTOR,
                    "gateway_user": gateway_user(request) if config.REQUIRE_REVIEW_ACTOR else None,
                    "allowed": {q["question_id"]: diligence.allowed(history.get(q["question_id"], []), q)
                                for q in questions},
                    "documents": [_doc_json(d) for d in store.list_documents(session, project_id)],
                    "evidence": store.get_evidence(session, project_id, limit=10000)}

    @project_api.get("/api/projects/{project_id}/followup/{question_id}/valuation-context")
    def valuation_context(project_id: str, question_id: str):
        with store.session_scope() as session:
            session.execute(text("BEGIN"))
            q = _question_or_404(session, question_id)
            if q["project_id"] != project_id:
                raise HTTPException(404, "Question not found in project")
            events = store.list_review_events(session, project_id, -1, followup_question=question_id)
            events.sort(key=lambda event: event["after"]["revision"])
            replies = [dict(event_id=e["event_id"], ts=e["ts"], actor=e["actor"], **e["after"])
                       for e in events if e["action"] == "reply"]
            return {"question_id": question_id, "question": q["question"], "status": q["status"],
                    "revision": events[-1]["after"]["revision"] if events else 0, "replies": replies}

    @project_api.post("/api/projects/{project_id}/followup/{question_id}")
    def record_followup(request: Request, project_id: str, question_id: str, action: diligence.Action):
        action = action.model_copy(update={"actor": review_actor(request, action.actor)})
        with store.session_scope() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            _project_or_404(session, project_id)
            event = diligence.append(session, project_id, question_id, action)
            history = diligence.histories(session, project_id)[question_id]
            if any(e["action"] == "publish" for e in history):
                reporting.generate_project_outputs(session, project_id)
            return event

    # -- Exports ------------------------------------------------------------
    @project_api.post("/api/projects/{project_id}/nomination-questions")
    def prepare_nomination_questions(project_id: str, rights_route: RightsRoute | None = None,
                                     supply_route: SupplyRoute | None = None):
        with store.session_scope() as session:
            session.execute(text("BEGIN IMMEDIATE"))
            project = _project_or_404(session, project_id)
            drafts = nomination_questions(project["meta"].get("opportunity") or {}, rights_route, supply_route)
            if not drafts:
                raise HTTPException(409, "本项目尚无候选提名记录。")
            existing = {q["dedup_key"]: q for q in store.list_questions(session, project_id)}
            missing = [draft for draft in drafts if draft.dedup_key not in existing]
            saved = store.save_questions(session, project_id, missing)
            existing.update({q["dedup_key"]: q for q in saved["questions"]})
            return {"questions": [existing[draft.dedup_key] for draft in drafts]}

    @project_api.get("/api/projects/{project_id}/exports/seller-reply.xlsx")
    def export_seller_reply(project_id: str):
        with store.session_scope() as session:
            _project_or_404(session, project_id)
            approved = [q for q in store.list_questions(session, project_id, status="approved")
                        if q.get("review_status") != "rejected"]
        if not approved:
            raise HTTPException(409, "请先在卖方问题列表将拟发送问题的状态设为 approved。")
        return Response(exports.seller_reply_workbook(approved),
                        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                        headers={"Content-Disposition": 'attachment; filename="HiJenny-Seller-Reply.xlsx"',
                                 "Cache-Control": "no-store"})

    @project_api.post("/api/projects/{project_id}/exports/questions")
    def export_questions(project_id: str):
        with store.session_scope() as session:
            _project_or_404(session, project_id)
            path = exports.build_questions_workbook(project_id, session=session)
        return {
            "kind": "questions_xlsx",
            "path": str(path),
            "name": path.name,
            "download_url": file_url(path),
            "sheets": [
                "Executive Summary",
                "Asset Profile",
                "Evidence Matrix",
                "Findings",
                "Questions",
                "Coverage",
            ],
        }

    @project_api.post("/api/projects/{project_id}/exports/report")
    def export_report(project_id: str):
        with store.session_scope() as session:
            _project_or_404(session, project_id)
            stats = reporting.generate_project_outputs(session, project_id)
        return {
            "stats": stats,
            "downloads": {
                "report_md": {
                    "path": stats["report_md"],
                    "name": Path(stats["report_md"]).name,
                    "url": file_url(stats["report_md"]),
                },
                "report_docx": {
                    "path": stats["report_docx"],
                    "name": Path(stats["report_docx"]).name,
                    "url": file_url(stats["report_docx"]),
                },
                "questions_xlsx": {
                    "path": stats["questions_xlsx"],
                    "name": Path(stats["questions_xlsx"]).name,
                    "url": file_url(stats["questions_xlsx"]),
                },
            },
        }

    @project_api.get("/api/projects/{project_id}/outputs")
    def get_outputs(project_id: str):
        with store.session_scope() as session:
            project = _project_or_404(session, project_id)
            outputs = _outputs_info(project_id)
            if not any(file["exists"] for file in outputs.values()):
                return {"project_id": project_id, "outputs": outputs}
            digest = store.project_review_digest(session, project_id)
            questions = store.list_questions(session, project_id)
            stages = diligence.question_stages(questions, diligence.histories(session, project_id))
            diligence_digest = store.diligence_digest(project, store.list_findings(session, project_id), questions, stages)
        for file in outputs.values():
            if file["exists"]:
                path = exports.exports_dir(project_id) / file["name"]
                file.update(reporting.export_review_state(path, digest, diligence_digest))
        return {"project_id": project_id, "outputs": outputs}

    # -- Safe file serving --------------------------------------------------
    @app.get("/api/files/{file_path:path}", dependencies=[Depends(check_project_role)])
    def serve_file(request: Request, file_path: str, x_org_id: str | None = Header(default=None, alias="X-Org-Id")):
        if not file_path or file_path.endswith("/"):
            raise HTTPException(status_code=404, detail="File not found")
        data_root = _data_dir().resolve()
        candidate = (data_root / file_path).resolve()
        if candidate != data_root and data_root not in candidate.parents:
            raise HTTPException(status_code=403, detail="Path traversal blocked")
        # Only project document/export artefacts are downloadable — never the
        # SQLite database or arbitrary data-dir files.
        try:
            parts = candidate.relative_to(data_root).parts
        except ValueError:  # pragma: no cover - already covered above
            raise HTTPException(status_code=403, detail="Path traversal blocked") from None
        allowed = (
            len(parts) >= 4
            and parts[0] == "projects"
            and parts[2] in {"documents", "exports"}
        )
        if not allowed:
            raise HTTPException(status_code=404, detail="File not found")
        require_project(project_grants(request.headers.get("X-Project-Ids")), parts[1])
        scope = request_org(x_org_id)
        if scope:
            with store.session_scope() as session:
                _project_or_404(session, parts[1], scope)
        if not candidate.is_file():
            raise HTTPException(status_code=404, detail="File not found")
        media_type = _media_type(candidate)
        headers: dict[str, str] = {"X-Content-Type-Options": "nosniff"}
        if not media_type.startswith(("application/pdf", "text/", "image/")):
            headers["Content-Disposition"] = f'attachment; filename="{candidate.name}"'
        return FileResponse(candidate, media_type=media_type, headers=headers)

    from .chat_projects import router as chat_router
    project_api.include_router(chat_router)
    app.include_router(project_api)
    return app


_MEDIA_TYPES = {
    ".pdf": "application/pdf",
    ".md": "text/markdown; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".csv": "text/csv; charset=utf-8",
    ".json": "application/json",
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".svg": "image/svg+xml",
}


def _media_type(path: Path) -> str:
    suffix = path.suffix.lower()
    if suffix in _MEDIA_TYPES:
        return _MEDIA_TYPES[suffix]
    guessed, _ = mimetypes.guess_type(str(path))
    return guessed or "application/octet-stream"


app = create_app()
