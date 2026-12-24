'use strict';
// The map tool's geometry (map_tool/map_tool.html): hex cells and their pixels,
// distances, token footprints, effect areas, wall crossings, senses and colours.
// The grid is given a cell width of 40 px; nothing here needs a page.
const test = require('node:test');
const assert = require('node:assert');
const { load, plain } = require('./helpers/source');

const FILE = 'map_tool/map_tool.html';
const NAMES = ['hexCellPx', 'hexGeom', 'pixelToHex', 'hexToPixel', 'hexToCube', 'hexDistance', 'hexNeighbors', 'hexDisc', 'SIZE_STEPS', 'sizeToHexes',
  'hexFootprint', 'coneCells', 'lineCells', 'circleCells'];
// scale: the saved cell width in IMAGE pixels; shown: how much the image is scaled on screen
const grid = (scale = 40, shown = 1) => load(FILE, NAMES, { hexGrid: { scale }, mapDisplayScale: () => shown });
const g = grid();
const key = c => c.q + ',' + c.r;
const keys = cells => plain(cells).map(key);
const distinct = cells => new Set(keys(cells)).size === cells.length;
const SAMPLE = [];                                    // cells on odd and even rows, both sides of zero
for (let q = -4; q <= 4; q += 2) for (let r = -3; r <= 4; r++) SAMPLE.push({ q, r });

// ── cells and pixels ─────────────────────────────────────────────────────────
test('the cell width is the saved scale times how large the map is shown', () => {
  assert.strictEqual(grid(40, 1).hexCellPx(), 40);
  assert.strictEqual(grid(40, 0.5).hexCellPx(), 20, 'a map shown at half size has half-size cells');
  const geom = grid(40, 1).hexGeom();
  assert.ok(Math.abs(geom.h - 40 * 2 / Math.sqrt(3)) < 1e-9);
  assert.ok(Math.abs(geom.rowH - geom.h * 0.75) < 1e-9);
});

test('a cell → its centre pixel → the same cell, on every row and at every display size', () => {
  for (const shown of [1, 0.5, 1.37]) {
    const at = grid(40, shown);
    for (const c of SAMPLE) {
      const p = at.hexToPixel(c.q, c.r);
      assert.deepStrictEqual(plain(at.pixelToHex(p.x, p.y)), c, key(c) + ' at ×' + shown);
    }
  }
});

test('a click near the centre of a cell lands in that cell', () => {
  for (const c of SAMPLE) {
    const p = g.hexToPixel(c.q, c.r);
    for (const [dx, dy] of [[9, 0], [-9, 0], [0, 9], [0, -9], [6, 6]]) {
      assert.deepStrictEqual(plain(g.pixelToHex(p.x + dx, p.y + dy)), c);
    }
  }
});

test('every cell has six different neighbours, each one cell-width away', () => {
  for (const c of SAMPLE) {
    const around = g.hexNeighbors(c.q, c.r), centre = g.hexToPixel(c.q, c.r);
    assert.strictEqual(around.length, 6);
    assert.ok(distinct(around), 'six different cells');
    for (const nb of around) {
      const p = g.hexToPixel(nb.q, nb.r);
      assert.ok(Math.abs(Math.hypot(p.x - centre.x, p.y - centre.y) - 40) < 1e-6, key(nb) + ' is a neighbour of ' + key(c));
      assert.strictEqual(g.hexDistance(c, nb), 1);
    }
  }
});

// ── distance ─────────────────────────────────────────────────────────────────
test('hex distance counts cells, the same in both directions', () => {
  assert.strictEqual(g.hexDistance({ q: 2, r: 3 }, { q: 2, r: 3 }), 0);
  assert.strictEqual(g.hexDistance({ q: 0, r: 0 }, { q: 5, r: 0 }), 5, 'along a row');
  for (const a of SAMPLE) for (const b of SAMPLE) assert.strictEqual(g.hexDistance(a, b), g.hexDistance(b, a));
});

