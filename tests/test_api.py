"""End-to-end tests for the server: a real HTTP server on a temp data directory.

Run from the project root:  python3 -m unittest discover -s tests -v
"""
import gzip
import io
import json
import shutil
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from server.app import create_server  # noqa: E402

ALEX = "ikea-alex-7x12"


def make_bin(bin_id, x, y, w=1, d=1, h=3, **extra):
    return dict({"id": bin_id, "x": x, "y": y, "w": w, "d": d, "h": h}, **extra)


class ServerCase(unittest.TestCase):
    def setUp(self):
        self.data_dir = Path(tempfile.mkdtemp(prefix="gridfinity-test-"))
        self.httpd = create_server("127.0.0.1", 0, self.data_dir)
        self.base = "http://127.0.0.1:%d" % self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        shutil.rmtree(self.data_dir, ignore_errors=True)

    def restart(self):
        """Stop the server and start a fresh one on the same data directory."""
        self.httpd.shutdown()
        self.httpd.server_close()
        self.httpd = create_server("127.0.0.1", 0, self.data_dir)
        self.base = "http://127.0.0.1:%d" % self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        self.thread.start()

    def call(self, method, path, body=None, headers=None, raw=False):
        data = json.dumps(body).encode() if body is not None else None
        request = urllib.request.Request(self.base + path, data=data, method=method, headers=headers or {})
        if data is not None:
            request.add_header("Content-Type", "application/json")
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                payload = response.read()
                status, response_headers = response.status, response.headers
        except urllib.error.HTTPError as err:
            payload = err.read()
            status, response_headers = err.code, err.headers
        if raw:
            return status, payload, response_headers
        return status, (json.loads(payload) if payload else None)

    def new_layout(self, name="Drawer 1", bins=None, preset=ALEX):
        status, layout = self.call("POST", "/api/layouts", {"name": name, "presetId": preset, "bins": bins or []})
        self.assertEqual(status, 201, layout)
        return layout


class PresetTests(ServerCase):
    def test_seeded_with_ikea_alex(self):
        status, presets = self.call("GET", "/api/presets")
        self.assertEqual(status, 200)
        self.assertEqual(len(presets), 1)
        alex = presets[0]
        self.assertEqual((alex["name"], alex["width"], alex["depth"]), ("IKEA ALEX (7x12)", 7, 12))
        sizes = sorted((p["w"], p["d"]) for p in alex["baseplates"])
        self.assertEqual(sizes, [(3, 2), (3, 5), (3, 5), (4, 2), (4, 5), (4, 5)])
        # The pieces tile the whole 7x12 grid.
        self.assertEqual(sum(p["w"] * p["d"] for p in alex["baseplates"]), 7 * 12)
        # The two 2-deep pieces are the strip along the front edge.
        self.assertEqual(sorted(p["y"] for p in alex["baseplates"] if p["d"] == 2), [10, 10])

    def test_create_update_delete(self):
        status, grid = self.call("POST", "/api/presets", {"name": "Toolbox", "width": 5, "depth": 4, "maxHeightU": 6})
        self.assertEqual(status, 201)
        self.assertEqual(grid["maxHeightU"], 6)
        status, grid = self.call(
            "PUT",
            "/api/presets/" + grid["id"],
            {"name": "Toolbox XL", "width": 6, "depth": 4, "maxHeightU": None, "baseplates": [{"x": 0, "y": 0, "w": 6, "d": 4}]},
        )
        self.assertEqual(status, 200)
        self.assertEqual((grid["name"], grid["width"], grid["maxHeightU"]), ("Toolbox XL", 6, None))
        self.assertEqual(self.call("DELETE", "/api/presets/" + grid["id"])[0], 200)
        self.assertEqual(len(self.call("GET", "/api/presets")[1]), 1)

    def test_rejects_bad_grids(self):
        bad = [
            {"name": "", "width": 3, "depth": 3},
            {"name": "x", "width": 0, "depth": 3},
            {"name": "x", "width": 41, "depth": 3},
            {"name": "x", "width": 2.5, "depth": 3},
            {"name": "x", "width": "3", "depth": 3},
            {"name": "x", "width": 3, "depth": 3, "maxHeightU": 0},
            {"name": "x", "width": 3, "depth": 3, "baseplates": [{"x": 2, "y": 0, "w": 2, "d": 1}]},
            {"name": "x", "width": 3, "depth": 3, "baseplates": [{"x": 0, "y": 0, "w": 2, "d": 2}, {"x": 1, "y": 1, "w": 2, "d": 2}]},
        ]
        for grid in bad:
            status, body = self.call("POST", "/api/presets", grid)
            self.assertEqual(status, 400, grid)
            self.assertIn("error", body)

    def test_cannot_delete_or_shrink_a_grid_in_use(self):
        self.new_layout(bins=[make_bin("a", 6, 11)])
        status, body = self.call("DELETE", "/api/presets/" + ALEX)
        self.assertEqual(status, 409)
        self.assertEqual(body["layouts"], ["Drawer 1"])

        alex = self.call("GET", "/api/presets")[1][0]
        shrunk = dict(alex, width=6, baseplates=[])
        status, body = self.call("PUT", "/api/presets/" + ALEX, shrunk)
        self.assertEqual(status, 409)
        # Growing is fine, and so is changing the max height.
        grown = dict(alex, width=8, maxHeightU=4)
        self.assertEqual(self.call("PUT", "/api/presets/" + ALEX, grown)[0], 200)


