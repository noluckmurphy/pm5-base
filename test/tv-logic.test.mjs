// Pure tests for the TV display's maths (tv/tv-logic.js). No DOM needed.
//   node --test test/tv-logic.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { tvLogic: L } = createRequire(import.meta.url)('../tv/tv-logic.js');

test('parsePace reads m:ss.s and plain seconds', () => {
    assert.equal(L.parsePace('1:55.5'), 115.5);
    assert.equal(L.parsePace('2:08'), 128);
    assert.equal(L.parsePace('115.5'), 115.5);
    assert.ok(Number.isNaN(L.parsePace('')));
    assert.ok(Number.isNaN(L.parsePace('fast')));
    assert.ok(Number.isNaN(L.parsePace('1:75')));
});

test('formatPace shows tenths and truncates like the PM5', () => {
    assert.equal(L.formatPace(115.5), '1:55.5');
    assert.equal(L.formatPace(105), '1:45.0');
    assert.equal(L.formatPace(119.96), '1:59.9');   // the PM5 truncates
    assert.equal(L.formatPace(122.25), '2:02.2');
    assert.equal(L.formatPace(0), '-:--.-');
    assert.equal(L.formatPace(undefined), '-:--.-');
});

test('formatClock shows m:ss and h:mm:ss', () => {
    assert.equal(L.formatClock(0), '0:00');
    assert.equal(L.formatClock(754.9), '12:34');
    assert.equal(L.formatClock(3725), '1:02:05');
});

test('paceStatus compares against the band, lower pace = faster', () => {
    assert.deepEqual(L.paceStatus(116, 115.5, 116.5), { status: 'on', delta: 0 });
    assert.equal(L.paceStatus(114.5, 115.5, 116.5).status, 'fast');
    assert.equal(L.paceStatus(114.5, 115.5, 116.5).delta, -1);
    assert.equal(L.paceStatus(118, 115.5, 116.5).status, 'slow');
    assert.equal(L.paceStatus(118, 115.5, 116.5).delta, 1.5);
    assert.equal(L.paceStatus(116, NaN, NaN).status, 'none');
    assert.equal(L.paceStatus(0, 115.5, 116.5).status, 'none');
});

test('rateStatus', () => {
    assert.equal(L.rateStatus(25, 24, 26), 'on');
    assert.equal(L.rateStatus(22, 24, 26), 'low');
    assert.equal(L.rateStatus(30, 24, 26), 'high');
    assert.equal(L.rateStatus(25, NaN, NaN), 'none');
});

test('hrZone uses lower edges and treats 0/255 as no strap', () => {
    const b = [125, 139, 153, 166];
    assert.equal(L.hrZone(110, b), 1);
    assert.equal(L.hrZone(125, b), 2);
    assert.equal(L.hrZone(138, b), 2);
    assert.equal(L.hrZone(139, b), 3);
    assert.equal(L.hrZone(170, b), 5);
    assert.equal(L.hrZone(0, b), 0);
    assert.equal(L.hrZone(255, b), 0);
});

test('boatGap is metres ahead of a boat at target pace', () => {
    // 120 s at 2:00/500m = 500 m. 510 m rowed -> 10 m ahead.
    assert.equal(L.boatGap(510, 120, 120), 10);
    assert.equal(L.boatGap(490, 120, 120), -10);
    assert.equal(L.boatGap(100, 0, 120), null);
    assert.equal(L.boatGap(100, 30, NaN), null);
});

test('rest and finished states', () => {
    assert.ok(L.isRest(3));
    assert.ok(!L.isRest(5));
    assert.ok(L.isFinished(10));
    assert.ok(!L.isFinished(1));
});

test('remaining works for time and distance pieces only', () => {
    assert.deepEqual(L.remaining({ workoutDuration: 2000, workoutDurationType: 0x80, distance: 1500 }),
        { kind: 'distance', value: 500 });
    assert.deepEqual(L.remaining({ workoutDuration: 1800, workoutDurationType: 0x00, elapsedTime: 600 }),
        { kind: 'time', value: 1200 });
    assert.equal(L.remaining({ workoutDuration: 2000, workoutDurationType: 0x80, distance: 2500 }), null);
    assert.equal(L.remaining({ workoutDuration: 0, workoutDurationType: 0x80, distance: 10 }), null);
    assert.equal(L.remaining({ workoutDuration: 300, workoutDurationType: 0x40, distance: 10 }), null);
});

test('presets have a fast edge at or below the slow edge', () => {
    for (const [id, p] of Object.entries(L.PRESETS)) {
        if (Number.isNaN(p.fast)) continue;
        assert.ok(p.fast <= p.slow, id);
        assert.ok(p.rateLo <= p.rateHi, id);
    }
});

