// Remote menu (OK on Setup, Race or Finish): what each button does right now.
// Pure and DOM-free (pinned by test/remotemenu.test.mjs); app.js draws it as a
// picture of the remote's arrow pad (Paper, "Remote menu on the TV", Dec 2026).
//
// Only buttons that do something on this page get a label. Log and Plan print
// their own keys and use OK themselves, so the menu never opens there.

const remoteMenuLogic = {
    // How a key press reaches the page: the DOM name the Sony's Yellow has in
    // the TV's WebView (seen in the TV log, Dec 24 2026).
    YELLOW: 'ColorF2Yellow',

    // The button test takes over the screen and every key, so not from the
    // first stroke until the workout is saved.
    canTest: (phase) => phase === 'setup' || phase === 'saved',

    // page: 'setup' | 'race' | 'finish'; phase: navLogic.phase()
    // ideas: Setup shows the Concept2 workout ideas; boat: ↑ ↓ move a pace boat
    // suggest: name of the session type → would switch to, or null
    // views: ← → switch the Race views; compare: Finish has its two views
    // Returns { up, down, left, right, yellow }, each [big, small] or null.
    labels({ page, phase, ideas = false, boat = false, suggest = null, views = false, compare = false }) {
        const none = { up: null, down: null, left: null, right: null, yellow: remoteMenuLogic.canTest(phase) ? ['Button test', ''] : null };
        if (page === 'finish') {
            const view = compare ? ['Switch view', 'Pieces or vs last row'] : null;
            return { ...none, left: view, right: view };
        }
        const m = { ...none };
        if (page === 'setup' && ideas) {
            m.up = ['Shorter ideas', 'Concept2 workouts'];
            m.down = ['Longer ideas', ''];
        } else if (boat) {
            m.up = ['Boat faster', '0.1s a tap, hold for 0.5s'];
            m.down = ['Boat slower', ''];
        }
        if (page === 'race' && views) {
            m.left = ['Previous', 'Race view'];
            m.right = ['Next', 'Race view'];
        } else if (page === 'setup' || phase === 'setup') {
            m.left = ['Previous', 'Session type'];
            m.right = page === 'setup' && suggest ? ['Switch', `to ${suggest}`] : ['Next', 'Session type'];
        }
        return m;
    },

    // While a workout is on, a full-screen menu would hide the numbers, so OK
    // gets one short line instead.
    rowingHint({ resting = false, boat = false, boatOnly = false, views = false }) {
        const parts = [];
        if (views) parts.push('← → change the view');
        if (boat && (resting || boatOnly)) parts.push('↑ ↓ move the boat');
        return parts.length ? parts.join(' · ') : 'Remote locked while rowing. Change it in the rest.';
    },
};

if (typeof module !== 'undefined') module.exports = { remoteMenuLogic };
