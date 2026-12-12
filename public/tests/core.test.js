// Tests for the pure layout logic in public/js/core/.

import { assert, test } from './harness.js';
import {
  binMm, canPlace, cellStats, checkBaseplates, findFreeSpot, gridMm, hasTab, heightMm,
  isTooTall, newId, nextWall, overlaps, platesUnder, rotatedRect, tabOutline, tabSpan,
} from '../js/core/geometry.js';
import { groupBins, modelFor, partOf, printListCsv } from '../js/core/printlist.js';
import { REFERENCE, referenceFor, referenceProfiles } from '../js/core/reference.js';
import { packParts, planPlates, usableArea } from '../js/core/packing.js';
import { wrapLabel, inkFor } from '../js/core/text.js';

const ALEX = {
  width: 7, depth: 12, maxHeightU: 6,
  baseplates: [
    { x: 0, y: 0, w: 4, d: 2 }, { x: 4, y: 0, w: 3, d: 2 },
    { x: 0, y: 2, w: 4, d: 5 }, { x: 4, y: 2, w: 3, d: 5 },
    { x: 0, y: 7, w: 4, d: 5 }, { x: 4, y: 7, w: 3, d: 5 },
  ],
};
const K2 = { bedWidth: 300, bedDepth: 300, spacing: 5, margin: 10, separateColors: false };
const bin = (id, x, y, w = 1, d = 1, h = 3, extra = {}) => ({ id, x, y, w, d, h, label: '', color: '#4f8ef7', note: '', ...extra });

// ---- dimensions -----------------------------------------------------------

test('Gridfinity dimensions', () => {
  assert.equal(gridMm(7), 294);
  assert.equal(gridMm(12), 504);
  assert.equal(binMm(1), 41.5);
  assert.equal(binMm(6), 251.5);
  assert.equal(heightMm(3), 21);
  assert.equal(heightMm(6), 42);
});

// ---- placement rules ------------------------------------------------------

test('overlap: touching edges do not overlap', () => {
  assert.ok(overlaps({ x: 0, y: 0, w: 2, d: 2 }, { x: 1, y: 1, w: 2, d: 2 }));
  assert.ok(!overlaps({ x: 0, y: 0, w: 2, d: 2 }, { x: 2, y: 0, w: 1, d: 1 }));
  assert.ok(!overlaps({ x: 0, y: 0, w: 2, d: 2 }, { x: 0, y: 2, w: 2, d: 1 }));
});

test('canPlace blocks overlaps and bins sticking out', () => {
  const bins = [bin('a', 0, 0, 2, 2)];
  assert.ok(canPlace(ALEX, bins, { x: 2, y: 0, w: 2, d: 2 }));
  assert.ok(!canPlace(ALEX, bins, { x: 1, y: 1, w: 1, d: 1 }), 'overlap');
  assert.ok(!canPlace(ALEX, bins, { x: 6, y: 0, w: 2, d: 1 }), 'off the right');
  assert.ok(!canPlace(ALEX, bins, { x: 0, y: 11, w: 1, d: 2 }), 'off the front');
  assert.ok(!canPlace(ALEX, bins, { x: -1, y: 0, w: 1, d: 1 }), 'off the left');
  assert.ok(canPlace(ALEX, bins, { x: 6, y: 11, w: 1, d: 1 }), 'last cell');
});

test('canPlace ignores the bin being moved', () => {
  const bins = [bin('a', 0, 0, 2, 2), bin('b', 2, 0, 2, 2)];
  assert.ok(canPlace(ALEX, bins, { x: 0, y: 1, w: 2, d: 2 }, 'a'));
  assert.ok(!canPlace(ALEX, bins, { x: 1, y: 0, w: 2, d: 2 }, 'a'));
});

test('cellStats counts used and empty cells', () => {
  assert.deepEqual(cellStats(ALEX, []), { total: 84, used: 0, empty: 84 });
  assert.deepEqual(cellStats(ALEX, [bin('a', 0, 0, 2, 3), bin('b', 2, 0)]), { total: 84, used: 7, empty: 77 });
});

