// Log and Plan pages (tv/logplan.js) against the shipped today.json.
//   node --test test/logplan.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { logPlan: L } = require('../tv/logplan.js');
const data = JSON.parse(readFileSync(new URL('../tv/today.json', import.meta.url)));
const TODAY = '2026-11-30';

test('rows: newest first, filtered by type', () => {
    const all = L.rows(data);
    assert.equal(all.length, data.log.length);
    assert.equal(all[0].date, '2026-12-04');
    assert.equal(all.at(-1).date, '2026-09-21');
    const z2 = L.rows(data, 'zone2');
    assert.ok(z2.length > 0 && z2.every(r => r.type === 'zone2'));
});

test('rows: an Erg TV file not logged yet shows up as its own row', () => {
    const at = new Date(2026, 11, 13, 18, 0).toISOString();    // local Dec 13
    const f = { startedAt: at, plan: { preset: 'threshold' }, totals: { time: 1200, distance: 3000, avgPace: 116.2 },
        pieces: [{ kind: 'distance', distance: 1500, avgPace: 116.0 }, { kind: 'distance', distance: 1500, avgPace: 116.4 }] };
    const short = { ...f, startedAt: new Date(2026, 11, 14, 18, 0).toISOString(), totals: { time: 120 } };
    const rows = L.rows(data, 'all', [f, short]);
    assert.equal(rows[0].date, '2026-12-13');
    assert.equal(rows[0].fromTv, true);
    assert.equal(rows[0].title, 'Threshold · 2×1500m');
    assert.deepEqual(rows[0].splits, [116.0, 116.4]);
    assert.equal(rows.length, data.log.length + 1);           // the 2-minute row is left out
    assert.equal(L.fileFor(rows[0], [f, short]), f);
});

test('trend: threshold band, beat line, 2020 line and the next scored day', () => {
    const t = L.trend(data, 'threshold', TODAY);
    assert.deepEqual(t.band, [115.5, 116.5]);
    assert.equal(t.beat, 114.5);
    assert.equal(t.bench.pace, 112.4);
    assert.equal(t.next, '2026-12-08');                       // Dec 2 is not scored
    assert.ok(t.points.some(p => p.pre));
    assert.deepEqual(t.points.map(p => p.date), [...t.points.map(p => p.date)].sort());
    assert.equal(L.trend(data, 'all', TODAY), null);
});

test('plan: on deck, the road and the countdown', () => {
    const d = L.onDeck(data, TODAY);
    assert.equal(d.date, '2026-12-02');
    assert.equal(d.when, null);
    assert.equal(L.onDeck(data, '2026-12-01').when, 'tomorrow');
    assert.equal(L.onDeck(data, '2026-12-04', ['2026-12-04']).date, '2026-12-05');   // done today: next one
    const road = L.road(data, TODAY);
    assert.equal(road.length, 13);
    assert.equal(road[0].today, true);
    assert.equal(road.at(-1).date, '2026-12-12');
    assert.deepEqual(road.filter(r => r.gate).map(r => r.date), ['2026-12-02', '2026-12-08']);
    assert.equal(L.then(data, '2026-12-01', 5)[0].date, '2026-12-02');
    assert.deepEqual(L.countdown(data, TODAY), { date: '2026-12-12', days: 12 });
    assert.equal(L.lastLike(data, data.days['2026-12-02']).date, '2026-11-05');
});

test('race plans: both until one is chosen', () => {
    assert.equal(L.racePlans(data).length, 2);
    assert.deepEqual(L.racePlans({ race: { ...data.race, chosen: 'B' } }).map(p => p.id), ['B']);
    for (const p of data.race.plans) assert.equal(p.splits.reduce((s, x) => s + x.pace, 0), p.total);
});

test('dates and times', () => {
    assert.equal(L.dayLabel('2026-11-29'), 'Sun 29 Nov');
    assert.equal(L.shortDate('2026-12-08'), 'Dec 8');
    assert.equal(L.formatTime(415.2), '6:55.2');
    assert.equal(L.formatTime(425), '7:05.0');
    assert.equal(L.ladderPos(430), 0);
    assert.equal(L.ladderPos(412), 1);
    assert.equal(L.addDays('2026-11-30', 1), '2026-12-01');
});

test('rowedToday: a Just Row warm-up leaves a programmed session on deck', () => {
    const today = '2026-12-24';
    const at = new Date(2026, 11, 24, 14, 50).toISOString();
    const file = kind => ({ startedAt: at, program: { kind } });
    const plan = { days: { [today]: { kind: 'row', piece: { kind: 'distance', total: 2000, reps: 2, rest: 300 } } } };
    assert.equal(L.rowedToday(plan, today, [file('just-row')]), false);
    assert.equal(L.rowedToday(plan, today, [file('just-row'), file('distance')]), true);
    assert.equal(L.rowedToday(plan, '2026-12-25', [file('distance')]), false);
    // Zone 2 has no programmed piece: a Just Row is the session
    assert.equal(L.rowedToday({ days: { [today]: { kind: 'row' } } }, today, [file('just-row')]), true);
});

test('a log row finds the file it names, even a 2k under 10 minutes', () => {
    const at = (h, m) => new Date(2026, 11, 12, h, m).toISOString();
    const warmup = { startedAt: at(10, 20), totals: { time: 620 } };
    const twoK = { startedAt: at(10, 38), totals: { time: 437.4 } };
    const row = { date: '2026-12-12', file: '2026-12-12-1038-test-1x2000m.json' };
    assert.equal(L.fileFor(row, [warmup, twoK]), twoK);
    assert.equal(L.fileFor(row, [warmup]), warmup);           // not on the TV: same day, as before
    assert.equal(L.fileFor({ date: '2026-12-12' }, [twoK]), null);
});
