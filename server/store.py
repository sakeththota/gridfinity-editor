"""JSON file store.

Everything lives in one directory so a backup is a copy of that directory:

    presets.json          grid presets
    settings.json         printer settings for the print planner
    layouts/<id>.json     one file per saved layout

Files are read on every request (they are tiny), so restoring a backup while
the server runs just works. Writes go to a temp file and are renamed into
place, so a crash can never leave a half-written file behind.
"""
import functools
import json
import os
import sys
import threading
from datetime import datetime, timezone
from pathlib import Path

from .schema import (
    GRID_OPS,
    ApiError,
    bins_fit,
    clean_bins,
    clean_grid,
    clean_printer,
    new_id,
    text,
    transform_bin,
    transform_grid,
    valid_id,
)

EXPORT_FORMAT = "gridfinity-layout"
EXPORT_VERSION = 1

# IKEA ALEX drawer: 7 across, 12 deep. Row 0 is the back of the drawer.
# Baseplate: two rows of 3x5 + 4x5, then a 3x2 + 4x2 strip at the front.
SEED_PRESETS = [
    {
        "id": "ikea-alex-7x12",
        "name": "IKEA ALEX (7x12)",
        "width": 7,
        "depth": 12,
        "maxHeightU": None,
        "baseplates": [
            {"x": 0, "y": 0, "w": 3, "d": 5},
            {"x": 3, "y": 0, "w": 4, "d": 5},
            {"x": 0, "y": 5, "w": 3, "d": 5},
            {"x": 3, "y": 5, "w": 4, "d": 5},
            {"x": 0, "y": 10, "w": 3, "d": 2},
            {"x": 3, "y": 10, "w": 4, "d": 2},
        ],
    }
]

DEFAULT_SETTINGS = {
    "printer": {
        "name": "Creality K2 Pro",
        "bedWidth": 300,
        "bedDepth": 300,
        "spacing": 5,
        "margin": 10,
        "separateColors": False,
    }
}


def now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def locked(method):
    @functools.wraps(method)
    def wrapper(self, *args, **kwargs):
        with self._lock:
            return method(self, *args, **kwargs)

    return wrapper