test('isTooTall respects an unset limit', () => {
  assert.ok(isTooTall(ALEX, bin('a', 0, 0, 1, 1, 7)));
  assert.ok(!isTooTall(ALEX, bin('a', 0, 0, 1, 1, 6)));
  assert.ok(!isTooTall({ ...ALEX, maxHeightU: null }, bin('a', 0, 0, 1, 1, 30)));
});

test('rotate keeps the corner, and twice is a no-op', () => {
  const a = bin('a', 1, 1, 3, 1);
  const once = rotatedRect(ALEX, [a], a);
  assert.deepEqual(once, { x: 1, y: 1, w: 1, d: 3 });
  const twice = rotatedRect(ALEX, [{ ...a, ...once }], { ...a, ...once });
  assert.deepEqual(twice, { x: 1, y: 1, w: 3, d: 1 });
});

test('rotate shifts when the corner position is blocked, or gives up', () => {
  const grid = { width: 3, depth: 3, maxHeightU: null, baseplates: [] };
  const a = bin('a', 0, 2, 3, 1); // along the front edge: must swing up, keeping its left end
  assert.deepEqual(rotatedRect(grid, [a], a), { x: 0, y: 0, w: 1, d: 3 });
  const blocked = [a, bin('b', 0, 0, 1, 2)]; // the left column is taken: swing up at the right end
  assert.deepEqual(rotatedRect(grid, blocked, a), { x: 2, y: 0, w: 1, d: 3 });
  const row = { width: 3, depth: 1, maxHeightU: null, baseplates: [] };
  assert.equal(rotatedRect(row, [bin('a', 0, 0, 3, 1)], bin('a', 0, 0, 3, 1)), null);
});

test('findFreeSpot picks the nearest gap, or null when full', () => {
  const grid = { width: 3, depth: 2, maxHeightU: null, baseplates: [] };
  const a = bin('a', 0, 0, 1, 1);
  assert.deepEqual(findFreeSpot(grid, [a], 1, 1, a), { x: 1, y: 0, w: 1, d: 1 });
  assert.deepEqual(findFreeSpot(grid, [a, bin('b', 1, 0)], 2, 1, a), { x: 0, y: 1, w: 2, d: 1 });
  const full = [bin('a', 0, 0, 3, 2)];
  assert.equal(findFreeSpot(grid, full, 1, 1), null);
});

// ---- baseplates -----------------------------------------------------------

test('the ALEX baseplate pieces tile the grid', () => {
  assert.deepEqual(checkBaseplates(ALEX, ALEX.baseplates), { errors: [], uncovered: 0 });
});

test('baseplate problems are reported', () => {
  const grid = { width: 4, depth: 4 };
  assert.equal(checkBaseplates(grid, [{ x: 0, y: 0, w: 2, d: 4 }]).uncovered, 8);
  assert.equal(checkBaseplates(grid, [{ x: 3, y: 0, w: 2, d: 1 }]).errors.length, 1);
  assert.equal(checkBaseplates(grid, [{ x: 0, y: 0, w: 2, d: 2 }, { x: 1, y: 1, w: 2, d: 2 }]).errors[0], 'Pieces 1 and 2 overlap');
});

test('platesUnder finds seam crossings', () => {
  assert.equal(platesUnder(ALEX, bin('a', 0, 2, 2, 2)).length, 1);
  assert.equal(platesUnder(ALEX, bin('a', 3, 2, 2, 1)).length, 2, 'across the 4|3 seam');
  assert.equal(platesUnder(ALEX, bin('a', 3, 1, 2, 2)).length, 4, 'on a four-way corner');
});

// ---- print list -----------------------------------------------------------

test('print list groups by footprint and height, ignoring rotation', () => {
  const groups = groupBins([
    bin('a', 0, 0, 2, 3, 3), bin('b', 2, 0, 3, 2, 3), bin('c', 0, 3, 2, 3, 6), bin('d', 5, 0, 1, 1, 3), bin('e', 6, 0, 1, 1, 3),
  ]);
  assert.deepEqual(groups.map((g) => [g.key, g.count]), [['1x1x3:none', 2], ['2x3x3:none', 2], ['2x3x6:none', 1]]);
});

