// Erg TV: the big screen in front of the erg. Three pages behind a thin
// strip at the top (nav.js): Setup (today's plan, session type, boat),
// Race (live split breakdown of the current piece plus live split / rate /
// HR / distance tiles) and Finish (pieces, RPE, saving to the log).
//
// Runs two ways:
//   - inside the Android TV app (android/): PM5Native, auto-connects
//   - in desktop Chrome: Web Bluetooth (PM5) or the demo workout (PM5Mock)
// The maths is in tv-logic.js and splits.js (both tested); this is DOM glue.

const $ = sel => document.querySelector(sel);
const params = new URLSearchParams(location.search);
const NATIVE = typeof PM5Native !== 'undefined' && PM5Native.available();
const PLAN_URL = 'https://raw.githubusercontent.com/noluckmurphy/pm5-base/workout-logs/plan/today.json';
const PLAN_CACHE_KEY = 'erg-tv-plan';
const STORAGE_KEY = 'erg-tv-v2';
const PRESET_ORDER = ['threshold', 'max', 'test', 'zone2', 'free'];

// ---------- persisted per-browser state (safe if storage is blocked) ----------
const store = {
    load() { try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}'); } catch { return {}; } },
    save(v) { try { localStorage.setItem(STORAGE_KEY, JSON.stringify(v)); } catch { /* ignore */ } },
};
const saved = store.load();

const todayKey = () => {
    if (/^\d{4}-\d{2}-\d{2}$/.test(params.get('today') ?? '')) return params.get('today');   // desktop testing
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

// ---------- targets: plan for today, remote override on top ----------
let planDay = null;                      // from today.json (a day with a preset; rest/lift days without one leave it null)
let planDayDate = null;                  // that day's date: today's, or one loaded from the Plan page
let planData = null;                     // the whole today.json (Log and Plan pages)
let planDays = {};                       // every day in today.json (the 2k countdown)
let planSource = 'none';                 // 'live' | 'saved' (last copy read) | 'bundled' | 'none'
let planSha = null;                      // the branch file's sha (TV app only): a save needs it
let planRev = 0;                         // bumps on every plan load or change (re-render)
let manual = tvLogic.restoreManual(saved.manual, todayKey());   // { date, preset, shift, boat }
let freeBoat = Number.isFinite(saved.freeBoat) ? saved.freeBoat : null;  // PM5-only boat, kept across days
// HR zones: today.json targets.hr { max, rest } when the plan has it, else
// the built-in baseline. (An older build saved the bounds in localStorage;
// nothing ever edited them, so that copy is ignored now.)
const hrBounds = [...tvLogic.DEFAULT_HR_BOUNDS];
let hrMax = tvLogic.DEFAULT_HR_MAX;
function setHrBaseline(hr) {
    const max = Number(hr?.max), rest = Number(hr?.rest);
    const b = tvLogic.hrBoundsFrom(max, rest);
    hrBounds.splice(0, 4, ...(b ?? tvLogic.DEFAULT_HR_BOUNDS));
    hrMax = b ? max : tvLogic.DEFAULT_HR_MAX;
}
// Zone 2 and Zone 5 as [lo, hi] / { lo, hi } for the HR charts.
const hrZone2 = () => [hrBounds[0], hrBounds[1] - 1];
// Zone 2's soft edge: HR over it for 2 minutes is what counts as high.
const hrSoft = () => zone2Logic.softEdge(planData?.targets?.zone2?.soft, hrZone2()[1]);
const hrZone5 = () => ({ lo: hrBounds[3], hi: hrMax });

const target = () => {
    const base = manual?.preset
        ? { ...tvLogic.PRESETS[manual.preset], preset: manual.preset }
        : planDay
        ? { ...tvLogic.PRESETS[planDay.preset], ...planDay }
        : { ...tvLogic.PRESETS[saved.lastPreset ?? 'threshold'], preset: saved.lastPreset ?? 'threshold' };
    const shift = manual?.shift ?? 0;
    const t = { ...base, fast: base.fast + shift, slow: base.slow + shift, shift, fromPlan: !manual?.preset && !!planDay };
    // The TV's own pace boat (#29): inside the band, or the target itself in PM5-only mode.
    if (Number.isFinite(t.fast) && Number.isFinite(t.slow)) {
        t.boat = tvLogic.boatInBand(t.fast, t.slow, manual?.boat);
    } else if (t.preset === 'free' && Number.isFinite(freeBoat)) {
        Object.assign(t, tvLogic.boatBand(freeBoat), { boat: freeBoat, boatOnly: true });
    } else {
        t.boat = null;
    }
    return t;
};

const persist = () => store.save({ ...saved, hrBounds: undefined, manual, freeBoat, pm5Splits: tracker.knownSplits, lastPreset: target().preset });

// The plan lives on the workout-logs branch as plan/today.json (Kyle, Dec 4
// 2026), so Claude (from chat) and the TV remote (Plan page, planedit.js)
// change it without a new build. Read once at launch: inside the TV app
// through the Contents API (PlanStore.kt, no CDN cache, and the sha a save
// needs); in a browser from raw.githubusercontent.com. Offline, the last
// copy this TV read (localStorage), else the copy bundled with the build.
const planBridge = {
    waiting: { fetch: null, save: null },
    call(kind, start, ms = 12000) {
        return new Promise(resolve => {
            const done = r => { clearTimeout(timer); this.waiting[kind] = null; resolve(r); };
            const timer = setTimeout(() => done({ ok: false, msg: 'timed out' }), ms);
            this.waiting[kind] = done;
            try { start(); } catch (e) { done({ ok: false, msg: String(e?.message ?? e) }); }
        });
    },
    fetch() { return this.call('fetch', () => window.PM5Android.planFetch()); },
    save(json, sha, message) { return this.call('save', () => window.PM5Android.planSave(json, sha, message), 20000); },
};
window.ergtvPlanFetched = (ok, text, sha, msg) => planBridge.waiting.fetch?.({ ok, text, sha, msg });
window.ergtvPlanSaved = (ok, sha, conflict, msg) => planBridge.waiting.save?.({ ok, sha, conflict, msg });
const canEditPlan = () => !!(window.PM5Android?.planSave && planSha);

function setPlan(plan, source) {
    planData = plan;
    planDays = plan.days ?? {};
    setHrBaseline(plan.targets?.hr);
    planSource = source;
    planRev++;
    if (!planDayDate || planDayDate === todayKey()) {
        const day = plan.days?.[todayKey()];
        planDay = day?.preset ? day : null;
        planDayDate = planDay ? todayKey() : null;
    }
    queueRender();
}

async function fetchLivePlan() {
    if (window.PM5Android?.planFetch) {
        const r = await planBridge.fetch();
        if (r.ok) {
            try { const plan = JSON.parse(r.text); if (planEdit.valid(plan)) return { plan, sha: r.sha }; } catch { /* bad file */ }
            slog('plan: branch file is not valid JSON');
        } else slog(`plan fetch: ${r.msg}`);
    }
    try {
        const res = await fetch(`${PLAN_URL}?t=${Date.now()}`, { cache: 'no-store' });
        if (res.ok) { const plan = await res.json(); if (planEdit.valid(plan)) return { plan, sha: null }; }
    } catch { /* offline */ }
    return null;
}

async function loadPlan() {
    const live = await fetchLivePlan();
    if (live) {
        planSha = live.sha;
        try { localStorage.setItem(PLAN_CACHE_KEY, JSON.stringify(live.plan)); } catch { /* ignore */ }
        setPlan(live.plan, 'live');
        return;
    }
    try {
        const cached = JSON.parse(localStorage.getItem(PLAN_CACHE_KEY) || 'null');
        if (planEdit.valid(cached)) { setPlan(cached, 'saved'); return; }
    } catch { /* ignore */ }
    try {
        const res = await fetch('today.json', { cache: 'no-store' });
        if (res.ok) setPlan(await res.json(), 'bundled');
    } catch { /* nothing */ }
}

// A change from the Plan page's menu: apply it to the newest copy and save it
// with the sha we read. If the plan changed on GitHub meanwhile (Claude
// edited it), re-read and apply the same change to that copy once.
let planSaving = false;
async function changePlan(action, date) {
    if (!canEditPlan()) {
        toast(window.PM5Android?.planSave ? 'Plan changes need the live plan (offline?)' : 'Plan changes work in the TV app');
        return;
    }
    if (planSaving) return;
    planSaving = true;
    try {
        for (let attempt = 0; attempt < 2; attempt++) {
            const r = planEdit.apply(planData, action, date, { today: todayKey() });
            if (!r.ok) { toast(r.why); return; }
            toast('Saving the plan…');
            slog(`plan ${action} ${date ?? ''} save try ${attempt + 1}`);
            const s = await planBridge.save(JSON.stringify(r.plan, null, 2) + '\n', planSha, `Plan: ${r.summary} (Erg TV)`);
            if (s.ok) {
                planSha = s.sha;
                try { localStorage.setItem(PLAN_CACHE_KEY, JSON.stringify(r.plan)); } catch { /* ignore */ }
                setPlan(r.plan, 'live');
                toast(r.summary);
                return;
            }
            if (!s.conflict || attempt > 0) { toast(`Plan not changed: ${s.msg}`); return; }
            const live = await fetchLivePlan();
            if (!live?.sha) { toast('Plan not changed: could not re-read it'); return; }
            planSha = live.sha;
            setPlan(live.plan, 'live');
        }
    } finally {
        planSaving = false;
        queueRender();
    }
}

// ---------- app updates (#13, Updater.kt) ----------
// One check at launch. A newer build shows on Setup before the first stroke
// and OK installs it; Android asks before it replaces the app. Once an
// install fails or is cancelled the offer goes away until the next launch.
let update = null;               // { state: 'available' | 'working' | 'permission', version }
window.ergtvUpdate = (state, version, msg) => {
    slog(`update ${state} ${version} ${msg}`);
    update = state === 'failed' ? null : { state, version };
    if (msg) toast(msg);
    queueRender();
};
const updateOffered = () => !!update && update.state !== 'working' && !tracker.pieces.length && !session.finishedAt;

// ---------- live state ----------
let monitor = null;
let state = {};
const tracker = new SplitTracker();
// Keep a finished workout on the board until its file is saved, even if the
// PM5 goes back to its menu; a new workout programmed meanwhile saves it now.
tracker.beforeReset = () => { if (session.finishedAt && !session.saved) { slog('save now: workout cleared before RPE'); saveSession(); } };
// Session/UI transitions for the TV log (adb logcat -s ErgTV), so lost-RPE
// and lost-row bugs can be traced: one "[ergtv] ui …" line per transition.
function slog(msg) { console.info(`[ergtv] ui ${msg} | state=${state.workoutState ?? ''} gen=${tracker.generation ?? 0} rpe=${session?.rpe ?? ''} saved=${typeof session?.saved === 'object' && session?.saved ? (session.saved.ok ? 'ok' : 'fail') : session?.saved ?? ''}`); }
tracker.onLog = slog;
// The PM5 doesn't say its split length until the first split ends, so the
// first time a programme is rowed the board guesses, then re-cuts to the
// PM5's splits. Remember them per programme so next time matches from the start.
tracker.knownSplits = saved.pm5Splits && typeof saved.pm5Splits === 'object' ? { ...saved.pm5Splits } : {};
tracker.onLearnSplit = (key, size, was) => {
    persist();
    if (size !== was) toast(`Splits from the PM5: ${key.startsWith('time') ? tvLogic.formatClock(size) : `${size}m`} each`);
};
let renderQueued = false;

const resetSession = () => { state = {}; tracker.reset(); session = newSession(); clearTimeout(saveTimer); saveTimer = null; queueRender(); };

// ---------- end-of-workout session file (#11) ----------
// Once the PM5 says the workout is over, the summary screen asks for an RPE
// (1-10, remote or keyboard). OK saves it; doing nothing saves with rpe null
// after RPE_WAIT. Either way the save waits at least SAVE_DELAY after the
// finish, so the PM5's final interval figures have arrived. The Android app
// writes the file to the TV and uploads it to the repo's workout-logs branch.
const SAVE_DELAY = 5000;
const RPE_WAIT = 120000;
const newSession = () => ({ startedAt: null, finishedAt: null, rpe: null, rpeDone: false, saved: null, gen: tracker.generation ?? 0, strokes: new StrokeLog() });
let session = newSession();     // saved: null | 'saving' | { ok, msg, name }
let saveTimer = null;
let rpeTicker = null;

function noteSession() {
    // The tracker cleared a finished workout (its file is already saving).
    if (session.gen !== (tracker.generation ?? 0)) { slog('session reset: tracker cleared'); session = newSession(); clearTimeout(saveTimer); saveTimer = null; }
    if (!session.startedAt && tracker.pieces.length) session.startedAt = new Date().toISOString();
    if (tracker.finished && !session.finishedAt && tracker.pieces.some(p => p.splits.length)) {
        session.finishedAt = Date.now();
        finishTab = null;
        slog(`finished: RPE prompt up; strokes=${session.strokes.strokeCount} curves=${session.strokes.curves} order: ${session.strokes.trace.join(', ')}`);
        scheduleSave(RPE_WAIT);
        saveDraft();
        clearInterval(rpeTicker);
        rpeTicker = setInterval(() => { if (session.saved) clearInterval(rpeTicker); queueRender(); }, 1000);
    }
    if (!tracker.pieces.length && session.startedAt) { slog('session reset: no pieces'); session = newSession(); clearTimeout(saveTimer); saveTimer = null; }
    const hold = !!session.finishedAt && (!session.saved || session.saved === 'saving');
    if (hold !== !!tracker.hold) slog(`hold ${hold ? 'on' : 'off'}`);
    tracker.hold = hold;
}

// The session file with rpe null, kept on the TV in case the app is closed
// before an RPE is entered; the Android app uploads it then.
let draftTimer = null;
function saveDraft() {
    clearTimeout(draftTimer);
    draftTimer = setTimeout(() => {
        if (session.saved || !window.PM5Android?.saveDraft || !tracker.pieces.length) return;
        const summary = buildSummary(null);
        try { window.PM5Android.saveDraft(summaryLogic.fileName(summary), JSON.stringify(summary)); } catch { /* old app */ }
    }, SAVE_DELAY);
}

function buildSummary(rpe) {
    let appVersion = null;
    try { appVersion = window.PM5Android?.appVersion() ?? null; } catch { /* old app */ }
    return summaryLogic.build(tracker, target(), {
        startedAt: session.startedAt, endedAt: new Date().toISOString(),
        date: todayKey(), planSource, appVersion, rpe,
        strokes: session.strokes.toJSON(),
    });
}

function scheduleSave(after) {
    clearTimeout(saveTimer);
    const wait = Math.max(after, SAVE_DELAY) - (Date.now() - session.finishedAt);
    saveTimer = setTimeout(saveSession, Math.max(0, wait));
}

// OK on the summary screen: save now (or as soon as SAVE_DELAY allows).
function confirmRpe() {
    slog('RPE confirmed');
    session.rpeDone = true;
    scheduleSave(0);
    queueRender();
}

function saveSession() {
    saveTimer = null;
    if (session.saved) return;
    const summary = buildSummary(session.rpe);
    lastSaved = summary;
    const name = summaryLogic.fileName(summary);
    console.info(`[ergtv] session file ${name} rpe=${session.rpe ?? 'skipped'}`);
    if (window.PM5Android?.saveWorkout) {
        session.saved = 'saving';
        window.PM5Android.saveWorkout(name, JSON.stringify(summary));
    } else {
        session.saved = { ok: false, msg: 'not saved (desktop browser)', name };
        window.pm5tvLastSession = summary;
    }
    queueRender();
}

window.ergtvSaved = (name, ok, msg) => {
    console.info(`[ergtv] ui save result ${name} ok=${ok} ${msg ?? ''}`);
    if (session.saved !== 'saving') return;     // a newer session is up
    session.saved = { ok, msg, name };
    tracker.hold = false;
    queueRender();
};

// Diagnostics for the TV log (adb logcat -s ErgTV): one line whenever the
// PM5's workout state, interval counter, duration or programme changes,
// and a packet-rate line every 10s while connected. Answers issue #8.
const diag = {
    keys: ['workoutState', 'intervalCount', 'workoutDuration', 'workoutDurationType', 'workoutType'],
    seen: {}, n: 0, since: Date.now(),
    note(d) {
        if (d.workoutState !== undefined) this.n++;          // general-status packets
        const changed = this.keys.filter(k => d[k] !== undefined && d[k] !== this.seen[k]);
        if (changed.length) {
            for (const k of changed) this.seen[k] = d[k];
            console.info(`[ergtv] ${changed.map(k => `${k}=${d[k]}`).join(' ')} | t=${d.elapsedTime ?? ''} d=${d.distance ?? ''} rest=${state.restTime ?? ''}`);
        }
        if (d.splitIntervalTime !== undefined) {
            console.info(`[ergtv] pm5 split #${d.splitIntervalNumber ?? ''} time=${Math.round(d.splitIntervalTime * 10) / 10} dist=${d.splitIntervalDistance ?? ''} pace=${d.splitIntervalAveragePace ?? ''}`);
        }
        const dt = Date.now() - this.since;
        if (dt >= 10000) {
            console.info(`[ergtv] status ${(this.n * 1000 / dt).toFixed(1)}/s state=${state.workoutState} rest=${state.restTime ?? ''} d=${state.distance ?? ''}`);
            this.n = 0; this.since = Date.now();
        }
    },
};

const onData = (event) => {
    const d = event.data || {};
    Object.assign(state, d);
    diag.note(d);
    tracker.update(d);
    noteSession();
    if (!session.saved && tracker.pieces.length) {
        session.strokes.feed(d, Date.now(), { piece: tracker.pieces.length, resting: tvLogic.isRest(state.workoutState), finished: tracker.finished });
    }
    queueRender();
};

const queueRender = () => {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => { renderQueued = false; render(); });
};

