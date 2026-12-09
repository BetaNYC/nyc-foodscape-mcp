"""Harvest the NYC Foodscape Navigator into one SQLite file per refresh.

The NYC Mayor's Office of Food Policy (MOFP) publishes the NYC Foodscape Navigator as a
Power BI "Publish to web" report. Every visitor's browser reads the data through three
public calls with the report's own resource key; this script makes the same calls.

  1. GET  modelsAndExploration  layout, every visual, and the model's LastRefreshTime.
     If LastRefreshTime matches the newest earlier run, stop (unless --force).
  2. POST conceptualschema      every table and column. Compared with the newest earlier
     run's schema; any drift stops the run (exit 3) unless --accept-drift.
  3. POST querydata             for every table: non-null count per column, the measures,
     then every row at finest grain (all columns, plus a row-count measure so identical
     rows are not collapsed), paged 30,000 at a time with restart tokens.
     Then each visual's own query, as the dashboard draws it on load.

Method and manners follow the BetaNYC runbook "Probing and archiving a Power BI Publish
to web dashboard": one request at a time, at least 2 s apart, a descriptive User-Agent,
slow backoff on 429/5xx, resume rather than restart, stop on any login or bot check.

decode(), body_for() and the per-table pull are ported from BetaNYC's pbi_archive.py and
nypd_fetch.py (the NYPD Power BI archive, 2026-11-22), which were checked row for row
against the dashboards' own counts.

Python 3.9+ stdlib only. Run with `python3 -I`.

Usage:
  python3 -I harvester/harvest.py --out ~/Data/nyc-foodscape [--force] [--accept-drift]
                                  [--check-only] [--date YYYY-MM-DD]
Exit codes: 0 done or unchanged; 2 changed (with --check-only); 3 schema drift;
            4 blocked (login, CAPTCHA, 401/403); 5 finished with table or visual failures.
"""
import argparse
import csv
import gzip
import hashlib
import json
import re
import sqlite3
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlsplit

HARVESTER_VERSION = "0.1.0"
DASHBOARD_URL = ("https://app.powerbi.com/view?r=eyJrIjoiYTExZDk3YTQtODlmNy00YzkyLWJjNWUtMzhjYmZjZjJhNGMzIiwidCI6"
                 "IjZmNjBmMGIzLTVmMDYtNGUwOS05NzE1LTk4OWRiYThjYzdkOCIsImMiOjN9")
RESOURCE_KEY = "a11d97a4-89f7-4c92-bc5e-38cbfcf2a4c3"  # the public key in the link's r= parameter
API = "https://wabi-us-north-central-j-primary-api.analysis.windows.net/public/reports"
UA = "nyc-foodscape-mcp-harvester/0.1 (BetaNYC; +https://github.com/BetaNYC/nyc-foodscape-mcp)"
GAP = 2.5
PAGE = 30000
MAX_PAGES = 200
BLOCK_WORDS = (b"captcha", b"are you a robot", b"verify you are human", b"cf-challenge", b"access denied")
MANIFEST_FIELDS = ["url", "body", "file", "status", "rows", "bytes", "sha256", "fetched_at", "note"]
AUTO_TABLES = ("DateTableTemplate", "LocalDateTable")
REPO = Path(__file__).resolve().parent.parent


class Blocked(Exception):
    """A login, CAPTCHA or bot check showed up. Stop."""


# --------------------------------------------------------------------------- fetching

class Fetcher:
    def __init__(self, gap=GAP, retries=6, timeout=300):
        self.gap, self.retries, self.timeout = gap, retries, timeout
        self.last = {}
        self.count = 0

    def fetch(self, url, data=None, headers=None, method=None):
        host = urlsplit(url).hostname
        hdrs = {"User-Agent": UA, "Accept-Encoding": "gzip"}
        hdrs.update(headers or {})
        delay = 30
        for attempt in range(self.retries):
            wait = self.last.get(host, 0.0) + self.gap - time.monotonic()
            if wait > 0:
                time.sleep(wait)
            req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as r:
                    status, body = r.status, r.read()
                    if r.headers.get("Content-Encoding") == "gzip":
                        body = gzip.decompress(body)
                self.last[host] = time.monotonic()
                self.count += 1
                if any(w in body[:4000].lower() for w in BLOCK_WORDS):
                    raise Blocked(f"{url}: response looks like a bot check")
                return status, body
            except urllib.error.HTTPError as e:
                self.last[host] = time.monotonic()
                self.count += 1
                if e.code in (401, 403, 407):
                    raise Blocked(f"{url}: HTTP {e.code}")
                if e.code == 429 or e.code >= 500:
                    ra = e.headers.get("Retry-After")
                    sleep = max(delay, int(ra)) if ra and ra.isdigit() else delay
                    log(f"  HTTP {e.code}; waiting {sleep}s (try {attempt + 1})")
                    time.sleep(sleep)
                    delay = min(delay * 2, 600)
                    continue
                return e.code, e.read()
            except (urllib.error.URLError, TimeoutError, ConnectionError, OSError) as e:
                self.last[host] = time.monotonic()
                log(f"  network error: {e}; waiting {delay}s (try {attempt + 1})")
                time.sleep(delay)
                delay = min(delay * 2, 600)
        raise RuntimeError(f"gave up after {self.retries} tries: {url}")