// ---- label tabs -----------------------------------------------------------

test('a tab sits at the named end of its wall', () => {
  const b = (tab, tabWall) => tabSpan(bin('a', 0, 0, 3, 2, 3, { tab, tabWall }));
  assert.equal(tabSpan(bin('a', 0, 0)), null);
  assert.ok(!hasTab(bin('a', 0, 0, 1, 1, 3, { tab: 'none' })));
  // Facing the back wall, left is the low-x end.
  assert.deepEqual(b('left', 'back'), { wall: 'back', along: 3, start: 0 });
  assert.deepEqual(b('right', 'back'), { wall: 'back', along: 3, start: 2 });
  // Turned to face the front wall, left and right swap on screen.
  assert.deepEqual(b('left', 'front'), { wall: 'front', along: 3, start: 2 });
  // Side walls are as long as the bin is deep; left is the back end on the right wall.
  assert.deepEqual(b('left', 'right'), { wall: 'right', along: 2, start: 0 });
  assert.deepEqual(b('left', 'left'), { wall: 'left', along: 2, start: 1 });
});

test('turning a bin clockwise carries the tab round the walls', () => {
  assert.deepEqual(['back', 'right', 'front', 'left'].map(nextWall), ['right', 'front', 'left', 'back']);
  // The corner the tab is in travels with it: back-left, back-right, front-right, front-left.
  const corner = (tabWall, w, d) => {
    const o = tabOutline(bin('a', 0, 0, w, d, 3, { tab: 'left', tabWall }));
    const cx = o.x + o.width / 2;
    const cy = o.y + o.height / 2;
    return `${cy < d * 21 ? 'back' : 'front'}-${cx < w * 21 ? 'left' : 'right'}`;
  };
  assert.equal(corner('back', 2, 3), 'back-left');
  assert.equal(corner('right', 3, 2), 'back-right');
  assert.equal(corner('front', 2, 3), 'front-right');
  assert.equal(corner('left', 3, 2), 'front-left');
});

test('the tab outline stays inside its bin', () => {
  for (const tabWall of ['back', 'right', 'front', 'left']) {
    for (const tab of ['left', 'right']) {
      const b = bin('a', 2, 3, 1, 2, 3, { tab, tabWall });
      const o = tabOutline(b);
      assert.ok(o.x >= b.x * 42 && o.y >= b.y * 42, `${tab} ${tabWall} starts inside`);
      assert.ok(o.x + o.width <= (b.x + b.w) * 42 && o.y + o.height <= (b.y + b.d) * 42, `${tab} ${tabWall} ends inside`);
    }
  }
});

test('with a tab, the printed part depends on which side carries it', () => {
  assert.deepEqual(partOf(bin('a', 0, 0, 3, 2)), { w: 2, d: 3, tab: 'none' });
  assert.deepEqual(partOf(bin('a', 0, 0, 3, 2, 3, { tab: 'left', tabWall: 'back' })), { w: 3, d: 2, tab: 'left' });
  assert.deepEqual(partOf(bin('a', 0, 0, 3, 2, 3, { tab: 'left', tabWall: 'front' })), { w: 3, d: 2, tab: 'left' });
  assert.deepEqual(partOf(bin('a', 0, 0, 3, 2, 3, { tab: 'right', tabWall: 'left' })), { w: 2, d: 3, tab: 'right' });
  // A one-cell wall takes a full-width tab, whichever end was asked for.
  assert.deepEqual(partOf(bin('a', 0, 0, 1, 4, 3, { tab: 'right', tabWall: 'back' })), { w: 1, d: 4, tab: 'full' });
  assert.deepEqual(partOf(bin('a', 0, 0, 4, 1, 3, { tab: 'left', tabWall: 'right' })), { w: 1, d: 4, tab: 'full' });
});