test('planMismatch flags a PM5 programme that differs from the plan', () => {
    const plan = { kind: 'distance', total: 2000, rest: 300 };
    assert.deepEqual(L.planMismatch(plan, { kind: 'distance', size: 250, total: 2000 }, 300), []);
    assert.deepEqual(L.planMismatch(plan, { kind: 'distance', size: 250, total: 2000 }, undefined), []);
    assert.deepEqual(L.planMismatch(plan, { kind: 'distance', size: 250, total: 2000 }, 240), ['plan 5:00 rest, PM5 4:00']);
    assert.deepEqual(L.planMismatch(plan, { kind: 'distance', size: 100, total: 500 }), ['plan 2000m, PM5 500m']);
    assert.deepEqual(L.planMismatch(plan, { kind: 'distance', size: 500, total: 0 }), ['plan 2000m, PM5 just row']);
    assert.deepEqual(L.planMismatch(null, { kind: 'distance', size: 500, total: 0 }), []);
});

test('suggestSession spots a PM5 workout that belongs to another session (#6)', () => {
    const today = '2026-12-24';
    const D = (total, extra = {}) => ({ chunk: { kind: 'distance', total }, interval: true, today, ...extra });
    const T = (total, extra = {}) => ({ chunk: { kind: 'time', total }, interval: false, today, ...extra });
    // patterns, with no plan to go on
    assert.deepEqual(L.suggestSession(D(2000, { preset: 'zone2' })), { preset: 'threshold', date: null });
    assert.deepEqual(L.suggestSession(D(1500, { preset: 'zone2' })), { preset: 'threshold', date: null });
    assert.deepEqual(L.suggestSession(D(500, { preset: 'threshold' })), { preset: 'max', date: null });
    assert.deepEqual(L.suggestSession(D(2000, { interval: false, preset: 'threshold' })), { preset: 'test', date: null });
    assert.deepEqual(L.suggestSession(T(1800, { preset: 'threshold' })), { preset: 'zone2', date: null });
    // nothing to say
    assert.equal(L.suggestSession(T(1800, { preset: 'zone2' })), null);
    assert.equal(L.suggestSession(T(600, { preset: 'threshold' })), null);
    assert.equal(L.suggestSession(D(1000, { preset: 'zone2' })), null);
    assert.equal(L.suggestSession(D(0, { preset: 'threshold' })), null);              // Just Row
    assert.equal(L.suggestSession({ chunk: null, interval: true, preset: 'zone2', today }), null);
    assert.equal(L.suggestSession(D(500, { interval: undefined, preset: 'zone2' })), null);
});

test('suggestSession prefers a matching plan day, and stays quiet when two types share the piece (#6)', () => {
    const day = (preset, kind, total, reps) => ({ preset, piece: { kind, total, reps } });
    const days = {
        '2026-12-08': day('threshold', 'distance', 2000, 2),
        '2026-12-12': day('test', 'distance', 2000, 1),
        '2026-12-24': day('threshold', 'distance', 2000, 2),
        '2026-12-25': { preset: 'zone2' },
        '2026-12-26': day('max', 'distance', 750, 3),
        '2026-12-29': day('threshold', 'distance', 1000, 4),
        '2026-12-31': day('max', 'distance', 1000, 2),
        '2027-01-19': day('max', 'time', 60, 4),
    };
    const ask = (total, preset, extra = {}) => L.suggestSession({ chunk: { kind: 'distance', total }, interval: true, preset, days, today: '2026-12-25', ...extra });
    assert.deepEqual(ask(750, 'zone2'), { preset: 'max', date: '2026-12-26' });
    // both 2×2000m days are behind: the latest one
    assert.deepEqual(ask(2000, 'zone2'), { preset: 'threshold', date: '2026-12-24' });
    // on the 23rd the upcoming one wins over the 8th
    assert.equal(ask(2000, 'zone2', { today: '2026-12-23' }).date, '2026-12-24');
    // 1000m intervals are planned as both threshold and race pace
    assert.equal(ask(1000, 'zone2'), null);
    // a single 2000m is the test, not the 2×2000m
    assert.deepEqual(ask(2000, 'zone2', { interval: false }), { preset: 'test', date: '2026-12-12' });
    // today's own piece is on the PM5
    assert.equal(ask(2000, 'threshold', { today: '2026-12-24', piece: days['2026-12-24'].piece }), null);
    // too far off to count, and no pattern for 4×1:00
    assert.equal(L.suggestSession({ chunk: { kind: 'time', total: 60 }, interval: true, preset: 'zone2', days, today: '2026-12-25' }), null);
});

