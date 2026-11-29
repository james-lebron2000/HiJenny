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
