// Button test for the TV remote: which keys does the Sony pass to the app?
// Pure and DOM-free (pinned by test/keytest.test.mjs). MainActivity sends each
// key's Android name (KeyEvent.keyCodeToString) while the test is open.
//
// `names` are the Android keys each button is expected to send. Those are
// guesses for this remote until the test has been run on it, so a key that
// matches no button is kept in `other` under its own name.

const keyTestLogic = {
    HOLD_MS: 1000,          // hold OK this long on Setup to open the test

    GROUPS: [
        { cap: 'Arrows and OK', buttons: [
            { id: 'up', label: '↑', names: ['DPAD_UP'] },
            { id: 'down', label: '↓', names: ['DPAD_DOWN'] },
            { id: 'left', label: '←', names: ['DPAD_LEFT'] },
            { id: 'right', label: '→', names: ['DPAD_RIGHT'] },
            { id: 'ok', label: 'OK', names: ['DPAD_CENTER', 'ENTER'] },
        ] },
        { cap: 'Colors', buttons: [
            { id: 'yellow', label: 'Yellow', names: ['PROG_YELLOW'] },
            { id: 'blue', label: 'Blue', names: ['PROG_BLUE'] },
            { id: 'red', label: 'Red', names: ['PROG_RED'] },
            { id: 'green', label: 'Green', names: ['PROG_GREEN'] },
        ] },
        { cap: 'Numbers', buttons: [
            ...['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'].map(d => ({ id: d, label: d, names: [d, `NUMPAD_${d}`] })),
            { id: 'dot', label: '•', names: ['PERIOD', 'NUMPAD_DOT'] },
        ] },
        { cap: 'Menus', buttons: [
            { id: 'display', label: 'DISPLAY', names: ['INFO'] },
            { id: 'action', label: 'ACTION MENU', names: ['MENU', 'TV_CONTENTS_MENU', 'TV_MEDIA_CONTEXT_MENU'] },
            { id: 'guide', label: 'GUIDE', names: ['GUIDE'] },
            { id: 'help', label: 'HELP', names: ['HELP'] },
            { id: 'jump', label: 'JUMP', names: ['LAST_CHANNEL'] },
        ] },
        { cap: 'CH, sound, picture', buttons: [
            { id: 'chup', label: 'CH +', names: ['CHANNEL_UP'] },
            { id: 'chdown', label: 'CH −', names: ['CHANNEL_DOWN'] },
            { id: 'audio', label: 'AUDIO', names: ['MEDIA_AUDIO_TRACK'] },
            { id: 'cc', label: 'CC', names: ['CAPTIONS'] },
            { id: 'wide', label: 'WIDE', names: ['TV_ZOOM_MODE'] },
        ] },
        { cap: 'Play keys', buttons: [
            { id: 'rew', label: '◀◀', names: ['MEDIA_REWIND'] },
            { id: 'play', label: 'PLAY', names: ['MEDIA_PLAY', 'MEDIA_PLAY_PAUSE'] },
            { id: 'ff', label: '▶▶', names: ['MEDIA_FAST_FORWARD'] },
            { id: 'prev', label: 'PREV', names: ['MEDIA_PREVIOUS'] },
            { id: 'pause', label: 'PAUSE', names: ['MEDIA_PAUSE'] },
            { id: 'next', label: 'NEXT', names: ['MEDIA_NEXT'] },
            { id: 'stop', label: 'STOP', names: ['MEDIA_STOP'] },
        ] },
    ],

    initial() {
        return { seen: [], other: [], last: null };
    },

    // 'KEYCODE_PROG_RED' -> 'PROG_RED'. A key Android has no name for comes
    // through as its bare number, which must not read as a digit button.
    cleanName(name) {
        const s = String(name ?? '');
        return s.startsWith('KEYCODE_') ? s.slice(8) : `KEY ${s}`;
    },

    buttonFor(name) {
        for (const g of keyTestLogic.GROUPS) for (const b of g.buttons) if (b.names.includes(name)) return b;
        return null;
    },

    // One press. Returns a new state; `last` is what to show big.
    press(state, rawName) {
        const name = keyTestLogic.cleanName(rawName);
        const b = keyTestLogic.buttonFor(name);
        const add = (list, v) => list.includes(v) ? list : [...list, v];
        return {
            seen: b ? add(state.seen, b.id) : state.seen,
            other: b ? state.other : add(state.other, name),
            last: { label: b?.label ?? name, name },
        };
    },
};

if (typeof module !== 'undefined') {
    module.exports = { keyTestLogic };
}