class TurnGridTests(ServerCase):
    """Turning or mirroring a grid moves its baseplates and every layout's bins with it."""

    def turn(self, op, preset=ALEX):
        return self.call("POST", "/api/presets/%s/transform" % preset, {"op": op})

    def bins(self, layout):
        loaded = self.call("GET", "/api/layouts/" + layout["id"])[1]
        return [(b["x"], b["y"], b["w"], b["d"], b["tab"], b["tabWall"]) for b in loaded["bins"]]

    def test_half_turn_swaps_front_and_back(self):
        layout = self.new_layout(bins=[make_bin("a", 0, 0, 2, 3), make_bin("b", 6, 11)])
        status, result = self.turn("rotate-180")
        self.assertEqual((status, result["layouts"]), (200, 1))
        grid = result["preset"]
        self.assertEqual((grid["width"], grid["depth"]), (7, 12))
        # The front strip is now at the back, and the 4-wide pieces on the left.
        self.assertEqual(sorted((p["x"], p["y"], p["w"], p["d"]) for p in grid["baseplates"] if p["d"] == 2),
                         [(0, 0, 4, 2), (4, 0, 3, 2)])
        self.assertEqual(self.bins(layout), [(5, 9, 2, 3, "none", "back"), (0, 0, 1, 1, "none", "back")])
        self.assertEqual(self.call("GET", "/api/layouts/" + layout["id"])[1]["rev"], 2)

    def test_quarter_turn_swaps_width_and_depth(self):
        layout = self.new_layout(bins=[make_bin("a", 0, 0, 2, 3)])
        status, result = self.turn("rotate-cw")
        self.assertEqual(status, 200)
        grid = result["preset"]
        self.assertEqual((grid["width"], grid["depth"]), (12, 7))
        self.assertEqual(sum(p["w"] * p["d"] for p in grid["baseplates"]), 84)
        self.assertTrue(all(p["x"] + p["w"] <= 12 and p["y"] + p["d"] <= 7 for p in grid["baseplates"]))
        # The back-left corner bin ends up in the back-right corner, lying down.
        self.assertEqual(self.bins(layout), [(9, 0, 3, 2, "none", "back")])

    def test_four_quarter_turns_and_double_flips_change_nothing(self):
        bins = [
            make_bin("a", 0, 0, 2, 3, tab="left", tabWall="back"),
            make_bin("b", 3, 4, 4, 1, tab="right", tabWall="left"),
            make_bin("c", 6, 11),
        ]
        layout = self.new_layout(bins=bins)
        before_grid = self.call("GET", "/api/presets")[1][0]
        before_bins = self.bins(layout)
        for ops in (["rotate-cw"] * 4, ["rotate-ccw"] * 4, ["rotate-180"] * 2, ["flip-front-back"] * 2,
                    ["flip-left-right"] * 2, ["rotate-cw", "rotate-ccw"], ["flip-front-back", "flip-left-right", "rotate-180"]):
            for op in ops:
                self.assertEqual(self.turn(op)[0], 200, op)
            after_grid = self.call("GET", "/api/presets")[1][0]
            self.assertEqual((after_grid["width"], after_grid["depth"]), (7, 12), ops)
            self.assertEqual(sorted(map(str, after_grid["baseplates"])), sorted(map(str, before_grid["baseplates"])), ops)
            self.assertEqual(self.bins(layout), before_bins, ops)

    def test_tabs_turn_with_their_bins(self):
        layout = self.new_layout(bins=[make_bin("a", 0, 0, 2, 3, tab="left", tabWall="back")])
        self.turn("rotate-cw")
        self.assertEqual(self.bins(layout), [(9, 0, 3, 2, "left", "right")])
        self.turn("rotate-cw")  # half a turn in total: the tab faces the front
        self.assertEqual(self.bins(layout), [(5, 9, 2, 3, "left", "front")])
        self.turn("rotate-180")
        # A mirror image swaps the tab's end; only walls facing the mirror change places.
        self.turn("flip-left-right")
        self.assertEqual(self.bins(layout), [(5, 0, 2, 3, "right", "back")])
        self.turn("flip-front-back")
        self.assertEqual(self.bins(layout), [(5, 9, 2, 3, "left", "front")])

    def test_every_layout_on_the_grid_moves_and_others_do_not(self):
        first = self.new_layout("Drawer 1", [make_bin("a", 0, 0)])
        second = self.new_layout("Drawer 2", [make_bin("a", 6, 0)])
        other_grid = self.call("POST", "/api/presets", {"name": "Box", "width": 4, "depth": 4})[1]
        third = self.new_layout("Box", [make_bin("a", 0, 0)], preset=other_grid["id"])
        self.assertEqual(self.turn("flip-left-right")[1]["layouts"], 2)
        self.assertEqual(self.bins(first)[0][:2], (6, 0))
        self.assertEqual(self.bins(second)[0][:2], (0, 0))
        self.assertEqual(self.bins(third)[0][:2], (0, 0))
        self.assertEqual(self.call("GET", "/api/layouts/" + third["id"])[1]["rev"], 1)
        self.assertEqual(list(self.data_dir.glob("**/*.tmp")), [])

    def test_bad_requests(self):
        self.assertEqual(self.turn("spin")[0], 400)
        self.assertEqual(self.call("POST", "/api/presets/%s/transform" % ALEX, {})[0], 400)
        self.assertEqual(self.turn("rotate-cw", preset="missing")[0], 404)

    def test_a_stale_tab_gets_a_conflict_after_a_turn(self):
        layout = self.new_layout(bins=[make_bin("a", 0, 0)])
        self.turn("rotate-180")
        status, body = self.call("PUT", "/api/layouts/" + layout["id"], {"bins": [make_bin("a", 0, 0)], "baseRev": 1})
        self.assertEqual(status, 409)
        self.assertEqual((body["current"]["bins"][0]["x"], body["current"]["bins"][0]["y"]), (6, 11))


