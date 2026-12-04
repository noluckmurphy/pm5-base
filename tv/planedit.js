// Plan changes from the TV remote (Kyle, Dec 4 2026: "life happens" without
// a redeploy). Pure and DOM-free (pinned by test/planedit.test.mjs).
//
// The plan (today.json v2, see logplan.js) lives on the workout-logs branch
// as plan/today.json. Claude edits it from chat; the TV's Plan page edits it
// with three actions, each on a row day from today on:
//   skip  the day becomes a rest day ("Skipped · <title>")
//   swap  the day trades places with the next row day (never the test)
//   push  the session moves a day; later sessions slide with it until a rest
//         day takes the shift. The test day never moves: if no rest day comes
//         before it, the push is refused (move the test through chat).
// plus undo, for the last TV change while nothing newer is in the file.
// Every change appends to plan.changes ({ at, by, action, date, summary,
// before }) so Claude can fold TV changes into rowing/current-plan.md and
// `before` can undo them. Claude adds { by: 'claude' } entries when it edits.

const planEdit = {
    MAX_CHANGES: 40,
    ACTIONS: ['skip', 'swap', 'push'],
    LABELS: { skip: 'Skip this session', swap: 'Swap with the next session', push: 'Push a day', undo: 'Undo last TV change' },

    addDays(key, n) {
        const d = new Date(`${key}T12:00:00Z`);
        d.setUTCDate(d.getUTCDate() + n);
        return d.toISOString().slice(0, 10);
    },

    dayLabel(key) {
        const d = new Date(`${key}T12:00:00Z`);
        const wd = d.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
        const mon = d.toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' });
        return `${wd} ${d.getUTCDate()} ${mon}`;
    },

    copy: plan => JSON.parse(JSON.stringify(plan)),

    isRow: day => day?.kind === 'row',
    // A day that takes a pushed session: a rest day, or a date with nothing planned.
    absorbs: day => !day || day.kind === 'rest',

    // The next row day after `date`, before the test. null if none.
    nextRow(plan, date) {
        const keys = Object.keys(plan?.days ?? {}).filter(d => d > date && (!plan.test || d < plan.test)).sort();
        return keys.find(d => planEdit.isRow(plan.days[d])) ?? null;
    },

    // Why `action` can't be done on `date` (a string), or null if it can.
    why(plan, action, date, today) {
        if (action === 'undo') return planEdit.lastUndoable(plan) ? null : 'No TV change to undo';
        const day = plan?.days?.[date];
        if (!planEdit.ACTIONS.includes(action)) return 'Unknown change';
        if (date < today) return 'That day is over';
        if (plan.test && date === plan.test) return 'The test date only moves through chat with Claude';
        if (!planEdit.isRow(day)) return 'Only rowing days can be changed';
        if (action === 'swap' && !planEdit.nextRow(plan, date)) return 'No later session before the test to swap with';
        if (action === 'push' && !planEdit.pushPlan(plan, date)) return 'No rest day before the test to take the shift. Ask Claude';
        return null;
    },

    // The menu for one day: every action, with why it's unavailable (or null).
    menu(plan, date, today) {
        return [...planEdit.ACTIONS, 'undo'].map(id => ({ id, label: planEdit.LABELS[id], why: planEdit.why(plan, id, date, today) }));
    },

    // The dates a push from `date` touches, ending with the rest day that
    // takes the shift. null if it would reach the test (or run out of days).
    pushPlan(plan, date) {
        const out = [date];
        for (let k = planEdit.addDays(date, 1), i = 0; i < 30; k = planEdit.addDays(k, 1), i++) {
            if (plan.test && k >= plan.test) return null;
            out.push(k);
            if (planEdit.absorbs(plan.days?.[k])) return out;
        }
        return null;
    },

    // Apply one action. Returns { ok: true, plan, summary } with a new plan
    // object (the input is untouched), or { ok: false, why }.
    apply(plan, action, date, { today, at = new Date().toISOString() } = {}) {
        if (action === 'undo') return planEdit.undo(plan, { at, today });
        const why = planEdit.why(plan, action, date, today);
        if (why) return { ok: false, why };
        const p = planEdit.copy(plan);
        const days = p.days;
        const day = days[date];
        let touched, summary;
        if (action === 'skip') {
            touched = [date];
            summary = `Skipped ${planEdit.dayLabel(date)} (${day.title ?? 'session'})`;
        } else if (action === 'swap') {
            const other = planEdit.nextRow(plan, date);
            touched = [date, other];
            summary = `Swapped ${planEdit.dayLabel(date)} (${day.title ?? ''}) with ${planEdit.dayLabel(other)} (${days[other].title ?? ''})`;
        } else {
            touched = planEdit.pushPlan(plan, date);
            summary = `Pushed ${day.title ?? 'session'} from ${planEdit.dayLabel(date)} to ${planEdit.dayLabel(touched[1])}`
                + (touched.length > 2 ? `; later sessions slide to ${planEdit.dayLabel(touched.at(-1))}` : '');
        }
        const before = Object.fromEntries(touched.map(d => [d, days[d] ? planEdit.copy(days[d]) : null]));

        if (action === 'skip') {
            days[date] = { kind: 'rest', title: `Skipped · ${day.title ?? 'session'}`, short: 'skip', sub: 'Skipped on the TV', skipped: true };
        } else if (action === 'swap') {
            const [a, b] = touched;
            [days[a], days[b]] = [before[b], before[a]];
        } else {
            for (let i = touched.length - 1; i > 0; i--) days[touched[i]] = before[touched[i - 1]];
            days[date] = { kind: 'rest', title: 'Rest', short: 'moved', sub: `Session pushed to ${planEdit.dayLabel(touched[1])}` };
        }
        planEdit.record(p, { at, by: 'tv', action, date, summary, before }, today);
        return { ok: true, plan: p, summary };
    },

    // The newest change, if it's a TV change that hasn't been undone. Anything
    // newer from Claude (or an undo) blocks it, so an undo never wipes chat edits.
    lastUndoable(plan) {
        const c = plan?.changes?.at(-1);
        return c && c.by === 'tv' && c.action !== 'undo' && !c.undone && c.before ? c : null;
    },

    undo(plan, { at = new Date().toISOString(), today } = {}) {
        const c = planEdit.lastUndoable(plan);
        if (!c) return { ok: false, why: 'No TV change to undo' };
        const p = planEdit.copy(plan);
        for (const [d, v] of Object.entries(c.before)) {
            if (v === null) delete p.days[d]; else p.days[d] = v;
        }
        p.changes.at(-1).undone = true;
        const summary = `Undid: ${c.summary}`;
        planEdit.record(p, { at, by: 'tv', action: 'undo', date: c.date, summary }, today);
        return { ok: true, plan: p, summary };
    },

    record(p, entry, today) {
        p.changes = [...(p.changes ?? []), entry].slice(-planEdit.MAX_CHANGES);
        if (today) p.updated = today;
        p.updatedBy = entry.by;
    },

    // A fetched plan file worth using: today.json v2 with days.
    valid: plan => !!(plan && typeof plan === 'object' && plan.days && typeof plan.days === 'object'),
};

if (typeof module !== 'undefined') {
    module.exports = { planEdit };
}
