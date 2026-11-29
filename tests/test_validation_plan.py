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
    assert save(dict(fields, expected_version=1, cost="USD 200, proposed")).status_code == 200
    reader = {**headers, "X-Project-Role": "reader"}
    history = client.get(url, headers=reader).json()
    assert not history["can_edit"]
    assert [e["after"]["version"] for e in history["versions"]] == [2, 1]
    assert history["versions"][1]["after"]["cost"] == fields["cost"]
    assert history["versions"][1]["actor"] == "editor1"
    assert client.post(url, json=fields, headers=reader).status_code == 403
    assert client.get(url, headers={**reader, "X-Org-Id": "ORG_B"}).status_code == 404
    from uuid import uuid4
    original_id = history["versions"][1]["event_id"]
    entry = dict(submission_id=str(uuid4()), actor="submitted", data_cutoff="2026-11-28",
                 observations="Synthetic result with missing scans", deviations="One missing scan",
                 source="Synthetic report p.3", permission_basis="Synthetic authorized fixture", outcome="inconclusive")
    receipt_url = f"{url}/{original_id}/results"
    with ThreadPoolExecutor(max_workers=2) as pool:
        receipts = list(pool.map(lambda _: client.post(receipt_url, json=entry, headers=headers), range(2)))
    assert all(r.status_code == 200 for r in receipts)
    assert len({r.json()["event_id"] for r in receipts}) == 1
    event = client.get(url, headers=reader).json()["results"][0]
    assert event["actor"] == "editor1" and event["entity_id"] == original_id
    assert event["after"]["planned_action"] == fields["inconclusive"] and event["after"]["plan_version"] == 1
    assert client.post(receipt_url, json=dict(entry, outcome="favorable"), headers=headers).status_code == 409
    assert client.post(receipt_url, json=entry, headers=reader).status_code == 403
    assert client.post(receipt_url, json=entry, headers={**headers, "X-Org-Id": "ORG_B"}).status_code == 404
    assert client.post(f"{url}/unknown/results", json=entry, headers=headers).status_code == 404
    review_url = "/api/projects/" + project["project_id"] + "/validation-results/" + event["event_id"] + "/reviews"
    opinion = dict(actor="other", assessment="disagree", reference="Authorized source p.4", reasoning="Denominator changed")
    assert client.post(review_url, json=opinion, headers=headers).status_code == 403
    reviewer = {**headers, "X-User-Id": "second"}
    with ThreadPoolExecutor(max_workers=2) as pool:
        opinions = list(pool.map(lambda _: client.post(review_url, json=opinion, headers=reviewer), range(2)))
    assert all(r.status_code == 200 for r in opinions)
    assert len({r.json()["event_id"] for r in opinions}) == 1
    assert client.post(review_url, json=opinion, headers={**reviewer, "X-Project-Role": "reader"}).status_code == 403
    assert client.post(review_url, json=opinion, headers={**reviewer, "X-Org-Id": "ORG_B"}).status_code == 404
    summary = client.get(url, headers=reader).json()
    assert summary["reviews"][0]["actor"] == "second" and summary["reviews"][0]["after"]["assessment"] == "disagree"
    assert summary["results"][0]["after"]["outcome"] == "inconclusive"
