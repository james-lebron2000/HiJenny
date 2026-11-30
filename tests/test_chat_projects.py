import json
from uuid import uuid4

from fastapi.testclient import TestClient

from hijenny import config, store
from hijenny.api.main import create_app


def test_project_conversations_replay_scope_and_retry(tmp_path, monkeypatch):
    store.configure(tmp_path / 'chat.db')
    store.init_db()
    monkeypatch.setattr(config, 'REQUIRE_PROJECT_ROLE', True)
    monkeypatch.setattr(config, 'REQUIRE_ORG_HEADER', True)
    monkeypatch.setattr(config, 'comparison_llm_available', lambda: False)
    with store.session_scope() as session:
        project = store.create_project(session, 'Chat', org_id='ORG_A')
    url = f"/api/projects/{project['project_id']}/conversation"
    headers = {'X-Org-Id':'ORG_A','X-Project-Role':'editor'}
    reader = {**headers,'X-Project-Role':'reader'}
    client = TestClient(create_app())
    key = str(uuid4())
    question = {'turn_id':key,'message':'What changed?'}
    material = {'conclusion':'Reported update','gaps':['Check the agreement'],
                'evidence':[{'url':'https://www.sec.gov/','text':'Original filing'}]}
    for _ in range(2):
        assert client.post(url, json=question, headers=headers).status_code == 200
    assert client.post(url, json={**question,'message':'different'}, headers=headers).status_code == 409
    stream = f'{url}/{key}/stream'
    assert client.post(stream, json=material, headers=reader).status_code == 403
    for _ in range(2):
        response = client.post(stream, json=material, headers=headers)
        assert response.status_code == 200
        assert json.loads(response.text.splitlines()[-1])['type'] == 'done'
    assert client.post(stream, json={**material,'conclusion':'changed'}, headers=headers).status_code == 409
    turns = client.get(url, headers=reader).json()['turns']
    assert len(turns) == 1 and turns[0]['answer']['evidence']==material['evidence']
    assert client.get(url, headers={**reader,'X-Org-Id':'ORG_B'}).status_code == 404