test('everything within N steps is within distance N, and nothing else', () => {
  for (const c of [{ q: 0, r: 0 }, { q: 3, r: 1 }, { q: -2, r: -3 }]) {
    for (let n = 0; n <= 4; n++) {
      const disc = g.hexDisc(c.q, c.r, n);
      assert.strictEqual(disc.length, 1 + 3 * n * (n + 1), 'a disc of radius ' + n);
      assert.ok(disc.every(cell => g.hexDistance(c, cell) <= n));
      assert.deepStrictEqual(keys(g.circleCells(c, n)).sort(), keys(disc).sort(), 'circleCells agrees with hexDisc');
    }
  }
});

// ── token footprints ─────────────────────────────────────────────────────────
test('creature sizes map to footprint steps', () => {
  assert.deepStrictEqual(['Tiny', 'small', 'Medium', ' Large ', 'HUGE', 'gargantuan'].map(g.sizeToHexes), [1, 1, 1, 2, 3, 4]);
  assert.strictEqual(g.sizeToHexes(''), 1);
  assert.strictEqual(g.sizeToHexes('colossal'), 1, 'an unknown size is one cell');
});

test('a footprint has the right number of cells, all different, starting from its anchor', () => {
  const cells = { 1: 1, 2: 3, 3: 7, 4: 12, 5: 19, 6: 37 };
  for (const anchor of [{ q: 0, r: 0 }, { q: 3, r: 1 }, { q: -2, r: -3 }, { q: 5, r: 4 }]) {
    for (const [step, count] of Object.entries(cells)) {
      const fp = g.hexFootprint(anchor.q, anchor.r, step);
      assert.strictEqual(fp.length, count, 'step ' + step + ' at ' + key(anchor));
      assert.ok(distinct(fp));
      assert.ok(keys(fp).includes(key(anchor)), 'the anchor cell is part of it');
    }
  }
});

test('a Large token is the anchor and the two cells below it; a Gargantuan one is rows of 2, 3, 4 and 3', () => {
  for (const anchor of [{ q: 0, r: 0 }, { q: 3, r: 1 }]) {
    const large = plain(g.hexFootprint(anchor.q, anchor.r, 2));
    assert.deepStrictEqual(large.map(c => c.r - anchor.r), [0, 1, 1]);
    const rows = {};
    plain(g.hexFootprint(anchor.q, anchor.r, 4)).forEach(c => { rows[c.r - anchor.r] = (rows[c.r - anchor.r] || 0) + 1; });
    assert.deepStrictEqual(Object.keys(rows).map(Number).sort((a, b) => a - b).map(r => rows[r]), [2, 3, 4, 3]);
  }
});

test('a bad footprint step is one cell', () => {
  assert.deepStrictEqual(plain(g.hexFootprint(2, 2, 0)), [{ q: 2, r: 2 }]);
  assert.deepStrictEqual(plain(g.hexFootprint(2, 2, 'x')), [{ q: 2, r: 2 }]);
});

// ── effect areas ─────────────────────────────────────────────────────────────
test('a circle is clamped to its maximum radius', () => {
  assert.strictEqual(g.circleCells({ q: 0, r: 0 }, 0).length, 1);
  assert.strictEqual(g.circleCells({ q: 0, r: 0 }, 10, 3).length, 37, 'radius 10 with a maximum of 3');
  assert.strictEqual(g.circleCells({ q: 0, r: 0 }, 99).length, 1 + 3 * 20 * 21, 'the default maximum is 20');
});

test('a line runs from its origin to its target, cell by cell', () => {
  assert.deepStrictEqual(keys(g.lineCells({ q: 0, r: 0 }, { q: 5, r: 0 }, 1)), ['0,0', '1,0', '2,0', '3,0', '4,0', '5,0']);
  assert.deepStrictEqual(keys(g.lineCells({ q: 2, r: 2 }, { q: 2, r: 2 }, 1)), ['2,2'], 'a line to itself is one cell');
  const diagonal = g.lineCells({ q: 0, r: 0 }, { q: 3, r: 6 }, 1);
  assert.ok(distinct(diagonal));
  assert.strictEqual(key(diagonal[0]), '0,0');
  assert.ok(keys(diagonal).includes('3,6'));
  for (let i = 1; i < diagonal.length; i++) assert.ok(g.hexDistance(diagonal[i - 1], diagonal[i]) <= 1, 'no gaps');
  assert.ok(g.lineCells({ q: 0, r: 0 }, { q: 5, r: 0 }, 3).length > 6, 'a wider line covers more cells');
});