class LayoutTests(ServerCase):
    def test_create_save_reload(self):
        layout = self.new_layout()
        self.assertEqual((layout["rev"], layout["bins"]), (1, []))

        bins = [
            make_bin("a", 0, 0, 2, 3, 6, label="Screws", color="#E5604F", note="MakerWorld #123, no tab"),
            make_bin("b", 2, 0, 1, 1, 3),
        ]
        status, saved = self.call("PUT", "/api/layouts/" + layout["id"], {"bins": bins, "baseRev": 1})
        self.assertEqual(status, 200, saved)
        self.assertEqual(saved["rev"], 2)

        status, loaded = self.call("GET", "/api/layouts/" + layout["id"])
        self.assertEqual(status, 200)
        self.assertEqual(len(loaded["bins"]), 2)
        first = loaded["bins"][0]
        self.assertEqual((first["label"], first["color"], first["note"]), ("Screws", "#e5604f", "MakerWorld #123, no tab"))
        # Optional fields get defaults.
        self.assertEqual((loaded["bins"][1]["label"], loaded["bins"][1]["note"]), ("", ""))
        self.assertEqual((loaded["bins"][1]["tab"], loaded["bins"][1]["tabWall"]), ("none", "back"))

    def test_label_tabs_are_saved_and_checked(self):
        layout = self.new_layout()
        path = "/api/layouts/" + layout["id"]
        bins = [
            make_bin("a", 0, 0, 2, 3, tab="left", tabWall="front"),
            make_bin("b", 2, 0, tab="right"),
            make_bin("c", 3, 0, tab="none", tabWall="left"),
        ]
        status, saved = self.call("PUT", path, {"bins": bins})
        self.assertEqual(status, 200, saved)
        self.assertEqual([(b["tab"], b["tabWall"]) for b in saved["bins"]],
                         [("left", "front"), ("right", "back"), ("none", "back")])
        self.assertEqual(self.call("PUT", path, {"bins": [make_bin("a", 0, 0, tab="top")]})[0], 400)
        self.assertEqual(self.call("PUT", path, {"bins": [make_bin("a", 0, 0, tab="left", tabWall="lid")]})[0], 400)
        # Tabs survive an export and import.
        exported = self.call("GET", path + "/export")[1]
        imported = self.call("POST", "/api/import", exported)[1]["layout"]
        self.assertEqual([(b["tab"], b["tabWall"]) for b in imported["bins"]][:2], [("left", "front"), ("right", "back")])

    def test_layouts_survive_a_restart(self):
        layout = self.new_layout(bins=[make_bin("a", 1, 1, 2, 2)])
        self.restart()
        status, loaded = self.call("GET", "/api/layouts/" + layout["id"])
        self.assertEqual(status, 200)
        self.assertEqual(loaded["bins"][0]["w"], 2)
        self.assertEqual(len(self.call("GET", "/api/presets")[1]), 1)  # not re-seeded twice

    def test_rejects_overlaps_and_out_of_bounds(self):
        layout = self.new_layout()
        cases = {
            "overlap": [make_bin("a", 0, 0, 2, 2), make_bin("b", 1, 1)],
            "off the right edge": [make_bin("a", 6, 0, 2, 1)],
            "off the front edge": [make_bin("a", 0, 11, 1, 2)],
            "too wide": [make_bin("a", 0, 0, 7, 1)],
            "zero height": [make_bin("a", 0, 0, 1, 1, 0)],
            "duplicate ids": [make_bin("a", 0, 0), make_bin("a", 1, 0)],
            "negative": [make_bin("a", -1, 0)],
        }
        for name, bins in cases.items():
            status, body = self.call("PUT", "/api/layouts/" + layout["id"], {"bins": bins})
            self.assertEqual(status, 400, name)
            self.assertIn("error", body)
        # Nothing was saved by the failed attempts.
        self.assertEqual(self.call("GET", "/api/layouts/" + layout["id"])[1]["bins"], [])

    def test_conflicting_save_is_refused(self):
        layout = self.new_layout()
        path = "/api/layouts/" + layout["id"]
        self.assertEqual(self.call("PUT", path, {"bins": [make_bin("a", 0, 0)], "baseRev": 1})[0], 200)
        # A second device still on rev 1 must not overwrite rev 2.
        status, body = self.call("PUT", path, {"bins": [make_bin("b", 3, 3)], "baseRev": 1})
        self.assertEqual(status, 409)
        self.assertEqual(body["current"]["bins"][0]["id"], "a")
        # Saving without baseRev is an explicit overwrite.
        status, body = self.call("PUT", path, {"bins": [make_bin("b", 3, 3)]})
        self.assertEqual((status, body["rev"]), (200, 3))

    def test_list_rename_duplicate_delete(self):
        first = self.new_layout("Drawer 1", [make_bin("a", 0, 0)])
        self.new_layout("Drawer 2")

        status, renamed = self.call("PUT", "/api/layouts/" + first["id"], {"name": "Top drawer"})
        self.assertEqual((status, renamed["name"], len(renamed["bins"])), (200, "Top drawer", 1))

        status, copy = self.call("POST", "/api/layouts/" + first["id"] + "/duplicate", {})
        self.assertEqual((status, copy["name"], copy["rev"]), (201, "Top drawer copy", 1))
        self.assertNotEqual(copy["id"], first["id"])
        self.assertEqual(copy["bins"], renamed["bins"])

        listing = self.call("GET", "/api/layouts")[1]
        self.assertEqual(sorted(l["name"] for l in listing), ["Drawer 2", "Top drawer", "Top drawer copy"])
        self.assertEqual({l["name"]: l["binCount"] for l in listing}["Top drawer"], 1)

        self.assertEqual(self.call("DELETE", "/api/layouts/" + first["id"])[0], 200)
        self.assertEqual(self.call("GET", "/api/layouts/" + first["id"])[0], 404)
        self.assertEqual(len(self.call("GET", "/api/layouts")[1]), 2)

    def test_unknown_layout_and_bad_ids(self):
        self.assertEqual(self.call("GET", "/api/layouts/nope")[0], 404)
        self.assertEqual(self.call("GET", "/api/layouts/..%2F..%2Fpresets")[0], 404)
        self.assertEqual(self.call("POST", "/api/layouts", {"name": "x", "presetId": "missing"})[0], 404)
        self.assertEqual(self.call("POST", "/api/layouts", {"name": "", "presetId": ALEX})[0], 400)


