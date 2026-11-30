// Live split breakdown for the TV display. Pure and DOM-free (pinned by
// test/splits.test.mjs): feed it PM5 samples ({ elapsedTime, distance,
// strokeRate, heartRate, workoutState, workoutDuration, workoutDurationType })
// and it cuts each piece into fixed chunks, the way a coach's split sheet
// would. The chunk size is guessed from the piece length until the PM5
// reports its first split of a single piece; from then on the PM5's own
// split length is used (the piece is re-cut from its stored samples).

const splitsLogic = {

    // How big each chunk is, from what the PM5 says the piece is.
    // Distance pieces: <=500m -> 100m, <=2000m -> 250m, longer -> 500m.
    // Time pieces: <=3min -> 30s, <=10min -> 1min, longer -> a fifth of
    // the piece (the PM5's own default: 30:00 -> 6:00 splits).
    // Just-row / unknown -> 500m.
    // known: { 'time:1800': 360, ... } split lengths the PM5 reported for
    // this exact programme before; used from the first stroke when present.
    chunkFor(workoutDuration, workoutDurationType, known = null) {
        const kind = workoutDurationType === 0x80 ? 'distance' : workoutDurationType === 0x00 ? 'time' : null;
        const k = kind && workoutDuration > 0 ? known?.[`${kind}:${workoutDuration}`] : undefined;
        if (k > 0 && k < workoutDuration) return { kind, size: k, total: workoutDuration };
        if (workoutDurationType === 0x80 && workoutDuration > 0) {
            if (workoutDuration <= 500) return { kind: 'distance', size: 100, total: workoutDuration };
            if (workoutDuration <= 2000) return { kind: 'distance', size: 250, total: workoutDuration };
            return { kind: 'distance', size: 500, total: workoutDuration };
        }
        if (workoutDurationType === 0x00 && workoutDuration > 0) {
            if (workoutDuration <= 180) return { kind: 'time', size: 30, total: workoutDuration };
            if (workoutDuration <= 600) return { kind: 'time', size: 60, total: workoutDuration };
            if (workoutDuration % 5 === 0) return { kind: 'time', size: workoutDuration / 5, total: workoutDuration };
            return { kind: 'time', size: 120, total: workoutDuration };
        }
        return { kind: 'distance', size: 500, total: 0 };
    },

    // Linear interpolation of the moment a boundary was crossed.
    _interp(prev, cur, key, value) {
        const span = cur[key] - prev[key];
        if (span <= 0) return { t: cur.t, d: cur.d };
        const f = (value - prev[key]) / span;
        return { t: prev.t + f * (cur.t - prev.t), d: prev.d + f * (cur.d - prev.d) };
    },

    newPiece(chunk) {
        return { chunk, splits: [], origin: null, start: null, last: null, acc: { rate: 0, hr: 0, nr: 0, nh: 0 }, samples: [] };
    },

    // Feed one sample into a piece. Returns the piece (mutated).
    addSample(piece, { elapsedTime: t, distance: d, strokeRate, heartRate }) {
        if (!Number.isFinite(t) || !Number.isFinite(d)) return piece;
        const cur = { t, d };
        if (strokeRate > 0) { piece.acc.rate += strokeRate; piece.acc.nr++; }
        if (heartRate > 0 && heartRate < 255) { piece.acc.hr += heartRate; piece.acc.nh++; }

        if (!piece.origin) {
            // The PM5 normally resets time/distance each interval, so a piece
            // starts at 0. If it doesn't (counters keep running), start from
            // wherever this piece's first sample is.
            piece.origin = (d < 20 && t < 10) ? { t: 0, d: 0 } : { t, d };
            piece.start = { ...piece.origin };
        }
        const prev = piece.last ?? piece.origin;
        if (cur.t < prev.t || cur.d < prev.d) return piece; // out of order; ignore
        const { kind, size, total } = piece.chunk;
        const key = kind === 'distance' ? 'd' : 't';
        const end = total > 0 ? piece.origin[key] + total : Infinity;

        // Past the end of the piece (easing off after the finish, or a late
        // sample): keep it aside, it's only used if the PM5 never reports
        // the interval's own time. Never let it into the live split.
        if (cur[key] >= end) {
            // only the first sample past the line is close enough to use
            if (!piece.overshoot) piece.overshoot = cur;
            return piece;
        }
        // Clock ticking with no meters added (stopped, or between strokes):
        // don't let it drag the live split.
        if (kind === 'distance' && cur.d === prev.d && piece.last) return piece;

        // Close every boundary crossed between prev and cur.
        let next = piece.origin[key] + (piece.splits.length + 1) * size;
        while (cur[key] >= next && next < end) {
            const at = splitsLogic._interp(prev, cur, key, next);
            splitsLogic._push(piece, at, next - piece.origin[key]);
            next += size;
        }
        piece.last = cur;
        return piece;
    },

    _push(piece, at, mark, source = 'live') {
        const dt = at.t - piece.start.t;
        const dd = at.d - piece.start.d;
        piece.splits.push({
            n: piece.splits.length + 1,
            mark,
            pace: dd > 0 ? (dt * 500) / dd : NaN,
            rate: piece.acc.nr ? Math.round(piece.acc.rate / piece.acc.nr) : undefined,
            hr: piece.acc.nh ? Math.round(piece.acc.hr / piece.acc.nh) : undefined,
            source,
        });
        piece.start = at;
        piece.acc = { rate: 0, hr: 0, nr: 0, nh: 0 };
    },

    // Close the last chunk of a piece when it ends. `pm5` is the PM5's own
    // figure for the whole interval ({ time, distance }, measured from the
    // piece start) and wins when given. Otherwise use a late sample that
    // overshot the end, or extrapolate the open chunk's pace.
    closeFinal(piece, pm5 = null) {
        if (!piece?.origin || piece.final) return piece;
        const { kind, size, total } = piece.chunk;
        if (!(total > 0)) { piece.final = 'none'; return piece; }
        const rows = splitsLogic.rowCount(piece);
        // Every boundary before the end must already be closed; only the last chunk is open.
        if (piece.splits.length !== rows - 1) { piece.final = 'none'; return piece; }
        let at = null, source = 'estimate';
        if (pm5 && pm5.time > 0) {
            at = { t: piece.origin.t + pm5.time, d: piece.origin.d + (pm5.distance > 0 ? pm5.distance : (kind === 'distance' ? total : 0)) };
            if (kind === 'time') at.t = piece.origin.t + total;
            source = 'pm5';
            piece.pm5Time = pm5.time;
            if (pm5.distance > 0) piece.pm5Distance = pm5.distance;
        } else if (piece.overshoot && piece.last) {
            const key = kind === 'distance' ? 'd' : 't';
            at = splitsLogic._interp(piece.last, piece.overshoot, key, piece.origin[key] + total);
        } else if (piece.last) {
            const pace = splitsLogic.currentPace(piece);
            if (kind === 'distance' && Number.isFinite(pace)) {
                const left = piece.origin.d + total - piece.last.d;
                if (left <= size) at = { t: piece.last.t + (left * pace) / 500, d: piece.origin.d + total };
            } else if (kind === 'time') {
                // A timed piece stops right on the clock and the PM5 sends no
                // sample past it, so close the last chunk at the programmed end.
                const left = piece.origin.t + total - piece.last.t;
                if (left >= 0 && left <= Math.min(size, 5)) {
                    const extra = Number.isFinite(pace) && pace > 0 ? (left * 500) / pace : 0;
                    at = { t: piece.origin.t + total, d: piece.last.d + extra };
                }
            }
        }
        if (!at) { piece.final = 'none'; return piece; }
        piece._startBeforeFinal = { ...piece.start };
        splitsLogic._push(piece, at, total, source);
        piece.final = source;
        return piece;
    },

    // Replace an estimated last chunk with the PM5's own interval time.
    reviseFinal(piece, pm5) {
        if (!piece || piece.final !== 'estimate') return piece;
        const last = piece.splits.pop();
        piece.start = piece._startBeforeFinal ?? piece.start;
        piece.final = null;
        // keep the rate/HR the estimated split already had
        piece.acc = { rate: last.rate || 0, hr: last.hr || 0, nr: last.rate ? 1 : 0, nh: last.hr ? 1 : 0 };
        return splitsLogic.closeFinal(piece, pm5);
    },

    // Use the PM5's own split times for rows that line up with its splits.
    applyPm5Splits(piece) {
        if (!piece?.pm5Splits) return piece;
        for (const [n, sp] of Object.entries(piece.pm5Splits)) {
            const row = piece.splits[n - 1];
            if (!row || row.source === 'pm5') continue;
            const size = piece.chunk.kind === 'time' ? sp.time : sp.distance;
            if (Math.abs(size - piece.chunk.size) > (piece.chunk.kind === 'time' ? 1 : 2)) continue;
            row.pace = (sp.time * 500) / sp.distance;
            row.source = 'pm5';
        }
        return piece;
    },

    // Pace of the chunk in progress so far (sec/500m), or NaN.
    currentPace(piece) {
        if (!piece?.last || !piece.start) return NaN;
        const dt = piece.last.t - piece.start.t;
        const dd = piece.last.d - piece.start.d;
        return dd >= 10 ? (dt * 500) / dd : NaN;
    },

    // How far through the chunk in progress (0..1).
    currentProgress(piece) {
        if (!piece?.last || !piece.start) return 0;
        const { kind, size } = piece.chunk;
        const v = kind === 'distance' ? piece.last.d - piece.start.d : piece.last.t - piece.start.t;
        return Math.max(0, Math.min(1, v / size));
    },

    // Number of rows to show: from the piece length if known, else splits so far + 1.
    rowCount(piece) {
        const { size, total } = piece.chunk;
        if (total > 0) return Math.ceil(total / size - 1e-9);
        return piece.splits.length + 1;
    },

    // Seconds faster (-) or slower (+) than the same chunk of an earlier piece.
    vsPrevious(split, prevPiece) {
        const p = prevPiece?.splits?.[split.n - 1];
        if (!p || !Number.isFinite(p.pace) || !Number.isFinite(split.pace)) return null;
        return split.pace - p.pace;
    },

    // Average pace of the finished splits: total time over total distance,
    // using each row's real length (the last row of a 1200m or 25:00 piece
    // is shorter than the rest). Never a plain mean of rows.
    average(piece) {
        let t = 0, d = 0, prevMark = 0;
        for (const s of piece.splits) {
            const len = (s.mark ?? prevMark + piece.chunk.size) - prevMark;
            prevMark += len;
            if (!Number.isFinite(s.pace) || !(len > 0)) continue;
            if (piece.chunk.kind === 'distance') { d += len; t += (s.pace * len) / 500; }
            else { t += len; d += (500 * len) / s.pace; }
        }
        return d > 0 ? (t * 500) / d : NaN;
    },
};

