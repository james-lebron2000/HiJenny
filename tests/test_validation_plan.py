from concurrent.futures import ThreadPoolExecutor

from fastapi.testclient import TestClient

from hijenny import config, store
from hijenny.api.main import create_app


def test_freeze_retry_revision_scope_and_history(tmp_path, monkeypatch):
    store.configure(tmp_path / "plans.db")
    store.init_db()
    with store.session_scope() as session:
        project = store.create_project(session, "Pilot", org_id="ORG_A")
    monkeypatch.setattr(config, "REQUIRE_PROJECT_ROLE", True)
    monkeypatch.setattr(config, "REQUIRE_ORG_HEADER", True)
    monkeypatch.setattr(config, "REQUIRE_REVIEW_ACTOR", True)
    client = TestClient(create_app())
    url = "/api/projects/" + project["project_id"] + "/validation-plans"
    headers = {"X-Org-Id": "ORG_A", "X-Project-Role": "editor", "X-User-Id": "editor1"}
    fields = dict(expected_version=0, actor="submitted", question="Signal reproducible?", materials="Licensed readouts",
                  owner="clinical reviewer", criteria="Frozen denominator", cost="USD, awaiting quote",
                  deadline="4 weeks after receipt", favorable="Discuss option", unfavorable="Close",
                  inconclusive="Request missing scans")
    def save(payload):
        return client.post(url, json=payload, headers=headers)
    with ThreadPoolExecutor(max_workers=3) as pool:
        results = list(pool.map(save, [fields] * 3))
    assert all(r.status_code == 200 for r in results)
    assert len({r.json()["event_id"] for r in results}) == 1
    assert save(dict(fields, cost="other")).status_code == 409
    assert save(dict(fields, expected_version=1, criteria="  ")).status_code == 422
    terms = dict(status="confirmed", buyer_role="Buyer reviews", partner_role="Partner provides readout",
                 cost_share="Split per annex", result_rights="Internal review", decision_authority="Both sign",
                 reference="Signed annex v2")
    assert save(dict(fields, expected_version=1, joint_development={**terms, "reference": " "})).status_code == 422
    assessment = dict(population="Prespecified analysis set", treatment="Study arm", comparator="Control",
                      endpoint="Mean score difference in points", timepoint="Week 12",
                      decision_rule="Per protocol criterion including uncertainty", reference="Protocol v2 section 4")
    assert save(dict(fields, expected_version=1, clinical_assessment={**assessment, "comparator": " "})).status_code == 422
    assert save(dict(fields, expected_version=1, cost="USD 200, proposed", joint_development=terms,
                     clinical_assessment=assessment)).status_code == 200
    reader = {**headers, "X-Project-Role": "reader"}
    history = client.get(url, headers=reader).json()
    assert not history["can_edit"]
    assert [e["after"]["version"] for e in history["versions"]] == [2, 1]
    assert history["versions"][1]["after"]["cost"] == fields["cost"]
    assert history["versions"][1]["actor"] == "editor1"
    assert history["versions"][0]["after"]["joint_development"] == terms
    assert history["versions"][0]["after"]["clinical_assessment"] == assessment
    assert "clinical_assessment" not in history["versions"][1]["after"]
    assert "joint_development" not in history["versions"][1]["after"]
    assert client.post(url, json=fields, headers=reader).status_code == 403
    assert client.get(url, headers={**reader, "X-Org-Id": "ORG_B"}).status_code == 404
    from uuid import uuid4
    original_id = history["versions"][1]["event_id"]
    entry = dict(submission_id=str(uuid4()), actor="submitted", data_cutoff="2026-11-28",
                 observations="Synthetic result with missing scans", deviations="One missing scan",
                 source="Synthetic report p.3", permission_basis="Synthetic authorized fixture", outcome="inconclusive")
    receipt_url = f"{url}/{original_id}/results"
    comparison = {"alignment": "different", "basis": "Report p.4 uses another analysis set"}
    assert client.post(receipt_url, json=dict(entry, clinical_comparison=comparison), headers=headers).status_code == 422
    with store.session_scope() as session:
        foreign = store.create_project(session, "Other")["project_id"]
        foreign_doc, _ = store.create_document(session, foreign, "foreign.pdf", "b"*64)
        doc, _ = store.create_document(session, project["project_id"], "readout.pdf", "a"*64)
    assert client.post(receipt_url, json=dict(entry, document_id=foreign_doc["document_id"]), headers=headers).status_code == 422
    entry["document_id"] = doc["document_id"]
    with ThreadPoolExecutor(max_workers=2) as pool:
        receipts = list(pool.map(lambda _: client.post(receipt_url, json=entry, headers=headers), range(2)))
    assert all(r.status_code == 200 for r in receipts)
    assert len({r.json()["event_id"] for r in receipts}) == 1
    event = client.get(url, headers=reader).json()["results"][0]
    assert event["after"]["source_document"] == {k: doc[k] for k in ("document_id", "filename", "version", "sha256")}
    with store.session_scope() as session:
        store.update_document(session, doc["document_id"], version="corrected")
    assert client.post(receipt_url, json=entry, headers=headers).json()["event_id"] == event["event_id"]
    assert event["actor"] == "editor1" and event["entity_id"] == original_id
    assert event["after"]["planned_action"] == fields["inconclusive"] and event["after"]["plan_version"] == 1
    question_url = f"/api/projects/{project['project_id']}/validation-results/{event['event_id']}/comparison-question"
    assert client.post(question_url, headers=headers).status_code == 409
    assert client.post(question_url, headers=reader).status_code == 403
    assert client.post(question_url.replace(project["project_id"], foreign), headers=headers).status_code == 404
    assert client.post(receipt_url, json=dict(entry, outcome="favorable"), headers=headers).status_code == 409
    assert client.post(receipt_url, json=entry, headers=reader).status_code == 403
    assert client.post(receipt_url, json=entry, headers={**headers, "X-Org-Id": "ORG_B"}).status_code == 404
    assert client.post(f"{url}/unknown/results", json=entry, headers=headers).status_code == 404
    review_url = "/api/projects/" + project["project_id"] + "/validation-results/" + event["event_id"] + "/reviews"
    opinion = dict(actor="other", assessment="disagree", reference="Authorized source p.4", reasoning="Denominator changed")
    assert client.post(review_url, json=opinion, headers=headers).status_code == 403
    reviewer = {**headers, "X-User-Id": "second"}
    for wrong_id in [foreign_doc["document_id"], doc["document_id"], "missing"]:
        assert client.post(review_url, json=dict(opinion, revision_id=wrong_id), headers=reviewer).status_code == 422
    with ThreadPoolExecutor(max_workers=2) as pool:
        opinions = list(pool.map(lambda _: client.post(review_url, json=opinion, headers=reviewer), range(2)))
    assert all(r.status_code == 200 for r in opinions)
    assert len({r.json()["event_id"] for r in opinions}) == 1
    assert client.post(review_url, json=opinion, headers={**reviewer, "X-Project-Role": "reader"}).status_code == 403
    assert client.post(review_url, json=opinion, headers={**reviewer, "X-Org-Id": "ORG_B"}).status_code == 404
    summary = client.get(url, headers=reader).json()
    assert summary["reviews"][0]["actor"] == "second" and summary["reviews"][0]["after"]["assessment"] == "disagree"
    assert summary["results"][0]["after"]["outcome"] == "inconclusive"
    decision_url = review_url.replace("/reviews", "/decisions")
    before = dict(product_profile="Initial target", asset_risk="Unknown", deal_assumptions="License", next_milestone="Readout")
    after = dict(before, deal_assumptions="Option only", next_milestone="Recover missing scans")
    decision = dict(actor="recorder", signer="Committee chair", signed_reference="Synthetic signed minutes v1 p.2",
                    action="verify", reason="Resolve independent disagreement", expected_version=0,
                    review_ids=[summary["reviews"][0]["event_id"]], previous=before, updated=after)
    assert client.post(decision_url, json=dict(decision, action="nominate", nominated_candidate="TEST-01"), headers=headers).status_code == 422
    assert client.post(decision_url, json=dict(decision, nominated_candidate="TEST-01"), headers=headers).status_code == 422
    assert client.post(decision_url, json=dict(decision, review_ids=["unknown"]), headers=headers).status_code == 409
    with ThreadPoolExecutor(max_workers=2) as pool:
        saved = list(pool.map(lambda _: client.post(decision_url, json=decision, headers=headers), range(2)))
    assert all(r.status_code == 200 for r in saved) and len({r.json()["event_id"] for r in saved}) == 1
    assert client.post(decision_url, json=dict(decision, action="terminate"), headers=headers).status_code == 409
    assert client.post(decision_url, json=dict(decision, expected_version=1), headers=headers).status_code == 409
    amendment = dict(decision, expected_version=1, previous=after, action="adjust", signed_reference="Minutes v2")
    assert client.post(decision_url, json=amendment, headers=reader).status_code == 403
    assert client.post(decision_url, json=amendment, headers=headers).status_code == 200
    assert [e["after"]["version"] for e in client.get(url, headers=reader).json()["decisions"]] == [2, 1]