// ---------- helpers ----------
const setText = (node, text) => { if (node.textContent !== text) node.textContent = text; };
const fmtDelta = (d) => (d > 0 ? '+' : d < 0 ? '−' : '±') + Math.abs(d).toFixed(1);
const markText = (chunk, mark) => chunk.kind === 'time' ? tvLogic.formatClock(mark) : `${mark}m`;

const statusFor = (pace, t) => {
    const r = tvLogic.paceStatus(pace, t.fast, t.slow);
    if (r.status !== 'none' && Math.abs(r.delta) < 0.05) return { ...r, status: 'on', delta: 0 };  // shows as ±0.0 otherwise
    return r.status === 'slow' && r.delta > 2 ? { ...r, status: 'way-slow' } : r;
};

const vsTargetCell = (pace, t) => {
    const r = statusFor(pace, t);
    if (r.status === 'none') return { text: '', status: 'none' };
    return { text: r.status === 'on' ? 'on' : fmtDelta(r.delta), status: r.status };
};

const vsLastCell = (delta) => {
    if (delta === null || !Number.isFinite(delta)) return { text: '', dir: '' };
    const dir = Math.abs(delta) < 0.25 ? 'same' : delta < 0 ? 'better' : 'worse';
    return { text: fmtDelta(delta), dir };
};

// The session the PM5's workout looks like, when Setup is on another one
// (#6). Only before the first stroke. A type picked on the remote is only
// questioned when the PM5 is set to the plan's own piece, so a forgotten pick
// can't hide the plan. Setup offers it; → takes it.
function suggestion() {
    if (tracker.pieces.length || tracker.finished) return null;
    const chunk = armedChunk();
    const type = tracker.program.workoutType;
    // Mixed intervals (types 8 and 9, like 1500m + 500m) only show their first
    // piece, which isn't enough to tell what the session is.
    if (!chunk || type === undefined || type === 8 || type === 9) return null;
    const t = target();
    const interval = !SINGLE_PIECE_TYPES.includes(type);
    if (manual?.preset) {
        if (!planDay) return null;
        const s = tvLogic.suggestSession({ chunk, interval, preset: t.preset, days: { [planDayDate]: planDay }, today: todayKey() });
        return s?.date ? s : null;
    }
    return tvLogic.suggestSession({
        chunk, interval,
        preset: t.preset, piece: t.fromPlan ? planDay?.piece : null, days: planDays, today: todayKey(),
    });
}

function takeSuggestion(s) {
    slog(`suggestion taken ${s.preset} ${s.date ?? ''}`);
    if (s.date) { loadPlanDay({ ...(s.date === planDayDate ? planDay : planDays[s.date]), date: s.date }); queueRender(); return; }
    const pick = tvLogic.pickPreset(s.preset, planDay?.preset);
    manual = pick ? { date: todayKey(), preset: pick, shift: 0, boat: null } : null;
    persist();
    toast(tvLogic.PRESETS[s.preset].label);
    queueRender();
}

// ---------- breakdown ----------
// The PM5's programmed piece before the first stroke (on the starting
// block), or null for Just Row / nothing programmed yet.
function armedChunk() {
    if (tracker.pieces.length || tracker.finished || tracker.program.workoutDurationType === undefined) return null;
    const chunk = splitsLogic.chunkFor(tracker.program.workoutDuration, tracker.program.workoutDurationType, tracker.knownSplits);
    return chunk.total > 0 ? chunk : null;
}

function renderBreakdown(t, hasTarget) {
    const armed = armedChunk();
    const piece = tracker.current ?? tracker.pieces[tracker.pieces.length - 1] ?? (armed ? splitsLogic.newPiece(armed) : null);
    const prev = tracker.previousFor(piece);
    const resting = tvLogic.isRest(state.workoutState);
    const finished = tvLogic.isFinished(state.workoutState);
    const rowsEl = $('#bd-rows');

    if (!piece) {
        setText($('#bd-title'), 'Ready');
        setText($('#bd-sub'), t.preset === 'free'
            ? 'PM5 only: set any workout on the PM5 and the splits follow it'
            : 'Start rowing and the splits fill in here');
        rowsEl.replaceChildren();
        setText($('#bd-avg'), '');
        setText($('#bd-pieces'), '');
        return;
    }

    if (tracker.finished) { renderSummary(t, hasTarget); return; }
    setCols(['Split', 'Pace', 'vs target', 'vs last', 'Rate', 'HR']);
    const n = tracker.pieces.indexOf(piece) + 1;
    const { chunk } = piece;
    // A just-row piece (warm-up, cool-down) isn't scored against an
    // interval target; only Zone 2 and Just row targets apply to it.
    if (!(chunk.total > 0) && !['zone2', 'free'].includes(t.preset)) hasTarget = false;
    const lengthText = chunk.total > 0
        ? (chunk.kind === 'time' ? tvLogic.formatClock(chunk.total) : `${chunk.total}m`)
        : 'Just row';
    const title = armed && !tracker.pieces.length ? 'Ready' : finished ? 'Workout done' : resting ? `Piece ${n} done` : `Piece ${n}`;
    setText($('#bd-title'), title);
    const restText = tracker.restSeconds ? ` · ${tvLogic.formatClock(tracker.restSeconds)} rest` : '';
    const scoring = hasTarget ? '' : chunk.total > 0 ? '' : ' · not scored';
    const go = armed && !tracker.pieces.length ? ' · start rowing' : '';
    // New programme: the split length is only a guess until the PM5 reports
    // its first split, so show one running row instead of rows that would
    // jump. Remembered programmes skip this.
    if (tracker.splitPending(piece)) {
        setText($('#bd-sub'), `PM5: ${lengthText}${restText} · splits come from the PM5${scoring}${go}`);
        rowsEl.style.setProperty('--rows', '4');
        const live = !resting && !finished && piece === tracker.current;
        const a = piece.origin, b = piece.last;
        const pace = a && b && b.d - a.d > 5 ? 500 * (b.t - a.t) / (b.d - a.d) : NaN;
        const row = document.createElement('div');
        row.className = live ? 'row current' : 'row';
        const cells = [['mark', 'So far'], ['pace', Number.isFinite(pace) ? tvLogic.formatPace(pace) : ''], ['vs', ''], ['vs', ''],
            ['rate', live && state.strokeRate > 0 ? String(state.strokeRate) : ''],
            ['hr', live && tvLogic.hrZone(state.heartRate, hrBounds) ? String(state.heartRate) : '']];
        const spans = cells.map(([c, text]) => { const sp = document.createElement('span'); sp.className = c; sp.textContent = text; return sp; });
        if (hasTarget && Number.isFinite(pace)) {
            const vt = vsTargetCell(pace, t);
            spans[1].dataset.status = vt.status;
            spans[2].textContent = vt.text;
            spans[2].dataset.status = vt.status;
        }
        row.append(...spans);
        rowsEl.replaceChildren(row);
        setText($('#bd-avg'), '');
        setText($('#bd-pieces'), '');
        return;
    }
    setText($('#bd-sub'), `PM5: ${lengthText}${restText} · ${chunk.kind === 'time' ? tvLogic.formatClock(chunk.size) : chunk.size + 'm'} splits${scoring}${go}`);

    const rows = splitsLogic.rowCount(piece);
    rowsEl.style.setProperty('--rows', String(Math.max(rows, 4)));

    const live = !resting && !finished && piece === tracker.current;
    const curIdx = piece.splits.length;          // index of the chunk in progress
    const frag = [];
    for (let i = 0; i < rows; i++) {
        const sp = piece.splits[i];
        const prevSp = prev?.splits?.[i];
        let cls = 'row', pace = NaN, rate, hr, ghost = false, progress = 0;
        if (sp) {
            pace = sp.pace; rate = sp.rate; hr = sp.hr;
        } else if (i === curIdx && live) {
            cls += ' current';
            pace = splitsLogic.currentPace(piece);
            progress = splitsLogic.currentProgress(piece);
            rate = state.strokeRate; hr = tvLogic.hrZone(state.heartRate, hrBounds) ? state.heartRate : undefined;
        } else {
            cls += ' future';
            ghost = true;
            pace = prevSp?.pace ?? NaN;
        }

        const row = document.createElement('div');
        row.className = cls;
        if (progress) {
            const pct = (progress * 100).toFixed(1);
            row.style.background = `linear-gradient(90deg, rgba(255,255,255,.12) ${pct}%, rgba(255,255,255,.04) ${pct}%)`;
        }
        const mark = (i + 1) * chunk.size;
        const cells = [
            ['mark', markText(chunk, chunk.total > 0 ? Math.min(mark, chunk.total) : mark)],
            ['pace', Number.isFinite(pace) ? tvLogic.formatPace(pace) : ''],
            ['vs', ''], ['vs', ''], ['rate', rate > 0 ? String(rate) : ''], ['hr', hr > 0 ? String(hr) : ''],
        ];
        const spans = cells.map(([c, text]) => {
            const s = document.createElement('span');
            s.className = c;
            s.textContent = text;
            return s;
        });
        if (!ghost && Number.isFinite(pace)) {
            if (hasTarget) {
                const vt = vsTargetCell(pace, t);
                spans[1].dataset.status = vt.status;
                spans[2].textContent = vt.text;
                spans[2].dataset.status = vt.status;
            }
            const vl = vsLastCell(prevSp && Number.isFinite(prevSp.pace) ? pace - prevSp.pace : null);
            spans[3].textContent = vl.text;
            spans[3].dataset.dir = vl.dir;
        } else if (ghost && Number.isFinite(pace)) {
            spans[3].textContent = 'last';
        }
        row.append(...spans);
        frag.push(row);
    }
    rowsEl.replaceChildren(...frag);

    // Footer: average so far, vs target and vs the last piece
    const avg = piece.done && piece.pm5Avg > 0 ? piece.pm5Avg : splitsLogic.average(piece);
    const foot = [];
    if (Number.isFinite(avg)) {
        foot.push(`Avg ${tvLogic.formatPace(avg)}`);
        if (hasTarget) {
            const r = statusFor(avg, t);
            foot.push(r.status === 'on' ? 'on target' : `${fmtDelta(r.delta)}s vs target`);
        }
        if (prev) {
            const k = piece.splits.length;
            const prevAvg = splitsLogic.average({ ...prev, splits: prev.splits.slice(0, k) });
            if (Number.isFinite(prevAvg)) foot.push(`${fmtDelta(avg - prevAvg)}s vs last piece`);
        }
    }
    setText($('#bd-avg'), foot.join('  ·  '));

    const done = tracker.pieces.filter(p => p.splits.length && (p !== tracker.current || resting || finished));
    setText($('#bd-pieces'), done.length > 1 || (done.length && piece !== done[done.length - 1])
        ? done.map((p, i) => `P${i + 1} ${tvLogic.formatPace(p.pm5Avg > 0 ? p.pm5Avg : splitsLogic.average(p))}`).join('  ')
        : '');
}

const setCols = (names) => {
    const spans = document.querySelectorAll('.bd-cols span');
    names.forEach((txt, i) => { if (spans[i]) setText(spans[i], txt); });
};

// Whole-workout view once the PM5 says it's done: one row per piece.
function renderSummary(t, hasTarget) {
    const pieces = tracker.pieces.filter(p => p.splits.length);
    const rowsEl = $('#bd-rows');
    setText($('#bd-title'), 'Workout done');
    setCols(['Piece', 'Avg', 'vs target', 'Spread', 'Rate', 'HR']);
    const sums = pieces.map((p, i) => summaryLogic.piece(p, i + 1));
    const totalD = sums.reduce((a, p) => a + p.distance, 0);
    const totalT = sums.reduce((a, p) => a + p.time, 0);
    setText($('#bd-sub'), `${pieces.length} piece${pieces.length === 1 ? '' : 's'} · ${totalD.toLocaleString()}m in ${tvLogic.formatClock(totalT)}`);
    rowsEl.style.setProperty('--rows', String(Math.max(sums.length, 6)));
    rowsEl.replaceChildren(...sums.map(p => {
        const row = document.createElement('div');
        row.className = 'row';
        const len = p.kind === 'time' ? tvLogic.formatClock(p.total) : p.kind === 'distance' ? `${p.total}m` : `${p.distance}m`;
        const cells = [
            ['mark', `P${p.n} ${len}`],
            ['pace', Number.isFinite(p.avgPace) ? tvLogic.formatPace(p.avgPace) : ''],
            ['vs', ''],
            ['vs', p.spread !== null ? `${p.spread.toFixed(1)}s` : ''],
            ['rate', p.rate ? String(p.rate) : ''],
            ['hr', p.hr ? String(p.hr) : ''],
        ];
        const spans = cells.map(([c, text]) => { const s = document.createElement('span'); s.className = c; s.textContent = text; return s; });
        if (hasTarget && p.kind !== 'just-row' && Number.isFinite(p.avgPace)) {
            const vt = vsTargetCell(p.avgPace, t);
            spans[1].dataset.status = vt.status;
            spans[2].textContent = vt.text;
            spans[2].dataset.status = vt.status;
        }
        row.append(...spans);
        return row;
    }));
    const avg = totalD > 0 ? (totalT * 500) / totalD : NaN;
    const avgs = sums.map(p => p.avgPace).filter(Number.isFinite);
    const foot = [];
    if (Number.isFinite(avg)) foot.push(`Avg ${tvLogic.formatPace(avg)}`);
    if (avgs.length > 1) foot.push(`spread ${(Math.max(...avgs) - Math.min(...avgs)).toFixed(1)}s`);
    setText($('#bd-avg'), foot.join('  ·  '));
    const sv = session.saved;
    const rpeTxt = session.rpe ? `RPE ${session.rpe} · ` : '';
    setText($('#bd-pieces'), !sv ? (session.rpeDone ? 'Saving to Erg TV log…' : '')
        : sv === 'saving' ? `${rpeTxt}Saving to Erg TV log…`
        : sv.ok ? `${rpeTxt}Saved to Erg TV log ✓ · not sent to Concept2 Logbook` : `${rpeTxt}Not in Erg TV log yet: ${sv.msg}`);
}

// RPE picker on the Finish page: asks until the session file is saved,
// then shows what was saved.
const rpeAsking = () => tracker.finished && !!session.finishedAt && !session.saved && !session.rpeDone;

function renderRpe(view) {
    const el = $('#rpe');
    el.hidden = !view;
    if (!view) return;
    const boxes = $('#rpe-scale');
    if (boxes.children.length !== 10) {
        boxes.replaceChildren(...Array.from({ length: 10 }, (_, i) => {
            const b = document.createElement('span'); b.textContent = String(i + 1); return b;
        }));
    }
    const rpe = view.rpe;
    [...boxes.children].forEach((b, i) => b.classList.toggle('on', rpe === i + 1));
    el.dataset.state = view.asking ? 'asking' : 'saved';
    if (view.asking) {
        setText($('#rpe-title'), 'How hard was that?');
        setText($('#rpe-word'), rpe ? `${rpe} · ${summaryLogic.rpeWord(rpe)}` : '');
        const left = Math.max(0, Math.ceil((RPE_WAIT - (Date.now() - session.finishedAt)) / 1000));
        setText($('#rpe-hint'), rpe
            ? `OK save · nothing on the PM5 clears this · saves anyway in ${tvLogic.formatClock(left)}`
            : `← → or 1–0 pick · OK skip · saves without it in ${tvLogic.formatClock(left)}`);
    } else {
        setText($('#rpe-title'), rpe ? `RPE ${rpe} saved` : view.saving ? 'Saving…' : 'No RPE');
        setText($('#rpe-word'), rpe ? summaryLogic.rpeWord(rpe) : '');
        setText($('#rpe-hint'), view.saved?.ok ? '← → today vs last time · Back opens the pages · rowing again starts a new session' : 'Back opens the pages · rowing again starts a new session');
    }
}

// ---------- rest coaching cards (#10) ----------
const coach = { page: 0, dismissed: false, shown: false };

// ---------- PM5-only mode: Concept2 workout ideas before the first stroke ----------
let wodBucket = 1;    // index into wodLogic.BUCKETS
// Only until a workout is set on the PM5: then the board shows its splits.
const showingWods = (t) => t.preset === 'free' && !tracker.pieces.length && !tracker.finished && !armedChunk();

function renderWods(t) {
    const el = $('#wods');
    el.hidden = !showingWods(t);
    if (el.hidden) return;
    const max = wodLogic.BUCKETS[wodBucket];
    setText($('#wods-title'), `Under ${max} min`);
    setText($('#wods-page'), wodLogic.BUCKETS.map((b, i) => i === wodBucket ? `[${b}]` : String(b)).join('  '));
    $('#wods-list').replaceChildren(...wodLogic.inBucket(max).map(w => {
        const li = document.createElement('li');
        const head = document.createElement('div'); head.className = 'wod-head';
        const name = document.createElement('span'); name.textContent = w.name;
        const mins = document.createElement('span'); mins.className = 'wod-min'; mins.textContent = `~${w.min} min`;
        head.append(name, mins);
        const setup = document.createElement('div'); setup.className = 'wod-pm5';
        setup.textContent = `PM5: ${w.pm5}`;
        const how = document.createElement('div'); how.className = 'wod-how';
        how.textContent = `${w.how}${w.cut ? ' (shortened)' : ''}`;
        li.append(head, setup, how);
        return li;
    }));
}

