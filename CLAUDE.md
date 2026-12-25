# Rotary CAM: notes for Claude

Simultaneous 4th-axis CAM as an ncSender plugin (`com.cncdocs.rotary-cam`), made with
Stefan (GitHub `stmoha`). What it does and every setting: `README.md`. Setup and
first-carve checks: `MANUAL.md`. How to release: `RELEASING.md`. Build and test
commands: README › Development.

## How Stefan likes to work
- **A test ZIP before anything reaches `main`.** Work on a branch, run the tests,
  `node build.mjs --test`, send him `dist/com.cncdocs.rotary-cam_vX.Y.Z-test.zip`.
  He installs it in ncSender (Settings › Plugins › Install Plugin, then Ctrl+F5).
  Merge to `main` (fast-forward) only after he says it's good.
- **Install each test ZIP for him, but ask first.** The CNC may be busy with another
  job, so ask him whether it's clear and wait for his yes every time. Then install it
  into his ncSender at `http://ncsender:8090` (the shop machine, 192.168.1.35), the
  same way Install Plugin does:
  `curl -F "plugin=@dist/com.cncdocs.rotary-cam_vX.Y.Z-test.zip" http://ncsender:8090/api/plugins/install`,
  then check the build tag it serves:
  `curl -s "http://ncsender:8090/api/plugins/com.cncdocs.rotary-cam/icon?file=lib/rotary-ui.js" | grep -o "var BUILD = '[^']*'"`.
  He still presses Ctrl+F5 in ncSender to load it. (`localhost:8090` on his PC is a
  different ncSender, a debug build from another session: not the one he tests on.)
- **Automate everything you can.** He clicks only what this session can't do:
  Publish release (prefilled link), registry pull requests (prefilled link), repo
  settings and secrets.
- **Release notes tally.** `latest_release.md`: `## Rotary CAM X.Y.Z (beta)`, the
  short intro paragraph, **New in X.Y.Z**, then **Since 0.2.0** with one line per
  release. Most people skip versions, so they need the roll-up.
- **Plain words** in the UI, warnings, docs and notes: say what to do and why, no
  jargon a hobbyist wouldn't use.
- He tests on his own machine (an "Altfinity", grblHAL, rotary A along X). Toolpath
  changes get an air cut first; say so when a change touches toolpaths.

## Releasing (details in RELEASING.md)
- Bump `manifest.json` `version` **and** `lib/cam-core.js` `VERSION` (the Tests
  workflow checks they agree), and rewrite `latest_release.md`.
- This session can't create tags, releases, repos or Actions secrets, and can't
  force-push. GitHub's GraphQL API is blocked too: use `gh api repos/...` (REST),
  not `gh release view` or `gh workflow run`.
- Publish link: `https://github.com/stmoha/ncsender-plugin-rotary-cam/releases/new?tag=vX.Y.Z&target=main&title=Rotary%20CAM%20vX.Y.Z`.
  Tell him to leave the notes empty and click once. The workflow checks the tag,
  runs the tests, attaches the ZIP, fills the notes and posts to Discord. Then
  check the run: `gh run list -R stmoha/ncsender-plugin-rotary-cam --workflow release-build.yml`.
- Discord: the webhook is the Actions secret `DISCORD_WEBHOOK_URL_ROTARY_CAM`.
  Never write it into the repo, which is public. To post again:
  `gh api -X POST repos/stmoha/ncsender-plugin-rotary-cam/actions/workflows/announce-discord.yml/dispatches -f ref=main -f 'inputs[tag]=vX.Y.Z'`.
- Registry (`siganberg/ncSender.plugins-registry`): listed since 0.11.1. Updates
  come from GitHub releases, so the listing's version text is cosmetic: refresh it
  now and then on a branch of the `stmoha` fork, with a prefilled
  compare link.
- Commit as `Claude <noreply@anthropic.com>` (`git config user.name/user.email`),
  not as Stefan: other identities show as Unverified on GitHub.

## Code map
- `lib/cam-core.js`: job defaults, checks, planning, indexed passes, the post.
  Runs in the browser and in Node.
