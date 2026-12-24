// Walks Erg TV with the remote and checks the layout of every screen it finds.
//
//   node visual/walk.mjs             walk, fail on any problem not in known.json
//   node visual/walk.mjs --accept    write today's problems to known.json
//   node visual/walk.mjs setup race  only those starting points
//
// shoot.mjs only sees the scenes someone thought to add. On Dec 24 2026 the
// help card shipped running off the bottom of the TV under the "PM5
// disconnected" banner, because no scene had either one open. So this starts
// from each situation below, presses every remote key (and holds OK), and
// keeps going from each new screen up to DEPTH presses deep. Every distinct
// screen is saved to visual/out/walk/ and measured:
//   off-screen    text runs past the edge of the TV
//   cut-off       text is clipped by its own box, or runs out of its panel
//   half-covered  another layer hides part of a line of text and not the rest
//   tiny          text under MIN_VH of the screen height
// A toast is allowed to cover things: it goes away by itself.

import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCENES, serve, settle, openTv, launch, toPage } from './shoot.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'out/walk');
const KNOWN = join(HERE, 'known.json');
const DEPTH = 2;
const MIN_VH = 1.9;             // 20px on a 1080p TV
const KEYS = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter', 'Escape', 'hold Enter'];

const args = process.argv.slice(2);
const accept = args.includes('--accept');
const only = args.filter(a => !a.startsWith('--'));

const lost = (page) => page.evaluate(() => window.pm5native.onState('disconnected', '{}'));
const inject = (page, list) => page.evaluate((l) => l.forEach(d => window.pm5tv.inject(d)), list);
// Rowed all of a 1500m rep and into its rest: the coaching cards come up.
const rest = async (page) => {
    await SCENES.race(page);
    await inject(page, [
        { elapsedTime: 346, distance: 1500, workoutState: 1, currentPace: 115.4, strokeRate: 26, heartRate: 158, intervalCount: 0, strokeState: 2 },
        { elapsedTime: 0, distance: 0, workoutState: 3, restTime: 240, restDistance: 0, intervalCount: 1, heartRate: 150 },
    ]);
};
const STARTS = {
    'setup': SCENES.setup,
    'setup-pm5-lost': lost,
    'setup-suggest': SCENES['setup-suggest'],
    'setup-update': SCENES['setup-update'],
    'race': SCENES.race,
    'race-pm5-lost': async (page) => { await SCENES.race(page); await lost(page); },
    'rest': rest,
    'zone2': SCENES['z2-rhythm'],
    // Workout over, not rated yet.
    'finish-rpe': async (page) => { await rest(page); await inject(page, [{ workoutState: 10 }]); },
    'finish-saved': SCENES['finish-compare'],
    'log': toPage(3),
    'plan': toPage(4),
};

// Runs in the page: every line of text on screen, and what is wrong with it.
export function audit(minVh) {
    const W = innerWidth, H = innerHeight, TOL = 1.5, found = [];
    const style = document.createElement('style');
    style.textContent = '* { pointer-events: auto !important; }';     // so elementFromPoint sees every layer
    document.head.append(style);
    const shown = (el) => {
        for (let e = el; e; e = e.parentElement) { const s = getComputedStyle(e); if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false; }
        return true;
    };
    const where = (el) => { const e = el.closest('[id]'); return e ? `#${e.id}` : el.tagName.toLowerCase(); };
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const text = n.textContent.trim();
        const el = n.parentElement;
        if (!text || !el || ['SCRIPT', 'STYLE'].includes(el.tagName) || el.closest('#toast') || !shown(el)) continue;
        const cs = getComputedStyle(el);
        const range = document.createRange();
        range.selectNodeContents(n);
        const add = (kind) => { if (!found.some(f => f.kind === kind && f.at === where(el) && f.text === text)) found.push({ kind, at: where(el), text: text.slice(0, 60) }); };
        if (parseFloat(cs.fontSize) < H * minVh / 100) add('tiny');
        for (const r of range.getClientRects()) {
            if (r.width < 1 || r.height < 1) continue;
            // The line box is taller than the letters: judge the middle of it.
            const top = r.top + r.height * .2, bottom = r.bottom - r.height * .2;
            if (r.left < -TOL || r.right > W + TOL || top < -TOL || bottom > H + TOL) { add('off-screen'); continue; }
            let cut = false;
            for (let e = el; e && e !== document.body && !cut; e = e.parentElement) {
                const s = getComputedStyle(e), b = e.getBoundingClientRect();
                if (e instanceof SVGElement && e.tagName !== 'svg') continue;
                const clips = s.overflowX !== 'visible' || s.overflowY !== 'visible';
                const panel = ['fixed', 'absolute'].includes(s.position) && s.backgroundColor !== 'rgba(0, 0, 0, 0)';
                if ((clips || panel) && (r.left < b.left - TOL || r.right > b.right + TOL || top < b.top - TOL || bottom > b.bottom + TOL)) cut = true;
                if (s.position === 'fixed') break;
            }
            if (cut) add('cut-off');
            // Sample along the line: hidden in some places and not others?
            const y = (top + bottom) / 2, steps = Math.max(3, Math.min(24, Math.round(r.width / 12)));
            let hid = 0, seen = 0;
            for (let i = 0; i < steps; i++) {
                const x = r.left + r.width * (i + .5) / steps;
                // The layers above the text at this point, down to the text itself.
                const stack = document.elementsFromPoint(x, y).filter(e => !e.closest('#toast'));
                let over = false;
                for (const e of stack) {
                    if (e === el || el.contains(e) || e.contains(el)) break;
                    const bg = getComputedStyle(e).backgroundColor.match(/[\d.]+/g)?.map(Number) ?? [0, 0, 0, 0];
                    if ((bg[3] ?? 1) > .3) { over = true; break; }
                }
                if (over) hid++; else seen++;
            }
            if (hid && seen) add('half-covered');
        }
    }
    style.remove();
    return found;
}

