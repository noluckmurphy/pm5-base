// Pure, DOM-free logic for the TV display (tv/): pace parsing/formatting,
// target-band comparison, heart-rate zones, the pace-boat gap, and the
// session presets. Kept separate from tv/app.js so it can be pinned by
// test/tv-logic.test.mjs under node.

const tvLogic = {

    // "1:55.5" / "1:55" / "115.5" -> seconds per 500m. Returns NaN on junk.
    parsePace(text) {
        const s = String(text ?? '').trim();
        if (!s) return NaN;
        const m = s.match(/^(\d+):([0-5]?\d(?:\.\d+)?)$/);
        if (m) return Number(m[1]) * 60 + Number(m[2]);
        return /^\d+(\.\d+)?$/.test(s) ? Number(s) : NaN;
    },

    // 115.46 -> "1:55.5". Tenths, like the PM5's own split display.
    formatPace(secs) {
        if (!Number.isFinite(secs) || secs <= 0 || secs > 3600) return '-:--.-';
        // Truncate like the PM5 does (2:02.25 shows as 2:02.2), so averages match it.
        const tenths = Math.floor(secs * 10 + 1e-6);
        const m = Math.floor(tenths / 600);
        const s = (tenths % 600) / 10;
        return `${m}:${s.toFixed(1).padStart(4, '0')}`;
    },

    // 754.2 -> "12:34". Hours if needed.
    formatClock(secs) {
        if (!Number.isFinite(secs) || secs < 0) return '--:--';
        const t = Math.floor(secs);
        const h = Math.floor(t / 3600);
        const m = Math.floor((t % 3600) / 60);
        const s = String(t % 60).padStart(2, '0');
        return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
    },

    // Compare a pace (sec/500m) with a target band. `fast`/`slow` are the
    // band's edges in sec/500m, so fast < slow. Lower pace = faster boat.
    // Returns { status: 'fast' | 'on' | 'slow' | 'none', delta } where delta
    // is seconds off the nearest band edge (negative = faster than band).
    paceStatus(pace, fast, slow) {
        if (!Number.isFinite(pace) || pace <= 0 || !Number.isFinite(fast) || !Number.isFinite(slow)) {
            return { status: 'none', delta: 0 };
        }
        const [lo, hi] = fast <= slow ? [fast, slow] : [slow, fast];
        if (pace < lo) return { status: 'fast', delta: pace - lo };
        if (pace > hi) return { status: 'slow', delta: pace - hi };
        return { status: 'on', delta: 0 };
    },

    // Same idea for stroke rate, where higher = faster.
    rateStatus(rate, lo, hi) {
        if (!Number.isFinite(rate) || rate <= 0 || !Number.isFinite(lo) || !Number.isFinite(hi)) return 'none';
        if (rate < lo) return 'low';
        if (rate > hi) return 'high';
        return 'on';
    },

    // `bounds` = ascending lower edges of zones 2..5, e.g. [127, 140, 152, 165].
    // Below bounds[0] is zone 1. Returns 0 when there's no reading (no belt
    // reports 255 over BLE and 0 over USB).
    hrZone(hr, bounds) {
        if (!Number.isFinite(hr) || hr <= 0 || hr >= 255) return 0;
        let zone = 1;
        for (const b of bounds) if (hr >= b) zone++;
        return zone;
    },

    // Metres ahead (+) or behind (-) of a boat holding `targetPace` from the
    // start of the current piece. The PM5 resets elapsed time and distance at
    // the start of every interval, so this is per piece.
    boatGap(distance, elapsed, targetPace) {
        if (!Number.isFinite(distance) || !Number.isFinite(elapsed) || elapsed <= 0) return null;
        if (!Number.isFinite(targetPace) || targetPace <= 0) return null;
        return distance - (elapsed * 500) / targetPace;
    },

    // PM5 workoutState values (see pm5printables.workoutState).
    isRest(workoutState) {
        return [3, 6, 7].includes(workoutState);
    },
    isFinished(workoutState) {
        return [10, 11, 12].includes(workoutState);
    },

    // What's left in the current piece, from general-status. Duration type
    // 0x00 = time (already converted to seconds by pm5-ble.js), 0x80 =
    // distance in metres. Returns null when it can't be worked out (just
    // row, calories, watts, or values that don't add up).
    remaining({ workoutDuration, workoutDurationType, elapsedTime, distance } = {}) {
        if (!Number.isFinite(workoutDuration) || workoutDuration <= 0) return null;
        if (workoutDurationType === 0x00 && Number.isFinite(elapsedTime)) {
            const left = workoutDuration - elapsedTime;
            return left >= 0 && left <= workoutDuration ? { kind: 'time', value: left } : null;
        }
        if (workoutDurationType === 0x80 && Number.isFinite(distance)) {
            const left = workoutDuration - distance;
            return left >= 0 && left <= workoutDuration ? { kind: 'distance', value: left } : null;
        }
        return null;
    },

    // Compare today's planned piece ({ kind, total, rest }, from today.json)
    // with what is programmed on the PM5 (`chunk` from splits.js, and the
    // rest in seconds once the PM5 has shown one). Returns a list of
    // human-readable differences; empty when they agree or can't be told.
    planMismatch(planned, chunk, restSeconds) {
        const out = [];
        if (!planned || !chunk) return out;
        const fmt = (kind, v) => kind === 'time' ? tvLogic.formatClock(v) : `${v}m`;
        if (planned.total > 0) {
            if (!(chunk.total > 0)) out.push(`plan ${fmt(planned.kind, planned.total)}, PM5 just row`);
            else if (planned.kind !== chunk.kind || Math.abs(planned.total - chunk.total) > (chunk.kind === 'time' ? 2 : 5)) {
                out.push(`plan ${fmt(planned.kind, planned.total)}, PM5 ${fmt(chunk.kind, chunk.total)}`);
            }
        }
        if (planned.rest > 0 && restSeconds > 0 && Math.abs(planned.rest - restSeconds) > 5) {
            out.push(`plan ${tvLogic.formatClock(planned.rest)} rest, PM5 ${tvLogic.formatClock(restSeconds)}`);
        }
        return out;
    },

    // Which session the PM5's workout looks like, when that isn't the one
    // being scored (#6). Returns { preset, date } or null; `date` is the plan
    // day it matches, so its own targets can be loaded, or null when only the
    // general pattern fits. Never a guess: null when the day's own piece
    // already matches, for Just Row (also what an idle PM5 reports), and when
    // planned days of different types share the piece (4×1000m threshold and
    // 2×1000m race pace look the same until the first rest).
    //   chunk    the PM5's piece, from splits.js { kind, total }
    //   interval true for an interval workout, false for a single piece
    //   preset, piece  what is being scored now
    //   days     today.json days; those within SUGGEST_DAYS of `today` count
    SUGGEST_DAYS: 14,
    suggestSession({ chunk, interval, preset, piece = null, days = {}, today }) {
        if (!(chunk?.total > 0) || typeof interval !== 'boolean') return null;
        const same = (p) => p?.total > 0 && p.kind === chunk.kind
            && Math.abs(p.total - chunk.total) <= (chunk.kind === 'time' ? 2 : 5)
            && (p.reps > 1) === interval;
        if (same(piece)) return null;
        const away = (date) => Math.round((Date.parse(date) - Date.parse(today)) / 86400000);
        const hits = Object.entries(days)
            .filter(([date, d]) => d?.preset && same(d.piece) && Math.abs(away(date)) <= tvLogic.SUGGEST_DAYS)
            .map(([date, d]) => ({ preset: d.preset, date }));
        let found = null;
        if (hits.length) {
            if (new Set(hits.map(h => h.preset)).size > 1) return null;
            // The next one coming up, else the latest one gone by.
            const ahead = hits.filter(h => away(h.date) >= 0).sort((a, b) => away(a.date) - away(b.date));
            found = ahead[0] ?? hits.sort((a, b) => away(b.date) - away(a.date))[0];
        } else if (chunk.kind === 'distance' && interval) {
            if (chunk.total >= 1500 && chunk.total <= 2500) found = { preset: 'threshold', date: null };
            else if (chunk.total >= 250 && chunk.total <= 750) found = { preset: 'max', date: null };
        } else if (chunk.kind === 'distance') {
            if (chunk.total === 2000) found = { preset: 'test', date: null };
        } else if (!interval && chunk.total >= 1200 && chunk.total <= 3600) found = { preset: 'zone2', date: null };
        return found && found.preset !== preset ? found : null;
    },

    // What to keep of the last run's remote changes: today's boat, but never a
    // session type. A type picked on the remote overrides the plan, and keeping
    // it through a restart lost Kyle's 2×2000m on Dec 24 2026.
    restoreManual(manual, today) {
        return manual?.date === today && !manual.preset ? manual : null;
    },

    // ← → on the session type. Landing on the plan's own type means the plan
    // (null), so its targets come back, not the generic ones for that type.
    pickPreset(next, planPreset) {
        return next === planPreset ? null : next;
    },

    // Middle of a band, used as the pace-boat speed.
    bandMid(fast, slow) {
        return (fast + slow) / 2;
    },

    // ---------- the TV's own pace boat (#29) ----------
    // The PM5 doesn't send its pace boat setting over Bluetooth, so the TV
    // keeps its own. In a plan mode the boat sits inside the band (middle by
    // default, nudged with the remote) and the band still colours the
    // splits. In PM5-only mode the boat is the target: off until set, then a
    // band of BOAT_BAND either side of it.
    // A tap moves it BOAT_STEP (0.1s, the PM5's own pace resolution, so it can
    // match the PM5's pace boat exactly). Holding ↑/↓ past BOAT_HOLD_MS
    // switches to BOAT_COARSE steps on the half-second grid, at most one every
    // BOAT_COARSE_MS, so big moves stay quick (see boatStepFor).
    BOAT_STEP: 0.1,
    BOAT_COARSE: 0.5,
    BOAT_HOLD_MS: 1000,
    BOAT_COARSE_MS: 150,
    BOAT_BAND: 1,
    BOAT_START: 130,              // first PM5-only boat: 2:10.0
    BOAT_MIN: 85, BOAT_MAX: 180,  // 1:25.0 to 3:00.0; stepping past 3:00 turns a PM5-only boat off

    // Boat pace (sec/500m) for a band, or null. `boat` is the set value
    // (null = middle of the band); it's kept inside the band. The default
    // middle is cut to a tenth, the way formatPace shows it, so the first
    // 0.1s step always changes the number on screen.
    boatInBand(fast, slow, boat) {
        if (!Number.isFinite(fast) || !Number.isFinite(slow)) return null;
        const [lo, hi] = fast <= slow ? [fast, slow] : [slow, fast];
        if (!Number.isFinite(boat)) return Math.floor((lo + hi) / 2 * 10 + 1e-6) / 10;
        return Math.min(hi, Math.max(lo, boat));
    },

    // Next multiple of `size` strictly past `v` in direction `dir`, to a tenth.
    // 131.75 → 131.8 / 131.7 with size 0.1; 130.3 → 130.5 / 130 with size 0.5.
    nextOnGrid(v, dir, size) {
        const q = v / size;
        const n = dir > 0 ? Math.floor(q + 1e-6) + 1 : Math.ceil(q - 1e-6) - 1;
        return Math.round(n * size * 10) / 10;
    },

    // Next boat value after one remote step (dir -1 = faster, +1 = slower).
    // `size` is BOAT_STEP for a tap or BOAT_COARSE while held. With a band the
    // boat stays inside it; without one (PM5-only) it starts at BOAT_START and
    // turns off (null) past BOAT_MAX.
    stepBoat(boat, dir, band = null, size = tvLogic.BOAT_STEP) {
        const d = Math.sign(dir);
        if (band) {
            const cur = tvLogic.boatInBand(band.fast, band.slow, boat);
            return cur === null ? null : tvLogic.boatInBand(band.fast, band.slow, tvLogic.nextOnGrid(cur, d, size));
        }
        if (!Number.isFinite(boat)) return dir < 0 ? tvLogic.BOAT_START : null;
        const next = tvLogic.nextOnGrid(boat, d, size);
        if (next > tvLogic.BOAT_MAX) return null;
        return Math.max(tvLogic.BOAT_MIN, next);
    },

    // Remote hold → step size. `hold` is { key, since, last } kept by the
    // caller across keydowns; pass the keydown's key, its `repeat` flag and
    // the time. Returns the step to take, or 0 to skip this repeat (coarse
    // steps are rate-limited so the boat doesn't fly past the target).
    boatStepFor(hold, key, repeat, now) {
        if (!repeat || hold.key !== key) {
            hold.key = key; hold.since = now; hold.last = now;
            return tvLogic.BOAT_STEP;
        }
        if (now - hold.since < tvLogic.BOAT_HOLD_MS) { hold.last = now; return tvLogic.BOAT_STEP; }
        if (now - hold.last < tvLogic.BOAT_COARSE_MS) return 0;
        hold.last = now;
        return tvLogic.BOAT_COARSE;
    },

    // Band around a PM5-only boat.
    boatBand(boat) {
        return Number.isFinite(boat) ? { fast: boat - tvLogic.BOAT_BAND, slow: boat + tvLogic.BOAT_BAND } : null;
    },

    // Where the rower's dot sits on the race strip: 0..1, boat at 0.5,
    // `scale` metres either side reaching the ends.
    stripPos(gap, scale = 25) {
        if (!Number.isFinite(gap)) return 0.5;
        return Math.min(1, Math.max(0, 0.5 + gap / (2 * scale)));
    },

    // Short gap text under the strip.
    boatGapText(gap, boat) {
        if (!Number.isFinite(gap) || !Number.isFinite(boat)) return '';
        const m = Math.round(gap);
        const b = tvLogic.formatPace(boat);
        return m === 0 ? `Level with ${b} boat` : `${m > 0 ? '+' : '−'}${Math.abs(m)}m vs ${b} boat`;
    },

    // Session presets from Kyle's current plan (rowing/current-plan.md).
    // Paces are sec/500m. Edit freely; the settings dialog can override
    // any of them for the current session.
    PRESETS: {
        threshold: { label: 'Threshold',   fast: 115.5, slow: 116.5, rateLo: 24, rateHi: 26 },
        max:       { label: 'Max / race pace', fast: 105.5, slow: 106.5, rateLo: 28, rateHi: 29 },
        test:      { label: '2k test (open 1:48)', fast: 107.5, slow: 108.5, rateLo: 28, rateHi: 29 },
        zone2:     { label: 'Zone 2',      fast: 128,   slow: 135,   rateLo: 18, rateHi: 20 },
        free:      { label: 'PM5 only',    fast: NaN,   slow: NaN,   rateLo: NaN, rateHi: NaN },
    },

    // Kyle's heart-rate baseline (Dec 8 2026): resting 52 from his Apple Watch
    // 6-month average; max 177 = his 2020/21 Logbook peak (~182 at 35)
    // discounted for six years, above this block's 170-171 peaks. Re-set after
    // the Dec 12 2k test. today.json targets.hr { max, rest } overrides it.
    DEFAULT_HR_MAX: 177,
    DEFAULT_HR_REST: 52,

    // Lower edges of zones 2..5 by heart-rate reserve (Karvonen): 60/70/80/90%
    // of (max - rest), plus rest. Zone 2 opens at the rounded edge; the edges
    // above it round up, so the bpm an edge falls in still belongs to the lower
    // zone: 174/52 tops Zone 2 at 137.4, so 137 is Zone 2 and Zone 3 opens at
    // 138. 177/52 -> [127, 140, 152, 165].
    hrBoundsFrom(max, rest) {
        if (!(max > rest && rest > 0)) return null;
        const edge = (pct) => rest + pct * (max - rest) / 100;
        return [Math.round(edge(60)), ...[70, 80, 90].map(p => Math.ceil(edge(p)))];
    },
};
tvLogic.DEFAULT_HR_BOUNDS = tvLogic.hrBoundsFrom(tvLogic.DEFAULT_HR_MAX, tvLogic.DEFAULT_HR_REST);

// ponytail: export shim so test/tv-logic.test.mjs can import under node; a
// no-op in the browser (no `module`).
if (typeof module !== 'undefined') {
    module.exports = { tvLogic };
}
