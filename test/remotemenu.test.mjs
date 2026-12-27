import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { remoteMenuLogic: M } = createRequire(import.meta.url)('../tv/remotemenu.js');
const big = (m) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v?.[0] ?? null]));

test('Setup: session type and boat, and → names a suggested session', () => {
    const at = { page: 'setup', phase: 'setup', boat: true };
    assert.deepEqual(big(M.labels(at)), { up: 'Boat faster', down: 'Boat slower', left: 'Previous', right: 'Next', yellow: 'Button test' });
    assert.deepEqual(M.labels({ ...at, suggest: 'Race pace' }).right, ['Switch', 'to Race pace']);
    assert.equal(big(M.labels({ ...at, ideas: true })).up, 'Shorter ideas');
});

test('buttons that do nothing have no label', () => {
    assert.deepEqual(big(M.labels({ page: 'finish', phase: 'finish' })), { up: null, down: null, left: null, right: null, yellow: null });
    assert.equal(big(M.labels({ page: 'finish', phase: 'saved', compare: true })).left, 'Switch view');
    assert.equal(M.labels({ page: 'setup', phase: 'setup' }).up, null);
    // Race after the workout: the session type can't be changed there
    assert.equal(M.labels({ page: 'race', phase: 'saved', boat: true }).left, null);
    assert.deepEqual(M.labels({ page: 'race', phase: 'setup', views: true }).left, ['Previous', 'Race view']);
});

test('Yellow opens the button test before a row and after it is saved, not in between', () => {
    const at = (phase) => !!M.labels({ page: 'finish', phase }).yellow;
    assert.deepEqual(['setup', 'race', 'finish', 'saved'].map(at), [true, false, false, true]);
});

test('while rowing OK only says which arrows work', () => {
    assert.match(M.rowingHint({ boat: true }), /locked/);
    assert.equal(M.rowingHint({ boat: true, resting: true }), '↑ ↓ move the boat');
    assert.equal(M.rowingHint({ boat: true, boatOnly: true, views: true }), '← → change the view · ↑ ↓ move the boat');
});