def log(msg):
    print(msg, flush=True)


def now_iso():
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def save_gz(path, body):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".part")
    with gzip.open(tmp, "wb") as f:
        f.write(body)
    tmp.replace(path)


def load_gz_json(path):
    with gzip.open(path, "rb") as f:
        return json.load(f)


class Manifest:
    """manifest.csv in a run folder, one row per request. A key with status 200 and its file is done."""

    def __init__(self, path):
        self.path = path
        self.rows = {}
        if path.exists():
            for r in csv.DictReader(path.open()):
                self.rows[r["body"] or r["url"]] = r
        new = not path.exists()
        self.f = path.open("a", newline="")
        self.w = csv.DictWriter(self.f, fieldnames=MANIFEST_FIELDS)
        if new:
            self.w.writeheader()
            self.f.flush()

    def done(self, key, base):
        r = self.rows.get(key)
        return bool(r and r["status"] == "200" and r["file"] and (base / r["file"]).exists())

    def add(self, url, body, file, status, rows, raw, note=""):
        r = {"url": url, "body": body, "file": file, "status": status, "rows": rows, "bytes": len(raw),
             "sha256": hashlib.sha256(raw).hexdigest(), "fetched_at": now_iso(), "note": note}
        self.rows[body or url] = r
        self.w.writerow(r)
        self.f.flush()


# --------------------------------------------------------------------------- query bodies and decode

def slug(s):
    return re.sub(r"[^A-Za-z0-9]+", "_", s).strip("_")


def col(prop, source="t"):
    return {"Column": {"Expression": {"SourceRef": {"Source": source}}, "Property": prop}}


def body_for(ids, frm, select, window=None, order=None, where=None):
    """A querydata body. Shape copied from requests the dashboards themselves send."""
    q = {"Version": 2, "From": frm, "Select": select}
    if where:
        q["Where"] = where
    if order:
        q["OrderBy"] = [{"Direction": 1, "Expression": order}]
    binding = {"Primary": {"Groupings": [{"Projections": list(range(len(select)))}]}, "Version": 1}
    if window is not None:
        binding["DataReduction"] = {"DataVolume": 3, "Primary": {"Window": window}}
    cmd = {"Commands": [{"SemanticQueryDataShapeCommand": {"Query": q, "Binding": binding, "ExecutionMetricsKind": 1}}]}
    return {"version": "1.0.0", "queries": [{"Query": cmd, "QueryId": "",
            "ApplicationContext": {"DatasetId": ids["datasetId"], "Sources": [{"ReportId": ids["reportId"]}]}}],
            "cancelQueries": [], "modelId": ids["modelId"]}


