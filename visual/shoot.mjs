// Visual regression shots of Erg TV at the TV's real size.
//
//   node visual/shoot.mjs            render every scene, diff against visual/baseline/
//   node visual/shoot.mjs --update   render and overwrite the baselines
//   node visual/shoot.mjs log-detail plan-home   only those scenes
//
// The Sony's WebView is 960x540 CSS px at 2x: an adb screencap is
// 1920x1080 and a 1px CSS border is 2 screen px in it (measured Dec 18 2026
// on ergtv-1.0.46-launch.png). So every shot here is 960x540 @2x = the
// exact pixels the TV shows, and the Paper check sheet uses 1920x1080
// frames where 1 CSS px = 2 Paper px and 1vh = 10.8 Paper px.
//
// The page runs as if inside the TV app: a fake window.PM5Android serves
// the plan and the session files from visual/fixtures/ (frozen copies of
// plan/today.json and workouts/ on the workout-logs branch), the PM5
// reports "connected", and the clock is frozen at Thu Dec 17 2026 8:00 PM
// Central. Prose fonts are pinned to Roboto (what Android's system-ui is)
// through visual/fonts.conf so shots match between this machine and CI.

import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
// require() so a global or NODE_PATH playwright works too (CI: npm i playwright).
const { chromium } = createRequire(import.meta.url)('playwright');
const ROOT = join(HERE, '..');
const BASE = join(HERE, 'baseline');
const OUT = join(HERE, 'out');
export const TV = { width: 960, height: 540, scale: 2 };
const NOW = '2026-12-17T20:00:00-06:00';
const MAX_DIFF = 0.002;          // share of pixels allowed to differ (antialiasing noise)

const args = process.argv.slice(2);
const update = args.includes('--update');
const only = args.filter(a => !a.startsWith('--'));

// ---- fixtures ----
const plan = readFileSync(join(HERE, 'fixtures/plan.json'), 'utf8');
const files = readdirSync(join(HERE, 'fixtures/workouts')).filter(f => f.endsWith('.json')).sort().reverse()
    .map(f => JSON.parse(readFileSync(join(HERE, 'fixtures/workouts', f), 'utf8')));
const fileOn = (prefix) => files.find(f => (f.startedAt ?? '').startsWith(prefix)) ?? null;

// Dec 23 2026, 30:00 Zone 2: replayed for the game views (kept out of
// workouts/ so the Log pages don't change).
const zone2Row = JSON.parse(readFileSync(join(HERE, 'fixtures/zone2-row.json'), 'utf8'));

// Dec 27 2026, 45:00 Zone 2 at a fixed boat: HR drifts to 138-139 at the end.
const longRow = JSON.parse(readFileSync(join(HERE, 'fixtures/zone2-long.json'), 'utf8'));
const hotRow = fileOn('2026-12-04');          // over 140 for 20 minutes

