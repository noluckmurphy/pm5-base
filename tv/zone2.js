// Zone 2 views for the Race page (Kyle, Dec 15 2026; Paper "Erg TV" >
// "Zone 2 Modes"): Channel, Bullseye and Rhythm, switched with ← → on easy
// days only. Pure and DOM-free (pinned by test/zone2.test.mjs); app.js draws.
//
// Rules:
//   - Only Zone 2 and Just Row (PM5 only, preset 'free') can switch. Every
//     other session type shows the numbers, whatever view was used last.
//   - Zone 2 is led by pace (Kyle, Dec 27 2026): hold the boat and let HR
//     drift. HR only counts as high once it has stayed over the soft edge
//     (140) for 2 minutes. While it's high nothing scores and no streak
//     breaks: chasing points must never turn an easy row into threshold.
// Input is the stroke log (strokes.js entries): { at, hr, rate, watts,
// driveLen, driveTime, recTime, rest?, after? }, at = seconds since start.

const zone2Logic = {
    VIEWS: ['numbers', 'channel', 'bullseye', 'rhythm'],
    NAMES: { numbers: 'Numbers', channel: 'Channel', bullseye: 'Bullseye', rhythm: 'Rhythm' },
    OPEN: ['zone2', 'free'],
    WARMUP_SECS: 480,          // Channel: first 8 minutes not scored

    unlocked(preset) {
        return zone2Logic.OPEN.includes(preset);
    },

    // The view to show: the remembered one on an easy day, else the numbers.
    shown(view, preset) {
        return zone2Logic.unlocked(preset) && zone2Logic.VIEWS.includes(view) ? view : 'numbers';
    },

    step(view, dir) {
        const v = zone2Logic.VIEWS;
        const i = Math.max(0, v.indexOf(view));
        return v[(i + dir + v.length) % v.length];
    },

    strokes(entries) {
        return (entries ?? []).filter(e => !e.rest && !e.after && !e.inRest && Number.isFinite(e.at));
    },

    // ---------- the soft edge ----------
    SOFT_OVER: 3,              // bpm over the top of Zone 2, when the plan doesn't say
    HIGH_SECS: 120,

    // targets.zone2.soft from the plan, else the top of Zone 2 + 3.
    softEdge(planned, hi) {
        return Number.isFinite(planned) && planned >= hi ? planned : hi + zone2Logic.SOFT_OVER;
    },

    // Per stroke: has HR been over `soft` without a break for HIGH_SECS?
    highFlags(entries, soft) {
        let since = null;
        return entries.map(e => {
            if (!(Number.isFinite(soft) && e.hr > soft && e.hr < 255)) { since = null; return false; }
            since ??= e.at;
            return e.at - since >= zone2Logic.HIGH_SECS;
        });
    },

    // Is HR high now?
    high(entries, soft) {
        return zone2Logic.highFlags(zone2Logic.strokes(entries), soft).at(-1) ?? false;
    },

    // ---------- Channel: HR between the banks, one gate a minute ----------
    // band = [lo, hi] (Zone 2 up to the soft edge, inclusive). nowSecs = the TV clock now.
    channel(entries, band, nowSecs) {
        const [lo, hi] = band;
        const pts = (entries ?? []).filter(e => !e.after && e.hr > 0 && e.hr < 255 && Number.isFinite(e.at))
            .map(e => ({ at: e.at, hr: e.hr, in: e.hr >= lo && e.hr <= hi }));
        const now = Number.isFinite(nowSecs) ? nowSecs : (pts[pts.length - 1]?.at ?? 0);
        const W = zone2Logic.WARMUP_SECS;
        const gates = [];
        let streakGates = 0;
        for (let m = W / 60 + 1; m * 60 <= now; m++) {
            const inMin = pts.filter(p => p.at > (m - 1) * 60 && p.at <= m * 60);
            if (!inMin.length) continue;
            const avg = inMin.reduce((a, p) => a + p.hr, 0) / inMin.length;
            const ok = avg >= lo && avg <= hi;
            gates.push({ min: m, ok, hr: Math.round(avg) });
            streakGates = ok ? streakGates + 1 : 0;
        }
        const scored = pts.filter(p => p.at >= W);
        let bumps = [], since = W, wasIn = true;
        for (const p of scored) {
            if (!p.in && wasIn) { bumps.push({ at: p.at, hr: p.hr, side: p.hr > hi ? 'high' : 'low' }); }
            if (!p.in) since = p.at;
            wasIn = p.in;
        }
        // share of scored time in the band (each sample counts until the next)
        let inSecs = 0, allSecs = 0;
        for (let i = 1; i < scored.length; i++) {
            const dt = Math.min(10, scored[i].at - scored[i - 1].at);
            if (dt <= 0) continue;
            allSecs += dt;
            if (scored[i - 1].in) inSecs += dt;
        }
        const last = pts[pts.length - 1] ?? null;
        return {
            warmup: now < W,
            warmupLeft: Math.max(0, W - now),
            gates, streakGates,
            streakSecs: now >= W && (!last || last.in) ? Math.max(0, now - since) : 0,
            pct: allSecs > 0 ? Math.round((inSecs / allSecs) * 100) : null,
            bumps,
            hr: last?.hr ?? null,
            pts,
        };
    },

    // ---------- Bullseye: each stroke against target rate and watts ----------
    RATE_TOL: 1.25,            // spm for radius 1 (rates come in whole spm)
    WATT_TOL: 0.03,            // share of target watts for radius 1
    RINGS: [[0.5, 5], [1, 3], [1.5, 2], [2, 1]],

    // Watts for a pace (s/500m): Concept2's 2.8 / (s per metre)^3.
    watts(pace) {
        return pace > 0 ? 2.8 / Math.pow(pace / 500, 3) : NaN;
    },

    median(xs) {
        const v = xs.filter(Number.isFinite).sort((a, b) => a - b);
        if (!v.length) return NaN;
        const m = Math.floor(v.length / 2);
        return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
    },

    // Target: the boat (or band middle) as watts and the middle of the
    // planned rate. Just Row with no boat or rate: the last 30 strokes.
    target({ boat, fast, slow, rateLo, rateHi } = {}, strokes = []) {
        const recent = strokes.slice(-30);
        const pace = Number.isFinite(boat) ? boat : Number.isFinite(fast) && Number.isFinite(slow) ? (fast + slow) / 2 : NaN;
        const watts = Number.isFinite(pace) ? zone2Logic.watts(pace) : zone2Logic.median(recent.map(s => s.watts));
        const rate = Number.isFinite(rateLo) && Number.isFinite(rateHi) ? (rateLo + rateHi) / 2 : Math.round(zone2Logic.median(recent.map(s => s.rate)));
        return { watts: Math.round(watts), rate, pace, auto: !Number.isFinite(pace) };
    },

    // One stroke: x = rate off target, y = watts off target, both in radii.
    hit(stroke, target) {
        if (!Number.isFinite(stroke?.watts) || !Number.isFinite(stroke?.rate) || !(target?.watts > 0) || !Number.isFinite(target?.rate)) return null;
        const x = (stroke.rate - target.rate) / zone2Logic.RATE_TOL;
        const y = (stroke.watts - target.watts) / (zone2Logic.WATT_TOL * target.watts);
        const r = Math.hypot(x, y);
        const ring = zone2Logic.RINGS.find(([max]) => r <= max);
        return { x, y, r, points: ring ? ring[1] : 0, keeps: r <= 1 };
    },

    // targetFor(strokesSoFar) lets Just Row's target follow the row.
    bullseye(entries, soft, targetFor) {
        const st = zone2Logic.strokes(entries);
        const high = zone2Logic.highFlags(st, soft);
        const dots = [];
        let streak = 0, best = 0, score = 0, paused = false;
        for (let i = 0; i < st.length; i++) {
            const s = st[i];
            if (high[i]) { paused = true; continue; }
            paused = false;
            const tg = typeof targetFor === 'function' ? targetFor(st.slice(0, i)) : targetFor;
            const h = zone2Logic.hit(s, tg);
            if (!h) continue;
            score += h.points;
            streak = h.keeps ? streak + 1 : 0;
            best = Math.max(best, streak);
            dots.push(h);
        }
        return { streak, best, score, paused, dots: dots.slice(-12), last: dots[dots.length - 1] ?? null };
    },

    // ---------- Rhythm: steady drive length and drive:recovery ratio ----------
    LEN_TOL: 0.035,            // m: one PM5 step (it reports drive length in 3 cm steps)
    RATIO_TOL: 0.2,            // recovery / drive
    REF_STROKES: 20,
    MIN_REF: 8,

    rhythm(entries, soft) {
        const st = zone2Logic.strokes(entries).filter(s => s.driveTime > 0 && s.recTime > 0 && s.driveLen > 0);
        const high = zone2Logic.highFlags(st, soft);
        const hist = [];
        const bars = [];
        let streak = 0, best = 0, paused = false, ref = null;
        for (const [i, s] of st.entries()) {
            const ratio = s.recTime / s.driveTime;
            let verdict = 'warmup';
            if (high[i]) { paused = true; verdict = 'paused'; }
            else if (hist.length >= zone2Logic.MIN_REF) {
                paused = false;
                const win = hist.slice(-zone2Logic.REF_STROKES);
                const refLen = zone2Logic.median(win.map(h => h.len));
                const refRatio = zone2Logic.median(win.map(h => h.ratio));
                ref = { len: refLen, ratio: refRatio };
                const dl = s.driveLen - refLen, dr = ratio - refRatio;
                verdict = dr < -zone2Logic.RATIO_TOL ? 'rushed' : dr > zone2Logic.RATIO_TOL ? 'slow'
                    : dl < -zone2Logic.LEN_TOL ? 'short' : dl > zone2Logic.LEN_TOL ? 'long' : 'smooth';
                streak = verdict === 'smooth' ? streak + 1 : 0;
                best = Math.max(best, streak);
            } else paused = false;
            hist.push({ len: s.driveLen, ratio });
            bars.push({ drive: s.driveTime, rec: s.recTime, len: s.driveLen, ratio, verdict });
        }
        const last = bars[bars.length - 1] ?? null;
        return { streak, best, paused, ref, bars: bars.slice(-12), last };
    },

    // Where the piece stands, for the stats row. `finish` = the metres (timed
    // piece) or seconds (distance piece) it ends on at the average pace so far,
    // null until there's half a minute to go on.
    progress(chunk, secs, metres) {
        const kind = chunk?.total > 0 ? chunk.kind : null;
        if (!kind) return { kind: null, total: null, done: 0, finish: null };
        const at = kind === 'time' ? secs : metres;
        const other = kind === 'time' ? metres : secs;
        return {
            kind, total: chunk.total,
            done: Math.min(1, Math.max(0, at / chunk.total)),
            finish: secs >= 30 && metres > 0 ? other * chunk.total / at : null,
        };
    },

    // Best streaks for the record book: { bullseye, rhythm } kept across rows.
    records(prev, now) {
        const out = { ...(prev ?? {}) };
        let changed = false;
        for (const k of ['bullseye', 'rhythm']) {
            if (Number.isFinite(now?.[k]) && now[k] > (out[k] ?? 0)) { out[k] = now[k]; changed = true; }
        }
        return { records: out, changed };
    },
};

if (typeof module !== 'undefined') {
    module.exports = { zone2Logic };
}