// What makes two screens the same: the texts and highlights that are up.
const signature = (page) => page.evaluate(() => {
    const t = document.querySelector('#toast'); if (t) t.style.display = 'none';
    const s = document.body.innerText + [...document.querySelectorAll('[class*=sel], .on, [data-view], [data-focus]')].filter(e => e.offsetParent).map(e => e.className + e.dataset.view + e.dataset.focus).join();
    if (t) t.style.display = '';
    return s;
});

async function press(page, key) {
    if (key === 'hold Enter') {
        await page.evaluate(() => {
            for (const [repeat, at] of [[false, 5000], [true, 5500], [true, 6050]]) {
                const e = new KeyboardEvent('keydown', { key: 'Enter', repeat });
                Object.defineProperty(e, 'timeStamp', { value: at });
                document.dispatchEvent(e);
            }
            document.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter' }));
        });
    } else await page.keyboard.press(key);
    await settle(page);
}

async function walk(browser, origin, start) {
    const seen = new Set(), problems = [], shots = [];
    const queue = [[]];
    while (queue.length) {
        const path = queue.shift();
        const { ctx, page } = await openTv(browser, origin);
        const errors = [];
        page.on('pageerror', e => errors.push(e.message));
        await STARTS[start](page);
        await settle(page);
        for (const k of path) await press(page, k);
        const sig = await signature(page);
        if (!seen.has(sig)) {
            seen.add(sig);
            const name = [start, ...path.map(k => k.replace('Arrow', '').replace(' ', '-').toLowerCase())].join('_');
            const list = await page.evaluate(audit, MIN_VH);
            for (const e of errors) list.push({ kind: 'error', at: 'page', text: e });
            await page.evaluate(() => { const t = document.querySelector('#toast'); if (t) t.style.opacity = '0'; });
            writeFileSync(join(OUT, `${name}.png`), await page.screenshot({ animations: 'disabled' }));
            shots.push({ name, n: list.length });
            for (const f of list) problems.push({ ...f, screen: name });
            if (path.length < DEPTH) for (const k of KEYS) queue.push([...path, k]);
        }
        await ctx.close();
    }
    return { problems, shots };
}

async function main() {
    const starts = only.length ? only : Object.keys(STARTS);
    const unknown = starts.filter(n => !STARTS[n]);
    if (unknown.length) { console.error(`unknown starting point: ${unknown.join(', ')}`); process.exit(2); }
    if (accept && only.length) { console.error('--accept needs a full walk'); process.exit(2); }
    rmSync(OUT, { recursive: true, force: true }); mkdirSync(OUT, { recursive: true });
    const srv = await serve();
    const origin = `http://127.0.0.1:${srv.address().port}`;
    const browser = await launch();
    const all = [];
    let screens = 0;
    try {
        const todo = [...starts];
        await Promise.all(Array.from({ length: 4 }, async () => {
            for (let s = todo.shift(); s; s = todo.shift()) {
                const { problems, shots } = await walk(browser, origin, s);
                screens += shots.length;
                all.push(...problems);
                console.log(`${s}: ${shots.length} screens`);
            }
        }));
    } finally { await browser.close(); srv.close(); }

    // The same problem on many screens is one problem.
    const id = (p) => `${p.kind} ${p.at} ${p.text.replace(/\d+/g, '#')}`;    // paces and dates differ from screen to screen
    const uniq = new Map();
    for (const p of all.sort((a, b) => a.screen.length - b.screen.length || (a.screen < b.screen ? -1 : 1))) if (!uniq.has(id(p))) uniq.set(id(p), p);
    if (accept) {
        writeFileSync(KNOWN, `${JSON.stringify([...uniq.keys()].sort(), null, 2)}\n`);
        console.log(`\n${uniq.size} problem(s) written to visual/known.json`);
        return;
    }
    const known = new Set(existsSync(KNOWN) ? JSON.parse(readFileSync(KNOWN, 'utf8')) : []);
    const fresh = [...uniq.values()].filter(p => !known.has(id(p)));
    console.log(`\n${screens} screens, ${uniq.size} problem(s), ${fresh.length} new`);
    for (const p of fresh) console.log(`  ${p.kind.padEnd(12)} ${p.at}  "${p.text}"  (${p.screen}.png)`);
    const fixed = only.length ? [] : [...known].filter(k => !uniq.has(k));
    if (fixed.length) console.log(`\n${fixed.length} known problem(s) are gone: run --accept to drop them from known.json`);
    if (fresh.length) process.exit(1);
}

main().catch(e => { console.error(e); process.exit(1); });
