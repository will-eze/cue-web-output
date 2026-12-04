# Cue Web Output

A small Windows app that puts web pages fullscreen on chosen monitors, the same way Cue's Web Output does, without installing Cue. Useful for overlay output URLs (UNO, H2R, Singular) or Cue's Remote Output link on a machine that only drives screens. One PC can drive several screens, each with its own page.

## Install

Download `Cue-Web-Output-Setup-<version>.exe` from [Releases](../../releases/latest) and run it. The installer isn't code-signed, so Windows SmartScreen may warn: click **More info → Run anyway**.

## Use

Each card in the window is one output: one URL on one monitor.

1. Paste the URL.
2. Pick the display. Not sure which screen is which? Click **Identify displays**: every monitor shows its number and name, large, for a couple of seconds. The numbers match the display picker.
3. Pick the background: green, blue or black key colour (shows through wherever the page is transparent), or **Page** to keep the page's own background.
4. Press **Enter** in the URL field, or click **Go Live**.

To drive a second screen, click **+ Add output** and do the same in the new card. A new output starts on a monitor no other output uses. Each display takes one output: the app refuses to put a second live output on a monitor that already has one, and says which output is there. **Go live all** and **Stop all** act on every output at once. Give an output a name by clicking its title ("Output 1"). **Remove** takes a card away once that output is stopped.

Each output is frameless, fullscreen and has no mouse pointer: the pointer is hidden whenever it is over a live output, from the moment a page starts loading (iframes too), so a mouse drifting across from the operator's screen never shows on air. Nothing shows over a live output: it stays at the top of the always-on-top layer and is raised again every second, and at once if anything gets in front of it, without taking focus from the window you are working in. (Windows' own Start menu, Alt+Tab and notifications sit above every app; Windows turns on Do Not Disturb while a fullscreen app is showing.)

Each one, on its own:

- retries every 3 seconds if the page fails to load or crashes;
- follows its monitor by name, so it reopens on the right screen when that monitor is unplugged and reconnected, even if Windows gives it a new ID or position (identical monitors are told apart by position);
- stays fullscreen in place when other monitors are added or removed;
- comes back on launch if it was live when the app last closed.

Tick **Start when Windows starts** for a dedicated screen machine. To take an output down, click its screen and press **Esc** (or click **Stop** on its card); the others stay up.

Identify displays skips any monitor that has a live output on it, so nothing appears on air.

Upgrading from 1.0.x: your saved URL, display, background and mute become Output 1, and it reopens if it was live. A copy of the old settings is kept as `settings-1.0.json` next to `settings.json`.

## Build

```
npm install
npm start        # run locally
npm test         # unit tests for src/core.js (display matching, settings, URLs)
npm run dist     # build the Windows installer into dist/
```

Pushing a `v*` tag builds the installer on GitHub Actions and attaches it to a release.
