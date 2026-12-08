// Finish page "today vs last similar row" (tv/compare.js).
//   node --test test/compare.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const req = createRequire(import.meta.url);
const { compareLogic: C } = req('../tv/compare.js');
// Kyle's two Zone 2 rows from the workout-logs branch (split HR only, no strokes)
const nov29 = req('./fixtures/2026-11-29-1222-zone2-1x2400s.json');
const nov20 = req('./fixtures/2026-11-20-1615-zone2-1x1800s.json');

test('last similar row: same preset, earlier, not a test row', () => {
    const test16 = { ...nov20, startedAt: '2026-11-21T10:00:00Z', test: true };
    const thr = { ...nov20, startedAt: '2026-11-25T10:00:00Z', plan: { preset: 'threshold' }, program: { kind: 'distance', total: 2000 } };
    assert.equal(C.pickLast(nov29, [thr, test16, nov20, nov29]), nov20);
    assert.equal(C.pickLast(nov20, [nov29]), null);       // nothing earlier
});

test('last similar row: a 2-minute test row under the same preset is skipped', () => {
    const quick = { ...nov20, startedAt: '2026-11-30T22:31:00Z', totals: { ...nov20.totals, time: 120 } };
    const dec2 = { ...nov29, startedAt: '2026-12-02T12:00:00Z' };
    assert.equal(C.pickLast(dec2, [nov20, nov29, quick]), nov29);
    // a short row today still compares with an earlier short row
    const quick2 = { ...quick, startedAt: '2026-12-03T12:00:00Z' };
    assert.equal(C.pickLast(quick2, [nov29, quick]), quick);
});

test('Nov 29 vs Nov 20 Zone 2: creep, zone minutes, watts per beat, pace', () => {
    const rows = C.rows(nov29, nov20, [125, 138]);
    const by = Object.fromEntries(rows.map(r => [r.key, r]));
    assert.equal(by.creep.today, 4);
    assert.equal(by.creep.last, 5.8);
    assert.equal(by.creep.change, 'better');
    assert.deepEqual(by.zone.today, { inZone: 28, total: 40 });
    assert.deepEqual(by.zone.last, { inZone: 12, total: 30 });
    assert.equal(by.zone.change, 'better');
    assert.equal(by.wpb.change, 'same');
    assert.equal(by.pace.change, 'easier');               // labelled, not scored
    assert.equal(C.verdict(rows).word, 'Engine coming back');
});

test('per-stroke HR is used when the file has strokes', () => {
    const strokes = [];
    for (let s = 0; s <= 1800; s += 3) strokes.push({ n: s / 3 + 1, piece: 1, at: s, hr: 120 + Math.floor(s / 60) * 0.5 });
    const f = { ...nov20, strokes };
    const series = C.hrSeries(f);
    assert.equal(series.length, strokes.length);
    assert.equal(C.hrCreep(series), 5);                   // +0.5 bpm a minute
    assert.equal(C.zoneMinutes(f, 125, 138).inZone, 20);  // HR 125+ from minute 10
});

test('verdict rules and edge cases', () => {
    assert.equal(C.verdict([{ change: 'worse' }, { change: 'worse' }, { change: 'better' }]).word, 'Take it easy');
    assert.equal(C.verdict([{ change: 'better' }, { change: 'worse' }]).word, 'Holding steady');
    assert.equal(C.verdict([{ change: null }]), null);
    assert.equal(C.hrCreep([{ min: 9, hr: 120 }, { min: 10, hr: 121 }]), null);   // too short
    assert.equal(C.judge(1.15, 1.16, { same: 0.02 }), 'same');
});

test('2k countdown and projection', () => {
    assert.deepEqual(C.nextTest({ '2026-11-19': { preset: 'test' }, '2026-12-12': { preset: 'test' } }, '2026-11-29'), { date: '2026-12-12', days: 13 });
    assert.equal(C.nextTest({}, '2026-11-29'), null);
    const broken = { program: { kind: 'distance', total: 500 }, pieces: [1, 2, 3, 4].map(() => ({ distance: 500 })), totals: { avgPace: 105 } };
    assert.deepEqual(C.projected2k([broken, nov20]), { lo: 422, hi: 428 });
});

test('HR high and low per piece, rests and paddling in the rest left out (Dec 2, 2×1500m)', () => {
    const f = req('./fixtures/2026-12-02-1417-free-2x1500m.json');
    const series = C.hrSeries(f);
    assert.ok(series.some(p => p.rest));                         // the 5:00 rest is in the line, flagged
    const marks = C.hrMarks(series);
    assert.deepEqual(marks.map(m => [m.piece, m.hi.hr, m.lo.hr]), [[1, 159, 126], [2, 165, 133]]);
    assert.ok(marks[1].lo.min >= marks[1].hi.min - 6);             // piece 2's low is in piece 2, not the rest
    // more than 3 pieces: one high and one low for the row
    const many = [1, 2, 3, 4].flatMap(k => [0, 1, 2].map(i => ({ min: k * 3 + i, hr: 140 + k * 3 + i, rest: false, piece: k })));
    assert.deepEqual(C.hrMarks(many).map(m => [m.piece, m.hi.hr, m.lo.hr]), [[null, 154, 144]]);
});

test('HR bands: Zone 2 days, hard days get Zone 5, Just row gets both', () => {
    const keys = (p, o) => C.hrBands(p, o).map(b => b.key);
    assert.deepEqual(keys('zone2'), ['zone2']);
    for (const p of ['threshold', 'max', 'test']) assert.deepEqual(keys(p), ['zone5']);
    assert.deepEqual(keys('free'), ['zone2', 'zone5']);
    assert.deepEqual(keys(undefined), ['zone2', 'zone5']);
    // provisional Zone 5, overridden by today.json targets.zone5
    assert.deepEqual(C.hrBands('max').map(b => [b.lo, b.hi]), [C.ZONE5]);
    assert.deepEqual(C.hrBands('threshold', { zone5: { lo: 168, hi: 182 } }).map(b => [b.lo, b.hi]), [[168, 182]]);
    assert.deepEqual(C.hrBands('zone2', { zone2: [124, 137] }).map(b => [b.lo, b.hi]), [[124, 137]]);
});
