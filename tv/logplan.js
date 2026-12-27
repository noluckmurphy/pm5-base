// Log and Plan pages for Erg TV (Kyle, Nov 30 2026; spec in
// tv-display/design/log-plan/log-plan-decisions.md). Pure and DOM-free
// (pinned by test/logplan.test.mjs). Works on today.json v2:
//   days      { 'YYYY-MM-DD': { kind: 'row'|'rest'|'lift', preset, title, sub, short, gate, scored, piece, ... } }
//   log       [{ date, type, title, detail, avg, verdict, tone, rpe, hr, splits, pre, file, note }]
//   targets, race, bench2020, trendNotes
// Claude writes that file from rowing/current-plan.md, workout-log.md and
// adjustment-rules.md. It lives as plan/today.json on the workout-logs
// branch; the TV's Plan page can skip, swap or push a day (planedit.js).

const logPlan = {
    TYPES: ['all', 'zone2', 'threshold', 'max', 'test'],
    TYPE_NAMES: { all: 'All', zone2: 'Zone 2', threshold: 'Threshold', max: 'Max', test: '2k tests' },
    ROAD_DAYS: 13,

    addDays(key, n) {
        const d = new Date(`${key}T12:00:00Z`);
        d.setUTCDate(d.getUTCDate() + n);
        return d.toISOString().slice(0, 10);
    },

    daysBetween(a, b) {
        return Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000);
    },

    // 'Sun 29 Nov' / { wd: 'Sun', d: 29, mon: 'Nov' }
    dayParts(key) {
        const d = new Date(`${key}T12:00:00Z`);
        return {
            wd: d.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' }),
            d: d.getUTCDate(),
            mon: d.toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' }),
        };
    },
    dayLabel(key) { const p = logPlan.dayParts(key); return `${p.wd} ${p.d} ${p.mon}`; },
    shortDate(key) { const p = logPlan.dayParts(key); return `${p.mon} ${p.d}`; },

    // Log rows for a type chip, newest first. Erg TV files that the log
    // doesn't have yet (and that are real sessions, 10 min or more) are
    // added as rows of their own so a fresh row shows up before Claude logs it.
    rows(data, type = 'all', files = []) {
        const log = [...(data?.log ?? [])];
        const dates = new Set(log.map(e => e.date));
        for (const f of files ?? []) {
            const date = logPlan.localDate(f?.startedAt);
            if (!date || f?.test || !(f?.totals?.time >= 600)) continue;
            if (date < (data?.blockStart ?? '') || dates.has(date)) continue;
            const t = f?.plan?.preset;
            const type = ['zone2', 'threshold', 'max', 'test'].includes(t) ? t : 'other';
            dates.add(date);
            log.push(logPlan.fromFile(f, type));
        }
        return log.filter(e => type === 'all' || e.type === type)
            .sort((a, b) => (b.date + (b.time ?? '')).localeCompare(a.date + (a.time ?? '')));
    },

    // The TV's local date of an ISO time (session files store UTC).
    localDate(iso) {
        const t = Date.parse(iso ?? '');
        if (!Number.isFinite(t)) return null;
        const d = new Date(t);
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    },

    // '2026-12-12-1038', the start of a session file's name.
    localStamp(iso) {
        const date = logPlan.localDate(iso);
        if (!date) return null;
        const d = new Date(iso);
        return `${date}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
    },

    // The Erg TV session file for a log row, if the TV has it: the one the row
    // names ('2026-12-12-1038-test-1x2000m.json', local start time), else one
    // of 10 minutes or more that day. A 2k or 3x750m is under 10 minutes.
    fileFor(row, files) {
        const named = row?.file && (files ?? []).find(f => row.file.startsWith(`${logPlan.localStamp(f?.startedAt)}-`));
        if (named) return named;
        return (files ?? []).find(f => logPlan.localDate(f?.startedAt) === row?.date && (f?.totals?.time ?? 0) >= 600) ?? null;
    },

    fromFile(f, type) {
        const t = f.totals ?? {};
        const pieces = f.pieces ?? [];
        const what = pieces.length > 1 ? `${pieces.length}×${logPlan.pieceText(pieces[0])}` : logPlan.pieceText(pieces[0]);
        return {
            date: logPlan.localDate(f.startedAt), time: f.startedAt.slice(11, 16), type, fromTv: true,
            title: `${logPlan.TYPE_NAMES[type] ?? 'Row'} · ${what}`, detail: t.distance ? `${Math.round(t.distance).toLocaleString('en-US')}m` : '',
            avg: t.avgPace, rpe: f.rpe ?? undefined, verdict: 'not logged yet', tone: 'muted',
            splits: pieces.length > 1 ? pieces.map(p => p.avgPace) : (pieces[0]?.splits ?? []).map(s => s.pace),
            note: '',
        };
    },

    pieceText(p) {
        if (!p) return '';
        if (p.kind === 'time') { const m = Math.floor(p.time ?? p.total ?? 0); return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`; }
        return `${Math.round(p.distance ?? p.total ?? 0)}m`;
    },

    // Trend for one type: points oldest first, plus the band, beat line,
    // 2020 line and the next planned session of that type (ghosted).
    trend(data, type, today) {
        if (type === 'all') return null;
        const pts = (data?.log ?? []).filter(e => e.type === type && Number.isFinite(e.avg))
            .sort((a, b) => a.date.localeCompare(b.date))
            .map(e => ({ date: e.date, avg: e.avg, pre: !!e.pre, tone: e.tone, verdict: e.verdict }));
        const tg = data?.targets?.[type] ?? {};
        let band = null, beat = null;
        if (type === 'threshold') { band = [tg.fast, tg.slow]; beat = tg.fast - 1; }
        else if (type === 'max') { band = [tg.pace - 0.5, tg.pace + 0.5]; beat = tg.pace - 1; }
        else if (type === 'zone2') { band = [128, 135]; }
        const bench = data?.bench2020?.[type]?.pace ? { pace: data.bench2020[type].pace, label: data.bench2020[type].label } : null;
        const next = Object.entries(data?.days ?? {})
            .filter(([d, v]) => d >= today && v.kind === 'row' && v.preset === type && v.scored !== false)
            .map(([d]) => d).sort()[0] ?? null;
        return { type, points: pts, band, beat, bench, next, note: data?.trendNotes?.[type] ?? '' };
    },

    // The plan's days from today to the test (at most ROAD_DAYS).
    road(data, today) {
        const out = [];
        const end = data?.test ?? logPlan.addDays(today, logPlan.ROAD_DAYS - 1);
        for (let k = today, i = 0; k <= end && i < logPlan.ROAD_DAYS; k = logPlan.addDays(k, 1), i++) {
            out.push({ date: k, today: k === today, ...(data?.days?.[k] ?? { kind: 'rest', title: 'Rest', short: 'rest' }) });
        }
        return out;
    },

    // Whether today's planned row is done, from the session files on the TV.
    // A Just Row on a day with a programmed piece (2×2000m) is the warm-up or
    // cool-down, so it doesn't count (Kyle, Dec 24 2026). Zone 2 days have no
    // piece and can be rowed as a Just Row, so there it does.
    rowedToday(data, today, files = []) {
        const planned = data?.days?.[today]?.piece;
        return files.some(f => logPlan.localDate(f?.startedAt) === today
            && !(planned && f?.program?.kind === 'just-row'));
    },

    // The next rowing session: today's if it isn't in the log yet, else the
    // next one. Rest/lift days are skipped.
    onDeck(data, today, done = []) {
        const doneDates = new Set([...(data?.log ?? []).map(e => e.date), ...done]);
        const keys = Object.keys(data?.days ?? {}).filter(d => d >= today).sort();
        for (const d of keys) {
            const v = data.days[d];
            if (v.kind !== 'row') continue;
            if (d === today && doneDates.has(d)) continue;
            return { date: d, ...v, when: d === today ? 'today' : d === logPlan.addDays(today, 1) ? 'tomorrow' : null };
        }
        return null;
    },

    // The days after `date`, n of them, rest days included (they say what to do).
    then(data, date, n = 5) {
        const out = [];
        for (let k = logPlan.addDays(date, 1), i = 0; i < 30 && out.length < n; k = logPlan.addDays(k, 1), i++) {
            const v = data?.days?.[k];
            if (!v) { if (k > (data?.test ?? '')) break; continue; }
            out.push({ date: k, ...v });
        }
        return out;
    },

    countdown(data, today) {
        return data?.test ? { date: data.test, days: logPlan.daysBetween(today, data.test) } : null;
    },

    // Race plans to show: the chosen one, else both.
    racePlans(data) {
        const r = data?.race;
        if (!r?.plans?.length) return [];
        const pick = r.chosen ? r.plans.filter(p => p.id === r.chosen) : [];
        return pick.length ? pick : r.plans;
    },

    // Where a 2k time sits on the ladder (0 = slowest end, 1 = fastest).
    ladderPos(secs, slow = 430, fast = 412) {
        return Math.max(0, Math.min(1, (slow - secs) / (slow - fast)));
    },

    formatTime(secs) {
        if (!Number.isFinite(secs)) return '';
        const t = Math.round(secs * 10) / 10;
        const m = Math.floor(t / 60);
        return `${m}:${(t - m * 60).toFixed(1).padStart(4, '0')}`;
    },

    // Last session like a plan day's, from `lastLike` (a log date).
    lastLike(data, day) {
        return day?.lastLike ? (data?.log ?? []).find(e => e.date === day.lastLike) ?? null : null;
    },
};

if (typeof module !== 'undefined') {
    module.exports = { logPlan };
}