function renderCoach(t) {
    const resting = tvLogic.isRest(state.workoutState) && !tracker.finished;
    if (!resting) { coach.dismissed = false; coach.page = 0; }
    const show = coachLogic.visible({ resting, restSeconds: tracker.restSeconds, restLeft: state.restTime, dismissed: coach.dismissed });
    coach.shown = show;
    const box = $('#coach');
    box.hidden = !show;
    if (!show) return;
    const last = tracker.pieces[tracker.pieces.length - 1] ?? null;
    const cards = coachLogic.cards({ piece: last, target: t, notes: planDay?.notes ?? [], fmt: tvLogic.formatPace });
    coach.page = ((coach.page % cards.length) + cards.length) % cards.length;
    const card = cards[coach.page];
    setText($('#coach-title'), card.title);
    setText($('#coach-page'), `${coach.page + 1} / ${cards.length}`);
    const ul = $('#coach-lines');
    const html = card.lines.map(l => `<li>${l.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c])}</li>`).join('');
    if (ul.innerHTML !== html) ul.innerHTML = html;
}

// ---------- live strip ----------
function renderLive(t, hasTarget) {
    const s = state;
    const finished = tracker.finished;
    const resting = tvLogic.isRest(s.workoutState) || finished;
    const splitTile = $('.live-tile.split');

    if (finished) {
        const done = tracker.pieces.filter(p => p.splits.length).map((p, i) => summaryLogic.piece(p, i + 1));
        const dist = done.reduce((a, p) => a + p.distance, 0), time = done.reduce((a, p) => a + p.time, 0);
        splitTile.dataset.status = 'none';
        setText($('#split-label'), 'Workout avg');
        setText($('#pace'), dist > 0 ? tvLogic.formatPace((time * 500) / dist) : '-:--.-');
        setText($('#pace-delta'), dist > 0 ? `${dist.toLocaleString()}m in ${tvLogic.formatClock(time)}` : '');
    } else if (resting) {
        splitTile.dataset.status = 'rest';
        setText($('#split-label'), 'Rest');
        setText($('#pace'), tvLogic.formatClock(s.restTime));
        setText($('#pace-delta'), hasTarget ? `Next at ${tvLogic.formatPace(t.fast)}–${tvLogic.formatPace(t.slow)}` : '');
    } else {
        const pace = s.currentPace ?? s.pace;
        const r = statusFor(pace, t);
        splitTile.dataset.status = r.status;
        setText($('#split-label'), 'Split now');
        setText($('#pace'), tvLogic.formatPace(pace));
        setText($('#pace-delta'), !hasTarget || r.status === 'none' ? ''
            : r.status === 'on' ? 'On target' : `${fmtDelta(r.delta)}s vs target`);
    }

    const rate = s.strokeRate ?? s.cadence;
    $('.live-tile.rate').dataset.status = resting ? 'none' : tvLogic.rateStatus(rate, t.rateLo, t.rateHi);
    setText($('#rate'), !resting && rate > 0 ? String(rate) : '--');
    setText($('#rate-target'), Number.isFinite(t.rateLo) ? `${t.rateLo}–${t.rateHi}` : '');

    const zone = tvLogic.hrZone(s.heartRate, hrBounds);
    // On a Zone 2 day HR just over the zone still reads as Zone 2, until it
    // has been over the soft edge for 2 minutes.
    const easy = t.preset === 'zone2' && zone > 2 && !resting;
    const high = easy && zone2Logic.high(session.strokes.entries, hrSoft());
    $('.live-tile.hr').dataset.zone = String(easy && !high ? 2 : zone);
    setText($('#hr'), zone ? String(s.heartRate) : '--');
    setText($('#hr-zone'), !zone ? 'No strap' : high ? 'Ease off' : easy ? 'Zone 2' : `Zone ${zone}`);

    const left = resting ? null : tvLogic.remaining(s);
    const lastPiece = tracker.pieces[tracker.pieces.length - 1];
    if (finished) {
        const total = tracker.pieces.filter(p => p.splits.length).reduce((a, p, i) => a + summaryLogic.piece(p, i + 1).distance, 0);
        setText($('#togo-label'), 'Total work');
        setText($('#togo'), `${total.toLocaleString()}m`);
    } else if (resting && lastPiece?.last) {
        // the PM5 counts rest metres from the flywheel spinning down; show
        // the piece just rowed instead
        const p = lastPiece;
        const meters = p.chunk.kind === 'distance' && p.chunk.total > 0 ? p.chunk.total : Math.floor(p.last.d - p.origin.d);
        setText($('#togo-label'), `Piece ${tracker.pieces.length}`);
        setText($('#togo'), `${meters.toLocaleString()}m`);
    } else if (left?.kind === 'distance') {
        setText($('#togo-label'), 'Meters to go');
        setText($('#togo'), Math.ceil(left.value).toLocaleString());
    } else if (left?.kind === 'time') {
        setText($('#togo-label'), 'Time to go');
        setText($('#togo'), tvLogic.formatClock(Math.ceil(left.value)));
    } else {
        setText($('#togo-label'), 'Meters');
        setText($('#togo'), Number.isFinite(s.distance) ? Math.floor(s.distance).toLocaleString() : '0');
    }

    const gap = Number.isFinite(t.boat) && !resting && !finished ? tvLogic.boatGap(s.distance, s.elapsedTime, t.boat) : null;
    $('#boat').hidden = gap === null;
    if (gap !== null) {
        $('#boat-you').style.left = `${(tvLogic.stripPos(gap) * 100).toFixed(1)}%`;
        $('#boat-you').dataset.side = Math.round(gap) > 0 ? 'ahead' : Math.round(gap) < 0 ? 'behind' : 'level';
        setText($('#boat-text'), tvLogic.boatGapText(gap, t.boat));
    }
}

function render() {
    const t = target();
    const hasTarget = Number.isFinite(t.fast) && Number.isFinite(t.slow);
    const src = t.fromPlan ? (planSource === 'live' ? 'Plan' : 'Plan (saved copy)') : manual?.preset ? 'Remote' : 'Default';
    setText($('#target-label'), `${src}: ${t.label ?? ''}` + (t.shift ? ` (${t.shift > 0 ? '+' : '−'}${Math.abs(t.shift).toFixed(1)}s)` : '')
        + (Number.isFinite(t.boat) && !t.boatOnly ? ` · boat ${tvLogic.formatPace(t.boat)}` : ''));
    const piece = tracker.current ?? tracker.pieces[tracker.pieces.length - 1];
    const chunk = piece?.chunk ?? (tracker.program.workoutDurationType !== undefined
        ? splitsLogic.chunkFor(tracker.program.workoutDuration, tracker.program.workoutDurationType, tracker.knownSplits) : null);
    const diff = t.fromPlan ? tvLogic.planMismatch(planDay?.piece, chunk, tracker.restSeconds) : [];
    const warn = $('#plan-warn');
    warn.hidden = !diff.length;
    setText(warn, diff.length ? `Doesn't match the plan: ${diff.join(' · ')}` : '');
    renderTargetText(t, hasTarget);
    nav = navLogic.follow(nav, phaseNow());
    if (keyTest && phaseNow() !== 'setup') closeKeyTest();      // rowing started
    if (menu && (navLogic.locked(phaseNow()) || nav.page !== menuPage)) closeMenu();
    renderStrip();
    for (const pg of navLogic.PAGES) $(`#${pageEl[pg]}`).hidden = nav.page !== pg;
    if (nav.page !== shownPage) { if (nav.page === 'log' || nav.page === 'plan') lpRecent(true); shownPage = nav.page; }
    if (nav.page === 'race') {
        renderBreakdown(t, hasTarget);
        renderLive(t, hasTarget);
        renderCoach(t);
        renderZone2(t, chunk);
    } else if (nav.page === 'setup') {
        renderSetup(t, hasTarget, chunk, diff);
        renderWods(t);
    } else if (nav.page === 'log') {
        renderLog();
    } else if (nav.page === 'plan') {
        renderPlan();
    } else {
        renderFinish();
    }
}

// ---------- Zone 2 views (zone2.js) ----------
// Kyle, Dec 15 2026: long Zone 2 rows get Channel, Bullseye and Rhythm
// views, switched with ← →. Only Zone 2 and PM5 only (Just Row) unlock them;
// every other session type always shows the numbers.
let z2View = zone2Logic.VIEWS.includes(saved.z2View) ? saved.z2View : 'numbers';
let z2Best = saved.z2Best && typeof saved.z2Best === 'object' ? { ...saved.z2Best } : {};   // { bullseye, rhythm } records
let z2RecordAtStart = null;       // the records before this session (shown as "Zone 2 record")
const z2Cache = { key: null, be: null, rh: null };

function z2Scores(t) {
    const entries = session.strokes.entries;
    const soft = hrSoft();
    const key = `${session.gen}:${entries.length}:${t.preset}:${t.boat}:${soft}`;
    if (z2Cache.key !== key) {
        const fixed = zone2Logic.target(t, []);
        const targetFor = fixed.auto || !Number.isFinite(fixed.rate) ? (st) => zone2Logic.target(t, st) : fixed;
        z2Cache.key = key;
        z2Cache.be = zone2Logic.bullseye(entries, soft, targetFor);
        z2Cache.be.target = typeof targetFor === 'function' ? targetFor(zone2Logic.strokes(entries)) : fixed;
        z2Cache.rh = zone2Logic.rhythm(entries, soft);
        if (!z2RecordAtStart || z2RecordAtStart.gen !== session.gen) z2RecordAtStart = { gen: session.gen, ...z2Best };
        const r = zone2Logic.records(z2Best, { bullseye: z2Cache.be.best, rhythm: z2Cache.rh.best });
        if (r.changed) { z2Best = r.records; saved.z2Best = z2Best; persist(); }
    }
    return { be: z2Cache.be, rh: z2Cache.rh };
}

function renderZone2(t, chunk) {
    const view = zone2Logic.shown(z2View, t.preset);
    const board = $('#board');
    if (board.dataset.view !== view) board.dataset.view = view;
    const box = $('#z2');
    box.hidden = view === 'numbers';
    if (view === 'numbers') return;
    box.dataset.view = view;
    for (const tab of box.querySelectorAll('.z2-tabs span')) tab.classList.toggle('on', tab.dataset.v === view);

    const s = state;
    const band = hrZone2();
    const resting = tvLogic.isRest(s.workoutState) || tracker.finished;
    setText($('#z2-pace'), tvLogic.formatPace(s.currentPace ?? s.pace));
    // A near-stopped pace (10:00.0 and slower) needs the unit's room.
    $('#z2-pace').nextElementSibling.hidden = (s.currentPace ?? s.pace) >= 600;
    setText($('#z2-pace-sub'), Number.isFinite(t.boat) ? `boat ${tvLogic.formatPace(t.boat)}` : '');
    const rate = s.strokeRate ?? s.cadence;
    $('.z2-strip .rate').dataset.status = resting ? 'none' : tvLogic.rateStatus(rate, t.rateLo, t.rateHi);
    setText($('#z2-rate'), !resting && rate > 0 ? String(rate) : '--');
    setText($('#z2-rate-sub'), Number.isFinite(t.rateLo) ? `target ${t.rateLo}–${t.rateHi}` : '');

    // High HR only ever shows here (Kyle, Dec 24 2026): nothing pops up over
    // the game or recolours it; the streak just goes grey while it's held.
    // Until HR has been over the soft edge for 2 minutes it reads as Zone 2.
    const zone = tvLogic.hrZone(s.heartRate, hrBounds);
    const over = zone && !resting && zone2Logic.high(session.strokes.entries, hrSoft());
    const hrTile = $('.z2-strip .hr');
    hrTile.dataset.zone = String(over ? Math.max(3, zone) : Math.min(2, zone));
    hrTile.toggleAttribute('data-over', !!over);
    box.toggleAttribute('data-over', !!over);
    setText($('#z2-hr'), zone ? String(s.heartRate) : '--');
    setText($('#z2-hr-sub'), over ? `over ${hrSoft()} · ease off` : `Zone 2 · ${band.join('–')}`);

    const secs = s.elapsedTime ?? 0, metres = Number.isFinite(s.distance) ? s.distance : 0;
    const p = zone2Logic.progress(chunk, secs, metres);
    const fmtM = (m) => Math.floor(m).toLocaleString();
    setText($('#z2-time'), tvLogic.formatClock(Math.floor(secs)));
    setText($('#z2-dist'), fmtM(metres));
    const goal = p.kind === 'time' ? `of ${tvLogic.formatClock(p.total)}` : p.kind === 'distance' ? `of ${fmtM(p.total)}` : '';
    const ends = p.finish === null || resting ? '' : `on pace for ${p.kind === 'time' ? fmtM(p.finish) : tvLogic.formatClock(Math.round(p.finish))}`;
    setText($('#z2-time-sub'), p.kind === 'time' ? goal : ends);
    setText($('#z2-dist-sub'), p.kind === 'time' ? ends : goal);
    $('#z2-time-bar').style.width = p.kind === 'time' ? `${p.done * 100}%` : '0';
    $('#z2-dist-bar').style.width = p.kind === 'distance' ? `${p.done * 100}%` : '0';

    if (view === 'channel') renderChannel(band);
    else if (view === 'bullseye') renderBullseye(t, over);
    else renderRhythm(t, over);
}

const fmtMinSec = (secs) => tvLogic.formatClock(Math.max(0, Math.floor(secs)));

function renderChannel(band) {
    const [lo, hi] = band, soft = hrSoft();
    const t0 = session.strokes._t0;
    const live = t0 !== null && !tracker.finished && !session.finishedAt;
    const ch = zone2Logic.channel(session.strokes.entries, [lo, soft], live ? (Date.now() - t0) / 1000 : undefined);
    const last = ch.pts[ch.pts.length - 1];
    const now = live ? (Date.now() - t0) / 1000 : (last?.at ?? 0);

    setText($('#ch-streak'), ch.warmup ? '—' : fmtMinSec(ch.streakSecs));
    setText($('#ch-gates'), ch.warmup ? `Scoring starts in ${fmtMinSec(ch.warmupLeft)}` : `${ch.streakGates} clean gate${ch.streakGates === 1 ? '' : 's'} in a row`);
    setText($('#ch-pct'), ch.pct === null ? '—' : `${ch.pct}%`);
    setText($('#ch-bumps'), String(ch.bumps.length));
    $('#ch-note').innerHTML = `Hold the boat and stay between the banks, <b>${lo}–${soft}</b>. Every minute is a gate: it scores when that minute's average HR is inside. The first 8 minutes are warm-up and don't count.`;

    const svg = $('#ch-svg');
    const { W, H } = svgSize(svg);
    svg.replaceChildren();
    const pad = { l: 64, r: 18, t: 34, b: 36 };
    const span = 20 * 60, ahead = 3 * 60;
    const x1 = Math.max(span - ahead, now + ahead), x0 = x1 - span;
    const yLo = lo - 14, yHi = hi + 14;
    const X = (a) => pad.l + ((a - x0) / span) * (W - pad.l - pad.r);
    const Y = (v) => pad.t + (1 - (Math.min(yHi, Math.max(yLo, v)) - yLo) / (yHi - yLo)) * (H - pad.t - pad.b);
    const W0 = zone2Logic.WARMUP_SECS;
    // banks
    svg.append(svgEl('rect', { x: pad.l, y: Y(hi), width: W - pad.l - pad.r, height: Y(lo) - Y(hi), fill: 'rgba(52,209,127,.16)' }));
    svg.append(svgEl('rect', { x: pad.l, y: Y(soft), width: W - pad.l - pad.r, height: Y(hi) - Y(soft), fill: 'rgba(52,209,127,.07)' }));   // the soft edge
    for (const v of [soft, lo]) {
        svg.append(svgEl('line', { x1: pad.l, x2: W - pad.r, y1: Y(v), y2: Y(v), stroke: '#34d17f', 'stroke-width': 3 }));
        svg.append(svgEl('text', { x: pad.l - 10, y: Y(v) + 8, 'text-anchor': 'end', fill: '#34d17f', 'font-size': 24 }, String(v)));
    }
    // warm-up
    if (x0 < W0) {
        const wx = Math.min(X(W0), W - pad.r);
        svg.append(svgEl('rect', { x: pad.l, y: pad.t, width: Math.max(0, wx - pad.l), height: H - pad.t - pad.b, fill: 'rgba(154,168,192,.10)' }));
        svg.append(svgEl('text', { x: pad.l + 12, y: pad.t + 26, fill: '#9aa8c0', 'font-size': 20, 'letter-spacing': '2' }, 'WARM-UP · NOT SCORED'));
    }
    // gates
    const gates = new Map(ch.gates.map(g => [g.min, g]));
    for (let m = Math.ceil(x0 / 60); m * 60 <= x1; m++) {
        if (m * 60 <= W0) continue;
        const g = gates.get(m);
        const future = m * 60 > now;
        const col = future ? 'rgba(154,168,192,.6)' : g ? (g.ok ? 'rgba(52,209,127,.55)' : '#ff5b5b') : 'rgba(154,168,192,.25)';
        svg.append(svgEl('line', { x1: X(m * 60), x2: X(m * 60), y1: Y(soft) - 16, y2: Y(lo) + 16, stroke: col, 'stroke-width': future ? 3 : 2, 'stroke-dasharray': future ? '8 6' : '' }));
        if (m % 5 === 0) svg.append(svgEl('text', { x: X(m * 60), y: H - 8, 'text-anchor': 'middle', fill: '#9aa8c0', 'font-size': 20 }, `${m}′`));
    }
    // trace
    const pts = ch.pts.filter(p => p.at >= x0 - 10);
    if (pts.length > 1) {
        svg.append(svgEl('polyline', { points: pts.map(p => `${X(p.at).toFixed(1)},${Y(p.hr).toFixed(1)}`).join(' '), fill: 'none', stroke: '#f5f7fa', 'stroke-width': 4, 'stroke-linejoin': 'round' }));
    }
    if (last) {
        const lx = X(last.at), ly = Y(last.hr);
        svg.append(svgEl('circle', { cx: lx, cy: ly, r: 10, fill: last.in ? '#34d17f' : '#f2d13a', stroke: '#061229', 'stroke-width': 3 }));
        svg.append(svgEl('text', { x: lx - 18, y: ly + 42, 'text-anchor': 'end', fill: last.in ? '#f5f7fa' : '#f2d13a', 'font-size': 26, stroke: '#0a1a36', 'stroke-width': 8, 'paint-order': 'stroke' }, `YOU · ${last.hr}`));
    }
}

