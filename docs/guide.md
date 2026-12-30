# F1 Challenge 99–02 · Developer guide

[Back to the README](../README.md) · [Build](#build-from-source) · [Graphics](#picture-quality) · [Car tools](#texture-tools) · [LAN](#virtual-lan) · [Hosting](#cloudflare-deployment) · [Debugging](#debugging)

## Build from source

You can [play the hosted build](https://f1challenge.pages.dev/) without installing the toolchain. To build the port yourself, run the commands below from the repository root.

| Requirement | Purpose |
| --- | --- |
| Python 3, `venv`, Capstone and pefile | Translate x86 functions into C |
| [Ghidra 12](https://ghidra-sre.org/) and a compatible JDK | Export the game's function list |
| [Emscripten](https://emscripten.org/) with `emcc` on your path | Compile WebAssembly with threads, WasmFS and the emdawnwebgpu port |
| Node.js and npm | Install the ZIP and 7z readers and run the headless build |
| Your own readable v1.0.2.6 executable | Supply the original game image for translation |

The original retail disc executable uses SafeDisc. This project does not include or remove copy protection. Use a compatible, readable executable that you own. A mod that runs in the browser may have a different launcher and is unsuitable as the translator input.

### 1. Prepare the tools

```sh
python3 -m venv .venv
.venv/bin/python -m pip install capstone pefile
npm ci --prefix cloud/site
mkdir -p work/exe_candidate
```

Place the executable at `work/exe_candidate/f1c.exe`. Set `GHIDRA` to your Ghidra installation directory, the one containing `support/analyzeHeadless`.

### 2. Export, translate and compile

```sh
export GHIDRA="/path/to/ghidra_12.x_PUBLIC"
./ghidra/export.sh work/exe_candidate/f1c.exe work/functions.json
./tools/translate_f1c.sh
PROFILE=host/profile.f1c.h ./build_web.sh
```

[The exporter](../ghidra/export.sh) writes function metadata and CSV reports under `work/`. [The translation script](../tools/translate_f1c.sh) sets the game-specific `setjmp` and `longjmp` addresses and applies [the default settings](../host/f1c.patches). [The build script](../build_web.sh) compiles the generated C in `out_all/` and produces browser and Node builds under `build_web/`.

### 3. Start the local launcher

```sh
./start.sh
```

On macOS you can also double-click [Start.command](../Start.command). Stop the server with **Ctrl+C**. The local server sets the cross-origin isolation headers required by WebAssembly threads.

| Address | What opens there |
| --- | --- |
| [localhost:8007](http://localhost:8007/) | Normal launcher with a ZIP, 7z or folder picker |
| [localhost:8009](http://localhost:8009/?autoplay) | Optional [Toyota preview](#toyota-preview) server |
| [localhost:8010](http://localhost:8010/) | Automatic launch when `work/remastered/SeasonData/Vehicles` is present |

Each port has separate browser storage. To serve an installed game directly, run `python3 web/serve.py --game work/run_web --port 8007`. To force a picker instead, pass `--game ''`. The server binds to the loopback address.

A complete installation needs the game data, including the contents of the disc's `main.dmp` RAR where applicable. Check that `Config.ini` points to the correct circuits, vehicle audio and replay directories. The launcher sets `VIDEOGUID=D7B71E3E-4212-11CF-077A-9A2106C2CB35` in the browser copy for the graphics adapter.

<details>
<summary><strong>Native and headless builds</strong></summary>

The macOS native build also needs SDL2, Clang and wgpu-native under `third_party/wgpu`. Set `WGPU` or `SDL2` to override their locations. Use a copy of your game directory for testing. The native and Node builds can write saves directly to it.

```sh
PY=.venv/bin/python PROFILE=host/profile.f1c.h ./build.sh work/exe_candidate/f1c.exe work/functions.json
node build_web/node/recomp.js /path/to/test-copy
```

The native script regenerates `out_all/`. Run `./tools/translate_f1c.sh` again before rebuilding the browser version. [Differential tests](../tests/difftest.py) use Unicorn to compare translated instructions with x86 execution.

</details>

## Archive imports

Open one unencrypted ZIP or 7z containing a complete installation. The launcher unpacks the files locally and stores the game in this browser. Return to the same site and browser profile to see **Play Solo** and **LAN multiplayer** with your saves. Opening another game replaces the installed copy and its saves. If storage is too low, the launcher can stream large files for a temporary session. Private windows and browser storage eviction can remove cached data.

On iPhone and iPad, use a regular browser tab with enough free storage for the unpacked game. The launcher copies 7z files into browser storage before **Play Solo** to release the archive from memory. If the tab reloads before the first frame, the launcher can reuse that copy and selects **Low** for the retry. Your saved graphics preference stays unchanged.

## Mobile controls

When the game asks for a name, tap **Name** at the top left. Use the phone keyboard, tap **Type**, then tap the checkmark in the game. You can reopen **Name** to correct the text before confirming. Names can contain up to 25 characters.

On phones and narrow screens, tap the game menus directly. The gamepad icon shows or hides the driving buttons. Hold a steering arrow with one thumb and **Gas** or **Brake** with the other. **Gear −** and **Gear +** shift down and up. **Menu** sends Esc and **Pause** sends P. Tap **Limiter** for the pit speed limiter (E), **Mirrors** for cockpit mirrors (1) and **HUD** for the driving display (2). Hold **Restart** for 0.8 seconds to restart a race (Y). Slide off or release early to cancel. These buttons use the default keyboard assignments.

Turn the phone sideways to fill the available screen while driving. The 3D camera adapts to the screen ratio. The HUD and menu buttons keep their original proportions. The translucent controls sit over the track and accept repeated taps without requesting browser zoom. **Camera** replaces **Name** while driving. Tap it to cycle views, including the closer TV cockpit with HUD support. Tap **HUD** to show or hide the display. If Safari keeps the browser bars visible, try **Share → Add to Home Screen** and launch the game from its icon. You may need to select the archive again in that window.

Open **Customize touch controls** in the launcher or tap the sliders next to the gamepad in the game. Choose **Arrows** or **Stick**. Drag a driving control or the camera, then adjust its size and opacity. Use ⇅ to move the editor out of the way. **Save** remembers positions separately for portrait and landscape on this browser. The menu keeps its original controls so you can still reach the icons.

Slide horizontally from the point where you touch the stick. Lower **Sensitivity** for finer movements near the center. Increase **Travel** to move farther before reaching full lock. The defaults are 65% and 85 CSS pixels. The stick centers when you lift your thumb.

**Delete cached game files** removes this site's installed and temporary games and their browser saves after confirmation. It leaves the original files and your control and graphics preferences alone.

## Picture quality

After opening the game files, choose **Graphics** before starting solo or LAN play. The browser remembers your choice. **Full** is the default. **Medium** caps the picture at 720 pixels high. **Low** caps it at 480, reduces filtering and skips the final smoothing pass. Both reduce game detail and start with the extra effects off. For individual controls choose **In-game**, then open **Options → Display**. This also starts with the extra effects off. Temporary sessions reset in-game settings when reopened.

On localhost and Cloudflare Pages, move the pointer over the game to reveal **Remastered**. The renderer adds distance haze, local contrast, a filmic tone curve, vehicle paint reflections and soft vehicle shadows. It applies motion blur and ambient occlusion to the scenery before drawing the HUD. The screen-space sun effect is disabled.

Full and In-game start at up to 2× pixel density. When rendering repeatedly misses the 60 FPS target on a large canvas, the browser reduces the internal dimensions in 20% steps down to a minimum picture height of 1080 pixels. The cars, track meshes and effects stay in place. Resizing the game window or switching fullscreen restores the selected scale.

Append settings to the launcher URL. [Try reduced motion blur with stronger contact shading](https://f1challenge.pages.dev/?rc_motion=0.5&rc_ao=1.2).

| URL option | Effect |
| --- | --- |
| `?rc_realism=0` | Start with Remastered off and use the game's shadow setting |
| `?rc_motion=0` | Disable camera motion blur. Strength ranges from 0 to 2 and defaults to 1. |
| `?rc_ao=0` | Disable ambient occlusion. Strength ranges from 0 to 2 and defaults to 1. |
| `?rc_smooth=0` | Disable interpolation between 3D frames |
| `?rc_post=0` | Disable FXAA and edge-limited sharpening on the letterboxed 640 × 480 picture |
| `?rc_no_aa_filter=1` | Reduce anisotropic filtering from 16× to 8× where the game requested trilinear filtering |
| `?rc_maxdetail=0` | Use the game's display presets and disable per-frame detail overrides |

<details>
<summary><strong>Rendering details and tradeoffs</strong></summary>

- **Motion blur** uses the previous view and current depth. It skips camera cuts, long frames, changes in field of view and sharp depth transitions.
- **Ambient occlusion** samples six directions at two distances and ignores large depth jumps to reduce halos. A stencil mask protects the steering wheel, tires and other visible vehicle parts from both effects. Unusual mod meshes can defeat the first-vertex position check used to identify vehicles.
- **Reflections** use brightness and color to estimate gloss. Bright track markings can appear reflective.
- **Shadows** project nearby vehicle meshes along the sunlight direction and check ground contact against the car's underside. A 20 m region limits the cost. Distant or hidden geometry can lose its shadow.
- **Interpolation** inserts a midpoint when the display consistently refreshes faster than the game. It estimates small edge movements and favors the most recent frame when the pictures differ sharply. It can add one refresh of latency. The `?fps` counter measures game frames only.

</details>

## Texture tools

These optional tools change the local car models and maps. Toggling **Remastered** affects the lighting and post-processing while the installed models stay in place.

> [!WARNING]
> Work on a copy. The standalone upscaler rewrites each archive in place and keeps an `.orig` backup. The all-car generator writes to a separate output folder.

Install [Real-ESRGAN ncnn/Vulkan](https://github.com/xinntao/Real-ESRGAN-ncnn-vulkan/releases) and its models in `work/realesrgan/bin`. The commands below use [uv](https://docs.astral.sh/uv/) and a stock installation at `work/run_web`.

### All-car remaster

```sh
PROFILE=host/profile.f1c.h ./build_web.sh
uv run --with pillow --with numpy python tools/remaster_cars.py work/run_web work/remastered
./start.sh
```

[The generator](../tools/remaster_cars.py) processes 44 team archives across the four original seasons. It refines both drivers’ close-up body and cockpit meshes, default liveries, wings and steering wheels. Phong tessellation adds up to 3 mm of curvature at shared edge midpoints while preserving hard edges, seams, thin triangles and the original distance models. Selected maps double in each dimension up to 2048 × 2048. The one-time conversion uses the GPU and can slow down other games.

### Albert Park and the 1999–2002 grids

Use the all-car remaster above or replace `work/remastered` with `work/run_web` in both commands for a stock installation. The [preview builder](../tools/park_preview.py) needs a new output folder and space for a full copy of the game. Use the original team and circuit archives as input each time. The changes to the WebGPU renderer also require a [browser rebuild](#build-from-source).

```sh
uv run --with numpy --with pillow python tools/park_preview.py work/remastered work/grid-preview
python3 tests/check_grid.py work/remastered work/grid-preview
python3 web/serve.py --port 8014 --game work/grid-preview
```

Open [the local preview](http://localhost:8014/?autoplay) and choose **Test Day → 2002 → Australia**. Try Schumacher or Barrichello in the Ferrari and Coulthard or Räikkönen in the McLaren. Press **X** to cycle the driving cameras. **C** retains traction-control override. The McLaren fix joins the mirrored nose seam and smooths the highlights ahead of the cockpit on the MP4/14 through MP4-17.

- The [team layouts](../tools/grid_2002.py) adjust the nose, seams and colours for 11 teams per year from 1999 through 2002. The builder reads each driver's vehicle file to preserve the shared and driver-specific liveries. All 88 close-up steering wheels have raised controls. The wheel display and paddles keep their existing geometry.
- Specular RGB on body and wing materials falls from 1.0 to 0.12, or 0.19 for the silver McLarens. This also applies to distant models. Their geometry and the physics remain unchanged. The browser renderer's softer clear coat applies whenever Remastered is enabled, across seasons.
- The F2002's white engine cover follows [Schumacher on track](https://commons.wikimedia.org/wiki/File:Mschumacher_2002.jpg). The pylons and nose take cues from the [museum car](https://commons.wikimedia.org/wiki/File:Ferrari_F2002_front-right_Museo_Ferrari.jpg). The [MP4-17](https://commons.wikimedia.org/wiki/File:McLaren_MP4-17_of_David_Coulthard,_2002.jpg) has a red-orange lower lip and separate sidepod artwork for David and Kimi. The preview keeps the game's driver names in place of the tobacco branding. Sponsor layouts varied by race.
- At Albert Park, look beside the 200 m board before the Bridgestone bridge. All four seasons use 156 rebuilt tree meshes, including groups and rows. The trees have tapered trunks and bent, textured foliage around the trunk. The broadleaf trees also have forked branches. The [elm](../tools/assets/elm.png) and [palm](../tools/assets/palm.png) are Canva-generated textures. The preview updates selected trees at 14 circuits. Brazil, Spain, Great Britain, mixed scenery and distant backdrops keep their original art. The foliage is static. All cars using the shared dry tyre maps get new tread detail in the preview.
- Only the Toyota #25 gets the reshaped rear-wing elements. Both Toyota drivers share the cockpit trim and nose texture.
- The TF102 paint and decals reference [McNish on track](https://commons.wikimedia.org/wiki/File:McNish_toyota_2002.jpg), [the #25 in the garage](https://commons.wikimedia.org/wiki/File:Toyota_TF102.jpg) and [the nose badge](https://commons.wikimedia.org/wiki/File:TF102_nose_cone.jpg). The builder redraws the diagonal brushwork and access cover, outlines each driver’s number and adjusts the sidepod and wing colours. It uses the sponsor art from your installation. The reference photos stay out of the archive.

### Toyota preview

Try Allan McNish’s 2002 Toyota TF102 #25 first. The preview gives his car a separate livery prefix so #24 keeps its original maps. Start with fresh output directories.

```sh
mkdir work/toyota-textures
cp work/run_web/SeasonData/Vehicles/Toyota/2002_TF102/TEAM.MAS work/toyota-textures/ai.mas
uv run --with pillow --with numpy python tools/upscale_mas.py work/toyota-textures/ai.mas \
  --max-out 4194304 --skip '^(?!TOYOTA(WING|STEERING)?\.BMP$)'
uv run --with numpy python tools/toyota25.py work/run_web work/toyota-textures/ai.mas work/toyota25
python3 web/serve.py --port 8009 --game work/toyota25
```

Open [the preview](http://localhost:8009/?autoplay) and select **2002 → Toyota → Allan McNish**. Use Test Day to compare it with the installation on port 8007.

<details>
<summary><strong>Individual archives and texture experiments</strong></summary>

- [mas.py](../tools/mas.py) lists, unpacks and packs `CUBEMAS4.10` archives. Use `pack --like ORIGINAL` to keep the header.
- [upscale_mas.py](../tools/upscale_mas.py) processes 24-bit BMP and 24/32-bit TGA textures. It preserves the magenta color key, upscales detailed alpha channels and caches results by content. The default `--max-out` limit cleans up textures at their existing size when doubling would exceed 1024 × 1024.
- [detail_synth.py](../tools/detail_synth.py) can add grain to a plain resize of tarmac, grass, gravel, foliage and sky. These textures are skipped by default. Use `--skip` or `--max-px` to limit the work. Doubling all ground textures on A1-Ring exceeded the 1.5 GB game heap in testing.
- [sd_enhance.py](../tools/sd_enhance.py) experiments with Stable Diffusion 1.5 and ControlNet Tile. The standalone upscaler uses the grain tool for tarmac because it preserves surface detail and tiles better.

For the 2002 team archives, set `GAME` to a working copy. Each archive can grow from roughly 2 MB to 7–14 MB.

```sh
uv run --with pillow --with numpy python tools/upscale_mas.py "$GAME"/SeasonData/Vehicles/*/2002_*/TEAM.MAS --grain 1.0
```

</details>

## Virtual LAN

For the hosted relay, follow [Multiplayer](../README.md#multiplayer). To run your own relay locally, start the launcher and open another terminal.

```sh
uv run --with websockets python server/lan_relay.py --port 8765
```

Open [the same local room](http://localhost:8007/?autoplay&lan=ws://localhost:8765&room=f1) in two separate browsers on the same machine. Tabs in one profile share storage. Use the in-game Multiplayer menu to host and join. Add `&playername=Alice` to rename the local player or use the launcher’s **Player name** field.

[The Winsock layer](../host/winsock.c) assigns virtual addresses of the form `10.77.0.<id>`. The [relay](../server/lan_relay.py) carries UDP, UDP broadcasts and TCP over WebSockets. It caches the host's last status response so discovery still works when a background tab responds slowly. Use `--trace` to log every frame.

The separate [lockstep server](../server/README.md) is experimental. AI and physics determinism remain unverified for F1 Challenge.

## Cloudflare deployment

The [hosted launcher](https://f1challenge.pages.dev/) uses Cloudflare Pages. [The Pages configuration](../cloud/pages/wrangler.jsonc) binds `LAN_RELAY` to the `f1challenge-relay` Worker in the same account. Unlisted rooms use separate Durable Objects. Public rooms share a directory object with isolated channels. The optional private game bucket is bound only if GAME_BUCKET is set at deploy time.

Build the browser version first, install the dependencies for both Cloudflare projects and authenticate the Cloudflare CLI. For a new account, review [the relay configuration](../cloud/relay/cloudflare.config.ts) and deploy the Worker before publishing Pages.

```sh
npm ci --prefix cloud/relay
npm run deploy --prefix cloud/relay
./cloud/prepare.sh
(cd cloud/pages && ../site/node_modules/.bin/wrangler pages deploy --project-name f1challenge --branch main --force)
```

[prepare.sh](../cloud/prepare.sh) stages the web assets, ZIP and 7z readers, licenses and WebAssembly build in `cloud/site/public`. Its `_headers` file enables cross-origin isolation. Keep your game files outside that directory.

### Graphics patches on Pages

On localhost and Pages, ZIP, 7z and folder imports use the same [graphics patches](../web/grid.mjs). The game applies them in memory when it reads matching team archives, dry tyre maps, track archives and scenes. A local SHA-256 check skips unknown versions, including edited team archives. A failed download falls back to the imported archive. The 2002 McLaren patch uses 2048-pixel body textures and higher-resolution driver gear. The [Coulthard car](https://commons.wikimedia.org/wiki/File:McLaren_MP4-17_of_David_Coulthard,_2002.jpg) and [MP4-17 nose](https://commons.wikimedia.org/wiki/File:McLaren_MP4-17_2002.jpg) informed the silver shading and orange lip. The builder uses the existing Real-ESRGAN installation if available and falls back to Lanczos resizing. The **Remastered** toggle changes rendering effects independently. Tree patches apply on track load. Each matching scene disables camera-facing rotation for its rebuilt trees.

The local server uses the patches staged in `cloud/site/public/grid` by default. To use a generated set directly, run `GRID_PATCHES=work/grid-patches python3 web/serve.py --port 8014 --game ''`. Open [the file picker](http://localhost:8014/?choose) to test a fresh import. Without a patch index, the game uses the original assets.

To include both stock and upscaled inputs, build the remastered preview above, then run these steps before the Pages deploy command. Set `GRID_PATCHES` on the final preparation step. Running it again without the variable stages an empty patch index.

```sh
uv run --with numpy --with pillow python tools/park_preview.py work/run_web work/stock-preview
uv run --with numpy python tools/grid_patches.py work/grid-patches \
  --pair work/run_web work/stock-preview --pair work/remastered work/grid-preview
node tests/grid_patches.mjs work/run_web work/stock-preview work/grid-patches
node tests/grid_patches.mjs work/remastered work/grid-preview work/grid-patches
GRID_PATCHES=work/grid-patches ./cloud/prepare.sh
```

For a Workers-hosted site, authenticate with `cf auth login` and run `npm run deploy --prefix cloud/site` after preparing the assets. The launcher maps `f1challenge.<subdomain>.workers.dev` to `f1challenge-relay.<subdomain>.workers.dev`. For a custom domain, configure `PUBLIC_RELAY` in [loader.js](../web/loader.js).

## Debugging

Start with [the local host log](http://localhost:8007/?autoplay&log). Add `&trace` to log each game function on its first call, `&d3d=1` to log Direct3D object creation or `&fps` to log game frame rates.

Use environment variables with the native and Node builds. In the browser use lowercase query parameters, such as `?rc_no_cull=1`.

| Variable | Purpose |
| --- | --- |
| `RC_LOG_DRAWS=<frame>` | Print draw states and clears for one frame |
| `RC_DUMP_TEX=<dir>` and `RC_DUMP_LEVEL` | Dump textures for [texsheet.py](../tools/texsheet.py) |
| `RC_CLEAR_COLOR=ffff00ff` | Highlight pixels that never receive a draw |
| `RC_ONLY_DRAWS=a-b` or `RC_SKIP_DRAWS=a-b` | Isolate a range of draws |
| `RC_NO_CULL=1` | Disable face culling |
| `RC_INPUT` | Script input, for example `?rc_input=500:at=612:458,560:click` |

The [mod import test](../tests/mod_import.cjs) opens a fresh Edge session with a 340 MiB quota for each input. With Playwright available to Node, serve the launcher using `python3 web/serve.py --game ''` and run this in a second terminal with your own game paths.

```sh
TEST_ORIGIN=http://localhost:8007 node tests/archives.cjs  # requires 7zz
node tests/mod_import.cjs "/path/to/game.7z" "/path/to/game.zip" "/path/to/installed-game"
```

### Compiled defaults

The game can overwrite player settings as a session starts. [The translation patches](../host/f1c.patches) adjust the Beginner and Novice difficulty presets at `0x4adf10` so Braking Point Assistance, Spin Recovery and Pit Lane Assistance start off.

[The F1 profile](../host/profile.f1c.h) applies the selected launcher preset through the table at `0x4af1f4` and the per-frame detail values. In-game leaves both under game control. The maximum Texture Detail value is 3 because 4 would produce a negative mip skip count. Rebuild WebAssembly after editing the profile.

## Credits

- [Dhaiwat Pandya](https://github.com/Dhaiwat10) created [cricket07-browser](https://github.com/Dhaiwat10/cricket07-browser), the MIT-licensed foundation for the translator, runtime, Windows host layer, renderer, loader and netplay server.
- **Manvindar Singh** adapted the game profile, F1 host functions, unwinding, input, cursor, audio, graphics, LAN bridge, launcher, driving aids and texture tools.
- **Image Space Incorporated and Electronic Arts** created and published the original game. The browser port emulates Bink calls with short intros and looping menu backdrops. Full movie playback is unavailable.
- The toolchain includes [Ghidra](https://ghidra-sre.org/), [Capstone](https://www.capstone-engine.org/), [Unicorn](https://www.unicorn-engine.org/), [Emscripten](https://emscripten.org/), Dawn via emdawnwebgpu, wgpu-native, [minimp3](https://github.com/lieff/minimp3) [zip.js](https://github.com/gildas-lormeau/zip.js) and [7z-wasm 1.2.0](https://github.com/use-strict/7z-wasm) with [7-Zip](https://www.7-zip.org/).