test('print list keeps tab variants apart', () => {
  const groups = groupBins([
    bin('a', 0, 0, 2, 3), bin('b', 2, 0, 3, 2),
    bin('c', 0, 3, 2, 3, 3, { tab: 'left' }), bin('d', 2, 3, 2, 3, 3, { tab: 'left', tabWall: 'front' }),
    bin('e', 4, 3, 2, 3, 3, { tab: 'right' }), bin('f', 0, 6, 3, 2, 3, { tab: 'left' }),
  ]);
  assert.deepEqual(groups.map((g) => [g.key, g.count]),
    [['2x3x3:none', 2], ['2x3x3:left', 2], ['2x3x3:right', 1], ['3x2x3:left', 1]]);
});

// ---- reference files ------------------------------------------------------

test('parts map to the collection\'s profiles and plates', () => {
  const ref = referenceFor({ w: 2, d: 3, h: 3, tab: 'left' });
  assert.equal(ref.profile, 'all 02x03 left-tab');
  assert.equal(ref.plate, 4);
  assert.equal(ref.plateName, 'H3 - 24,55mm');
  assert.equal(ref.url, `${REFERENCE.url}#profileId-49719`);
  assert.equal(referenceFor({ w: 2, d: 3, h: 6, tab: 'none' }).profile, 'all 02x03 no-tab');
  assert.equal(referenceFor({ w: 2, d: 3, h: 6, tab: 'right' }).url.endsWith('#profileId-49469'), true);
  assert.equal(referenceFor({ w: 1, d: 2, h: 1, tab: 'full' }).url.endsWith('#profileId-49454'), true);
  assert.equal(referenceFor({ w: 1, d: 2, h: 1, tab: 'full' }).plateName, 'H1 - 10,55mm');
  assert.equal(referenceFor({ w: 1, d: 1, h: 12, tab: 'none' }).plateName, 'H12 - 87,55mm');
});

test('every footprint up to 6x6 has a profile, except 6x6 itself', () => {
  for (let w = 1; w <= 6; w++) {
    for (let d = 1; d <= 6; d++) {
      for (const tabWall of ['back', 'left']) {
        for (const tab of ['none', 'left', 'right']) {
          const part = { ...partOf(bin('a', 0, 0, w, d, 3, { tab, tabWall })), h: 3 };
          const ref = referenceFor(part);
          if (w === 6 && d === 6) assert.ok(ref.missing, '6x6 has no profile');
          else assert.ok(ref.url && /profileId-\d+$/.test(ref.url), `${w}x${d} ${tab} on ${tabWall}: ${ref.missing}`);
        }
      }
    }
  }
});

test('the collection lists 99 profiles, each with its own link', () => {
  const all = referenceProfiles();
  assert.equal(all.length, 99);
  assert.equal(new Set(all.map((p) => p.url)).size, 99);
  assert.deepEqual(['none', 'full', 'left', 'right'].map((tab) => all.filter((p) => p.tab === tab).length), [35, 6, 29, 29]);
  assert.deepEqual(all.find((p) => p.name === '02x03 left-tab'), {
    w: 2, d: 3, tab: 'left', name: '02x03 left-tab', url: `${REFERENCE.url}#profileId-49719`,
  });
});

test('library files are matched to parts by size, tab and height', () => {
  const models = [
    { file: 'a', width: 3, depth: 2, tab: 'none', heights: [1, 2, 3] },
    { file: 'b', width: 2, depth: 3, tab: 'left', heights: [3] },
    { file: 'c', width: 1, depth: 2, tab: 'full', heights: [3] },
    { file: 'd', problem: 'not readable' },
  ];
  assert.equal(modelFor(models, { w: 2, d: 3, h: 3, tab: 'none' }).file, 'a'); // either orientation will do
  assert.equal(modelFor(models, { w: 2, d: 3, h: 3, tab: 'left' }).file, 'b');
  assert.equal(modelFor(models, { w: 3, d: 2, h: 3, tab: 'left' }), null); // the tab side matters
  assert.equal(modelFor(models, { w: 2, d: 3, h: 4, tab: 'none' }), null); // that height is not in the file
  assert.equal(modelFor(models, { w: 1, d: 2, h: 3, tab: 'full' }).file, 'c');
  assert.equal(modelFor([], { w: 1, d: 1, h: 3, tab: 'none' }), null);
});

