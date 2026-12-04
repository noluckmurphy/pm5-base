// Page nav for Erg TV: five pages (Setup, Race, Finish, Log, Plan) behind a thin
// strip at the top, and two focus levels for the remote. Pure and DOM-free
// (pinned by test/nav.test.mjs); app.js owns the DOM and the session.
//
// Remote (Kyle, Nov 29 2026, tv-display/design/nav-and-charts-decisions.md):
//   - On a page, arrows and OK belong to the page. Back lights the strip.
//   - On the strip, ← → pick a page, OK or ↓ opens it, Back closes the app.
//     After 5 s with no key the focus drops back to the page.
//   - From the first stroke until the last piece ends (rests included) the
//     strip is pinned to Race: ← → on the strip do nothing.
//   - The app jumps Setup -> Race on the first stroke and Race -> Finish
//     once when the workout ends. If Finish still needs an RPE or the save
//     failed, the strip shows a red dot on Finish.

const navLogic = {
    PAGES: ['setup', 'race', 'finish', 'log', 'plan'],
    IDLE_MS: 5000,

    // Where the workout is: 'setup' (nothing rowed yet), 'race' (first
    // stroke until the last piece ends), 'finish' (over, file not saved
    // yet) or 'saved'.
    phase({ rowed = false, finished = false, saved = null } = {}) {
        if (!rowed) return 'setup';
        if (!finished) return 'race';
        return saved && saved !== 'saving' && saved.ok ? 'saved' : 'finish';
    },

    initial() {
        return { page: 'setup', focus: 'screen', sel: 'setup', lastPhase: 'setup', jumped: false, keyAt: 0 };
    },

    locked(phase) {
        return phase === 'race';
    },

    // Finish wants attention: the workout is over and the file isn't saved.
    needsYou(phase) {
        return phase === 'finish';
    },

    // Automatic moves when the phase changes. Returns a new nav.
    follow(nav, phase) {
        if (phase === nav.lastPhase) return nav;
        const n = { ...nav, lastPhase: phase };
        if (phase === 'race') {
            // first stroke (or rowing again after a saved workout)
            Object.assign(n, { page: 'race', focus: 'screen', sel: 'race', jumped: false });
        } else if (phase === 'finish' && nav.lastPhase === 'race' && !nav.jumped) {
            Object.assign(n, { page: 'finish', focus: 'screen', sel: 'finish', jumped: true });
        } else if (phase === 'setup' && nav.lastPhase !== 'setup') {
            // a new session with nothing rowed: stay put unless on a page
            // that has nothing to show any more
            if (n.page === 'race' && nav.lastPhase === 'race') n.page = n.sel = 'setup';
        }
        return n;
    },

    // One key. Returns { nav, handled, action } where action is
    // 'close' (close the app), 'locked' (tell the user the strip is
    // pinned) or null. handled=false means the page should take the key.
    key(nav, key, { phase, now = 0 } = {}) {
        const n = { ...nav, keyAt: now };
        if (nav.focus === 'screen') {
            if (key === 'Back') return { nav: { ...n, focus: 'strip', sel: nav.page }, handled: true, action: null };
            return { nav: n, handled: false, action: null };
        }
        // strip focused
        const i = navLogic.PAGES.indexOf(nav.sel);
        switch (key) {
            case 'Back':
                return { nav: n, handled: true, action: 'close' };
            case 'ArrowLeft':
            case 'ArrowRight': {
                if (navLogic.locked(phase)) return { nav: n, handled: true, action: 'locked' };
                const j = Math.max(0, Math.min(navLogic.PAGES.length - 1, i + (key === 'ArrowRight' ? 1 : -1)));
                return { nav: { ...n, sel: navLogic.PAGES[j] }, handled: true, action: null };
            }
            case 'Enter':
            case 'ArrowDown':
                return { nav: { ...n, page: nav.sel, focus: 'screen' }, handled: true, action: null };
            default:
                return { nav: n, handled: true, action: null };
        }
    },

    // Strip focus times out back to the page.
    tick(nav, now) {
        if (nav.focus === 'strip' && now - nav.keyAt >= navLogic.IDLE_MS) return { ...nav, focus: 'screen', sel: nav.page };
        return nav;
    },
};

if (typeof module !== 'undefined') {
    module.exports = { navLogic };
}
