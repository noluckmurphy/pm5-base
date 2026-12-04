// Plan changes from the TV remote (tv/planedit.js).
//   node --test test/planedit.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { planEdit: E } = require('../tv/planedit.js');

const row = (title, preset = 'threshold') => ({ kind: 'row', preset, title });
const rest = () => ({ kind: 'rest', title: 'Rest', short: 'rest' });
// Fri 4 .. Sat 12 Dec 2026, shaped like the real Dec plan.
const plan = () => ({
    version: 2, updated: '2026-12-03', test: '2026-12-12',
    days: {
        '2026-12-04': row('Zone 2', 'zone2'),
        '2026-12-05': row('Max 4×500m', 'max'),
        '2026-12-06': row('Long Zone 2', 'zone2'),
        '2026-12-07': rest(),
        '2026-12-08': row('Threshold 2×2k'),
        '2026-12-09': rest(),
        '2026-12-10': row('Sharpener', 'max'),
        '2026-12-11': rest(),
        '2026-12-12': row('2k test', 'test'),
    },
    log: [],
});
const TODAY = '2026-12-05';
const AT = '2026-12-05T17:00:00Z';

test('skip: the day becomes a skipped rest day, input untouched', () => {
    const p = plan();
    const r = E.apply(p, 'skip', '2026-12-05', { today: TODAY, at: AT });
    assert.equal(r.ok, true);
    assert.equal(r.plan.days['2026-12-05'].kind, 'rest');
    assert.equal(r.plan.days['2026-12-05'].title, 'Skipped · Max 4×500m');
    assert.equal(p.days['2026-12-05'].kind, 'row');
    assert.equal(r.summary, 'Skipped Sat 5 Dec (Max 4×500m)');
    const c = r.plan.changes.at(-1);
    assert.deepEqual([c.by, c.action, c.date, c.at], ['tv', 'skip', '2026-12-05', AT]);
    assert.equal(c.before['2026-12-05'].title, 'Max 4×500m');
    assert.equal(r.plan.updated, TODAY);
});

test('swap: trades with the next row day', () => {
    const r = E.apply(plan(), 'swap', '2026-12-05', { today: TODAY, at: AT });
    assert.equal(r.ok, true);
    assert.equal(r.plan.days['2026-12-05'].title, 'Long Zone 2');
    assert.equal(r.plan.days['2026-12-06'].title, 'Max 4×500m');
});

test('swap: skips rest days, never swaps with the test', () => {
    const r = E.apply(plan(), 'swap', '2026-12-06', { today: TODAY, at: AT });
    assert.equal(r.plan.days['2026-12-06'].title, 'Threshold 2×2k');
    assert.equal(r.plan.days['2026-12-08'].title, 'Long Zone 2');
    assert.equal(r.plan.days['2026-12-07'].kind, 'rest');
    const last = E.apply(plan(), 'swap', '2026-12-10', { today: TODAY });
    assert.equal(last.ok, false);
    assert.match(last.why, /swap/);
});

test('push: slides sessions until a rest day takes the shift', () => {
    const r = E.apply(plan(), 'push', '2026-12-05', { today: TODAY, at: AT });
    assert.equal(r.ok, true);
    const d = r.plan.days;
    assert.equal(d['2026-12-05'].kind, 'rest');
    assert.match(d['2026-12-05'].sub, /Sun 6 Dec/);
    assert.equal(d['2026-12-06'].title, 'Max 4×500m');
    assert.equal(d['2026-12-07'].title, 'Long Zone 2');     // the rest day took it
    assert.equal(d['2026-12-08'].title, 'Threshold 2×2k'); // untouched after that
    assert.deepEqual(Object.keys(r.plan.changes.at(-1).before), ['2026-12-05', '2026-12-06', '2026-12-07']);
    assert.match(r.summary, /later sessions slide to Mon 7 Dec/);
});

test('push: straight into a rest day moves just that session', () => {
    const r = E.apply(plan(), 'push', '2026-12-08', { today: TODAY, at: AT });
    assert.equal(r.plan.days['2026-12-09'].title, 'Threshold 2×2k');
    assert.equal(r.plan.days['2026-12-10'].title, 'Sharpener');
    assert.doesNotMatch(r.summary, /slide/);
});

test('push: a missing date counts as a rest day', () => {
    const p = plan();
    delete p.days['2026-12-07'];
    const r = E.apply(p, 'push', '2026-12-06', { today: TODAY, at: AT });
    assert.equal(r.plan.days['2026-12-07'].title, 'Long Zone 2');
    assert.equal(r.plan.changes.at(-1).before['2026-12-07'], null);
    const u = E.apply(r.plan, 'undo', null, { today: TODAY, at: AT });
    assert.equal('2026-12-07' in u.plan.days, false);
});

test('push: never moves the test', () => {
    const p = plan();
    p.days['2026-12-11'] = row('Openers', 'max');
    const r = E.apply(p, 'push', '2026-12-10', { today: TODAY });
    assert.equal(r.ok, false);
    assert.match(r.why, /Ask Claude/);
});

test('refused: the test day, rest days, past days', () => {
    assert.match(E.apply(plan(), 'skip', '2026-12-12', { today: TODAY }).why, /chat/);
    assert.match(E.apply(plan(), 'skip', '2026-12-07', { today: TODAY }).why, /rowing days/);
    assert.match(E.apply(plan(), 'skip', '2026-12-04', { today: TODAY }).why, /over/);
});

test('undo: puts the touched days back and marks the change', () => {
    const p = plan();
    const r = E.apply(p, 'push', '2026-12-05', { today: TODAY, at: AT });
    const u = E.apply(r.plan, 'undo', null, { today: TODAY, at: AT });
    assert.equal(u.ok, true);
    assert.deepEqual(u.plan.days, p.days);
    assert.equal(u.plan.changes.length, 2);
    assert.equal(u.plan.changes[0].undone, true);
    assert.equal(u.plan.changes[1].action, 'undo');
    assert.match(u.summary, /^Undid: Pushed/);
    assert.equal(E.apply(u.plan, 'undo', null, { today: TODAY }).ok, false);   // no undo of an undo
});

test('undo: blocked once Claude has changed the plan since', () => {
    const r = E.apply(plan(), 'skip', '2026-12-05', { today: TODAY, at: AT });
    r.plan.changes.push({ at: AT, by: 'claude', summary: 'Logged Dec 5' });
    assert.equal(E.apply(r.plan, 'undo', null, { today: TODAY }).ok, false);
});

test('menu: every action with why it is unavailable', () => {
    const m = E.menu(plan(), '2026-12-10', TODAY);
    assert.deepEqual(m.map(i => i.id), ['skip', 'swap', 'push', 'undo']);
    assert.equal(m[0].why, null);
    assert.ok(m[1].why);           // nothing to swap with before the test
    assert.equal(m[2].why, null);  // Sat 11 is a rest day
    assert.ok(m[3].why);           // nothing to undo yet
});

test('changes list is capped', () => {
    let p = plan();
    for (let i = 0; i < E.MAX_CHANGES + 5; i++) {
        p = E.apply(p, 'swap', '2026-12-05', { today: TODAY, at: AT }).plan;
    }
    assert.equal(p.changes.length, E.MAX_CHANGES);
});

test('valid: needs days', () => {
    assert.equal(E.valid(plan()), true);
    assert.equal(E.valid({ version: 2 }), false);
    assert.equal(E.valid(null), false);
});