def decode(resp):
    """Flat DSR -> (column names in select order, rows, IsComplete, RestartToken, error).

    Ported unchanged in logic from pbi_archive.py. A row item carries its values in C,
    except that a bit set in R means "same as the row before" and a bit set in Ø means null.
    A value that is an int for a column with a DN (value dictionary) is an index into it.
    """
    res = resp["results"][0]["result"]
    if "data" not in res:
        return None, None, None, None, res
    data = res["data"]
    dsr = data.get("dsr", {})
    if "DataShapes" in dsr:
        return None, None, None, None, dsr["DataShapes"]
    sel = data["descriptor"]["Select"]
    ds = dsr["DS"][0]
    dicts = ds.get("ValueDicts", {})
    label = {s["Value"]: s["Name"] for s in sel}
    rows, names = [], None
    for ph in ds.get("PH", []):
        for _, items in ph.items():
            schema, prev = None, None
            for it in items:
                if "S" in it:
                    schema = it["S"]
                    names = [s["N"] for s in schema]
                    prev = [None] * len(schema)
                cols = it.get("C", [])
                rmask, nmask = it.get("R", 0), it.get("Ø", 0)
                row, ci = [], 0
                for i, s in enumerate(schema):
                    if rmask >> i & 1:
                        v = prev[i]
                    elif nmask >> i & 1:
                        v = None
                    elif "C" not in it and s["N"] in it:
                        v = it[s["N"]]
                        if "DN" in s and isinstance(v, int):
                            v = dicts[s["DN"]][v]
                    elif ci < len(cols):
                        v = cols[ci]
                        ci += 1
                        if "DN" in s and isinstance(v, int):
                            v = dicts[s["DN"]][v]
                    else:
                        v = None  # a blank measure: the item has its schema but no value
                    row.append(v)
                prev = row
                rows.append(row)
    order = [s["Value"] for s in sel]
    if names is None:
        return [label[v] for v in order], [], ds.get("IC"), ds.get("RT"), None
    idx = [names.index(v) if v in names else None for v in order]
    rows = [[r[i] if i is not None else None for i in idx] for r in rows]
    return [label[v] for v in order], rows, ds.get("IC"), ds.get("RT"), None


def iso(v):
    """Power BI sends date-times as epoch milliseconds."""
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        return (datetime(1970, 1, 1) + timedelta(milliseconds=v)).isoformat()
    return v


# --------------------------------------------------------------------------- visuals

def literal_text(expr):
    v = (((expr or {}).get("expr") or {}).get("Literal") or {}).get("Value")
    if isinstance(v, str) and len(v) >= 2 and v[0] == "'" and v[-1] == "'":
        return v[1:-1].replace("''", "'")
    return v


def visual_title(visual):
    for where in ("visualContainerObjects", "objects"):
        t = ((visual.get(where) or {}).get("title") or [{}])[0].get("properties", {})
        if t.get("text"):
            return literal_text(t["text"])
    g = ((visual.get("visualContainerObjects") or {}).get("general") or [{}])[0].get("properties", {})
    return literal_text(g.get("altText")) if g.get("altText") else None


def entities_in(o, acc=None):
    acc = set() if acc is None else acc
    if isinstance(o, dict):
        for k, v in o.items():
            if k == "Entity" and isinstance(v, str):
                acc.add(v)
            entities_in(v, acc)
    elif isinstance(o, list):
        for v in o:
            entities_in(v, acc)
    return acc


def rewrite_refs(o, alias_of, local=None):
    """Copy o, turning SourceRef {Entity: E} or {Source: s} (s from a filter's own From) into our alias."""
    if isinstance(o, dict):
        if "SourceRef" in o and len(o) == 1:
            ref = o["SourceRef"]
            ent = ref.get("Entity") or (local or {}).get(ref.get("Source"))
            return {"SourceRef": {"Source": alias_of(ent)}}
        return {k: rewrite_refs(v, alias_of, local) for k, v in o.items()}
    if isinstance(o, list):
        return [rewrite_refs(v, alias_of, local) for v in o]
    return o


def describe_condition(cond):
    """A short plain reading of an In filter, for the answer's 'filters applied' line."""
    try:
        inn = cond["In"]
        prop = inn["Expressions"][0]["Column"]["Property"]
        vals = [literal_text({"expr": v[0]}) for v in inn["Values"]]
        return f"{prop} in ({', '.join(str(v) for v in vals)})"
    except (KeyError, IndexError, TypeError):
        return json.dumps(cond)[:200]