test('a cone opens 60 degrees from its origin, out to the target and not beyond', () => {
  const origin = { q: 5, r: 5 }, target = { q: 9, r: 5 };
  const cone = g.coneCells(origin, target);
  assert.ok(keys(cone).includes(key(target)));
  assert.ok(!keys(cone).includes(key(origin)), 'the origin cell itself is not hit');
  assert.ok(cone.every(c => g.hexDistance(origin, c) <= 4));
  const o = g.hexToPixel(origin.q, origin.r);
  for (const c of cone) {
    const p = g.hexToPixel(c.q, c.r);
    assert.ok(Math.abs(Math.atan2(p.y - o.y, p.x - o.x)) <= Math.PI / 6 + 1e-6, key(c) + ' is inside the wedge');
  }
  assert.strictEqual(cone.filter(c => c.r < 5).length, cone.filter(c => c.r > 5).length, 'symmetric about its axis');
  assert.deepStrictEqual(plain(g.coneCells(origin, origin)), []);
});

// ── walls ────────────────────────────────────────────────────────────────────
const walls = load(FILE, ['segIntersect', 'projectOnSegment']);
const pt = (x, y) => ({ x, y });

test('two wall segments cross, touch or miss', () => {
  const cross = walls.segIntersect;
  assert.strictEqual(cross(pt(0, 0), pt(10, 10), pt(0, 10), pt(10, 0)), true, 'an X');
  assert.strictEqual(cross(pt(0, 0), pt(10, 0), pt(0, 5), pt(10, 5)), false, 'parallel');
  assert.strictEqual(cross(pt(0, 0), pt(10, 0), pt(10, 0), pt(10, 10)), true, 'sharing an end point');
  assert.strictEqual(cross(pt(0, 0), pt(10, 0), pt(5, 0), pt(5, 10)), true, 'a T');
  assert.strictEqual(cross(pt(0, 0), pt(10, 0), pt(5, 0), pt(15, 0)), true, 'overlapping on one line');
  assert.strictEqual(cross(pt(0, 0), pt(4, 0), pt(5, 0), pt(9, 0)), false, 'on one line, apart');
  assert.strictEqual(cross(pt(0, 0), pt(4, 4), pt(5, 5.5), pt(9, 0)), false, 'a near miss');
});

test('a point is projected onto a wall segment, never past its ends', () => {
  const project = (p, a, b) => plain(walls.projectOnSegment(p, a, b));
  assert.deepStrictEqual(project(pt(5, 7), pt(0, 0), pt(10, 0)), { x: 5, y: 0, t: 0.5, len: 10 });
  assert.deepStrictEqual(project(pt(-4, 3), pt(0, 0), pt(10, 0)), { x: 0, y: 0, t: 0, len: 10 });
  assert.deepStrictEqual(project(pt(99, 3), pt(0, 0), pt(10, 0)), { x: 10, y: 0, t: 1, len: 10 });
  assert.deepStrictEqual(project(pt(5, 5), pt(2, 2), pt(2, 2)), { x: 2, y: 2, t: 0, len: 0 }, 'a segment of no length');
});

// ── senses, colours, names ───────────────────────────────────────────────────
const misc = load(FILE, ['FEET_PER_HEX', 'parseSenses', 'hueDistance', 'hsbToHex', 'hexToHsb', 'lightDefaultName', 'canonical']);

test('senses are read from a stat-block line, in cells', () => {
  assert.deepStrictEqual(plain(misc.parseSenses('darkvision 60 ft., passive Perception 12')),
    { kind: 'darkvision', range: 12, truesight: 0, blindsight: 0, darkvision: 12 });
  // several senses are all kept; "kind" names the strongest
  assert.deepStrictEqual(plain(misc.parseSenses('Blindsight 60 ft., Darkvision 120 ft.')),
    { kind: 'blindsight', range: 12, truesight: 0, blindsight: 12, darkvision: 24 });
  assert.deepStrictEqual(plain(misc.parseSenses('')), { kind: 'normal', range: 0, truesight: 0, blindsight: 0, darkvision: 0 });
  assert.strictEqual(misc.parseSenses(null).kind, 'normal');
});