test('pace boat sits inside the band and steps 0.1s (#29)', () => {
    assert.equal(L.boatInBand(128, 135, null), 131.5);
    assert.equal(L.boatInBand(128.5, 135, null), 131.7);  // middle cut to a tenth, as shown
    assert.equal(L.boatInBand(128, 135, 130), 130);
    assert.equal(L.boatInBand(128, 135, 140), 135);
    assert.equal(L.boatInBand(undefined, 135, 130), null);
    const band = { fast: 128, slow: 135 };
    assert.equal(L.stepBoat(null, -1, band), 131.4);
    assert.equal(L.stepBoat(130, 1, band), 130.1);
    assert.equal(L.stepBoat(130.1, 1, band), 130.2);
    assert.equal(L.stepBoat(128, -1, band), 128);       // stays at the fast edge
    assert.equal(L.stepBoat(128.1, -1, band), 128);
    // coarse (held) steps land on the half-second grid
    assert.equal(L.stepBoat(130.3, 1, band, 0.5), 130.5);
    assert.equal(L.stepBoat(130.3, -1, band, 0.5), 130);
    assert.equal(L.stepBoat(130.5, 1, band, 0.5), 131);
});

test('pace boat steps never drift off the tenths grid', () => {
    let b = 130;
    for (let i = 0; i < 37; i++) b = L.stepBoat(b, 1);
    assert.equal(b, 133.7);
    assert.equal(L.formatPace(b), '2:13.7');
    for (let i = 0; i < 37; i++) b = L.stepBoat(b, -1);
    assert.equal(b, 130);
});

test('PM5-only boat starts at 2:10, turns off past 3:00, and makes a ±1s band (#29)', () => {
    assert.equal(L.stepBoat(null, -1), 130);
    assert.equal(L.stepBoat(null, 1), null);
    assert.equal(L.stepBoat(130, 1), 130.1);
    assert.equal(L.stepBoat(130, -1), 129.9);
    assert.equal(L.stepBoat(130.5, 1), 130.6);          // an old 0.5s saved boat still steps cleanly
    assert.equal(L.stepBoat(179.9, 1), 180);
    assert.equal(L.stepBoat(180, 1), null);
    assert.equal(L.stepBoat(85, -1), 85);
    assert.deepEqual(L.boatBand(130), { fast: 129, slow: 131 });
    assert.equal(L.boatBand(null), null);
});

test('holding ↑/↓ speeds the boat up to 0.5s steps, rate-limited', () => {
    const hold = { key: null, since: 0, last: 0 };
    assert.equal(L.boatStepFor(hold, 'ArrowUp', false, 0), 0.1);       // tap
    assert.equal(L.boatStepFor(hold, 'ArrowUp', true, 500), 0.1);      // held < 1s: still fine
    assert.equal(L.boatStepFor(hold, 'ArrowUp', true, 1000), 0.5);     // held 1s: coarse
    assert.equal(L.boatStepFor(hold, 'ArrowUp', true, 1050), 0);       // too soon: skip
    assert.equal(L.boatStepFor(hold, 'ArrowUp', true, 1150), 0.5);
    assert.equal(L.boatStepFor(hold, 'ArrowDown', true, 1200), 0.1);   // other key starts over
    assert.equal(L.boatStepFor(hold, 'ArrowDown', false, 3000), 0.1);  // new press starts over
});

test('race strip position and gap text (#29)', () => {
    assert.equal(L.stripPos(0), 0.5);
    assert.equal(L.stripPos(12.5), 0.75);
    assert.equal(L.stripPos(-100), 0);
    assert.equal(L.boatGapText(6.4, 130), '+6m vs 2:10.0 boat');
    assert.equal(L.boatGapText(-3, 130), '−3m vs 2:10.0 boat');
    assert.equal(L.boatGapText(0.2, 130), 'Level with 2:10.0 boat');
});

test('HR zones by heart-rate reserve: max 177, resting 52', () => {
    assert.deepEqual(L.hrBoundsFrom(177, 52), [127, 140, 152, 165]);
    assert.deepEqual(L.DEFAULT_HR_BOUNDS, [127, 140, 152, 165]);
    // Max 174 (Dec 12 2k test): Zone 2 is 125–137, Zone 3 138–149, as in the plan.
    assert.deepEqual(L.hrBoundsFrom(174, 52), [125, 138, 150, 162]);
    assert.equal(L.hrZone(137, L.hrBoundsFrom(174, 52)), 2);
    assert.equal(L.hrBoundsFrom(undefined, 52), null);
    assert.equal(L.hrBoundsFrom(50, 52), null);
    assert.equal(L.hrZone(139, L.DEFAULT_HR_BOUNDS), 2);
    assert.equal(L.hrZone(165, L.DEFAULT_HR_BOUNDS), 5);
});

test('a session type picked on the remote never outlives the app or hides the plan', () => {
    const today = '2026-12-24';
    assert.equal(L.restoreManual({ date: today, preset: 'max', shift: 0, boat: null }, today), null);
    const boat = { date: today, preset: null, shift: 0, boat: 115.4 };
    assert.equal(L.restoreManual(boat, today), boat);
    assert.equal(L.restoreManual(boat, '2026-12-25'), null);
    assert.equal(L.restoreManual(undefined, today), null);
    assert.equal(L.pickPreset('max', 'threshold'), 'max');
    assert.equal(L.pickPreset('threshold', 'threshold'), null);   // back on the plan
    assert.equal(L.pickPreset('threshold', undefined), 'threshold');
});