const HELD = 'held while HR is high';

function renderBullseye(t, over) {
    const { be } = z2Scores(t);
    const rec = z2RecordAtStart?.bullseye ?? 0;
    setText($('#be-streak'), String(be.streak));
    setText($('#be-sub'), over ? HELD : 'strokes inside the 3 ring');
    setText($('#be-best'), String(be.best));
    setText($('#be-record'), String(Math.max(rec, be.best)));
    setText($('#be-score'), be.score.toLocaleString());
    const tg = be.target;
    const what = tg && tg.watts > 0 && Number.isFinite(tg.rate)
        ? `<b>Target: ${tg.watts} W at ${tg.rate} spm</b> (${tg.auto ? 'your last 30 strokes' : `your ${tvLogic.formatPace(tg.pace)} boat`}).`
        : '<b>Target:</b> a few strokes first.';
    $('#be-target').innerHTML = `${what} Every stroke is a dot: up is more power, right is a faster rate. Rings score 5, 3, 2 and 1. A stroke outside the 3 ring ends the streak.`;

    const svg = $('#be-svg');
    svg.replaceChildren();
    const R = 125;   // px per ring unit (radius 2 = 250)
    const fills = ['rgba(154,168,192,.08)', 'rgba(154,168,192,.14)', 'rgba(52,209,127,.18)', 'rgba(52,209,127,.38)'];
    [...zone2Logic.RINGS].reverse().forEach(([r, pts], i) => {
        svg.append(svgEl('circle', { cx: 0, cy: 0, r: r * R, fill: fills[i], stroke: r === 1 ? '#34d17f' : 'rgba(154,168,192,.35)', 'stroke-width': r === 1 ? 3 : 2 }));
        svg.append(svgEl('text', { x: 0, y: -r * R + 26, 'text-anchor': 'middle', fill: '#9aa8c0', 'font-size': 20 }, String(pts)));
    });
    svg.append(svgEl('line', { x1: -270, x2: 270, y1: 0, y2: 0, stroke: 'rgba(154,168,192,.25)', 'stroke-width': 1.5 }));
    svg.append(svgEl('line', { y1: -270, y2: 270, x1: 0, x2: 0, stroke: 'rgba(154,168,192,.25)', 'stroke-width': 1.5 }));
    const lbl = (x, y, text, anchor = 'middle') => svg.append(svgEl('text', { x, y, 'text-anchor': anchor, fill: '#9aa8c0', 'font-size': 18, 'letter-spacing': '2' }, text));
    lbl(0, -278, 'MORE POWER'); lbl(0, 294, 'LESS POWER'); lbl(-326, 6, 'SLOWER', 'start'); lbl(326, 6, 'FASTER', 'end');
    const clamp = (v) => Math.max(-2.1, Math.min(2.1, v));
    be.dots.forEach((d, i) => {
        const lastDot = i === be.dots.length - 1;
        const col = d.keeps ? '#34d17f' : '#ffb020';
        svg.append(svgEl('circle', { cx: clamp(d.x) * R, cy: -clamp(d.y) * R, r: lastDot ? 16 : 9, fill: lastDot ? '#f5f7fa' : col, 'fill-opacity': lastDot ? 1 : 0.35 + 0.6 * (i / be.dots.length), stroke: lastDot ? col : 'none', 'stroke-width': 5 }));
    });
}

const RH_WORDS = { rushed: 'Rushed', slow: 'Slow slide', short: 'Short', long: 'Long', warmup: 'Settling' };
function renderRhythm(t, over) {
    const { rh } = z2Scores(t);
    const rec = z2RecordAtStart?.rhythm ?? 0;
    setText($('#rh-streak'), String(rh.streak));
    setText($('#rh-best'), over ? HELD : `best tonight ${rh.best} · record ${Math.max(rec, rh.best)}`);
    const l = rh.last;
    setText($('#rh-ratio'), l ? `1:${l.ratio.toFixed(1)}` : '—');
    setText($('#rh-drive'), l ? `${l.drive.toFixed(2)}s` : '—');
    setText($('#rh-len'), l ? `${l.len.toFixed(2)} m` : '—');
    $('#rh-note').innerHTML = rh.ref
        ? `Your swing tonight: <b>1:${rh.ref.ratio.toFixed(1)}</b>, <b>${rh.ref.len.toFixed(2)} m</b>. A stroke is smooth when the next catch lands in the green zone and the drive length stays within one step.`
        : 'Row a few strokes: the swing to match is your own last 20.';

    const svg = $('#rh-svg');
    const { W, H } = svgSize(svg);
    svg.replaceChildren();
    const pad = { l: 24, r: 210, t: 10, b: 34 };
    const maxU = 4.2;                       // drive = 1 unit, recovery = ratio units
    const X = (u) => pad.l + (u / maxU) * (W - pad.l - pad.r);
    const rows = 12, rowH = (H - pad.t - pad.b) / rows;
    if (rh.ref) {
        const a = X(1 + rh.ref.ratio - zone2Logic.RATIO_TOL), b = X(1 + rh.ref.ratio + zone2Logic.RATIO_TOL);
        svg.append(svgEl('rect', { x: a, y: pad.t, width: b - a, height: H - pad.t - pad.b, fill: 'rgba(52,209,127,.18)' }));
        svg.append(svgEl('text', { x: (a + b) / 2, y: H - 8, 'text-anchor': 'middle', fill: '#34d17f', 'font-size': 20, 'letter-spacing': '2' }, 'NEXT CATCH'));
    }
    svg.append(svgEl('line', { x1: X(0), x2: X(0), y1: pad.t, y2: H - pad.b, stroke: '#f5f7fa', 'stroke-width': 3 }));
    svg.append(svgEl('text', { x: X(0), y: H - 8, fill: '#9aa8c0', 'font-size': 20, 'letter-spacing': '2' }, 'CATCH'));
    svg.append(svgEl('text', { x: X(1) + 6, y: H - 8, fill: '#5cc8ff', 'font-size': 20, 'letter-spacing': '2' }, 'FINISH'));
    const bars = rh.bars;
    bars.forEach((b, i) => {
        const y = pad.t + (rows - bars.length + i) * rowH + rowH * 0.18, h = rowH * 0.64;
        const bad = !['smooth', 'warmup', 'paused'].includes(b.verdict);
        const lastBar = i === bars.length - 1;
        const op = lastBar ? 1 : 0.45 + 0.45 * (i / bars.length);
        svg.append(svgEl('rect', { x: X(0), y, width: X(1) - X(0), height: h, fill: '#5cc8ff', 'fill-opacity': op }));
        svg.append(svgEl('rect', { x: X(1) + 2, y, width: Math.max(0, X(1 + Math.min(b.ratio, maxU - 1)) - X(1) - 2), height: h, fill: bad ? '#ffb020' : '#9aa8c0', 'fill-opacity': op * (bad ? 1 : 0.6) }));
        const word = ['smooth', 'paused'].includes(b.verdict) ? `1:${b.ratio.toFixed(1)}` : RH_WORDS[b.verdict];
        svg.append(svgEl('text', { x: W - pad.r + 14, y: y + h * 0.78, fill: bad ? '#ffb020' : lastBar ? '#f5f7fa' : '#9aa8c0', 'font-size': Math.min(26, h * 0.95) },
            lastBar && bad ? `${word.toUpperCase()} · RESET` : word));
    });
}

// ---------- pages and the strip (nav.js) ----------
const pageEl = { setup: 'page-setup', race: 'board', finish: 'page-finish', log: 'page-log', plan: 'page-plan' };
let nav = navLogic.initial();
let shownPage = null;
const conn = { text: 'Starting…', kind: '' };
const phaseNow = () => navLogic.phase({ rowed: !!session.startedAt, finished: !!session.finishedAt, saved: session.saved });

function renderStrip() {
    const phase = phaseNow();
    const strip = $('#strip');
    strip.dataset.focus = nav.focus;
    if (navLogic.locked(phase)) strip.dataset.locked = ''; else delete strip.dataset.locked;
    for (const tab of strip.querySelectorAll('.tab')) {
        const pg = tab.dataset.page;
        tab.classList.toggle('current', pg === nav.page);
        tab.classList.toggle('sel', pg === nav.sel);
        if (pg === 'finish' && navLogic.needsYou(phase) && nav.page !== 'finish') tab.dataset.attn = ''; else delete tab.dataset.attn;
    }
    const st = nav.focus === 'strip' ? (navLogic.locked(phase) ? { text: 'Pages unlock after the last piece', kind: '' } : { text: '← → page · OK open · Back close app', kind: 'hint' })
        : navLogic.locked(phase) ? { text: 'Pages unlock after the last piece', kind: '' }
        : navLogic.needsYou(phase) ? { text: 'Session not saved yet', kind: 'warn' }
        : conn;
    $('#strip-status').dataset.kind = st.kind;
    setText($('#strip-status-text'), st.text);
    setText($('#strip-clock'), new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }));
}

const lengthText = (kind, v) => kind === 'time' ? tvLogic.formatClock(v) : `${v}m`;

function renderSetup(t, hasTarget, chunk, diff) {
    const d = new Date();
    const src = t.fromPlan ? (planSource === 'live' ? 'from your plan' : 'from your plan (saved copy)')
        : manual?.preset ? (planDay ? `not your plan (${planDay.title ?? planDay.label})` : 'picked on the remote') : planDay ? 'from your plan' : 'no plan for today';
    const loaded = t.fromPlan && planDayDate && planDayDate !== todayKey() ? ` · loaded from Plan (${logPlan.dayLabel(planDayDate)})` : '';
    setText($('#su-sub'), `${d.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'short' })} · ${src}${loaded}`);
    const kind = tvLogic.PRESETS[t.preset]?.label ?? '';
    setText($('#su-kind'), kind);
    const piece = t.fromPlan ? planDay?.piece : null;
    const spec = $('#su-spec');
    // The plan's piece, else what the PM5 is set to, else a nudge.
    const pm5Piece = chunk?.total > 0 ? { kind: chunk.kind, total: chunk.total, rest: tracker.restSeconds } : null;
    const shown = piece?.total > 0 ? piece : pm5Piece;
    const specKey = JSON.stringify([shown, t.fromPlan && t.label]);
    if (spec.dataset.key !== specKey) {
        spec.dataset.key = specKey;
        const small = document.createElement('span'); small.className = 'rest';
        if (shown) {
            const reps = shown.reps > 1 ? `${shown.reps} × ` : '';
            small.textContent = shown.rest > 0 ? ` / ${tvLogic.formatClock(shown.rest)} rest` : '';
            spec.replaceChildren(`${reps}${lengthText(shown.kind, shown.total)}`, small);
        } else if (t.fromPlan && t.label) {
            spec.textContent = t.label;
        } else {
            small.textContent = 'Set a workout on the PM5';
            spec.replaceChildren(small);
        }
    }
    setText($('#su-band'), hasTarget ? `${tvLogic.formatPace(t.fast)}–${tvLogic.formatPace(t.slow)}` : '—');
    setText($('#su-rate'), Number.isFinite(t.rateLo) ? `${t.rateLo}–${t.rateHi}` : '—');
    setText($('#su-boat'), Number.isFinite(t.boat) ? tvLogic.formatPace(t.boat) : 'Off');
    $('#su-hr').parentElement.hidden = t.preset !== 'zone2';
    setText($('#su-hr'), hrZone2().join('–'));
    const notes = t.fromPlan ? planDay?.notes ?? [] : [];
    $('#su-notes-box').hidden = !notes.length;
    const nk = notes.join('|');
    if ($('#su-notes').dataset.key !== nk) {
        $('#su-notes').dataset.key = nk;
        $('#su-notes').replaceChildren(...notes.map(n => { const li = document.createElement('li'); li.textContent = n; return li; }));
    }
    $('#su-plan').hidden = showingWods(t);

    // What the PM5 is set to, against the plan
    const pm5 = $('#su-pm5');
    if (!chunk) { pm5.dataset.kind = ''; setText($('#su-pm5-text'), 'PM5: nothing set yet'); }
    else {
        const what = chunk.total > 0 ? lengthText(chunk.kind, chunk.total) : 'Just row';
        const rest = tracker.restSeconds ? `, ${tvLogic.formatClock(tracker.restSeconds)} rest` : '';
        const like = suggestion();
        if (like) {
            const which = like.date && like.date !== todayKey() ? ` (${logPlan.dayLabel(like.date)})` : '';
            pm5.dataset.kind = 'warn';
            setText($('#su-pm5-text'), `PM5: ${what}${rest} · looks like ${tvLogic.PRESETS[like.preset].label}${which} · → switches`);
        } else if (diff.length) { pm5.dataset.kind = 'warn'; setText($('#su-pm5-text'), `PM5 doesn't match the plan: ${diff.join(' · ')}`); }
        else { pm5.dataset.kind = 'ok'; setText($('#su-pm5-text'), `PM5: ${what}${rest}${piece ? ' · matches the plan' : ''}`); }
    }

    // The last tile makes room for an app update when there is one.
    const up = update && !tracker.pieces.length;
    setText($('#su-tip-cap'), up ? `App update · ${update.version}` : 'Not feeling the plan?');
    setText($('#su-tip'), !up ? 'PM5 only → Concept2 workout ideas' : update.state === 'working' ? 'Getting it ready…' : 'OK installs it');

    setText($('#su-type'), kind);
    setText($('#su-boat-big'), Number.isFinite(t.boat) ? tvLogic.formatPace(t.boat) : 'Off');
    setText($('#su-boat-note'), !Number.isFinite(t.boat) ? (t.preset === 'free' ? '↑ sets one at 2:10' : '')
        : t.boatOnly ? `±${tvLogic.BOAT_BAND}s band` : Math.abs(t.boat - tvLogic.bandMid(t.fast, t.slow)) < 0.06 ? 'middle of the band' : 'inside the band');
    const zone = tvLogic.hrZone(state.heartRate, hrBounds);
    setText($('#su-hr-now'), zone ? String(state.heartRate) : '--');
    setText($('#su-hr-note'), zone ? `zone ${zone}` : 'no strap yet');
}

// What the Finish page shows: the workout that just ended (live, until a
// new one starts), else the last one finished since the app opened.
let lastFinish = null;
function finishView() {
    if (session.finishedAt) {
        lastFinish = {
            summary: summaryLogic.build(tracker, target(), { startedAt: session.startedAt, rpe: session.rpe, date: todayKey() }),
            target: target(), rpe: session.rpe, asking: rpeAsking(),
            saving: !session.saved || session.saved === 'saving', saved: session.saved,
        };
    }
    return lastFinish;
}

// The Finish page's second view (after the save): today vs the last
// similar row, from the session files kept on the TV.
let lastSaved = null;           // the full session file last saved (with strokes)
let finishTab = null;           // 'pieces' | 'compare' (null: pick by state)
let cmpCache = { key: null, data: null };

function recentFiles() {
    if (window.pm5tvRecent) return window.pm5tvRecent;      // desktop testing hook
    try { return JSON.parse(window.PM5Android?.recentWorkouts?.(30) ?? '[]'); } catch { return []; }
}

function compareData(v) {
    const key = `${v.summary.startedAt}|${lastSaved?.startedAt ?? ''}`;
    if (cmpCache.data && cmpCache.key === key) return cmpCache.data;
    const today = lastSaved?.startedAt === v.summary.startedAt ? lastSaved : v.summary;   // the saved file has the strokes
    const files = recentFiles();
    const last = compareLogic.pickLast(today, files);
    const zone = hrZone2();
    const rows = compareLogic.rows(today, last, zone, hrSoft());
    const bands = compareLogic.hrBands(today?.plan?.preset, { zone2: zone, zone5: hrZone5() });
    const data = {
        today, last, rows, zone, bands, verdict: last ? compareLogic.verdict(rows) : null,
        test: compareLogic.nextTest(planDays, todayKey()), proj: compareLogic.projected2k(files),
    };
    slog(`compare: ${files.length} files on TV, last=${last?.startedAt ?? 'none'} verdict=${data.verdict?.word ?? '-'}`);
    cmpCache = { key, data };
    return data;
}