test('the distance between two hues goes the short way round the wheel', () => {
  assert.strictEqual(misc.hueDistance(350, 10), 20);
  assert.strictEqual(misc.hueDistance(0, 180), 180);
  assert.strictEqual(misc.hueDistance(-10, 10), 20);
  assert.strictEqual(misc.hueDistance(725, 5), 0);
});

test('colours convert between hue/saturation/brightness and hex, and back', () => {
  assert.strictEqual(misc.hsbToHex(0, 100, 100), '#ff0000');
  assert.strictEqual(misc.hsbToHex(120, 100, 100), '#00ff00');
  assert.strictEqual(misc.hsbToHex(0, 0, 50), '#808080');
  assert.deepStrictEqual(plain(misc.hexToHsb('#0000ff')), { h: 240, s: 100, b: 100 });
  assert.deepStrictEqual(plain(misc.hexToHsb('#f00')), { h: 0, s: 100, b: 100 }, 'three-digit hex');
  for (const [h, s, b] of [[30, 80, 90], [200, 40, 60], [300, 100, 20]]) {
    const back = misc.hexToHsb(misc.hsbToHex(h, s, b));
    assert.ok(Math.abs(back.h - h) <= 2 && Math.abs(back.s - s) <= 2 && Math.abs(back.b - b) <= 1, [h, s, b] + ' → ' + JSON.stringify(back));
  }
});

test('a light source gets a default name until the DM names it', () => {
  assert.strictEqual(misc.lightDefaultName(null), 'Light');
  assert.strictEqual(misc.lightDefaultName({ fromToken: true, tokenName: 'Mira' }), 'Mira’s light');
  assert.strictEqual(misc.lightDefaultName({ fromToken: true }), 'Token’s light');
  assert.strictEqual(misc.lightDefaultName({ color: 'custom' }), 'Custom light');
  assert.strictEqual(misc.lightDefaultName({ color: 'torch' }), 'Torch');
  assert.strictEqual(misc.lightDefaultName({}), 'Light');
});

test('canonical writes the same text for the same data, whatever the key order', () => {
  assert.strictEqual(misc.canonical({ b: 1, a: [2, { d: 1, c: null }] }), misc.canonical({ a: [2, { c: null, d: 1 }], b: 1 }));
  assert.notStrictEqual(misc.canonical({ a: [1, 2] }), misc.canonical({ a: [2, 1] }), 'the order of a list does matter');
});

// ── dragging a box to select tokens, without fighting the pan ────────────────
// A drag on the map either pans it or draws a selection box. marqueeTakes decides.
function marquee(state = {}) {
  return load(FILE, ['marqueeTakes'], Object.assign({ IS_DM: true, wallMode: false, lightPlaceMode: false, openingMode: false, mapEditMode: false,
    effectsMode: false, measureMode: false, pingMode: false, mapZoom: 100 }, state)).marqueeTakes;
}
// a pointer-down on an element that sits inside whatever `inside` names (a CSS selector fragment)
const press = (extra = {}, inside = '') => Object.assign({ button: 0, shiftKey: false,
  target: { closest: selectors => (inside && selectors.includes(inside) ? {} : null) } }, extra);

test('at normal zoom a drag on the empty map draws a selection box', () => {
  assert.strictEqual(marquee()(press()), true);
});

test('zoomed in, a plain drag pans and Shift+drag selects', () => {
  assert.strictEqual(marquee({ mapZoom: 150 })(press()), false);
  assert.strictEqual(marquee({ mapZoom: 150 })(press({ shiftKey: true })), true);
});

test('a drag that starts on a token, a panel or a control is never a selection box', () => {
  for (const inside of ['.map-token', '.house-marker', '#lightPanel', '.token-sel-bar', 'button', 'input']) {
    assert.strictEqual(marquee()(press({ shiftKey: true }, inside)), false, inside);
  }
});

test('placement tools, other mouse buttons and players never start a selection box', () => {
  for (const tool of ['wallMode', 'lightPlaceMode', 'openingMode', 'mapEditMode', 'effectsMode', 'measureMode', 'pingMode']) {
    assert.strictEqual(marquee({ [tool]: true })(press({ shiftKey: true })), false, tool);
  }
  assert.strictEqual(marquee()(press({ button: 2 })), false, 'right button');
  assert.strictEqual(marquee({ IS_DM: false })(press()), false, 'a player');
});
