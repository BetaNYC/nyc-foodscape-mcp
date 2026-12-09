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
    h.write_layers(path, fixture_layers())


def square(x0, y0, x1, y1):
    return {"type": "Polygon", "coordinates": [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]}


def fixture_layers():
    """Three made-up map layers in the harvester's real shape: a community district boundary that holds one
    Brooklyn food help site but not the other, a point layer and a census-tract-like area layer."""
    def layer(name, gtype, fields, feats, path=None):
        # path: the URL's service segment when it differs, e.g. with an en dash as real ArcGIS names have
        return {"url": f"https://services.example.com/x/arcgis/rest/services/{path or name}/FeatureServer/0", "service_name": name,
                "layer_name": name, "dashboard_titles": [name.replace("_", " ")], "item_ids": [], "pages": ["Food Assistance"],
                "geometry_type": gtype, "object_id_field": "OBJECTID",
                "fields": [{"name": f, "alias": f, "type": "esriFieldTypeString"} for f in ["OBJECTID"] + fields],
                "max_record_count": 2000, "supports_pagination": True, "last_edit_date": 1, "data_last_edit_date": 1,
                "count_expected": len(feats), "features_saved": len(feats), "count_match": True, "status": "ok",
                "fetched_at": "2026-01-03T00:00:00-05:00",
                "features": [{"type": "Feature", "properties": dict(p, OBJECTID=i + 1), "geometry": g}
                             for i, (p, g) in enumerate(feats)]}
    return [
        layer("Example_Community_Districts", "esriGeometryPolygon", ["BoroCD"], [
            ({"BoroCD": 302}, square(-73.99, 40.68, -73.975, 40.695)),
            ({"BoroCD": 201}, square(-73.93, 40.80, -73.91, 40.82))]),
        layer("Example_Markets", "esriGeometryPoint", ["Name", "Borough"], [
            ({"Name": "Example Market Inside", "Borough": "Brooklyn"}, {"type": "Point", "coordinates": [-73.98, 40.685]}),
            ({"Name": "Example Market Outside", "Borough": "Queens"}, {"type": "Point", "coordinates": [-73.90, 40.75]})],
              path="Example_Markets_\u2013_NYC"),
        layer("Example_Tracts", "esriGeometryPolygon", ["GEOID", "Rate"], [
            ({"GEOID": "36047000100", "Rate": 0.2}, square(-73.985, 40.685, -73.98, 40.69)),
            ({"GEOID": "36005000200", "Rate": 0.3}, square(-73.925, 40.805, -73.92, 40.81))]),
    ]