class ImportExportTests(ServerCase):
    def test_export_then_import_round_trip(self):
        bins = [make_bin("a", 0, 0, 2, 3, 6, label="Bits"), make_bin("b", 4, 5, 3, 1, 2)]
        layout = self.new_layout("Drawer 1", bins)
        status, exported = self.call("GET", "/api/layouts/" + layout["id"] + "/export")
        self.assertEqual(status, 200)
        self.assertEqual((exported["format"], exported["version"]), ("gridfinity-layout", 1))
        self.assertEqual(exported["grid"]["width"], 7)
        self.assertEqual(len(exported["grid"]["baseplates"]), 6)

        status, result = self.call("POST", "/api/import", exported)
        self.assertEqual(status, 201, result)
        # Same grid already exists, so it is reused instead of duplicated.
        self.assertFalse(result["presetCreated"])
        self.assertEqual(result["layout"]["presetId"], ALEX)
        self.assertEqual(result["layout"]["name"], "Drawer 1 (2)")
        self.assertEqual([(b["x"], b["y"], b["w"], b["d"], b["h"], b["label"]) for b in result["layout"]["bins"]],
                         [(0, 0, 2, 3, 6, "Bits"), (4, 5, 3, 1, 2, "")])

    def test_import_creates_missing_grid(self):
        doc = {
            "format": "gridfinity-layout",
            "version": 1,
            "layout": {"name": "Workbench", "bins": [{"x": 0, "y": 0, "w": 2, "d": 2, "h": 4}]},
            "grid": {"name": "Workbench drawer", "width": 10, "depth": 6, "maxHeightU": 8},
        }
        status, result = self.call("POST", "/api/import", doc)
        self.assertEqual(status, 201, result)
        self.assertTrue(result["presetCreated"])
        self.assertEqual(result["preset"]["width"], 10)
        self.assertTrue(result["layout"]["bins"][0]["id"])  # ids are assigned when missing
        self.assertEqual(len(self.call("GET", "/api/presets")[1]), 2)

    def test_import_rejects_garbage(self):
        self.assertEqual(self.call("POST", "/api/import", {"hello": "world"})[0], 400)
        doc = {
            "format": "gridfinity-layout",
            "version": 1,
            "layout": {"name": "Bad", "bins": [{"x": 2, "y": 0, "w": 2, "d": 1, "h": 3}]},
            "grid": {"name": "Tiny", "width": 3, "depth": 3},
        }
        self.assertEqual(self.call("POST", "/api/import", doc)[0], 400)
        self.assertEqual(self.call("GET", "/api/layouts")[1], [])
        self.assertEqual(len(self.call("GET", "/api/presets")[1]), 1)  # no stray grid left behind


