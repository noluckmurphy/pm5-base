// Page nav and remote focus (tv/nav.js).
//   node --test test/nav.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { navLogic: N } = createRequire(import.meta.url)('../tv/nav.js');

test('phase from the workout', () => {
    assert.equal(N.phase({}), 'setup');
    assert.equal(N.phase({ rowed: true }), 'race');
    assert.equal(N.phase({ rowed: true, finished: true }), 'finish');
    assert.equal(N.phase({ rowed: true, finished: true, saved: 'saving' }), 'finish');
    assert.equal(N.phase({ rowed: true, finished: true, saved: { ok: false } }), 'finish');   // save failed: still needs you
    assert.equal(N.phase({ rowed: true, finished: true, saved: { ok: true } }), 'saved');
});

test('Back lights the strip, arrows pick, OK opens, Back again closes', () => {
    let nav = N.initial();
    let r = N.key(nav, 'ArrowRight', { phase: 'setup' });
    assert.equal(r.handled, false);                   // the page's key
    r = N.key(nav, 'Back', { phase: 'setup' });
    assert.equal(r.nav.focus, 'strip');
    r = N.key(r.nav, 'ArrowRight', { phase: 'setup' });
    r = N.key(r.nav, 'ArrowRight', { phase: 'setup' });
    assert.equal(r.nav.sel, 'finish');
    assert.equal(r.nav.page, 'setup');                // not opened yet
    r = N.key(r.nav, 'ArrowRight', { phase: 'setup' });
    r = N.key(r.nav, 'ArrowRight', { phase: 'setup' });
    assert.equal(r.nav.sel, 'plan');
    r = N.key(r.nav, 'ArrowRight', { phase: 'setup' });
    assert.equal(r.nav.sel, 'plan');                  // stops at the end
    r = N.key(r.nav, 'Enter', { phase: 'setup' });
    assert.deepEqual([r.nav.page, r.nav.focus], ['plan', 'screen']);
    r = N.key(r.nav, 'Back', { phase: 'setup' });
    r = N.key(r.nav, 'Back', { phase: 'setup' });
    assert.equal(r.action, 'close');
});

test('strip is pinned to Race from the first stroke until the last piece ends', () => {
    let nav = N.follow(N.initial(), 'race');
    assert.equal(nav.page, 'race');
    let r = N.key(nav, 'Back', { phase: 'race' });
    r = N.key(r.nav, 'ArrowLeft', { phase: 'race' });
    assert.equal(r.action, 'locked');
    assert.equal(r.nav.sel, 'race');
    assert.equal(N.locked('race'), true);
    assert.equal(N.locked('finish'), false);
});

test('jumps to Finish once; leaving it keeps it there with the red dot', () => {
    let nav = N.follow(N.initial(), 'race');
    nav = N.follow(nav, 'finish');
    assert.equal(nav.page, 'finish');
    assert.ok(N.needsYou('finish'));
    // Kyle goes to Setup without an RPE
    let r = N.key(nav, 'Back', { phase: 'finish' });
    r = N.key(r.nav, 'ArrowLeft', { phase: 'finish' });
    r = N.key(r.nav, 'ArrowLeft', { phase: 'finish' });
    r = N.key(r.nav, 'Enter', { phase: 'finish' });
    assert.equal(r.nav.page, 'setup');
    nav = N.follow(r.nav, 'finish');                  // same phase: no second jump
    assert.equal(nav.page, 'setup');
    nav = N.follow(nav, 'saved');
    assert.equal(nav.page, 'setup');
    assert.ok(!N.needsYou('saved'));
});

test('rowing again starts a new race; strip focus times out after 5s', () => {
    let nav = N.follow(N.follow(N.follow(N.initial(), 'race'), 'finish'), 'saved');
    nav = N.follow(nav, 'race');
    assert.equal(nav.page, 'race');
    nav = N.follow(nav, 'finish');
    assert.equal(nav.page, 'finish');                 // jumps again for the new workout
    let r = N.key(nav, 'Back', { phase: 'finish', now: 1000 });
    assert.equal(N.tick(r.nav, 5999).focus, 'strip');
    assert.equal(N.tick(r.nav, 6000).focus, 'screen');
});
