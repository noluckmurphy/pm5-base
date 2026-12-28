// Finish page, second view: today against the last similar row (Kyle,
// Nov 29 2026; spec at the end of tv-display/design/nav-and-charts-decisions.md).
// Pure and DOM-free (pinned by test/compare.test.mjs). Works on session
// files (tv/summary.js format v1); per-stroke HR (`strokes`) is used when
// a file has it, split HR otherwise.

const compareLogic = {
    WARMUP_MIN: 8,          // HR creep ignores the first 8 minutes
    SAME_WPB: 0.02,         // watts per beat within this is SAME

    SHORT_SECS: 600,        // rows under 10 min are quick tests, not workouts

    // The row to compare with (Kyle, Dec 17 2026: a 3x1500m threshold must
    // not be judged against a 2x2000m when a 2x1500m exists). Most recent
    // first within each tier:
    //   1. same preset and same piece (kind + length)
    //   2. same piece on another hard day (Dec 2's 2x1500m was logged as
    //      PM5 only); never a Zone 2 or test row
    //   3. same preset
    //   4. same programme
    // Test rows, the session itself and short rows (unless today is short
    // too) are skipped.
    EASY: ['zone2'],
    pickLast(current, files) {
        const t0 = Date.parse(current?.startedAt ?? '') || Infinity;
        const short = f => (f?.totals?.time ?? 0) < compareLogic.SHORT_SECS;
        const earlier = (files ?? []).filter(f => f && !f.test && f.startedAt !== current.startedAt
            && (Date.parse(f.startedAt ?? '') || 0) < t0 && f.pieces?.length
            && (short(current) || !short(f)));
        earlier.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
        const preset = current.plan?.preset;
        const same = f => f.plan?.preset && f.plan.preset === preset;
        const sameProg = f => f.program?.kind === current.program?.kind && f.program?.total === current.program?.total;
        const hard = f => !compareLogic.EASY.includes(f.plan?.preset) && f.plan?.preset !== 'test';
        return earlier.find(f => same(f) && sameProg(f))
            ?? (hard(current) ? earlier.find(f => hard(f) && sameProg(f)) : null)
            ?? earlier.find(same) ?? earlier.find(sameProg) ?? null;
    },

    // Piece length in metres for distance pieces (else null).
    pieceMetres(s) {
        if (s?.program?.kind === 'distance' && s.program.total > 0) return s.program.total;
        const p = (s?.pieces ?? []).filter(x => x.kind === 'distance' && x.total > 0);
        return p.length ? p[0].total : null;
    },

    // Total work or rest by more than this share changes what slower or
    // faster means.
    VOLUME_STEP: 0.1,
    REST_STEP: 0.15,

    restSecs(s) {
        return s?.program?.rest > 0 ? s.program.rest : null;
    },

    // Pace on a hard day, fairly (Kyle, Dec 17 2026):
    //   - different piece length: shown, not scored ('other pieces')
    //   - slower over clearly more work: 'more work'; slower on clearly
    //     shorter rests: 'less rest'; faster over clearly less work:
    //     'less work' (none of these are scored)
    //   - the same pace over clearly more work counts as better
    // 'better' | 'worse' | 'same' | 'more work' | 'less rest' | 'less work' | 'other pieces' | null
    paceChange(today, last) {
        const p = today?.totals?.avgPace, pl = last?.totals?.avgPace;
        if (!Number.isFinite(p) || !Number.isFinite(pl)) return null;
        const mt = compareLogic.pieceMetres(today), ml = compareLogic.pieceMetres(last);
        if (mt && ml && mt !== ml) return 'other pieces';
        const j = compareLogic.judge(p, pl, { lowerBetter: true, same: 0.3 });
        const vol = (today?.totals?.distance ?? 0) / (last?.totals?.distance || NaN);
        const rest = (compareLogic.restSecs(today) ?? NaN) / (compareLogic.restSecs(last) ?? NaN);
        if (j === 'worse' && vol >= 1 + compareLogic.VOLUME_STEP) return 'more work';
        if (j === 'worse' && rest <= 1 - compareLogic.REST_STEP) return 'less rest';
        if (j === 'better' && vol <= 1 - compareLogic.VOLUME_STEP) return 'less work';
        if (j === 'same' && vol >= 1 + compareLogic.VOLUME_STEP) return 'better';    // same pace, more work
        return j;
    },

    // One line for the Finish page when the pieces, the volume or the rest differed.
    paceNote(today, last) {
        if (!today || !last) return null;
        const shape = s => {
            const m = compareLogic.pieceMetres(s), n = s.pieces?.length ?? 0, r = compareLogic.restSecs(s);
            return m && n ? `${n}×${m}m${r ? `/${Math.floor(r / 60)}:${String(Math.round(r % 60)).padStart(2, '0')}r` : ''}` : null;
        };
        const st = shape(today), sl = shape(last);
        const dt = today.totals?.distance, dl = last.totals?.distance;
        const parts = [];
        const m = compareLogic.matched(today, last);
        if (st && sl && st !== sl) parts.push(`${st} vs ${sl}`);
        else if (dt > 0 && dl > 0 && Math.abs(dt / dl - 1) >= compareLogic.VOLUME_STEP) {
            parts.push(`${dt.toLocaleString('en-US')}m vs ${dl.toLocaleString('en-US')}m of work`);
        }
        if (m) parts.push(`HR and spread: ${m.k === 1 ? 'piece 1' : `pieces 1–${m.k}`}`);
        return parts.length ? parts.join(' · ') : null;
    },

    // Same piece length but a different number of pieces (3x1500m after
    // 2x1500m): heart rate and spread build piece by piece, so those rows
    // use only the pieces both rows have. Returns { today, last, k } with
    // trimmed copies, or null when no trimming applies.
    matched(today, last) {
        const mt = compareLogic.pieceMetres(today), ml = compareLogic.pieceMetres(last);
        const nt = today?.pieces?.length ?? 0, nl = last?.pieces?.length ?? 0;
        if (!mt || mt !== ml || nt === nl || !nt || !nl) return null;
        const k = Math.min(nt, nl);
        const trim = (s) => {
            const pieces = s.pieces.slice(0, k);
            const distance = pieces.reduce((a, p) => a + (p.distance ?? 0), 0);
            const time = pieces.reduce((a, p) => a + (p.time ?? 0), 0);
            const avgs = pieces.map(p => p.avgPace).filter(Number.isFinite);
            return { ...s, pieces, totals: { ...s.totals, distance, time,
                avgPace: distance > 0 ? Math.round((time * 500 / distance) * 10) / 10 : s.totals?.avgPace,
                spread: avgs.length > 1 ? Math.round((Math.max(...avgs) - Math.min(...avgs)) * 10) / 10 : null } };
        };
        return { today: trim(today), last: trim(last), k };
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

    // ---------- Zone 2, led by pace (Kyle, Dec 27 2026) ----------
    DRIFT_GOOD: 5,          // %: under this the aerobic base held
    DRIFT_MIN_SECS: 600,    // needs this much rowing after the warm-up

    // Strokes at work with a heart rate.
    workStrokes(s) {
        return (Array.isArray(s?.strokes) ? s.strokes : []).filter(e => !e.rest && !e.after && Number.isFinite(e.at)
            && e.hr > 0 && e.hr < 255 && !compareLogic.inRest(e, s.pieces));
    },

    // Aerobic decoupling: how much watts per heartbeat fell from the first
    // half to the second after the warm-up, in %. Negative = it rose.
    drift(s) {
        const from = compareLogic.WARMUP_MIN * 60;
        const st = compareLogic.workStrokes(s).filter(e => e.at >= from && e.watts > 0);
        if (!st.length || st[st.length - 1].at - from < compareLogic.DRIFT_MIN_SECS) return null;
        const mid = (from + st[st.length - 1].at) / 2;
        const wpb = (half) => half.reduce((a, e) => a + e.watts, 0) / half.reduce((a, e) => a + e.hr, 0);
        const v = (1 - wpb(st.filter(e => e.at >= mid)) / wpb(st.filter(e => e.at < mid))) * 100;
        return Number.isFinite(v) ? Math.round(v * 10) / 10 : null;
    },

    // Beats over `hi` times the minutes spent there: 30 s at +1 is 0.5,
    // 30 s at +4 is 2.
    beatMinutes(s, hi) {
        const st = compareLogic.workStrokes(s);
        if (!st.length) return null;
        let sum = 0;
        for (let i = 1; i < st.length; i++) {
            const dt = Math.min(10, st[i].at - st[i - 1].at);
            if (dt > 0) sum += Math.max(0, st[i].hr - hi) * dt / 60;
        }
        return Math.round(sum * 10) / 10;
    },

    // Did HR ever stay over `soft` for `secs` without a break?
    ranHigh(s, soft, secs = 120) {
        let since = null;
        return compareLogic.workStrokes(s).some(e => {
            if (!(e.hr > soft)) { since = null; return false; }
            since ??= e.at;
            return e.at - since >= secs;
        });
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
        if (Math.abs(today - last) <= same + 1e-9) return 'same';
        return (today < last) === lowerBetter ? 'better' : 'worse';
    },

    // Fallback Zone 5 when no zones are passed in: the default baseline's
    // (max 177, resting 52; see tvLogic.DEFAULT_HR_MAX). The app passes the
    // live zones from today.json targets.hr.
    ZONE5: [165, 177],

    // The HR bands a chart shades: Zone 2 and Zone 5 on every session type
    // (Kyle, Dec 8). preset is kept so a type can drop one again later.
    // zone2: [lo, hi]; zone5: { lo, hi }.
    hrBands(preset, { zone2 = [127, 139], zone5 } = {}) {
        const z2 = { key: 'zone2', name: 'Zone 2', lo: zone2[0], hi: zone2[1] };
        const z5 = { key: 'zone5', name: 'Zone 5',
            lo: Number.isFinite(zone5?.lo) ? zone5.lo : compareLogic.ZONE5[0],
            hi: Number.isFinite(zone5?.hi) ? zone5.hi : compareLogic.ZONE5[1] };
        return [z2, z5];
    },

    // The rows of the card. zone: [lo, hi] HR band of Zone 2; soft: its soft
    // edge. A Zone 2 row with strokes is judged on drift and on the beats over
    // the zone, against the rule and not against last time; minutes in the
    // zone are only a footnote. Older rows without strokes keep HR creep.
    rows(today, last, zone, soft = zone?.[1] + 3) {
        const z2 = today?.plan?.preset === 'zone2';
        const rows = [];
        const drift = z2 ? compareLogic.drift(today) : null;
        if (drift !== null) {
            rows.push({ key: 'drift', label: 'Drift', hint: `good under ${compareLogic.DRIFT_GOOD}%`, today: drift, last: last ? compareLogic.drift(last) : null,
                change: drift < compareLogic.DRIFT_GOOD ? 'good' : 'high' });
            rows.push({ key: 'beats', label: `Over ${zone[1]}`, hint: 'beats × minutes', today: compareLogic.beatMinutes(today, zone[1]), last: last ? compareLogic.beatMinutes(last, zone[1]) : null,
                soft, change: compareLogic.ranHigh(today, soft) ? 'high' : 'good' });
        } else if (z2) {
            const c = compareLogic.hrCreep(compareLogic.hrSeries(today));
            const cl = last ? compareLogic.hrCreep(compareLogic.hrSeries(last)) : null;
            rows.push({ key: 'creep', label: 'HR creep / 10 min', today: c, last: cl, change: compareLogic.judge(c, cl, { lowerBetter: true, same: 0.5 }) });
            const m = compareLogic.zoneMinutes(today, zone[0], zone[1]);
            const ml = last ? compareLogic.zoneMinutes(last, zone[0], zone[1]) : null;
            const share = x => x && x.total > 0 ? x.inZone / x.total : NaN;
            rows.push({ key: 'zone', label: 'Minutes in Zone 2', today: m, last: ml, change: ml ? compareLogic.judge(share(m), share(ml), { same: 0.03 }) : null });
        }
        // hard days with more or fewer of the same piece: like for like
        const m = !z2 && last ? compareLogic.matched(today, last) : null;
        const a = m?.today ?? today, b = m?.last ?? last;
        if (!z2) {
            const sp = a?.totals?.spread, spl = b?.totals?.spread;
            rows.push({ key: 'spread', label: 'Spread between pieces', today: sp, last: spl, change: compareLogic.judge(sp, spl, { lowerBetter: true, same: 0.2 }) });
            const hr = compareLogic.avgHr(a), hrl = b ? compareLogic.avgHr(b) : NaN;
            rows.push({ key: 'hr', label: 'Avg heart rate', today: Number.isFinite(hr) ? Math.round(hr) : null, last: Number.isFinite(hrl) ? Math.round(hrl) : null, change: null });
        }
        const w = compareLogic.wattsPerBeat(a), wl = b ? compareLogic.wattsPerBeat(b) : null;
        rows.push({ key: 'wpb', label: 'Watts per heartbeat', today: w, last: wl, change: compareLogic.judge(w, wl, { same: compareLogic.SAME_WPB }) });
        const p = today?.totals?.avgPace, pl = last?.totals?.avgPace;
        // Zone 2 pace follows the boat, so it's labelled, not scored.
        const pc = Number.isFinite(p) && Number.isFinite(pl) ? (Math.abs(p - pl) < 0.3 ? 'same' : p > pl ? 'easier' : 'faster') : null;
        rows.push({ key: 'pace', label: 'Avg pace', today: p, last: pl, change: z2 ? pc : compareLogic.paceChange(today, last) });
        if (drift !== null) {
            rows.push({ key: 'zone', label: 'Minutes in Zone 2', small: true, today: compareLogic.zoneMinutes(today, zone[0], zone[1]),
                last: last ? compareLogic.zoneMinutes(last, zone[0], zone[1]) : null, change: null });
        }
        return rows;
    },

    verdict(rows) {
        const drift = rows.find(r => r.key === 'drift');
        if (drift) {
            const beats = rows.find(r => r.key === 'beats');
            if (beats?.change === 'high') return { word: 'Ran hot', tone: 'worse', line: `Heart rate stayed over ${beats.soft} for 2 minutes or more. Start the next one a little easier.` };
            if (drift.change === 'high') return { word: 'Drifted', tone: 'same', line: 'Each heartbeat bought fewer watts in the second half. Start the next one a little easier.' };
            return { word: 'Steady engine', tone: 'better', line: 'You held the pace and your heart rate barely drifted.' };
        }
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