def visual_query(ids, visual, filters):
    """Build one querydata body from a visual's queryState (PBIR layout), flat: every projection in one
    grouping, so a chart comes back as the table behind it. filters: list of SemanticQuery filters
    ({From, Where}) to apply. Returns (body, field labels, applied filter descriptions) or None."""
    qs = (visual.get("query") or {}).get("queryState") or {}
    projections = [p for role in qs.values() for p in role.get("projections", [])]
    if not projections:
        return None
    aliases = {}

    def alias_of(ent):
        if ent not in aliases:
            aliases[ent] = f"t{len(aliases)}"
        return aliases[ent]

    select, seen, notes = [], set(), []
    for p in projections:
        name = p.get("queryRef") or json.dumps(p["field"])[:80]
        if name in seen:
            continue
        seen.add(name)
        field = p["field"]
        if "GroupRef" in field and field["GroupRef"].get("GroupedColumns"):
            # A report-defined group (bins or a value grouping) is not a model field; querydata
            # rejects it on its own. Ask for the column it groups and say so.
            g = field["GroupRef"]
            field = g["GroupedColumns"][0]
            notes.append(f"{g.get('Property')} is shown as its underlying column "
                         f"{field.get('Column', {}).get('Property')}; the dashboard groups those values")
        select.append(dict(rewrite_refs(field, alias_of), Name=name))
    where, applied = [], []
    for f in filters:
        local = {x["Name"]: x["Entity"] for x in f.get("From", [])}
        for w in f.get("Where", []):
            where.append(rewrite_refs(w, alias_of, local))
            applied.append(describe_condition(w.get("Condition", {})))
    frm = [{"Name": a, "Entity": e, "Type": 0} for e, a in aliases.items()]
    return (body_for(ids, frm, select, window={"Count": PAGE}, where=where or None), [s["Name"] for s in select],
            applied, notes)


def page_visuals(doc):
    """Yield (page order, page content, visual container content) in page order."""
    order = doc["pages"]["pagesMetadata"]["content"]["pageOrder"]
    pages = {p["content"]["name"]: p for p in doc["pages"]["pages"]}
    for i, pid in enumerate(order):
        yield i, pages[pid]


def filters_for(page, vc):
    """Filters a visual is drawn with on load: its own filters, its page's, and the default selection of
    any slicer on the same page that shares a table with it."""
    out = []
    for cfg in (page["content"].get("filterConfig"), vc.get("filterConfig")):
        for f in (cfg or {}).get("filters", []):
            if f.get("filter"):
                out.append(f["filter"])
    mine = entities_in((vc.get("visual") or {}).get("query"))
    off = {(i["source"], i["target"]) for i in page["content"].get("visualInteractions", [])
           if i.get("type") == "NoFilter"}
    for other in page.get("visualContainers", []):
        o = other["content"]
        v = o.get("visual") or {}
        if v.get("visualType") not in ("slicer", "advancedSlicerVisual") or o is vc or (o.get("name"), vc.get("name")) in off:
            continue
        g = ((v.get("objects") or {}).get("general") or [{}])[0].get("properties", {})
        f = (g.get("filter") or {}).get("filter")
        if f and entities_in(f) & mine:
            out.append(f)
    # A filter whose From is a subquery (no plain Entity) is left out; the visual's row says so.
    return [f for f in out if all("Entity" in x for x in f.get("From", []))]


# --------------------------------------------------------------------------- the run

