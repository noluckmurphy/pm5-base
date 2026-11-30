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
const PLAN_URL = 'https://noluckmurphy.github.io/pm5-base/tv/today.json';
const STORAGE_KEY = 'erg-tv-v2';
const PRESET_ORDER = ['threshold', 'max', 'test', 'zone2', 'free'];

// ---------- persisted per-browser state (safe if storage is blocked) ----------
const store = {
    load() { try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}'); } catch { return {}; } },
    save(v) { try { localStorage.setItem(STORAGE_KEY, JSON.stringify(v)); } catch { /* ignore */ } },
};
const saved = store.load();

const todayKey = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

// ---------- targets: plan for today, remote override on top ----------
let planDay = null;                      // from today.json
let planDays = {};                       // every day in today.json (the 2k countdown)
let planSource = 'none';                 // 'live' | 'bundled' | 'none'
let manual = saved.manual?.date === todayKey() ? saved.manual : null;   // { date, preset, shift, boat }
let freeBoat = Number.isFinite(saved.freeBoat) ? saved.freeBoat : null;  // PM5-only boat, kept across days
const hrBounds = saved.hrBounds ?? [...tvLogic.DEFAULT_HR_BOUNDS];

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

const persist = () => store.save({ ...saved, manual, hrBounds, freeBoat, pm5Splits: tracker.knownSplits, lastPreset: target().preset });

async function loadPlan() {
    const urls = NATIVE || location.hostname.endsWith('github.io') ? [`${PLAN_URL}?t=${Date.now()}`, 'today.json'] : ['today.json'];
    for (const url of urls) {
        try {
            const res = await fetch(url, { cache: 'no-store' });
            if (!res.ok) continue;
            const plan = await res.json();
            planDay = plan.days?.[todayKey()] ?? null;
            planDays = plan.days ?? {};
            planSource = url.startsWith('http') ? 'live' : 'bundled';
            queueRender();
            return;
        } catch { /* offline: try the bundled copy */ }
    }
}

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

// ---------- breakdown ----------
// The PM5's programmed piece before the first stroke (on the starting
// block), or null for Just Row / nothing programmed yet.
function armedChunk() {
    if (tracker.pieces.length || tracker.finished || tracker.program.workoutDurationType === undefined) return null;
    const chunk = splitsLogic.chunkFor(tracker.program.workoutDuration, tracker.program.workoutDurationType, tracker.knownSplits);
    return chunk.total > 0 ? chunk : null;
}

// Experiment (Nov 30 2026): while a single piece sits programmed on the PM5,
// have the TV app ask the PM5 its read-only settings once and log the
// answers, to find out whether any of them carries the split length before
// the first stroke. Logged with the programme so the answers can be matched.
let probeKey = null, probeTimer = null;
function maybeProbe() {
    const p = tracker.program;
    const armed = armedChunk();
    const key = armed ? `${p.workoutType}:${armed.kind}:${armed.total}` : null;
    if (!key || key === probeKey || !window.PM5Android?.probeCsafe) return;
    if (!SINGLE_PIECE_TYPES.includes(p.workoutType)) return;
    probeKey = key;
    clearTimeout(probeTimer);
    probeTimer = setTimeout(() => {
        if (tracker.pieces.length) return;    // already rowing
        console.log(`[ergtv] csafe probe for programme ${key} (known split ${tracker.knownSplits?.[`${armed.kind}:${armed.total}`] ?? 'none'})`);
        try { window.PM5Android.probeCsafe(key); } catch (e) { console.log(`[ergtv] csafe probe failed ${e}`); }
    }, 2000);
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
    $('.live-tile.hr').dataset.zone = String(zone);
    setText($('#hr'), zone ? String(s.heartRate) : '--');
    setText($('#hr-zone'), zone ? `Zone ${zone}` : 'No strap');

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
    maybeProbe();
    renderStrip();
    for (const pg of navLogic.PAGES) $(`#${pageEl[pg]}`).hidden = nav.page !== pg;
    if (nav.page === 'race') {
        renderBreakdown(t, hasTarget);
        renderLive(t, hasTarget);
        renderCoach(t);
    } else if (nav.page === 'setup') {
        renderSetup(t, hasTarget, chunk, diff);
        renderWods(t);
    } else {
        renderFinish();
    }
}