test('the mislabelled 4x4 left-tab profile and out-of-range parts are explained', () => {
  const ref = referenceFor({ w: 4, d: 4, h: 3, tab: 'left' });
  assert.equal(ref.url.endsWith('#profileId-49783'), true);
  assert.ok(ref.listedAs.startsWith('all 04x05 left-tab'));
  assert.equal(referenceFor({ w: 4, d: 5, h: 3, tab: 'left' }).url.endsWith('#profileId-49786'), true);
  assert.ok(referenceFor({ w: 2, d: 2, h: 13, tab: 'none' }).missing.includes('12u'));
});

test('print list CSV has real dimensions and escaped text', () => {
  const csv = printListCsv([
    bin('a', 0, 0, 2, 3, 6, { label: 'Screws, M3', note: 'no tab' }),
    bin('b', 2, 0, 3, 2, 6, { label: 'Screws, M3', note: 'say "hi"' }),
    bin('c', 5, 0, 1, 1, 3),
  ]);
  const lines = csv.trim().split('\r\n');
  assert.equal(lines[0], 'size,width_cells,depth_cells,height_u,tab,width_mm,depth_mm,height_mm,count,makerworld_profile,makerworld_plate,labels,colors,notes');
  assert.equal(lines[1], '1x1,1,1,3,none,41.5,41.5,21,1,all 01x01 no-tab,"4 (H3 - 24,55mm)",,#4f8ef7,');
  assert.equal(lines[2], '2x3,2,3,6,none,83.5,125.5,42,2,all 02x03 no-tab,"7 (H6 - 45,55mm)","Screws, M3 x2",#4f8ef7 x2,"no tab; say ""hi"""');
  assert.equal(lines.length, 3);
});

test('print list CSV names the tab variant and its profile', () => {
  const csv = printListCsv([
    bin('a', 0, 0, 3, 2, 4, { tab: 'right' }),
    bin('b', 3, 0, 1, 2, 4, { tab: 'left' }),
    bin('c', 4, 0, 6, 6, 4),
  ]);
  const lines = csv.trim().split('\r\n');
  assert.equal(lines[1], '1x2,1,2,4,full,41.5,83.5,28,1,all 01x02 with-tab,"5 (H4 - 31,55mm)",,#4f8ef7,');
  assert.equal(lines[2], '3x2,3,2,4,right,125.5,83.5,28,1,all 03x02 right-tab,"5 (H4 - 31,55mm)",,#4f8ef7,');
  assert.equal(lines[3], '6x6,6,6,4,none,251.5,251.5,28,1,,,,#4f8ef7,');
});

// ---- print planner --------------------------------------------------------

function checkPlan(plan, printer) {
  const usable = usableArea(printer);
  for (const plate of plan.plates) {
    plate.items.forEach((a, i) => {
      assert.ok(a.x >= printer.margin - 1e-6 && a.y >= printer.margin - 1e-6, 'inside the margin (near side)');
      assert.ok(a.x + a.w <= printer.margin + usable.w + 1e-6, 'inside the margin (right)');
      assert.ok(a.y + a.d <= printer.margin + usable.d + 1e-6, 'inside the margin (far side)');
      plate.items.forEach((b, j) => {
        if (j <= i) return;
        const gapX = Math.max(b.x - (a.x + a.w), a.x - (b.x + b.w));
        const gapY = Math.max(b.y - (a.y + a.d), a.y - (b.y + b.d));
        assert.ok(Math.max(gapX, gapY) >= printer.spacing - 1e-6, `parts ${i} and ${j} are at least ${printer.spacing} mm apart`);
      });
    });
  }
}

test('36 1x1 bins fill one 300 mm plate, the 37th needs a second', () => {
  const ones = (n) => Array.from({ length: n }, (_, i) => bin(`b${i}`, i % 7, Math.floor(i / 7)));
  const one = planPlates(ones(36), K2);
  assert.equal(one.plates.length, 1);
  checkPlan(one, K2);
  const two = planPlates(ones(37), K2);
  assert.equal(two.plates.length, 2);
  checkPlan(two, K2);
});

