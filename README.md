# Gridfinity layout editor

Plan Gridfinity drawers and boxes in the browser: lay out bins on a grid, see them in 3D,
get a print list, and download print plates with the bins already arranged. Layouts are
stored on the server, so they open from any device on your network.

The server is a small Python program (standard library only) that serves the frontend and
a JSON API. The frontend is plain JavaScript with no build step.

## Run it

```sh
cp .env.example .env          # optional: change GRIDFINITY_PORT (default 8080)
docker compose up -d --build
```

Then open `http://<nas-address>:8080`. There is no login: put it behind your reverse proxy
and do not expose the port to the internet. If the proxy serves it under a path
(`/gridfinity/`), keep the trailing slash; no other proxy settings are needed.

To update after changing the code: `docker compose up -d --build`.

### Without Docker

```sh
python3 -m server             # Python 3.9+, then open http://localhost:8080
```

Data goes to `./data`. Settings are environment variables: `PORT`, `DATA_DIR`, and `HOST`
(default `127.0.0.1`; set `HOST=0.0.0.0` to reach it from other devices).

## Using the editor

- **Grids** are presets: width and depth in cells (42 mm each), an optional max bin height
  in units (7 mm each), and optionally the baseplate pieces they are made of. Row 1 is the
  back. Editing a preset updates every layout that uses it.
- **Rotate or flip grid** (menu, or the button in the grid settings) turns or mirrors a
  whole grid: its baseplate pieces and the bins of every layout on it move together.
- **Add bins** by picking a size in the palette and clicking the grid, or by dragging
  across empty cells. Drag a bin to move it and drag its handles to resize it. Bins snap
  to the grid and cannot overlap or stick out.
- **Label tabs**: each bin can have none, or a tab at the left or right end of one wall
  (Tab and Wall in the bin panel, or the T key). Left and right are as seen with the tab
  wall on the far side, the way bin files name them. Rotating a bin carries its tab along.
- **Print list** counts identical parts. Without a tab, a 2x3 and a 3x2 are the same part;
  with a tab they differ, because the tab sits on a different side. Each line names the
  matching print profile and plate in the reference collection (below).
- Changes save automatically. If the same layout is changed on two devices, the second
  one is asked which version to keep.

| Keys | Action |
| --- | --- |
| Arrow keys | Nudge the selected bin |
| R | Rotate 90° |
| T | Label tab: none, left, right |
| D or Ctrl+D | Duplicate |
| Delete / Backspace | Delete |
| [ and ] | Lower / raise the height |
| Ctrl+Z, Ctrl+Shift+Z | Undo, redo |
| B, V | Toggle baseplate seams, switch 2D / 3D |
| Esc | Stop placing, deselect |

## Print files and plates

Bins map to [Ultimate Gridfinity Bins Collection + Parametric](https://makerworld.com/en/models/47599-ultimate-gridfinity-bins-collection-parametric)
by ABDELat on MakerWorld (CC BY-SA). Its print profiles are named
`all WWxDD no-tab | with-tab | left-tab | right-tab`, where WW is the side with the tab,
and each has one plate per height (`H3 - 24,55mm` is plate 4). The print list, the bin
panel and the CSV export show the profile and plate for every part. To use a different
collection, replace `public/js/core/reference.js`.

**Print plates** estimates how many build plates a layout needs (bed size, spacing and
margin are under the printer line). **Download plates (3MF)** then gives you one 3MF per
plate with every bin in its planned position, ready to open in your slicer. A single plate
downloads from the 3MF link under its picture.

Plates are built from the collection's own 3MF files, kept in the **bin file library**
(`models/` in the data folder). **Bin files** in the app shows what the current layout
needs, what is missing (with a link to each profile), and takes new files: use
**Add 3MF files**, drop them on the page, or copy them into the folder. Files are
recognised by their shape, so their names do not matter. The library is not part of this
repository: the files belong to their designer.

To copy a library from this machine into the container's volume:

```sh
tar -czf - -C data models | docker compose exec -T gridfinity tar -xzf - -C /data
```

## Back up and restore

Everything lives in the `/data` volume:

```
presets.json        grid presets (sizes, max bin height, baseplate pieces)
settings.json       printer bed size, spacing and margin
layouts/<id>.json   one file per saved layout
models/             the bin file library (3MF files, about 260 MB for the whole collection)
```

Back up to a file on the host, and restore it later:

```sh
docker compose exec -T gridfinity sh -c 'cd /data && tar -czf - *.json layouts' > gridfinity-backup.tgz
docker compose exec -T gridfinity tar -xzf - -C /data < gridfinity-backup.tgz
```

That leaves out the bin files, which can be downloaded again; add `models` after `layouts`
to include them. The server reads the files on every request, so a restore shows up on the
next page load without a restart. If you would rather have the data in a normal folder
that your NAS backup already covers, switch to the `./data:/data` line in
`docker-compose.yml`.

A single layout can also be saved and loaded from the menu (Export / Import layout as
JSON). The exported file includes its grid, so it can be imported on another server.

## Development

```sh
python3 -m unittest discover -s tests    # server, API and plate-building tests
```

The layout rules, print list, file mapping and plate packing are tested in the browser:
start the server locally and open `http://localhost:8080/tests/` (or run
`node public/tests/cli.mjs`).

```
server/          HTTP server, JSON file store, input validation, 3MF reading and writing
public/js/core/  layout rules, print list, reference collection, plate packing (no DOM)
public/js/       editor, panels, dialogs, 3D preview
public/vendor/   Three.js 0.187.0 (MIT), used only by the 3D preview
```