class Run:
    def __init__(self, root, date, force, accept_drift, check_only):
        self.root = Path(root).expanduser()
        self.dir = self.root / date
        self.dir.mkdir(parents=True, exist_ok=True)
        self.raw = self.dir / "raw"
        self.force, self.accept_drift, self.check_only = force, accept_drift, check_only
        self.f = Fetcher()
        self.man = Manifest(self.dir / "manifest.csv")
        self.failures = []
        self.started = time.monotonic()

    def headers(self, json_body):
        h = {"X-PowerBI-ResourceKey": RESOURCE_KEY, "Accept": "application/json",
             "Origin": "https://app.powerbi.com", "Referer": "https://app.powerbi.com/"}
        if json_body:
            h["Content-Type"] = "application/json;charset=UTF-8"
        return h

    def previous_runs(self):
        return sorted(p.parent for p in self.root.glob("*/refresh.json") if p.parent != self.dir)

    def get_json(self, url, file, body=None):
        """GET or POST once (no resume for the two cheap layout calls when checking for change)."""
        raw_body = json.dumps(body).encode() if body is not None else None
        status, raw = self.f.fetch(url, data=raw_body, headers=self.headers(body is not None),
                                   method="POST" if body is not None else "GET")
        save_gz(self.raw / file, raw)
        self.man.add(url, raw_body.decode() if raw_body else "", f"raw/{file}", status, "", raw)
        if status != 200:
            raise RuntimeError(f"{url}: HTTP {status}")
        return json.loads(raw)

    def query(self, file, body, label):
        """POST one querydata, reusing a saved 200 response. Returns parsed JSON or None."""
        key = json.dumps(body, sort_keys=True)
        out = self.raw / file
        if out.exists() and self.man.done(key, self.dir):
            return load_gz_json(out)
        raw_body = json.dumps(body).encode()
        status, raw = self.f.fetch(f"{API}/querydata?synchronous=true", data=raw_body,
                                   headers=self.headers(True), method="POST")
        save_gz(out, raw)
        resp = json.loads(raw) if status == 200 else None
        names, rows, _, _, err = decode(resp) if resp else (None, None, None, None, f"HTTP {status}")
        self.man.add(f"{API}/querydata?synchronous=true", key, f"raw/{file}", status,
                     "" if rows is None else len(rows), raw, "" if err is None else "ERROR " + json.dumps(err)[:300])
        log(f"    {label}: HTTP {status}, {'' if rows is None else len(rows)} rows{' ERROR' if err else ''}")
        return resp

    def run(self):
        log(f"nyc-foodscape harvest {HARVESTER_VERSION} -> {self.dir}")
        mae = self.get_json(f"{API}/{RESOURCE_KEY}/modelsAndExploration?preferReadOnlySession=true",
                            "modelsAndExploration.json.gz")
        model = mae["models"][0]
        report = mae["exploration"]["report"]
        ids = {"modelId": model["id"], "datasetId": model["dbName"], "reportId": report["objectId"]}
        refreshed = model.get("LastRefreshTime")
        log(f"model {model['id']} '{model.get('displayName')}' LastRefreshTime {refreshed}")
        prev = self.previous_runs()
        prev_meta = json.load(open(prev[-1] / "refresh.json")) if prev else None
        if prev_meta and prev_meta.get("last_refresh_time") == refreshed and not self.force:
            log(f"unchanged since run {prev[-1].name}; nothing to do")
            return 0
        if self.check_only:
            log("changed (or no earlier run); --check-only, so stopping here")
            return 2
        schema = self.get_json(f"{API}/conceptualschema", "conceptualschema.json.gz", {"modelIds": [model["id"]]})
        entities = [e for e in schema["schemas"][0]["schema"]["Entities"] if not e["Name"].startswith(AUTO_TABLES)]
        if prev:
            old = load_gz_json(prev[-1] / "raw" / "conceptualschema.json.gz")
            drift = schema_drift(old, schema)
            if drift:
                (self.dir / "schema-drift.txt").write_text("\n".join(drift) + "\n")
                log("SCHEMA DRIFT since " + prev[-1].name + ":\n  " + "\n  ".join(drift[:50]))
                if not self.accept_drift:
                    log("Stopping. Read schema-drift.txt, then re-run with --accept-drift if the tools still fit.")
                    return 3
        doc = json.loads(mae["exploration"]["explorationContent"]["explorationDocument"])
        tables = [self.table(ids, e) for e in entities]
        visuals = self.visuals(ids, doc)
        meta = {"last_refresh_time": refreshed, "harvested_at": now_iso(), "model_id": model["id"],
                "model_name": model.get("displayName"), "dataset_id": ids["datasetId"], "report_id": ids["reportId"],
                "report_owner": (report.get("ownerInfo") or {}).get("groupDisplayName"),
                "dashboard_url": DASHBOARD_URL, "data_host": urlsplit(API).hostname,
                "harvester_version": HARVESTER_VERSION, "requests": self.f.count,
                "seconds": round(time.monotonic() - self.started), "failures": self.failures}
        db = self.dir / "foodscape.sqlite"
        build_db(db, meta, doc, schema, entities, tables, visuals, REPO / "data" / "table-register.csv")
        json.dump(meta, open(self.dir / "refresh.json", "w"), indent=1)
        log(f"done: {len(tables)} tables, {len(visuals)} visuals, {self.f.count} requests, "
            f"{meta['seconds']}s, {len(self.failures)} failures -> {db}")
        return 5 if self.failures else 0

    def table(self, ids, ent):
        """Ported from pbi_archive.py Run.table: counts, measures, then every row with a row-count measure."""
        tname = ent["Name"]
        base = f"tables/{slug(tname)}"
        cols = [p for p in ent.get("Properties", []) if "Column" in p]
        meas = [p for p in ent.get("Properties", []) if "Measure" in p]
        rec = {"name": tname, "hidden": bool(ent.get("Hidden")),
               "columns": [{"name": c["Name"], "type": c.get("DataType")} for c in cols],
               "measures": [m["Name"] for m in meas], "rows": [], "header": None}
        log(f"  {tname}: {len(cols)} columns, {len(meas)} measures")
        frm = [{"Name": "t", "Entity": tname, "Type": 0}]
        if meas:
            msel = [{"Measure": {"Expression": {"SourceRef": {"Source": "t"}}, "Property": m["Name"]},
                     "Name": f"measure:{m['Name']}"} for m in meas]
            resp = self.query(f"{base}/measures.json.gz", body_for(ids, frm, msel), f"{tname} measures")
            mn, mr, _, _, merr = decode(resp) if resp else (None, None, None, None, "no response")
            rec["measure_values"] = ({n.split(":", 1)[1]: v for n, v in zip(mn, mr[0])} if mr
                                     else {"error": json.dumps(merr)[:300]})
        if not cols:
            return rec
        sel = [{"Aggregation": {"Expression": col(c["Name"]), "Function": 5}, "Name": f"nonnull:{c['Name']}"}
               for c in cols]
        resp = self.query(f"{base}/counts.json.gz", body_for(ids, frm, sel), f"{tname} counts")
        names, rows, _, _, err = decode(resp) if resp else (None, None, None, None, "no response")
        if err or not rows:
            # One bad column (a calculated column whose expression errors) fails the whole query.
            nonnull, broken = {}, {}
            for c in cols:
                one = [{"Aggregation": {"Expression": col(c["Name"]), "Function": 5}, "Name": f"nonnull:{c['Name']}"}]
                r1 = self.query(f"{base}/counts-{slug(c['Name'])}.json.gz", body_for(ids, frm, one),
                                f"{tname} counts {c['Name']}")
                _, rw1, _, _, e1 = decode(r1) if r1 else (None, None, None, None, "no response")
                if e1 or not rw1:
                    broken[c["Name"]] = json.dumps(e1)[:300]
                else:
                    nonnull[c["Name"]] = rw1[0][0] or 0
            rec["broken_columns"] = broken
            cols = [c for c in cols if c["Name"] in nonnull]
            if not cols:
                rec["error"] = "no column could be queried"
                self.failures.append(f"table {tname}: {rec['error']}")
                return rec
        else:
            nonnull = {n.split(":", 1)[1]: (v or 0) for n, v in zip(names, rows[0])}
        rec["nonnull"] = nonnull
        rec["model_rows"] = max(nonnull.values()) if nonnull else 0
        keycol = max(cols, key=lambda c: nonnull.get(c["Name"], 0))["Name"]
        sel = [dict(col(c["Name"]), Name=c["Name"]) for c in cols]
        sel.append({"Aggregation": {"Expression": col(keycol), "Function": 5}, "Name": "__rows"})
        types = {c["Name"]: c.get("DataType") for c in cols}
        all_rows, rt, page, header = [], None, 0, None
        while True:
            page += 1
            window = {"Count": PAGE}
            if rt:
                window["RestartTokens"] = rt
            body = body_for(ids, frm, sel, window=window, order=col(keycol))
            resp = self.query(f"{base}/page-{page:03d}.json.gz", body, f"{tname} page {page}")
            header, rows, ic, rt, err = decode(resp) if resp else (None, None, None, None, "no response")
            if err is not None or rows is None:
                rec["error"] = f"page {page} failed: {json.dumps(err)[:300]}"
                self.failures.append(f"table {tname}: {rec['error']}")
                break
            if all_rows and rows and rows[0] == all_rows[-1]:
                rows = rows[1:]  # each page repeats the last row of the page before
            all_rows.extend(rows)
            if not rt or ic is True:
                break
            if page >= MAX_PAGES:
                rec["error"] = f"stopped after {MAX_PAGES} pages"
                self.failures.append(f"table {tname}: {rec['error']}")
                break
        if header:
            ri = header.index("__rows")
            rec["header"] = header
            rec["rows"] = [[iso(v) if types.get(n) == 7 else v for n, v in zip(header, r)] for r in all_rows]
            rec["rows_saved"] = sum((r[ri] or 0) for r in all_rows)
            rec["groups_saved"] = len(all_rows)
            rec["rows_match_model"] = rec["rows_saved"] == rec["model_rows"]
            log(f"    rows saved {rec['rows_saved']} vs model {rec['model_rows']}: "
                f"{'MATCH' if rec['rows_match_model'] else 'DIFFERENT'}")
        return rec

    def visuals(self, ids, doc):
        out = []
        for pord, page in page_visuals(doc):
            pid = page["content"]["name"]
            for vord, vc in enumerate(page.get("visualContainers", [])):
                c = vc["content"]
                v = c.get("visual") or {}
                rec = {"page_id": pid, "ord": vord, "id": c.get("name"), "type": v.get("visualType") or (
                       "group" if "visualGroup" in c else None), "title": visual_title(v),
                       "position": c.get("position"), "fields": [], "filters_applied": [],
                       "header": None, "rows": None, "error": None, "notes": []}
                out.append(rec)
                rec["entities"] = sorted(entities_in(v.get("query")))
                if not v.get("query"):
                    continue
                built = visual_query(ids, v, filters_for(page, c))
                if not built:
                    continue
                body, rec["fields"], rec["filters_applied"], rec["notes"] = built
                resp = self.query(f"visuals/{pord:02d}-{slug(pid)}/{slug(rec['id'] or str(vord))}.json.gz", body,
                                  f"visual {page['content'].get('displayName')}/{rec['title'] or rec['id']}")
                header, rows, _, _, err = decode(resp) if resp else (None, None, None, None, "no response")
                if err is not None:
                    rec["error"] = json.dumps(err)[:500]
                    self.failures.append(f"visual {pid}/{rec['id']}: {rec['error'][:200]}")
                else:
                    rec["header"], rec["rows"] = header, rows
        return out


