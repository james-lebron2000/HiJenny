import asyncio
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import httpx
import pytest

from hijenny import store
from hijenny.api.discovery import Criteria, Opportunity, RegistryScreen, fetch_screen, start_project


def test_filtered_page_preserves_registry_scope_and_continuation():
    criteria = Criteria(condition="melanoma", population_terms=" BRAF AND progression ", phase="PHASE2", results="Yes", intervention="Drug A", sponsor="Example", country="Japan")

    def respond(request):
        assert "WhyStopped" in request.url.params["fields"].split(",")
        assert request.url.params["query.cond"] == "melanoma"
        assert request.url.params["query.term"] == "BRAF AND progression"
        assert request.url.params["query.intr"] == "Drug A"
        assert request.url.params["query.lead"] == "Example"
        assert request.url.params["filter.advanced"] == 'AREA[Phase]PHASE2 AND AREA[HasResults]Yes AND AREA[LocationCountry]"Japan"'
        assert request.url.params["pageToken"] == "cursor-1"
        return httpx.Response(200, json={"studies": [{"hasResults": True, "protocolSection": {
            "identificationModule": {"nctId": "NCT00000001", "briefTitle": "Trial"},
            "statusModule": {"whyStopped": "Funding ended", "resultsFirstPostDateStruct": {"date": "2024-01-01"}},
            "contactsLocationsModule": {"locations": [{"country": "Japan"}, {"country": "Japan"}, {"country": "China"}, {}]},
            "armsInterventionsModule": {"armGroups": [{"label": "Arm A", "type": "EXPERIMENTAL"}],
                                       "interventions": [{"name": "Drug A", "type": "DRUG", "armGroupLabels": ["Arm A"], "otherNames": ["DA-01", "DA-01"]}, {"name": "Placebo"}]},
        }}], "nextPageToken": "cursor-2"})

    async def check():
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            result = await fetch_screen(client, RegistryScreen(criteria=criteria, cursor="cursor-1"))
        assert result["cursor"] == "cursor-2" and result["total"] is None
        assert result["items"][0]["has_results"] is True and result["items"][0]["results_posted"] == "2024-01-01"
        assert result["items"][0]["why_stopped"] == "Funding ended"
        assert result["items"][0]["countries"] == ["China", "Japan"]
        assert result["items"][0]["intervention_aliases"] == [{"name": "Drug A", "aliases": ["DA-01"]}]
        assert result["items"][0]["drug_interventions"] == [
            {"name": "Drug A", "type": "DRUG", "aliases": ["DA-01"], "arms": [{"label": "Arm A", "type": "EXPERIMENTAL"}]}]
        assert result["items"][0]["interventions"] == ["Drug A", "Placebo"]
    asyncio.run(check())


@pytest.mark.parametrize("statuses,headers,expected", [
    ([502, 504, 200], {}, 3), ([503, 503, 503], {}, 3),
    ([400], {}, 1), ([429], {}, 1), ([503], {"Retry-After": "60"}, 1),
])
def test_registry_recovery_preserves_page_and_stops(statuses, headers, expected, monkeypatch):
    urls = []
    delays = []
    async def sleep(seconds):
        delays.append(seconds)
    monkeypatch.setattr(asyncio, "sleep", sleep)
    def respond(request):
        urls.append(str(request.url))
        return httpx.Response(statuses[len(urls)-1], headers=headers,
                              json={"studies": [], "nextPageToken": "next"})
    async def check():
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            page = RegistryScreen(criteria=Criteria(condition="example"), cursor="current")
            if statuses[-1] == 200:
                result = await fetch_screen(client, page)
                assert result["registry_attempts"] == expected and result["cursor"] == "next"
            else:
                with pytest.raises(httpx.HTTPStatusError):
                    await fetch_screen(client, page)
    asyncio.run(check())
    assert len(urls) == expected and len(set(urls)) == 1 and "pageToken=current" in urls[0]
    assert delays == list(range(1, expected))