function renderFinish() {
    const v = finishView();
    const savedOk = !!(v && v.saved && v.saved !== 'saving' && v.saved.ok);
    const view = savedOk ? (finishTab ?? 'compare') : 'pieces';
    $('#page-finish').dataset.view = view;
    if (view === 'compare') { renderCompare(v); return; }
    const rowsEl = $('#fin-rows');
    if (!v) {
        setText($('#fin-title'), 'No workout yet');
        setText($('#fin-sub'), 'Row a workout and its pieces, RPE and log status show up here');
        rowsEl.replaceChildren();
        renderRpe(null);
        setText($('#fin-avg'), ''); setText($('#fin-spread'), ''); setText($('#fin-total'), '');
        $('#fin-log').dataset.state = 'none'; setText($('#fin-log-title'), ''); setText($('#fin-log-sub'), '');
        return;
    }
    const { summary: sm, target: t } = v;
    const hasTarget = Number.isFinite(t.fast) && Number.isFinite(t.slow);
    setText($('#fin-title'), 'Workout done');
    setText($('#fin-sub'), `${tvLogic.PRESETS[t.preset]?.label ?? ''} · ${sm.totals.distance.toLocaleString()}m in ${tvLogic.formatClock(sm.totals.time)}`);
    rowsEl.style.setProperty('--rows', String(Math.max(sm.pieces.length, 4)));
    rowsEl.replaceChildren(...sm.pieces.map(p => {
        const row = document.createElement('div');
        row.className = 'row';
        const len = p.kind === 'just-row' ? `${p.distance}m` : lengthText(p.kind, p.total);
        const cells = [
            ['mark', `P${p.n} ${len}`],
            ['pace', Number.isFinite(p.avgPace) ? tvLogic.formatPace(p.avgPace) : ''],
            ['vs', ''],
            ['vs', p.spread !== null ? `${p.spread.toFixed(1)}s` : ''],
            ['rate', p.rate ? String(p.rate) : ''],
            ['hr', p.hr ? String(p.hr) : ''],
        ];
        const spans = cells.map(([c, text]) => { const sp = document.createElement('span'); sp.className = c; sp.textContent = text; return sp; });
        if (hasTarget && p.kind !== 'just-row' && Number.isFinite(p.avgPace)) {
            const vt = vsTargetCell(p.avgPace, t);
            spans[1].dataset.status = vt.status;
            spans[2].textContent = vt.text;
            spans[2].dataset.status = vt.status;
        }
        row.append(...spans);
        return row;
    }));
    renderRpe(v);
    setText($('#fin-avg'), Number.isFinite(sm.totals.avgPace) ? tvLogic.formatPace(sm.totals.avgPace) : '-:--.-');
    setText($('#fin-spread'), sm.totals.spread !== null ? `spread ${sm.totals.spread.toFixed(1)}s between pieces` : '');
    setText($('#fin-total'), `${sm.totals.distance.toLocaleString()}m`);
    const sv = v.saved;
    const log = $('#fin-log');
    if (!sv || sv === 'saving') {
        log.dataset.state = 'wait';
        setText($('#fin-log-title'), sv === 'saving' ? 'Saving…' : 'Not saved yet');
        setText($('#fin-log-sub'), sv === 'saving' ? 'Sending it to your Erg TV log' : 'Draft kept on the TV · saves even without RPE');
    } else if (sv.ok) {
        log.dataset.state = 'ok';
        setText($('#fin-log-title'), 'Saved ✓');
        setText($('#fin-log-sub'), `${v.rpe ? `RPE ${v.rpe} · ` : ''}in your Erg TV log · not sent to Concept2 Logbook`);
    } else {
        log.dataset.state = 'fail';
        setText($('#fin-log-title'), 'Not in your log yet');
        setText($('#fin-log-sub'), sv.msg ?? '');
    }
}

const fmtDate = (iso) => { const d = new Date(iso); return Number.isNaN(+d) ? '' : d.toLocaleDateString([], { month: 'short', day: 'numeric' }); };

function cmpValue(key, v) {
    if (v === null || v === undefined || (typeof v === 'number' && !Number.isFinite(v))) return '—';
    switch (key) {
        case 'creep': return `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(1)}`;
        case 'drift': return `${v < 0 ? '−' : ''}${Math.abs(v).toFixed(1)}%`;
        case 'beats': return v.toFixed(v < 100 ? 1 : 0);
        case 'zone': return `${v.inZone}/${v.total}`;
        case 'wpb': return v.toFixed(2);
        case 'pace': return tvLogic.formatPace(v);
        case 'spread': return `${v.toFixed(1)}s`;
        default: return String(v);
    }
}

function renderCompare(v) {
    const c = compareData(v);
    const t = c.today;
    const kind = tvLogic.PRESETS[t.plan?.preset]?.label ?? 'Workout';
    setText($('#cmp-sub'), `${kind} · ${tvLogic.formatClock(t.totals.time)} · ${t.totals.distance.toLocaleString()}m`);
    // a same-piece row from another session type is named by its pieces (Last 2×1500m)
    const lp = c.last?.program, lastShape = lp?.kind === 'distance' && lp.total > 0 ? `${c.last.pieces.length}×${lp.total}m` : null;
    const lastKind = c.last && c.last.plan?.preset !== t.plan?.preset && lastShape ? lastShape : tvLogic.PRESETS[c.last?.plan?.preset]?.label ?? 'row';
    const lastName = c.last ? `Last ${lastKind} · ${fmtDate(c.last.startedAt)}` : 'No earlier row on the TV';
    setText($('#cmp-with'), lastName);
    setText($('#cmp-last-h'), c.last ? fmtDate(c.last.startedAt) : '');
    setText($('#cmp-change-h'), c.rows.some(r => r.key === 'drift') ? 'Result' : 'Change');   // Zone 2 is judged on the rule
    const key = JSON.stringify(c.rows.map(r => [r.key, r.today, r.last, r.change]));
    const rowsEl = $('#cmp-rows');
    if (rowsEl.dataset.key !== key) {
        rowsEl.dataset.key = key;
        rowsEl.replaceChildren(...c.rows.map(r => {
            const row = document.createElement('div'); row.className = r.small ? 'cmp-row small' : 'cmp-row';
            const cell = (cls, text) => { const sp = document.createElement('span'); sp.className = cls; sp.textContent = text; return sp; };
            const td = cell('td', cmpValue(r.key, r.today)); td.dataset.k = r.key;
            const ch = cell('ch', c.last && r.change ? r.change : ''); ch.dataset.c = r.change ?? '';
            const lab = cell('lab', r.label);
            if (r.hint) lab.append(cell('hint', r.hint));
            row.append(lab, td, cell('ls', c.last ? cmpValue(r.key, r.last) : ''), ch);
            return row;
        }));
    }
    const pace = c.rows.find(r => r.key === 'pace');
    const boat = t.plan?.boat;
    setText($('#cmp-note'), pace?.change === 'easier' && Number.isFinite(boat)
        ? `Pace was ${(pace.today - pace.last).toFixed(1)}s easier on purpose: the boat was set to ${tvLogic.formatPace(boat)}.`
        : compareLogic.paceNote(t, c.last) ? compareLogic.paceNote(t, c.last) + (v.rpe ? ` · RPE ${v.rpe}` : '')
        : (v.rpe ? `RPE ${v.rpe} · ${summaryLogic.rpeWord(v.rpe)} · saved to your Erg TV log ✓` : 'Saved to your Erg TV log ✓'));
    const vd = c.verdict;
    $('#cmp-verdict').dataset.tone = vd?.tone ?? 'same';
    setText($('#cmp-word'), vd?.word ?? (c.last ? 'Logged' : 'First one'));
    setText($('#cmp-line'), vd?.line ?? (c.last ? '' : 'Next time this kind of row gets compared with today.'));
    setText($('#cmp-chart-h'), (c.last ? `Heart rate · today vs ${fmtDate(c.last.startedAt)}` : 'Heart rate · today') + bandNames(c.bands ?? []));
    drawHrChart(c);
    $('#cmp-test').hidden = !c.test;
    if (c.test) {
        setText($('#cmp-test-h'), `2k test · ${fmtDate(c.test.date + 'T12:00:00')}`);
        setText($('#cmp-test-proj'), c.proj ? `Projected ${tvLogic.formatClock(c.proj.lo)}–${tvLogic.formatClock(c.proj.hi)}` : 'Projection after a broken 2k');
        setText($('#cmp-test-days'), c.test.days === 0 ? 'Today' : `${c.test.days} day${c.test.days === 1 ? '' : 's'}`);
    }
}

// An HR line for the charts: work solid, rests dimmed, and the high and low
// of each piece labelled (compareLogic.hrMarks). `el` makes SVG nodes.
function hrLine(series, x, y, el, { color = '#ff5a5f', width = 3.5, fs = 14, marks = true, xMax = Infinity } = {}) {
    const out = [];
    // one point per half minute (rest and work kept apart), so long rows stay light
    const buckets = new Map();
    for (const p of series) {
        const k = `${Math.round(p.min * 2) / 2}|${p.rest ? 1 : 0}`;
        const o = buckets.get(k) ?? { min: Math.round(p.min * 2) / 2, rest: !!p.rest, s: 0, n: 0 };
        o.s += p.hr; o.n++; buckets.set(k, o);
    }
    const end = Math.max(...series.map(p => p.min));   // the last half minute can round past the end
    const pts = [...buckets.values()].map(o => ({ min: Math.min(o.min, end), rest: o.rest, hr: o.s / o.n })).sort((a, b) => a.min - b.min);
    const runs = [];
    for (const [i, p] of pts.entries()) {
        const last = runs[runs.length - 1];
        if (last?.rest === p.rest) last.pts.push(p);
        else runs.push({ rest: p.rest, pts: i ? [pts[i - 1], p] : [p] });   // joined to the run before
    }
    for (const r of runs) {
        out.push(el('polyline', { points: r.pts.map(p => `${x(p.min).toFixed(1)},${y(p.hr).toFixed(1)}`).join(' '), fill: 'none', stroke: color,
            'stroke-width': r.rest ? width * 0.6 : width, 'stroke-opacity': r.rest ? 0.45 : 1, 'stroke-dasharray': r.rest ? '4 4' : 'none', 'stroke-linejoin': 'round' }));
    }
    if (!marks) return out;
    for (const m of compareLogic.hrMarks(series)) {
        for (const [p, up] of [[m.hi, true], [m.lo, false]]) {
            out.push(el('circle', { cx: x(p.min), cy: y(p.hr), r: fs * 0.32, fill: '#fff', stroke: color, 'stroke-width': 2 }));
            // The low sits right of its dot: the line climbs through the spot under it.
            const tx = up ? Math.min(x(p.min), xMax - fs * 0.8) : Math.min(x(p.min) + fs * 0.5, xMax - fs * 1.6);
            out.push(el('text', { x: tx, y: up ? y(p.hr) - fs * 0.55 : y(p.hr) + fs * 1.1, fill: up ? color : '#e8eefc',
                'font-size': fs, 'font-weight': 800, 'text-anchor': up ? 'middle' : 'start', class: `hr-mark ${up ? 'hi' : 'lo'}` }, String(Math.round(p.hr))));
        }
    }
    return out;
}

// Shaded HR bands (compareLogic.hrBands): Zone 2 green, Zone 5 amber,
// edges labelled on the right; bandNames() names them for the heading.
const BAND_COLORS = { zone2: ['rgba(61,220,151,.13)', '#3ddc97'], zone5: ['rgba(255,170,51,.24)', '#ffb547'] };
function hrBandEls(bands, { x0, x1, y, el, fs, gap = 4 }) {
    const out = [], labels = [];
    for (const b of bands) {
        const [fill, ink] = BAND_COLORS[b.key] ?? BAND_COLORS.zone2;
        out.push(el('rect', { x: x0, y: y(b.hi), width: x1 - x0, height: Math.max(2, y(b.lo) - y(b.hi)), fill }));
        labels.push({ at: y(b.hi) + fs / 3, ink, text: String(b.hi) }, { at: y(b.lo) + fs / 3, ink, text: String(b.lo) });
    }
    // A narrow band puts its two edge labels on top of each other (the
    // Dec 17 Log chart): keep each label a line below the one above it.
    labels.sort((a, b) => a.at - b.at);
    for (let i = 1; i < labels.length; i++) labels[i].at = Math.max(labels[i].at, labels[i - 1].at + fs * 0.95);
    for (const l of labels) out.push(el('text', { x: x1 + gap, y: l.at, fill: l.ink, style: `fill:${l.ink}`, 'font-size': fs }, l.text));
    return out;
}
const bandNames = (bands) => bands.length ? ` · ${bands.map(b => b.name).join(' + ')} shaded` : '';
const bandRange = (bands, pts) => [
    Math.min(...bands.map(b => b.lo - 8), ...pts.map(p => p.hr)),
    Math.max(...bands.map(b => b.hi + 6), ...pts.map(p => p.hr)),
];

// HR over the workout: today solid, last time dashed, the session's HR bands shaded.
function drawHrChart(c) {
    const svg = $('#cmp-chart');
    const r = svg.getBoundingClientRect();
    const key = `${c.today.startedAt}${c.last?.startedAt ?? ''}|${Math.round(r.width)}x${Math.round(r.height)}`;
    if (svg.dataset.key === key) return;
    svg.dataset.key = key;
    const thin = (series) => {
        // one point per half minute, averaged, so long rows stay light
        const out = new Map();
        for (const p of series) { const k = Math.round(p.min * 2) / 2; const o = out.get(k) ?? { s: 0, n: 0 }; o.s += p.hr; o.n++; out.set(k, o); }
        return [...out].map(([min, o]) => ({ min, hr: o.s / o.n })).sort((a, b) => a.min - b.min);
    };
    const today = compareLogic.hrSeries(c.today);
    const b = c.last ? thin(compareLogic.hrSeries(c.last)) : [];
    const all = [...today, ...b];
    if (!all.length) { svg.replaceChildren(); return; }
    const { W, H } = svgSize(svg);
    const L = 12, R = 40, T = 22, B = 30;
    const maxMin = Math.max(...all.map(p => p.min), (c.today.totals?.time ?? 0) / 60, (c.last?.totals?.time ?? 0) / 60, 1);
    const bands = c.bands ?? compareLogic.hrBands(c.today?.plan?.preset, { zone2: c.zone });
    const [lo, hi] = bandRange(bands, all);
    const x = m => L + (m / maxMin) * (W - L - R), y = h => T + (1 - (h - lo) / (hi - lo)) * (H - T - B);
    const NS = 'http://www.w3.org/2000/svg';
    const el = (tag, attrs, text) => { const e = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); if (text) e.textContent = text; return e; };
    const line = (pts, attrs) => el('polyline', { points: pts.map(p => `${x(p.min).toFixed(1)},${y(p.hr).toFixed(1)}`).join(' '), fill: 'none', ...attrs });
    svg.replaceChildren(
        ...hrBandEls(bands, { x0: L, x1: W - R, y, el, fs: 11 }),
        ...(b.length ? [line(b, { stroke: '#8d9bb5', 'stroke-width': 2, 'stroke-dasharray': '6 5' })] : []),
        ...hrLine(today, x, y, el, { fs: 15 }),
        el('text', { x: L, y: H - 4 }, '0'),
        el('text', { x: W - R, y: H - 4, 'text-anchor': 'end' }, `${Math.round(maxMin)} min`),
    );
}

// ---------- Log and Plan pages (logplan.js; tv-display/design/log-plan/) ----------
const lg = { type: 'all', view: 'list', idx: 0, top: 0 };
const pl = { view: 'home', idx: 0, menu: null };   // menu: { date, idx } while the change menu is open
const LG_ROWS = 7;
let lpFiles = { at: 0, files: [] };
const NS = 'http://www.w3.org/2000/svg';
const svgEl = (tag, attrs = {}, text) => {
    const e = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    if (text !== undefined) e.textContent = text;
    return e;
};
const htmlEl = (tag, attrs = {}, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
        if (k === 'class') e.className = v;
        else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? '' : v);
    }
    e.append(...kids.filter(k => k !== null && k !== undefined));
    return e;
};
const fmtP = (v) => Number.isFinite(v) ? tvLogic.formatPace(v) : '—';
// The SVG's own size in px, so text isn't stretched.
const svgSize = (svg) => {
    const r = svg.getBoundingClientRect();
    const W = Math.max(100, Math.round(r.width)), H = Math.max(60, Math.round(r.height));
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    return { W, H };
};
// Erg TV session files, refreshed when a page opens or once a minute.
function lpRecent(fresh) {
    if (fresh || Date.now() - lpFiles.at > 60000) lpFiles = { at: Date.now(), files: recentFiles() };
    return lpFiles.files;
}
const lgTypes = () => lg.view === 'trend' ? logPlan.TYPES.filter(t => t !== 'all') : logPlan.TYPES;
const lgRows = () => logPlan.rows(planData, lg.type, lpRecent());

