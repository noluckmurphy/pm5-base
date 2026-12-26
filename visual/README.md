# Erg TV visual check

`node visual/shoot.mjs` renders every Erg TV page exactly as the Sony shows it
and diffs each against `baseline/`. `--update` rewrites the baselines after a
change you meant; name scenes to run only those (`node visual/shoot.mjs log-list`).
CI runs it on every push that touches `tv/`, `lib/`, `ui/` or `visual/`.

## Walking the app with the remote

`node visual/walk.mjs` starts from each situation Erg TV can be in (PM5 lost,
mid-piece, in a rest, RPE prompt, an update waiting, …), presses every remote
key, and keeps going two presses deep. It fails on text that is off-screen,
cut off, half covered by another layer, or under 1.9vh (about 20px on the TV).
Every distinct screen it reached is in `out/walk/`, named by the keys pressed,
so `setup-pm5-lost_enter.png` is Setup with the PM5 lost, then OK. It takes
about two minutes; name starting points to run only those.

`known.json` holds problems that were already there when the check was added
(Dec 24 2026). It is a to-do list, not a place to park new ones: fix a screen,
then run `node visual/walk.mjs --accept` and check that the list only shrank.

It runs in desktop Chromium with a stand-in for the Android side, so it can't
tell which keys the Sony remote really sends, or whether holding a key repeats.
Only the button test on the TV can.

## The TV's real size

The Android TV WebView is **960×540 CSS px at 2×**. An adb screencap is
1920×1080 and a 1px CSS border is 2 screen px in it (measured on the TV's own
capture of v1.0.46, Dec 18 2026). So:

| In the app (CSS)   | On the TV / in Paper (1920×1080 frame) |
|--------------------|----------------------------------------|
| 1px                | 2px                                    |
| 1vh                | 10.8px                                 |
| 1vw                | 19.2px                                 |
| 1vmin (= 1vh)      | 10.8px                                 |
| SVG chart text 14px| 28px                                   |

Design in Paper at 1920×1080 and use the right-hand column. A Paper text size
that isn't one of the app's (e.g. 22px for a 2vh label, 2vh = 21.6px) is fine;
one that is off by more than a pixel or two is a design the TV won't show.

Rendered against the TV's own screencap of the same page, the shots match to
within 0.1–2% of pixels per tile (sub-pixel text edges), so the baselines are
the TV.

## What's pinned

- **Data**: `fixtures/plan.json` and `fixtures/workouts/` are frozen copies of
  `plan/today.json` and `workouts/` on the `workout-logs` branch (Dec 17 2026).
  `fixtures/zone2-row.json` is the Dec 23 Zone 2 row, replayed by the `z2-*` scenes.
- **Clock**: Thu Dec 17 2026, 8:00 PM Central.
- **Bridge**: a fake `window.PM5Android` (plan, session files, PM5 connected),
  so the page runs its native-app paths.
- **Fonts**: Barlow Condensed from `tv/fonts/`; prose is Roboto (what Android's
  `system-ui` is) via `fonts.conf` and `fonts/` (Roboto, Apache 2.0).

Photos of the TV look bluer than the shots: that's the Sony's picture mode
and the phone camera. The page's colours are the same (#061229 reads back
exactly from the screencap).