test('a full ALEX drawer of 1x1 bins takes 3 plates', () => {
  const bins = Array.from({ length: 84 }, (_, i) => bin(`b${i}`, i % 7, Math.floor(i / 7)));
  const plan = planPlates(bins, K2);
  assert.equal(plan.plates.length, 3);
  assert.equal(plan.plates.reduce((n, p) => n + p.items.length, 0), 84);
  checkPlan(plan, K2);
});

test('mixed sizes keep spacing and margins, and every bin is placed once', () => {
  const sizes = [[6, 6], [4, 2], [4, 2], [3, 3], [2, 5], [2, 2], [2, 2], [1, 4], [1, 1], [1, 1], [1, 1], [3, 1], [6, 1], [5, 2]];
  const bins = sizes.map(([w, d], i) => bin(`b${i}`, 0, 0, w, d));
  const plan = planPlates(bins, K2);
  checkPlan(plan, K2);
  const placed = plan.plates.flatMap((p) => p.items.map((item) => item.part.bin.id)).sort();
  assert.deepEqual(placed, bins.map((b) => b.id).sort());
  assert.equal(plan.oversize.length, 0);
  // 251.5 mm square leaves no room for a second column, so at least two plates.
  assert.ok(plan.plates.length >= 2 && plan.plates.length <= 3, `got ${plan.plates.length} plates`);
});

test('two 3x6 bins share a plate only when rotated side by side', () => {
  const plan = planPlates([bin('a', 0, 0, 6, 3), bin('b', 0, 0, 3, 6)], K2);
  assert.equal(plan.plates.length, 1);
  checkPlan(plan, K2);
});

test('parts larger than the usable bed are reported, not packed', () => {
  const small = { bedWidth: 180, bedDepth: 180, spacing: 5, margin: 10 };
  const plan = planPlates([bin('a', 0, 0, 4, 4), bin('b', 0, 0, 3, 3)], small);
  assert.equal(plan.oversize.length, 1);
  assert.equal(plan.oversize[0].bin.id, 'a');
  assert.equal(plan.plates.length, 1);
});

test('separate colours never share a plate', () => {
  const bins = [bin('a', 0, 0), bin('b', 1, 0), bin('c', 2, 0, 1, 1, 3, { color: '#e5604f' })];
  assert.equal(planPlates(bins, K2).plates.length, 1);
  const split = planPlates(bins, { ...K2, separateColors: true });
  assert.equal(split.plates.length, 2);
  for (const plate of split.plates) assert.equal(new Set(plate.items.map((i) => i.part.bin.color)).size, 1);
});

test('packParts works without rotation too', () => {
  const parts = [{ w: 200, d: 100 }, { w: 100, d: 200 }];
  const fixed = packParts(parts, K2, { allowRotate: false });
  checkPlan(fixed, K2);
  assert.equal(fixed.plates.length, 2);
  assert.equal(packParts(parts, K2).plates.length, 1);
});

// ---- small helpers --------------------------------------------------------

test('ids are unique enough', () => {
  const ids = new Set(Array.from({ length: 500 }, newId));
  assert.equal(ids.size, 500);
  assert.ok(/^[0-9a-f]{12}$/.test(newId()));
});

test('labels wrap and truncate', () => {
  assert.deepEqual(wrapLabel('M3 screws', 20, 2), ['M3 screws']);
  assert.deepEqual(wrapLabel('M3 screws and nuts', 9, 2), ['M3 screws', 'and nuts']);
  assert.deepEqual(wrapLabel('M3 screws and nuts and washers', 9, 2), ['M3 screws', 'and nuts…']);
  assert.deepEqual(wrapLabel('Screwdrivers', 6, 1), ['Screw…']);
  assert.deepEqual(wrapLabel('anything', 1, 2), []);
});

test('ink colour contrasts with the bin colour', () => {
  assert.equal(inkFor('#454c5a'), '#ffffff');
  assert.equal(inkFor('#e2b93b'), '#1b1f27');
});