class Store:
    def __init__(self, data_dir):
        self.dir = Path(data_dir)
        self.layouts_dir = self.dir / "layouts"
        self.presets_file = self.dir / "presets.json"
        self.settings_file = self.dir / "settings.json"
        self._lock = threading.RLock()

        try:
            self.layouts_dir.mkdir(parents=True, exist_ok=True)
            probe = self.dir / ".write-test"
            probe.write_text("ok")
            probe.unlink()
        except OSError as err:
            raise SystemExit(
                "Data directory %s is not writable by uid %s: %s\n"
                "Fix the folder's owner or mount a different volume at that path."
                % (self.dir, os.getuid() if hasattr(os, "getuid") else "?", err)
            )

        if not self.presets_file.exists():
            stamp = now()
            presets = [dict(p, createdAt=stamp, updatedAt=stamp) for p in SEED_PRESETS]
            self._write(self.presets_file, {"version": 1, "presets": presets})

    # ---- files ---------------------------------------------------------

    @staticmethod
    def _read(path, default=None):
        try:
            with open(path, "r", encoding="utf-8") as handle:
                return json.load(handle)
        except FileNotFoundError:
            return default
        except (ValueError, OSError) as err:
            print("warning: could not read %s: %s" % (path, err), file=sys.stderr)
            return default

    @staticmethod
    def _stage(path, data):
        """Write `data` next to `path`; os.replace(tmp, path) then puts it in place."""
        tmp = path.with_name(path.name + ".tmp")
        with open(tmp, "w", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=1)
            handle.flush()
            os.fsync(handle.fileno())
        return tmp

    @classmethod
    def _write(cls, path, data):
        os.replace(cls._stage(path, data), path)

    def _layout_path(self, layout_id):
        if not valid_id(layout_id):
            raise ApiError(404, "Layout not found")
        return self.layouts_dir / (layout_id + ".json")

    def _all_layouts(self):
        layouts = []
        for path in sorted(self.layouts_dir.glob("*.json")):
            doc = self._read(path)
            if isinstance(doc, dict) and doc.get("id") == path.stem and isinstance(doc.get("bins"), list):
                layouts.append(doc)
        return layouts

    def _presets(self):
        doc = self._read(self.presets_file, {})
        presets = doc.get("presets") if isinstance(doc, dict) else None
        return presets if isinstance(presets, list) else []

    def _save_presets(self, presets):
        self._write(self.presets_file, {"version": 1, "presets": presets})

    @staticmethod
    def _unique_name(name, taken):
        if name not in taken:
            return name
        counter = 2
        while "%s (%d)" % (name, counter) in taken:
            counter += 1
        return "%s (%d)" % (name, counter)

    # ---- grid presets --------------------------------------------------

    @locked
    def list_presets(self):
        return self._presets()

    def _preset(self, preset_id):
        for preset in self._presets():
            if preset.get("id") == preset_id:
                return preset
        raise ApiError(404, "Grid preset not found")

    @locked
    def create_preset(self, data):
        grid = clean_grid(data)
        stamp = now()
        preset = dict(grid, id=new_id(), createdAt=stamp, updatedAt=stamp)
        self._save_presets(self._presets() + [preset])
        return preset

    @locked
    def update_preset(self, preset_id, data):
        grid = clean_grid(data)
        presets = self._presets()
        for index, existing in enumerate(presets):
            if existing.get("id") == preset_id:
                break
        else:
            raise ApiError(404, "Grid preset not found")

        # Shrinking a grid must not push saved bins outside it.
        blocked = [
            layout["name"]
            for layout in self._all_layouts()
            if layout.get("presetId") == preset_id and not bins_fit(layout["bins"], grid)
        ]
        if blocked:
            raise ApiError(
                409,
                "Bins in %s would no longer fit on this grid. Move or delete them first."
                % ", ".join('"%s"' % name for name in blocked),
                layouts=blocked,
            )

        presets[index] = dict(existing, **grid, updatedAt=now())
        self._save_presets(presets)
        return presets[index]

    @locked
    def transform_preset(self, preset_id, data):
        """Turn or mirror a grid together with its baseplate pieces and the bins
        of every layout on it, so everything keeps its place relative to the rest."""
        op = data.get("op") if isinstance(data, dict) else None
        if op not in GRID_OPS:
            raise ApiError(400, "Unknown transform. Use one of: %s" % ", ".join(GRID_OPS))
        presets = self._presets()
        index = next((i for i, p in enumerate(presets) if p.get("id") == preset_id), None)
        if index is None:
            raise ApiError(404, "Grid preset not found")

        old = presets[index]
        stamp = now()
        try:
            presets[index] = dict(transform_grid(old, op), updatedAt=stamp)
            layouts = []
            for layout in self._all_layouts():
                if layout.get("presetId") != preset_id:
                    continue
                layout["bins"] = [transform_bin(b, op, old["width"], old["depth"]) for b in layout["bins"]]
                layout["rev"] = int(layout.get("rev", 1)) + 1
                layout["updatedAt"] = stamp
                layouts.append(layout)
        except (KeyError, TypeError):
            raise ApiError(409, "A saved file for this grid is damaged, so nothing was changed")

        # Write every new file first, then swap them all in: the moment in which
        # the grid and its layouts disagree is a handful of renames long.
        staged = [(self._stage(self._layout_path(l["id"]), l), self._layout_path(l["id"])) for l in layouts]
        staged.append((self._stage(self.presets_file, {"version": 1, "presets": presets}), self.presets_file))
        for tmp, path in staged:
            os.replace(tmp, path)
        return {"preset": presets[index], "layouts": len(layouts)}

    @locked
    def delete_preset(self, preset_id):
        presets = self._presets()
        if not any(p.get("id") == preset_id for p in presets):
            raise ApiError(404, "Grid preset not found")
        used_by = [l["name"] for l in self._all_layouts() if l.get("presetId") == preset_id]
        if used_by:
            raise ApiError(
                409,
                "This grid is used by %s. Delete those layouts first."
                % ", ".join('"%s"' % name for name in used_by),
                layouts=used_by,
            )
        self._save_presets([p for p in presets if p.get("id") != preset_id])
        return {"ok": True}

    # ---- layouts -------------------------------------------------------

    @staticmethod
    def _summary(layout):
        return {
            "id": layout["id"],
            "name": layout.get("name", ""),
            "presetId": layout.get("presetId"),
            "binCount": len(layout.get("bins", [])),
            "rev": layout.get("rev", 1),
            "createdAt": layout.get("createdAt"),
            "updatedAt": layout.get("updatedAt"),
        }

    @locked
    def list_layouts(self):
        layouts = [self._summary(l) for l in self._all_layouts()]
        layouts.sort(key=lambda l: l["updatedAt"] or "", reverse=True)
        return layouts

    @locked
    def get_layout(self, layout_id):
        doc = self._read(self._layout_path(layout_id))
        if not isinstance(doc, dict) or not isinstance(doc.get("bins"), list):
            raise ApiError(404, "Layout not found")
        return doc

    @locked
    def create_layout(self, data):
        if not isinstance(data, dict):
            raise ApiError(400, "Layout must be an object")
        grid = self._preset(data.get("presetId"))
        stamp = now()
        layout = {
            "id": new_id(),
            "name": text(data.get("name"), "Layout name", 80, required=True),
            "presetId": grid["id"],
            "bins": clean_bins(data.get("bins") or [], grid),
            "rev": 1,
            "createdAt": stamp,
            "updatedAt": stamp,
        }
        self._write(self._layout_path(layout["id"]), layout)
        return layout

    @locked
    def update_layout(self, layout_id, data):
        """Update any of name / presetId / bins.

        If the client sends `baseRev` and the layout has moved on since, the
        save is refused with 409 and the current version, so two devices
        editing the same layout cannot silently overwrite each other.
        """
        if not isinstance(data, dict):
            raise ApiError(400, "Layout must be an object")
        layout = self.get_layout(layout_id)
        base_rev = data.get("baseRev")
        if base_rev is not None and base_rev != layout.get("rev"):
            raise ApiError(409, "This layout was changed somewhere else", current=layout)

        if "name" in data:
            layout["name"] = text(data.get("name"), "Layout name", 80, required=True)
        if "presetId" in data:
            layout["presetId"] = self._preset(data.get("presetId"))["id"]
        grid = self._preset(layout.get("presetId"))
        bins = data["bins"] if "bins" in data else layout["bins"]
        layout["bins"] = clean_bins(bins, grid)
        layout["rev"] = int(layout.get("rev", 1)) + 1
        layout["updatedAt"] = now()
        self._write(self._layout_path(layout_id), layout)
        return layout

    @locked
    def duplicate_layout(self, layout_id, data=None):
        source = self.get_layout(layout_id)
        taken = {l["name"] for l in self._all_layouts()}
        wanted = text((data or {}).get("name"), "Layout name", 80) or source.get("name", "Layout") + " copy"
        stamp = now()
        copy = dict(
            source,
            id=new_id(),
            name=self._unique_name(wanted[:74], taken),
            rev=1,
            createdAt=stamp,
            updatedAt=stamp,
        )
        self._write(self._layout_path(copy["id"]), copy)
        return copy

    @locked
    def delete_layout(self, layout_id):
        path = self._layout_path(layout_id)
        if not path.exists():
            raise ApiError(404, "Layout not found")
        path.unlink()
        return {"ok": True}

    # ---- import / export -----------------------------------------------

    @locked
    def export_layout(self, layout_id):
        layout = self.get_layout(layout_id)
        grid = self._preset(layout.get("presetId"))
        return {
            "format": EXPORT_FORMAT,
            "version": EXPORT_VERSION,
            "exportedAt": now(),
            "layout": {"name": layout["name"], "bins": layout["bins"]},
            "grid": {key: grid.get(key) for key in ("name", "width", "depth", "maxHeightU", "baseplates")},
        }

    @locked
    def import_layout(self, doc):
        """Create a layout from an export file, reusing an identical grid preset."""
        if not isinstance(doc, dict) or doc.get("format") != EXPORT_FORMAT:
            raise ApiError(400, "This is not a Gridfinity layout export file")
        if doc.get("version") != EXPORT_VERSION:
            raise ApiError(400, "This export file is from a newer version of the editor")
        grid = clean_grid(doc.get("grid"))
        source = doc.get("layout")
        if not isinstance(source, dict):
            raise ApiError(400, "The file has no layout in it")
        bins = clean_bins(source.get("bins") or [], grid, assign_ids=True)
        name = text(source.get("name"), "Layout name", 80) or "Imported layout"

        def same_shape(preset):
            return all(preset.get(k) == grid[k] for k in ("width", "depth", "maxHeightU", "baseplates"))

        presets = self._presets()
        matches = [p for p in presets if same_shape(p)]
        preset = next((p for p in matches if p.get("name") == grid["name"]), matches[0] if matches else None)
        created = preset is None
        if created:
            stamp = now()
            grid["name"] = self._unique_name(grid["name"][:74], {p.get("name") for p in presets})
            preset = dict(grid, id=new_id(), createdAt=stamp, updatedAt=stamp)
            self._save_presets(presets + [preset])

        stamp = now()
        layout = {
            "id": new_id(),
            "name": self._unique_name(name[:74], {l["name"] for l in self._all_layouts()}),
            "presetId": preset["id"],
            "bins": bins,
            "rev": 1,
            "createdAt": stamp,
            "updatedAt": stamp,
        }
        self._write(self._layout_path(layout["id"]), layout)
        return {"layout": layout, "preset": preset, "presetCreated": created}

    # ---- settings ------------------------------------------------------

    @locked
    def get_settings(self):
        saved = self._read(self.settings_file, {})
        printer = dict(DEFAULT_SETTINGS["printer"])
        if isinstance(saved, dict) and isinstance(saved.get("printer"), dict):
            printer.update(saved["printer"])
        try:
            printer = clean_printer(printer)
        except ApiError:
            printer = dict(DEFAULT_SETTINGS["printer"])
        return {"printer": printer}

    @locked
    def save_settings(self, data):
        if not isinstance(data, dict):
            raise ApiError(400, "Settings must be an object")
        settings = {"printer": clean_printer(data.get("printer"))}
        self._write(self.settings_file, settings)
        return settings