def bin_mesh(w, d, h, tab="none"):
    """A box the size of a w x d bin of h units, with a small shelf under the rim as its tab."""
    sx, sy, sz = w * 42 - 0.5, d * 42 - 0.5, h * 7 + 3.55
    x0, x1, y0, y1, z0, z1 = -sx / 2, sx / 2, -sy / 2, sy / 2, -sz / 2, sz / 2
    points = [(x0, y0, z0), (x1, y0, z0), (x1, y1, z0), (x0, y1, z0), (x0, y0, z1), (x1, y0, z1), (x1, y1, z1), (x0, y1, z1)]
    faces = [(0, 2, 1), (0, 3, 2), (4, 5, 6), (4, 6, 7), (0, 1, 5), (0, 5, 4), (1, 2, 6), (1, 6, 5), (2, 3, 7), (2, 7, 6), (3, 0, 4), (3, 4, 7)]
    if tab != "none":
        left, right = {"full": (x0 + 5, x1 - 5), "left": (x0 + 5, x0 + 38), "right": (x1 - 38, x1 - 5)}[tab]
        points += [(left, y1 - 14, z1 - 5), (right, y1 - 14, z1 - 5), (right, y1 - 5, z1 - 5), (left, y1 - 5, z1 - 5)]
        faces += [(8, 9, 10), (8, 10, 11)]
    return "<vertices>%s</vertices><triangles>%s</triangles>" % (
        "".join('<vertex x="%.4f" y="%.4f" z="%.4f"/>' % p for p in points),
        "".join('<triangle v1="%d" v2="%d" v3="%d"/>' % f for f in faces),
    )


