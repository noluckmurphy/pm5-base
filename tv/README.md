# tv/

A big-screen display for rowing with a TV in front of the erg. It connects to
the PM5 like `example/` does, but shows only a few numbers, sized to read from
across the room:

* **Split**, coloured against the day's target band (green on target, amber
  slow, red more than 2s slow, blue faster than target), with a pace boat
  showing metres ahead of or behind a boat holding the middle of the band.
* **Stroke rate** against the target rate range.
* **Heart rate** coloured by zone (pair the strap to the PM5 so it comes
  through the PM5's own data).
* Meters, time (switching to "to go" when the PM5 knows the piece length),
  average split and watts.
* A strip of recent split/interval averages, and a rest countdown between
  intervals.

Session presets (threshold, max, 2k test, Zone 2) live in `tv-logic.js`.
The settings dialog can override them for one session, and changes HR zones.
Settings are kept in the browser's local storage.

Run it locally with `python3 -m http.server 8000` from the repo root and open
`http://localhost:8000/tv/`. Pick **Demo workout** to try it with no PM5.

To get it on the TV: HDMI from the Mac, or Chrome's menu → Cast → Cast tab.
Press **F** for full screen. The top bar hides while
you row; move the mouse to bring it back.

The maths is in `tv-logic.js` and is pinned by `test/tv-logic.test.mjs`.
`app.js` is DOM glue. `window.pm5tv.inject({...})` feeds fake PM5 data in
from the console for checking layouts (rest, finished, HR zones).

## Pages and the remote (Nov 2026)

Five pages sit behind a thin strip at the top (`nav.js`, pinned by
`test/nav.test.mjs`):

* **Setup**: today's plan, session type (← →), pace boat (↑ ↓), what the PM5
  is set to, and Concept2 workout ideas in PM5-only mode. A type picked with
  ← → replaces the plan until you step back to the plan's type or restart the
  app. When the PM5's workout looks like another session type, the bottom line
  says so and → switches to it (`tvLogic.suggestSession`). It uses the matching
  plan day's targets when there is one within two weeks, never switches by
  itself, and says nothing when the piece could be two types.
* **Race**: the live split breakdown and tiles.
  On Zone 2 and PM5 only (Just Row) days, ← → switch the Race page between
  Numbers, Channel (HR between the Zone 2 banks, a gate a minute after an
  8-minute warm-up), Bullseye (each stroke's rate and watts against the
  boat) and Rhythm (drive:recovery and drive length against your own last
  20 strokes). Every other session type is locked to the numbers, so ← →
  only shows "Views locked". Zone 2 is led by pace:
  HR counts as high only after 2 minutes over the soft edge
  (`targets.zone2.soft`, 140). Then nothing scores, and the only sign of it is
  the HR tile ("over 140 · ease off") and
  a greyed streak, so nothing covers or recolours the game. The stats row
  puts each target under its number. The last view and the best streaks
  are remembered. Logic:
  `zone2.js` (tested in `test/zone2.test.mjs`).
* **Finish**: pieces, the RPE prompt and whether the file reached the log.
  After the save, ← → flips to **today vs the last similar row**
  (`compare.js`, pinned by `test/compare.test.mjs`): on Zone 2 days drift
  (watts per heartbeat, first half vs second after 8 minutes, good under 5%)
  and beats × minutes over 137; watts per heartbeat, avg pace, a verdict, an HR overlay
  and the 2k countdown. The comparison reads the session files kept on the
  TV (`PM5Android.recentWorkouts`).
* **Log**: this block's sessions, newest first (`logplan.js`, pinned by
  `test/logplan.test.mjs`). ← → filter by type, ↑ ↓ pick, OK opens splits,
  notes and HR. ↑ from the top shows the type's trend: avg pace per session
  against the target band, the beat line, the 2020 benchmark and the next
  session ghosted in. Erg TV files that Claude hasn't logged yet show up as
  "not logged yet" rows.
* **Plan**: a 13-day road to the 2k test with the two gates, the on-deck
  session (warm-up, main, cool-down, coach notes, last time) and the days
  after it. OK loads the picked day into Setup. ← opens *Change the plan*
  for the picked day: Skip this session, Swap with the next session, Push
  a day (later sessions slide until a rest day takes the shift; the test
  day never moves), and Undo last TV change. → shows the thermostat
  targets, the race plans (both until Claude picks one by writing
  `race.chosen`) and the pace ladder.

Log and Plan read `today.json` v2 (`days`, `log`, `targets`, `race`,
`bench2020`, `trendNotes`, `changes`), which Claude writes from
`rowing/current-plan.md`, `workout-log.md` and `adjustment-rules.md`.

### Where the plan lives (no redeploy for plan changes)

The live plan is **`plan/today.json` on the `workout-logs` branch**, not
master, so a plan change is one commit there and never needs a new build or
a Pages deploy. The app reads it once at launch:

1. TV app: GitHub Contents API through `PlanStore.kt` (no CDN cache; keeps
   the file's sha). Browser: `raw.githubusercontent.com/.../workout-logs/plan/today.json`.
2. Offline: the last copy this TV read (localStorage `erg-tv-plan`).
3. Else `tv/today.json` bundled with the build (a frozen fallback; it no
   longer needs updating on master).

The TV writes the same file from the Plan page (`planedit.js`, pinned by
`test/planedit.test.mjs`) with the sha it read, so it can never overwrite a
newer edit: on a conflict it re-reads and applies the change once more.
Each TV change appends `{ at, by: 'tv', action, date, summary, before }` to
`changes`; Undo restores `before` while that change is still the newest.

**When Claude edits the plan:** fetch `workout-logs`, edit
`plan/today.json`, append `{ at, by: 'claude', summary }` to `changes`
(this also stops a TV Undo from wiping the edit), commit and push to
`workout-logs`. Fold any `by: 'tv'` entries into `rowing/current-plan.md`
the next time a session is logged.

### App updates on the TV

At launch the app checks the `tv-latest` release (`Updater.kt`), which only
master builds publish. When its `versionCode` is newer, the last tile on
Setup offers it before the first stroke, and OK downloads it and opens
Android's own install prompt. Nothing installs without that prompt. The
first time, Android asks to allow installs from Erg TV; from the Mac, this
does the same:

```
adb shell appops set net.noluck.ergtv REQUEST_INSTALL_PACKAGES allow
```

### Back and the button test

**Remote menu:** OK on Setup, Race or Finish shows a picture of the arrow pad
with what each button does on that page (`remotemenu.js`, pinned by
`test/remotemenu.test.mjs`). Pressing a labelled arrow closes it and does the
job; OK or 20 seconds closes it. While a workout is on, OK shows one line
instead, so the numbers stay up. On Setup, OK installs an app update first when
one is waiting. Log and Plan print their own keys.

**Button test:** press Yellow on Setup or in the menu, before the first stroke. Each
button lights up if the TV passes it to the app, and keys that match no button
are listed by their Android name (`keytest.js`, pinned by
`test/keytest.test.mjs`). Every press is also written to the app's log as
`button test: …`. Back closes it.

Back lights the strip; ← → pick a page, OK opens it, Back again closes the
app. The app moves to Race on the first stroke and to Finish once when the
workout ends, and the strip stays on Race from the first stroke until the
last piece ends (rests included). A red dot on Finish means the session
isn't saved yet. In a desktop browser, Esc stands in for Back.
