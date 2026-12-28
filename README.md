# F1 Challenge 99-02 in the browser

Browser port of F1 Challenge 99-02 (ISI/EA, Windows), using the static-recompilation approach of
[cricket07-browser](https://github.com/Dhaiwat10/cricket07-browser) (MIT, base of this tree): x86 exe →
C (Ghidra + `translator/x86toc.py`) → WebAssembly, with `host/` standing in for Windows
(D3D→WebGPU, DirectSound→Web Audio, DirectInput→gamepad/keyboard, files→OPFS).
No game files are included; bring your own copy.

## Status
Boots to the front end, loads Test Day and Practice sessions (tested on Albert Park) and renders the track, sky, pit lane and cars in Chrome
(WebGPU). Mouse and keyboard work in the menus and on track, and the driving keys and aids you set in the game are kept. A camera button at the bottom centre
cycles the cockpit views (cockpit, nose, TV cockpit): the game's key for that is Insert, which Mac keyboards lack. Home (fn + Left on a Mac) cycles the broadcast cameras. Audio works through a small Miles
reimplementation (`host/miles.c`: WAV effects, MP3 music via minimp3). The game's own LAN multiplayer works between two browsers (see Multiplayer below).
Not done: movies (Bink is faked: 1-frame intros, endless menu backdrops) and internet play beyond a relay you run yourself. The game needs about 800 MB of guest heap.

You need a *readable* exe (the retail one is SafeDisc-encrypted; this project does not include or help remove copy protection) in
`work/exe_candidate/f1c.exe`, then run `ghidra/export.sh`, `x86toc.py` and `build_web.sh` (see below). The game data is the disc plus the `main.dmp` RAR
(extract it over the install; keep the corrected `Config.ini`: `CIRCUITS\`, `AUDIO\VEHICLE\`, `REPLAYS\`,
`VIDEOGUID=D7B71E3E-4212-11CF-077A-9A2106C2CB35`). Menus: click ✓ on Test Day, pick a circuit, ✓ again, then the drive flag.

## Playing an installed mod

Open [the launcher](https://f1challenge.pages.dev/) in a WebGPU browser. Select **Choose game ZIP** for a complete game archive, or **Choose game folder** for an installation containing `Config.ini`, `Options` and season data. The tested F1 Challenge 2026 release works unchanged with either option. Install loose add-ons into a game copy first. Files stay on your device.

ZIPs use temporary storage. Folders do too when they exceed the browser quota or are larger than 2 GiB without persistent storage. Large read-only assets load on demand. Keep the tab open and the source available. Reopening a temporary session requires picking the source again and resets that session's saves. A full folder import replaces the browser's installed copy, including its local saves. InPrivate storage is separate and temporary.

The launcher checks Windows headers and recognizes compatible engine and menu layouts even if the executable was renamed. If several match, use **Game or mod**. For other mod versions the launcher checks subfolders and the browser's previous installation, then asks for a separate v1.0.2.6 installation if needed. The browser loads the mod's data and updates the graphics adapter ID in its private copy. Native DLLs and changes to the Windows engine do not carry over. Use matching mod versions for multiplayer.

## Run locally

With Python 3 and the browser build in `build_web/www`, double-click `Start.command` on macOS or run `./start.sh` on Linux. If you built the [all-car remaster](#all-car-remaster), the script opens it at `http://localhost:8010/` so its browser storage stays separate from the Toyota preview. Otherwise it opens `http://localhost:8007/` and you can use **Choose game folder** on the first visit. Press Ctrl+C in the terminal to stop the server.

Debug: `http://localhost:8007/?autoplay&log` (host log), `&trace` (each game function once), `&d3d=1`, `&fps`, and the `?rc_*` switches below.

## Picture quality
- On localhost and Cloudflare Pages, **Remastered** adds ambient occlusion, screen-space reflections, distance haze, local contrast and color grading to the 3D scene before the HUD. Move the pointer over the game and click **Remastered** to compare, or start with `?rc_realism=0`. The reflection pass estimates glossy surfaces from brightness and color, so bright track markings may pick up reflections too.
- Motion blur and ambient occlusion apply to scenery before the HUD. A stencil mask protects visible vehicle pixels, including the steering wheel and tyres. The renderer identifies vehicles by the local coordinates of the first vertex of each mesh, so mods using different coordinates may be misclassified.
- Camera motion blur uses the previous view and current depth to sample along the direction of travel. It rejects vehicle samples and depth discontinuities and skips camera cuts, long frames and changes in field of view. Set `?rc_motion=0` to disable blur.
- Ambient occlusion checks six directions at two distances to shade creases and contact areas. It ignores large depth jumps to limit halos. Set `?rc_ao=0` to disable it. Both effects accept strengths from 0 to 2, defaulting to 1. For example, `?autoplay&rc_motion=0.5&rc_ao=1.2` reduces blur and deepens contact shading.
- **Remastered** includes soft vehicle shadows. The renderer projects nearby vehicle meshes along the sunlight and checks the underside of the car for contact with the ground. A 20 m patch around the nearest visible parts keeps the cost bounded. Distant cars and parts omitted by the current camera can lose their shadows. Turn **Remastered** off to restore the game's shadow setting. The experimental screen-space sun effect is disabled in the browser.
- The browser interpolates a midpoint between 3D frames when the display consistently refreshes faster than the game. It estimates small edge movements and favors the newest picture where the two frames differ sharply. This can add one refresh of latency. Use `?rc_smooth=0` to disable it. The `?fps` counter reports game frames only.
- A post pass at present time: FXAA plus an edge-limited sharpen, with the 640x480 picture letterboxed into the window. Turn it off with `?rc_post=0` (`RC_POST=0` natively).
- 16x anisotropic filtering, applied only where the game itself asks for trilinear filtering, so decals such as car sponsors stay where they are. `?rc_no_aa_filter=1` lowers it to 8x.

## Texture tools
Offline tools in `tools/` upscale the textures inside the game's `.mas` archives. They work on a copy of the game folder (each archive is rewritten in place
and the original is kept next to it as `.orig`), never on your only copy.

- `tools/mas.py list|unpack|pack` reads and writes the `CUBEMAS4.10` archives. `pack --like ORIGINAL` keeps the original's header.
- `tools/upscale_mas.py ARCHIVE.mas ...` upscales the 24-bit BMP and 24/32-bit TGA textures 2x with Real-ESRGAN (ncnn/Vulkan; put the release binary and models in
  `work/realesrgan/bin`). The magenta colour key is filled in before the model sees it and put back exactly afterwards, TGA alpha is upscaled when it has detail, and
  textures with no detail are skipped. Results are cached by content, so a rerun only does new work. The game holds every texture in its 1.5 GB heap, so a texture whose
  upscaled size would pass 1024x1024 pixels (`--max-out`) is cleaned up by the model at its own size by default. The all-car build raises this limit specifically for car maps.
- Gritty surfaces (tarmac, grass, gravel, foliage, sky) are left alone by default, because the model smooths their grain away. `--grain 1.0` gives them a plain resize plus
  synthesized grain of the same spectrum (`tools/detail_synth.py`) instead. That doubles the pixels of every ground texture, so on a whole track (A1-Ring) it needed more
  than 1.5 GB of heap; use it on a few textures, with `--skip` or `--max-px` limiting the rest.
- `tools/sd_enhance.py` is a Stable Diffusion 1.5 plus ControlNet tile pass for experiments. On tarmac it smooths the grain and tiles worse than the grain tool, so the upscaler does not use it.

Example for the 2002 cars (a few minutes; each car's archive grows from about 2 MB to 7-14 MB):
`uv run --with pillow --with numpy python tools/upscale_mas.py "$GAME"/SeasonData/Vehicles/*/2002_*/TEAM.MAS --grain 1.0`

### All-car remaster

Start with a stock game folder and the [Real-ESRGAN executable and models](https://github.com/xinntao/Real-ESRGAN-ncnn-vulkan/releases) in `work/realesrgan/bin`. Rebuild the browser port to get the updated heap allocator before loading a full grid.

```sh
PROFILE=host/profile.f1c.h ./build_web.sh
uv run --with pillow --with numpy python tools/remaster_cars.py work/run_web work/remastered
./start.sh
```

The generator makes a separate copy in a new directory. It processes the 44 team archives from 1999–2002, including both drivers' close-up body and cockpit meshes, default liveries, wings and steering wheel maps. Phong tessellation adds up to 3 mm of curvature at shared edge midpoints. Hard edges, seams, very thin triangles and the original distance models are preserved. Real-ESRGAN doubles each selected map's dimensions, up to 2048×2048. The GPU conversion runs once and can slow down games while it runs. The launcher only loads the finished copy. The **Remastered** switch controls lighting and post-processing. Meshes and maps stay installed when you switch it off.

### Toyota TF102 #25 preview

This sample uses Allan McNish's 2002 car. It smooths the close-up body and cockpit meshes using Phong tessellation, with at most 3 mm of curvature added at shared edge midpoints. Seams and hard edges stay straight. A separate livery prefix keeps #24 on the original maps. The **Remastered** button toggles the lighting and post-processing only. Compare the car with your usual installation on port 8007.

To build the preview once, start with the original game in `work/run_web`, install the [Real-ESRGAN executable and models](https://github.com/xinntao/Real-ESRGAN-ncnn-vulkan/releases) as above, and use fresh output directories.

```sh
mkdir work/toyota-textures
cp work/run_web/SeasonData/Vehicles/Toyota/2002_TF102/TEAM.MAS work/toyota-textures/ai.mas
uv run --with pillow --with numpy python tools/upscale_mas.py work/toyota-textures/ai.mas \
  --max-out 4194304 --skip '^(?!TOYOTA(WING|STEERING)?\.BMP$)'
uv run --with numpy python tools/toyota25.py work/run_web work/toyota-textures/ai.mas work/toyota25
```

Run `python3 web/serve.py --port 8009 --game work/toyota25` and open [the local preview](http://localhost:8009/?autoplay). The first launch imports the copy into separate browser storage. Select **2002 → Toyota → Allan McNish** if your profile defaults to another car. Use Test Day for comparison.

## Multiplayer
`host/winsock.c` implements the game's Winsock calls on a virtual LAN. Players in one room get addresses `10.77.0.<id>`, and UDP broadcast, UDP and TCP
travel as frames over a WebSocket relay, so the game's own lobby (host, refresh the LAN list, join) runs unchanged.

1. Start the relay: `uv run --with websockets python server/lan_relay.py --port 8765` (add `--trace` to log every frame).
2. Open the page in two different browsers (tabs of one browser share one profile) with the same room:
   `http://localhost:8007/?autoplay&lan=ws://localhost:8765&room=f1`. The launcher's Play Multiplayer screen builds this URL for you.
3. In the game's Multiplayer menu, one player hosts. The other refreshes the LAN list and joins.

`&playername=Alice` renames the browser's profile, which is the name the lobby shows. The relay answers the game's `\status\` probes from the host's last
reply, because a host in a background tab responds too slowly for the searching game. Discovery and joining are tested between Edge and Chrome; racing
together over the relay has not been tested yet.

## Hosted demo
[Play on Cloudflare Pages](https://f1challenge.pages.dev/). Choose your local game folder, then select **Play LAN Multiplayer** and enter the same room name on both browsers. Pages forwards the WebSocket to the existing relay through a service binding.

Install the ZIP reader with `npm ci --prefix cloud/site` before serving locally or preparing a release. Deploy the Pages build with `PROFILE=host/profile.f1c.h ./build_web.sh`, then `./cloud/prepare.sh`, then `../site/node_modules/.bin/wrangler pages deploy --branch main --force` from `cloud/pages`. The Pages project needs a Worker named `f1challenge-relay` in the same Cloudflare account.

The page and the wasm build run as a static site on Cloudflare Workers (`cloud/site`, served at `https://f1challenge.<your-subdomain>.workers.dev`). Visitors pick their own game folder, which
is copied into their browser's private storage and never uploaded. The Multiplayer screen defaults to the hosted relay, a Worker with one Durable Object per room.

Deploy your own (needs `cf auth login`): run `build_web.sh`, then `cloud/prepare.sh`, then `cf deploy` in `cloud/site` (the page) and in `cloud/relay` (the relay).
The page needs cross-origin isolation for wasm threads, which `cloud/prepare.sh` sets up with a `_headers` file. The page finds the relay by name: `f1challenge.<sub>.workers.dev` talks to `f1challenge-relay.<sub>.workers.dev`. On a custom domain, set `PUBLIC_RELAY` in `web/loader.js`.

## Milestones
1. Get the exe → inspect imports (`d3d8/d3d9/ddraw`, `dsound`, `dinput`) to learn which graphics API F1C uses.
   If it's not D3D8, `host/d3d8.c` / `render_*.c` / `*shader.c` need the matching API surface.
2. Ghidra export → `work/functions.json` (`GHIDRA=... ghidra/export.sh game.exe work/functions.json`).
3. Fill in `host/profile.f1c.h` (exe name, install path, registry), then `PROFILE=host/profile.f1c.h ./build.sh game.exe work/functions.json` (native).
4. Boot to menu natively, then `PROFILE=host/profile.f1c.h ./build_web.sh` and `python3 web/serve.py`.
5. Optional: lockstep netplay from cricket07-browser (`server/`). F1C's AI and physics determinism is unverified, so the LAN bridge above is the supported route.

## Toolchain
Python venv in `.venv` (capstone, pefile). Still needed: Ghidra 12, wgpu-native in `third_party/wgpu`
(native build only), emcc (installed), SDL2 (installed).

## Debugging the renderer

All of these are environment variables natively and in Node; in the browser pass them as `?rc_<name>=<value>` (e.g. `?rc_no_cull=1`).
`RC_LOG_DRAWS=<frame>` prints every draw's state (and that frame's clears) in `[draw]`/`[clear]` lines; `RC_DUMP_TEX=<dir>` (with `RC_DUMP_LEVEL`) dumps
that frame's textures raw (`tools/texsheet.py` turns them into contact sheets); `RC_CLEAR_COLOR=ffff00ff` clears the colour buffer every frame so
undrawn pixels show; `RC_ONLY_DRAWS=a-b` / `RC_SKIP_DRAWS=a-b` bisect a frame's draws; `RC_NO_CULL=1` disables face culling; `RC_INPUT` scripts input
(also in the browser: `?rc_input=500:at=612:458,560:click,...`).
Headless runs write into the game folder (saves included), so run them on a copy.

## Credits
- **[Dhaiwat Pandya (Dhaiwat10)](https://github.com/Dhaiwat10) - [cricket07-browser](https://github.com/Dhaiwat10/cricket07-browser)** (MIT): the whole approach and the base of this tree:
  the x86-to-C translator, the runtime, the Windows/Direct3D/DirectInput/DirectSound host layer, the WebGPU renderer, the loader and the netplay server.
  This project adapts it to F1 Challenge 99-02.
- **Manvindar Singh**: the F1 Challenge port (profile, `host/f1c.c`, setjmp/longjmp unwinding, Bink/Winsock/cursor support,
  input fixes, culling and texture fixes, Miles audio, the LAN bridge and relay, the launcher, the display filters, the texture tools, the driving-aid defaults and the camera button).
- Built with [Ghidra](https://ghidra-sre.org/) (NSA, Apache-2.0), [Capstone](https://www.capstone-engine.org/) and [Unicorn](https://www.unicorn-engine.org/) (difftest),
  [Emscripten](https://emscripten.org/) with the emdawnwebgpu port (Dawn), wgpu-native for the native build, and [minimp3](https://github.com/lieff/minimp3) (CC0) for the music.
- *F1 Challenge '99-'02* is (c) Electronic Arts / Image Space Incorporated (ISI). Everyone who made the game: this is a preservation/compatibility project.

## Legal
No game files, disc images, cracked or decrypted executables are included or distributed. You must own the game and supply your own files.
Not affiliated with or endorsed by Electronic Arts, ISI or Microsoft. All trademarks belong to their owners.

## Defaults compiled into the game
The game builds its settings (driving aids, key bindings) from defaults in its code and doesn't always apply the player file in a session,
so `host/f1c.patches` changes those defaults at translation time (`translator/x86toc.py --patch-imm/--patch-reg`; run `tools/translate_f1c.sh`, then `build_web.sh`).
The Difficulty presets (function `0x4adf10`) overwrite the driving aids whenever the profile loads or a level is chosen, so the Beginner and Novice presets are patched too. That is why Braking Point Assistance, Spin Recovery and Pit Lane Assistance start Off.
The Display presets (function `0x4ae9f0`, levels 1 to 4, the last setting every option to its maximum) are applied through a jump table at `0x4af1f4`; `PROFILE_POKES` in `host/profile.f1c.h` points every level at the top one when the game starts, so the display options are at their highest whichever preset the profile holds.
The F1 profile also holds the individual graphics settings at maximum by default. Texture Detail 3 keeps every mip level. Setting it to 4 makes the loader calculate a negative number of levels to skip. Use `?rc_maxdetail=0` to disable the per-frame overrides.