def profile_3mf(w, d, tab="none", heights=(1, 2, 3, 4, 5, 6)):
    """A slicer project like the reference collection's: one plate per height."""
    core = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02"
    prod = "http://schemas.microsoft.com/3dmanufacturing/production/2015/06"
    objects, plates = [], []
    package = io.BytesIO()
    with zipfile.ZipFile(package, "w", zipfile.ZIP_DEFLATED) as archive:
        for index, h in enumerate(heights):
            outer, inner = 2 * index + 2, 2 * index + 1
            archive.writestr(
                "3D/Objects/object_%d.model" % index,
                '<?xml version="1.0"?><model unit="millimeter" xmlns="%s"><resources><object id="%d" type="model"><mesh>%s</mesh></object></resources><build/></model>'
                % (core, inner, bin_mesh(w, d, h, tab)),
            )
            objects.append(
                '<object id="%d" type="model"><components><component p:path="/3D/Objects/object_%d.model" objectid="%d" transform="1 0 0 0 1 0 0 0 1 0 0 0"/></components></object>'
                % (outer, index, inner)
            )
            plates.append(
                '<plate><metadata key="plater_id" value="%d"/><metadata key="plater_name" value="H%d - %s mm"/>'
                '<model_instance><metadata key="object_id" value="%d"/></model_instance></plate>' % (index + 1, h, h * 7 + 3.55, outer)
            )
        archive.writestr(
            "3D/3dmodel.model",
            '<?xml version="1.0"?><model unit="millimeter" xmlns="%s" xmlns:p="%s"><metadata name="Designer">Tester</metadata>'
            '<metadata name="License">BY-SA</metadata><metadata name="ProfileTitle">test profile</metadata>'
            "<resources>%s</resources><build/></model>" % (core, prod, "".join(objects)),
        )
        archive.writestr("Metadata/model_settings.config", '<?xml version="1.0"?><config>%s</config>' % "".join(plates))
    return package.getvalue()


def placed_boxes(package):
    """Where each bin of a generated plate ends up: [(x0, x1, y0, y1, z0, z1)]."""
    core = "{http://schemas.microsoft.com/3dmanufacturing/core/2015/02}"
    root = ET.fromstring(zipfile.ZipFile(io.BytesIO(package)).read("3D/3dmodel.model"))
    meshes = {
        o.get("id"): [(float(v.get("x")), float(v.get("y")), float(v.get("z"))) for v in o.iter(core + "vertex")]
        for o in root.iter(core + "object")
    }
    boxes = []
    for item in root.iter(core + "item"):
        m = [float(v) for v in item.get("transform").split()]
        moved = [
            (x * m[0] + y * m[3] + z * m[6] + m[9], x * m[1] + y * m[4] + z * m[7] + m[10], x * m[2] + y * m[5] + z * m[8] + m[11])
            for x, y, z in meshes[item.get("objectid")]
        ]
        xs, ys, zs = zip(*moved)
        boxes.append(tuple(round(v, 2) for v in (min(xs), max(xs), min(ys), max(ys), min(zs), max(zs))))
    return boxes, len(meshes)


