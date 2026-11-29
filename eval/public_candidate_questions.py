"""Exercise the deployed candidate-question endpoint with two frozen public NSCLC records."""
import argparse
import json
from datetime import datetime, timezone
from pathlib import Path
from time import monotonic
from urllib.error import HTTPError
from urllib.request import Request, urlopen


ARCHIVE = Path(__file__).resolve().parents[1] / "data/public/events/2026-11.jsonl"
TRIALS = ("NCT05899608", "NCT02296125")
FIELDS = ("登记研究疾病", "方案登记主要终点", "登记状态")


def public_case():
    rows = [json.loads(line) for line in ARCHIVE.read_text().splitlines()]
    candidates = []
    evidence = {}
    for nct in TRIALS:
        excerpts = []
        for field in FIELDS:
            entry = next(row for row in rows if row["source"] == "ClinicalTrials.gov"
                         and row["record"] == nct and row["field"] == field and row["kind"] == "baseline")
            excerpts.append(entry["value"])
            evidence[nct, entry["value"]] = {"event": entry["id"], "source_date": entry["source_date"],
                                             "field": field, "url": entry["url"]}
        candidates.append({"nct": nct, "excerpts": excerpts})
    return candidates, evidence


def evaluate(base):
    candidates, evidence = public_case()
    request = Request(base.rstrip("/") + "/api/discovery/comparison-questions",
                      data=json.dumps({"candidates": candidates}).encode(),
                      headers={"Content-Type": "application/json"})
    started = monotonic()
    try:
        with urlopen(request, timeout=150) as response:
            answer = json.load(response)
    except HTTPError as error:
        return {"status": "endpoint_unavailable", "http": error.code, "detail": error.read().decode(),
                "trials": list(TRIALS)}, 2
    questions = answer["questions"]
    if len(questions) != len(TRIALS) or {q["nct"] for q in questions} != set(TRIALS):
        raise ValueError("Response must identify both distinct trials")
    for question in questions:
        question["archive_source"] = evidence[question["nct"], question["quote"]]
        if question.get("endpoint_quote"):
            question["endpoint_archive_source"] = evidence[question["nct"], question["endpoint_quote"]]
        if not question["question"].strip():
            raise ValueError("Empty diligence question")
    return {"status": "citations_verified", "clinical_review": "pending",
            "checked_at": datetime.now(timezone.utc).isoformat(),
            "elapsed_seconds": round(monotonic() - started, 2), **answer}, 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("base_url", help="HiJenny API base URL")
    report, code = evaluate(parser.parse_args().base_url)
    print(json.dumps(report, ensure_ascii=False, indent=2))
    raise SystemExit(code)
