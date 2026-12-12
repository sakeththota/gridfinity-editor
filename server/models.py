"""Bin model library and print-plate generation.

The library is a folder of 3MF files (DATA_DIR/models). Each file is a slicer
project for one bin footprint and tab variant with one plate per height, as
published in the reference collection ("Ultimate Gridfinity Bins Collection"
by ABDELat on MakerWorld). Files are recognised by their geometry, not their
name: the footprint comes from the mesh size, the tab from where material
sits just under the rim.

From those meshes the server builds plain 3MF files, one per print plate,
with every bin already in the position the print planner gave it.
"""
import io
import json
import re
import threading
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

from .schema import ApiError

CORE = "{http://schemas.microsoft.com/3dmanufacturing/core/2015/02}"
PRODUCTION = "{http://schemas.microsoft.com/3dmanufacturing/production/2015/06}"
MAIN_MODEL = "3D/3dmodel.model"
PLATE_CONFIG = "Metadata/model_settings.config"

PITCH_MM = 42.0
BIN_GAP_MM = 0.5
UNIT_MM = 7.0
LIP_MM = 3.55  # the reference bins are 7 mm per unit plus this stacking lip
MAX_UPLOAD_BYTES = 64 * 1024 * 1024

_VERTEX = re.compile(rb'<vertex\s+x="([^"]+)"\s+y="([^"]+)"\s+z="([^"]+)"')
_PLATE_HEIGHT = re.compile(r"^\s*H(\d+)\b")
_SAFE_NAME = re.compile(r"[^A-Za-z0-9._-]+")
_IDENTITY = [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0]

CONTENT_TYPES_XML = (
    '<?xml version="1.0" encoding="UTF-8"?>\n'
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    '<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>'
    "</Types>\n"
)
RELS_XML = (
    '<?xml version="1.0" encoding="UTF-8"?>\n'
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    '<Relationship Target="/3D/3dmodel.model" Id="rel0" '
    'Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>'
    "</Relationships>\n"
)


class ModelError(Exception):
    """A 3MF file that cannot be used as a bin profile."""


# ---- reading meshes ------------------------------------------------------


def mesh_of(model_bytes, object_id):
    """The text between <mesh> and </mesh> of one object in a .model file."""
    start_from = 0
    found = re.search(rb'<object\b[^>]*\bid="' + re.escape(object_id.encode()) + rb'"', model_bytes)
    if found:
        start_from = found.end()
    start = model_bytes.find(b"<mesh>", start_from)
    end = model_bytes.find(b"</mesh>", start)
    if start < 0 or end < 0:
        raise ModelError("an object has no mesh")
    return model_bytes[start + len(b"<mesh>"):end]


def points_of(mesh):
    try:
        points = [(float(x), float(y), float(z)) for x, y, z in _VERTEX.findall(mesh)]
    except ValueError:
        raise ModelError("a mesh has unreadable coordinates")
    if len(points) < 4:
        raise ModelError("a mesh has no vertices")
    return points


def box_of(points):
    xs, ys, zs = zip(*points)
    return (min(xs), min(ys), min(zs), max(xs), max(ys), max(zs))


def cells_of(length_mm):
    """Grid cells for an outer length (a 3-cell side measures 3 * 42 - 0.5 mm), or None."""
    cells = int(round((length_mm + BIN_GAP_MM) / PITCH_MM))
    if cells < 1 or abs(length_mm - (cells * PITCH_MM - BIN_GAP_MM)) > 0.6:
        return None
    return cells


def units_of(height_mm):
    """Height units for an overall height, with or without the stacking lip, or None."""
    for lip in (LIP_MM, 0.0):
        units = int(round((height_mm - lip) / UNIT_MM))
        if units >= 1 and abs(height_mm - (units * UNIT_MM + lip)) <= 0.35:
            return units
    return None


def tab_of(points, box):
    """Which label tab a bin has: 'none', 'full', 'left' or 'right'.

    A tab is material inside the bin just below the rim. The walls and the
    stacking lip stay within a few mm of the outside, so anything further in
    and near the top is a tab. Left and right are as seen with the tab wall on
    the far side.
    """
    min_x, min_y, _min_z, max_x, max_y, max_z = box
    inside = [
        (x, y)
        for x, y, z in points
        if min_x + 4 < x < max_x - 4 and min_y + 4 < y < max_y - 4 and max_z - 16 < z < max_z - 4
    ]
    if len(inside) < 4:
        return "none"
    xs = [p[0] for p in inside]
    ys = [p[1] for p in inside]
    if max(xs) - min(xs) > 0.7 * (max_x - min_x - 8):
        return "full"
    on_far_wall = (min(ys) + max(ys)) / 2 > (min_y + max_y) / 2
    on_low_x = (min(xs) + max(xs)) / 2 < (min_x + max_x) / 2
    return "left" if on_low_x == on_far_wall else "right"