def test_concurrent_handoff_reuses_project_and_retains_original_reason(tmp_path, monkeypatch):
    store.configure(tmp_path / "discovery.db")
    store.init_db()
    seed = Opportunity(snapshot_id=uuid4(), retrieved="2026-11-26T00:00:00Z",
                       criteria=Criteria(intervention="Drug A", country="Japan", population_terms="BRAF"), countries=["Japan", "China"], nct="NCT00000001",
                       intervention_aliases=[{"name": "Drug A", "aliases": ["DA-01"]}], trial_title="Source record", asset="Drug A", rationale="First reason")
    with ThreadPoolExecutor(max_workers=3) as pool:
        replies = list(pool.map(start_project, [seed] * 3))
    assert sum(item["created"] for item in replies) == 1
    assert len({item["project"]["project_id"] for item in replies}) == 1
    restored = start_project(seed.model_copy(update={"rationale": "Later revision"}))["project"]
    assert restored["meta"]["opportunity"]["intervention_aliases"] == [{"name": "Drug A", "aliases": ["DA-01"]}]
    assert restored["meta"]["opportunity"]["countries"] == ["Japan", "China"]
    assert restored["meta"]["opportunity"]["criteria"]["intervention"] == "Drug A"
    assert restored["meta"]["opportunity"]["criteria"]["population_terms"] == "BRAF"
    assert restored["meta"]["opportunity"]["criteria"]["country"] == "Japan"
    assert restored["meta"]["opportunity"]["rationale"] == "First reason"
    assert restored["meta"]["opportunity"]["url"].endswith("/study/NCT00000001")
    other = start_project(seed, "ORG_OTHER")
    assert other["created"] and other["project"]["org_id"] == "ORG_OTHER"
    assert other["project"]["project_id"] != restored["project_id"]
    assert not start_project(seed, "ORG_OTHER")["created"]
    assert start_project(seed.model_copy(update={"asset": "Drug B"}))["created"]
    from fastapi import HTTPException
    import pytest
    from hijenny import config
    monkeypatch.setattr(config, "REQUIRE_ORG_HEADER", True)
    with pytest.raises(HTTPException) as missing:
        start_project(seed)
    assert missing.value.status_code == 403
    assert not start_project(seed, "ORG_OTHER")["created"]
    monkeypatch.setattr(config, "REQUIRE_PROJECT_GRANTS", True)
    own_id = other["project"]["project_id"]
    assert start_project(seed, "ORG_OTHER", own_id)["project"]["project_id"] == own_id
    with pytest.raises(HTTPException) as denied:
        start_project(seed, "ORG_OTHER", restored["project_id"])
    assert denied.value.status_code == 403


def test_nomination_records_evidence_and_requires_paired_rights_references(tmp_path):
    import pytest
    from pydantic import ValidationError
    from hijenny.api.discovery import Nomination

    store.configure(tmp_path / "nomination.db")
    store.init_db()
    fields = dict(counterargument="Selection bias", decision_evidence="Consecutive cohort",
                  team_capability="Imaging review", capability_reference="Team approval 4", resource_gap="Reader hours",
                  rights_needed="Regional option", rights_unknown="Sublicensing",
                  public_terms="Territory A licensed", public_reference="Disclosure A, page 2",
                  confirmed_terms="Territory B option discussion", confirmation_reference="Authorized reply B, page 1")
    seed = Opportunity(snapshot_id=uuid4(), retrieved="2026-11-30T00:00:00Z", criteria=Criteria(condition="test"),
                       nct="NCT00000001", trial_title="Trial", asset="Asset", rationale="Potential signal",
                       nomination=Nomination(**fields))
    first = start_project(seed)["project"]
    second = start_project(seed.model_copy(update={"nomination": None}))["project"]
    assert first["project_id"] == second["project_id"]
    assert second["meta"]["opportunity"]["nomination"] == fields
    for key in ("public_terms", "public_reference", "confirmed_terms", "confirmation_reference", "decision_evidence", "team_capability", "capability_reference"):
        with pytest.raises(ValidationError):
            Nomination(**{**fields, key: " "})


def test_shared_candidate_snapshot_is_immutable_and_scoped(tmp_path, monkeypatch):
    import pytest
    from fastapi.testclient import TestClient
    from pydantic import ValidationError
    from hijenny import config
    from hijenny.api.main import create_app

    store.configure(tmp_path / "snapshot.db")
    store.init_db()
    row = dict(id="NCT00000001", title="Selected", interventions=["A"], phases=[])
    cohort = dict(created="2026-11-30T00:00:00Z", total=21, pages=1, more_available=True,
                  items=[row, dict(row, id="NCT00000002", title="Other")])
    payload = dict(snapshot_id=uuid4(), retrieved=cohort["created"], criteria=Criteria(condition="test"),
                   nct=row["id"], trial_title=row["title"], asset="A", rationale="test")
    for invalid in [[row, row], [cohort["items"][1]]]:
        with pytest.raises(ValidationError):
            Opportunity(**payload, screened_set={**cohort, "items": invalid})
    seed = Opportunity(**payload, screened_set=cohort)
    project_id = start_project(seed, "ORG_A")["project"]["project_id"]
    assert not start_project(Opportunity(**payload, screened_set={**cohort, "items": [row]}), "ORG_A")["created"]
    monkeypatch.setattr(config, "REQUIRE_ORG_HEADER", True)
    monkeypatch.setattr(config, "REQUIRE_PROJECT_GRANTS", True)
    client = TestClient(create_app())
    url = f"/api/projects/{project_id}/screening-snapshot"
    headers = {"X-Org-Id": "ORG_A", "X-Project-Ids": project_id}
    result = client.get(url, headers=headers)
    assert result.status_code == 200 and "no-store" in result.headers["cache-control"]
    assert result.json()["items"] == cohort["items"] and result.json()["total"] == 21
    assert client.get(url, headers={**headers, "X-Org-Id": "ORG_B"}).status_code == 404
    assert client.get(url, headers={**headers, "X-Project-Ids": "prj_other"}).status_code == 404