// ---- the scenes: how to get there from launch ----
export const keys = (...ks) => async (page) => { for (const k of ks) { await page.keyboard.press(k); await settle(page); } };
export const toPage = (n) => keys('Escape', ...Array(n).fill('ArrowRight'), 'Enter');   // strip order: setup race finish log plan
// The Zone 2 row up to `at` seconds, in one of the game views. By 1778 HR is
// 144 (over the 137 ceiling) in the closing push; at 1712 it's 137, still in.
const game = (view, at, row = zone2Row) => async (page) => {
    const strokes = row.strokes.filter(e => !e.rest && e.at <= at);
    await page.evaluate(([view, at, strokes, total, boat]) => {
        manual = { date: todayKey(), preset: 'zone2', shift: 0, boat };
        z2View = view;
        const { inject, session } = window.pm5tv;
        const last = strokes[strokes.length - 1];
        inject({ workoutDuration: total, workoutDurationType: 0, workoutType: 5, intervalCount: 0 });
        inject({ elapsedTime: 1, distance: 3, workoutState: 1, strokeState: 2, heartRate: 91 });
        const log = session().strokes;
        log.entries = strokes;
        log._t0 = Date.now() - at * 1000;
        inject({ elapsedTime: at, distance: last.d, workoutState: 1, strokeState: 2, currentPace: last.pace, strokeRate: last.rate, heartRate: last.hr });
    }, [view, at, strokes, row.program?.total ?? 1800, row === zone2Row ? null : row.plan?.boat ?? null]);
};
export const SCENES = {
    'setup': async () => {},
    // Threshold day, but the PM5 is set to 500m intervals: Setup offers Saturday's race pace.
    'setup-suggest': (page) => page.evaluate(() => window.pm5tv.inject({ workoutDuration: 500, workoutDurationType: 0x80, workoutType: 7, workoutState: 0 })),
    // A newer build is on tv-latest.
    'setup-update': (page) => page.evaluate(() => window.ergtvUpdate('available', '1.0.99', '')),
    'setup-off-plan': keys('ArrowRight'),      // a type picked on the remote
    'finish-compare': async (page) => {
        await page.evaluate((f) => window.pm5tv.showSaved(f), fileOn('2026-12-18T01'));   // Dec 17 threshold 3x1500m
    },
    // Mid-piece: 900m into the first 1500m of the 3x1500m, a touch quick.
    'race': async (page) => {
        await page.evaluate(() => {
            const inj = window.pm5tv.inject;
            inj({ workoutDuration: 1500, workoutDurationType: 0x80, workoutType: 7, intervalCount: 0 });
            for (let t = 1; t <= 208; t++) {
                const pace = 115.4 + Math.sin(t / 9) * 0.6;
                inj({ elapsedTime: t, distance: t * 500 / 115.6, workoutState: 1, currentPace: pace, strokeRate: 25 + (t % 7 === 0 ? 1 : 0),
                    heartRate: Math.round(120 + 40 * (1 - Math.exp(-t / 70))), intervalCount: 0, strokeState: 2 });
            }
        });
    },
    'z2-rhythm': game('rhythm', 1712),
    'z2-rhythm-hr-high': game('rhythm', 2300, hotRow),
    'z2-rhythm-soft-edge': game('rhythm', 2560, longRow),       // 138-139: not high
    'z2-numbers-soft-edge': game('numbers', 2560, longRow),
    'z2-numbers-hr-high': game('numbers', 2300, hotRow),
    'z2-channel-soft-edge': game('channel', 2560, longRow),
    'finish-zone2': (page) => page.evaluate((f) => window.pm5tv.showSaved(f), longRow),
    'finish-zone2-hot': (page) => page.evaluate((f) => window.pm5tv.showSaved(f), hotRow),
    'z2-channel-hr-high': game('channel', 2300, hotRow),
    'z2-bullseye-hr-high': game('bullseye', 2300, hotRow),
    'log-list': toPage(3),
    'log-detail': async (page) => { await toPage(3)(page); await keys('Enter')(page); },
    // Up one from a session with no heart rate, whose chart is hidden: the next chart must not stretch.
    'log-list-after-no-hr': async (page) => { await toPage(3)(page); await keys(...Array(22).fill('ArrowDown'), ...Array(13).fill('ArrowUp'))(page); },
    // A 2k is under 10 minutes and still gets its chart.
    'log-list-2k': async (page) => { await toPage(3)(page); await keys('ArrowDown', 'ArrowDown')(page); },
    'log-trend': async (page) => { await toPage(3)(page); await keys('ArrowRight', 'ArrowRight', 'ArrowUp')(page); },
    // OK: the remote menu, with the PM5 lost (its banner must not show over it).
    'menu-setup': async (page) => { await page.evaluate(() => window.pm5native.onState('disconnected', '{}')); await keys('Enter')(page); },
    'menu-finish': async (page) => { await SCENES['finish-compare'](page); await keys('Enter')(page); },
    // Yellow on Setup, then a few presses and one key that is on no button.
    'button-test': async (page) => {
        await page.evaluate(() => {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ColorF2Yellow' }));
            for (const k of ['DPAD_UP', 'DPAD_DOWN', 'DPAD_CENTER', '1', '2', 'SETTINGS', 'PROG_RED']) window.ergtvKey(`KEYCODE_${k}`);
        });
    },
    'plan-home': toPage(4),
    'plan-targets': async (page) => { await toPage(4)(page); await keys('ArrowRight')(page); },
};

export const settle = (page) => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 60)))));

export function serve() {
    const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png' };
    const srv = createServer((req, res) => {
        const p = join(ROOT, decodeURIComponent(new URL(req.url, 'http://x').pathname));
        if (!p.startsWith(ROOT) || !existsSync(p)) { res.writeHead(404); res.end(); return; }
        res.writeHead(200, { 'content-type': types[extname(p)] ?? 'application/octet-stream' });
        res.end(readFileSync(p));
    });
    return new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv)));
}

// The TV app's side of the bridge, enough for the pages to render.
function fakeBridge({ plan, files }) {
    window.PM5Android = {
        connect() { setTimeout(() => window.pm5native?.onState('connected', '{"name":"PM5"}'), 0); },
        disconnect() {}, isConnected: () => true,
        appVersion: () => 'visual',
        recentWorkouts: () => files,
        planFetch() { setTimeout(() => window.ergtvPlanFetched(true, plan, 'fixture', ''), 0); },
        planSave() {}, saveWorkout() {}, saveDraft() {},
    };
}

// A page at the TV's size, connected to a PM5, on Setup.
export async function openTv(browser, origin) {
    const ctx = await browser.newContext({ viewport: { width: TV.width, height: TV.height }, deviceScaleFactor: TV.scale, timezoneId: 'America/Chicago', locale: 'en-US' });
    const page = await ctx.newPage();
    await page.clock.setFixedTime(new Date(NOW));
    await page.route(/raw\.githubusercontent\.com/, r => r.abort());
    await page.addInitScript(fakeBridge, { plan, files: JSON.stringify(files) });
    await page.goto(`${origin}/tv/index.html?native=1`);
    await page.evaluate(() => document.fonts.ready);
    await page.waitForFunction(() => document.querySelector('#strip-status-text')?.textContent === 'PM5 connected');
    await settle(page);
    return { ctx, page };
}