def _is_identity(transform):
    if not transform:
        return True
    try:
        values = [float(v) for v in transform.split()]
    except ValueError:
        return False
    return len(values) == 12 and all(abs(a - b) < 1e-6 for a, b in zip(values, _IDENTITY))


def _objects(archive):
    """Printable objects in a 3MF: id -> (file inside the zip, object id in that file)."""
    root = ET.fromstring(archive.read(MAIN_MODEL))
    objects = {}
    for obj in root.iter(CORE + "object"):
        if obj.find(CORE + "mesh") is not None:
            objects[obj.get("id")] = (MAIN_MODEL, obj.get("id"))
            continue
        parts = obj.findall(CORE + "components/" + CORE + "component")
        if len(parts) != 1 or not _is_identity(parts[0].get("transform")):
            continue  # assemblies are not single bins
        path = (parts[0].get(PRODUCTION + "path") or MAIN_MODEL).lstrip("/")
        objects[obj.get("id")] = (path, parts[0].get("objectid"))
    meta = {m.get("name"): (m.text or "").strip() for m in root.findall(CORE + "metadata")}
    return objects, meta


def _plates(archive, objects):
    """(plate name, object id) for every plate that holds exactly one object."""
    if PLATE_CONFIG not in archive.namelist():
        return [("", object_id) for object_id in objects]
    config = ET.fromstring(archive.read(PLATE_CONFIG))
    plates = []
    for plate in config.findall("plate"):
        name = ""
        for item in plate.findall("metadata"):
            if item.get("key") == "plater_name":
                name = item.get("value") or ""
        instances = plate.findall("model_instance")
        if len(instances) != 1:
            continue
        for item in instances[0].findall("metadata"):
            if item.get("key") == "object_id" and item.get("value") in objects:
                plates.append((name, item.get("value")))
    return plates


def describe(path):
    """What a 3MF file offers: footprint, tab variant and the heights it contains."""
    try:
        with zipfile.ZipFile(path) as archive:
            if MAIN_MODEL not in archive.namelist():
                raise ModelError("it is not a 3MF model file")
            objects, meta = _objects(archive)
            plates = _plates(archive, objects)
            if not plates:
                raise ModelError("it has no plates with a single bin on them")

            def measure(object_id):
                file, inner_id = objects[object_id]
                points = points_of(mesh_of(archive.read(file), inner_id))
                return points, box_of(points)

            # Plates named "H3 - 24,55mm" give the height without opening every
            # mesh; otherwise each mesh is measured.
            heights = {}
            for name, object_id in plates:
                named = _PLATE_HEIGHT.match(name)
                if named:
                    units = int(named.group(1))
                else:
                    _points, box = measure(object_id)
                    units = units_of(box[5] - box[2])
                if units and str(units) not in heights:
                    file, inner_id = objects[object_id]
                    heights[str(units)] = {"file": file, "object": inner_id}
            if not heights:
                raise ModelError("no plate holds a bin of a whole number of height units")

            tallest = max(heights, key=int)
            points = points_of(mesh_of(archive.read(heights[tallest]["file"]), heights[tallest]["object"]))
            box = box_of(points)
            width = cells_of(box[3] - box[0])
            depth = cells_of(box[4] - box[1])
            if not width or not depth:
                raise ModelError("its footprint is not a whole number of 42 mm cells")
            return {
                "width": width,
                "depth": depth,
                "tab": tab_of(points, box),
                "heights": heights,
                "title": meta.get("ProfileTitle") or meta.get("Title") or "",
                "designer": meta.get("Designer") or "",
                "license": meta.get("License") or "",
            }
    except (zipfile.BadZipFile, ET.ParseError, KeyError, OSError):
        raise ModelError("it is not a readable 3MF project file")


# ---- the library -----------------------------------------------------------


def variant_name(entry):
    tab = {"none": "no-tab", "full": "with-tab", "left": "left-tab", "right": "right-tab"}[entry["tab"]]
    return "%02dx%02d %s" % (entry["width"], entry["depth"], tab)