def test_model_search_terms_validate_gateway_response(monkeypatch):
    import pytest
    from fastapi import HTTPException
    from hijenny.api import discovery

    monkeypatch.setattr(discovery.config, "llm_available", lambda: True)
    client = httpx.AsyncClient
    intent = discovery.SearchIntent(description="寻找有临床证据的结直肠癌资产")

    def run(content):
        def respond(request):
            assert intent.description in request.content.decode()
            return httpx.Response(200, json={"choices": [{"message": {"content": content}}]})
        monkeypatch.setattr(discovery.httpx, "AsyncClient", lambda **kw: client(transport=httpx.MockTransport(respond)))
        return asyncio.run(discovery.propose_terms(intent))

    assert run('{"terms":[{"field":"condition","value":"colorectal cancer"}]}').terms[0].value == "colorectal cancer"
    with pytest.raises(HTTPException) as error:
        run('{"terms":[{"field":"rights","value":"China"}]}')
    assert error.value.status_code == 502


def test_nomination_questions_preserve_review_and_scope(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from hijenny import config
    from hijenny.api.main import create_app

    store.configure(tmp_path / "meeting.db")
    store.init_db()
    seed = Opportunity(snapshot_id=uuid4(), retrieved="2026-11-30T00:00:00Z", criteria=Criteria(condition="test"),
                       nct="NCT00000001", trial_title="Trial", asset="Asset", rationale="Signal",
                       nomination=dict(counterargument="Internal risk", decision_evidence="Raw denominator",
                                       rights_needed="Secret target", rights_unknown="Prior licenses"))
    project = start_project(seed, "ORG_A")["project"]["project_id"]
    monkeypatch.setattr(config, "REQUIRE_PROJECT_ROLE", True)
    client = TestClient(create_app())
    headers = {"X-Org-Id": "ORG_A", "X-Project-Role": "editor"}
    url = f"/api/projects/{project}/nomination-questions"
    assert client.post(url, headers={**headers, "X-Project-Role": "reader"}).status_code == 403
    assert client.post(url, headers={**headers, "X-Org-Id": "ORG_B"}).status_code == 404
    questions = client.post(url, headers=headers).json()["questions"]
    assert len(questions) == 2 and all(q["status"] == "draft" for q in questions)
    rights = questions[0]
    assert "Secret target" in rights["rationale"] and "Secret target" not in rights["question"]
    with store.session_scope() as session:
        store.update_question(session, rights["question_id"], question="Human revised question")
    repeated = client.post(url, headers=headers).json()["questions"]
    assert [q["question_id"] for q in questions] == [q["question_id"] for q in repeated]
    assert repeated[0]["question"] == "Human revised question"
    route_ids = set()
    for route, label in [("sublicense", "再许可"), ("assignment", "权益转让"), ("reversion", "终止与回转")]:
        request_url = f"{url}?rights_route={route}"
        packet = client.post(request_url, headers=headers).json()["questions"]
        assert packet[:2] == repeated
        extra = packet[2]
        assert extra["category"] == label and len(extra["required_documents"]) == 2
        assert extra["status"] == "draft" and "Secret target" not in extra["question"]
        assert client.post(request_url, headers=headers).json()["questions"][2] == extra
        route_ids.add(extra["question_id"])
    assert len(route_ids) == 3
    for supply, label in [("seller_supply", "卖方供货"), ("tech_transfer", "技术转移")]:
        combined = f"{url}?rights_route=assignment&supply_route={supply}"
        packet = client.post(combined, headers=headers).json()["questions"]
        assert packet[2]["question_id"] in route_ids and packet[3]["category"] == label
        assert packet[3]["owner"] == "CMC / Manufacturing" and packet[3]["status"] == "draft"
        assert client.post(combined, headers=headers).json()["questions"] == packet
    assert client.post(f"{url}?supply_route=unknown", headers=headers).status_code == 422
    assert client.post(f"{url}?rights_route=unknown", headers=headers).status_code == 422


def test_meeting_packet_requests_phase_specific_evidence_and_amendments():
    from hijenny.api.discovery import nomination_questions

    record = dict(asset="Example", nct="NCT00000001", phase="PHASE1 / PHASE2",
                  nomination=dict(counterargument="Private concern", decision_evidence="Private threshold",
                                  public_terms="Sensitive interpretation"))
    rights, clinical = nomination_questions(record)
    assert any("历次修订" in doc for doc in rights.required_documents)
    assert any("剂量选择" in doc for doc in clinical.required_documents)
    assert any("分析分母" in doc for doc in clinical.required_documents)
    for draft in [rights, clinical]:
        external = draft.question + " ".join(draft.required_documents)
        assert "Private" not in external and "Sensitive" not in external
    record["phase"] = "NA"
    assert len(nomination_questions(record)[1].required_documents) == 2


def test_candidate_sets_share_before_nomination_with_project_scope_and_immutable_content(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from hijenny import config
    from hijenny.api.main import create_app

    store.configure(tmp_path / "review-sets.db")
    store.init_db()
    with store.session_scope() as session:
        project = store.create_project(session, "Strategy", org_id="ORG_A")["project_id"]
    monkeypatch.setattr(config, "REQUIRE_PROJECT_ROLE", True)
    monkeypatch.setattr(config, "REQUIRE_PROJECT_GRANTS", True)
    client = TestClient(create_app())
    editor = {"X-Org-Id": "ORG_A", "X-Project-Role": "editor", "X-Project-Ids": project}
    reader = {**editor, "X-Project-Role": "reader"}
    url = f"/api/projects/{project}/candidate-sets"
    payload = dict(id=str(uuid4()), created="2026-11-30T01:00:00Z", criteria={"condition":"test"},
                   pages=1, total=21, cursor="next", items=[{"id":"NCT00000001","title":"Study","phases":[],"interventions":[]}])
    for _ in range(2):
        assert client.post(url, json=payload, headers=editor).status_code == 200
    assert client.post(url, json={**payload,"cursor":""}, headers=editor).status_code == 409
    assert client.post(url, json=payload, headers=reader).status_code == 403
    assert len(client.get(url, headers=reader).json()) == 1
    detail = url+"/"+payload["id"]
    assert client.get(detail, headers=reader).json() == payload
    assert client.get(detail, headers={**reader, "X-Org-Id":"ORG_B"}).status_code == 404
    assert client.get(detail, headers={**reader, "X-Project-Ids":"prj_other"}).status_code == 404

    from fastapi import HTTPException
    from hijenny.api import research

    calls = []
    async def search(req):
        calls.append(req.source)
        if req.source == "pubmed" and calls.count("pubmed") == 1:
            raise HTTPException(502, "source unavailable")
        items = [{"id": req.query, "has_results": True}] if req.source == "trials" else []
        return {"items": items, "total": len(items)}

    async def results(nct):
        calls.append("results")
        return {"id": nct, "outcomes": []}

    monkeypatch.setattr(research, "search_public_records", search)
    monkeypatch.setattr(research, "posted_results", results)
    check = detail + "/trial-checks/NCT00000001"
    assert client.get(check, headers=reader).json() == {}
    assert client.post(check, headers=reader).status_code == 403
    assert client.post(check[:-1] + "2", headers=editor).status_code == 404
    partial = client.post(check, headers=editor).json()
    assert partial["failed"][0]["source"] == "pubmed"
    assert client.get(check, headers=reader).json() == partial["receipts"]
    second = TestClient(create_app())
    completed = second.post(check, headers=editor).json()
    assert completed["failed"] == []
    assert completed["receipts"]["trials"] == partial["receipts"]["trials"]
    assert client.post(check, headers=editor).json() == completed
    assert sorted(calls) == ["pubmed", "pubmed", "results", "trials"]
    assert client.get(check, headers={**reader, "X-Org-Id": "ORG_B"}).status_code == 404


def test_comparison_questions_bind_verbatim_excerpts_to_distinct_trials(monkeypatch):
    from fastapi import HTTPException
    from hijenny.api import discovery
    import pytest

    req = discovery.ComparisonRequest(candidates=[
        {"nct": "NCT00000001", "excerpts": ["Week 12"]},
        {"nct": "NCT00000002", "excerpts": ["Stopped early"]}])
    rows = [{"nct": c.nct, "source_id": ref, "question": "如何核查？"} for c, ref in zip(req.candidates, ("A1", "B1"))]
    async def model(prompt, content, schema, failure):
        assert "Stopped early" in content
        return schema(first=rows[0], second=rows[1])
    monkeypatch.setattr(discovery.config, "llm_available", lambda: True)
    monkeypatch.setattr(discovery, "model_json", model)
    assert [q["quote"] for q in asyncio.run(discovery.comparison_questions(req))["questions"]] == ["Week 12", "Stopped early"]
    rows[0]["question"] = "请提供OS终点的分母？"
    req.candidates[1].excerpts.append("OS in group B")
    with pytest.raises(HTTPException):
        asyncio.run(discovery.comparison_questions(req))
    req.candidates[0].excerpts.append("OS in group A")
    anchored = asyncio.run(discovery.comparison_questions(req))["questions"][0]
    assert anchored["quote"] == "Week 12" and anchored["endpoint_quote"] == "OS in group A"
    rows[1]["source_id"] = "A1"
    with pytest.raises(HTTPException) as exc:
        asyncio.run(discovery.comparison_questions(req))
    assert exc.value.status_code == 502


def test_public_comparison_can_run_with_private_extraction_off(monkeypatch):
    from hijenny import config
    monkeypatch.setattr(config, "EXTRACT_MODE", "rules")
    monkeypatch.setattr(config, "LLM_API_KEY", "test")
    monkeypatch.setattr(config, "PUBLIC_COMPARISON_LLM", True)
    assert config.comparison_llm_available() and not config.llm_available()
    monkeypatch.setattr(config, "LLM_API_KEY", "")
    assert not config.comparison_llm_available()


def test_project_model_question_review_links_to_saved_generation(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from hijenny import config
    from hijenny.api import discovery
    from hijenny.api.main import create_app

    store.configure(tmp_path / "model-review.db")
    store.init_db()
    with store.session_scope() as session:
        project = store.create_project(session, "Review", org_id="ORG_A")["project_id"]
    monkeypatch.setattr(config, "REQUIRE_PROJECT_ROLE", True)
    client = TestClient(create_app())
    editor = {"X-Org-Id": "ORG_A", "X-Project-Role": "editor"}
    ids = ["NCT00000001", "NCT00000002"]
    base = f"/api/projects/{project}/candidate-sets"
    snapshot = dict(id=str(uuid4()), created="2026-11-30T00:00:00Z", criteria={"condition": "Test"},
                    items=[dict(id=nct, title="Trial", phases=[], interventions=[]) for nct in ids])
    assert client.post(base, json=snapshot, headers=editor).is_success
    url = f"{base}/{snapshot['id']}/comparison-questions"
    async def model(payload):
        return dict(model="Test model", questions=[dict(nct=c.nct, question="Which denominator?",
                    quote=c.excerpts[0]) for c in payload.candidates])
    monkeypatch.setattr(discovery, "comparison_questions", model)
    candidates = [dict(nct=nct, excerpts=["Denominator 32"]) for nct in ids]
    run = client.post(url, json={"candidates": candidates}, headers=editor).json()
    review_url = f"{url}/{run['run_id']}/reviews"
    fields = dict(actor="Reviewer", verdict="answered", basis="Table 1 row 2 reports 32",
                  nct=ids[0], submission_id=str(uuid4()))
    event = client.post(review_url, json=fields, headers=editor).json()
    assert event["after"]["question"] == run["questions"][0]
    assert client.post(review_url, json=fields, headers=editor).json() == event
    assert client.post(review_url, json=dict(fields, verdict="investigate"), headers=editor).status_code == 409
    assert client.post(review_url, json=dict(fields, nct="NCT99999999"), headers=editor).status_code == 422
    reader = {**editor, "X-Project-Role": "reader"}
    assert client.post(review_url, json=fields, headers=reader).status_code == 403
    assert client.get(url + "/reviews", headers=reader).json() == [event]
    assert client.get(url + "/reviews", headers={**reader, "X-Org-Id": "OTHER"}).status_code == 404

    other = client.post(review_url, json=dict(fields, submission_id=str(uuid4()), actor="Second reviewer"), headers=editor)
    assert other.is_success
    queue = client.get(url + "/queue", headers=reader).json()
    assert len(queue["reviews"]) == 2 and queue["reviewed_questions"] == 1
    assert [p["question"] for p in queue["pending"]] == [run["questions"][1]]
    assert queue["pending"][0]["run_id"] == run["run_id"]
    assert client.get(url + "/queue", headers={**reader, "X-Org-Id": "OTHER"}).status_code == 404