function renderLog() {
    const page = $('#page-log');
    const rows = lgRows();
    lg.idx = Math.max(0, Math.min(lg.idx, rows.length - 1));
    if (lg.view === 'detail' && !rows.length) lg.view = 'list';
    const key = JSON.stringify([lg, planRev, lpFiles.at, !!planData]);
    if (page.dataset.key === key) return;
    page.dataset.key = key;
    page.dataset.view = lg.view;
    const sel = rows[lg.idx] ?? null;

    setText($('#lg-sub'), planData
        ? `This block · since ${logPlan.shortDate(planData.blockStart ?? '2026-09-21')} · ${rows.length} session${rows.length === 1 ? '' : 's'}`
        : 'No plan file yet');
    setText($('#lg-hint'), lg.view === 'list' ? '↑ ↓ pick · ← → type · OK open'
        : lg.view === 'trend' ? '← → type · ↓ list · OK last session' : '← → session · OK back');
    $('#lg-chips').replaceChildren(...logPlan.TYPES.map(t => htmlEl('span', { class: `chip${t === lg.type ? ' on' : ''}`, 'data-t': t }, logPlan.TYPE_NAMES[t])));
    for (const s of $('#lg-toggle').children) s.classList.toggle('on', s.dataset.v === (lg.view === 'trend' ? 'trend' : 'list'));

    if (lg.view === 'list') renderLogList(rows);
    else if (lg.view === 'trend') renderLogTrend();
    else renderLogDetail(sel);
    if (lg.view === 'trend') renderTrendSide(); else renderLogSide(sel);
}

function renderLogList(rows) {
    if (lg.idx < lg.top) lg.top = lg.idx;
    if (lg.idx >= lg.top + LG_ROWS) lg.top = lg.idx - LG_ROWS + 1;
    lg.top = Math.max(0, Math.min(lg.top, Math.max(0, rows.length - LG_ROWS)));
    const shown = rows.slice(lg.top, lg.top + LG_ROWS);
    $('#lg-rows').replaceChildren(...(shown.length ? shown.map((e, i) => htmlEl('div', { class: `lg-row${lg.top + i === lg.idx ? ' sel' : ''}`, 'data-pre': e.pre },
        htmlEl('span', { class: 'd' }, logPlan.dayLabel(e.date)),
        htmlEl('span', { class: 'w', 'data-t': e.type }, e.title ?? e.workout ?? '', e.detail ? htmlEl('small', {}, e.detail) : null),
        htmlEl('span', { class: 'a' }, fmtP(e.avg)),
        htmlEl('span', { class: 'v', 'data-tone': e.tone ?? 'muted' }, e.verdict ?? ''),
        htmlEl('span', {}, e.rpe ? String(e.rpe) : '—'),
        htmlEl('span', { class: 'h' }, e.hr ? String(e.hr) : '—'),
    )) : [htmlEl('div', { class: 'lg-row' }, htmlEl('span', { class: 'd' }, ''), htmlEl('span', {}, 'No sessions of this type yet'))]));
    const more = rows.length - (lg.top + shown.length);
    setText($('#lg-more'), more > 0 ? `↓ ${more} more…` : lg.top > 0 ? 'Start of the block' : '');
    const b = planData?.bench2020;
    setText($('#lg-bench'), b ? `2020 you: 2k ${logPlan.formatTime(b.twoK)} · 5k ${logPlan.formatTime(b.fiveK)}` : '');
}

function renderLogTrend() {
    const tr = logPlan.trend(planData, lg.type, todayKey());
    const svg = $('#lg-chart');
    if (!tr) { svg.replaceChildren(); return; }
    const pre = tr.points.filter(p => p.pre).length;
    setText($('#lg-trend-title'), `${logPlan.TYPE_NAMES[lg.type]} · avg pace per session`);
    setText($('#lg-trend-n'), `${tr.points.length} session${tr.points.length === 1 ? '' : 's'}${pre ? ` · ${pre} before the rules (faded)` : ''}`);
    setText($('#lg-trend-foot'), `${pre ? 'Faded dots came before the scoring rules. ' : ''}OK opens the last session, ↓ goes back to the list.`);
    const { W, H } = svgSize(svg);
    const L = 70, R = 250, T = 30, B = 50;
    const vals = [...tr.points.map(p => p.avg), ...(tr.band ?? []), tr.beat, tr.bench?.pace].filter(Number.isFinite);
    if (!vals.length) { svg.replaceChildren(svgEl('text', { x: L, y: H / 2, fill: '#8d9bb5', 'font-size': 26 }, 'No sessions yet. The first one shows up here.')); return; }
    const lo = Math.min(...vals) - 1, hi = Math.max(...vals) + 1.6;
    const n = tr.points.length + (tr.next ? 1 : 0);
    const x = i => L + (n <= 1 ? 0.5 : i / (n - 1)) * (W - L - R);
    const y = v => T + ((v - lo) / (hi - lo)) * (H - T - B);       // faster (smaller) at the top
    const fs = Math.max(16, Math.round(H / 20));
    const kids = [];
    // grid every 2s
    for (let v = Math.ceil(lo / 2) * 2; v <= hi; v += 2) {
        kids.push(svgEl('line', { x1: L, x2: W - R, y1: y(v), y2: y(v), stroke: '#1f3058', 'stroke-width': 1 }));
        kids.push(svgEl('text', { x: L - 10, y: y(v) + fs / 3, fill: '#8d9bb5', 'font-size': fs * 0.8, 'text-anchor': 'end' }, tvLogic.formatPace(v)));
    }
    if (tr.band) {
        kids.push(svgEl('rect', { x: L, y: y(tr.band[0]), width: W - L - R, height: Math.max(2, y(tr.band[1]) - y(tr.band[0])), fill: 'rgba(61,220,151,.16)' }));
        kids.push(svgEl('text', { x: W - R + 12, y: Math.max(y(tr.band[0]), y(tr.band[1])) + fs * 0.9, fill: '#3ddc97', 'font-size': fs * 0.8 }, `${lg.type === 'zone2' ? 'boat' : 'target'} ${tvLogic.formatPace(tr.band[0])}–${tvLogic.formatPace(tr.band[1])}`));
    }
    const hline = (v, color, label, dash) => {
        kids.push(svgEl('line', { x1: L, x2: W - R, y1: y(v), y2: y(v), stroke: color, 'stroke-width': 2.5, 'stroke-dasharray': dash }));
        kids.push(svgEl('text', { x: W - R + 12, y: y(v) + fs / 3, fill: color, 'font-size': fs }, label));
    };
    if (Number.isFinite(tr.beat)) hline(tr.beat, '#f5c451', `beat ${tvLogic.formatPace(tr.beat)}`, '10 7');
    if (tr.bench) hline(tr.bench.pace, '#9aa8c0', `2020 you ${tvLogic.formatPace(tr.bench.pace)}`, '3 6');
    const pts = tr.points.map((p, i) => ({ ...p, x: x(i), y: y(p.avg) }));
    if (pts.length > 1) kids.push(svgEl('polyline', { points: pts.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' '), fill: 'none', stroke: '#e8eefc', 'stroke-width': 3, 'stroke-opacity': .5 }));
    const toneColor = { good: '#3ddc97', warn: '#f5c451', bad: '#ff5b5b', neutral: '#e8eefc', muted: '#8d9bb5' };
    const every = Math.max(1, Math.ceil(n / 9));
    pts.forEach((p, i) => {
        const g = svgEl('g', { opacity: p.pre ? 0.4 : 1 });
        g.append(svgEl('circle', { cx: p.x, cy: p.y, r: 10, fill: toneColor[p.tone] ?? '#e8eefc' }));
        const below = i === 0 ? p.avg > (pts[1]?.avg ?? 0) : p.avg > pts[i - 1].avg;   // slower than before: label under the dot
        g.append(svgEl('text', { x: p.x, y: below ? p.y + fs + 14 : p.y - 18, fill: '#e8eefc', 'font-size': fs, 'text-anchor': 'middle' }, tvLogic.formatPace(p.avg)));
        if (i % every === 0 || i === pts.length - 1) g.append(svgEl('text', { x: p.x, y: H - 12, fill: '#8d9bb5', 'font-size': fs * 0.85, 'text-anchor': 'middle' }, logPlan.shortDate(p.date)));
        kids.push(g);
    });
    if (tr.next) {
        const day = planData.days[tr.next];
        const v = Number.isFinite(day.pace) ? day.pace : tr.band ? (tr.band[0] + tr.band[1]) / 2 : pts[pts.length - 1]?.avg;
        if (Number.isFinite(v)) {
            const nx = x(n - 1), ny = y(v);
            if (pts.length) kids.push(svgEl('line', { x1: pts[pts.length - 1].x, y1: pts[pts.length - 1].y, x2: nx, y2: ny, stroke: '#e8eefc', 'stroke-width': 2, 'stroke-dasharray': '4 6', 'stroke-opacity': .5 }));
            kids.push(svgEl('circle', { cx: nx, cy: ny, r: 11, fill: 'none', stroke: '#e8eefc', 'stroke-width': 3, 'stroke-dasharray': '4 4' }));
            kids.push(svgEl('text', { x: nx, y: ny - 20, fill: '#e8eefc', 'font-size': fs, 'text-anchor': 'middle' }, '?'));
            kids.push(svgEl('text', { x: nx, y: H - 12, fill: '#e8eefc', 'font-size': fs * 0.85, 'text-anchor': 'middle' }, `next · ${logPlan.shortDate(tr.next)}`));
        }
    }
    svg.replaceChildren(...kids);
}

// 'RPE 6', unless the row's detail line already says it.
const rpeText = (e) => e?.rpe && !/RPE/.test(e?.detail ?? '') ? `RPE ${e.rpe}` : '';

function renderLogDetail(e) {
    if (!e) return;
    setText($('#lg-d-title'), e.title ?? '');
    setText($('#lg-d-sub'), [logPlan.dayLabel(e.date), e.detail, Number.isFinite(e.avg) ? `avg ${fmtP(e.avg)}` : '', rpeText(e), e.verdict].filter(Boolean).join(' · '));
    const rates = String(e.rates ?? '').split('/').map(r => r.trim()).filter(Boolean);
    const sp = e.splits ?? [];
    $('#lg-d-splits').replaceChildren(...(sp.length ? sp.flatMap((v, i) => [
        htmlEl('span', { class: 'n' }, String(i + 1)), htmlEl('span', { class: 'p' }, fmtP(v)), htmlEl('span', { class: 'r' }, rates[i] ? `r${rates[i]}` : ''),
    ]) : [htmlEl('span', { class: 'n' }, 'No splits logged')]));
    setText($('#lg-d-note'), e.note ?? '');
    const f = logPlan.fileFor(e, lpRecent());
    const has = drawLogHr($('#lg-d-hr'), f, `d|${e.date}`);
    setText($('#lg-d-hrtext'), has ? (e.hr ? `avg ${e.hr}` : '')
        : e.hrRange ? `HR ${e.hrRange[0]}–${e.hrRange[1]}${e.hr ? `, avg ${e.hr}` : ''}` : 'No heart rate for this one');
}

function renderLogSide(e) {
    setText($('#lg-c1-cap'), e ? `${logPlan.dayLabel(e.date)} · ${logPlan.TYPE_NAMES[e.type] ?? 'Row'}` : 'Nothing picked');
    setText($('#lg-c1-big'), e ? fmtP(e.avg) : '—');
    setText($('#lg-c1-sub'), e ? [e.detail || e.workout, rpeText(e)].filter(Boolean).join(' · ') : '');
    setText($('#lg-c2-cap'), 'Heart rate');
    setText($('#lg-c2-right'), e?.hrRange ? `${e.hrRange[0]} → ${e.hrRange[1]}` : e?.hr ? `avg ${e.hr}` : '');
    const f = e ? logPlan.fileFor(e, lpRecent()) : null;
    const has = !!f && compareLogic.hrSeries(f).length > 0;
    // Just the chart (Kyle, Dec 17: no explainer text here; notes live in the detail view).
    setText($('#lg-c2-text'), has ? '' : e?.hrRange ? `HR ${e.hrRange[0]}–${e.hrRange[1]}` : e ? 'No HR for this one' : '');
    const b = planData?.bench2020?.[e?.type];
    const bp = b && Number.isFinite(b.pace) && Number.isFinite(e?.avg) ? b : null;
    $('#lg-c2-bench').hidden = !bp;
    $('#lg-c2-bench').firstElementChild.textContent = '2020 you';
    setText($('#lg-c2-bench-text'), bp ? `${(bp.label ?? '').replace(/^2020 you\s*·\s*/, '').replace(' pace', '')} · ${e.avg > bp.pace ? '+' : '−'}${Math.abs(e.avg - bp.pace).toFixed(1)}s` : '');
    // Last, once the tile around it is final: the chart is drawn at the size it
    // measures, and a hidden or about-to-resize SVG gets stretched (Dec 27).
    $('#lg-hr').style.display = has ? '' : 'none';
    drawLogHr($('#lg-hr'), f, `s|${e?.date ?? ''}`);
    setText($('#lg-c3'), lg.view === 'detail' ? '← → session · OK back' : e ? 'OK for splits + strokes →' : '');
}

// Trend side: the last session against the target, what the trend says, what's next.
function renderTrendSide() {
    const tr = logPlan.trend(planData, lg.type, todayKey());
    const last = tr?.points[tr.points.length - 1];
    const tg = planData?.targets?.[lg.type];
    setText($('#lg-c1-cap'), `${logPlan.TYPE_NAMES[lg.type]}${tg && Number.isFinite(tg.beats) ? ` · streak ${tg.beats} of 2` : ''}`);
    setText($('#lg-c1-big'), last ? fmtP(last.avg) : '—');
    // One line: with a target band, the chart next to it already labels the beat pace.
    setText($('#lg-c1-sub'), last ? [`${logPlan.shortDate(last.date)}`, tr.band ? `target ${fmtP(tr.band[0])}–${fmtP(tr.band[1])}` : '',
        !tr.band && Number.isFinite(tr.beat) ? `beat ${fmtP(tr.beat)}` : ''].filter(Boolean).join(' · ') : 'No sessions yet');
    setText($('#lg-c2-cap'), 'What the trend says');
    setText($('#lg-c2-right'), '');
    $('#lg-hr').style.display = 'none';
    setText($('#lg-c2-text'), tr?.note ?? '');
    const nd = tr?.next ? planData.days[tr.next] : null;
    $('#lg-c2-bench').hidden = !nd;
    $('#lg-c2-bench').firstElementChild.textContent = nd ? `Next · ${logPlan.dayLabel(tr.next)} · ${nd.title}` : '2020 you';
    setText($('#lg-c2-bench-text'), nd ? nd.notes?.[0] ?? nd.sub ?? '' : '');
    setText($('#lg-c3'), last ? `OK opens ${logPlan.shortDate(last.date)} →` : '');
}

// HR from an Erg TV file, its session's HR bands shaded. False when there is none.
function drawLogHr(svg, f, key) {
    const series = f ? compareLogic.hrSeries(f) : [];
    if (!series.length) { svg.replaceChildren(); svg.dataset.key = ''; return false; }
    const { W, H } = svgSize(svg);
    const k = `${key}|${W}x${H}`;
    if (svg.dataset.key === k) return true;
    svg.dataset.key = k;
    const bands = compareLogic.hrBands(f.plan?.preset, { zone2: hrZone2(), zone5: hrZone5() });
    const a = series;
    const maxMin = Math.max(1, ...a.map(p => p.min));
    const [lo, hi] = bandRange(bands, a);
    const fs = Math.min(16, Math.max(13, Math.round(H / 12))), L = fs * 0.6, R = fs * 2.6, T = fs * 1.4, B = fs * 2.2;
    const x = m => L + (m / maxMin) * (W - L - R), y = h => T + (1 - (h - lo) / (hi - lo)) * (H - T - B);
    svg.replaceChildren(
        ...hrBandEls(bands, { x0: L, x1: W - R, y, el: svgEl, fs, gap: 6 }),
        ...hrLine(a, x, y, svgEl, { width: 3, fs, xMax: W - R }),
        svgEl('text', { x: L, y: H - 4, fill: '#8d9bb5', 'font-size': fs }, '0'),
        svgEl('text', { x: W - R, y: H - 4, fill: '#8d9bb5', 'font-size': fs, 'text-anchor': 'end' }, `${Math.round(maxMin)} min`),
    );
    return true;
}

function onLogKey(e) {
    const rows = lgRows();
    const cycle = (dir) => {
        const types = lgTypes();
        const i = Math.max(0, types.indexOf(lg.type));
        lg.type = types[(i + dir + types.length) % types.length];
        lg.idx = 0; lg.top = 0;
    };
    if (lg.view === 'list') {
        switch (e.key) {
            case 'ArrowUp':
                if (lg.idx > 0) lg.idx--;
                else if (lg.type !== 'all') lg.view = 'trend';
                else toast('Pick a type (← →) to see its trend');
                break;
            case 'ArrowDown': lg.idx = Math.min(rows.length - 1, lg.idx + 1); break;
            case 'ArrowLeft': cycle(-1); break;
            case 'ArrowRight': cycle(1); break;
            case 'Enter': if (rows.length) lg.view = 'detail'; break;
            default: return;
        }
    } else if (lg.view === 'trend') {
        switch (e.key) {
            case 'ArrowLeft': cycle(-1); break;
            case 'ArrowRight': cycle(1); break;
            case 'ArrowDown': lg.view = 'list'; break;
            case 'Enter': {
                const pts = logPlan.trend(planData, lg.type, todayKey())?.points ?? [];
                const i = rows.findIndex(r => r.date === pts[pts.length - 1]?.date);
                if (rows.length) { lg.idx = Math.max(0, i); lg.view = 'detail'; }
                break;
            }
            default: return;
        }
    } else {
        switch (e.key) {
            case 'ArrowLeft': lg.idx = Math.min(rows.length - 1, lg.idx + 1); break;     // older
            case 'ArrowRight': lg.idx = Math.max(0, lg.idx - 1); break;                  // newer
            case 'Enter': case 'ArrowDown': case 'ArrowUp': lg.view = 'list'; break;
            default: return;
        }
    }
    slog(`log ${e.key} -> view=${lg.view} type=${lg.type} idx=${lg.idx}`);
    queueRender(); e.preventDefault();
}