def test_plan_freezes_exact_project_reply_and_rejects_other_sources(tmp_path):
    store.configure(tmp_path / "reply-plan.db")
    store.init_db()
    with store.session_scope() as session:
        project = store.create_project(session, "Buyer")["project_id"]
        other = store.create_project(session, "Other")["project_id"]
        def add(pid, action, revision):
            return store.log_review_event(session, pid, "bd_followup", "q1", "BD", action,
                                          after={"revision": revision, "document_id": "doc", "filename": "report",
                                                 "locator": f"p.{revision}", "note": "source summary"})
        original = add(project, "reply", 1)
        later = add(project, "reply", 2)
        foreign = add(other, "reply", 1)
        request = add(project, "request", 3)
    client = TestClient(create_app())
    url = f"/api/projects/{project}/validation-plans"
    fields = dict(expected_version=0, actor="editor", question="Q", materials="M", owner="Clinical", criteria="C",
                  cost="100", deadline="week", favorable="advance", unfavorable="stop", inconclusive="assess")
    for bad in (foreign, request):
        assert client.post(url, json={**fields, "reply_id": bad["event_id"]}).status_code == 422
    response = client.post(url, json={**fields, "reply_id": original["event_id"]})
    assert response.status_code == 200
    history = client.get(url).json()
    assert {r["event_id"] for r in history["seller_replies"]} == {original["event_id"], later["event_id"]}
    cited = history["versions"][0]["after"]["seller_reply"]
    assert cited["event_id"] == original["event_id"] and cited["after"]["locator"] == "p.1"

