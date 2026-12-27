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

test('HR bands: Zone 2 and Zone 5 on every session type', () => {
    for (const p of ['zone2', 'threshold', 'max', 'test', 'free', undefined])
        assert.deepEqual(C.hrBands(p).map(b => b.key), ['zone2', 'zone5']);
    assert.deepEqual(C.hrBands('max').map(b => [b.lo, b.hi]), [[127, 139], C.ZONE5]);
    assert.deepEqual(C.hrBands('threshold', { zone2: [124, 137], zone5: { lo: 168, hi: 182 } }).map(b => [b.lo, b.hi]), [[124, 137], [168, 182]]);
});

// Kyle, Dec 17 2026: 3x1500m threshold was judged against Dec 8's 2x2000m
// and called WORSE on pace, despite a whole extra 1500m.
const dec17 = req('./fixtures/2026-12-17-1931-threshold-3x1500m.json');
const dec8 = req('./fixtures/2026-12-08-1538-threshold-2x2000m.json');
const dec5 = req('./fixtures/2026-12-05-1302-max-4x500m.json');
const dec2 = req('./fixtures/2026-12-02-1417-free-2x1500m.json');     // a threshold-pace 2x1500m logged as PM5 only

test('vs last prefers the same piece length, even across presets', () => {
    assert.equal(C.pickLast(dec17, [dec2, dec5, dec8]), dec2);
    // with no same-length row it falls back to the last threshold
    assert.equal(C.pickLast(dec17, [dec5, dec8]), dec8);
    // Zone 2 never borrows a hard day, and a hard day never borrows Zone 2
    const z2 = { ...dec2, plan: { preset: 'zone2' } };
    assert.equal(C.pickLast(dec17, [z2, dec8]), dec8);
});

test('3x1500m vs 2x1500m: HR and spread on the shared pieces, pace counts the extra work', () => {
    const rows = C.rows(dec17, dec2, [125, 136]);
    const by = Object.fromEntries(rows.map(r => [r.key, r]));
    assert.equal(by.spread.today, 0.1);
    assert.equal(by.spread.change, 'same');
    assert.equal(by.hr.today, 152);
    assert.equal(by.pace.today, 115.6);
    assert.equal(by.pace.change, 'better');
    assert.equal(C.verdict(rows).word, 'Holding steady');
    assert.equal(C.paceNote(dec17, dec2), '3×1500m/4:00r vs 2×1500m/5:00r · HR and spread: pieces 1–2');
});

test('3x1500m vs 2x2000m: a different piece length shows pace but does not score it', () => {
    assert.equal(C.paceChange(dec17, dec8), 'other pieces');
    const by = Object.fromEntries(C.rows(dec17, dec8, [125, 136]).map(r => [r.key, r]));
    assert.equal(by.pace.change, 'other pieces');
    assert.equal(by.wpb.change, 'same');
    assert.equal(C.paceNote(dec17, dec8), '3×1500m/4:00r vs 2×2000m/5:00r');
});

test('pace change: same pace over clearly more work is better; faster over less is labelled', () => {
    const base = { program: { kind: 'distance', total: 1500 }, totals: { avgPace: 116, distance: 3000 } };
    assert.equal(C.paceChange({ ...base, totals: { avgPace: 116, distance: 4500 } }, base), 'better');
    assert.equal(C.paceChange({ ...base, totals: { avgPace: 114, distance: 1500 } }, base), 'less work');
    assert.equal(C.paceChange({ ...base, totals: { avgPace: 117, distance: 3000 } }, base), 'worse');
    const shortRest = { ...base, program: { ...base.program, rest: 180 }, totals: { avgPace: 117, distance: 3000 } };
    assert.equal(C.paceChange(shortRest, { ...base, program: { ...base.program, rest: 300 } }), 'less rest');
});

// ---------- Zone 2, led by pace (Kyle, Dec 27 2026) ----------
const require = createRequire(import.meta.url);
const dec27 = require('../visual/fixtures/zone2-long.json');
const dec4 = require('../visual/fixtures/workouts/2026-12-04-1257-zone2-1x2400s.json');
const dec6 = require('../visual/fixtures/workouts/2026-12-06-1049-zone2-1x2700s.json');

test('Dec 27 Zone 2: drift and beats over 137 against the rule', () => {
    const rows = C.rows(dec27, dec6, [125, 137], 140);
    const by = Object.fromEntries(rows.map(r => [r.key, r]));
    assert.equal(by.drift.today, 1.5);
    assert.equal(by.drift.last, 3.8);
    assert.equal(by.drift.change, 'good');
    assert.equal(by.beats.today, 2.7);
    assert.equal(by.beats.change, 'good');               // 139 at most, never over 140
    assert.equal(by.creep, undefined);
    assert.equal(rows.at(-1).key, 'zone');                // a footnote, not scored
    assert.equal(rows.at(-1).change, null);
    assert.equal(C.verdict(rows).word, 'Steady engine');
});

test('Dec 4 Zone 2 sat over 140 for 20 minutes: ran hot', () => {
    const rows = C.rows(dec4, null, [125, 137], 140);
    assert.equal(rows.find(r => r.key === 'beats').change, 'high');
    assert.equal(C.verdict(rows).word, 'Ran hot');
});

test('beats over the zone weigh how far and how long', () => {
    const at = hr => ({ pieces: [], strokes: Array.from({ length: 11 }, (_, i) => ({ at: i * 3, hr })) });   // 30 s
    assert.equal(C.beatMinutes(at(138), 137), 0.5);
    assert.equal(C.beatMinutes(at(141), 137), 2);
    assert.equal(C.beatMinutes(at(137), 137), 0);
    assert.equal(C.drift(at(130)), null);                 // too short to split in half
});
