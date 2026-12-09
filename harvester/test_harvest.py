"""Tests for harvest.py on synthetic responses. Never calls Power BI.

Run: python3 -I -m unittest discover -s harvester
Also writes test/fixtures/foodscape-fixture.sqlite, the small file the server's tests read:
  python3 -I harvester/test_harvest.py --write-fixture
"""
import json
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import harvest as h  # noqa: E402

REPO = Path(__file__).resolve().parent.parent
FIXTURE = REPO / "test" / "fixtures" / "foodscape-fixture.sqlite"


def dsr(select, schema, items, dicts=None, ic=True, rt=None):
    """A querydata response in Power BI's compressed DSR shape."""
    ds = {"PH": [{"DM0": [dict(items[0], S=schema)] + items[1:]}], "IC": ic}
    if dicts:
        ds["ValueDicts"] = dicts
    if rt:
        ds["RT"] = rt
    return {"results": [{"result": {"data": {"descriptor": {"Select": select}, "dsr": {"DS": [ds]}}}}]}


SITES_SELECT = [{"Value": "G0", "Name": "Site"}, {"Value": "G1", "Name": "Borough"},
                {"Value": "G2", "Name": "Monday"}, {"Value": "M0", "Name": "__rows"}]
SITES_SCHEMA = [{"N": "G0", "T": 1}, {"N": "G1", "T": 1, "DN": "D0"}, {"N": "G2", "T": 1}, {"N": "M0", "T": 4}]


def sites_response():
    # Row 2 repeats Borough (R bit 1) and has a null Monday (Ø bit 2).
    return dsr(SITES_SELECT, SITES_SCHEMA, [
        {"C": ["Pantry A", 0, "9:00 AM - 12:00 PM", 1]},
        {"C": ["Pantry B", 1], "R": 2, "Ø": 4},
        {"C": ["Kitchen C", 1, "1:00 PM - 3:00 PM", 1]},
    ], dicts={"D0": ["Bronx", "Brooklyn"]})


class Decode(unittest.TestCase):
    def test_masks_and_dicts(self):
        names, rows, ic, rt, err = h.decode(sites_response())
        self.assertIsNone(err)
        self.assertEqual(names, ["Site", "Borough", "Monday", "__rows"])
        self.assertEqual(rows, [["Pantry A", "Bronx", "9:00 AM - 12:00 PM", 1],
                                ["Pantry B", "Bronx", None, 1],
                                ["Kitchen C", "Brooklyn", "1:00 PM - 3:00 PM", 1]])
        self.assertTrue(ic)

    def test_error_is_returned_not_raised(self):
        resp = {"results": [{"result": {"error": {"code": "QueryError"}}}]}
        self.assertEqual(h.decode(resp)[4], {"error": {"code": "QueryError"}})

    def test_blank_measure(self):
        resp = dsr([{"Value": "M0", "Name": "m"}], [{"N": "M0", "T": 3}], [{}])
        self.assertEqual(h.decode(resp)[1], [[None]])

    def test_restart_token(self):
        r = dsr(SITES_SELECT, SITES_SCHEMA, [{"C": ["x", 0, "y", 1]}], dicts={"D0": ["Bronx"]}, ic=False, rt=[["'x'"]])
        _, rows, ic, rt, _ = h.decode(r)
        self.assertFalse(ic)
        self.assertEqual(rt, [["'x'"]])

    def test_iso_dates(self):
        self.assertEqual(h.iso(0), "1970-01-01T00:00:00")
        self.assertEqual(h.iso("text"), "text")


class VisualQuery(unittest.TestCase):
    VISUAL = {"visualType": "card", "query": {"queryState": {"Values": {"projections": [
        {"field": {"Aggregation": {"Expression": {"Column": {"Expression": {"SourceRef": {"Entity": "S - Things"}},
         "Property": "Value"}}, "Function": 3}}, "queryRef": "Min(S - Things.Value)"}]}}}}
    FILTER = {"Version": 2, "From": [{"Name": "s", "Entity": "S - Things", "Type": 0}], "Where": [{"Condition": {"In": {
        "Expressions": [{"Column": {"Expression": {"SourceRef": {"Source": "s"}}, "Property": "Year"}}],
        "Values": [[{"Literal": {"Value": "'2026'"}}]]}}}]}

    def test_aliases_and_filters(self):
        body, fields, applied, notes = h.visual_query({"modelId": 1, "datasetId": "d", "reportId": "r"}, self.VISUAL, [self.FILTER])
        q = body["queries"][0]["Query"]["Commands"][0]["SemanticQueryDataShapeCommand"]["Query"]
        self.assertEqual(q["From"], [{"Name": "t0", "Entity": "S - Things", "Type": 0}])
        self.assertEqual(q["Select"][0]["Aggregation"]["Expression"]["Column"]["Expression"], {"SourceRef": {"Source": "t0"}})
        self.assertEqual(q["Where"][0]["Condition"]["In"]["Expressions"][0]["Column"]["Expression"], {"SourceRef": {"Source": "t0"}})
        self.assertEqual(fields, ["Min(S - Things.Value)"])
        self.assertEqual(applied, ["Year in (2026)"])
        self.assertEqual(body["modelId"], 1)

    def test_slicer_respects_nofilter(self):
        slicer = {"name": "s1", "visual": {"visualType": "slicer", "objects": {"general": [{"properties": {
            "filter": {"filter": self.FILTER}}}]}}}
        card = {"name": "c1", "visual": self.VISUAL}
        page = {"content": {"name": "p"}, "visualContainers": [{"content": slicer}, {"content": card}]}
        self.assertEqual(len(h.filters_for(page, card)), 1)
        page["content"]["visualInteractions"] = [{"source": "s1", "target": "c1", "type": "NoFilter"}]
        self.assertEqual(h.filters_for(page, card), [])