// Plan: the on-deck session, then the days after it (selectable).
const plItems = () => {
    if (!planData) return [];
    const deck = logPlan.onDeck(planData, todayKey(), logPlan.rowedToday(planData, todayKey(), lpRecent()) ? [todayKey()] : []);
    if (!deck) return [];
    return [deck, ...logPlan.then(planData, deck.date, 5)];
};

function renderPlan() {
    const page = $('#page-plan');
    const items = plItems();
    pl.idx = Math.max(0, Math.min(pl.idx, items.length - 1));
    const key = JSON.stringify([pl, planRev, planSaving, !!planData, todayKey(), items[0]?.date]);
    if (page.dataset.key === key) return;
    page.dataset.key = key;
    page.dataset.view = pl.view;
    const today = todayKey();

    // road strip
    const test = planData?.test;
    setText($('#pl-road-to'), test ? logPlan.shortDate(test) : '—');
    $('#pl-cells').replaceChildren(...(planData ? logPlan.road(planData, today) : []).map(d => {
        const p = logPlan.dayParts(d.date);
        return htmlEl('div', { class: `pl-cell${d.today ? ' today' : ''}`, 'data-t': d.kind === 'row' ? d.preset : null, 'data-k': d.kind },
            d.gate ? htmlEl('span', { class: 'gate' }, `GATE ${d.gate}`) : null,
            htmlEl('div', { class: 'bar' }),
            htmlEl('div', { class: 'lab' }, htmlEl('b', {}, `${p.wd.slice(0, 2)} ${p.d}`), htmlEl('i', {}, d.today ? 'today' : d.short ?? '')));
    }));

    renderPlanMenu();
    if (pl.view === 'targets') { renderTargets(); return; }

    const day = items[pl.idx];
    const main = $('.pl-main');
    if (!day) {
        setText($('#pl-when'), planData ? 'Nothing planned' : 'No plan file yet');
        setText($('#pl-title'), planData ? 'Rest' : '—');
        return;
    }
    main.dataset.t = day.kind === 'row' ? day.preset ?? '' : '';
    main.dataset.k = day.kind;
    const inDays = logPlan.daysBetween(today, day.date);
    const when = day.date === today ? 'today' : inDays === 1 ? 'tomorrow' : `in ${inDays} days`;
    setText($('#pl-when'), `${pl.idx === 0 ? 'On deck' : 'Coming up'} · ${logPlan.dayLabel(day.date)} · ${when}`);
    setText($('#pl-title'), day.title ?? '');
    setText($('#pl-gate'), [day.gate ? `Gate ${day.gate}` : '', day.kind !== 'row' ? '' : day.scored === false ? 'not scored' : 'scored'].filter(Boolean).join(' · '));
    const pc = day.piece;
    const spec = $('#pl-spec');
    if (pc?.total > 0) {
        spec.replaceChildren(`${pc.reps > 1 ? `${pc.reps} × ` : ''}${lengthText(pc.kind, pc.total)}`,
            pc.rest > 0 ? htmlEl('span', { class: 'rest' }, ` / ${tvLogic.formatClock(pc.rest)} rest`) : '');
    } else spec.replaceChildren(htmlEl('span', { class: 'rest' }, day.sub ?? ''));
    const row = day.kind === 'row' || Number.isFinite(day.fast);
    $('.pl-stats').hidden = !row;
    setText($('#pl-pace'), Number.isFinite(day.pace) ? tvLogic.formatPace(day.pace)
        : Number.isFinite(day.fast) ? `${tvLogic.formatPace(day.fast)}–${tvLogic.formatPace(day.slow)}` : '—');
    setText($('#pl-rate'), Number.isFinite(day.rateLo) ? `${day.rateLo}–${day.rateHi}` : '—');
    const last = logPlan.lastLike(planData, day);
    setText($('#pl-last'), last ? fmtP(last.avg) : '—');
    setText($('#pl-last-note'), last ? [logPlan.shortDate(last.date), last.rpe ? `RPE ${last.rpe}` : last.verdict].filter(Boolean).join(' · ') : '');
    const steps = !!(day.warmup || day.main || day.cooldown);
    $('.pl-steps').hidden = !steps;
    setText($('#pl-wu-cap'), `1 · Warm-up${day.warmup?.min ? ` · ${day.warmup.min} min` : ''}`);
    setText($('#pl-wu'), day.warmup?.text ?? '—');
    setText($('#pl-mn-cap'), `2 · Main${pc?.total > 0 ? ` · ${pc.reps > 1 ? `${pc.reps} × ` : ''}${lengthText(pc.kind, pc.total)}` : ''}`);
    setText($('#pl-mn'), day.main?.text ?? day.label ?? '—');
    setText($('#pl-cd-cap'), `3 · Cool-down${day.cooldown?.min ? ` · ${day.cooldown.min} min` : ''}`);
    setText($('#pl-cd'), day.cooldown?.text ?? '—');
    $('#pl-notes-box').hidden = !day.notes?.length;
    $('#pl-notes').replaceChildren(...(day.notes ?? []).map(n => htmlEl('li', {}, n)));
    setText($('#pl-ok'), day.preset ? 'OK loads this into Setup →' : day.kind === 'lift' ? 'Lift day · nothing to load' : 'Rest day');
    setText($('#pl-pm5'), pc?.total > 0 ? `Set the PM5 to ${pc.reps > 1 ? `${pc.reps} × ` : ''}${lengthText(pc.kind, pc.total)}${pc.rest > 0 ? `, ${tvLogic.formatClock(pc.rest)} rest` : ''}` : '');

    $('#pl-then').replaceChildren(...items.slice(1).map((d, i) => {
        const p = logPlan.dayParts(d.date);
        return htmlEl('div', { class: `pl-day${pl.idx === i + 1 ? ' sel' : ''}`, 'data-t': d.kind === 'row' ? d.preset : null, 'data-k': d.kind },
            htmlEl('div', { class: 'dd' }, `${p.wd} ${p.d}`),
            htmlEl('div', {}, htmlEl('div', { class: 'tt' }, d.title ?? ''), htmlEl('div', { class: 'ss' }, d.sub ?? '')));
    }));
    const cd = logPlan.countdown(planData, today);
    $('#pl-count').hidden = !cd;
    if (cd) {
        setText($('#pl-count-what'), `2k test · ${logPlan.dayLabel(cd.date)}`);
        setText($('#pl-count-days'), cd.days === 0 ? 'Today' : `${cd.days} day${cd.days === 1 ? '' : 's'}`);
    }
}

function renderTargets() {
    const tg = planData?.targets ?? {};
    setText($('#pl-rule'), tg.rule ?? '');
    const pips = (n, cls) => [0, 1].map(i => htmlEl('span', { class: `pip${i < n ? ` ${cls}` : ''}` }));
    const card = (t, big, scored) => {
        const v = tg[t] ?? {};
        return htmlEl('div', { class: 'th', 'data-t': t },
            htmlEl('div', { class: 'cap' }, v.label ?? logPlan.TYPE_NAMES[t]),
            htmlEl('div', { class: 'big2' }, big),
            scored ? htmlEl('div', { class: 'pips' }, 'beats', ...pips(v.beats ?? 0, 'b'), htmlEl('span', { class: 'gap' }, 'misses'), ...pips(v.misses ?? 0, 'm')) : null,
            htmlEl('div', { class: 'n' }, v.note ?? ''),
            v.note2 ? htmlEl('div', { class: 'n' }, v.note2) : null);
    };
    $('#pl-thermo').replaceChildren(
        card('max', fmtP(tg.max?.pace), true),
        card('threshold', `${fmtP(tg.threshold?.fast)}–${fmtP(tg.threshold?.slow)}`, true),
        card('zone2', hrZone2().join('–'), false),
    );
    const r = planData?.race;
    const plans = logPlan.racePlans(planData);
    setText($('#pl-race-cap'), r ? (r.chosen ? `Race plan · ${logPlan.dayLabel(r.date)}` : `Race plans · ${logPlan.dayLabel(r.date)} · both shown until ${logPlan.dayLabel(r.pickBy)}`) : 'Race plans');
    setText($('#pl-race-note'), r?.chosen ? `Plan ${r.chosen} picked` : `${logPlan.shortDate(r?.pickBy ?? '2026-12-08')} picks one · the other goes away`);
    $('#pl-plans').replaceChildren(...plans.map(p => htmlEl('div', { class: 'rp', 'data-id': p.id },
        htmlEl('div', { class: 'nm' }, htmlEl('div', { class: 'cap' }, `${p.id} · ${p.name}`), htmlEl('div', { class: 'tot' }, logPlan.formatTime(p.total)), htmlEl('div', { class: 'sb' }, p.sub ?? '')),
        ...(p.splits ?? []).map((s, i, a) => htmlEl('div', { class: `sp${i === a.length - 1 ? ' go' : ''}` },
            htmlEl('div', { class: 'sb' }, `${s.seg} · ${s.tag}`), htmlEl('div', { class: 'pc' }, fmtP(s.pace)), htmlEl('div', { class: 'sb' }, s.note ?? ''))))));
    const lad = $('#pl-ladder');
    if (!r) { lad.replaceChildren(); return; }
    const pos = (s) => `${(logPlan.ladderPos(s) * 100).toFixed(1)}%`;
    const kids = [htmlEl('div', { class: 'line' })];
    if (r.projected) {
        const a = logPlan.ladderPos(r.projected[1]), b = logPlan.ladderPos(r.projected[0]);
        kids.push(htmlEl('div', { class: 'proj', style: `left:${(a * 100).toFixed(1)}%;width:${((b - a) * 100).toFixed(1)}%` }));
        kids.push(htmlEl('div', { class: 'mk bot', style: `left:${(((a + b) / 2) * 100).toFixed(1)}%` }, `projected ${logPlan.formatTime(r.projected[0])}–${logPlan.formatTime(r.projected[1])}`));
    }
    kids.push(htmlEl('div', { class: 'mk bot', style: 'left:0%' }, '7:10'));
    kids.push(htmlEl('div', { class: 'mk bot', style: 'left:100%' }, '6:52'));
    if (Number.isFinite(r.sub7)) {
        kids.push(htmlEl('div', { class: 'tick', style: `left:${pos(r.sub7)}` }));
        kids.push(htmlEl('div', { class: 'mk bot', style: `left:${pos(r.sub7)};color:var(--t-threshold)` }, 'sub-7'));
    }
    if (Number.isFinite(r.bestBroken)) {
        kids.push(htmlEl('div', { class: 'dotm', style: `left:${pos(r.bestBroken)}` }));
        kids.push(htmlEl('div', { class: 'mk top', style: `left:${pos(r.bestBroken)}` }, `best broken ${logPlan.formatTime(r.bestBroken)}`));
    }
    if (Number.isFinite(r.pb)) {
        kids.push(htmlEl('div', { class: 'dotm', style: `left:${pos(r.pb)};background:var(--muted)` }));
        kids.push(htmlEl('div', { class: 'mk top', style: `left:${pos(r.pb)};color:var(--muted)` }, `2020 PB ${logPlan.formatTime(r.pb)}`));
    }
    lad.replaceChildren(...kids);
}

// ← on a plan day opens the change menu (planedit.js): skip, swap, push, undo.
// Unavailable actions stay listed, greyed, with the reason.
function renderPlanMenu() {
    const box = $('#pl-menu');
    const m = pl.menu;
    box.hidden = !m;
    if (!m) return;
    const day = planData?.days?.[m.date];
    setText($('#pl-menu-day'), `${logPlan.dayLabel(m.date)} · ${day?.title ?? 'Rest'}`);
    const list = planEdit.menu(planData, m.date, todayKey());
    $('#pl-menu-list').replaceChildren(...list.map((it, i) => htmlEl('div', { class: `pl-mi${i === m.idx ? ' sel' : ''}${it.why ? ' off' : ''}` },
        htmlEl('div', { class: 'tt' }, it.label),
        htmlEl('div', { class: 'ss' }, it.why ?? (it.id === 'undo' ? planEdit.lastUndoable(planData)?.summary ?? '' : '')))));
    setText($('#pl-menu-foot'), planSaving ? 'Saving…' : canEditPlan() ? 'OK changes the plan for good (Undo is here too) · ← or Back closes'
        : 'Read-only here: changes need the TV app with the live plan');
}

// Load a plan day into Setup (its target, boat and notes), today or ahead.
function loadPlanDay(day) {
    if (!day?.preset) { toast(day?.kind === 'lift' ? 'Lift day: nothing to row' : 'Rest day: nothing to load'); return; }
    const { when, ...rest } = day;
    planDay = rest;
    planDayDate = day.date;
    manual = null;
    persist();
    nav = { ...nav, page: 'setup', sel: 'setup', focus: 'screen' };
    toast(`${day.title} loaded into Setup`);
    slog(`plan load ${day.date} ${day.preset}`);
}

function onPlanKey(e) {
    const items = plItems();
    if (pl.menu) {
        const n = planEdit.menu(planData, pl.menu.date, todayKey());
        switch (e.key) {
            case 'ArrowUp': pl.menu = { ...pl.menu, idx: Math.max(0, pl.menu.idx - 1) }; break;
            case 'ArrowDown': pl.menu = { ...pl.menu, idx: Math.min(n.length - 1, pl.menu.idx + 1) }; break;
            case 'ArrowLeft': case 'ArrowRight': pl.menu = null; break;
            case 'Enter': {
                const it = n[pl.menu.idx];
                if (it.why) { toast(it.why); break; }
                const date = pl.menu.date;
                pl.menu = null;
                changePlan(it.id, date);
                break;
            }
            default: return;
        }
        slog(`plan menu ${e.key} -> ${pl.menu ? pl.menu.idx : 'closed'}`);
        queueRender(); e.preventDefault(); return;
    }
    if (pl.view === 'targets') {
        if (e.key === 'ArrowLeft' || e.key === 'Enter') pl.view = 'home';
        else return;
    } else {
        switch (e.key) {
            case 'ArrowUp': pl.idx = Math.max(0, pl.idx - 1); break;
            case 'ArrowDown': pl.idx = Math.min(items.length - 1, pl.idx + 1); break;
            case 'ArrowRight': pl.view = 'targets'; break;
            case 'ArrowLeft': if (items[pl.idx]) pl.menu = { date: items[pl.idx].date, idx: 0 }; break;
            case 'Enter': loadPlanDay(items[pl.idx]); break;
            default: return;
        }
    }
    slog(`plan ${e.key} -> view=${pl.view} idx=${pl.idx}`);
    queueRender(); e.preventDefault();
}

// Header target: the band with a tick for the boat, or the PM5-only boat.
function renderTargetText(t, hasTarget) {
    const el = $('#target-text');
    const rate = Number.isFinite(t.rateLo) ? ` · r${t.rateLo}–${t.rateHi}` : '';
    const key = !hasTarget ? 'none' : t.boatOnly ? `only:${t.boat}` : `band:${t.fast}:${t.slow}:${t.boat}:${rate}`;
    if (el.dataset.key === key) return;
    el.dataset.key = key;
    if (!hasTarget) { el.textContent = 'No target · ↑ sets a boat'; return; }
    if (t.boatOnly) { el.textContent = `Boat ${tvLogic.formatPace(t.boat)} · ±${tvLogic.BOAT_BAND}s`; return; }
    const bar = document.createElement('span'); bar.className = 'band-bar';
    const tick = document.createElement('span'); tick.className = 'band-tick';
    const span = t.slow - t.fast;
    tick.style.left = `${span > 0 ? ((t.boat - t.fast) / span) * 100 : 50}%`;
    bar.append(tick);
    el.replaceChildren(`${tvLogic.formatPace(t.fast)} `, bar, ` ${tvLogic.formatPace(t.slow)}${rate}`);
}

// ---------- connection status ----------
function showConn(title, sub) {
    const box = $('#conn');
    if (!title) { box.hidden = true; return; }
    box.hidden = false;
    setText($('#conn-title'), title);
    setText($('#conn-sub'), sub ?? '');
}

function onNativeState(e) {
    const { state: st, name, message } = e.data || {};
    Object.assign(conn, st === 'connected' ? { text: 'PM5 connected', kind: 'ok' }
        : st === 'scanning' ? { text: 'Looking for the PM5', kind: '' }
        : st === 'connecting' ? { text: 'Connecting…', kind: '' }
        : { text: st === 'error' ? 'Bluetooth problem' : 'PM5 not connected', kind: 'warn' });
    queueRender();
    if (st === 'scanning') showConn('Looking for your PM5…', 'On the PM5: More Options → Turn Wireless ON');
    else if (st === 'connecting') showConn(`Connecting to ${name || 'PM5'}…`);
    else if (st === 'connected') showConn(null);
    else if (st === 'disconnected') showConn('PM5 disconnected', 'Reconnecting…');
    else if (st === 'error') showConn('Bluetooth problem', message || '');
}

