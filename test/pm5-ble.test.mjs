// Pure test of the gatt.connect() timeout guard. No Bluetooth/DOM needed.
//   node --test test/pm5-ble.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { withTimeout } = createRequire(import.meta.url)('../lib/pm5-ble.js');

test('withTimeout resolves with the inner promise value when it settles first', async () => {
    const result = await withTimeout(Promise.resolve('connected'), 1000, 'too slow');
    assert.equal(result, 'connected');
});

test('withTimeout rejects with the given message if the inner promise never settles', async () => {
    const neverSettles = new Promise(() => {});
    await assert.rejects(
        () => withTimeout(neverSettles, 10, 'connection timed out'),
        { message: 'connection timed out' }
    );
});

test('withTimeout propagates the inner promise rejection when it rejects first', async () => {
    await assert.rejects(
        () => withTimeout(Promise.reject(new Error('device error')), 1000, 'too slow'),
        { message: 'device error' }
    );
});

const { parseForceCurve } = createRequire(import.meta.url)('../lib/pm5-ble.js');

test('parseForceCurve reads a multiplexed 0x3d packet and never reads past it', () => {
    // id 0x3d, 3 packets in this curve / 4 points, seq 1, points 10, 300, 512, 7
    const v = new Uint8Array([0x3d, 0x34, 1, 10, 0, 44, 1, 0, 2, 7, 0]);
    assert.deepEqual(parseForceCurve(v, 1), { total: 3, seq: 1, points: [10, 300, 512, 7] });
    // header claims 9 points but the packet is cut short
    assert.equal(parseForceCurve(new Uint8Array([0x3d, 0x19, 0, 1, 0, 2, 0]), 1).points.length, 2);
    // non-multiplexed layout (no id byte)
    assert.deepEqual(parseForceCurve(new Uint8Array([0x12, 5, 1, 0, 2, 0]), 0), { total: 1, seq: 5, points: [1, 2] });
});