def schema_drift(old, new):
    """Tables, columns, measures and data types that differ between two conceptualschema responses."""
    def flat(s):
        out = {}
        for e in s["schemas"][0]["schema"]["Entities"]:
            if e["Name"].startswith(AUTO_TABLES):
                continue
            out[e["Name"]] = {p["Name"]: ("measure" if "Measure" in p else p.get("DataType"))
                              for p in e.get("Properties", [])}
        return out
    a, b = flat(old), flat(new)
    drift = [f"table removed: {t}" for t in sorted(set(a) - set(b))]
    drift += [f"table added: {t}" for t in sorted(set(b) - set(a))]
    for t in sorted(set(a) & set(b)):
        for c in sorted(set(a[t]) - set(b[t])):
            drift.append(f"{t}: column removed: {c}")
        for c in sorted(set(b[t]) - set(a[t])):
            drift.append(f"{t}: column added: {c}")
        for c in sorted(set(a[t]) & set(b[t])):
            if a[t][c] != b[t][c]:
                drift.append(f"{t}: {c} type {a[t][c]} -> {b[t][c]}")
    return drift


# --------------------------------------------------------------------------- SQLite

def data_table_names(names):
    """Model table name -> SQLite table name (data_<slug>), unique."""
    out, used = {}, set()
    for n in names:
        s = "data_" + (slug(n) or "table")
        k, i = s, 2
        while k.lower() in used:
            k, i = f"{s}_{i}", i + 1
        used.add(k.lower())
        out[n] = k
    return out


