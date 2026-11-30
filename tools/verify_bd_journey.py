"""Replay the BD pilot in an isolated database with synthetic registry records."""
import os
import socket
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path
from urllib.error import URLError
from urllib.request import urlopen

from playwright.sync_api import expect, sync_playwright


@contextmanager
def pilot_server():
    with tempfile.TemporaryDirectory() as folder, socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        url = f"http://127.0.0.1:{listener.getsockname()[1]}"
        # Pass only the environment needed for the test runtime. Production project,
        # model and database settings must never flow into this synthetic server.
        env = {key: os.environ[key] for key in ("PATH", "HOME", "LANG") if key in os.environ}
        env["HIJENNY_DATA_DIR"] = folder
        with subprocess.Popen(
            [sys.executable, "-m", "uvicorn", "hijenny.api.main:app", "--fd", str(listener.fileno()),
             "--log-level", "warning"], pass_fds=(listener.fileno(),), env=env,
            cwd=Path(__file__).resolve().parents[1],
        ) as server:
            try:
                deadline = time.monotonic() + 20
                while time.monotonic() < deadline and server.poll() is None:
                    try:
                        with urlopen(url + "/api/health", timeout=1):
                            break
                    except (URLError, TimeoutError):
                        time.sleep(0.1)
                else:
                    raise RuntimeError("Isolated HiJenny server did not start")
                yield url
            finally:
                server.terminate()