class MapLayers(unittest.TestCase):
    MAP = json.dumps({"map": {"itemData": {"operationalLayers": [
        {"title": "Markets", "itemId": "abc", "url": "https://s.example.com/a/arcgis/rest/services/M_\u2013_X_(V)/FeatureServer/0"},
        {"title": "Group", "layers": [{"title": "Lines", "url": "https://s.example.com/a/arcgis/rest/services/L/FeatureServer/0"}]},
        {"title": "Not a layer", "url": "https://s.example.com/a/arcgis/rest/services/L/MapServer"}]}}})

    def doc(self):
        lit = "'" + self.MAP.replace("'", "''") + "'"
        vc = {"content": {"name": "m1", "visual": {"visualType": "azureMap", "objects": {
            "mapObject": [{"properties": {"value": {"expr": {"Literal": {"Value": lit}}}}}]}}}}
        return {"pages": {"pagesMetadata": {"content": {"pageOrder": ["p"]}},
                          "pages": [{"content": {"name": "p", "displayName": "WIC"}, "visualContainers": [vc]}]}}

    def test_found_in_layout_including_groups(self):
        found = h.map_layers_in(self.doc())
        self.assertEqual(len(found), 2)
        m = found["https://s.example.com/a/arcgis/rest/services/M_\u2013_X_(V)/FeatureServer/0"]
        self.assertEqual(m, {"titles": ["Markets"], "item_ids": ["abc"], "pages": ["WIC"]})

    def test_url_encoding(self):
        u = "https://s.example.com/a/arcgis/rest/services/M_\u2013_X_(V)/FeatureServer/0"
        self.assertEqual(h.service_name(u), "M_\u2013_X_(V)")
        self.assertEqual(h.arcgis_url(u + "/query", where="1=1", f="geojson"),
                         "https://s.example.com/a/arcgis/rest/services/M_%E2%80%93_X_%28V%29/FeatureServer/0/query?where=1%3D1&f=geojson")
        self.assertEqual(h.arcgis_url(h.arcgis_url(u)), h.arcgis_url(u))  # encoding twice changes nothing

    def run_layers(self, responses):
        class FakeFetcher:
            def __init__(self):
                self.urls, self.count = [], 0

            def fetch(self, url, headers=None):
                self.urls.append(url)
                for key, body in responses:
                    if key in url:
                        if isinstance(body, Exception):
                            raise body
                        return 200, json.dumps(body).encode()
                raise AssertionError(url)
        with tempfile.TemporaryDirectory() as d:
            f = FakeFetcher()
            man = h.Manifest(Path(d) / "manifest.csv")
            try:
                recs = h.LayerRun(Path(d), f, man).run(h.map_layers_in(self.doc()), {})
            finally:
                man.f.close()
            return recs, f.urls

    def test_pages_and_count_check(self):
        meta = {"name": "M", "geometryType": "esriGeometryPoint", "objectIdField": "OBJECTID", "maxRecordCount": 2,
                "advancedQueryCapabilities": {"supportsPagination": True}, "fields": [{"name": "OBJECTID"}],
                "editingInfo": {"lastEditDate": 5, "dataLastEditDate": 4}}
        pt = lambda i: {"type": "Feature", "properties": {"OBJECTID": i}, "geometry": {"type": "Point", "coordinates": [0, 0]}}
        recs, urls = self.run_layers([
            ("M_%E2%80%93_X_%28V%29/FeatureServer/0?f=json", meta),
            ("M_%E2%80%93_X_%28V%29/FeatureServer/0/query?where=1%3D1&returnCountOnly", {"count": 3}),
            ("resultOffset=0", {"type": "FeatureCollection", "features": [pt(1), pt(2)]}),
            ("resultOffset=2", {"type": "FeatureCollection", "features": [pt(3)]}),
            ("services/L/FeatureServer/0?f=json", {"error": {"code": 499, "message": "Token Required"}}),
        ])
        lines, m = recs  # sorted by URL
        self.assertEqual((m["status"], m["features_saved"], m["count_match"], m["last_edit_date"]), ("ok", 3, True, 5))
        self.assertIn("orderByFields=OBJECTID", urls[3])
        self.assertIn("outSR=4326", urls[3])
        self.assertEqual(lines["status"], "skipped")
        self.assertIn("Token Required", lines["reason"])

    def test_http_401_is_skipped_not_fatal(self):
        recs, _ = self.run_layers([("f=json", h.Unauthorized("HTTP 401"))])
        self.assertEqual([r["status"] for r in recs], ["skipped", "skipped"])

    def test_bot_check_stops(self):
        with self.assertRaises(h.Blocked):
            self.run_layers([("f=json", h.Blocked("bot check"))])

    def test_bbox(self):
        self.assertEqual(h.bbox(square(1, 2, 3, 4)), [1, 2, 3, 4])
        self.assertIsNone(h.bbox(None))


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
            self.assertEqual(db.execute("select count(*) from map_layers").fetchone()[0], 3)
            self.assertEqual(db.execute("select count(*) from map_features").fetchone()[0], 6)
            self.assertEqual(db.execute("select count(*) from checks where kind='layer_count' and ok=1").fetchone()[0], 3)


if __name__ == "__main__":
    if "--write-fixture" in sys.argv:
        write_fixture(FIXTURE)
        print(f"wrote {FIXTURE}")
    else:
        unittest.main()
