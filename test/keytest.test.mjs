import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { keyTestLogic: K } = createRequire(import.meta.url)('../tv/keytest.js');

test('a press lights its button once and shows as the last key', () => {
    let s = K.press(K.initial(), 'KEYCODE_PROG_RED');
    s = K.press(s, 'KEYCODE_PROG_RED');
    assert.deepEqual(s.seen, ['red']);
    assert.deepEqual(s.other, []);
    assert.deepEqual(s.last, { label: 'Red', name: 'PROG_RED' });
    assert.deepEqual(K.press(s, 'KEYCODE_0').seen, ['red', '0']);
});

test('a key that matches no button is kept under its own name', () => {
    const s = K.press(K.press(K.initial(), 'KEYCODE_SETTINGS'), 'KEYCODE_SETTINGS');
    assert.deepEqual(s.seen, []);
    assert.deepEqual(s.other, ['SETTINGS']);
    // Android names an unknown key by its number alone: not a digit button
    assert.deepEqual(K.press(K.initial(), '7').other, ['KEY 7']);
});

test('no key belongs to two buttons', () => {
    const names = K.GROUPS.flatMap(g => g.buttons.flatMap(b => b.names));
    assert.equal(new Set(names).size, names.length);
});