// Tracks pieces across a whole workout. A piece starts when the PM5 is in
// a work state and its per-interval counters start again (after a rest, or
// a reset). The PM5's own interval figures close each piece's last chunk.
const WORK_STATES = [1, 4, 5];          // workout row, interval work time/distance
const DONE_STATES = [10, 11, 12];       // workout end, terminate, logged
const SINGLE_PIECE_TYPES = [2, 3, 4, 5, 10, 11]; // PM5 workoutType: one fixed distance / time / calorie / watt-minute piece

class SplitTracker {
    constructor() { this.reset(); }

    reset() {
        this.pieces = [];
        this.current = null;
        this.state = undefined;         // last PM5 workoutState
        this.finished = false;
        this.program = {};              // workoutType / duration as last reported
        this.restSeconds = undefined;   // programmed rest, from the first rest countdown
        this._restMax = 0;
        this._pendingAvg = null;
    }

    // hold: while true, a finished workout stays on the board when the PM5
    // goes back to idle (Menu), so its summary can still be saved. The app
    // sets it while the RPE prompt is up. beforeReset runs just before a
    // finished workout is cleared for a new one.
    _clear(reason = '') {
        this.onLog?.(`tracker clear (${reason}) pieces=${this.pieces.length} finished=${this.finished} hold=${!!this.hold}`);
        if (this.pieces.some(p => p.splits.length)) this.beforeReset?.();
        const keep = { hold: this.hold, beforeReset: this.beforeReset, onLog: this.onLog, onLearnSplit: this.onLearnSplit, knownSplits: this.knownSplits, generation: (this.generation ?? 0) + 1 };
        this.reset();
        Object.assign(this, keep);
    }