class PlateTests(ServerCase):
    """The bin file library and the 3MF plates built from it."""

    def upload(self, data, name="some file.3mf"):
        request = urllib.request.Request(self.base + "/api/models?name=" + urllib.request.quote(name), data=data, method="POST")
        try:
            with urllib.request.urlopen(request, timeout=10) as response:
                return response.status, json.loads(response.read())
        except urllib.error.HTTPError as err:
            return err.code, json.loads(err.read())

    def plates(self, body):
        return self.call("POST", "/api/plates", body, raw=True)

    def part(self, w, d, h, tab, x, y, turned=False):
        size = (d * 42 - 0.5, w * 42 - 0.5) if turned else (w * 42 - 0.5, d * 42 - 0.5)
        return {"w": w, "d": d, "h": h, "tab": tab, "x": x, "y": y, "width": size[0], "depth": size[1]}

    def test_files_are_recognised_by_their_shape(self):
        self.assertEqual(self.call("GET", "/api/models")[1], [])
        for (w, d, tab), expected in {
            (2, 3, "left"): "02x03_left-tab.3mf", (2, 3, "right"): "02x03_right-tab.3mf",
            (1, 2, "full"): "01x02_with-tab.3mf", (3, 2, "none"): "03x02_no-tab.3mf",
        }.items():
            status, entry = self.upload(profile_3mf(w, d, tab), name="download (7).3mf")
            self.assertEqual(status, 201, entry)
            self.assertEqual((entry["file"], entry["width"], entry["depth"], entry["tab"]), (expected, w, d, tab))
            self.assertEqual((entry["heights"], entry["designer"], entry["license"]), ([1, 2, 3, 4, 5, 6], "Tester", "BY-SA"))
        self.assertEqual(len(self.call("GET", "/api/models")[1]), 4)
        self.assertTrue((self.data_dir / "models" / "02x03_left-tab.3mf").exists())

    def test_rejects_files_that_are_not_bin_profiles(self):
        for junk in (b"not a zip at all", profile_3mf(2, 3)[:200]):
            status, body = self.upload(junk, name="<b>bad</b>.3mf")
            self.assertEqual(status, 400)
            self.assertNotIn("<", body["error"])
        self.assertEqual(self.call("GET", "/api/models")[1], [])
        self.assertEqual([p.name for p in (self.data_dir / "models").glob("*.3mf")], [])

    def test_files_copied_into_the_folder_are_picked_up(self):
        folder = self.data_dir / "models"
        (folder / "whatever name.3mf").write_bytes(profile_3mf(4, 1, "right"))
        (folder / "broken.3mf").write_bytes(b"nope")
        (folder / "._whatever name.3mf").write_bytes(b"macOS metadata, ignored")
        listing = {e["file"]: e for e in self.call("GET", "/api/models")[1]}
        self.assertEqual((listing["whatever name.3mf"]["width"], listing["whatever name.3mf"]["tab"]), (4, "right"))
        self.assertIn("problem", listing["broken.3mf"])
        (folder / "whatever name.3mf").unlink()
        self.assertEqual([e["file"] for e in self.call("GET", "/api/models")[1]], ["broken.3mf"])

    def test_a_plate_puts_every_bin_where_the_planner_did(self):
        self.upload(profile_3mf(2, 3, "left"))
        self.upload(profile_3mf(1, 2, "full"))
        plate = [
            self.part(2, 3, 3, "left", 10, 10),
            self.part(2, 3, 3, "left", 98.5, 10, turned=True),
            self.part(1, 2, 6, "full", 229, 10),
        ]
        status, package, headers = self.plates({"name": "ALEX drawer 1", "bedDepth": 300, "plates": [plate]})
        self.assertEqual(status, 200)
        self.assertIn("ALEX-drawer-1-plate-1.3mf", headers["Content-Disposition"])
        self.assertEqual(headers["X-Skipped-Parts"], "0")
        boxes, mesh_count = placed_boxes(package)
        # y is measured from the front of the bed in the file, from the back in the plan.
        self.assertEqual(boxes, [
            (10.0, 93.5, 164.5, 290.0, 0.0, 24.55),
            (98.5, 224.0, 206.5, 290.0, 0.0, 24.55),
            (229.0, 270.5, 206.5, 290.0, 0.0, 45.55),
        ])
        self.assertEqual(mesh_count, 2)  # the two 2x3 bins share one mesh
        names = zipfile.ZipFile(io.BytesIO(package)).namelist()
        self.assertEqual(names, ["[Content_Types].xml", "_rels/.rels", "3D/3dmodel.model"])
        self.assertIn(b"Bin models by Tester (BY-SA)", zipfile.ZipFile(io.BytesIO(package)).read("3D/3dmodel.model"))

    def test_a_plain_bin_can_use_the_file_for_either_orientation(self):
        self.upload(profile_3mf(3, 2, "none"))
        status, package, _headers = self.plates({"bedDepth": 300, "plates": [[self.part(2, 3, 2, "none", 10, 10)]]})
        self.assertEqual(status, 200)
        self.assertEqual(placed_boxes(package)[0], [(10.0, 93.5, 164.5, 290.0, 0.0, 17.55)])
        # A tab makes the orientation matter: the 3-wide file cannot stand in for a 2-wide tabbed part.
        self.assertEqual(self.plates({"bedDepth": 300, "plates": [[self.part(2, 3, 2, "left", 10, 10)]]})[0], 409)

    def test_several_plates_come_as_a_zip_and_missing_bins_are_counted(self):
        self.upload(profile_3mf(1, 1, "none"))
        plan = [[self.part(1, 1, 3, "none", 10, 10), self.part(5, 5, 3, "none", 60, 10)], [self.part(1, 1, 9, "none", 10, 10)],
                [self.part(1, 1, 4, "none", 10, 10)]]
        status, bundle, headers = self.plates({"name": "Drawer", "bedDepth": 300, "plates": plan})
        self.assertEqual((status, headers["Content-Type"]), (200, "application/zip"))
        # The 5x5 has no file and height 9 is not in the 1x1 file: two bins left out, one plate empty.
        self.assertEqual(headers["X-Skipped-Parts"], "2")
        self.assertEqual(zipfile.ZipFile(io.BytesIO(bundle)).namelist(), ["Drawer-plate-1.3mf", "Drawer-plate-3.3mf"])
        # One plate out of a larger plan keeps its number.
        _status, _one, headers = self.plates({"name": "Drawer", "bedDepth": 300, "plates": [plan[2]], "first": 3, "total": 3})
        self.assertIn("Drawer-plate-3.3mf", headers["Content-Disposition"])

    def test_bad_plate_requests(self):
        self.assertEqual(self.plates({"bedDepth": 300, "plates": []})[0], 400)
        self.assertEqual(self.plates({"bedDepth": 300, "plates": [[{"w": 1}]]})[0], 400)
        self.assertEqual(self.plates({"plates": [[self.part(1, 1, 3, "none", 0, 0)]]})[0], 400)
        self.assertEqual(self.plates({"bedDepth": 300, "plates": [[self.part(1, 1, 3, "none", 0, 0)]]})[0], 409)