const wire = (m) => {
    monitor = m;
    m.addEventListener('connected', () => {
        const events = m.MESSAGE_EVENTS ?? m.constructor.MESSAGE_EVENTS;
        for (const type of events) m.addEventListener(type, onData);
        if (!NATIVE) { showConn(null); $('#connect').textContent = 'Disconnect'; scheduleToolbarHide(); Object.assign(conn, { text: 'PM5 connected', kind: 'ok' }); }
    });
    m.addEventListener('disconnected', () => {
        if (!NATIVE) { $('#connect').textContent = 'Connect'; showToolbar(); Object.assign(conn, { text: 'PM5 not connected', kind: '' }); }
    });
    m.addEventListener('native-state', onNativeState);
    initWakeLock(m);
};

function startNative() {
    const m = new PM5Native();
    wire(m);
    showConn('Starting Bluetooth…');
    m.connect().catch(err => showConn('Bluetooth problem', err.message));
    try { setText($('#rm-version'), `Erg TV ${window.PM5Android.appVersion()}`); } catch { /* old app */ }
}

function startWeb(kind) {
    if (monitor?.connected()) { monitor.disconnect(); return; }
    resetSession();
    let m;
    if (kind === 'mock') {
        m = new PM5Mock({
            loadSamples: () => csvSource.loadFromUrl('../lib/mock-data/concept2-result-44214428.csv'),
            emulate: 'ble', speed: Number(params.get('speed')) || 4, loop: false,
        });
        // The demo recording has no programmed piece; pretend it's a 2000m.
        m.addEventListener('connected', () => onData({ data: { workoutDuration: 2000, workoutDurationType: 0x80, workoutType: 3 } }));
    } else {
        if (!navigator.bluetooth) { showConn('No Bluetooth in this browser', 'Use Chrome or Edge'); return; }
        m = new PM5();
    }
    wire(m);
    m.connect()
        .then(() => { if (!m.connected()) $('#connect').textContent = 'Connect'; })
        .catch(err => showConn('Could not connect', err.message));
}

// ---------- remote / keyboard ----------
function toast(text) {
    let el = $('#toast');
    if (!el) { el = document.createElement('div'); el.id = 'toast'; document.body.appendChild(el); }
    el.textContent = text;
    el.style.opacity = '1';
    clearTimeout(el._t);
    el._t = setTimeout(() => { el.style.opacity = '0'; }, 2200);
}

function changePreset(dir) {
    const cur = target().preset;
    const i = Math.max(0, PRESET_ORDER.indexOf(cur));
    const next = PRESET_ORDER[(i + dir + PRESET_ORDER.length) % PRESET_ORDER.length];
    const pick = tvLogic.pickPreset(next, planDay?.preset);
    manual = pick ? { date: todayKey(), preset: pick, shift: 0, boat: null } : null;
    persist();
    toast(pick ? tvLogic.PRESETS[pick].label : `Your plan: ${planDay.title ?? planDay.label}`);
    queueRender();
}

// ↑/↓ move the pace boat (#29). In a plan mode it stays inside the band;
// in PM5-only mode it is the target and turns off past 3:00. A tap is 0.1s;
// holding the key speeds up to 0.5s steps (tvLogic.boatStepFor).
const boatHold = { key: null, since: 0, last: 0 };
function moveBoat(dir, e) {
    const size = e ? tvLogic.boatStepFor(boatHold, e.key, e.repeat, e.timeStamp || performance.now()) : tvLogic.BOAT_STEP;
    if (!size) return;
    const t = target();
    if (t.preset === 'free') {
        freeBoat = tvLogic.stepBoat(freeBoat, dir, null, size);
        toast(Number.isFinite(freeBoat) ? `Boat ${tvLogic.formatPace(freeBoat)}` : 'Boat off');
    } else {
        if (!Number.isFinite(t.fast)) return;
        const boat = tvLogic.stepBoat(t.boat, dir, { fast: t.fast, slow: t.slow }, size);
        manual = { date: todayKey(), preset: manual?.preset ?? null, shift: manual?.shift ?? 0, boat };
        toast(boat === t.boat ? `Boat ${tvLogic.formatPace(boat)} (edge of the band)` : `Boat ${tvLogic.formatPace(boat)}`);
    }
    persist();
    queueRender();
}

// Locked while a piece is under way, so a bumped remote can't change the
// target mid-piece. Free during rest, before the first stroke and after.
const arrowsLocked = (key) => {
    // PM5-only warm-ups are one long piece, so the boat can move while rowing.
    if ((key === 'ArrowUp' || key === 'ArrowDown') && target().preset === 'free') return false;
    const p = tracker.current;
    return !!p && tracker.working && !tracker.finished && !!p.last && (p.last.d - p.origin.d) > 20;
};

// Remote Back (Android: MainActivity asks here first; desktop: Esc).
// Returns true when the page used it, false when the app should close.
window.ergtvBack = () => {
    closeMenu();                 // its "Other pages": straight on to the strip
    // Back closes the plan change menu first.
    if (nav.page === 'plan' && nav.focus === 'screen' && pl.menu) { pl.menu = null; queueRender(); return true; }
    const r = navLogic.key(nav, 'Back', { phase: phaseNow(), now: Date.now() });
    nav = r.nav;
    slog(`nav back -> focus=${nav.focus} page=${nav.page}${r.action ? ` ${r.action}` : ''}`);
    queueRender();
    return r.action !== 'close';
};

// ---------- button test (keytest.js) ----------
// Yellow on Setup or in the remote menu, before the first stroke. While it's
// open MainActivity
// sends every key here (window.ergtvKey) instead of to the page.
let keyTest = null;              // keyTestLogic state while open

function openKeyTest() {
    keyTest = keyTestLogic.initial();
    closeMenu();
    if (NATIVE) window.PM5Android.keyTest?.(true);
    slog('button test open');
    renderKeyTest();
}

function closeKeyTest() {
    if (!keyTest) return;
    slog(`button test closed seen=${keyTest.seen.join(',')} other=${keyTest.other.join(',')}`);
    keyTest = null;
    if (NATIVE) window.PM5Android.keyTest?.(false);
    renderKeyTest();
}

window.ergtvKey = (name) => {
    if (!keyTest) return;
    if (name === 'KEYCODE_BACK') { closeKeyTest(); return; }
    keyTest = keyTestLogic.press(keyTest, name);
    renderKeyTest();
};

function renderKeyTest() {
    $('#keytest').hidden = !keyTest;
    if (!keyTest) return;
    const { seen, other, last } = keyTest;
    setText($('#kt-label'), last?.label ?? 'Press a button');
    setText($('#kt-name'), last && last.name !== last.label ? last.name : '');
    $('#kt-groups').replaceChildren(...keyTestLogic.GROUPS.map(g => {
        const row = document.createElement('div');
        row.className = 'kt-row';
        const cap = document.createElement('div');
        cap.className = 'cap';
        cap.textContent = g.cap;
        row.append(cap, ...g.buttons.map(b => {
            const el = document.createElement('div');
            el.className = 'kt-key';
            el.classList.toggle('on', seen.includes(b.id));
            el.textContent = b.label;
            return el;
        }));
        return row;
    }));
    setText($('#kt-other'), other.length ? `Other keys seen: ${other.join(', ')}` : '');
}

// A desktop browser has no Android key names: enough of them to try the page.
const BROWSER_KEYS = { ArrowUp: 'DPAD_UP', ArrowDown: 'DPAD_DOWN', ArrowLeft: 'DPAD_LEFT', ArrowRight: 'DPAD_RIGHT', Enter: 'DPAD_CENTER', Escape: 'BACK' };

function onKey(e) {
    nudgeToolbar();
    if (keyTest) {
        if (!NATIVE && !e.repeat) window.ergtvKey(`KEYCODE_${BROWSER_KEYS[e.key] ?? e.key.toUpperCase()}`);
        e.preventDefault(); return;
    }
    if (e.key === 'Escape' || e.key === 'GoBack' || e.key === 'BrowserBack') {
        if (!window.ergtvBack() && !NATIVE) toast('Back again would close the app on the TV');
        e.preventDefault(); return;
    }
    if (e.key === remoteMenuLogic.YELLOW && (menu || nav.page === 'setup') && phaseNow() === 'setup') {
        if (!e.repeat) openKeyTest();
        e.preventDefault(); return;
    }
    if (menu) {
        const dir = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' }[e.key];
        // A labelled arrow closes the menu and does its job on the page.
        if (!dir || !menu[dir]) {
            if (e.key === 'Enter' && !e.repeat) closeMenu();
            e.preventDefault(); return;
        }
        closeMenu();
    }
    // The strip has the focus: arrows pick a page, OK opens it.
    if (nav.focus === 'strip') {
        const r = navLogic.key(nav, e.key, { phase: phaseNow(), now: Date.now() });
        nav = r.nav;
        if (r.action === 'locked') toast('Pages unlock after the last piece');
        if (r.handled) { slog(`nav ${e.key} -> page=${nav.page} sel=${nav.sel} focus=${nav.focus}`); queueRender(); e.preventDefault(); return; }
    }
    if (tracker.finished || session.finishedAt) slog(`key ${e.key} page=${nav.page} finished=${tracker.finished} asking=${rpeAsking()}`);
    if (nav.page === 'finish') { onFinishKey(e); return; }
    if (nav.page === 'setup') { onSetupKey(e); return; }
    if (nav.page === 'log') { onLogKey(e); return; }
    if (nav.page === 'plan') { onPlanKey(e); return; }
    onRaceKey(e);
}

// ---------- remote menu (remotemenu.js) ----------
let menu = null;                 // the labels while it's open
let menuPage = null;             // the page it was opened on
let menuTimer = null;
const MENU_MS = 20000;

function openMenu() {
    const t = target();
    const views = zone2Logic.unlocked(t.preset);
    const boat = t.preset === 'free' || Number.isFinite(t.fast);
    if (navLogic.locked(phaseNow())) {
        toast(remoteMenuLogic.rowingHint({ resting: tvLogic.isRest(state.workoutState), boat, boatOnly: t.preset === 'free', views }));
        return;
    }
    const like = suggestion();
    menu = remoteMenuLogic.labels({
        page: nav.page, phase: phaseNow(), ideas: showingWods(t), boat, views,
        suggest: like ? tvLogic.PRESETS[like.preset].label : null,
        compare: !!lastFinish?.saved?.ok,
    });
    menuPage = nav.page;
    clearTimeout(menuTimer);
    menuTimer = setTimeout(closeMenu, MENU_MS);
    slog(`menu open page=${nav.page}`);
    renderMenu();
}

function closeMenu() {
    if (!menu) return;
    menu = null;
    clearTimeout(menuTimer);
    renderMenu();
}

function renderMenu() {
    const el = $('#remote-menu');
    el.hidden = !menu;
    if (!menu) return;
    for (const dir of ['up', 'down', 'left', 'right']) {
        const key = el.querySelector(`.rm-key[data-dir="${dir}"]`);
        key.hidden = !menu[dir];
        el.querySelector(`path[data-dir="${dir}"]`).classList.toggle('off', !menu[dir]);
        setText(key.querySelector('b'), menu[dir]?.[0] ?? '');
        setText(key.querySelector('span'), menu[dir]?.[1] ?? '');
    }
    $('#rm-yellow').hidden = !menu.yellow;
}

// Finish: arrows and digits pick the RPE, OK saves the session.
function onFinishKey(e) {
    if (rpeAsking()) {
        const step = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[e.key];
        const digit = summaryLogic.rpeFromKey(e.key);
        if (step || digit || e.key === 'Enter') {
            if (step) session.rpe = summaryLogic.stepRpe(session.rpe, step);
            else if (digit) session.rpe = digit;
            else confirmRpe();
            slog(`RPE key ${e.key}`);
            queueRender(); e.preventDefault(); return;
        }
    }
    const v = lastFinish;
    if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && v?.saved?.ok) {
        finishTab = ($('#page-finish').dataset.view === 'compare') ? 'pieces' : 'compare';
        queueRender(); e.preventDefault(); return;
    }
    if (e.key === 'Enter') { if (!e.repeat) openMenu(); e.preventDefault(); }
}

// Setup: ← → session type, ↑ ↓ the pace boat (or workout ideas in PM5 only).
function onSetupKey(e) {
    switch (e.key) {
        case 'ArrowLeft': changePreset(-1); break;
        case 'ArrowRight': {
            const like = suggestion();
            if (like) takeSuggestion(like); else changePreset(1);
            break;
        }
        case 'ArrowUp':
            if (showingWods(target())) { wodBucket = Math.max(0, wodBucket - 1); queueRender(); }
            else moveBoat(-1, e);                     // faster
            break;
        case 'ArrowDown':
            if (showingWods(target())) { wodBucket = Math.min(wodLogic.BUCKETS.length - 1, wodBucket + 1); queueRender(); }
            else moveBoat(1, e);                      // slower
            break;
        // OK installs a waiting update, else it opens the remote menu. Not on a
        // repeat, so the OK that opened this page can't start an install.
        case 'Enter':
            if (e.repeat) break;
            if (updateOffered()) window.PM5Android.updateInstall(); else openMenu();
            break;
        case 'f': if (!NATIVE) toggleFullscreen(); break;
        default: return;
    }
    e.preventDefault();
}

// Race: the boat between pieces, coaching cards in a long rest.
function onRaceKey(e) {
    const side = e.key === 'ArrowLeft' || e.key === 'ArrowRight';
    // Zone 2 and Just Row: ← → switch views, even while rowing (coaching
    // cards keep ← → while they're up).
    if (side && !coach.shown && zone2Logic.unlocked(target().preset)) {
        z2View = zone2Logic.step(zone2Logic.shown(z2View, target().preset), e.key === 'ArrowRight' ? 1 : -1);
        saved.z2View = z2View;
        persist();
        toast(zone2Logic.NAMES[z2View]);
        queueRender(); e.preventDefault(); return;
    }
    // Everything else is locked to the numbers, so a bumped remote can't
    // turn a threshold piece or the 2k into a game.
    if (side && !coach.shown && phaseNow() !== 'setup') {
        toast(`Views locked · ${target().label ?? 'this session'}`);
        e.preventDefault(); return;
    }
    if (e.key.startsWith('Arrow') && arrowsLocked(e.key)) {
        toast('Remote locked while rowing. Change it in the rest.');
        e.preventDefault();
        return;
    }
    const longRest = tvLogic.isRest(state.workoutState) && !tracker.finished
        && coachLogic.visible({ resting: true, restSeconds: tracker.restSeconds, restLeft: state.restTime, dismissed: false });
    if (coach.shown && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        coach.page += e.key === 'ArrowRight' ? 1 : -1;
        queueRender(); e.preventDefault(); return;
    }
    if (longRest && e.key === 'Enter') {
        coach.dismissed = !coach.dismissed;
        queueRender(); e.preventDefault(); return;
    }
    switch (e.key) {
        case 'ArrowLeft':
        case 'ArrowRight':
            // before the first stroke only; the session type lives on Setup
            if (phaseNow() === 'setup') changePreset(e.key === 'ArrowRight' ? 1 : -1);
            break;
        case 'ArrowUp': moveBoat(-1, e); break;
        case 'ArrowDown': moveBoat(1, e); break;
        case 'Enter': if (!e.repeat) openMenu(); break;
        case 'f': if (!NATIVE) toggleFullscreen(); break;
        default: return;
    }
    e.preventDefault();
}

// ---------- desktop toolbar ----------
let hideTimer = null;
const showToolbar = () => { document.body.classList.remove('toolbar-hidden'); clearTimeout(hideTimer); };
const scheduleToolbarHide = () => {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
        if (monitor?.connected() && !$('#toolbar').matches(':hover')) document.body.classList.add('toolbar-hidden');
    }, 4000);
};
const nudgeToolbar = () => { if (NATIVE) return; showToolbar(); if (monitor?.connected()) scheduleToolbarHide(); };
const toggleFullscreen = () => {
    if (document.fullscreenElement) document.exitFullscreen?.();
    else document.documentElement.requestFullscreen?.().catch(() => {});
};

// ---------- startup ----------
document.addEventListener('DOMContentLoaded', () => {
    document.addEventListener('keydown', onKey);
    loadPlan();
    render();
    // clock, the strip's 5s idle timeout and the RPE countdown
    setInterval(() => { nav = navLogic.tick(nav, Date.now()); queueRender(); }, 1000);

    if (NATIVE) {
        startNative();
        try { window.PM5Android.updateCheck?.(); } catch { /* old app */ }
        return;
    }

    document.body.classList.add('has-toolbar');
    $('#toolbar').hidden = false;
    document.addEventListener('mousemove', nudgeToolbar);
    $('#fullscreen').addEventListener('click', toggleFullscreen);
    $('#connect').addEventListener('click', () => startWeb($('#transport').value));
    if (!navigator.bluetooth) $('#transport').value = 'mock';
    showConn('Click Connect to pair with your PM5', 'Or pick Demo workout to try it');
    if (params.has('demo')) { $('#transport').value = 'mock'; startWeb('mock'); }
});

// Console/test hook: pm5tv.inject({ elapsedTime: 10, distance: 45 })
// pm5tv.showSaved(file) opens Finish's compare view on a saved session file
// (visual/shoot.mjs uses it, since a whole workout can't be replayed there).
window.pm5tv = {
    inject: data => onData({ data }), reset: resetSession, tracker, session: () => session, render: queueRender,
    showSaved(file) {
        lastSaved = file;
        lastFinish = { summary: file, target: target(), rpe: file.rpe, asking: false, saving: false, saved: { ok: true, name: 'visual' } };
        finishTab = 'compare';
        nav = { ...nav, page: 'finish', sel: 'finish', focus: 'screen' };
        queueRender();
    },
};