- `lib/cam-worker.js`: drop-cutter work in workers (OpenCAMLib WASM `lib/ocl.js`).
- `lib/cam-sim.js`: stock simulation and what indexed passes should clean up.
- `lib/rotary-ui.js`: the whole plugin UI (fields, form, checks, generate, save).
- `lib/step-out.js`: the part as a STEP file. `shape` (drawn shapes: stretches × strips, one face each, shoulders where two
  stretches differ; `threads` as helical faces, `threadStretch`: columns of angle with the same pieces all along, from the same sizes
  as `threadRadius`; `threadCutter` in cam-core is the nut's: the thread grown by `nut_gap`, which `jobKey` leaves out) and `mesh`. `test/step-test.js`; FreeCAD's `python.exe` (on Stefan's PC) can check `isValid()` and volume.
- `lib/chuck-probe.js`: Probe the chuck (the touches and the maths; the dialog is in
  rotary-ui.js). Tested against `test/harness/probe-machine.cjs`, a pretend rotary that
  also answers the harness's `/api/probe/start`.
- `viewer/src/viewer.js`: the 3D view. `cd viewer && npm ci && node build.mjs`
  writes `lib/rotary-viewer.js`, which is committed.
- `config.html` + `manifest.json`: the plugin entry. `build.mjs` packages it.

## Machine model
Rotary axis along X with the chuck at −X. Inside Rotary CAM X is from the jaw face; the
program's X0 is `rig.x0_ahead` (5/16″) in front of it (`core.x0Ahead`, the post's `LX`, the
`[x0 ahead N mm]` header the simulator and verifier read back). Y0 Z0 are on the
axis. grblHAL: `$376` bit 0 makes A rotary (if A isn't rotary, inch programs scale
A by 25.4, so those are posted in mm), and `$103` is A's steps per degree. Which way
A turns is the job's `a_sign`, set under Machine › Which way A turns.

## Gotchas
- `node build.mjs` stamps the build tag into `config.html`, `lib/rotary-ui.js` and
  `lib/rotary-viewer.js`. Afterwards run `git checkout -- config.html lib/rotary-ui.js lib/rotary-viewer.js`.
  **Commit first**: that checkout also throws away uncommitted edits to those files.
- Browser tests (`test/e2e-*.cjs`) use the stand-in ncSender in `test/harness`. It
  starts as someone who has accepted the fine print; `POST /__test/settings {}`
  makes it a first open. When reloading a `#dark` URL, go to `about:blank` first.
- On landscape windows 1200 px or wider, the checks sit in a column right of the
  view and notices float in `.rc-toasts`. Tests that look for a notice read both
  `.rc-toasts` and `.rc-msgs`.
- A field's change fires on blur. A click on a message's button right after typing
  can be lost if the list rebuilds, so blur the field first in tests.
- Some old browser tests fail on `main` too and aren't from new work: `e2e-3d`, `e2e-v10`,
  `e2e-v16`, `e2e-v18` (and one check in `e2e-v11`, the two-computer checks in `e2e-v14`, Indexed's 0% and Save project in `e2e-v8`). Compare with the last commit before
  chasing them.
- The probe dialog's picture (`probePic` in rotary-ui.js): every dimension and part has
  `data-h` (the setting it goes to on a click); the tools have `data-t` and a `ph-` class
  for the part of the run. `test/e2e-v26.cjs` reads sizes back from it.
- The part and its toolpaths are shared between computers through ncSender: a project
  file at `.rotary-cam/last-job.rcam.b64` in its G-code folder (hidden: the File Manager
  skips names that start with a dot) and `session` beside `job` in the plugin settings
  (`touchSession`, `publishSession`, `noteSession` in rotary-ui.js; `test/e2e-v28.cjs`).
  Anything that writes the settings must send `session` along, or it's lost.
- Finishing has two patterns (`finish.pattern`): the map's columns are `plan.finDx` apart
  for lines, one per turn for the spiral. Read them with `core.finColX` / `finColAt`.
- Units: `S.units` / `U()` and `SHOWN.feed` are only what's *shown* (the unit buttons, kept in localStorage
  `rcam.units`); `S.mach` is ncSender's own, and `job.units`, the program, project files and G20 sent to the
  controller go by that. The core writes its warnings in `job.units`; `said()` puts them in the units shown.
  The button is `lib/unit-switch.js`, an unmodified copy of `stmoha/ncsender-unit-switch` (QuickLaser has it
  too): change it there, then copy `dist/unit-switch.global.js` again. `test/e2e-v47.cjs`.
- Tool Library: a library tool's stickout and flute length are written back to it
  (`libWrite` in rotary-ui.js, PUT of the whole tool) and read every 4 s (`takeLibrary`);
  `own` is only for tools typed in. Never write TLO, diameter or number.
- Keep-out zones (ncSender Pro, `/api/app-info` edition `pro`): ours are the ids in
  `core.ZONE_IDS`, in `settings.keepout.zones` (machine mm), written with PATCH of the whole
  list (`syncZones`), placed from `job.keepout.at`. They follow G54 within 1 mm; further, they stay
  and the panel and the Keep-out Danger offer Move the zones (`zonePlan`, `S.zoneMoved`). Other zones go in `rig.tc.zones` for the
  routes and `core.programZoneHits`. Harness: `POST /__test/pro { pro, zones }`; `test/e2e-v30.cjs`.
- Relief beside an end of the part (`reliefBands` in cam-core): bands go in the work mesh
  roughing drops onto and in the holders' envelope (`reliefWalls`); roughing starts each
  column at its own stock height (`stockCol` in `genRough`, from what Corners' last passes left:
  `cornersLeft` reads `p.corners.done`, written by `genCorners`). Over a band Corners goes as deep
  as over the part; only its holder (`cornerHold`) or a band's chamfer (`cornerFloor`) keeps it up. `test/relief-test.js`.
- Corners › Carry on until the stock is round (`corners.round`, `cornerPlan`): after the four corners,
  flats half way between the ones before, cut from what those left (`clipPoly`), until round within
  `ROUND_TOL`. `p.corners.corners` is in cutting order, the first `faced` of them the corners.
  `test/corners-test.js`, `test/e2e-v37.cjs`.
- Probe dialog: each `data-part` is redrawn on its own, and a part inside another is compared
  without it (`partShell`), so a live readout never swaps the jog buttons under the pointer.
  Probe jobs resolve to where the machine stopped (`afterJob`: one status poll after
  ncSender's reply), and `chuck-probe.js` puts moves that need no look in between in one job.
- Checks: a place along the part (X… from the jaw face) becomes a `.rc-xat` span (`markXs`);
  hovering it calls `viewer.highlight('at:x0,x1', 'Xa|Xb')`. Simulate's red marks come from
  `simMarks` (rapids, `holderHits`, `sim.cutEvents` from the checkpoints), made once after the check.
- A finishing pass held up by the holder is a `!!` Danger; Load/Save/Download ask again
  while one shows (`withLatest`).
- ncSender's model of the rotary: its Settings `rotaryFixture` (vortex, vortex48, k12) names one
  of its own `.ncfx` files, found by name in its page's script (`takeFixture`, `ncAsset` in
  rotary-ui.js) and drawn by `buildModel` in viewer.js (`parseNcfx`, jaws on `jawOpen`'s step).
  Never copy ncSender's `.ncfx` files into this repo. The harness serves a box stand-in
  (`test/harness/fixture-model.mjs`, `POST /__test/fixture { id }`); `RC_FIXTURE_FILE=<.ncfx>`
  serves a real one to look at by hand. `test/e2e-v36.cjs`.
- Side panel tabs (`S.ui.side`: part, setups, settings; `tabsHtml`, `showSide`): the other tabs' `.rc-grp` are
  `hidden`, still in the DOM. To bring a field on show use `reveal(el)`; a click opens one section at a time
  (`openOnly`). A new check that's about one setting gets a line in `goOf` (dots and the Show… link);
  a new section needs a line in `secSum`. `openGroups` in `test/ui-helpers.cjs` shows every tab at once for
  tests about other things; the tabs themselves are `test/e2e-v41.cjs`.
- New shape (a turned shape drawn here instead of a file): its points are `job.shape.pts` (mm:
  x from the part's chuck end, r from the axis, s smooth) and it's the part while `job.shape.on`.
  A point with handles has `h: { in, out, split }`: where its two control points are from the
  point (`in` never forward, `out` never back; `shapeHandles` makes the ones that leave the
  outline as it is, `shapeCtrl` says where the outline has them). Anything that scales the points
  scales those too (`pfScale`).
  The maths is in cam-core (`shapeFix`, `shapePoly`, `shapeTris`, `shapeReach`); the UI is the
  "a shape drawn here" block in rotary-ui.js (`PF`, `shapeCommit` makes `S.raw` again,
  `drawProfile` the Profile view's SVG). The model is fixed at axis x, centre origin, scale 1;
  Scale to fit scales the points. Opening a file only sets `on` false, so the points are kept.
  `test/shape-test.js`, `test/e2e-v38.cjs`.
- Start again from › Model… (`shapeFromFile` in rotary-ui.js, `shapeFromModel` in cam-core):
  picks the axis the model is roundest about (`roundAbout`), reads the farthest it reaches all
  along (`modelProfile`, exact at the mesh's vertices) and fits points to it (`fitShape`: corners
  and widest/thinnest places are always points, handles only where Smooth or Sharp would miss;
  past `OUTLINE_MAX` points it follows less closely). `test/outline-test.js`, `test/e2e-v39.cjs`.
- Cross-sections of a drawn shape: `job.shape.secs`, stretches `{ kind, x0, x1 (null: to the end), n,
  turns, at, fade, … }` tidied by `secFix`, never overlapping (`SEC_KINDS`, `secR` is the radius at an
  angle, `shapeRings` the mesh's points, which follow the twist so corners stay sharp). For flat sides
  the outline is half the size *across the flats*. Whatever scales or flips the points does `secs` too
  (`secScale`, `secFlip`). With none, `shapeTris` is as it was. The UI is `secsHtml` / `secField` /
  `pfSide`. Flutes' `ends` (round, square, ease): a round end's length is `o.el` (`secEnds`), and its rings have
  their own angles (`p`, `rimAngles`) so a row of points runs along the rim. `test/section-test.js`, `test/e2e-v40.cjs`. Screw threads are a cutting strategy
  of their own (below), not a cross-section.
- Profile's pan and zoom: `PF.cam` (`k` px per mm, and the x and r in the middle of the view; null = fitted), applied in `drawProf`.
  Previews of the menus' shapes: `PF.peek` (`peekShape`, `peekEnd`). `drawProfile` swaps it into `job.shape` only while it draws, and
  `syncViewer` does nothing while one is up in 3D (`peekCam`), so nothing about the job changes. `test/e2e-v45.cjs`.
- Split (Profile and 3D together): `S.ui.split` (`on`, `dir`, `at`; localStorage `rcam.split`), on show when `splitFor(tab)`.
  `S.ui.tab` stays `prof` or `3d`, so what's visible is `splitShown()`, not the tab. A dragged point redraws only the
  3D picture (`shapeLive`); the part is made on letting go. `test/e2e-v43.cjs`.
- Threads (`thread` strategy; "threads" block in cam-core): the sizes are on the strategy (`threadApply` from a
  preset or My threads, `job.my_threads`), `x0`/`x1` from the part's chuck end. `threadOn` places it, `threadRadius` is the
  one description of the finished surface: the 3D view's mesh (`threadTris`) and the simulation's target
  (`Sim.cutThreads`, only once the program has a thread op) both come from it. The part's own mesh stays the plain rod, so
  other strategies never see grooves. Hand: right-hand is x = −c·θ (θ from +Z toward +Y), so which way X goes as A counts up
  depends on `hand` and `a_sign`. The bit is `cutterOf` shape `vee`, `[v bit: …]` in the program, cut exactly by `veeRay` in
  cam-sim. A V bit shorter than the groove goes down in layers (`threadTrips`), its straight part only where the layer above cleared. `threadStock` says what it's cut on (the stock as a dowel, or what the strategies above turn). `threadProblems` stop Generate; `threadNotes` show live with their buttons (`threadMsgs`).
  `test/thread-test.js`, `test/e2e-v42.cjs`.
- The CI tests are in `.github/workflows/tests.yml`. Before a test ZIP, run them
  plus the e2e tests that touch what changed.