// No hinting or LCD text, so glyphs rasterise the same on any Linux box.
export const launch = () => chromium.launch({
    env: { ...process.env, FONTCONFIG_FILE: join(HERE, 'fonts.conf') },
    args: ['--font-render-hinting=none', '--disable-lcd-text', '--disable-font-subpixel-positioning'],
});

async function shoot(browser, origin, name) {
    const { ctx, page } = await openTv(browser, origin);
    await SCENES[name](page);
    await page.evaluate(() => { const t = document.querySelector('#toast'); if (t) t.style.opacity = '0'; });
    await settle(page);
    const png = await page.screenshot({ animations: 'disabled' });
    await ctx.close();
    return png;
}

// Pixel diff in the browser (no image libraries needed): share of pixels
// whose colour moved more than a little, plus a red-on-grey diff image.
async function diff(browser, a, b) {
    const page = await browser.newPage();
    const r = await page.evaluate(async ([a, b]) => {
        const load = (src) => new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = no; i.src = src; });
        const [ia, ib] = await Promise.all([load(a), load(b)]);
        if (ia.width !== ib.width || ia.height !== ib.height) return { ratio: 1, size: `${ia.width}x${ia.height} vs ${ib.width}x${ib.height}` };
        const c = (i) => { const cv = new OffscreenCanvas(i.width, i.height); const x = cv.getContext('2d'); x.drawImage(i, 0, 0); return x.getImageData(0, 0, i.width, i.height); };
        const da = c(ia), db = c(ib);
        const W = ia.width, H = ia.height;
        const out = new ImageData(W, H);
        // A pixel only counts as changed when nothing within 1px in the other
        // image is close to it either way, so text antialiasing that differs
        // between machines (CI vs a laptop) doesn't fail the check but a
        // label that moved, grew or changed does.
        const near = (x, y, from, to) => {
            const p = (y * W + x) * 4;
            for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
                const xx = x + dx, yy = y + dy;
                if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
                const q = (yy * W + xx) * 4;
                if (Math.max(Math.abs(from[p] - to[q]), Math.abs(from[p + 1] - to[q + 1]), Math.abs(from[p + 2] - to[q + 2])) <= 48) return true;
            }
            return false;
        };
        let bad = 0;
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
            const p = (y * W + x) * 4;
            const g = (da.data[p] + da.data[p + 1] + da.data[p + 2]) / 12;
            if (!near(x, y, da.data, db.data) || !near(x, y, db.data, da.data)) { bad++; out.data.set([255, 40, 60, 255], p); } else out.data.set([g, g, g, 255], p);
        }
        const cv = new OffscreenCanvas(ia.width, ia.height); cv.getContext('2d').putImageData(out, 0, 0);
        const blob = await cv.convertToBlob({ type: 'image/png' });
        const buf = new Uint8Array(await blob.arrayBuffer());
        let s = ''; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
        return { ratio: bad / (da.data.length / 4), png: btoa(s) };
    }, [`data:image/png;base64,${a.toString('base64')}`, `data:image/png;base64,${b.toString('base64')}`]);
    await page.close();
    return r;
}

async function main() {
    const names = only.length ? only : Object.keys(SCENES);
    const unknown = names.filter(n => !SCENES[n]);
    if (unknown.length) { console.error(`unknown scene: ${unknown.join(', ')}`); process.exit(2); }
    process.env.FONTCONFIG_FILE = join(HERE, 'fonts.conf');
    mkdirSync(BASE, { recursive: true }); mkdirSync(OUT, { recursive: true });
    const srv = await serve();
    const origin = `http://127.0.0.1:${srv.address().port}`;
    const browser = await launch();
    let failed = 0;
    try {
        for (const name of names) {
            const png = await shoot(browser, origin, name);
            writeFileSync(join(OUT, `${name}.png`), png);
            const base = join(BASE, `${name}.png`);
            if (update || !existsSync(base)) {
                writeFileSync(base, png);
                console.log(`${update ? 'updated' : 'new    '} ${name}`);
                continue;
            }
            const r = await diff(browser, readFileSync(base), png);
            const pct = (r.ratio * 100).toFixed(3);
            if (r.ratio > MAX_DIFF) {
                failed++;
                if (r.png) writeFileSync(join(OUT, `${name}-diff.png`), Buffer.from(r.png, 'base64'));
                console.log(`CHANGED ${name}: ${r.size ?? `${pct}% of pixels`} (see visual/out/${name}-diff.png)`);
            } else console.log(`ok      ${name} (${pct}%)`);
        }
    } finally {
        await browser.close();
        srv.close();
    }
    if (failed) {
        console.log(`\n${failed} scene(s) changed. If the change is intended: node visual/shoot.mjs --update`);
        process.exit(1);
    }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch(e => { console.error(e); process.exit(1); });