class ModelLibrary:
    def __init__(self, directory):
        self.dir = Path(directory)
        self.dir.mkdir(parents=True, exist_ok=True)
        self.index_file = self.dir / "index.json"
        self._lock = threading.RLock()
        self._meshes = {}  # (file, height) -> (mesh text, box), a small cache

    def _load_index(self):
        try:
            with open(self.index_file, "r", encoding="utf-8") as handle:
                index = json.load(handle)
            return index if isinstance(index, dict) else {}
        except (OSError, ValueError):
            return {}

    def scan(self):
        """Bring the index in line with the folder; returns the usable entries.

        Files are only re-read when their size or date changed, so copying a
        whole collection into the folder costs one slow request, once.
        """
        with self._lock:
            index = self._load_index()
            fresh = {}
            for path in sorted(self.dir.glob("*.3mf")):
                if path.name.startswith("."):
                    continue  # macOS metadata files that ride along in tar archives
                stat = path.stat()
                known = index.get(path.name)
                if known and known.get("bytes") == stat.st_size and known.get("mtime") == stat.st_mtime_ns:
                    fresh[path.name] = known
                    continue
                entry = {"bytes": stat.st_size, "mtime": stat.st_mtime_ns}
                try:
                    entry.update(describe(path))
                except ModelError as err:
                    entry["problem"] = str(err)
                fresh[path.name] = entry
            if fresh != index:
                tmp = self.index_file.with_name("index.json.tmp")
                with open(tmp, "w", encoding="utf-8") as handle:
                    json.dump(fresh, handle, indent=1)
                tmp.replace(self.index_file)
                self._meshes.clear()
            return fresh

    def listing(self):
        entries = []
        for name, entry in self.scan().items():
            if "problem" in entry:
                entries.append({"file": name, "bytes": entry["bytes"], "problem": entry["problem"]})
                continue
            entries.append({
                "file": name,
                "bytes": entry["bytes"],
                "width": entry["width"],
                "depth": entry["depth"],
                "tab": entry["tab"],
                "heights": sorted(int(h) for h in entry["heights"]),
                "title": entry["title"],
                "designer": entry["designer"],
                "license": entry["license"],
            })
        return entries

    def add(self, name, data):
        """Store an uploaded 3MF under a name that says what it is."""
        if len(data) > MAX_UPLOAD_BYTES:
            raise ApiError(413, "That file is too large")
        with self._lock:
            tmp = self.dir / ".upload.tmp"
            tmp.write_bytes(data)
            try:
                info = describe(tmp)
            except ModelError as err:
                tmp.unlink()
                shown = _SAFE_NAME.sub("_", name or "file")[:80]
                raise ApiError(400, "%s cannot be used: %s" % (shown, err))
            target = self.dir / (variant_name(info).replace(" ", "_") + ".3mf")
            tmp.replace(target)
            return next(e for e in self.listing() if e["file"] == target.name)

    def _find(self, entries, part):
        """The library file for a part {w, d, tab}: w is the side with the tab."""
        want = (part["w"], part["d"], part["tab"])
        options = [want] if part["tab"] != "none" else [want, (part["d"], part["w"], "none")]
        for name, entry in entries.items():
            if "problem" in entry or str(part["h"]) not in entry["heights"]:
                continue
            if (entry["width"], entry["depth"], entry["tab"]) in options:
                return name, entry
        return None, None

    def _mesh(self, name, entry, height):
        key = (name, height)
        if key not in self._meshes:
            source = entry["heights"][str(height)]
            with zipfile.ZipFile(self.dir / name) as archive:
                mesh = mesh_of(archive.read(source["file"]), source["object"])
            if len(self._meshes) > 60:
                self._meshes.clear()
            self._meshes[key] = (mesh, box_of(points_of(mesh)))
        return self._meshes[key]

    # ---- plates ----------------------------------------------------------

    def plate_3mf(self, title, bed_depth, items, entries):
        """A 3MF with every item placed. Items are {w, d, h, tab, x, y, width, depth}:
        the part, and the rectangle the planner gave it on the bed in mm
        (x from the left edge, y from the back edge, as drawn in the app)."""
        objects = []  # (object id, name, mesh text)
        ids = {}
        build = []
        missing = []
        used = {}
        for item in items:
            name, entry = self._find(entries, item)
            if not name:
                missing.append(item)
                continue
            mesh, box = self._mesh(name, entry, item["h"])
            used[name] = entry
            key = (name, item["h"])
            if key not in ids:
                ids[key] = len(objects) + 1
                objects.append((ids[key], "%s H%d" % (variant_name(entry), item["h"]), mesh))

            size_x, size_y = box[3] - box[0], box[4] - box[1]
            mid_x, mid_y = (box[0] + box[3]) / 2, (box[1] + box[4]) / 2
            centre_x = item["x"] + item["width"] / 2
            centre_y = bed_depth - (item["y"] + item["depth"] / 2)  # slicers measure y from the front
            if abs(size_x - item["width"]) <= 0.6 and abs(size_y - item["depth"]) <= 0.6:
                turn = "1 0 0 0 1 0 0 0 1"
                shift_x, shift_y = centre_x - mid_x, centre_y - mid_y
            elif abs(size_y - item["width"]) <= 0.6 and abs(size_x - item["depth"]) <= 0.6:
                turn = "0 1 0 -1 0 0 0 0 1"  # a quarter turn about the vertical axis
                shift_x, shift_y = centre_x + mid_y, centre_y - mid_x
            else:
                missing.append(item)
                continue
            build.append('  <item objectid="%d" transform="%s %.4f %.4f %.4f"/>' % (ids[key], turn, shift_x, shift_y, -box[2]))

        if not build:
            return None, missing

        header = (
            '<?xml version="1.0" encoding="UTF-8"?>\n'
            '<model unit="millimeter" xml:lang="en-US" '
            'xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">\n'
            ' <metadata name="Title">%s</metadata>\n'
            ' <metadata name="Application">Gridfinity layout editor</metadata>\n'
            ' <metadata name="Description">%s</metadata>\n'
            " <resources>\n"
        ) % (_xml(title), _xml(_credits(used)))
        model = io.BytesIO()
        model.write(header.encode("utf-8"))
        for object_id, name, mesh in objects:
            model.write(('  <object id="%d" name="%s" type="model">\n   <mesh>' % (object_id, _xml(name))).encode("utf-8"))
            model.write(mesh)
            model.write(b"</mesh>\n  </object>\n")
        model.write((" </resources>\n <build>\n%s\n </build>\n</model>\n" % "\n".join(build)).encode("utf-8"))

        package = io.BytesIO()
        with zipfile.ZipFile(package, "w", zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("[Content_Types].xml", CONTENT_TYPES_XML)
            archive.writestr("_rels/.rels", RELS_XML)
            archive.writestr(MAIN_MODEL, model.getvalue())
        return package.getvalue(), missing

    def build_plates(self, data):
        """One 3MF per plate. A single plate comes back as a .3mf, several as a .zip."""
        if not isinstance(data, dict) or not isinstance(data.get("plates"), list) or not data["plates"]:
            raise ApiError(400, "No plates to build")
        if len(data["plates"]) > 200:
            raise ApiError(400, "Too many plates")
        name = _SAFE_NAME.sub("-", str(data.get("name") or "layout")).strip("-")[:60] or "layout"
        bed_depth = _number(data.get("bedDepth"), "Bed depth", 50, 2000)
        # "first" and "total" let one plate of a larger plan keep its number.
        first = int(_number(data.get("first", 1), "First plate", 1, 10000))
        total = int(_number(data.get("total", first + len(data["plates"]) - 1), "Plate count", 1, 10000))
        plates = []
        for plate in data["plates"]:
            if not isinstance(plate, list) or len(plate) > 2000:
                raise ApiError(400, "A plate must be a list of parts")
            plates.append([_clean_item(item) for item in plate])

        with self._lock:
            entries = self.scan()
            files = []
            missing = []
            for number, items in enumerate(plates, start=first):
                title = "%s, plate %d of %d" % (name, number, total)
                package, absent = self.plate_3mf(title, bed_depth, items, entries)
                missing.extend(absent)
                if package:
                    files.append(("%s-plate-%d.3mf" % (name, number), package))
        if not files:
            raise ApiError(409, "None of these bins has a print file in the library yet")

        skipped = len(missing)
        if len(files) == 1:
            return files[0][0], "model/3mf", files[0][1], skipped
        bundle = io.BytesIO()
        with zipfile.ZipFile(bundle, "w", zipfile.ZIP_STORED) as archive:  # the 3MFs are already compressed
            for file_name, package in files:
                archive.writestr(file_name, package)
        return "%s-plates.zip" % name, "application/zip", bundle.getvalue(), skipped


def _xml(text):
    return str(text).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;")


def _credits(entries):
    """Attribution for the bin models, as their licences ask."""
    credits = sorted({
        "%s (%s)" % (e["designer"], e["license"]) if e.get("license") else e["designer"]
        for e in entries.values()
        if e.get("designer")
    })
    return "Bin models by " + ", ".join(credits) if credits else "Arranged by the Gridfinity layout editor"


def _number(value, name, lo, hi):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not lo <= value <= hi:
        raise ApiError(400, "%s must be a number between %g and %g" % (name, lo, hi))
    return float(value)


def _clean_item(item):
    if not isinstance(item, dict):
        raise ApiError(400, "A part must be an object")
    for key in ("w", "d", "h"):
        if isinstance(item.get(key), bool) or not isinstance(item.get(key), int) or not 1 <= item[key] <= 100:
            raise ApiError(400, "Part %s must be a whole number" % key)
    if item.get("tab") not in ("none", "full", "left", "right"):
        raise ApiError(400, "Part tab must be none, full, left or right")
    clean = {"w": item["w"], "d": item["d"], "h": item["h"], "tab": item["tab"]}
    for key in ("x", "y", "width", "depth"):
        clean[key] = _number(item.get(key), "Part " + key, -5000, 5000)
    return clean