    get working() {
        return this.state === undefined || WORK_STATES.includes(this.state);
    }

    // The latest finished piece of the same shape as `piece` (same chunking
    // and length), for the "vs last" column.
    previousFor(piece) {
        if (!piece) return null;
        for (let i = this.pieces.indexOf(piece) - 1; i >= 0; i--) {
            const p = this.pieces[i];
            if (p.splits.length && p.chunk.kind === piece.chunk.kind
                && p.chunk.size === piece.chunk.size && p.chunk.total === piece.chunk.total) return p;
        }
        return null;
    }

    // True while a single piece's split length is still a guess: the PM5
    // hasn't reported a split yet and this programme's split length isn't
    // remembered. The board then waits for the PM5 instead of showing
    // guessed rows that would jump when the real length arrives.
    // (Interval workouts don't count: the app cuts their pieces itself.)
    splitPending(piece) {
        const c = piece?.chunk;
        if (!c || !(c.total > 0) || piece.pm5Split) return false;
        if (!SINGLE_PIECE_TYPES.includes(this.program.workoutType)) return false;
        return !(this.knownSplits?.[`${c.kind}:${c.total}`] > 0);
    }

    get previous() { return this.previousFor(this.current ?? this.pieces[this.pieces.length - 1]); }

    _endPiece(pm5 = null) {
        const p = this.current;
        if (!p) return;
        splitsLogic.closeFinal(p, pm5);
        splitsLogic.applyPm5Splits(p);
        p.done = true;
        if (!p.splits.length) this.pieces.splice(this.pieces.indexOf(p), 1); // never show empty pieces
        this.current = null;
    }

