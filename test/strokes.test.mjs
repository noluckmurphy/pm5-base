// Stroke-by-stroke log (tv/strokes.js).
//   node --test test/strokes.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { StrokeLog, REST_EVERY, AFTER_MAX } = createRequire(import.meta.url)('../tv/strokes.js');

const stroke = (n, t) => ({ elapsedTime: t, distance: n * 10.2, driveLength: 1.42, driveTime: 0.82, strokeRecoveryTime: 2.1,
    strokeDistance: 10.2, peakDriveForce: 201.3, averageDriveForce: 120.55, strokeCount: n });

test('one entry per stroke with status, watts and stroke stats merged in', () => {
    const log = new StrokeLog();
    const ctx = { piece: 1 };
    let now = 1000;
    log.feed({ currentPace: 132.86, strokeRate: 20, heartRate: 131 }, now, ctx);
    log.feed(stroke(1, 3), now += 100, ctx);
    log.feed(stroke(1, 3), now += 100, ctx);                     // repeat of the same stroke
    log.feed({ strokePower: 151, strokeCount: 1 }, now += 50, ctx);
    log.feed({ strokePower: 155, strokeCount: 2 }, now += 3000, ctx);   // 0x36 before 0x35
    log.feed(stroke(2, 6), now += 50, ctx);
    const out = log.toJSON();
    assert.equal(out.length, 2);
    assert.deepEqual(out[0], { n: 1, piece: 1, at: 0, t: 3, d: 10.2, pace: 132.9, rate: 20, hr: 131, watts: 151,
        driveLen: 1.42, driveTime: 0.82, recTime: 2.1, strokeDist: 10.2, peakForce: 201.3, avgForce: 120.6 });
    assert.equal(out[1].watts, 155);
    assert.ok(!('_ms' in out[0]));
});

test('a force curve spread over packets goes on its stroke, whichever arrives first', () => {
    const log = new StrokeLog();
    const ctx = { piece: 1 };
    log.feed(stroke(1, 3), 1000, ctx);
    log.feed({ forceCurve: { total: 2, seq: 0, points: [10, 80, 150] } }, 1100, ctx);
    log.feed({ forceCurve: { total: 2, seq: 1, points: [190, 120, 30] } }, 1150, ctx);
    // next stroke: curve first, then its stroke packet
    log.feed({ forceCurve: { total: 1, seq: 0, points: [12, 90, 20] } }, 4000, ctx);
    log.feed(stroke(2, 6), 4100, ctx);
    const out = log.toJSON();
    assert.deepEqual(out[0].curve, [10, 80, 150, 190, 120, 30]);
    assert.deepEqual(out[1].curve, [12, 90, 20]);
    assert.equal(log.curves, 2);
});

test('a stale curve is not pinned on a later stroke', () => {
    const log = new StrokeLog();
    log.feed({ forceCurve: { total: 1, seq: 0, points: [1, 2] } }, 1000, { piece: 1 });
    log.feed(stroke(1, 3), 9000, { piece: 1 });
    assert.equal(log.toJSON()[0].curve, undefined);
});

test('rest and after-finish heart rate are sampled every few seconds, then stop', () => {
    const log = new StrokeLog();
    log.feed({ heartRate: 170 }, 0, { piece: 1, resting: true });   // nothing rowed yet: ignored
    log.feed(stroke(1, 3), 1000, { piece: 1 });
    for (let s = 1; s <= 30; s++) log.feed({ heartRate: 170 - s }, 1000 + s * 1000, { piece: 1, resting: true });
    const rests = log.toJSON().filter(e => e.rest);
    assert.equal(rests.length, Math.floor(30 / REST_EVERY));
    assert.deepEqual(rests[0], { rest: true, piece: 1, at: 1, hr: 169 });   // first sample as the rest starts
    // finished: samples marked after, for AFTER_MAX seconds only
    const log2 = new StrokeLog();
    log2.feed(stroke(1, 3), 0, { piece: 1 });
    for (let s = 1; s <= AFTER_MAX + 60; s++) log2.feed({ heartRate: 150 }, s * 1000, { piece: 1, finished: true });
    const after = log2.toJSON().filter(e => e.after);
    assert.ok(after.length >= AFTER_MAX / REST_EVERY - 1 && after.length <= AFTER_MAX / REST_EVERY + 1, `${after.length}`);
});

test('stroke counts restart per piece without dropping strokes', () => {
    const log = new StrokeLog();
    log.feed(stroke(1, 3), 0, { piece: 1 });
    log.feed(stroke(2, 6), 3000, { piece: 1 });
    log.feed(stroke(1, 3), 70000, { piece: 2 });
    assert.equal(log.strokeCount, 3);
});

test('nothing rowed saves null', () => {
    assert.equal(new StrokeLog().toJSON(), null);
});

test('a stroke taken during a rest is kept but marked inRest', () => {
    const log = new StrokeLog();
    log.feed(stroke(1, 1), 1000, { piece: 1 });
    log.feed({ ...stroke(2, 349), heartRate: 130 }, 5000, { piece: 1, resting: true });
    const s = log.entries.filter(e => !e.rest);
    assert.equal(s.length, 2);
    assert.equal(s[0].inRest, undefined);
    assert.equal(s[1].inRest, true);
});