// ---------- pages and the strip (nav.js) ----------
const pageEl = { setup: 'page-setup', race: 'board', finish: 'page-finish' };
let nav = navLogic.initial();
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
        : manual?.preset ? 'picked on the remote' : planDay ? 'from your plan' : 'no plan for today';
    setText($('#su-sub'), `${d.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'short' })} · ${src}`);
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
    setText($('#su-hr'), `${hrBounds[0]}–${hrBounds[1] - 1}`);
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
        if (diff.length) { pm5.dataset.kind = 'warn'; setText($('#su-pm5-text'), `PM5 doesn't match the plan: ${diff.join(' · ')}`); }
        else { pm5.dataset.kind = 'ok'; setText($('#su-pm5-text'), `PM5: ${what}${rest}${piece ? ' · matches the plan' : ''}`); }
    }

    setText($('#su-type'), kind);
    setText($('#su-boat-big'), Number.isFinite(t.boat) ? tvLogic.formatPace(t.boat) : 'Off');
    setText($('#su-boat-note'), !Number.isFinite(t.boat) ? (t.preset === 'free' ? '↑ sets one at 2:10' : '')
        : t.boatOnly ? `±${tvLogic.BOAT_BAND}s band` : Math.abs(t.boat - tvLogic.bandMid(t.fast, t.slow)) < 0.05 ? 'middle of the band' : 'inside the band');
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
    const today = lastSaved?.startedAt === key ? lastSaved : v.summary;
    const files = recentFiles();
    const last = compareLogic.pickLast(today, files);
    const zone = [hrBounds[0], hrBounds[1] - 1];
    const rows = compareLogic.rows(today, last, zone);
    const data = {
        today, last, rows, zone, verdict: last ? compareLogic.verdict(rows) : null,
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
    const lastName = c.last ? `Last ${tvLogic.PRESETS[c.last.plan?.preset]?.label ?? 'row'} · ${fmtDate(c.last.startedAt)}` : 'No earlier row on the TV';
    setText($('#cmp-with'), lastName);
    setText($('#cmp-last-h'), c.last ? fmtDate(c.last.startedAt) : '');
    const key = JSON.stringify(c.rows.map(r => [r.key, r.today, r.last, r.change]));
    const rowsEl = $('#cmp-rows');
    if (rowsEl.dataset.key !== key) {
        rowsEl.dataset.key = key;
        rowsEl.replaceChildren(...c.rows.map(r => {
            const row = document.createElement('div'); row.className = 'cmp-row';
            const cell = (cls, text) => { const sp = document.createElement('span'); sp.className = cls; sp.textContent = text; return sp; };
            const td = cell('td', cmpValue(r.key, r.today)); td.dataset.k = r.key;
            const ch = cell('ch', c.last && r.change ? r.change : ''); ch.dataset.c = r.change ?? '';
            row.append(cell('lab', r.label), td, cell('ls', c.last ? cmpValue(r.key, r.last) : ''), ch);
            return row;
        }));
    }
    const pace = c.rows.find(r => r.key === 'pace');
    const boat = t.plan?.boat;
    setText($('#cmp-note'), pace?.change === 'easier' && Number.isFinite(boat)
        ? `Pace was ${(pace.today - pace.last).toFixed(1)}s easier on purpose: the boat was set to ${tvLogic.formatPace(boat)}.`
        : v.rpe ? `RPE ${v.rpe} · ${summaryLogic.rpeWord(v.rpe)} · saved to your Erg TV log ✓` : 'Saved to your Erg TV log ✓');
    const vd = c.verdict;
    $('#cmp-verdict').dataset.tone = vd?.tone ?? 'same';
    setText($('#cmp-word'), vd?.word ?? (c.last ? 'Logged' : 'First one'));
    setText($('#cmp-line'), vd?.line ?? (c.last ? '' : 'Next time this kind of row gets compared with today.'));
    setText($('#cmp-chart-h'), c.last ? `Heart rate · today vs ${fmtDate(c.last.startedAt)}` : 'Heart rate · today');
    drawHrChart(c);
    $('#cmp-test').hidden = !c.test;
    if (c.test) {
        setText($('#cmp-test-h'), `2k test · ${fmtDate(c.test.date + 'T12:00:00')}`);
        setText($('#cmp-test-proj'), c.proj ? `Projected ${tvLogic.formatClock(c.proj.lo)}–${tvLogic.formatClock(c.proj.hi)}` : 'Projection after a broken 2k');
        setText($('#cmp-test-days'), c.test.days === 0 ? 'Today' : `${c.test.days} day${c.test.days === 1 ? '' : 's'}`);
    }
}

