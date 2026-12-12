"""Validation for everything a client can send.

Each function returns clean data or raises ApiError with a message that is
safe to show to the user. The same limits live in public/js/core/geometry.js.
"""
import math
import re
import secrets

MAX_GRID_CELLS = 40
MAX_BIN_CELLS = 6
MAX_HEIGHT_U = 40
MAX_BASEPLATES = 200
DEFAULT_BIN_COLOR = "#4f8ef7"

# Label tabs. A tab sits on one wall of a bin, at its left or right end as
# seen with that wall on the far side (the naming used by common bin files).
TABS = ("none", "left", "right")
TAB_WALLS = ("back", "right", "front", "left")  # clockwise, seen from above

# Ways to turn or mirror a whole grid with everything on it.
GRID_OPS = ("rotate-cw", "rotate-ccw", "rotate-180", "flip-front-back", "flip-left-right")
_QUARTER_TURNS = {"rotate-cw": 1, "rotate-180": 2, "rotate-ccw": 3}

_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,40}$")
_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")


class ApiError(Exception):
    """An error with an HTTP status and a user-facing message."""

    def __init__(self, status, message, **extra):
        super().__init__(message)
        self.status = status
        self.message = message
        self.extra = extra


def new_id():
    return secrets.token_hex(6)


def valid_id(value):
    return isinstance(value, str) and bool(_ID_RE.match(value))


def whole(value, name, lo, hi):
    """A whole number within [lo, hi]. Accepts 3 and 3.0, rejects true and "3"."""
    ok = isinstance(value, (int, float)) and not isinstance(value, bool)
    if not ok or not math.isfinite(value) or value != int(value):
        raise ApiError(400, "%s must be a whole number" % name)
    value = int(value)
    if not lo <= value <= hi:
        raise ApiError(400, "%s must be between %d and %d" % (name, lo, hi))
    return value


def number(value, name, lo, hi):
    ok = isinstance(value, (int, float)) and not isinstance(value, bool)
    if not ok or not math.isfinite(value):
        raise ApiError(400, "%s must be a number" % name)
    if not lo <= value <= hi:
        raise ApiError(400, "%s must be between %g and %g" % (name, lo, hi))
    return int(value) if value == int(value) else round(float(value), 2)


def text(value, name, max_len, required=False):
    if value is None:
        value = ""
    if not isinstance(value, str):
        raise ApiError(400, "%s must be text" % name)
    value = value.strip()
    if required and not value:
        raise ApiError(400, "%s is required" % name)
    if len(value) > max_len:
        raise ApiError(400, "%s is too long (max %d characters)" % (name, max_len))
    return value


def choice(value, name, options, default):
    if value is None:
        return default
    if value not in options:
        raise ApiError(400, "%s must be one of: %s" % (name, ", ".join(options)))
    return value


def overlaps(a, b):
    return (
        a["x"] < b["x"] + b["w"]
        and b["x"] < a["x"] + a["w"]
        and a["y"] < b["y"] + b["d"]
        and b["y"] < a["y"] + a["d"]
    )


def in_grid(rect, grid):
    return (
        rect["x"] >= 0
        and rect["y"] >= 0
        and rect["x"] + rect["w"] <= grid["width"]
        and rect["y"] + rect["d"] <= grid["depth"]
    )


def bins_fit(bins, grid):
    return all(in_grid(b, grid) for b in bins)


def clean_grid(data):
    """A grid preset: size in cells, optional max bin height, baseplate pieces."""
    if not isinstance(data, dict):
        raise ApiError(400, "Grid must be an object")
    grid = {
        "name": text(data.get("name"), "Grid name", 80, required=True),
        "width": whole(data.get("width"), "Width", 1, MAX_GRID_CELLS),
        "depth": whole(data.get("depth"), "Depth", 1, MAX_GRID_CELLS),
        "maxHeightU": None,
        "baseplates": [],
    }
    max_height = data.get("maxHeightU")
    if max_height not in (None, ""):
        grid["maxHeightU"] = whole(max_height, "Max bin height", 1, MAX_HEIGHT_U)

    raw = data.get("baseplates") or []
    if not isinstance(raw, list) or len(raw) > MAX_BASEPLATES:
        raise ApiError(400, "Baseplates must be a list of at most %d pieces" % MAX_BASEPLATES)
    for index, item in enumerate(raw):
        where = "Baseplate piece %d" % (index + 1)
        if not isinstance(item, dict):
            raise ApiError(400, "%s is not an object" % where)
        piece = {
            "x": whole(item.get("x"), where + " column", 0, MAX_GRID_CELLS - 1),
            "y": whole(item.get("y"), where + " row", 0, MAX_GRID_CELLS - 1),
            "w": whole(item.get("w"), where + " width", 1, MAX_GRID_CELLS),
            "d": whole(item.get("d"), where + " depth", 1, MAX_GRID_CELLS),
        }
        if not in_grid(piece, grid):
            raise ApiError(400, "%s sticks out of the grid" % where)
        if any(overlaps(piece, other) for other in grid["baseplates"]):
            raise ApiError(400, "%s overlaps another piece" % where)
        grid["baseplates"].append(piece)
    return grid