class SettingsTests(ServerCase):
    def test_defaults_match_the_k2_pro(self):
        printer = self.call("GET", "/api/settings")[1]["printer"]
        self.assertEqual((printer["bedWidth"], printer["bedDepth"], printer["spacing"], printer["margin"]), (300, 300, 5, 10))

    def test_save_and_validate(self):
        printer = {"name": "Mini", "bedWidth": 180, "bedDepth": 180, "spacing": 4, "margin": 5, "separateColors": True}
        self.assertEqual(self.call("PUT", "/api/settings", {"printer": printer})[0], 200)
        self.assertEqual(self.call("GET", "/api/settings")[1]["printer"], printer)
        self.assertEqual(self.call("PUT", "/api/settings", {"printer": dict(printer, margin=95)})[0], 400)


class StaticTests(ServerCase):
    def test_serves_the_app(self):
        status, body, headers = self.call("GET", "/", raw=True)
        self.assertEqual(status, 200)
        self.assertIn("text/html", headers["Content-Type"])
        self.assertIn(b"<title>", body)

    def test_javascript_has_a_module_friendly_type(self):
        status, _body, headers = self.call("GET", "/js/core/geometry.js", raw=True)
        self.assertEqual(status, 200)
        self.assertTrue(headers["Content-Type"].startswith("text/javascript"))

    def test_gzip_and_etag(self):
        status, body, headers = self.call("GET", "/js/core/geometry.js", headers={"Accept-Encoding": "gzip"}, raw=True)
        self.assertEqual((status, headers["Content-Encoding"]), (200, "gzip"))
        self.assertIn(b"PITCH_MM", gzip.decompress(body))
        status, body, _ = self.call(
            "GET", "/js/core/geometry.js",
            headers={"Accept-Encoding": "gzip", "If-None-Match": headers["ETag"]}, raw=True,
        )
        self.assertEqual((status, body), (304, b""))

    def test_cannot_escape_the_public_folder(self):
        for path in ("/../server/app.py", "/%2e%2e/server/app.py", "/js/../../README.md", "/..%2Fserver%2Fapp.py"):
            self.assertEqual(self.call("GET", path, raw=True)[0], 404, path)

    def test_unknown_paths(self):
        self.assertEqual(self.call("GET", "/nope.js", raw=True)[0], 404)
        self.assertEqual(self.call("GET", "/api/nope")[0], 404)
        self.assertEqual(self.call("POST", "/index.html", {})[0], 405)
        self.assertEqual(self.call("GET", "/api/health")[1], {"ok": True})

    def test_bad_json_body(self):
        request = urllib.request.Request(self.base + "/api/presets", data=b"{nope", method="POST")
        with self.assertRaises(urllib.error.HTTPError) as caught:
            urllib.request.urlopen(request, timeout=5)
        self.assertEqual(caught.exception.code, 400)


if __name__ == "__main__":
    unittest.main()
