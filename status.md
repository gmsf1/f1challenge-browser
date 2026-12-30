# 1999–2002 graphics handoff

Updated 30 December 2026. [PR #3](https://github.com/gmsf1/f1challenge-browser/pull/3) is the remaster branch against main. Follow-up work is on `feat/mobile-control-layout`. [Cloudflare Pages](https://f1challenge.pages.dev/) serves [82fc7619](https://82fc7619.f1challenge.pages.dev/) with relay 22a591bf and the existing local launcher artwork and visitor counter.

The launcher now supports customizing controls, analog steering, public and unlisted rooms, and deleting cached game files. Keep GRID_PATCHES=work/trees/grid when preparing Pages. With the supplied 7z, a fresh public host reached Practice 1 in Edge mobile emulation. The reported Mac and phone LAN crash remains unconfirmed. Physical fullscreen, two-player racing and a full lap still need device testing.

## Resume here

Open [localhost:8014](http://localhost:8014/?autoplay) and refresh to import the updated archives. The active copy is `work/park2/game`. Keep 8014 as the only game server. If stopped, restart from the repository root with `python3 web/serve.py --port 8014 --game work/park2/game`. The preview defaults to Toyota #25. Select a season, team and driver under Test Day. **X** cycles the driving cameras alongside Insert and the camera button. The local GMS profile has no X assignment and keeps C for TC override.

The priority is a realistic 2002 season look, especially Ferrari and McLaren. Keep the glare low. Leave the actual drive to the user. The next useful checks are frame times during a full lap, a moving cockpit and exterior comparison in daylight and a close look at the second drivers' number panels.

## Mobile controls

- On track the mobile camera fills the landscape viewport. The HUD and menu hit targets stay in the centered 4:3 area. The translucent controls use safe-area insets and suppress double-tap zoom. At the name prompt tap **Name**, type up to 25 characters, tap **Type** and confirm with the in-game checkmark. **Camera** replaces **Name** on track.
- `tests/mobile.cjs` passed on 19 viewport sizes. The separate layout checks in `work/wide/` covered 33 sizes in Chromium and WebKit. Both engines registered repeated taps at 100% zoom. Edge phone emulation on production created a profile from the original 7z. Check Safari on a physical phone for keyboard and fullscreen behavior.
- Use [the local picker](http://localhost:8014/?choose) to test ZIP and 7z imports. The stock 1,807-file 7z matched the team, tyre, circuit and tree patches. Camera cycles through the closer TV cockpit with HUD support. Mobile controls include Limiter, Mirrors, HUD and hold-to-restart. The launcher remembers Low, Medium, Full or In-game.
- After an iPhone 15 Pro refresh report, the iOS launcher now stages 7z files in temporary browser storage and retries interrupted launches on Low when the user presses Play again. In Edge emulation the WebAssembly buffer fell from 2,624 to 1,472 MiB and startup workers from 16 to 8. WebKit tested recovery and headless engine startup separately. Physical iPhone memory use and gameplay still need verification.
- Reproduced missed bottom menu taps with a 1024 × 768 import. The pointer now follows the Direct3D back buffer size instead of assuming 640 × 480. Touch hover, press and release span game frames so a slow render cannot swallow the tap. The mobile layout keeps driving controls clear of the bottom menu row.
- Verified the HTML, loader, JS and WASM byte for byte on 8014 and production. The Edge local and Chrome deployment checks in `tests/mobile.cjs` covered 17 viewport sizes with simulated input. With a 720 × 1612 emulated screen and a 1024 × 768 game, taps reached [Select Circuit](work/align/check-circuit.jpg) and the [Albert Park pits](work/align/check-pit.jpg). A 1280 × 960 game also accepted Back at a simulated 230 ms between frames. Physical devices remain unverified.
- The gamepad button toggles the [touch controls](docs/guide.md#mobile-controls). Mobile fullscreen uses the stage so the buttons stay visible. Browsers without native fullscreen can fill the page.
- Production and localhost served the same updated HTML and loader. `node tests/mobile.cjs` passed locally and on the deployment URL. Edge phone emulation on 8014 reached the [Albert Park pits](work/mobile/pit.jpg) by touch, changed cameras, registered [steering and gas together](work/mobile/steer.jpg), paused and rotated to [portrait](work/mobile/cockpit.jpg). Physical phones and a complete lap remain untested.

## Frame pacing and resolution

- `352ecf4` wakes the simulation on display ticks, skips redundant WebGPU work and fixes depth-buffer reuse after repeated resizes. Under sustained load on large displays, internal resolution drops in 20% steps down to 1080 pixels high. This can soften the image while keeping car meshes, 3D trees and effects intact. Resizing or toggling fullscreen restores the initial scale.
- On a heavily loaded machine with a 22-car grid, fixed rendering at 4096 × 2732 averaged 12.8 FPS and adaptive rendering at 1620 × 1080 averaged 32.4 FPS. The 95th percentile frame interval fell from 116.7 to 50 ms. At 3456 × 2234, adaptive rendering averaged 31.2 FPS on the grid and 28.4 FPS as the AI started. The player stayed stationary. Run `python3 work/pace/stats.py` to summarize the local captures.
- Browser and Node builds, camera motion, frame pacing, car shadow, Edge launcher and adaptive resolution tests passed. Thirteen consecutive resizes produced no WebGPU validation errors. Local and production loader, JS and WASM matched the staged files. Production grid code and manifest also matched.

## Track trees

- Verified all 120 files on production against the staged tree build. Edge rendered 2002 Albert Park with [local auto-import](work/trees/localpit.jpg), a streamed folder on preview and a [persistent stock import on production](work/trees/livepit.jpg). All four Australian scenes reference the 156 rebuilt meshes with no seasonal overrides. The production and local stationary captures reached 60 FPS.
- Albert Park now uses 156 rebuilt meshes in all four seasons, including groups and perimeter rows. Look at the 200 m board before the Bridgestone bridge. See the [same-camera comparison](work/trees/comparison.jpg) and [Cloudflare preview](work/trees/cloudstreampit.jpg). These stationary views use a different garage position in an isolated test copy. The local game retains its normal start positions.
- The preview changes 1,424 tree meshes at 14 venues, four Australian foliage maps and 32 scenes. Trunks, limbs and folded, textured foliage stay fixed as the camera turns. Brazil, Spain, Great Britain, mixed scenery and background art are unchanged. There is no wind animation.
- Both input sets passed the geometry checks and the [Pages patch](docs/guide.md#graphics-patches-on-pages) comparison for 63 archives and 32 scenes each. All 50 changed circuit files matched over HTTP on 8014. The local server uses standard archive names. Old PARK02 and PARKMAP copies are unused. A changed local manifest triggers a fresh browser import, which can reset browser-only saves.
- Set `GRID_PATCHES=work/trees/grid` when running `./cloud/prepare.sh`. Pages applies deltas and scene flag offsets by exact input hash as the game reads the files. Only the browser build and graphics patches are public. A missing or modified archive may leave part of a track unpatched.

## Four-season update

- `4293fac` extends the liveries, materials and wheel controls to 44 teams across four seasons. It joins the upper McLaren seam and corrects cockpit and exterior highlights on both cars each year. The F2000 and C21 shadow wings use an extra texture slot.
- Both `work/seasons/run_web` and `work/seasons/remastered` passed `tests/check_grid.py` against their sources. Each contains 88 cars, 130 updated maps and 16 corrected McLaren meshes. After restarting 8014, all 44 served archives matched the remastered build byte for byte.
- The earlier car-only patches were staged in `work/seasons/grid`. The worker waits for the first read because the game checks all four seasons at startup. Both input sets passed the 45-archive content comparison. The shared tyre archive uses the same patch for both.
- Verified 102 production assets against the staged files. Edge loaded the 2002 McLaren at the A1-Ring from a streamed folder on preview and a persistent folder in production. X cycled overhead, nose and cockpit views. See [local](work/seasons/localcamera.jpg) and [production](work/seasons/livecamera.jpg) captures. These were stationary checks.
- The deployed launcher and visitor counter include existing working-tree changes preserved from the previous production site. They remain outside the graphics commit.

## Earlier 2002 work

- `6602df7` adjusts the WebGPU paint reflections and sun highlight. Remastered applies this pass across seasons. The HUD is separate.
- `a98795b` builds the local Albert Park preview and 2002 cars. The paint and wheel coordinates are in [tools/grid_2002.py](tools/grid_2002.py). The builder [tools/park_preview.py](tools/park_preview.py) reads each vehicle's selected livery and mesh. McLaren and Minardi use one body and wing map per driver. The other teams share their maps. Preserve driver-specific UVs.
- The broad pink patch on the Ferrari persisted when testing the original Specular and Environment Map switches separately. Reducing the body and wing material specular RGB removed most of it. The preview uses 0.12 on the painted cars and 0.19 on McLaren. Leave the exponent, other materials and display faces alone.
- All 22 steering wheels have raised controls. The #25 Toyota alone gets the reshaped rear wing. The preview includes the 91 Albert Park trees and shared dry tread maps. The [guide](docs/guide.md#albert-park-and-the-19992002-grids) covers the builds, photo links and scope.
- `97db561` adds [tests/check_grid.py](tests/check_grid.py). Run it against the matching source and preview. Build again into a fresh folder from `work/remastered` or `work/run_web`. Applying the transforms twice is unsupported.

## Earlier 2002 verification and evidence

- Clean builds from both sources passed the archive comparison for 22 drivers, 26 bitmaps, wheel geometry and unchanged earlier season team archives. All 11 local HTTP archives matched the remastered build byte for byte.
- `PROFILE=host/profile.f1c.h ./build_web.sh` built browser and Node outputs. WebGPU compilation reported no shader diagnostics. The camera motion, frame pacing and car shadow C tests passed.
- Ferrari #1 and McLaren #3 loaded in a fresh Edge profile at Albert Park. The dry Test Day screen reached 60 FPS on both. No driving or race frame times were measured. Other drivers were checked at file level.
- See [before and after](work/grid/comparison.jpg), [reference photos](work/grid/photos.jpg) and [nose layouts](work/grid/v2/new.jpg) locally. The original photos include race, display and studio views. This is a visual approximation using the installation's sponsor artwork. Race-specific sponsor variants are incomplete.
- The original game, photos, generated MAS archives and captures stay under ignored `work/`. The launcher, visitor counter and related tests have separate uncommitted edits in this checkout. Preserve them when staging graphics changes.

## Fast check

```sh
git status --short --branch
python3 tests/check_grid.py work/remastered work/park2/game
curl -fsS -o /dev/null http://localhost:8014/
```