class Drift(unittest.TestCase):
    def schema(self, props):
        return {"schemas": [{"schema": {"Entities": [
            {"Name": "LocalDateTable_x", "Properties": []},
            {"Name": "T", "Properties": props}]}}]}

    def test_drift(self):
        a = self.schema([{"Name": "A", "DataType": 1, "Column": {}}])
        b = self.schema([{"Name": "A", "DataType": 3, "Column": {}}, {"Name": "B", "DataType": 1, "Column": {}}])
        self.assertEqual(h.schema_drift(a, a), [])
        self.assertEqual(h.schema_drift(a, b), ["T: column added: B", "T: A type 1 -> 3"])

    def test_names_unique(self):
        self.assertEqual(h.data_table_names(["A b", "A-b"]), {"A b": "data_A_b", "A-b": "data_A_b_2"})


def write_fixture(path):
    """A small SQLite in the harvester's real layout, with made-up values."""
    # The food help table's real column names (D - CFC_FoodHelp_Sites), made-up sites.
    days = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]
    hours_cols = [f"{svc}_{d}_{k}{i}" for svc in ("fp", "sk") for d in days for i in (1, 2) for k in ("open", "close")]
    help_cols = ["program", "type_fp", "type_sk", "Site Type", "distadd", "distboro", "distzip", "Borough", "org_phone",
                 "lat", "lon", "status", "fp_days_orig", "fp_hours_orig", "fp_notes", "sk_notes"] + hours_cols

    def site(name, fp, sk, typ, addr, boro, z, borough, lat, lon, hours):
        r = dict.fromkeys(help_cols)
        r.update({"program": name, "type_fp": fp, "type_sk": sk, "Site Type": typ, "distadd": addr, "distboro": boro,
                  "distzip": z, "Borough": borough, "org_phone": "555-0100", "lat": lat, "lon": lon, "status": "Open"})
        r.update(hours)
        return [r[c] for c in help_cols] + [1]
    help_rows = [
        site("Example Pantry One", "FP", "", "Food Pantry", "1 Example St", "BX", "10451", "Bronx", 40.81, -73.92,
             {"fp_mon_open1": "09:00 AM", "fp_mon_close1": "12:00 PM", "fp_wed_open1": "09:00 AM", "fp_wed_close1": "12:00 PM"}),
        site("Example Kitchen Two", None, "SK", "Soup Kitchen", "2 Sample Ave", "BK", "11201", "Brooklyn", "40.69", -73.98,
             {"sk_tue_open1": "11:30 AM", "sk_tue_close1": "01:30 PM", "sk_sat_open1": "10:00 AM", "sk_sat_close1": "02:00 PM"}),
        site("Example Pantry Three", "FP", None, "Food Pantry", "3 Test Rd", "BK", "11201", "Brooklyn", 40.70, -73.97,
             {"fp_fri_open1": "04:00 PM", "fp_fri_close1": "07:00 PM"}),
    ]
    snap_cols = ["BoroCD", "Borough", "NTA Name", "nta", "Year", "SNAP Recipients"]
    snap_rows = [["201", "Bronx", "Mott Haven-Port Morris", "BX0101", 2025, 100, 1],
                 ["302", "Brooklyn", "Downtown Brooklyn-DUMBO-Boerum Hill", "BK0202", 2025, 50, 1]]
    nta_cols = ["NTA2020", "NTAName", "BoroName", "NTALatitude", "NTALongitude"]
    nta_rows = [["BX0101", "Mott Haven-Port Morris", "Bronx", 40.806, -73.920, 1],
                ["BK0202", "Downtown Brooklyn-DUMBO-Boerum Hill", "Brooklyn", 40.695, -73.985, 1]]
    cd_cols = ["boro_cd", "CDLatitude", "CDLongitude"]
    cd_rows = [[201, 40.81, -73.92, 1], [302, 40.69, -73.98, 1]]
    tables = [
        {"name": "S - NTA Location and Census", "hidden": False, "columns": [{"name": c, "type": 1} for c in nta_cols],
         "measures": [], "header": nta_cols + ["__rows"], "rows": nta_rows, "nonnull": {c: 2 for c in nta_cols},
         "model_rows": 2, "rows_saved": 2, "groups_saved": 2, "rows_match_model": True},
        {"name": "S - CD Location and Census", "hidden": False, "columns": [{"name": c, "type": 4} for c in cd_cols],
         "measures": [], "header": cd_cols + ["__rows"], "rows": cd_rows, "nonnull": {c: 2 for c in cd_cols},
         "model_rows": 2, "rows_saved": 2, "groups_saved": 2, "rows_match_model": True},
        {"name": "D - CFC_FoodHelp_Sites", "hidden": False, "columns": [{"name": c, "type": 1} for c in help_cols],
         "measures": [], "header": help_cols + ["__rows"], "rows": help_rows, "nonnull": {c: 3 for c in help_cols},
         "model_rows": 3, "rows_saved": 3, "groups_saved": 3, "rows_match_model": True},
        {"name": "S - SNAP by District", "hidden": False, "columns": [{"name": c, "type": 1} for c in snap_cols],
         "measures": ["Total"], "measure_values": {"Total": 150}, "header": snap_cols + ["__rows"], "rows": snap_rows,
         "nonnull": {c: 2 for c in snap_cols}, "model_rows": 2, "rows_saved": 2, "groups_saved": 2,
         "rows_match_model": True},
        {"name": "Helper Labels", "hidden": True, "columns": [{"name": "Label", "type": 1}], "measures": [],
         "header": None, "rows": [], "error": "no column could be queried"},
    ]
    doc = {"pages": {"pagesMetadata": {"content": {"pageOrder": ["p1", "p2"]}}, "pages": [
        {"content": {"name": "p1", "displayName": "Food Assistance"}, "visualContainers": [{"content": {"name": "v1"}}]},
        {"content": {"name": "p2", "displayName": "SNAP", "visibility": "HiddenInViewMode"}, "visualContainers": []}]}}
    visuals = [
        {"page_id": "p1", "ord": 0, "id": "v1", "type": "card", "title": "Food help sites",
         "position": {"x": 0, "y": 0}, "fields": ["CountNonNull(D - CFC_FoodHelp_Sites.program)"],
         "filters_applied": [], "entities": ["D - CFC_FoodHelp_Sites"], "header": ["sites"], "rows": [[3]], "error": None},
        {"page_id": "p1", "ord": 1, "id": "v2", "type": "barChart", "title": "SNAP recipients by borough",
         "position": {"x": 0, "y": 100}, "fields": ["S - SNAP by District.Borough", "Sum(S - SNAP by District.SNAP Recipients)"],
         "filters_applied": ["Year in (2025)"], "entities": ["S - SNAP by District"],
         "header": ["Borough", "Recipients"], "rows": [["Bronx", 100], ["Brooklyn", 50]], "error": None},
        {"page_id": "p1", "ord": 2, "id": "v3", "type": "textbox", "title": None, "position": None, "fields": [],
         "filters_applied": [], "entities": [], "header": None, "rows": None, "error": None},
    ]
    meta = {"last_refresh_time": "2026-01-02T03:04:05.00", "harvested_at": "2026-01-03T00:00:00-05:00",
            "model_id": 1, "model_name": "Fixture", "dashboard_url": h.DASHBOARD_URL, "harvester_version": "test",
            "requests": 0, "seconds": 0, "failures": []}
    schema = {"schemas": [{"schema": {"Entities": []}}]}
    path.parent.mkdir(parents=True, exist_ok=True)
    h.build_db(path, meta, doc, schema, [], tables, visuals, REPO / "data" / "table-register.csv")


class BuildDb(unittest.TestCase):
    def test_build(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "f.sqlite"
            write_fixture(p)
            db = sqlite3.connect(p)
            self.assertEqual(db.execute('select count(*) from "data_D_CFC_FoodHelp_Sites"').fetchone()[0], 3)
            self.assertEqual(db.execute("select ok from checks where kind='count_card'").fetchone()[0], 1)
            self.assertEqual(db.execute("select count(*) from register").fetchone()[0], 78)
            self.assertEqual(json.loads(db.execute("select pages from tables where name='S - SNAP by District'").fetchone()[0]),
                             ["Food Assistance"])
            self.assertIsNone(db.execute("select sqlite_name from tables where name='Helper Labels'").fetchone()[0])


if __name__ == "__main__":
    if "--write-fixture" in sys.argv:
        write_fixture(FIXTURE)
        print(f"wrote {FIXTURE}")
    else:
        unittest.main()