    update(data) {
        // A different workout programmed on the PM5 starts a fresh session.
        const prog = ['workoutType', 'workoutDuration', 'workoutDurationType'];
        for (const k of prog) {
            if (data[k] === undefined) continue;
            // While a finished workout is held for its RPE, the PM5 going back to
            // its menu reports a new programme (Just Row); that must not clear it.
            if (this.program[k] !== undefined && this.program[k] !== data[k] && this.pieces.some(p => p.splits.length)
                && !(this.finished && this.hold)) {
                this._clear(`new programme ${k}=${data[k]}`);
            }
            this.program[k] = data[k];
        }

        // The PM5's own split/interval figures. When they match the whole
        // piece (an interval workout) they close or correct its last chunk.
        // Otherwise they're one split of a single piece: learn its length and
        // use its exact time for that row (the last one often lands just
        // after the PM5 says the piece is over).
        if (data.splitIntervalTime > 0 && data.splitIntervalDistance > 0) {
            const target = this.current ?? [...this.pieces].reverse().find(p => p.done);
            const total = target?.chunk?.total;
            const matches = total > 0 && (target.chunk.kind === 'distance'
                ? Math.abs(data.splitIntervalDistance - total) <= 5
                : Math.abs(data.splitIntervalTime - total) <= 2);
            if (matches) {
                const pm5 = { time: data.splitIntervalTime, distance: data.splitIntervalDistance };
                target.pm5IntervalNo = data.splitIntervalNumber;
                if (this._pendingAvg && this._pendingAvg.n === data.splitIntervalNumber) target.pm5Avg = this._pendingAvg.pace;
                if (target === this.current) this._endPiece(pm5);
                else splitsLogic.reviseFinal(target, pm5);
            } else if (target) {
                if (target === this.current && this.working) this._learnSplit(data);
                const p = target === this.current ? this.current : target;
                if (data.splitIntervalNumber > 0) {
                    (p.pm5Splits ??= {})[data.splitIntervalNumber] = { time: data.splitIntervalTime, distance: data.splitIntervalDistance };
                    splitsLogic.applyPm5Splits(p);
                }
            }
        }
        // The PM5's average pace for a whole interval (sent in its own
        // message). A single piece's per-split averages are not piece averages.
        if (data.splitIntervalAveragePace > 0 && data.splitIntervalNumber !== undefined) {
            this._pendingAvg = { n: data.splitIntervalNumber, pace: data.splitIntervalAveragePace };
            const p = [...this.pieces].reverse().find(x => x.pm5IntervalNo === data.splitIntervalNumber);
            if (p) p.pm5Avg = data.splitIntervalAveragePace;
        }

        if (data.workoutState !== undefined) {
            // Rowing again after a finished workout starts a new one.
            if (this.finished && WORK_STATES.includes(data.workoutState)) this._clear(`rowing again, state ${data.workoutState}`);
            const was = this.state;
            this.state = data.workoutState;
            const nowWorking = WORK_STATES.includes(this.state);
            if (was !== undefined && WORK_STATES.includes(was) && !nowWorking) this._endPiece();
            if (DONE_STATES.includes(this.state) && !this.finished) {
                this.finished = true;
                this.onLog?.(`tracker finished state=${this.state} pieces=${this.pieces.length}`);
            }
            if (this.state === 0 && this.finished && !this.hold) this._clear('PM5 idle after save'), (this.state = 0);
            if (nowWorking) this._restMax = 0;
        }
        // The rest countdown starts at the programmed rest, so its highest
        // value (rounded to 5s) is what the PM5 is set to.
        if (data.restTime > 0 && !this.working) {
            this._restMax = Math.max(this._restMax, data.restTime);
            this.restSeconds = Math.round(this._restMax / 5) * 5;
        }

        if (this.finished || !this.working) return;

        const hasPos = Number.isFinite(data.elapsedTime) && Number.isFinite(data.distance);
        if (!hasPos) {
            // stroke-only messages still feed rate/HR into the open chunk
            if (this.current && (data.strokeRate > 0 || data.heartRate > 0)) {
                this.current.samples.push({ strokeRate: data.strokeRate, heartRate: data.heartRate });
                if (data.strokeRate > 0) { this.current.acc.rate += data.strokeRate; this.current.acc.nr++; }
                if (data.heartRate > 0 && data.heartRate < 255) { this.current.acc.hr += data.heartRate; this.current.acc.nh++; }
            }
            return;
        }

        const last = this.current?.last;
        if (this.current && last && (data.distance + 5 < last.d || data.elapsedTime + 2 < last.t)) {
            this._endPiece(); // counters went back: new interval
        }
        if (!this.current) {
            const chunk = splitsLogic.chunkFor(this.program.workoutDuration, this.program.workoutDurationType, this.knownSplits);
            this.current = splitsLogic.newPiece(chunk);
            this.pieces.push(this.current);
        } else if (this.current.splits.length === 0 && this.program.workoutDurationType !== undefined) {
            // duration info may arrive just after the first samples
            this.current.chunk = splitsLogic.chunkFor(this.program.workoutDuration, this.program.workoutDurationType, this.knownSplits);
        }
        this.current.samples.push({ elapsedTime: data.elapsedTime, distance: data.distance, strokeRate: data.strokeRate, heartRate: data.heartRate });
        splitsLogic.addSample(this.current, data);
        if (this.current.pm5Splits) splitsLogic.applyPm5Splits(this.current);
    }