def replay(url, browser):
    bd = browser.new_context().new_page()
    clinical = browser.new_context().new_page()
    created = bd.request.post(url + "/api/projects", data={"name": "Synthetic BD team"})
    assert created.ok
    project = created.json()["project"]["project_id"]
    record = {"id": "NCT00000001", "title": "Synthetic study", "phases": ["PHASE2"],
              "conditions": ["ulcerative colitis"], "has_results": True, "interventions": ["Synthetic asset", "Comparator"],
              "drug_interventions": [
                  {"name": "Synthetic asset", "type": "DRUG", "arms": [{"label": "A", "type": "EXPERIMENTAL"}]},
                  {"name": "Comparator", "type": "DRUG", "arms": [{"label": "B", "type": "ACTIVE_COMPARATOR"}]}], "status": "COMPLETED"}
    bd.route("**/api/discovery/screen", lambda route: route.fulfill(json={
        "items": [record, {**record, "id": "NCT00000003", "title": "Synthetic discontinued study",
                           "has_results": False, "status": "TERMINATED", "why_stopped": "Funding ended"}], "retrieved": "2026-11-30T00:00:00Z", "total": 21, "cursor": "next-page"}))
    bd.goto(url + "/#/home")
    bd.get_by_text("案例与专业工具", exact=True).click()
    bd.locator("[data-case-review] summary").click()
    expect(bd.locator("[data-case-review] table")).to_contain_text("−1.33, 0.97")
    expect(bd.locator("[data-case-review] li")).to_have_count(3)
    expect(bd.get_by_role("link", name="2023 NImmune 协议序言")).to_have_attribute("href", "https://www.sec.gov/Archives/edgar/data/1831283/000183128323000041/exhibit1053-licenseandcoll.htm")
    bd.locator("[data-case-rights]").select_option("2")
    expect(bd.locator("[data-case-action]")).to_contain_text("同意条款")
    bd.locator("[data-case-rights]").select_option("1")
    expect(bd.locator("[data-case-action]")).to_contain_text("临床复核")
    buyer_description = "考虑溃疡性结肠炎或克罗恩病，已有初步人体数据，中国开发与注册权，商业化权益待议"
    bd.get_by_label("寻找引进机会", exact=True).check()
    bd.locator("#asset-agent textarea").fill(buyer_description)
    bd.locator("#asset-agent button[type=submit]").click()
    expect(bd.locator("#screen-intent")).to_have_value(buyer_description)
    assert bd.url.endswith("#/discovery?start=buyer")
    for box in bd.locator("#suggested-terms [data-term]").all():
        box.check()
    expect(bd.locator('[data-join="condition"]')).to_have_value("OR")
    expect(bd.locator("#suggested-terms")).to_contain_text("人体数据需回查")
    bd.locator("[data-private-evidence]").check()
    for box in bd.locator("[data-private-rights]").all():
        box.check()
    bd.locator("[data-apply-terms]").click()
    expect(bd.locator("[name=condition]")).to_have_value("ulcerative colitis OR Crohn's disease")
    expect(bd.locator("[name=country]")).to_have_value("")
    buyer_rights = "中国开发与注册权\n商业化权益待议"
    expect(bd.locator("[data-buyer-rights]")).to_have_value(buyer_rights)
    expect(bd.locator("[name=phase]")).to_have_value("")
    expect(bd.locator("[name=results]")).to_have_value("")
    with bd.expect_request("**/api/discovery/screen") as registry_request:
        bd.locator("#screen-form button[type=submit]").click()
    assert "已有初步人体数据" not in str(registry_request.value.post_data_json)
    assert "buyer_rights" not in registry_request.value.post_data_json["criteria"]
    assert all(clause not in str(registry_request.value.post_data_json) for clause in buyer_rights.splitlines())
    bd.get_by_text("项目成员共享的候选集").click()
    bd.locator("#review-project").select_option(project)
    bd.locator("#share-set").click()
    shared = bd.get_by_text("打开项目候选集", exact=True)
    expect(shared).to_be_visible()
    clinical.route("**/api/llm-status", lambda route: route.fulfill(json={"available": False, "model": None, "comparison_model": "Synthetic gateway"}))
    clinical.goto(url + "/" + shared.get_attribute("href"))
    expect(clinical.locator("#screen-status")).to_contain_text("已打开项目共享版本")
    expect(clinical.locator("#screen-next")).to_be_visible()

    shared_check = clinical.locator("[data-shared-check]").first
    shared_check.locator("summary").click()
    expect(shared_check).to_contain_text("尚无该试验的项目核查记录")
    expect(shared_check.get_by_role("button", name="执行并保存尚缺的来源核查")).to_be_visible()
    clinical.get_by_text("将候选资产转入尽调").first.click()
    nomination = clinical.locator("form[data-candidate]").first
    expect(nomination.locator("[name=decision_evidence]")).to_have_value("已有初步人体数据")
    expect(nomination.locator("[name=rights_needed]")).to_have_value(buyer_rights)
    picker = nomination.locator("[data-registry-drug]")
    expect(picker).to_contain_text("Comparator · 阳性对照组（B）")
    picker.select_option(label="Synthetic asset · 实验组（A）")
    nomination.locator("[data-cite-drug]").click()
    expect(nomination.locator("[name=asset]")).to_have_value("Synthetic asset")
    citation = "NCT00000001 · 登记干预与关联组别：Synthetic asset · 实验组（A）"
    expect(nomination.locator("[name=rationale]")).to_have_value(citation)
    for key in ("counterargument", "decision_evidence", "rights_needed", "rights_unknown"):
        nomination.locator(f"[name={key}]").fill("Synthetic " + key)
    alternative = nomination.locator("[data-alternative]")
    alternative.locator("summary").click()
    alternative.locator("[name=alternative_trial]").select_option("NCT00000003")
    for key in ("alternative_asset", "preference_reason", "reversal_condition"):
        alternative.locator(f"[name={key}]").fill("Synthetic " + key)
    shared_receipts = {"trials": {"at": "2026-11-30T00:01:00Z", "value": {"items": [{
        "id": record["id"], "date": "2026-11-28", "has_results": False, "detail": "Synthetic archived status"}]}}}
    clinical.route("**/trial-checks/NCT00000001", lambda route: route.fulfill(json=shared_receipts))
    compare = clinical.locator("[data-shared-compare]")
    compare.locator(":scope > summary").click()
    compare.get_by_role("button", name="比较项目证据").click()
    expect(compare.locator("tbody tr").first.locator("td").first).to_contain_text("Synthetic archived status")
    expect(compare.locator("tbody tr").nth(1).locator("td").nth(1)).to_contain_text("Funding ended")
    pair_calls = []
    def resume_pair(route):
        if route.request.method != "POST":
            route.fallback()
            return
        nct = route.request.url.rsplit("/", 1)[-1]
        pair_calls.append(nct)
        receipts = {"trials": {"at": "2026-11-30T01:00:00Z", "value": {"items": [
            {"id": nct, "detail": "Synthetic current status", "has_results": False,
             "comparison": {"登记主要终点": ["Synthetic registered endpoint"]}}]}}}
        if nct == "NCT00000001":
            receipts["results"] = {"at": "2026-11-30T01:00:00Z", "value": {"id": nct, "outcomes": [
                {"type": "PRIMARY", "title": "Synthetic registered endpoint", "timeFrame": "Week 6",
                 "groups": [{"id": "G1", "title": "Synthetic arm"}], "unitOfMeasure": "points",
                 "classes": [{"categories": [{"measurements": [{"groupId": "G1", "value": "1.25"}]}]}]}]}}
        route.fulfill(json={"receipts": receipts, "failed": [{"source": "pubmed", "detail": "Synthetic timeout"}]})
    clinical.route("**/trial-checks/*", resume_pair)
    compare.locator("[data-complete-pair]").click()
    expect(compare.locator("tbody tr").first.locator("td").first).to_contain_text("Synthetic current status")
    expect(compare).to_contain_text("NCT00000003 · pubmed · Synthetic timeout")
    assert sorted(pair_calls) == ["NCT00000001", "NCT00000003"]
    def model_questions(route):
        candidates = route.request.post_data_json["candidates"]
        assert all("Synthetic registered endpoint" in c["excerpts"] for c in candidates)
        assert any("Week 6" in t and "1.25" in t and "points" in t for t in candidates[0]["excerpts"])
        assert all(clause not in str(candidates) for clause in buyer_rights.splitlines())
        assert "Synthetic counterargument" not in str(candidates) and "已有初步人体数据" not in str(candidates)
        route.fulfill(json={"model": "Synthetic gateway", "run_id": "synthetic-run", "questions": [
            {"nct": c["nct"], "quote": c["excerpts"][0], "question": "Which source would resolve this?"}
            for c in candidates]})
    clinical.route("**/comparison-questions", model_questions)
    compare.locator("[data-model-compare]").click()
    judgements = []
    def save_review(route):
        data = route.request.post_data_json
        judgements.append({"event_id": "review-"+data["nct"], "actor": data["actor"], "ts": "2026-11-30T01:00:00Z", "after": {
            **data, "model": "Synthetic gateway", "question": {"nct": data["nct"],
            "question": "Which source would resolve this?", "quote": "Synthetic citation"}}})
        route.fulfill(json=judgements[-1])
    clinical.route("**/comparison-questions/synthetic-run/reviews", save_review)
    def load_queue(route):
        reviewed = {entry["after"]["nct"] for entry in judgements}
        pending = [{"run_id": "synthetic-run", "model": "Synthetic gateway", "ts": "2026-11-30T01:00:00Z",
                    "question": {"nct": nct, "question": "Which source would resolve this?", "quote": "Synthetic citation"}}
                   for nct in ("NCT00000001", "NCT00000003") if nct not in reviewed]
        route.fulfill(json={"pending": pending, "reviews": judgements, "reviewed_questions": len(reviewed)})
    clinical.route("**/comparison-questions/queue", load_queue)
    compare.get_by_text("评审这条建议", exact=True).first.click()
    appraisal = compare.locator("[data-appraise]").first
    appraisal.locator("[name=verdict]").select_option("answered")
    appraisal.locator("[name=basis]").fill("Synthetic report, table 1")
    appraisal.locator("[name=actor]").fill("Clinical reviewer")
    appraisal.locator("button[type=submit]").click()
    expect(appraisal).to_contain_text("已存入")
    compare.locator("[data-appraisal-history] summary").click()
    expect(compare.locator("[data-appraisal-history]")).to_contain_text("现有材料已回答")
    expect(compare.locator("[data-appraisal-history]")).to_contain_text("Synthetic report, table 1")
    handoff = bd.context.new_page()
    handoff.route("**/comparison-questions/queue", load_queue)
    handoff.route("**/comparison-questions/synthetic-run/reviews", save_review)
    handoff.goto(clinical.url)
    handoff.locator("[data-shared-compare] > summary").click()
    history = handoff.locator("[data-appraisal-history]")
    history.locator(":scope > summary").click()
    expect(history).to_contain_text("待评审 1 条 · 已评审 1 条")
    history.get_by_text("评审这条建议", exact=True).click()
    pending = history.locator("[data-appraise=NCT00000003]")
    pending.locator("[name=verdict]").select_option("investigate")
    pending.locator("[name=basis]").fill("Synthetic new evidence request p.2")
    pending.locator("[name=actor]").fill("Second reviewer")
    pending.locator("button[type=submit]").click()
    expect(history).to_contain_text("待评审 0 条 · 已评审 2 条")
    expect(history.locator("[data-adopt-appraisal]")).to_have_count(1)
    history.locator("[data-adopt-appraisal]").click()
    field = handoff.locator('form[data-candidate="1"] [name=decision_evidence]')
    note = field.input_value()
    assert "已有初步人体数据" in note and "Synthetic new evidence request p.2" in note and "Second reviewer" in note
    history.locator("[data-adopt-appraisal]").click()
    assert field.input_value() == note
    assert "Second reviewer" not in handoff.locator('form[data-candidate="0"] [name=decision_evidence]').input_value()
    reference = history.locator('[data-reviewed-question="review-NCT00000003"] a').get_attribute("href")
    assert reference in note
    handoff.goto(url + "/" + reference)
    expect(handoff.locator('[data-reviewed-question="review-NCT00000003"]')).to_be_focused()
    handoff.close()
    compare.locator('[data-question-id="NCT00000001"]').click()
    assert "Synthetic gateway 建议核查" in nomination.locator("[name=decision_evidence]").input_value()
    compare.locator('[data-compare-adopt="1"]').click()
    combined = clinical.locator('form[data-candidate="1"] [name=decision_evidence]').input_value()
    assert "中断原因" in combined and "已有初步人体数据" in combined
    expect(nomination.locator("[name=rationale]")).to_have_value(citation)
    shared_check.locator("summary").click()
    shared_check.locator("summary").click()
    cite_shared = shared_check.locator("[data-cite-shared]")
    cite_shared.click()
    cite_shared.click()
    frozen_rationale = nomination.locator("[name=rationale]").input_value()
    assert frozen_rationale.count("引用时尚缺 · PubMed") == 1 and citation in frozen_rationale
    measure = {"type": "PRIMARY", "title": "Synthetic endpoint", "timeFrame": "Week 12",
               "groups": [{"id": "G1", "title": "Test"}, {"id": "G2", "title": "Control"}],
               "denoms": [{"units": "Participants", "counts": [{"groupId": "G1", "value": "33"}]}],
               "analyses": [{"groupIds": ["G1", "G2"], "paramType": "LS Mean Difference",
                             "paramValue": "-0.18", "ciPctValue": "90", "ciLowerLimit": "-1.33",
                             "ciUpperLimit": "0.97"}]}
    clinical.route("**/api/research/trials/*/results", lambda route: route.fulfill(json={
        "id": record["id"], "updated": "2026-06-15", "has_results": True, "outcomes": [measure], "safety": {}}))
    clinical.locator("[data-load-results]").click()
    clinical.locator("[data-cite-analysis]").click()
    clinical.locator("[data-cite-analysis]").click()
    cited = nomination.locator("[name=counterargument]").input_value()
    assert cited.count("LS Mean Difference") == 1
    for term in ["Synthetic counterargument", "Week 12", "G2 · Control", "置信水平（%）：90", "区间下限：-1.33",
                 "区间上限：0.97", "33 · Participants", "NCT00000001?tab=results"]:
        assert term in cited, term
    def rights_disclosure(route):
        from urllib.parse import parse_qs, urlsplit
        query = parse_qs(urlsplit(route.request.url).query)
        assert query["asset"] == ["Synthetic asset"]
        if "region" not in query:
            field = "source_record" if "source_record" in query else "related_sec_record"
            assert query[field] == ["0000000001-24-000001"]
            item = {"field": field, "value": "Synthetic regional terms", "region": "Wider region",
                    "record": query[field][0], "source_date": "2026-11-01", "url": "https://www.sec.gov/"}
            route.fulfill(json={"total": 1, "items": [item]})
            return
        assert query["region"] == ["Synthetic territory"]
        assert query["kind"] == ["reviewed"] and query["exact_asset"] == ["true"]
        route.fulfill(json={"total": 1, "items": [{
            "asset": "Synthetic asset", "region": "Synthetic territory", "source_date": "2026-11-01",
            "field": "License scope", "value": "Synthetic grant", "record": "Synthetic filing",
            "url": "https://www.sec.gov/", "id": "synthetic-event", "related_sec_record": "0000000001-24-000001"
        }]})

    clinical.route("**/api/public-events?**", rights_disclosure)
    nomination.get_by_text("核查目标地区的公开权益披露").click()
    nomination.locator("[data-rights-region]").fill("Synthetic territory")
    source_calls = []
    def evidence_search(route):
        source = route.request.post_data_json["source"]
        source_calls.append(source)
        if source == "pubmed" and source_calls.count("pubmed") == 1:
            route.fulfill(status=503, json={"detail": "temporary source failure"})
            return
        items = [{"id": record["id"], "detail": "Synthetic status", "has_results": True}] if source == "trials" else []
        if source == "pubmed" and route.request.post_data_json["query"] == "Synthetic asset":
            items = [{"id": "12345", "title": "Synthetic related study", "registered_trials": ["NCT00000002"]}]
        route.fulfill(json={"items": items, "total": len(items)})
    clinical.route("**/api/research/search", evidence_search)
    clinical.locator("[data-check-trial]").first.click()
    check = clinical.locator("[data-check-trial] + div").first
    expect(check).to_contain_text("PubMed 读取失败")
    expect(check).to_contain_text("登记结果 · 1 项终点记录")
    received = check.get_by_text("试验登记取回于", exact=False).inner_text()
    check.locator("[data-save-check]").click()
    expect(check).to_contain_text("已保存")
    resumed = clinical.context.new_page()
    resumed.route("**/api/research/search", evidence_search)
    resumed.goto(clinical.url)
    resumed_check = resumed.locator("[data-check-trial] + div").first
    resumed_check.locator("[data-resume-check]").click()
    expect(resumed_check).to_contain_text("PubMed 命中 0 条")
    expect(resumed_check).to_contain_text(received)
    resumed.reload()
    expect(resumed.locator("[data-check-trial]").first).to_be_visible()
    expect(resumed.locator("[data-resume-check]")).to_have_count(0)
    resumed.close()
    assert source_calls.count("trials") == 1 and source_calls.count("pubmed") == 2
    nomination.locator("[data-check-candidate]").click()
    summary = nomination.locator("[data-candidate-check]")
    expect(summary).to_contain_text("目标地区命中 1 条")
    expect(summary).to_contain_text("登记结果 · 1 项终点记录")
    expect(summary).to_contain_text("PubMed 命中 0 条")
    summary.locator("[data-search-asset-papers]").click()
    expect(summary.locator("[data-asset-papers]")).to_contain_text("命中 1 条")
    expect(summary.locator("[data-asset-papers] a").first).to_have_attribute("href", "https://pubmed.ncbi.nlm.nih.gov/12345/")
    expect(summary.get_by_role("link", name="NCT00000002")).to_have_attribute("href", "https://clinicaltrials.gov/study/NCT00000002")
    nomination.locator("[data-filing-history] summary").click()
    expect(nomination.locator("[data-filing-history] li")).to_have_count(2)
    expect(nomination.locator("[data-filing-history] li").first).to_contain_text("Wider region")
    nomination.get_by_text("引用到已公开条款").click()
    expect(nomination.locator("[name=public_reference]")).to_have_value(
        "2026-11-01 · SEC Synthetic filing · https://www.sec.gov/ · 归档 synthetic-event")
    assert "Synthetic grant" in nomination.locator("[name=public_terms]").input_value()
    assert nomination.locator("[name=confirmed_terms]").input_value() == ""
    nomination.locator("button[type=submit]").click()
    expect(clinical.get_by_text("机会来源与入选理由")).to_be_visible()
    project_url = clinical.url
    shared_receipts["pubmed"] = {"at": "2026-11-30T01:00:00Z", "value": {"items": [], "total": 0}}
    clinical.get_by_role("link", name="打开提名引用的项目核查记录").click()
    expect(clinical.locator("[data-shared-check]").first).to_contain_text("PubMed 命中 0 条")
    clinical.goto(project_url)
    expect(clinical.get_by_text("机会来源与入选理由")).to_be_visible()
    from urllib.parse import parse_qs, urlsplit
    asset_project = parse_qs(urlsplit(project_url).fragment.split("?", 1)[1])["project"][0]
    fixture = Path(__file__).resolve().parents[1] / "data/sample_package/Clinical_Study_Report_v1.0.pdf"
    upload = clinical.request.post(f"{url}/api/projects/{asset_project}/documents?parse=false",
                                   multipart={"files": {"name": fixture.name, "mimeType": "application/pdf",
                                                        "buffer": fixture.read_bytes()}})
    assert upload.ok, upload.text()
    clinical.reload()

    progress = clinical.locator("#decision-next")
    expect(progress).to_contain_text("Synthetic counterargument")
    expect(progress).to_contain_text("Synthetic rights_unknown")
    progress.locator("[data-next=rights]").click()
    expect(clinical.locator("#nomination-questions + div a").first).to_be_visible()
    plans_url = f"{url}/api/projects/{asset_project}/validation-plans"
    overview = clinical.request.get(plans_url).json()
    rights = overview["nomination_followups"]["nomination:rights"]
    followup_url = f"{url}/api/projects/{asset_project}/followup/{rights['question_id']}"
    for revision, action in enumerate([{"kind": "request", "note": "Synthetic rights request"},
                                      {"kind": "reply", "document_id": overview["documents"][0]["document_id"],
                                       "locator": "Schedule 2", "note": "Synthetic rights reply"}]):
        saved = clinical.request.post(followup_url, data={**action, "revision": revision, "actor": "BD"})
        assert saved.ok, saved.text()
    clinical.reload()
    rights_link = progress.get_by_role("link", name="权益核查 · 待内部复核")
    expect(rights_link).to_be_visible()
    expect(progress).to_contain_text("Schedule 2")
    expect(progress.get_by_role("link", name="首项验证资料 · 待发起资料请求")).to_be_visible()
    rights_link.click()
    expect(clinical.locator("#bd-question")).to_have_value(rights["question_id"])
    expect(clinical.get_by_text("Synthetic rights reply", exact=False).first).to_be_visible()
    clinical.goto(project_url)
    progress.locator("[data-next=plan]").click()
    plan = clinical.locator("[data-plan-editor]")
    expect(plan).to_contain_text("Synthetic reversal_condition")
    plan.locator("[name=reply_id]").select_option(index=1)
    plan.get_by_text("按资产成熟度拟定下一里程碑").click()
    plan.locator("[data-milestone]").select_option("early")
    plan.locator("[data-clinical-toggle]").check()
    for field in plan.locator("[data-clinical-fields] input").all():
        field.fill("Synthetic " + field.get_attribute("name"))
    plan.locator("[data-joint-toggle]").check()
    plan.locator("[name=joint_status]").select_option("proposed")
    for role in plan.locator("[data-joint-fields] input").all():
        role.fill("Synthetic " + role.get_attribute("name"))
    plan.locator("[name=cash_amount]").fill("1200.50")
    fill_textareas(plan)
    economics = plan.locator("[data-economics]")
    economics.locator("summary").click()
    for selector, value in (("unit", "人民币万元"), ("asof", "2026-11-28"),
                            ("basis", "Synthetic valuation"), ("expense", "80")):
        economics.locator(f"[data-{selector}]").fill(value)
    for row, (prob, value) in zip(economics.locator("[data-scenario]").all(),
                                  [("40", "600"), ("60", "-300"), ("1", "0")]):
        row.locator("[data-prob]").fill(prob)
        row.locator("[data-value]").fill(value)
    economics.locator("[data-calculate]").click()
    expect(economics.locator("[data-adopt]")).to_be_disabled()
    economics.locator("[data-prob]").last.fill("0")
    economics.locator("[data-calculate]").click()
    expect(economics.locator("[data-estimate]")).to_contain_text("验证总成本上限：180")
    economics.locator("[data-compare]").check()
    economics.locator("[data-terms]").fill("Synthetic milestone terms")
    economics.locator("[data-calculate]").click()
    expect(economics.locator("[data-adopt]")).to_be_disabled()
    for field, value in zip(economics.locator("[data-alt-value]").all(), ["100", "50", "0"]):
        field.fill(value)
    economics.locator("[data-calculate]").click()
    expect(economics.locator("[data-estimate]")).to_contain_text("当前最优：70")
    expect(economics.locator("[data-estimate]")).to_contain_text("验证总成本上限：200")
    economics.locator("[data-adopt]").click()
    plan.locator("[name=actor]").fill("Clinical lead")
    with clinical.expect_response(lambda r: r.url == plans_url and r.request.method == "POST", timeout=4000) as freeze:
        plan.locator("button[type=submit]").click()
    assert freeze.value.ok, freeze.value.text()
    clinical.get_by_text("版本 1 · Clinical lead", exact=False).click()
    clinical.get_by_text("登记本版观察结果").click()
    result = clinical.locator("[data-result-plan]")
    result.locator("[name=document_id]").select_option(index=1)
    result.locator("[name=cash_amount]").fill("1175.25")
    result.locator("[name=cash_reference]").fill("Synthetic invoice v1")
    result.locator("[name=comparison_alignment]").select_option("different")
    fill_textareas(result)
    result.locator("[name=actor]").fill("Clinical lead")
    result.locator("[name=data_cutoff]").fill("2026-11-28")
    result.locator("[name=outcome]").select_option("inconclusive")
    result.locator("button[type=submit]").click()
    expect(clinical.locator("[data-result-list]")).to_contain_text("待独立复核")

    followup = clinical.locator("[data-comparison-question]")
    followup.click()
    link = clinical.locator("[data-comparison-question] + p a")
    expect(link).to_contain_text("Synthetic clinical_endpoint")
    question_url = link.get_attribute("href")
    with clinical.expect_response(lambda response: response.url.endswith("/comparison-question")):
        followup.click()
    expect(link).to_have_attribute("href", question_url)
    clarification_url = f"{url}/api/projects/{asset_project}/followup/{question_url.split('question=')[1]}"
    for revision, action in enumerate([{"kind": "request", "note": "Clarify denominator"},
                                      {"kind": "reply", "document_id": overview["documents"][0]["document_id"],
                                       "locator": "Table C2", "note": "Synthetic denominator clarification"}]):
        saved = clinical.request.post(clarification_url, data={**action, "revision": revision, "actor": "BD"})
        assert saved.ok, saved.text()
    bd.goto(project_url)
    bd.locator("#validation-plan summary").first.click()
    bd.get_by_text("版本 1 · Clinical lead", exact=False).click()
    bd.get_by_text("登记独立复核意见").click()
    review = bd.locator("[data-review-result]")
    result_id = review.get_attribute("data-review-result")
    saved_rights = clinical.request.get(plans_url).json()["nomination_followups"]["nomination:rights"]
    rejected = bd.request.post(f"{url}/api/projects/{asset_project}/validation-results/{result_id}/reviews",
                               data={"comparison_reply_id": saved_rights["latest_reply_id"], "assessment": "insufficient",
                                     "reference": "Foreign to this comparison", "reasoning": "Check scope", "actor": "BD"})
    assert rejected.status == 422
    review.locator("[name=comparison_reply_id]").select_option(index=1)
    review.locator("[name=assessment]").select_option("insufficient")
    review.locator("[name=reference]").fill("Synthetic source p.4")
    review.locator("[name=reasoning]").fill("Synthetic missing denominator")
    review.locator("[name=actor]").fill("Independent reviewer")
    review.locator("button[type=submit]").click()
    expect(bd.locator("[data-review-list]")).to_contain_text("依据不足")
    later_reply = bd.request.post(clarification_url, data={"kind": "reply", "revision": 2, "actor": "BD",
        "document_id": overview["documents"][0]["document_id"], "locator": "Table C3", "note": "Later clarification"})
    assert later_reply.ok, later_reply.text()

    clinical.reload()
    clinical.locator("#decision-next [data-next=decision]").click()
    decision = clinical.locator("[data-decision-editor]")
    expect(decision).to_contain_text("Synthetic reversal_condition")
    expect(decision.locator("[data-clarification-update]")).to_contain_text("Table C3")
    decision.locator("[name=priority_outcome]").select_option("uncertain")
    decision.locator("[name=action]").select_option("verify")
    for field in decision.locator("input,textarea").all():
        field.fill("Synthetic " + field.get_attribute("name"))
    decision.locator("button[type=submit]").click()
    expect(clinical.get_by_text("决定 v1 · 补充验证", exact=False)).to_be_visible()
    amendment = clinical.request.post(followup_url, data={
        "kind": "reply", "revision": 2, "actor": "BD", "document_id": overview["documents"][0]["document_id"],
        "locator": "Schedule 3", "note": "Synthetic amendment: territorial consent required"})
    assert amendment.ok, amendment.text()
    clinical.reload()
    change = progress.locator("[data-reply-change]")
    change.locator("summary").click()
    for expected in ("Schedule 2", "Schedule 3", "territorial consent required", "沿用该方案的签决 · v1"):
        expect(change).to_contain_text(expected)
    change.locator("[data-next=version]").click()
    expect(clinical.locator("[data-plan-version]")).to_contain_text("Schedule 2")
    clinical.locator("#decision-next > [data-next=decision]").click()
    clinical.get_by_text("决定 v1 · 补充验证", exact=False).click()
    signed_update = clinical.locator("[data-signed-decision] [data-clarification-update]")
    expect(signed_update).to_contain_text("Later clarification")
    expect(signed_update.get_by_role("link")).to_have_attribute("href", question_url)
    disclosure = clinical.locator("[data-partner-statements]")
    disclosure.locator("summary").click()
    statement = disclosure.locator("form")
    for key, value in {"recipient": "Synthetic partner", "wording": "Synthetic approved wording",
                       "scope": "Partner diligence under NDA", "locator": "Table 4",
                       "permission_reference": "Synthetic written permission v2 p.2", "actor": "BD lead"}.items():
        statement.locator(f"[name={key}]").fill(value)
    with clinical.expect_request("**/partner-statements") as submitted:
        statement.locator("button[type=submit]").click()
    expect(disclosure.locator("[data-statement-list]")).to_contain_text("Synthetic approved wording")
    assert bd.request.post(submitted.value.url, data=submitted.value.post_data_json).ok
    saved_statements = bd.request.get(plans_url).json()["partner_statements"]
    assert len(saved_statements) == 1
    assert saved_statements[0]["after"]["source_document"]["filename"] == fixture.name
    assert saved_statements[0]["after"]["permission_reference"] == "Synthetic written permission v2 p.2"
    for key, value in {"recipient": "Second partner", "wording": "Second confidential wording",
                       "scope": "Second scope", "locator": "Table 9", "permission_reference": "Private NDA", "actor": "BD lead"}.items():
        statement.locator(f"[name={key}]").fill(value)
    statement.locator("button[type=submit]").click()
    expect(disclosure.locator("[data-statement-list]")).to_contain_text("Second confidential wording")
    disclosure.locator("[data-draft-recipient]").select_option("Synthetic partner")
    choices = disclosure.locator("[data-draft-selection]")
    expect(choices.locator("input")).to_have_count(1)
    choices.locator("input").check()
    with clinical.expect_download() as partner_file:
        choices.locator("button").click()
    assert partner_file.value.path().read_text().splitlines() == [
        "合作沟通审阅稿", "接收方：Synthetic partner", "", "Synthetic approved wording", "用途与限制：Partner diligence under NDA"]
    with clinical.expect_download() as download:
        clinical.get_by_text("下载本版内部评审记录").click()
    report = download.value.path().read_text(encoding="utf-8")
    assert "Table C3" not in report and "Later clarification" not in report
    assert "Schedule 3" not in report and "territorial consent required" not in report
    for section in ("核对的临床澄清答复", "Table C2", "Synthetic denominator clarification", "实际结果与预定比较：与预定比较有差异", "目标人群与分析集：Synthetic clinical_population", "预定门槛、方向及不确定性处理：Synthetic clinical_decision_rule", "联合开发条款状态：我方拟议", "费用分担与超支审批：Synthetic joint_cost_share", "条款依据、版本和位置：Synthetic joint_reference", "实际减冻结预算：-25.25 CNY", "费用凭据：Synthetic invoice v1", "冻结现金预算：1200.50 CNY", "验证后的候选排序：证据仍不足以排序", "排序判断依据：Synthetic priority_basis", "会改变优先级的证据：Synthetic reversal_condition", "暂缓候选的试验编号：NCT00000003", "Schedule 2", frozen_rationale, "药物资产：Synthetic asset", "拟取得权益：Synthetic rights_needed",
                    "提名时的反对理由：Synthetic counterargument", "公开披露依据：2026-11-01", "冻结方案 v1", "结果引用文件："+fixture.name, "Synthetic missing denominator", "Synthetic signed_reference",
                    "验证对应里程碑：早期人体 · 剂量与人群选择", "相对当前最优的净增益：120", "Synthetic milestone terms", "决定后：Synthetic after_next_milestone"):
        assert section in report, section

    revision = fixture.parents[1] / "sample_package_v2/Clinical_Study_Report_v2.0.pdf"
    upload = clinical.request.post(f"{url}/api/projects/{asset_project}/documents?parse=false",
                                   multipart={"files": {"name": revision.name, "mimeType": "application/pdf",
                                                        "buffer": revision.read_bytes()}})
    assert upload.ok, upload.text()
    clinical.reload()
    clinical.get_by_text("查看引用资料的后续版本").click()
    receipt = clinical.locator("[data-result-record]")
    for name, expected in [("回执引用原件", fixture), (revision.name, revision)]:
        link = receipt.get_by_role("link", name=name)
        expect(link).to_be_visible()
        assert clinical.request.get(url + link.get_attribute("href")).body() == expected.read_bytes()
    assert revision.name not in report
    bd.reload()
    bd.get_by_text("查看引用资料的后续版本").click()
    bd.get_by_text("登记独立复核意见").click()
    review.locator("[name=revision_id]").select_option(index=1)
    review.locator("[name=assessment]").select_option("agree")
    review.locator("[name=reference]").fill("Synthetic revision p.3")
    review.locator("[name=reasoning]").fill("Reviewed updated denominator")
    review.locator("[name=actor]").fill("Independent reviewer")
    review.locator("button[type=submit]").click()
    expect(bd.locator("[data-review-list]")).to_contain_text(revision.name)
    expect(bd.get_by_text("查看引用资料的后续版本")).to_have_count(0)
    expect(bd.get_by_text("已登记决定后有新增复核意见")).to_be_visible()

    # A later signed decision can redirect the team to the named alternative.
    history = bd.request.get(plans_url).json()
    first = history["decisions"][0]
    fields = first["after"]
    result_id = first["entity_id"]
    switch = {key: fields[key] for key in ("signer", "signed_reference", "reason", "action", "updated")}
    switch.update(actor="BD lead", previous=fields["updated"], expected_version=1,
                  priority={"outcome": "switch", "basis": "Synthetic signed reason for switching"},
                  review_ids=[r["event_id"] for r in history["reviews"] if r["entity_id"] == result_id])
    base = f"{url}/api/projects/{asset_project}"
    assert bd.request.get(f"{base}/decisions/{first['event_id']}/alternative").status == 409
    signed = bd.request.post(f"{base}/validation-results/{result_id}/decisions", data=switch)
    assert signed.ok, signed.text()
    bd.reload()
    bd.get_by_role("button", name="查看决定记录").click()
    bd.get_by_text("决定 v2 · 补充验证", exact=False).click()
    bd.get_by_role("link", name="按此决定打开备选资产尽调草稿").click()
    next_asset = bd.locator('form[data-candidate="1"]')
    expect(next_asset.locator("[name=asset]")).to_have_value("Synthetic alternative_asset")
    assert signed.json()["event_id"] in next_asset.locator("[name=rationale]").input_value()
    for key in ("counterargument", "decision_evidence", "rights_needed", "rights_unknown"):
        next_asset.locator(f"[name={key}]").fill("Alternate " + key)
    with bd.expect_request("**/api/discovery/projects") as submission:
        next_asset.locator("button[type=submit]").click()
    payload = submission.value.post_data_json
    expect(bd.get_by_text("机会来源与入选理由")).to_be_visible()
    next_project = parse_qs(urlsplit(bd.url).fragment.split("?", 1)[1])["project"][0]
    assert next_project != asset_project
    alternate_snapshot = bd.request.get(f"{url}/api/projects/{next_project}/screening-snapshot").json()
    assert alternate_snapshot["id"] == fields["asset_context"]["snapshot_id"] and alternate_snapshot["more_available"]
    link = bd.get_by_role("link", name="回看来源签决 v2")
    link.click()
    expect(bd.locator(f'[data-signed-decision="{signed.json()["event_id"]}"]')).to_have_attribute("open", "")
    mismatch = bd.request.post(url + "/api/discovery/projects", data={**payload, "asset": "Unrelated drug"})
    assert mismatch.status == 409
    switch.update(expected_version=2, priority={"outcome": "hold_both", "basis": "New signed instruction"})
    superseding = bd.request.post(f"{base}/validation-results/{result_id}/decisions", data=switch)
    assert superseding.ok, superseding.text()
    assert bd.request.post(url + "/api/discovery/projects", data=payload).status == 409

    bd.goto(url + "/#/projects")
    bd.locator('[data-action="toggle-create-project"]').first.click()
    direct = bd.locator('[data-form="create-project"]')
    direct.locator("summary").click()
    for key, value in {"name": "Synthetic partner intake", "asset_name": "Synthetic preclinical asset",
                       "indication": "Synthetic indication", "phase": "临床前", "source_reference": "Partner deck v2 p.4",
                       "rationale": "Review preclinical package", "counterargument": "Exposure evidence incomplete",
                       "decision_evidence": "Independent review of exposure data", "rights_needed": "Regional development",
                       "rights_unknown": "Sublicensing unknown"}.items():
        direct.locator(f"[name={key}]").fill(value)
    with bd.expect_request("**/api/projects") as intake:
        direct.locator("button[type=submit]").click()
    expect(bd.get_by_text("合作资产来源与入选理由")).to_be_visible()
    expect(bd.get_by_text("项目内来源 · Partner deck v2 p.4")).to_be_visible()
    partner_id = parse_qs(urlsplit(bd.url).fragment.split("?", 1)[1])["project"][0]
    repeated = bd.request.post(url+"/api/projects", data=intake.value.post_data_json)
    assert repeated.ok and repeated.json()["project"]["project_id"] == partner_id
    bd.locator("#rights-route").select_option("reversion")
    bd.locator("#supply-route").select_option("tech_transfer")
    bd.locator("#nomination-questions").click()
    expect(bd.locator("#nomination-questions + div")).to_contain_text("回转后保留的再许可")
    expect(bd.locator("#nomination-questions + div")).to_contain_text("停止供货的触发条件")
    expect(bd.locator("#nomination-questions + div")).to_contain_text("Synthetic preclinical asset")
    questions = bd.request.post(f"{url}/api/projects/{partner_id}/nomination-questions").json()["questions"]
    translational = next(q for q in questions if q["owner"] == "Translational Research")
    assert "候选提名" in translational["question"]
    assert any("可开发性" in doc for doc in translational["required_documents"])
    expect(bd.locator("#nomination-questions + div")).to_contain_text("不一致或缺失的发现")
    bd.locator("#decision-next [data-next=plan]").click()
    expect(bd.locator("[data-plan-editor]")).to_contain_text("临床前 · 候选提名")
    expect(bd.locator("[data-plan-editor] [name=materials]")).to_have_value("Independent review of exposure data")
    partner_plan = bd.locator("[data-plan-editor]")
    partner_plan.get_by_text("按资产成熟度拟定下一里程碑").click()
    partner_plan.locator("[data-milestone]").select_option("preclinical")
    fill_textareas(partner_plan)
    partner_plan.locator("[name=actor]").fill("Translational lead")
    partner_plan.locator("button[type=submit]").click()
    bd.get_by_text("版本 1 · Translational lead", exact=False).click()
    bd.get_by_text("登记本版观察结果").click()
    partner_result = bd.locator("[data-result-plan]")
    fill_textareas(partner_result)
    partner_result.locator("[name=actor]").fill("Translational lead")
    partner_result.locator("[name=data_cutoff]").fill("2026-11-28")
    partner_result.locator("[name=outcome]").select_option("favorable")
    partner_result.locator("button[type=submit]").click()
    bd.get_by_text("登记独立复核意见").click()
    partner_review = bd.locator("[data-review-result]")
    fill_textareas(partner_review)
    partner_review.locator("[name=assessment]").select_option("agree")
    partner_review.locator("[name=actor]").fill("Independent reviewer")
    partner_review.locator("button[type=submit]").click()
    bd.locator("#decision-next [data-next=decision]").click()
    signed = bd.locator("[data-decision-editor]")
    signed.locator("[name=action]").select_option("nominate")
    for field in signed.locator("input,textarea").all():
        field.fill("Synthetic " + field.get_attribute("name"))
    signed.locator("[name=nominated_candidate]").fill("Candidate TEST-01")
    signed.locator("button[type=submit]").click()
    bd.get_by_text("决定 v1 · 批准候选提名", exact=False).click()
    with bd.expect_download() as nominated_report:
        bd.get_by_text("下载本版内部评审记录").click()
    nomination_text = nominated_report.value.path().read_text(encoding="utf-8")
    assert "获批候选物标识：Candidate TEST-01" in nomination_text
    assert "验证对应里程碑：临床前 · 候选提名" in nomination_text



def fill_textareas(form):
    for field in form.locator("textarea").all():
        field.fill("Synthetic " + field.get_attribute("name"))


if __name__ == "__main__":
    with pilot_server() as base, sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel=os.getenv("HIJENNY_TEST_BROWSER") or None)
        try:
            replay(base, browser)
        finally:
            browser.close()
    print("PASS: shared candidate, nomination, frozen plan, result, review, decision and downloaded report")