def clean_bins(data, grid, assign_ids=False):
    """Bins for a layout on `grid`: inside the grid, not overlapping, unique ids."""
    if not isinstance(data, list):
        raise ApiError(400, "Bins must be a list")
    if len(data) > grid["width"] * grid["depth"]:
        raise ApiError(400, "There are more bins than grid cells")
    bins = []
    seen = set()
    for index, item in enumerate(data):
        where = "Bin %d" % (index + 1)
        if not isinstance(item, dict):
            raise ApiError(400, "%s is not an object" % where)
        bin_id = item.get("id")
        if not valid_id(bin_id) or bin_id in seen:
            if not assign_ids:
                raise ApiError(400, "%s has a missing or duplicate id" % where)
            bin_id = new_id()
        seen.add(bin_id)
        color = item.get("color")
        clean = {
            "id": bin_id,
            "x": whole(item.get("x"), where + " column", 0, MAX_GRID_CELLS - 1),
            "y": whole(item.get("y"), where + " row", 0, MAX_GRID_CELLS - 1),
            "w": whole(item.get("w"), where + " width", 1, MAX_BIN_CELLS),
            "d": whole(item.get("d"), where + " depth", 1, MAX_BIN_CELLS),
            "h": whole(item.get("h"), where + " height", 1, MAX_HEIGHT_U),
            "label": text(item.get("label"), where + " label", 80),
            "color": color.lower() if isinstance(color, str) and _COLOR_RE.match(color) else DEFAULT_BIN_COLOR,
            "note": text(item.get("note"), where + " note", 500),
            "tab": choice(item.get("tab"), where + " tab", TABS, "none"),
            "tabWall": choice(item.get("tabWall"), where + " tab wall", TAB_WALLS, "back"),
        }
        if clean["tab"] == "none":
            clean["tabWall"] = "back"
        if not in_grid(clean, grid):
            raise ApiError(400, "%s sticks out of the grid" % where)
        if any(overlaps(clean, other) for other in bins):
            raise ApiError(400, "%s overlaps another bin" % where)
        bins.append(clean)
    return bins


def transform_rect(rect, op, width, depth):
    """Where a rectangle ends up when its width x depth grid is turned or mirrored."""
    x, y, w, d = rect["x"], rect["y"], rect["w"], rect["d"]
    if op == "rotate-cw":  # the back-left corner goes to the back-right
        moved = {"x": depth - y - d, "y": x, "w": d, "d": w}
    elif op == "rotate-ccw":
        moved = {"x": y, "y": width - x - w, "w": d, "d": w}
    elif op == "rotate-180":
        moved = {"x": width - x - w, "y": depth - y - d, "w": w, "d": d}
    elif op == "flip-front-back":
        moved = {"x": x, "y": depth - y - d, "w": w, "d": d}
    elif op == "flip-left-right":
        moved = {"x": width - x - w, "y": y, "w": w, "d": d}
    else:
        raise ApiError(400, "Unknown transform. Use one of: %s" % ", ".join(GRID_OPS))
    return dict(rect, **moved)


def transform_tab(bin_, op):
    """A bin's label tab after the grid is turned or mirrored."""
    tab = bin_.get("tab", "none")
    wall = bin_.get("tabWall", "back")
    if tab not in ("left", "right") or wall not in TAB_WALLS:
        return {"tab": "none", "tabWall": "back"}
    if op in _QUARTER_TURNS:
        wall = TAB_WALLS[(TAB_WALLS.index(wall) + _QUARTER_TURNS[op]) % 4]
    else:
        # A mirror image: the tab changes ends, and the two walls facing the mirror swap.
        tab = "right" if tab == "left" else "left"
        swap = ("back", "front") if op == "flip-front-back" else ("left", "right")
        if wall in swap:
            wall = swap[1 - swap.index(wall)]
    return {"tab": tab, "tabWall": wall}


def transform_bin(bin_, op, width, depth):
    return dict(transform_rect(bin_, op, width, depth), **transform_tab(bin_, op))


def transform_grid(grid, op):
    """The grid itself: quarter turns swap width and depth; baseplate pieces move along."""
    width, depth = grid["width"], grid["depth"]
    quarter = op in ("rotate-cw", "rotate-ccw")
    return dict(
        grid,
        width=depth if quarter else width,
        depth=width if quarter else depth,
        baseplates=[transform_rect(p, op, width, depth) for p in grid.get("baseplates") or []],
    )


def clean_printer(data):
    if not isinstance(data, dict):
        raise ApiError(400, "Printer settings must be an object")
    printer = {
        "name": text(data.get("name"), "Printer name", 60),
        "bedWidth": number(data.get("bedWidth"), "Bed width", 50, 2000),
        "bedDepth": number(data.get("bedDepth"), "Bed depth", 50, 2000),
        "spacing": number(data.get("spacing"), "Spacing", 0, 100),
        "margin": number(data.get("margin"), "Margin", 0, 200),
        "separateColors": bool(data.get("separateColors")),
    }
    if printer["bedWidth"] - 2 * printer["margin"] < 10 or printer["bedDepth"] - 2 * printer["margin"] < 10:
        raise ApiError(400, "The margin leaves no usable bed area")
    return printer