    // The PM5's split length for a single piece, learned from its first
    // split report. Re-cuts the piece so the rows match the PM5's splits.
    _learnSplit(data) {
        const p = this.current;
        if (!p || p.pm5Split || !(p.chunk.total > 0)) return;
        const size = p.chunk.kind === 'time' ? Math.round(data.splitIntervalTime) : Math.round(data.splitIntervalDistance);
        if (!(size > 0) || size >= p.chunk.total) return;
        p.pm5Split = size;
        const key = `${p.chunk.kind}:${p.chunk.total}`;
        if (this.knownSplits?.[key] !== size) {
            (this.knownSplits ??= {})[key] = size;
            this.onLearnSplit?.(key, size, p.chunk.size);
        }
        if (size === p.chunk.size) return;
        this.onLog?.(`tracker re-cut ${key} from ${p.chunk.size} to PM5 split ${size}`);
        const chunk = { ...p.chunk, size };
        const fresh = splitsLogic.newPiece(chunk);
        fresh.samples = p.samples;
        fresh.pm5Split = size;
        fresh.pm5Splits = p.pm5Splits;
        for (const smp of p.samples) {
            if (Number.isFinite(smp.elapsedTime) && Number.isFinite(smp.distance)) splitsLogic.addSample(fresh, smp);
            else {
                if (smp.strokeRate > 0) { fresh.acc.rate += smp.strokeRate; fresh.acc.nr++; }
                if (smp.heartRate > 0 && smp.heartRate < 255) { fresh.acc.hr += smp.heartRate; fresh.acc.nh++; }
            }
        }
        this.pieces[this.pieces.indexOf(p)] = fresh;
        this.current = fresh;
    }
}

if (typeof module !== 'undefined') {
    module.exports = { splitsLogic, SplitTracker, WORK_STATES, DONE_STATES, SINGLE_PIECE_TYPES };
}
