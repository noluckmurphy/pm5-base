// Zone 2 views (tv/zone2.js): which sessions may switch, and the scoring
// for Channel, Bullseye and Rhythm against Kyle's Dec 15 Zone 2 row.
//   node --test test/zone2.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { zone2Logic: Z } = require('../tv/zone2.js');
const row = require('./fixtures/2026-12-15-1708-zone2-strokes.json');
const BAND = [125, 137];        // Zone 2 from max 174 / rest 52

test('only Zone 2 and Just Row unlock the views', () => {
    for (const p of ['zone2', 'free']) assert.equal(Z.unlocked(p), true, p);
    for (const p of ['threshold', 'max', 'test', 'race', undefined]) assert.equal(Z.unlocked(p), false, String(p));
});

test('a locked session always shows the numbers, whatever was used last', () => {
    assert.equal(Z.shown('bullseye', 'zone2'), 'bullseye');
    assert.equal(Z.shown('rhythm', 'free'), 'rhythm');
    for (const p of ['threshold', 'max', 'test']) assert.equal(Z.shown('channel', p), 'numbers', p);
    assert.equal(Z.shown('nonsense', 'zone2'), 'numbers');
});

test('← → cycle through the four views', () => {
    assert.equal(Z.step('numbers', 1), 'channel');
    assert.equal(Z.step('rhythm', 1), 'numbers');
    assert.equal(Z.step('numbers', -1), 'rhythm');
    assert.equal(Z.step('bullseye', -1), 'channel');
});

test('bullseye: the 2:14.5 boat at r18–20 is 144 W at 19 spm', () => {
    const tg = Z.target({ boat: 134.5, rateLo: 18, rateHi: 20 });
    assert.deepEqual({ watts: tg.watts, rate: tg.rate, auto: tg.auto }, { watts: 144, rate: 19, auto: false });
});

test('bullseye on the Dec 15 row: best streak 39', () => {
    const b = Z.bullseye(row.strokes, 140, Z.target({ boat: 134.5, rateLo: 18, rateHi: 20 }));
    assert.equal(b.best, 39);
    assert.ok(b.score > 1500, `score ${b.score}`);
    assert.ok(b.dots.length <= 12);
});

test('bullseye scores rings 5/3/2/1 and breaks the streak outside the 3 ring', () => {
    const tg = { watts: 150, rate: 20 };
    assert.equal(Z.hit({ watts: 150, rate: 20 }, tg).points, 5);
    assert.equal(Z.hit({ watts: 154, rate: 20 }, tg).points, 3);          // 0.89 of a radius
    const wide = Z.hit({ watts: 150, rate: 22 }, tg);                      // 1.6 radii
    assert.equal(wide.points, 1);
    assert.equal(wide.keeps, false);
});

test('Just Row with no boat follows the last 30 strokes', () => {
    const b = Z.bullseye(row.strokes, 140, (st) => Z.target({}, st));
    assert.ok(b.best >= 30, `best ${b.best}`);
});

test('rhythm on the Dec 15 row: best smooth streak 32', () => {
    const r = Z.rhythm(row.strokes, 140);
    assert.equal(r.best, 32);
    assert.equal(r.bars.length, 12);
    assert.ok(r.ref && Math.abs(r.ref.ratio - 3.2) < 0.4, JSON.stringify(r.ref));
});

test('channel: no gates in the 8-minute warm-up, one a minute after', () => {
    const early = Z.channel(row.strokes, BAND, 300);
    assert.equal(early.warmup, true);
    assert.equal(early.gates.length, 0);
    assert.equal(early.warmupLeft, 180);
    const c = Z.channel(row.strokes, BAND);
    assert.equal(c.warmup, false);
    assert.equal(c.gates[0].min, 9);
    assert.equal(c.gates.length, 31);
    assert.ok(c.gates.every(g => g.ok));
    assert.equal(c.pct, 100);
});

test('HR is high only after 2 minutes over the soft edge without a break', () => {
    const at = (secs, hr) => Array.from({ length: secs / 3 + 1 }, (_, i) => ({ at: i * 3, hr }));
    assert.equal(Z.high(at(117, 141), 140), false);
    assert.equal(Z.high(at(120, 141), 140), true);
    assert.equal(Z.high(at(1200, 140), 140), false);        // on the edge is fine for as long as it lasts
    const dip = at(150, 141); dip[30].hr = 140;             // a dip starts the clock again
    assert.equal(Z.high(dip, 140), false);
    assert.equal(Z.high([], 140), false);
    assert.equal(Z.softEdge(140, 137), 140);
    assert.equal(Z.softEdge(undefined, 137), 140);
    assert.equal(Z.softEdge(120, 137), 140);                // a plan edge inside the zone is a mistake
});

test('high HR pauses scoring without breaking a streak', () => {
    const s = (at, hr, rate = 20, watts = 150) => ({ at, hr, rate, watts, driveLen: 1.3, driveTime: 0.7, recTime: 2.2 });
    const easy = Array.from({ length: 10 }, (_, i) => s(i * 3, 130));
    const drift = Array.from({ length: 40 }, (_, i) => s(30 + i * 3, 141));      // over the edge, not 2 minutes yet: scores
    const hot = Array.from({ length: 5 }, (_, i) => s(150 + i * 3, 141, 26, 250));
    const b = Z.bullseye([...easy, ...drift, ...hot, s(165, 132)], 140, { watts: 150, rate: 20 });
    assert.equal(b.streak, 51);       // the five hot strokes neither scored nor broke it
    assert.equal(Z.bullseye([...easy, ...drift, ...hot], 140, { watts: 150, rate: 20 }).paused, true);
    const r = Z.rhythm([...easy, ...drift, ...hot], 140);
    assert.equal(r.bars.filter(x => x.verdict === 'paused').length, 5);
});

test('progress: share done and where the piece ends at the average pace', () => {
    assert.deepEqual(Z.progress({ kind: 'time', total: 1800 }, 900, 3300), { kind: 'time', total: 1800, done: 0.5, finish: 6600 });
    assert.deepEqual(Z.progress({ kind: 'distance', total: 6000 }, 600, 2000), { kind: 'distance', total: 6000, done: 1 / 3, finish: 1800 });
    assert.equal(Z.progress({ kind: 'time', total: 1800 }, 10, 40).finish, null);
    assert.equal(Z.progress({ kind: 'time', total: 0 }, 60, 200).kind, null);
    assert.equal(Z.progress(null, 60, 200).finish, null);
});

test('records keep the best streaks across rows', () => {
    assert.deepEqual(Z.records({ bullseye: 40 }, { bullseye: 39, rhythm: 12 }), { records: { bullseye: 40, rhythm: 12 }, changed: true });
    assert.equal(Z.records({ bullseye: 40, rhythm: 12 }, { bullseye: 39, rhythm: 12 }).changed, false);
});
