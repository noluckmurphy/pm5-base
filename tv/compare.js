// Finish page, second view: today against the last similar row (Kyle,
// Nov 29 2026; spec at the end of tv-display/design/nav-and-charts-decisions.md).
// Pure and DOM-free (pinned by test/compare.test.mjs). Works on session
// files (tv/summary.js format v1); per-stroke HR (`strokes`) is used when
// a file has it, split HR otherwise.

const compareLogic = {
    WARMUP_MIN: 8,          // HR creep ignores the first 8 minutes
    SAME_WPB: 0.02,         // watts per beat within this is SAME

    SHORT_SECS: 600,        // rows under 10 min are quick tests, not workouts

    // The most recent earlier session with the same preset (else the same
    // programme), skipping test rows, the session itself, and short rows
    // (unless today is short too).
    pickLast(current, files) {
        const t0 = Date.parse(current?.startedAt ?? '') || Infinity;
        const short = f => (f?.totals?.time ?? 0) < compareLogic.SHORT_SECS;
        const earlier = (files ?? []).filter(f => f && !f.test && f.startedAt !== current.startedAt
            && (Date.parse(f.startedAt ?? '') || 0) < t0 && f.pieces?.length
            && (short(current) || !short(f)));
        earlier.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
        const same = f => f.plan?.preset && f.plan.preset === current.plan?.preset;
        const sameProg = f => f.program?.kind === current.program?.kind && f.program?.total === current.program?.total;
        return earlier.find(same) ?? earlier.find(sameProg) ?? null;
    },

    // [{ min, hr }] across the whole workout. Strokes give one point per
    // stroke (rest samples included); else each split's HR at its middle.
    hrSeries(s) {
        if (Array.isArray(s?.strokes) && s.strokes.some(e => e.hr > 0)) {
            return s.strokes.filter(e => e.hr > 0 && e.hr < 255 && !e.after && Number.isFinite(e.at)).map(e => ({ min: e.at / 60, hr: e.hr, rest: !!e.rest || compareLogic.inRest(e, s.pieces), piece: e.piece ?? 1 }));
        }
        const out = [];
        let base = 0;
        for (const [i, p] of (s?.pieces ?? []).entries()) {
            let prev = 0, t = 0;
            for (const sp of p.splits ?? []) {
                const dur = compareLogic._splitSecs(p, sp, prev);
                if (sp.hr > 0 && Number.isFinite(dur)) out.push({ min: (base + t + dur / 2) / 60, hr: sp.hr, rest: false, piece: p.n ?? i + 1 });
                t += Number.isFinite(dur) ? dur : 0;
                prev = sp.mark;
            }
            base += p.time ?? t;
        }
        return out;
    },

    // A stroke taken in a rest (paddling): flagged since 1.0.39, and for older
    // files it has run past its piece's length.
    inRest(e, pieces) {
        if (e.inRest) return true;
        const p = (pieces ?? []).find(q => q.n === e.piece) ?? pieces?.[(e.piece ?? 1) - 1];
        if (!p || e.rest || !(p.total > 0)) return false;
        return p.kind === 'time' ? e.t > p.total + 1 : e.d > p.total + 1;
    },

    // High and low HR to label on the chart: per piece while working (rests
    // left out), the low after the piece's first minute so it isn't just the
    // HR still climbing from the start or the rest. More than 3 pieces: one
    // high and one low for the whole row. Points are hrSeries points.
    LOW_SKIP_MIN: 1,
    hrMarks(series) {
        const work = (series ?? []).filter(p => !p.rest);
        if (!work.length) return [];
        const pieces = [...new Set(work.map(p => p.piece ?? 1))];
        const groups = pieces.length > 3 ? [work] : pieces.map(k => work.filter(p => (p.piece ?? 1) === k));
        return groups.map(g => {
            const start = g[0].min;
            const settled = g.filter(p => p.min - start >= compareLogic.LOW_SKIP_MIN);
            const pool = settled.length ? settled : g;
            const hi = g.reduce((a, p) => (p.hr > a.hr ? p : a));
            const lo = pool.reduce((a, p) => (p.hr < a.hr ? p : a));
            return { piece: pieces.length > 3 ? null : g[0].piece ?? 1, hi, lo };
        });
    },

    // Seconds a split took: its length for time pieces, pace x metres for distance.
    _splitSecs(p, sp, prevMark) {
        return p.kind === 'time' ? sp.mark - prevMark : (sp.pace * (sp.mark - prevMark)) / 500;
    },

    // HR change per 10 minutes after the warm-up (least-squares slope).
    hrCreep(series) {
        const pts = (series ?? []).filter(p => !p.rest && p.min >= compareLogic.WARMUP_MIN);
        if (pts.length < 2 || pts[pts.length - 1].min - pts[0].min < 5) return null;
        const n = pts.length;
        const mx = pts.reduce((a, p) => a + p.min, 0) / n;
        const my = pts.reduce((a, p) => a + p.hr, 0) / n;
        let num = 0, den = 0;
        for (const p of pts) { num += (p.min - mx) * (p.hr - my); den += (p.min - mx) ** 2; }
        return den > 0 ? Math.round((num / den) * 10 * 10) / 10 : null;
    },

    // Minutes with HR inside [lo, hi], and the workout's minutes.
    zoneMinutes(s, lo, hi) {
        const total = Math.round((s?.totals?.time ?? 0) / 60);
        if (Array.isArray(s?.strokes) && s.strokes.some(e => e.hr > 0 && !e.rest)) {
            const st = s.strokes.filter(e => !e.rest && !compareLogic.inRest(e, s.pieces) && Number.isFinite(e.at));
            let secs = 0;
            for (let i = 1; i < st.length; i++) {
                const dt = Math.min(10, st[i].at - st[i - 1].at);
                if (dt > 0 && st[i].hr >= lo && st[i].hr <= hi) secs += dt;
            }
            return { inZone: Math.round(secs / 60), total };
        }
        let secs = 0;
        for (const p of s?.pieces ?? []) {
            let prev = 0;
            for (const sp of p.splits ?? []) {
                const dur = compareLogic._splitSecs(p, sp, prev);
                if (sp.hr >= lo && sp.hr <= hi && Number.isFinite(dur)) secs += dur;
                prev = sp.mark;
            }
        }
        return { inZone: Math.round(secs / 60), total };
    },

    watts(pace) {
        return Number.isFinite(pace) && pace > 0 ? 2.8 / (pace / 500) ** 3 : NaN;
    },

    // Time-weighted average HR of the pieces.
    avgHr(s) {
        let w = 0, sum = 0;
        for (const p of s?.pieces ?? []) if (p.hr > 0 && p.time > 0) { sum += p.hr * p.time; w += p.time; }
        return w > 0 ? sum / w : NaN;
    },

    wattsPerBeat(s) {
        const v = compareLogic.watts(s?.totals?.avgPace) / compareLogic.avgHr(s);
        return Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
    },

    // 'better' | 'worse' | 'same' | null. lowerBetter: smaller is better.
    judge(today, last, { lowerBetter = false, same = 0 } = {}) {
        if (!Number.isFinite(today) || !Number.isFinite(last)) return null;
        if (Math.abs(today - last) <= same) return 'same';
        return (today < last) === lowerBetter ? 'better' : 'worse';
    },

    // Provisional Zone 5 until the Dec 12 test: from 166 (the live HR tile's
    // Zone 5, tvLogic.DEFAULT_HR_BOUNDS) to 175, an estimated max (peaks so
    // far 170–171). Override with targets.zone5 { lo, hi } in today.json.
    ZONE5: [166, 175],

    // Which HR bands a chart shades for a session type. Zone 2 days get
    // Zone 2, hard days (threshold, max, test) get Zone 5, and Just row (or
    // no plan) gets both. zone2: [lo, hi]; zone5: { lo, hi } from today.json.
    hrBands(preset, { zone2 = [125, 138], zone5 } = {}) {
        const z2 = { key: 'zone2', name: 'Zone 2', lo: zone2[0], hi: zone2[1] };
        const z5 = { key: 'zone5', name: 'Zone 5',
            lo: Number.isFinite(zone5?.lo) ? zone5.lo : compareLogic.ZONE5[0],
            hi: Number.isFinite(zone5?.hi) ? zone5.hi : compareLogic.ZONE5[1] };
        if (preset === 'zone2') return [z2];
        if (['threshold', 'max', 'test'].includes(preset)) return [z5];
        return [z2, z5];
    },

    // The rows of the card. zone: [lo, hi] HR band for Zone 2 minutes.
    rows(today, last, zone) {
        const z2 = today?.plan?.preset === 'zone2';
        const rows = [];
        if (z2) {
            const c = compareLogic.hrCreep(compareLogic.hrSeries(today));
            const cl = last ? compareLogic.hrCreep(compareLogic.hrSeries(last)) : null;
            rows.push({ key: 'creep', label: 'HR creep / 10 min', today: c, last: cl, change: compareLogic.judge(c, cl, { lowerBetter: true, same: 0.5 }) });
            const m = compareLogic.zoneMinutes(today, zone[0], zone[1]);
            const ml = last ? compareLogic.zoneMinutes(last, zone[0], zone[1]) : null;
            const share = x => x && x.total > 0 ? x.inZone / x.total : NaN;
            rows.push({ key: 'zone', label: 'Minutes in Zone 2', today: m, last: ml, change: ml ? compareLogic.judge(share(m), share(ml), { same: 0.03 }) : null });
        } else {
            const sp = today?.totals?.spread, spl = last?.totals?.spread;
            rows.push({ key: 'spread', label: 'Spread between pieces', today: sp, last: spl, change: compareLogic.judge(sp, spl, { lowerBetter: true, same: 0.2 }) });
            const hr = compareLogic.avgHr(today), hrl = last ? compareLogic.avgHr(last) : NaN;
            rows.push({ key: 'hr', label: 'Avg heart rate', today: Number.isFinite(hr) ? Math.round(hr) : null, last: Number.isFinite(hrl) ? Math.round(hrl) : null, change: null });
        }
        const w = compareLogic.wattsPerBeat(today), wl = last ? compareLogic.wattsPerBeat(last) : null;
        rows.push({ key: 'wpb', label: 'Watts per heartbeat', today: w, last: wl, change: compareLogic.judge(w, wl, { same: compareLogic.SAME_WPB }) });
        const p = today?.totals?.avgPace, pl = last?.totals?.avgPace;
        // Zone 2 pace follows the boat, so it's labelled, not scored.
        const pc = Number.isFinite(p) && Number.isFinite(pl) ? (Math.abs(p - pl) < 0.3 ? 'same' : p > pl ? 'easier' : 'faster') : null;
        rows.push({ key: 'pace', label: 'Avg pace', today: p, last: pl, change: z2 ? pc : compareLogic.judge(p, pl, { lowerBetter: true, same: 0.3 }) });
        return rows;
    },

    verdict(rows) {
        const scored = rows.filter(r => ['better', 'worse', 'same'].includes(r.change));
        const better = scored.filter(r => r.change === 'better').length;
        const worse = scored.filter(r => r.change === 'worse').length;
        if (!scored.length) return null;
        if (worse >= 2) return { word: 'Take it easy', tone: 'worse', line: 'Harder on the heart than last time. Sleep, food and an easy day help.' };
        if (better >= 2 && worse === 0) return { word: 'Engine coming back', tone: 'better', line: 'Heart rate stayed lower and steadier than last time.' };
        return { word: 'Holding steady', tone: 'same', line: 'About the same as last time. Consistency builds the engine.' };
    },

    // Days from `today` (YYYY-MM-DD) to the next test day in the plan.
    nextTest(planDays, today) {
        const dates = Object.entries(planDays ?? {}).filter(([d, v]) => v?.preset === 'test' && d >= today).map(([d]) => d).sort();
        if (!dates.length) return null;
        const days = Math.round((Date.parse(dates[0]) - Date.parse(today)) / 86400000);
        return { date: dates[0], days };
    },

    // Projected 2k from the best recent broken 2k (pieces adding up to
    // 2000m): avg pace +0.5 to +2.0 s/500m, x4. Seconds, or null.
    projected2k(files) {
        let best = Infinity;
        for (const f of files ?? []) {
            if (f?.test || !f?.pieces || f.pieces.length < 2 || f.program?.kind !== 'distance') continue;
            const d = f.pieces.reduce((a, p) => a + (p.distance ?? 0), 0);
            if (Math.abs(d - 2000) <= 10 && f.totals?.avgPace > 0) best = Math.min(best, f.totals.avgPace);
        }
        return Number.isFinite(best) ? { lo: (best + 0.5) * 4, hi: (best + 2) * 4 } : null;
    },
};

if (typeof module !== 'undefined') {
    module.exports = { compareLogic };
}
