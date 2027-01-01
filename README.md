<h1 align="center">
  <a href="https://f1challenge.pages.dev/"><img src="docs/images/f1-challenge.jpg" width="100%" alt="F1 Challenge 99–02 · Browser Edition"></a>
</h1>

<p align="center">
  <strong>Race the 1999–2002 seasons or load a compatible mod in your browser.</strong><br>
  The original game runs locally through WebAssembly, with WebGPU graphics and virtual LAN multiplayer.
</p>

<p align="center">
  <a href="https://f1challenge.pages.dev/"><strong>▶ Play in browser</strong></a>
  &nbsp; · &nbsp; <a href="#first-lap">Quick start</a>
  &nbsp; · &nbsp; <a href="#controls">Controls</a>
  &nbsp; · &nbsp; <a href="#multiplayer">Multiplayer</a>
  &nbsp; · &nbsp; <a href="docs/guide.md">Build guide</a>
</p>

## First lap

You’ll need your own copy of **F1 Challenge ’99–’02** and a WebGPU browser. Start with a current desktop version of Chrome or Edge with hardware acceleration enabled.

1. **[Open the launcher](https://f1challenge.pages.dev/)** and choose your game files. They stay on your device.
2. Select **Play Solo**. In the game, choose **Test Day** and click the check mark.
3. Pick a circuit, confirm **Load Circuit**, then click the **Drive** flag.

| What you have | What to choose |
| --- | --- |
| A complete game or mod in a ZIP or 7z file | Select **Open ZIP / 7z** and choose one unencrypted archive. |
| An installed game with cars, tracks or seasons | Select **Choose game folder** and open the folder containing `Config.ini`, `Options` and the game executable. |
| Just a car, track or other add-on | Install it into a copy of the game first, then select that folder. |

> [!IMPORTANT]
> **Keep your saves safe.** The launcher saves ZIP, 7z and folder imports in this browser when space permits. A new installation replaces the previous game and its saves. Temporary sessions require you to reopen the files next time. Private windows also clear their storage when the private session ends.

## On track

| Original game · Cockpit | 2026 mod · Baku circuit |
| :---: | :---: |
| ![Red single-seater on the pit straight with timing, gear and fuel displays](docs/images/classic.jpg) | ![Onboard view over the Alpine cockpit on the Baku street circuit](docs/images/baku.jpg) |

**Remastered graphics** · Move the pointer over the game and toggle **Remastered** to compare lighting, contact shadows, reflections and color grading. Motion blur and ambient occlusion apply to the scenery before the HUD is drawn. [Tune the effects](docs/guide.md#picture-quality) or [remaster the stock car models and textures](docs/guide.md#all-car-remaster) locally.

**Mods** · The launcher checks the engine inside each executable, so renamed games can work. If multiple versions match, use **Game or mod** to pick one. The F1 Challenge 2026 ZIP and installed folder both reached the Alpine menu in Edge. The ZIP also loaded Baku with 21 AI opponents.

**Sound and input** · The port plays WAV effects and MP3 music. Connect a gamepad before launching, or use the keyboard and mouse. Change bindings under **Options → Controller Assignment**.

## Controls

| Action | Default keys | Action | Default keys |
| --- | --- | --- | --- |
| Accelerate / brake | <kbd>↑</kbd> <kbd>↓</kbd> | Steer | <kbd>←</kbd> <kbd>→</kbd> |
| Shift up / down | <kbd>A</kbd> <kbd>Z</kbd> | Clutch | <kbd>Q</kbd> |
| Look left / right | <kbd>V</kbd> <kbd>N</kbd> | Look behind | <kbd>B</kbd> |
| Request a pit stop | <kbd>S</kbd> | Cycle LCD | <kbd>Enter</kbd> |
| Cycle cockpit views | <kbd>X</kbd>, <kbd>Insert</kbd> or camera button | Onboard views | <kbd>Home</kbd> |
| Pause / resume | <kbd>P</kbd> | Instant replay | <kbd>R</kbd> |
| Back / pause menu | <kbd>Esc</kbd> | Fullscreen | <kbd>Alt</kbd> + <kbd>Enter</kbd> |

**On a Mac**, use <kbd>⌥</kbd> + <kbd>Return</kbd> for fullscreen. <kbd>Fn</kbd> + <kbd>←</kbd> cycles onboard cameras and hides the HUD. Use the camera button for a driving view with the HUD.

## Multiplayer

Use the same game and mod version on each device. On the hosted launcher, select **LAN multiplayer** to see live race servers. Enter a driver name or leave it blank for an automatic name. Select **Join** to launch directly into team selection. The list refreshes every 15 seconds. Full, closed and password-protected games cannot be joined directly.

**Rooms & hosting → Create room** starts the game at Select Circuit. Choose a circuit, confirm the rules and load the track. Public rooms appear as **Waiting** until the host answers a GameSpy status query. Guests can then use **Join** in either list or **Join by name** to open team selection directly. Unlisted rooms stay off both lists. Anyone who knows the name can select Unlisted and join by name. The directory supports 256 public rooms with 16 connections each.

The creator hosts the race. Use **Admin** above the game to lock or unlock the room, refresh the driver list or kick a guest. Kicking disconnects the guest once. Lock the room to prevent new connections. From the session standings, **Next session** advances the session and **Change circuit** opens the track picker. Closing the host tab ends the room.

If you already started **Play Solo**, create a LAN game from the in-game Multiplayer menu. The race stays private until you click **Host publicly** on the practice screen.

For a local race that stays open after everyone disconnects, build the web and Node targets and install the relay dependencies with `npm ci --prefix cloud/relay`. Use Node 24.21 or later. Start `python3 server/local_race.py work/run_web` alongside `python3 web/serve.py --port 8014`. Open [the local launcher](http://localhost:8014/?rooms), select **LAN multiplayer**, then **Join** beside **F1 Challenge 24h**. The host reserves one slot, leaving 15 for drivers. The server uses a temporary copy of the stock 640×480 installation with the GMS profile and 2002 Australia. The host restarts after an exit or missed game replies. Local rooms are visible only on this computer and require it to stay awake.

Discovery and joining have been tested between Edge and Chrome. A full multiplayer race remains unverified. [Run your own relay →](docs/guide.md#virtual-lan)

## Troubleshooting

<details>
<summary><strong>The launcher asks for a base game</strong></summary>

The launcher already checked your selected files, subfolders and the game saved in this browser. If the mod uses an incompatible engine, choose the executable from a separate F1 Challenge 99–02 v1.0.2.6 installation or select that installation’s folder. A private window cannot reuse the regular browser’s copy.

Native Windows plug-ins and custom engine code may be unavailable. Some mod-specific controls can be skipped.

</details>

<details>
<summary><strong>Storage is full or the game asks for files again</strong></summary>

Allow space for the unpacked game. If the launcher shows a temporary session, keep the tab open and the archive available while playing. If storage is still tight, try a regular browser window and free some disk space. Clearing site data also removes browser saves.

</details>

<details>
<summary><strong>The screen is black or WebGPU is unavailable</strong></summary>

Update your browser, enable hardware acceleration and restart it. Try [launching with Remastered off](https://f1challenge.pages.dev/?rc_realism=0). If you’re hosting locally, use the included server so the browser receives the headers required for WebAssembly threads.

</details>

## Run locally

A fresh clone needs a [browser build](docs/guide.md#build-from-source) and Python 3. Once `build_web/www` contains `recomp.js` and `recomp.wasm`, double-click [Start.command](Start.command) on macOS or run [`./start.sh`](start.sh) on Linux.

The launcher opens at [localhost:8007](http://localhost:8007/) or [localhost:8010](http://localhost:8010/) for a locally remastered installation. Press <kbd>Ctrl</kbd> + <kbd>C</kbd> in the terminal to stop it.

### How the port works

[**Ghidra**](ghidra/) identifies the original x86 functions. The [**translator**](translator/x86toc.py) turns them into C, and [**Emscripten**](build_web.sh) compiles that C to WebAssembly. The [**host layer**](host/) maps Direct3D 8, audio, input and networking to browser APIs.

[Build from source](docs/guide.md#build-from-source) · [Graphics settings](docs/guide.md#picture-quality) · [Texture tools](docs/guide.md#texture-tools) · [Cloudflare deployment](docs/guide.md#cloudflare-deployment) · [Debugging](docs/guide.md#debugging)

---

### Credits and license

**Manvindar Singh** developed the F1 Challenge port using the static recompiler, runtime and browser platform from **[Dhaiwat Pandya’s cricket07-browser](https://github.com/Dhaiwat10/cricket07-browser)**. [Full credits](docs/guide.md#credits) · [MIT license](LICENSE)

*F1 Challenge ’99–’02* © Electronic Arts and Image Space Incorporated. This independent preservation project includes no game installation, disc image or game executable. You must own the game and supply your own files. The project is unaffiliated with EA, ISI and Microsoft. All trademarks belong to their respective owners.