// HR over the workout: today solid, last time dashed, Zone 2 band shaded.
function drawHrChart(c) {
    const svg = $('#cmp-chart');
    const key = c.today.startedAt + (c.last?.startedAt ?? '');
    if (svg.dataset.key === key) return;
    svg.dataset.key = key;
    const thin = (series) => {
        // one point per half minute, averaged, so long rows stay light
        const out = new Map();
        for (const p of series) { const k = Math.round(p.min * 2) / 2; const o = out.get(k) ?? { s: 0, n: 0 }; o.s += p.hr; o.n++; out.set(k, o); }
        return [...out].map(([min, o]) => ({ min, hr: o.s / o.n })).sort((a, b) => a.min - b.min);
    };
    const a = thin(compareLogic.hrSeries(c.today));
    const b = c.last ? thin(compareLogic.hrSeries(c.last)) : [];
    const all = [...a, ...b];
    if (!all.length) { svg.replaceChildren(); return; }
    const W = 480, H = 170, L = 6, R = 40, T = 10, B = 22;
    const maxMin = Math.max(...all.map(p => p.min), (c.today.totals?.time ?? 0) / 60, (c.last?.totals?.time ?? 0) / 60, 1);
    const lo = Math.min(c.zone[0] - 8, ...all.map(p => p.hr)), hi = Math.max(c.zone[1] + 6, ...all.map(p => p.hr));
    const x = m => L + (m / maxMin) * (W - L - R), y = h => T + (1 - (h - lo) / (hi - lo)) * (H - T - B);
    const NS = 'http://www.w3.org/2000/svg';
    const el = (tag, attrs, text) => { const e = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); if (text) e.textContent = text; return e; };
    const line = (pts, attrs) => el('polyline', { points: pts.map(p => `${x(p.min).toFixed(1)},${y(p.hr).toFixed(1)}`).join(' '), fill: 'none', ...attrs });
    svg.replaceChildren(
        el('rect', { x: L, y: y(c.zone[1]), width: W - L - R, height: y(c.zone[0]) - y(c.zone[1]), fill: 'rgba(61,220,151,.13)' }),
        el('text', { x: W - R + 4, y: y(c.zone[1]) + 4, fill: '#3ddc97' }, String(c.zone[1])),
        el('text', { x: W - R + 4, y: y(c.zone[0]) + 4, fill: '#3ddc97' }, String(c.zone[0])),
        ...(b.length ? [line(b, { stroke: '#8d9bb5', 'stroke-width': 2, 'stroke-dasharray': '6 5' })] : []),
        line(a, { stroke: '#ff5a5f', 'stroke-width': 3.5, 'stroke-linejoin': 'round' }),
        el('text', { x: L, y: H - 4 }, '0'),
        el('text', { x: W - R, y: H - 4, 'text-anchor': 'end' }, `${Math.round(maxMin)} min`),
    );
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
    try { setText($('#help-version'), `App ${window.PM5Android.appVersion()}`); } catch { /* old app */ }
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
let helpTimer = null;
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
    manual = { date: todayKey(), preset: next, shift: 0, boat: null };
    persist();
    toast(tvLogic.PRESETS[next].label);
    queueRender();
}

// ↑/↓ move the pace boat (#29). In a plan mode it stays inside the band;
// in PM5-only mode it is the target and turns off past 3:00.
function moveBoat(dir) {
    const t = target();
    if (t.preset === 'free') {
        freeBoat = tvLogic.stepBoat(freeBoat, dir);
        toast(Number.isFinite(freeBoat) ? `Boat ${tvLogic.formatPace(freeBoat)}` : 'Boat off');
    } else {
        if (!Number.isFinite(t.fast)) return;
        const boat = tvLogic.stepBoat(t.boat, dir, { fast: t.fast, slow: t.slow });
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
    const r = navLogic.key(nav, 'Back', { phase: phaseNow(), now: Date.now() });
    nav = r.nav;
    slog(`nav back -> focus=${nav.focus} page=${nav.page}${r.action ? ` ${r.action}` : ''}`);
    queueRender();
    return r.action !== 'close';
};

function onKey(e) {
    nudgeToolbar();
    if (e.key === 'Escape' || e.key === 'GoBack' || e.key === 'BrowserBack') {
        if (!window.ergtvBack() && !NATIVE) toast('Back again would close the app on the TV');
        e.preventDefault(); return;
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
    onRaceKey(e);
}

const toggleHelp = () => {
    const h = $('#help');
    h.hidden = !h.hidden;
    clearTimeout(helpTimer);
    if (!h.hidden) helpTimer = setTimeout(() => { h.hidden = true; }, 10000);
};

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
    if (e.key === 'Enter') { toggleHelp(); e.preventDefault(); }
}

// Setup: ← → session type, ↑ ↓ the pace boat (or workout ideas in PM5 only).
function onSetupKey(e) {
    switch (e.key) {
        case 'ArrowLeft': changePreset(-1); break;
        case 'ArrowRight': changePreset(1); break;
        case 'ArrowUp':
            if (showingWods(target())) { wodBucket = Math.max(0, wodBucket - 1); queueRender(); }
            else moveBoat(-1);                        // faster
            break;
        case 'ArrowDown':
            if (showingWods(target())) { wodBucket = Math.min(wodLogic.BUCKETS.length - 1, wodBucket + 1); queueRender(); }
            else moveBoat(1);                         // slower
            break;
        case 'Enter': toggleHelp(); break;
        case 'f': if (!NATIVE) toggleFullscreen(); break;
        default: return;
    }
    e.preventDefault();
}

// Race: the boat between pieces, coaching cards in a long rest.
function onRaceKey(e) {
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
            else toast('Session type is on Setup');
            break;
        case 'ArrowUp': moveBoat(-1); break;
        case 'ArrowDown': moveBoat(1); break;
        case 'Enter': toggleHelp(); break;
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
window.pm5tv = { inject: data => onData({ data }), reset: resetSession, tracker };
