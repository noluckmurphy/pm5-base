// Stroke-by-stroke log for the session file's `strokes` field. Pure and
// DOM-free (pinned by test/strokes.test.mjs). Feed it every PM5 message
// (the same partial `event.data` objects app.js gets) with the TV clock and
// where the workout is; it keeps one entry per stroke, plus heart rate
// every REST_EVERY seconds while resting or just after the finish, so HR
// recovery shows up.
//
// Entry (numbers rounded; missing values are left out):
//   stroke: { n, piece, at, t, d, pace, rate, hr, watts,
//             driveLen, driveTime, recTime, strokeDist, peakForce, avgForce,
//             curve: [lbs, ...] }
//   (a stroke taken during a rest has inRest: true)
//   rest:   { rest: true, piece, at, hr }   (after: true once the workout is over)
// at = seconds since the first entry (TV clock, runs through rests);
// t/d = the PM5's own elapsed time and distance for the piece.
//
// Where they come from (multiplexed BLE): 0x35 stroke data (drive length,
// times, forces, stroke count), 0x36 additional stroke data (watts),
// 0x32 additional status (pace, rate, HR), 0x3d force curve.

const STROKE_LIMIT = 6000;       // ~4-5h of rowing; stops a runaway file
const REST_EVERY = 5;            // seconds between rest HR samples
const AFTER_MAX = 180;           // HR samples for up to 3 min after the finish
const CURVE_MATCH_MS = 1500;     // a curve belongs to a stroke this close in time

const r1 = v => Math.round(v * 10) / 10;
const r2 = v => Math.round(v * 100) / 100;
const ok = v => Number.isFinite(v);

class StrokeLog {
    constructor() {
        this.entries = [];
        this.curves = 0;
        this._t0 = null;
        this._last = {};            // latest pace / rate / hr
        this._count = null;         // last stroke count seen (key: piece:count)
        this._watts = new Map();    // strokeCount -> watts, when 0x36 beats 0x35
        this._curve = null;         // { total, packets, points, at }
        this._lastRestAt = -Infinity;
        this._finishedAt = null;
        this.trace = [];            // packet order for the first strokes (debug log)
    }

    _at(now) {
        if (this._t0 === null) this._t0 = now;
        return (now - this._t0) / 1000;
    }

    // d: one message's data. now: Date.now(). ctx: { piece, resting, finished }
    feed(d, now, { piece = 0, resting = false, finished = false } = {}) {
        if (!d) return;
        if (ok(d.heartRate) && d.heartRate > 0 && d.heartRate < 255) this._last.hr = d.heartRate;
        if (ok(d.currentPace) && d.currentPace > 0) this._last.pace = d.currentPace;
        if (ok(d.strokeRate) && d.strokeRate > 0) this._last.rate = d.strokeRate;

        if (d.forceCurve) this._addCurve(d.forceCurve, now);
        if (ok(d.strokePower) && ok(d.strokeCount)) this._addWatts(d.strokeCount, d.strokePower, piece);
        if (ok(d.driveLength) && ok(d.strokeCount)) this._addStroke(d, now, piece, resting);

        if (finished && this._finishedAt === null && this.entries.length) this._finishedAt = now;
        if (!finished) this._finishedAt = null;
        if ((resting || finished) && ok(d.heartRate) && this.entries.length) this._addRest(now, piece, finished);
    }

    _note(what) {
        if (this.trace.length < 12) this.trace.push(what);
    }

    _addStroke(d, now, piece, resting = false) {
        const key = `${piece}:${d.strokeCount}`;
        if (d.strokeCount <= 0 || key === this._count || this.entries.length >= STROKE_LIMIT) return;
        this._count = key;
        this._note(`stroke ${d.strokeCount}`);
        const e = { n: d.strokeCount, piece, at: r1(this._at(now)) };
        if (resting) e.inRest = true;            // paddling in the rest: kept, but not work
        if (ok(d.elapsedTime)) e.t = r2(d.elapsedTime);
        if (ok(d.distance)) e.d = r1(d.distance);
        if (ok(this._last.pace)) e.pace = r1(this._last.pace);
        if (ok(this._last.rate)) e.rate = this._last.rate;
        if (ok(this._last.hr)) e.hr = this._last.hr;
        if (this._watts.has(d.strokeCount)) { e.watts = this._watts.get(d.strokeCount); this._watts.delete(d.strokeCount); }
        e.driveLen = r2(d.driveLength);
        if (ok(d.driveTime)) e.driveTime = r2(d.driveTime);
        if (ok(d.strokeRecoveryTime)) e.recTime = r2(d.strokeRecoveryTime);
        if (ok(d.strokeDistance)) e.strokeDist = r2(d.strokeDistance);
        if (ok(d.peakDriveForce)) e.peakForce = r1(d.peakDriveForce);
        if (ok(d.averageDriveForce)) e.avgForce = r1(d.averageDriveForce);
        e._ms = now;
        this.entries.push(e);
        // A curve that finished just before this stroke's packet is this stroke's.
        if (this._pendingCurve && now - this._pendingCurve.at <= CURVE_MATCH_MS) {
            e.curve = this._pendingCurve.points; this.curves++;
        }
        this._pendingCurve = null;
    }

    _addWatts(count, watts, piece) {
        this._note(`watts ${count}`);
        const last = this._lastStroke();
        if (last && last.n === count && last.piece === piece && !last.rest) last.watts = watts;
        else this._watts.set(count, watts);
        if (this._watts.size > 4) this._watts.delete(this._watts.keys().next().value);
    }

    _addCurve({ total, seq, points }, now) {
        this._note(`curve ${seq}/${total}`);
        if (!this._curve || seq === 0 || seq < this._curve.lastSeq) this._curve = { total, packets: 0, points: [], lastSeq: -1 };
        this._curve.points.push(...points);
        this._curve.packets++;
        this._curve.lastSeq = seq;
        if (total > 0 && this._curve.packets >= total) {
            const done = { points: this._curve.points, at: now };
            this._curve = null;
            const last = this._lastStroke();
            if (last && !last.curve && now - last._ms <= CURVE_MATCH_MS) { last.curve = done.points; this.curves++; }
            else this._pendingCurve = done;
        }
    }

    _addRest(now, piece, after) {
        const at = this._at(now);
        if (at - this._lastRestAt < REST_EVERY) return;
        if (after && this._finishedAt !== null && now - this._finishedAt > AFTER_MAX * 1000) return;
        this._lastRestAt = at;
        const e = { rest: true, piece, at: r1(at), hr: this._last.hr };
        if (after) e.after = true;
        this.entries.push(e);
    }

    _lastStroke() {
        for (let i = this.entries.length - 1; i >= 0; i--) if (!this.entries[i].rest) return this.entries[i];
        return null;
    }

    get strokeCount() { return this.entries.filter(e => !e.rest).length; }

    // The array saved in the session file, or null when nothing was rowed.
    toJSON() {
        if (!this.strokeCount) return null;
        return this.entries.map(({ _ms, ...e }) => e);
    }
}

if (typeof module !== 'undefined') {
    module.exports = { StrokeLog, REST_EVERY, AFTER_MAX };
}