def q(name):
    return '"' + name.replace('"', '""') + '"'


def build_db(path, meta, doc, schema, entities, tables, visuals, register_csv):
    """Write the one SQLite file the server reads. Replaces any file at path."""
    tmp = path.with_name(path.name + ".part")
    if tmp.exists():
        tmp.unlink()
    db = sqlite3.connect(tmp)
    db.executescript("""
      create table meta (key text primary key, value text);
      create table pages (ord integer, id text primary key, name text, hidden integer, visual_count integer);
      create table visuals (page_id text, ord integer, id text, type text, title text, position text,
        fields text, filters_applied text, columns text, rows text, row_count integer, error text, notes text);
      create table tables (name text primary key, sqlite_name text, hidden integer, columns text, measures text,
        measure_values text, nonnull text, model_rows integer, rows_saved integer, groups_saved integer,
        rows_match_model integer, broken_columns text, error text, pages text);
      create table register (table_name text, category text, category_label text, source text, publisher text,
        public_copy text, confidence text, evidence text, dashboard_pages text, where_public text, notes text);
      create table checks (kind text, table_name text, visual_id text, page text, expected integer, got integer,
        ok integer, detail text);
      create table blobs (name text primary key, json text);
    """)
    db.executemany("insert into meta values (?, ?)",
                   [(k, v if isinstance(v, str) else json.dumps(v)) for k, v in meta.items()])
    page_names = {}
    for pord, page in page_visuals(doc):
        c = page["content"]
        page_names[c["name"]] = c.get("displayName")
        db.execute("insert into pages values (?,?,?,?,?)", (pord, c["name"], c.get("displayName"),
                   1 if c.get("visibility") == "HiddenInViewMode" else 0, len(page.get("visualContainers", []))))
    used_on = {}
    for v in visuals:
        for ent in v.get("entities", []):
            used_on.setdefault(ent, set()).add(page_names.get(v["page_id"]))
    for v in visuals:
        db.execute("insert into visuals values (?,?,?,?,?,?,?,?,?,?,?,?,?)", (
            v["page_id"], v["ord"], v["id"], v["type"], v["title"], json.dumps(v["position"]), json.dumps(v["fields"]),
            json.dumps(v["filters_applied"]), json.dumps(v["header"]) if v["header"] else None,
            json.dumps(v["rows"]) if v["rows"] is not None else None,
            len(v["rows"]) if v["rows"] is not None else None, v["error"], json.dumps(v.get("notes") or [])))
    sqlnames = data_table_names([t["name"] for t in tables])
    for t in tables:
        db.execute("insert into tables values (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (
            t["name"], sqlnames[t["name"]] if t.get("header") else None, int(t["hidden"]), json.dumps(t["columns"]),
            json.dumps(t["measures"]), json.dumps(t.get("measure_values")), json.dumps(t.get("nonnull")),
            t.get("model_rows"), t.get("rows_saved"), t.get("groups_saved"),
            None if t.get("rows_match_model") is None else int(t["rows_match_model"]),
            json.dumps(t.get("broken_columns")) if t.get("broken_columns") else None, t.get("error"),
            json.dumps(sorted(x for x in used_on.get(t["name"], ()) if x))))
        if t.get("header"):
            name = sqlnames[t["name"]]
            db.execute(f"create table {q(name)} ({', '.join(q(h) for h in t['header'])})")
            db.executemany(f"insert into {q(name)} values ({', '.join('?' * len(t['header']))})",
                           [[json.dumps(x) if isinstance(x, (list, dict)) else x for x in r] for r in t["rows"]])
            if t["rows_match_model"] is not None:
                db.execute("insert into checks values (?,?,?,?,?,?,?,?)", (
                    "rows_vs_model", t["name"], None, None, t["model_rows"], t["rows_saved"], int(t["rows_match_model"]),
                    "rows saved vs the model's own non-null count of its fullest column"))
    # Count cards: a visual that shows one ungrouped count of one column, with no filter, must equal
    # that column's non-null count.
    nonnull = {t["name"]: t.get("nonnull") or {} for t in tables}
    for v in visuals:
        if v["rows"] and len(v["rows"]) == 1 and len(v["fields"]) == 1 and not v["filters_applied"]:
            m = re.fullmatch(r"(?:Count|CountNonNull)\(([^.]+)\.(.+)\)", v["fields"][0])
            if m and m.group(2) in nonnull.get(m.group(1), {}):
                exp, got = nonnull[m.group(1)][m.group(2)], v["rows"][0][0]
                db.execute("insert into checks values (?,?,?,?,?,?,?,?)", (
                    "count_card", m.group(1), v["id"], page_names.get(v["page_id"]), exp, got, int(exp == got),
                    f"dashboard card '{v['title']}' vs the table's non-null count of {m.group(2)}"))
    with open(register_csv, newline="") as f:
        for r in csv.DictReader(f):
            db.execute("insert into register values (?,?,?,?,?,?,?,?,?,?,?)", (
                r["table"], r["category"], r["category_label"], r["source"], r["publisher"], r["public_copy"],
                r["confidence"], r["evidence"], r["dashboard_pages"], r["where_public"], r.get("notes_2026_12_07", "")))
    db.execute("insert into blobs values ('layout', ?)", (json.dumps(doc),))
    db.execute("insert into blobs values ('schema', ?)", (json.dumps(schema),))
    db.commit()
    db.close()
    tmp.replace(path)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", default="~/Data/nyc-foodscape", help="root folder; each run writes <out>/<date>/")
    ap.add_argument("--date", default=datetime.now().strftime("%Y-%m-%d"))
    ap.add_argument("--force", action="store_true", help="pull even if LastRefreshTime has not moved")
    ap.add_argument("--accept-drift", action="store_true", help="keep going after a schema change")
    ap.add_argument("--check-only", action="store_true", help="only the change check (1 request)")
    a = ap.parse_args(argv)
    try:
        return Run(a.out, a.date, a.force, a.accept_drift, a.check_only).run()
    except Blocked as e:
        log(f"STOP: {e}. A login, CAPTCHA or bot check appeared; not working around it.")
        return 4


if __name__ == "__main__":
    sys.exit(main())