def test_validation_spend_uses_frozen_currency_and_requires_receipt(tmp_path):
    from uuid import uuid4

    store.configure(tmp_path / "costs.db")
    store.init_db()
    with store.session_scope() as session:
        project = store.create_project(session, "Cost comparison")
    client = TestClient(create_app())
    url = f"/api/projects/{project['project_id']}/validation-plans"
    plan = dict(expected_version=0, actor="BD", question="Question", materials="Records",
                owner="Lead", criteria="Criteria", cost="Includes opportunity cost", deadline="June",
                favorable="Proceed", unfavorable="Close", inconclusive="Review")
    budget = dict(amount="12.30", currency="USD")
    response = client.post(url, json={**plan, "cash_budget": budget})
    assert response.status_code == 200
    receipt_url = f"{url}/{response.json()['event_id']}/results"
    result = dict(actor="Clinical", data_cutoff="2026-11-30", observations="Observed", deviations="None",
                  source="Source", permission_basis="Approved", outcome="favorable")
    def submit(amount, currency, reference):
        payload = dict(result, submission_id=str(uuid4()),
                       actual_spend=dict(amount=amount, currency=currency, reference=reference))
        return client.post(receipt_url, json=payload)
    assert submit("0", "USD", "Ledger").json()["after"]["cash_variance"] == "-12.30"
    assert "cash_variance" not in submit("12.30", "CNY", "Ledger").json()["after"]
    for amount, reference in [("-1", "Ledger"), ("2.001", "Ledger"), ("1", " ")]:
        assert submit(amount, "USD", reference).status_code == 422
