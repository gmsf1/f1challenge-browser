// F1 Challenge 99-02 in the browser: reads a local game archive or folder, uses OPFS for writable files,
// starts the recompiled build (build/recomp.js), replays its frames with WebGPU and feeds it
// input and audio.
//
// URL options: ?mute (no audio) ?fps (frame rate in the console) ?log (host log) ?autoplay
//              ?exe=<name> (the executable inside the game folder, if not the profile's default)
//              ?pads=N (game controllers to expose; default 0, or 1 if a pad is connected at load; at most 4)
//              ?queue=1 (frames queued ahead of the display, default 2: 1 cuts 16 ms of input latency online
//              on a machine that simulates a frame well within 16 ms, else it hitches)
//              ?netplay=<url> (the room server for online play, see server/; default: this page's origin)
//              ?join=<room code>
//
// Online play (netplay.js, host/netplay.c): players meet in a room on the server; when the host starts,
// every page boots the game in deterministic lockstep mode with fresh saves, and only pad inputs travel.
// Each player's keyboard and first gamepad merge into one local pad; mouse and raw keys are off.
'use strict';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const IOS_LAUNCH = 'rc-7z-launch';
let gamePath = 'rcgame';
let assets, sessionVersion;
const WORKERS_RELAY = /^f1challenge\..+\.workers\.dev$/.test(location.hostname)
  ? 'wss://' + location.hostname.replace(/^f1challenge\./, 'f1challenge-relay.') : '';
const PAGES = location.hostname.endsWith('.pages.dev');
const PUBLIC_RELAY = PAGES ? `wss://${location.host}/relay` : WORKERS_RELAY;
const LOCAL_DEV = /^(?:localhost|127(?:\.\d+){3}|\[::1\])$/.test(location.hostname);
const LOCAL_RELAY = 'ws://127.0.0.1:18991';
const newRoomName = () => 'F1-' + crypto.randomUUID().slice(0, 8).toUpperCase();
const hasDirectory = url => (PAGES && url === PUBLIC_RELAY) || (LOCAL_DEV && url === LOCAL_RELAY);
if (LOCAL_DEV || PAGES) document.title += ' · Remastered';

const MARKER = '.installed.json';   // { version } once every file is copied
const NETPLAY_BASE = new URL(params.get('netplay') || './', location.href).href.replace(/\/?$/, '/');
const status = (t) => { $('status').textContent = t; };
// the launcher's screens (index.html): loading, home, online, lobby
const show = (view) => {
  for (const v of document.querySelectorAll('#panel .view')) v.classList.toggle('hidden', v.id !== 'view-' + view);
  $('panel').scrollTop = 0;
};
let slowStart;
const fail = (e) => {
  clearTimeout(slowStart);
  status('Error: ' + (e.message || e));
  $('retry').classList.remove('hidden');
  $('panel').classList.remove('hidden');
  show('loading');
};
const mb = (n) => (n / 1e6).toFixed(0);

// ------------------------------------------------------------------ game files in OPFS

async function gameDir(create, path = gamePath) {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(path, { create });
}

async function readMarker(path = gamePath) {
  if (sessionVersion && path === gamePath) return { version: sessionVersion };
  try {
    const f = await (await (await gameDir(false, path)).getFileHandle(MARKER)).getFile();
    const marker = JSON.parse(await f.text());
    return marker?.version ? marker : null;
  } catch (err) {
    if (err.name === 'NotFoundError' || err instanceof SyntaxError) return null;
    throw err;
  }
}

// Older iOS 7z installs also have a complete game in rcstream. A streamed
// session only has file references and never gets a completion marker.
async function cachedGame() {
  const [game, stream] = await Promise.all([readMarker('rcgame'), readMarker('rcstream')]);
  gamePath = stream && (!game || stream.at > game.at) ? 'rcstream' : 'rcgame';
  return gamePath === 'rcstream' ? stream : game;
}

async function writeMarker(version, picked) {
  const fh = await (await gameDir(true)).getFileHandle(MARKER, { create: true });
  const w = await fh.createWritable();
  await w.write(JSON.stringify({ version, picked, at: new Date().toISOString() }));
  await w.close();
}

async function fileHandle(dir, relPath, create) {
  const parts = relPath.split('/');
  for (const p of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(p, { create });
  return dir.getFileHandle(parts[parts.length - 1], { create });
}

// installer, redistributables and translated copies the game never reads (~130 MB)
const SKIP = /^(DirectX|Redist|Support|autorun|French|German|Italian)\//i;

// The WebAssembly build starts at f_0058a19e. A mod can rename the game, but its
// Windows installer, configuration utility or launcher can't run in this build.
async function isGame(file) {
  const h = new DataView(await file.slice(0, 4096).arrayBuffer());
  if (h.byteLength < 64 || h.getUint16(0, true) !== 0x5a4d) return false;
  const pe = h.getUint32(60, true);
  if (pe + 132 > h.byteLength || h.getUint32(pe, true) !== 0x4550 ||
      h.getUint16(pe + 24, true) !== 0x10b || h.getUint32(pe + 52, true) !== 0x400000 ||
      h.getUint32(pe + 84, true) > file.size) return false;
  const entry = h.getUint32(pe + 40, true);
  const count = h.getUint16(pe + 6, true);
  let section = pe + 24 + h.getUint16(pe + 20, true);
  if (!count || section + 40 * count > h.byteLength) return false;
  const sections = [];
  for (let i = 0; i < count; i++, section += 40) {
    const va = h.getUint32(section + 12, true), raw = h.getUint32(section + 20, true);
    const size = h.getUint32(section + 16, true), memory = h.getUint32(section + 8, true);
    if (raw + size > file.size || va + memory > 0xfc00000) return false;
    sections.push({va, raw, length: Math.min(size, memory)});
  }
  if (entry === 0x18a19e) return true;
  // A custom Windows launcher can still contain the compiled game's startup,
  // imports and menu tables. Check the mapped addresses, independent of filename.
  if (h.getUint32(pe + 128, true) !== 0x1bba18) return false;
  async function word(rva) {
    const s = sections.find(s => rva >= s.va && rva + 4 <= s.va + s.length);
    if (!s) return;
    const offset = s.raw + rva - s.va;
    return new DataView(await file.slice(offset, offset + 4).arrayBuffer()).getUint32(0, true);
  }
  if (await word(0x18a19e) !== 0x6aec8b55 || await word(0x1cc1b8) !== 0x5f505041) return false;
  const extended = await word(0x1c7510) === 0;
  const names = extended ? 0x4d80e0 : 0x1c7510, actions = extended ? 0x4d89c0 : 0x84cfc;
  return await word(names) === 0x5cc1b8 && await word(names + 508 * 4) === 0x5c7d04 &&
    await word(actions) === 0x480671 && await word(actions + 508 * 4) === 0x484cbc;
}

async function gameExecutables(files) {
  const names = [];
  for (const { dest, get } of files) {
    if (/^[^/\\]+\.exe$/i.test(dest) && await isGame(await get())) names.push(dest);
  }
  return names.sort();
}

async function installedFiles(dir, nested = false) {
  const files = [];
  for await (const [dest, h] of dir.entries()) {
    if (h.kind === 'file') files.push({ dest, get: () => h.getFile(), handle: h });
    else if (nested) files.push(...await installedFiles(h, true));
  }
  return files;
}

// Inspect only executable headers. Prefer the base game over a compatible mod variant.
async function findBase(files) {
  const candidates = files.filter(f => /\.exe$/i.test(f.dest));
  const stock = f => /(^|\/)f1 challenge 99-02\.exe$/i.test(f.dest);
  candidates.sort((a, b) => stock(b) - stock(a));
  for (const candidate of candidates) {
    const file = await candidate.get();
    if (await isGame(file)) return file;
  }
}

function chooseBase() {
  status('We searched this mod and your browser storage. This version needs a separate F1 Challenge 99-02 v1.0.2.6 installation.');
  $('help').classList.add('hidden');
  $('retry').href = '?choose=1';
  $('retry').textContent = 'Choose another archive or folder';
  const controls = [$('pick-base'), $('search-base'), $('retry')];
  for (const el of controls) el.classList.remove('hidden');
  return new Promise((resolve, reject) => {
    const check = async (e) => {
      const input = e.target;
      if (!input.files.length) return;
      status('Looking for a compatible game executable…');
      try {
        const file = await findBase([...input.files].map(f => ({ dest: f.name, get: () => f })));
        if (!file) {
          status('That selection has no supported game engine. Choose the original v1.0.2.6 game or try another archive or folder.');
          return;
        }
        status('Base game found. Preparing the mod…');
        resolve(file);
      } catch (err) { reject(err); }
      finally { input.value = ''; }
      for (const el of controls) el.classList.add('hidden');
      $('retry').href = './';
      $('retry').textContent = 'Return to launcher';
    };
    $('base-exe').onchange = $('base-folder').onchange = check;
  });
}

// Snapshot the previous engine before replacing the browser's imported folder.
async function baseGame(files) {
  const nested = await findBase(files.filter(f => f.dest.includes('/')));
  if (nested) return nested;
  if (await readMarker()) {
    const dir = await gameDir(false);
    const file = await findBase(await installedFiles(dir)) || await findBase(await installedFiles(dir, true));
    if (file) return new Blob([await file.arrayBuffer()]);
  }
  return chooseBase();
}

async function writeFile(handle, data) {
  const w = await handle.createWritable();
  await w.write(data);
  await w.close();
}

// The game exits before its first frame if Config.ini names the Windows PC's adapter.
// Match host/d3d8.c in OPFS only, preserving the mod's paths and text encoding.
async function configureVideo(handle) {
  const bytes = new Uint8Array(await (await handle.getFile()).arrayBuffer());
  const text = new TextDecoder('latin1').decode(bytes);
  const line = /^[ \t]*VIDEOGUID[ \t]*=[^\r\n]*/im.exec(text);
  const guid = 'VIDEOGUID=D7B71E3E-4212-11CF-077A-9A2106C2CB35';
  if (line && line[0] !== guid) {
    await writeFile(handle, new Blob([bytes.subarray(0, line.index), guid, bytes.subarray(line.index + line[0].length)]));
  }
}

async function archiveFiles(archive) {
  if (/\.7z$/i.test(archive.name)) {
    status('Reading 7z…');
    const worker = new Worker('./sevenzip.mjs', {type: 'module'});
    try {
      return await new Promise((resolve, reject) => {
        let files, blob;
        worker.onerror = worker.onmessageerror = () => reject(new Error('Could not unpack 7z. Extract it and open the game folder.'));
        worker.onmessage = async ({data}) => {
          try {
            if (data.error) throw new Error(data.error);
            if (data.entries) {
              files = await archiveEntries(data.entries, async e => blob.slice(e.offset, e.offset + e.uncompressedSize));
              $('progress').classList.remove('hidden');
              $('progress').value = 0;
              worker.postMessage('extract');
            } else if (data.blob) {
              blob = data.blob;
              resolve(files);
            } else {
              $('progress').value = data.progress / 100;
              status('Unpacking 7z… ' + data.progress + '%');
            }
          } catch (err) { reject(err); }
        };
        worker.postMessage(archive);
      });
    } finally { worker.terminate(); }
  }
  if (!/\.zip$/i.test(archive.name)) throw new Error('Choose a .zip or .7z file.');

  status('Reading ZIP…');
  await import('./zip.min.js');
  const reader = new zip.ZipReader(new zip.BlobReader(archive));
  return archiveEntries(reader.getEntriesGenerator(), entry => entry.getData(new zip.BlobWriter(), { checkSignature: true }));
}

async function archiveEntries(entries, read) {
  const files = [];
  let total = 0;
  for await (const entry of entries) {
    if (entry.directory) continue;
    const dest = entry.filename.replaceAll('\\', '/');
    if (entry.encrypted || dest.includes('\0') || dest.split('/').some(p => !p || p === '.' || p === '..' || p.includes(':')))
      throw new Error('Choose an unencrypted game archive with valid relative paths.');
    const size = entry.uncompressedSize;
    total += size;
    if (!Number.isSafeInteger(size) || size < 0 || size > 512 * 2**20 || total > 32 * 2**30 || files.length >= 100000)
      throw new Error('Archive too large. Extract it and choose the game folder.');
    if (dest.startsWith('__MACOSX/')) continue;
    files.push({ dest, size, get: () => read(entry) });
  }
  const roots = files.filter(f => /(^|\/)config\.ini$/i.test(f.dest))
    .map(f => f.dest.slice(0, -'config.ini'.length))
    .filter(root => files.some(f => f.dest.startsWith(root) && /^options\//i.test(f.dest.slice(root.length))));
  if (roots.length !== 1) throw new Error('Choose an archive containing one complete game, or extract it and select the game folder.');
  const seen = new Set();
  return files.filter(f => f.dest.startsWith(roots[0])).map(f => {
    const dest = f.dest.slice(roots[0].length);
    if (seen.has(dest) || dest === MARKER) throw new Error('Duplicate or reserved path in archive.');
    seen.add(dest);
    return { ...f, dest };
  });
}

async function importFromPicker(fileList) {
  // the whole folder, minus its own name: <picked>/a/b.dat -> a/b.dat
  return copyIn([...fileList].map((f) => ({ dest: f.webkitRelativePath.split('/').slice(1).join('/'), size: f.size, get: async () => f })), true);
}

// Local dev server only (web/serve.py --game): the same folder, fetched instead of picked.
async function fetchGameManifest() {
  try {
    const r = await fetch('/game/manifest.json');
    if (!r.ok) return null;
    return (await r.json()).map((e) => ({ dest: e.path, size: e.size, get: async () => (await fetch('/game/' + e.path.split('/').map(encodeURIComponent).join('/'))).blob() }));
  } catch { return null; }
}

// Home hides the HUD and mirrors. Put the closer onboard angle in the TV cockpit slot.
async function useOnboardView() {
  const file = await fileHandle(await gameDir(false), 'Save/default.cfg', false);
  const cfg = await (await file.getFile()).text();
  if (cfg.includes('\uFFFD')) return;
  const onboard = cfg.match(/^LocalCam=ONBOARD001(\s*\{[^{}]*\})/m)?.[1];
  const cockpit = cfg.match(/^LocalCam=TVCOCKPIT\s*\{[^{}]*\}/m)?.[0];
  if (!cockpit) return;
  let replacement;
  if (onboard?.includes('Fov=(85.500000, 62.500000)') && cockpit.includes('Fov=(90.500000, 62.500000)')) {
    replacement = 'LocalCam=TVCOCKPIT' + onboard;
  } else {
    // Stock ONBOARD001 looks sideways. Only adjust the original TV camera, never custom angles.
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(cockpit.replaceAll('\r', '')));
    if (Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2, '0')).join('') !== '137c9b1894dedda8aec2561e543c377fe6e51ecceda8ad8cab75321dbbf1d479') return;
    replacement = cockpit.replace('87.500000', '85.500000').replace('0.305000', '0.315000')
      .replace('(-0.025760, 0.288553, 0.2950790)', '(0.025760, 0.208553, -0.6050790)')
      .replace('(-0.068662, -0.015162, 0.001304)', '(-0.168662, 0.015162, 0.001304)')
      .replace('Radius=(0.000000)', 'Radius=(1.000000)');
  }
  await writeFile(file, cfg.replace(cockpit, () => replacement));
}

// The owner's private copy of the game (cloud/upload_game.py -> R2, served by cloud/relay behind a token).
const GAME_API = WORKERS_RELAY ? WORKERS_RELAY.replace(/^ws/, 'http') + '/game/' : '';
async function fetchBucketManifest(token) {
  const headers = { Authorization: 'Bearer ' + token };
  const r = await fetch(GAME_API + 'manifest.json', { headers });
  if (r.status === 401) throw new Error('That token was not accepted.');
  if (!r.ok) throw new Error('The private bucket is not available (' + r.status + ').');
  const key = (p) => p.split('/').map(encodeURIComponent).join('/');
  return (await r.json()).map((e) => ({
    dest: e.path, size: e.size,
    get: async () => {
      const f = await fetch(GAME_API + key(e.path), { headers });
      if (!f.ok) throw new Error(`${e.path}: ${f.status}`);
      return f.blob();
    },
  }));
}

const sigOf = async (list) => {
  const sig = list.map((e) => `${e.dest}:${e.size}`).sort().join('\n');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sig));
  return [...new Uint8Array(digest)].slice(0, 6).map((b) => b.toString(16).padStart(2, '0')).join('');
};

// Keep only small files and writable state in OPFS for temporary sessions.
// WasmFS asks this tab for the large read-only assets as the game opens them.
function streamAssets(list) {
  const channel = new BroadcastChannel(crypto.randomUUID());
  const cache = new Map();
  let bytes = 0;
  channel.onmessage = async ({data}) => {
    if (!data.request) return;
    const {index} = data;
    const item = list[index];
    try {
      let blob = cache.get(index);
      if (!blob) {
        blob = await item.get();
        if (blob.size !== item.size) throw new Error('Unexpected file size');
        cache.set(index, blob);
        bytes += blob.size;
        while (bytes > 128 * 2**20) {
          const first = cache.keys().next().value;
          bytes -= cache.get(first).size;
          cache.delete(first);
        }
      }
      channel.postMessage({index, blob});
    } catch (err) {
      channel.postMessage({index});
      fail(new Error(`Could not read ${item.dest}. Reopen the archive or folder. ${err.message}`));
    }
  };
  return channel;
}

async function copyIn(all, picked = false, archive = '') {
  const list = all.filter((e) => e.dest && e.dest !== MARKER && !SKIP.test(e.dest));
  if (!list.some(f => /^config\.ini$/i.test(f.dest)) || !list.some(f => /^options\//i.test(f.dest))) {
    throw new Error('Choose the installed game folder containing Config.ini and Options. Install loose mod files into a game copy first.');
  }
  status('Checking game files…');
  const games = await gameExecutables(list);
  const base = games.length ? null : await baseGame(all);
  const root = await navigator.storage.getDirectory();
  const total = list.reduce((s, e) => s + e.size, 0);
  // Write to the other slot. A failed replacement must leave the last playable copy intact.
  assets?.close();
  assets = null;
  sessionVersion = null;
  const previous = (await cachedGame()) ? gamePath : null;
  gamePath = previous === 'rcgame' ? 'rcstream' : 'rcgame';
  await removeImport(gamePath);
  const {quota, usage} = await navigator.storage.estimate();
  if (picked) navigator.storage.persist?.().catch(() => {});
  // Keeping the expanded solid archive alive during engine startup can reload the tab on iOS.
  const stage7z = IOS && archive === '7z';
  let stream = picked && !stage7z && total > quota - usage;
  async function removeImport(path) {
    try { await root.removeEntry(path, { recursive: true }); }
    catch (e) { if (e.name !== 'NotFoundError') throw e; }
  }
  for (;;) {
    const dir = await gameDir(true);
    assets = stream ? streamAssets(list) : null;
    $('progress').classList.remove('hidden');
    let done = 0;
    try {
      for (const [i, e] of list.entries()) {
        const lazy = assets && e.size > 128 * 1024 && /\.(mas|bik|wav|bmp|tga|mp3|dds)$/i.test(e.dest);
        const handle = await fileHandle(dir, e.dest, true);
        await writeFile(handle, lazy ? `rc-asset:${assets.name}:${i}:${e.size}` : await e.get());
        done += e.size;
        $('progress').value = stream ? (i + 1) / list.length : done / total;
        status(stream ? `Preparing game… ${Math.round($('progress').value * 100)}%` : `Copying game… ${mb(done)} / ${mb(total)} MB`);
      }
      if (base) await writeFile(await dir.getFileHandle('rc-base.exe', { create: true }), base);
      const version = await sigOf(list);
      if (stream) sessionVersion = version;
      else {
        await writeMarker(version, picked);
        if (previous) await removeImport(previous).catch(err => console.warn('Previous install still in use', err));
      }
      $('progress').classList.add('hidden');
      return;
    } catch (err) {
      assets?.close();
      assets = null;
      await removeImport(gamePath);
      if (stage7z && err.name === 'QuotaExceededError') throw new Error(`7z needs about ${mb(total)} MB of free browser storage. Free space or open a ZIP instead.`);
      if (stage7z || !picked || stream || !['QuotaExceededError', 'NotReadableError'].includes(err.name)) throw err;
      stream = true;
    }
  }
}

// ------------------------------------------------------------------ input

// KeyboardEvent.code -> USB HID usage (what host/input.c's key table uses)
const HID = {};
for (let i = 0; i < 26; i++) HID['Key' + String.fromCharCode(65 + i)] = 4 + i;
for (let i = 1; i <= 9; i++) HID['Digit' + i] = 29 + i;
HID.Digit0 = 39;
Object.assign(HID, {
  Enter: 40, Escape: 41, Backspace: 42, Tab: 43, Space: 44, Minus: 45, Equal: 46, BracketLeft: 47, BracketRight: 48,
  Backslash: 49, Semicolon: 51, Quote: 52, Backquote: 53, Comma: 54, Period: 55, Slash: 56, CapsLock: 57,
  PrintScreen: 70, ScrollLock: 71, Pause: 72, Insert: 73, Home: 74, PageUp: 75, Delete: 76, End: 77, PageDown: 78,
  ArrowRight: 79, ArrowLeft: 80, ArrowDown: 81, ArrowUp: 82, NumLock: 83, NumpadDivide: 84, NumpadMultiply: 85,
  NumpadSubtract: 86, NumpadAdd: 87, NumpadEnter: 88, Numpad0: 98, NumpadDecimal: 99,
  ControlLeft: 224, ShiftLeft: 225, AltLeft: 226, MetaLeft: 227, ControlRight: 228, ShiftRight: 229, AltRight: 230, MetaRight: 231,
});
for (let i = 1; i <= 12; i++) HID['F' + i] = 57 + i;
for (let i = 1; i <= 9; i++) HID['Numpad' + i] = 88 + i;

// Netplay: the keyboard drives this player's pad (the game itself gets no keys or mouse, which would desync).
// Bit 4 is LB, which the game sees as L1: its modifier for lofted shots (the in-game tutorial: "L1 + shot
// button" to hit a six; on the keyboard that's Shift), so Shift holds it as well as Q. The game pauses only
// on the keyboard's Esc, not the pad's Start, so Esc is bit 20: host/netplay.c applies it to the DirectInput
// keyboard on every peer, with the pad inputs (NP_KEY_ESC). Backspace is B, back in menus.
const NET_KEYS = {   // KeyboardEvent.code -> standard-gamepad bit (20: Esc key)
  Enter: 0, Space: 0, KeyS: 0, Escape: 20, Backspace: 1, KeyD: 1, KeyA: 2, KeyW: 3, KeyQ: 4, KeyE: 5,
  ShiftLeft: 4, ShiftRight: 4,
  Digit1: 6, Digit3: 7, Tab: 8, KeyP: 9, ArrowUp: 12, ArrowDown: 13, ArrowLeft: 14, ArrowRight: 15,
};
let netKeyBits = 0;
let netKeyPressed = 0;   // keys pressed since the last poll, so a tap shorter than a frame still counts

// The game polls DirectInput. Mobile keyboards can commit an entire name without a single key code.
function driverKeyboard(M) {
  const dialog = $('name-dialog'), field = $('driver-name'), hint = $('name-hint');
  const form = dialog.querySelector('form'), help = hint.textContent;
  let typed = '', pending = '', held, shift, downAt = -Infinity, frames;
  $('type-name').classList.remove('hidden');
  $('type-name').onclick = () => {
    hint.textContent = help;
    field.value = typed;
    dialog.showModal();
    field.focus();
    field.select();
  };
  $('name-cancel').onclick = () => dialog.close();
  $('canvas').addEventListener('pointerdown', () => { typed = ''; });
  dialog.oncancel = e => { if (pending || held) e.preventDefault(); };
  form.onsubmit = e => {
    e.preventDefault();
    const name = field.value.trim().replaceAll('’', "'");
    if (!/^[A-Za-z0-9 ._'\[\]-]+$/.test(name) || /^\.+$/.test(name)) {
      hint.textContent = "Use A–Z, 0–9, spaces or . _ ' - [ ]";
      return;
    }
    if (name === typed) return dialog.close();
    let common = 0;
    while (name[common] === typed[common]) common++;
    pending = '\b'.repeat(typed.length - common) + name.slice(common);
    typed = name;
    hint.textContent = 'Typing in the game…';
    for (const el of form.elements) el.disabled = true;
  };
  const symbols = {' ': HID.Space, '-': HID.Minus, '_': HID.Minus, '.': HID.Period, "'": HID.Quote,
    '[': HID.BracketLeft, ']': HID.BracketRight, '\b': HID.Backspace};
  return () => {
    if (held) {
      if (++frames < 2) return;
      M._input_key_hid(held, 0);
      if (shift) M._input_key_hid(HID.ShiftLeft, 0);
      held = 0;
      if (!pending) {
        for (const el of form.elements) el.disabled = false;
        dialog.close();
      }
      return;
    }
    // Allow DirectInput's 50 ms minimum press to expire before the next letter.
    if (!pending || performance.now() - downAt < 75) return;
    const ch = pending[0];
    pending = pending.slice(1);
    held = symbols[ch] || HID[/\d/.test(ch) ? 'Digit' + ch : 'Key' + ch.toUpperCase()];
    shift = /[A-Z_]/.test(ch);
    if (shift) M._input_key_hid(HID.ShiftLeft, 1);
    M._input_key_hid(held, 1);
    downAt = performance.now();
    frames = 0;
  };
}

function hookInput(M, net) {
  const canvas = $('canvas');
  if (net) {
    const key = (down) => (e) => {
      const bit = NET_KEYS[e.code];
      if (bit === undefined) return;
      e.preventDefault();
      if (down) { netKeyBits |= 1 << bit; netKeyPressed |= 1 << bit; } else netKeyBits &= ~(1 << bit);
      pollLocalPad(M);   // straight to the game: waiting for the next animation frame would add up to 16 ms
    };
    window.addEventListener('keydown', key(true));
    window.addEventListener('keyup', key(false));
    window.addEventListener('blur', () => { netKeyBits = 0; pollLocalPad(M); });
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    return;
  }
  const typeName = driverKeyboard(M);
  const key = (down) => (e) => {
    if ($('name-dialog').open || $('room-admin').open) return;
    const u = HID[e.code];
    if (u === undefined || e.repeat) return;
    if (!(e.metaKey && !down)) e.preventDefault();
    // Keep X available for typing in game menus. C is traction-control override.
    if (down && e.code === 'KeyX' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey &&
        $('panel').classList.contains('hidden')) $('cam').click();
    M._input_key_hid(u, down ? 1 : 0);
  };
  window.addEventListener('keydown', key(true));
  window.addEventListener('keyup', key(false));
  // Undo CSS scaling and the renderer's centred 4:3 UI viewport, then map each
  // axis to the imported game's Direct3D mode (which may itself be widescreen).
  let lastX = null, lastY = null;
  const pixel = (pos, size, visible, game) => {
    const value = (pos * size - Math.floor((size - visible) / 2)) * game / visible;
    return Math.max(0, Math.min(game - 1, Math.floor(value)));
  };
  const moveTo = (e) => {
    const r = canvas.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const w = Math.min(canvas.width, Math.floor(canvas.height * 4 / 3));
    const h = Math.min(canvas.height, Math.floor(canvas.width * 3 / 4));
    const x = pixel((e.clientX - r.left) / r.width, canvas.width, w, M._rc_game_width());
    const y = pixel((e.clientY - r.top) / r.height, canvas.height, h, M._rc_game_height());
    M._input_mouse_pos(x, y);
    if (lastX !== null && (x !== lastX || y !== lastY)) M._input_mouse_move(x - lastX, y - lastY);
    lastX = x; lastY = y;
  };
  let touch;
  const cancel = () => {
    if (touch?.down) M._input_mouse_button(0, 0);
    touch = null;
  };
  canvas.addEventListener('pointerenter', () => { lastX = null; });
  canvas.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'touch') {
      e.preventDefault();
      if (!e.isPrimary) return;
      cancel();
      touch = { id: e.pointerId, x: e.clientX, y: e.clientY, frames: 0 };
    }
    canvas.setPointerCapture(e.pointerId);
    moveTo(e);
    if (e.pointerType !== 'touch') M._input_mouse_button([0, 2, 1][e.button] ?? 0, 1);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'touch') {
      if (touch?.id !== e.pointerId) return;
      // Small finger movements should not turn a tap on a tiny menu icon into a drag.
      if (!touch.drag && Math.hypot(e.clientX - touch.x, e.clientY - touch.y) < 5) return;
      touch.drag = true;
    }
    moveTo(e);
  });
  const release = (e) => {
    if (e.pointerType !== 'touch') M._input_mouse_button([0, 2, 1][e.button] ?? 0, 0);
    else if (touch?.id === e.pointerId) {
      if (e.type === 'pointercancel') cancel();
      else touch.lifted = true;
    }
  };
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);
  canvas.addEventListener('lostpointercapture', (e) => {
    if (touch?.id === e.pointerId && !touch.lifted) cancel();
  });
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  window.addEventListener('blur', cancel);
  window.addEventListener('resize', cancel);
  document.addEventListener('visibilitychange', cancel);
  // The two host actions sit on the session toolbar in the game's 4:3 menu.
  M.sessionAction = next => {
    cancel();
    M._input_mouse_pos(Math.round(M._rc_game_width() * (next ? 567 : 390) / 640),
                       Math.round(M._rc_game_height() * 457 / 480));
    touch = { frames: 0, lifted: true };
  };
  // One frame may already be queued. Give the game a frame each to see
  // hover and press, even when a tap is shorter than a single render.
  return () => {
    typeName();
    if (!touch) return;
    if (++touch.frames === 2) {
      touch.down = true;
      M._input_mouse_button(0, 1);
    } else if (touch.frames >= 4 && touch.lifted) cancel();
  };
}

// Gamepads (Gamepad API, polled every animation frame). Browsers only expose a pad after a button press
// on it. The game sees each pad as a DirectInput "Logitech Dual Action USB" (host/dinput.c); ?pads=N exposes
// N of them (default 1, at most 4). Like the native feeder (host/window.c), slots are DirectInput pad
// numbers handed out in connection order, not the browser's gamepad.index (which can start above 0, e.g.
// after a reconnect), and a pad keeps its slot until it is unplugged.
// With mapping 'standard' buttons and axes are already in the layout input_gamepad() takes. Other pads
// (older DirectInput-era ones such as the Logitech Precision) report buttons in HID order, as Windows
// DirectInput presents them and as the game's controltypes.csv expects; their axes are indexed by HID
// usage (X Y Z Rx Ry Rz ...), so the right stick is Z/Rz and Chrome puts the hat switch at axes[9].
const PAD_SLOTS = 4;
const padLast = Array.from({ length: PAD_SLOTS }, () => '');
const padSlotIndex = Array(PAD_SLOTS).fill(-1);   // slot -> gamepad.index
const padHats = new Set();   // gamepad.index of pads whose axes[9] is a hat switch
// raw button n -> standard-layout bit that host/dinput.c turns back into DirectInput button n
const STD_FOR_RAW = [2, 0, 1, 3, 4, 5, 6, 7, 9, 8, 10, 11];
// Chrome's hat axis: -1 = up, then clockwise in steps of 2/7; anything outside [-1, 1] is centred
const HAT_DIRS = [1 << 12, (1 << 12) | (1 << 15), 1 << 15, (1 << 13) | (1 << 15), 1 << 13, (1 << 13) | (1 << 14), 1 << 14, (1 << 12) | (1 << 14)];
const axis16 = (v) => Math.round(Math.max(-1, Math.min(1, v || 0)) * 32767);

function readPad(g) {
  let buttons = 0;
  if (g.mapping === 'standard') {
    g.buttons.forEach((b, i) => { if (i < 17 && (b.pressed || b.value > 0.3)) buttons |= 1 << i; });
    return { buttons, ax: [0, 1, 2, 3].map((i) => axis16(g.axes[i])) };
  }
  g.buttons.forEach((b, i) => { if (i < STD_FOR_RAW.length && (b.pressed || b.value > 0.3)) buttons |= 1 << STD_FOR_RAW[i]; });
  // axes[9] is only taken as a hat once it has shown the centred value, so a plain axis resting at 0 isn't
  // read as d-pad down
  const hat = g.axes[9];
  if (hat > 1.1) padHats.add(g.index);
  else if (padHats.has(g.index) && hat >= -1.01) buttons |= HAT_DIRS[Math.round((hat + 1) * 3.5) % 8];
  const ry = g.axes.length > 5 ? g.axes[5] : g.axes[3];
  return { buttons, ax: [axis16(g.axes[0]), axis16(g.axes[1]), axis16(g.axes[2]), axis16(ry)] };
}

// Netplay: one local pad, the first connected gamepad merged with the keyboard (host/netplay.c sends it).
// Called from the key handlers and from a 1 ms timer (not just the animation frame), so a change reaches
// the game thread within a few ms wherever it is in its frame.
let netLast = '';
function pollLocalPad(M) {
  const g = (navigator.getGamepads ? [...navigator.getGamepads()] : []).find((p) => p && p.connected);
  const { buttons, ax } = g ? readPad(g) : { buttons: 0, ax: [0, 0, 0, 0] };
  const b = buttons | netKeyBits | netKeyPressed;
  netKeyPressed = 0;
  const key = `${b}:${ax.join(',')}`;
  if (key === netLast) return;
  netLast = key;
  M._input_gamepad(0, 1, b, ax[0], ax[1], ax[2], ax[3]);
}

function pollGamepads(M) {
  const pads = navigator.getGamepads ? [...navigator.getGamepads()].filter((g) => g && g.connected) : [];
  // free the slots of unplugged pads, then give new pads the lowest free slot
  for (let s = 0; s < PAD_SLOTS; s++)
    if (padSlotIndex[s] >= 0 && !pads.some((g) => g.index === padSlotIndex[s])) { padHats.delete(padSlotIndex[s]); padSlotIndex[s] = -1; }
  for (const g of pads) {
    if (padSlotIndex.includes(g.index)) continue;
    const s = padSlotIndex.indexOf(-1);
    if (s < 0) break;
    padSlotIndex[s] = g.index;
    console.log(`gamepad ${g.index} -> pad ${s}: ${g.id} (${g.mapping || 'non-standard'} mapping, ${g.buttons.length} buttons, ${g.axes.length} axes)`);
  }
  for (let slot = 0; slot < PAD_SLOTS; slot++) {
    const g = pads.find((p) => p.index === padSlotIndex[slot]);
    const { buttons, ax } = g ? readPad(g) : { buttons: 0, ax: [0, 0, 0, 0] };
    const connected = g ? 1 : 0;
    const key = `${connected}:${buttons}:${ax.join(',')}`;
    if (key === padLast[slot]) continue;
    padLast[slot] = key;
    M._input_gamepad(slot, connected, buttons, ax[0], ax[1], ax[2], ax[3]);
  }
}

// ------------------------------------------------------------------ audio

async function startAudio(M) {
  if (params.has('mute')) return;
  const ctx = new AudioContext({ sampleRate: 44100, latencyHint: 'interactive' });
  await ctx.audioWorklet.addModule('audio-worklet.js');
  const node = new AudioWorkletNode(ctx, 'rc-ring', { outputChannelCount: [2] });
  node.port.postMessage({ memory: M.wasmMemory, ring: M._rc_audio_ring() });
  node.connect(ctx.destination);
  const resume = () => ctx.resume();
  window.addEventListener('pointerdown', resume);
  window.addEventListener('keydown', resume);
}

// ------------------------------------------------------------------ run

function sizeCanvas(heightLimit = Infinity) {
  const canvas = $('canvas');
  const r = canvas.getBoundingClientRect();
  const graphics = $('graphics').value;
  heightLimit = Math.min(heightLimit, graphics === 'low' ? 480 : graphics === 'medium' ? 720 : Infinity);
  const visibleHeight = Math.min(r.height, r.width * 0.75);
  if (!visibleHeight) return;
  const dpr = Math.max(480 / visibleHeight, Math.min(window.devicePixelRatio || 1, 2, heightLimit / visibleHeight));
  canvas.width = Math.round(r.width * dpr);
  canvas.height = Math.round(r.height * dpr);
}

// Only trim resolution when rendering repeatedly blocks the display. Ignore loading
// gaps, slow simulation and isolated hitches. A window resize restores full detail.
function renderBudget() {
  let first = 0, last = 0, frames = 0, busy = 0;
  return (time, cost, height) => {
    if (time - last > 500) frames = busy = 0;
    if (!frames) first = time;
    last = time;
    if (cost > 14) busy++;
    if (++frames < 31 && (busy < 8 || time - first < 800)) return;
    const reduce = busy >= 8 && time - first > 540 && height > 1080;
    frames = busy = 0;
    if (reduce) return Math.max(1080, Math.round(height * 0.8));
  };
}

// A netplay session: every peer starts from the same empty saves folder, kept apart from this browser's
// normal saves (one per player slot, so two tabs of one browser can play each other).
const netSaves = (session) => `rcnetplay-${session.you}`;
async function clearNetSaves(session) {
  const root = await navigator.storage.getDirectory();
  try { await root.removeEntry(netSaves(session), { recursive: true }); } catch { /* not there yet */ }
}

const validPlayerName = name => /^[A-Za-z0-9 _'\[\].-]{1,20}$/.test(name) && !name.endsWith('.') && !/^settings$/i.test(name);

// A fresh archive can have no driver yet. Let the game fill in its defaults.
// Never move the original profile or overwrite an existing player's files.
async function setPlayerName(name) {
  if (!validPlayerName(name)) return;
  const save = await (await gameDir(false)).getDirectoryHandle('Save', {create:true});
  const profiles = [];
  for await (const [n, dir] of save.entries()) {
    if (dir.kind !== 'directory') continue;
    if (n.toLowerCase() === name.toLowerCase()) return;
    for await (const [file, handle] of dir.entries()) {
      if (file.toLowerCase() === n.toLowerCase() + '.plr') profiles.push({n, dir, handle});
    }
  }
  const profile = profiles.find(p => p.n === 'GMS') || profiles[0];
  const dir = await save.getDirectoryHandle(name, {create:true});
  const defaults = '[ Multiplayer Options ]\r\nMultiplayer Enum Type="0"\r\nAnnounce Host="0"\r\n';
  await writeFile(await dir.getFileHandle(name + '.PLR', {create:true}), profile ? await profile.handle.getFile() : defaults);
  if (profile) {
    try {
      const gal = await (await profile.dir.getFileHandle(profile.n + '.gal')).getFile();
      await writeFile(await dir.getFileHandle(name + '.gal', {create:true}), gal);
    } catch (e) { if (e.name !== 'NotFoundError') throw e; }
  }
}

function showNetStatus(M, session) {
  const el = $('netstatus');
  el.classList.remove('hidden');
  let lastFrame = 0, lastT = performance.now();
  setInterval(() => {
    const frame = M._netplay_status(0), desync = M._netplay_status(2), stalls = M._netplay_status(3);
    const now = performance.now();
    // the game thread always idles until the next frame's inputs arrive; it's only "waiting" when that
    // holds the game below full speed
    const fps = ((frame - lastFrame) * 1000) / Math.max(1, now - lastT);
    lastFrame = frame; lastT = now;
    el.classList.toggle('bad', !!desync);
    // the round trip the inputs ride on, and how many frames the delay failed to cover (a stall is a
    // frame that waited over 10 ms for the others' inputs: the game froze that long)
    const trips = session.client.trips();
    const path = trips.direct ? `direct ${trips.direct} ms` : `relayed ${trips.room} ms`;
    el.textContent = desync ? `Out of sync since frame ${desync}: restart the session`
      : `Online · player ${session.you + 1} of ${session.players} · delay ${session.delay}` +
        ` · ${path}` + (stalls ? ` · ${stalls} stalls` : '') +
        (session.reconnecting ? ' · reconnecting…' : frame > 300 && fps < 50 ? ' · waiting for players' : '') +
        (session.left?.size ? ` · ${session.left.size} left` : '');
  }, 1000);
}

// Virtual LAN (host/winsock.c, server/lan_relay.py): ?lan=ws://host:8765&room=name. The relay hands out our player id (our
// address 10.77.0.<id>) before the game starts, so the game never sees the wrong one; frames arriving before the module is up wait.
async function lanConnect(base, room, listed, action, server) {
  const relay = base.replace(/\/$/, '');
  const query = listed || hasDirectory(relay)
    ? '?' + new URLSearchParams({public: listed ? '1' : '0', action: action || '', ...(server && {server})}) : '';
  const ws = new WebSocket(relay + '/' + encodeURIComponent(room) + query);
  ws.binaryType = 'arraybuffer';
  const lan = { ws, id: 0, queue: [], M: null };
  const connectionError = () => new Error('Could not connect to the LAN relay at ' + base);
  let timeout;
  const hello = new Promise((ok, fail) => {
    timeout = setTimeout(() => fail(connectionError()), 10000);
    ws.onerror = () => fail(connectionError());
    ws.onclose = e => fail(e.code === 4000 ? new Error(e.reason) : connectionError());
    ws.onmessage = (e) => {
      if (typeof e.data === 'string') { lan.onRoster?.(e.data); return; }
      const f = new Uint8Array(e.data);
      if (!lan.id && f.length === 10 && f[0] === 0 && f[1] >= 1 && f[1] <= 16) {
        if (server) {
          const peer = f[2], port = f[3] | (f[4] << 8);
          if (!peer || peer > 16 || peer === f[1] || port < 1025 || port > 65485)
            return fail(new Error('Direct join unavailable. Refresh or use the room list.'));
          lan.target = peer + ':' + port;
        }
        lan.id = f[1];
        lan.admin = action === 'create' && hasDirectory(relay) && f[5] === 1;
        ok();
        return;
      }
      if (f.length >= 10) lan.deliver(f);
    };
  });
  lan.deliver = (f) => {
    if (!lan.M) { lan.queue.push(f); return; }
    const p = lan.M._lan_alloc(f.length) >>> 0;   // wasm pointers above 2 GB come back as negative numbers
    new Uint8Array(lan.M.wasmMemory.buffer, p, f.length).set(f);
    lan.M._lan_rx(p, f.length);
    lan.M._lan_free(p);
  };
  lan.attach = (M) => { lan.M = M; M.lanSend = (b) => { if (ws.readyState === 1) ws.send(b); }; lan.queue.splice(0).forEach(lan.deliver); };
  try { await hello; }
  catch (error) { ws.close(); throw error; }
  finally { clearTimeout(timeout); }
  // Room selection and circuit loading can both outlast a proxy's idle timeout.
  if (hasDirectory(relay)) {
    const keepAlive = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send(Uint8Array.of(0));
    }, 20000);
    ws.addEventListener('close', () => clearInterval(keepAlive), {once:true});
    // Unlisted hosts answer inside their private room only.
    const probe = new Uint8Array(18);
    probe.set([1, lan.id]);
    const header = new DataView(probe.buffer);
    header.setUint16(2, 45000, true);
    probe.set(new TextEncoder().encode('\\status\\'), 10);
    let timer;
    const ask = () => {
      header.setUint16(4, lan.M.lanQueryPort || 34297, true);
      lan.deliver(probe);
    };
    lan.advertise = listening => {
      clearInterval(timer);
      lan.hosting = listening;
      lan.M.lanQueryBound = null;
      if (ws.readyState !== WebSocket.OPEN) return;
      if (!listening) { ws.send(Uint8Array.of(1)); return; }
      lan.M.lanQueryBound = () => {
        if (lan.admin && ws.readyState === WebSocket.OPEN) ws.send('query ' + lan.M.lanQueryPort);
        ask();
      };
      timer = setInterval(ask, 5000);
      if (lan.M.lanQueryPort) lan.M.lanQueryBound();
    };
    ws.addEventListener('close', () => clearInterval(timer), {once:true});
  }
  return lan;
}

function setupRoomAdmin(lan, badge) {
  const dialog = $('room-admin'), lock = $('admin-lock'), list = $('admin-drivers');
  const button = document.createElement('button');
  button.textContent = 'Admin';
  button.setAttribute('aria-haspopup', 'dialog');
  badge.prepend(button, ' ');
  const send = command => { if (lan.ws.readyState === WebSocket.OPEN) lan.ws.send(command); };
  const standings = () => lan.hosting && lan.M?._rc_preview_view?.();
  const sessionAction = next => {
    if (!standings() || (next && !confirm('Advance to the next session for all drivers?'))) return;
    dialog.close();
    lan.M.sessionAction(next);
  };
  $('admin-circuit').onclick = () => sessionAction(false);
  $('admin-next').onclick = () => sessionAction(true);
  button.onclick = () => {
    $('admin-hint').hidden = !!standings();
    $('admin-circuit').disabled = $('admin-next').disabled = !standings();
    lock.disabled = true;
    list.textContent = 'Loading drivers…';
    dialog.showModal();
    send('roster');
  };
  $('admin-refresh').onclick = () => send('roster');
  $('admin-close').onclick = () => dialog.close();
  lan.ws.addEventListener('close', () => dialog.close(), {once:true});
  lan.onRoster = data => {
    const { locked, guests } = JSON.parse(data);
    lock.disabled = false;
    lock.textContent = locked ? 'Unlock room' : 'Lock room';
    lock.onclick = () => send(locked ? 'unlock' : 'lock');
    const rows = guests.map(({id, name}) => {
      const row = document.createElement('li'), remove = document.createElement('button');
      remove.className = 'btn ghost';
      remove.textContent = 'Kick';
      remove.onclick = () => { if (confirm('Remove ' + name + ' from the room?')) send('remove ' + id); };
      row.append(name, remove);
      return row;
    });
    list.replaceChildren(...(rows.length ? rows : ['No other drivers in the room.']));
  };
}

async function run(session, params0 = new URLSearchParams(location.search)) {
  const exe = $('game-exe').value;
  const graphics = $('graphics').value;
  const staged = IOS && !assets && await readMarker();
  if (staged) {
    try { sessionStorage.setItem(IOS_LAUNCH, staged.version); } catch {}
  }
  show('loading');
  $('pick').classList.add('hidden');
  $('pick-zip').classList.add('hidden');
  $('help').classList.add('hidden');
  $('bucket').classList.add('hidden');
  status(`Starting ${exe}…`);
  slowStart = setTimeout(() => {
    status(`Still waiting for ${exe} to show a frame. Check the game version and mod files if this continues.`);
    $('retry').classList.remove('hidden');
  }, 30000);
  if (session) await clearNetSaves(session);
  const name = params0.get('playername');
  let lan = null;
  const badge = $('netstatus');
  function connected(room, listed, action) {
    badge.className = 'lan';
    const hint = lan.target || action === 'create' ? '' : 'Multiplayer → LAN → Refresh';
    badge.textContent = [listed ? 'Public' : 'LAN', room, name, hint].filter(Boolean).join(' · ');
    if (lan.admin) setupRoomAdmin(lan, badge);
    else if (lan.target && name && validPlayerName(name)) lan.ws.send('name ' + name);
    lan.ws.onclose = e => {
      badge.classList.add('bad');
      badge.textContent = e.code === 4001 || e.code === 4002 ? e.reason : 'Disconnected from ' + room + '. Reopen multiplayer to reconnect.';
    };
  }
  if (params0.get('lan')) {
    const room = params0.get('room') || 'lobby';
    const listed = params0.get('public') === '1';
    const action = params0.get('action');
    const server = params0.get('server');
    try { lan = await lanConnect(params0.get('lan'), room, listed, action, server); }
    catch (err) {
      if (!action) throw err;
      clearTimeout(slowStart);
      const fromList = server && server !== 'auto';
      show(fromList ? 'servers' : 'lan');
      $(fromList ? 'server-msg' : 'lan-msg').textContent = err.message;
      $(fromList ? 'refresh-servers' : 'refresh-rooms').click();
      return;
    }
    connected(room, listed, action);
  }
  if (name) await setPlayerName(name);
  sizeCanvas();
  const script = document.createElement('script');
  script.src = 'build/recomp.js';
  await new Promise((ok, reject) => {
    script.onload = ok;
    script.onerror = () => reject(new Error('Could not download the game engine. Please retry.'));
    document.head.appendChild(script);
  });
  let lastTrap = '';
  const M = await createRecomp({
    workerPoolSize: IOS ? 8 : 16,
    arguments: ['/opfs/' + gamePath],
    onAbort: reason => {
      if (lan) lan.ws.close();
      console.error('Game stopped', reason);
      if (lastTrap) { fail(new Error(exe + ' stopped. ' + lastTrap)); return; }
      fail(new Error(lan ? `Multiplayer stopped in room ${params0.get('room')}. ${String(reason || 'Engine stopped').slice(0,150)}`
                         : `Could not run ${exe}. Check your installed game version, mod files and available memory.`));
    },
    onExit: code => fail(new Error(`${exe} exited (code ${code}). Check that the installed game and mod files are complete.`)),
    print: (t) => console.log(t),
    printErr: (t) => {
      console.log(t);
      const trap = /guest trap at ([0-9a-f]+).*return address ([0-9a-f]+)/i.exec(t);
      if (trap) lastTrap = 'Game error ' + trap[1] + ' at ' + trap[2] + '.';
      if (/^\[(winsock|miles)\]/.test(t)) (window.__net = window.__net || []).push(t);
      if (slowStart && /^\[kernel32\] ExitProcess/.test(t)) fail(new Error('Game exited during startup. Check Config.ini and the installed mod files.'));
    },
    preRun: [(m) => {
      if (IOS && !session) m.ENV.RC_COMPACT_MEMORY = '1';
      if (params.has('mute')) m.ENV.RC_NO_AUDIO = '1';
      if (params.has('log')) m.ENV.RC_LOG = '1';
      if (params.has('trace')) m.ENV.RC_TRACE_FN = '1';   // each guest function the first time it runs
      if (params.has('d3d')) m.ENV.RC_LOG_D3D = params.get('d3d') || '1';
      m.ENV.RC_MAXDETAIL = graphics === 'game' ? '0' : graphics;
      if (graphics === 'low') {
        m.ENV.RC_POST = '0';
        m.ENV.RC_NO_AA_FILTER = '1';
      }
      for (const [k, v] of params) if (k.startsWith('rc_')) m.ENV[k.toUpperCase()] = v;   // any RC_* debugging variable, e.g. ?rc_only_draws=1-40
      m.ENV.RC_EXE = exe;
      // The in-game Host command calls Winsock even after Play Solo. Initialize it
      // before the game starts. No network traffic leaves the tab until lan.attach().
      if (!session) m.ENV.RC_LAN = '1';
      if (lan) {
        m.ENV.RC_LAN_ID = String(lan.id);
        if (lan.target) m.ENV.RC_LAN_CONNECT = lan.target;
        if (params0.get('action') === 'create') {
          const room = params0.get('room');
          m.ENV.RC_LAN_HOST = /^[a-zA-Z0-9 _-]{1,24}$/.test(room) ? room : 'F1 Challenge';
        }
        if (name && validPlayerName(name)) m.ENV.RC_LAN_NAME = name;
      }
      // F1 Challenge moves its controls to a joystick whenever one is listed, so list one only if a pad is already connected
      m.ENV.RC_PADS = params.has('pads') ? params.get('pads') : (navigator.getGamepads && [...navigator.getGamepads()].some((g) => g && g.connected) ? '1' : '0');
      if (params.has('queue')) m.ENV.RC_QUEUE = params.get('queue');
      if (session) Object.assign(m.ENV, RcNetplay.gameEnv(session), { RC_USERDATA: '/opfs/' + netSaves(session) });
      m.ENV.RC_LOG_FPS = params.has('fps') ? '1' : '';
      if (!params.has('fps')) delete m.ENV.RC_LOG_FPS;
    }],
  });
  const canvas = $('canvas');
  function effectButton(button, enabled, apply) {
    const update = () => {
      apply(enabled ? 1 : 0);
      button.classList.toggle('on', enabled);
      button.setAttribute('aria-pressed', String(enabled));
    };
    button.classList.remove('hidden');
    button.onclick = () => { enabled = !enabled; update(); canvas.focus(); };
    update();
  }
  M._rc_rtshadow(0);
  const effects = params.has('rc_realism') ? params.get('rc_realism') !== '0' : graphics === 'full';
  if (LOCAL_DEV || PAGES) effectButton($('fx'), effects, M._rc_realism);
  M._rc_gpu_init(canvas.width, canvas.height);
  let budget = renderBudget(), nextHeight;
  const resize = limit => {
    sizeCanvas(limit);
    M._rc_set_canvas_size(canvas.width, canvas.height, $('stage').matches('.mobile.track') ? 1 : 0);
  };
  new ResizeObserver(() => {
    budget = renderBudget();
    nextHeight = undefined;
    resize();
  }).observe(canvas);
  const inputFrame = hookInput(M, !!session);
  if (lan) {
    lan.attach(M);
    M.lanHosting = lan.advertise;
  } else if (!session && (PAGES || (LOCAL_DEV && params.has('rooms')))) {
    // Only offer publishing when the in-game server is actually listening.
    const relay = PAGES ? PUBLIC_RELAY : LOCAL_RELAY;
    M.lanHosting = listening => {
      if (lan) {
        lan.ws.onclose = null;
        lan.ws.close();
        lan = null;
        M.lanSend = null;
      }
      badge.replaceChildren();
      badge.className = listening ? 'lan' : 'hidden';
      if (!listening) return;
      const publish = document.createElement('button');
      publish.textContent = 'Host publicly';
      badge.append(publish);
      publish.onclick = async () => {
        publish.disabled = true;
        const room = newRoomName();
        try {
          const host = await lanConnect(relay, room, true, 'create');
          if (!publish.isConnected || host.id !== 1) { host.ws.close(); return; }
          lan = host;
          lan.attach(M);
          lan.advertise(true);
          connected(room, true, 'create');
        } catch {
          publish.disabled = false;
          publish.textContent = 'Room unavailable · Retry hosting';
        }
      };
    };
  }
  if (session) { session.client.attach(M); showNetStatus(M, session); }
  startAudio(M).catch((e) => console.warn('audio unavailable:', e));
  const poll = session ? pollLocalPad : pollGamepads;
  // Online, present at most 60 times a second: every Present is a lockstep frame, and the input delay and
  // the time a frame has to simulate are counted in those (netplay.js: autoDelay), so following a 120 Hz
  // display would halve both. Solo play follows the display. A frame is due every 1/60 s, with a little
  // tolerance so a 60 Hz display's own jitter doesn't skip one.
  let due = 0, starting = true, onTrack = false;
  const frame = (t) => {
    poll(M);
    if (!session || t >= due - 4) {
      if (nextHeight) {
        resize(nextHeight);
        nextHeight = undefined;
      }
      const start = performance.now();
      if (M._rc_gpu_pump(1, t)) {
        const track = !!M._rc_track_view?.();
        if (track !== onTrack) {
          onTrack = track;
          $('stage').classList.toggle('track', track);
        }
        inputFrame?.();
        nextHeight = budget(t, performance.now() - start, Math.min(canvas.height, canvas.width * 0.75));
        if (starting) {
          starting = false;
          if (staged) {
            try { sessionStorage.removeItem(IOS_LAUNCH); } catch {}
          }
          clearTimeout(slowStart);
          slowStart = null;
          $('panel').classList.add('hidden');
          setupTouchControls(session ? null : M._input_steering);
          fullscreenTip();
        }
        due = Math.max(due + 1000 / 60, t - 4);
      }
    } else M._rc_gpu_pump(0, t);   // spare refresh, no new lockstep frame
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  // readbacks mid-frame are answered without waiting for vsync; online, the pad is also sampled here
  setInterval(() => { if (session) poll(M); M._rc_gpu_pump(0, 0); }, 1);
  // Online, a hidden tab still has to present frames (browsers pause requestAnimationFrame there), or the
  // lockstep would freeze every other player with it. The same goes for a LAN game: a frozen peer times out.
  // A Solo player can publish a host after startup.
  setInterval(() => { if ((session || lan) && document.hidden) { poll(M); M._rc_gpu_pump(1, 0); } }, 16);
  canvas.focus();
  window.recomp = M;
}

async function boot() {
  if (!crossOriginIsolated) { status('This page needs cross-origin isolation (COOP/COEP headers; see web/serve.py).'); return; }
  if (!navigator.gpu) { status('This browser has no WebGPU. Use a current Chrome, Edge or Safari.'); return; }
  // navigator.gpu can exist with no usable adapter (GPU or driver blocklisted, hardware acceleration off,
  // Remote Desktop / VM): say so instead of starting a game that can only show a black screen
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }).catch(() => null) ||
    await navigator.gpu.requestAdapter().catch(() => null) ||
    await navigator.gpu.requestAdapter({ forceFallbackAdapter: true }).catch(() => null);
  if (!adapter) {
    const firefox = /Firefox\//.test(navigator.userAgent);
    status('WebGPU is switched on in this browser but it found no usable graphics adapter. ' +
      (firefox ? 'Firefox only enables WebGPU for some GPUs and drivers (see about:support, "WebGPU"); Chrome or Edge usually work. '
        : 'Check that hardware acceleration is on in the browser settings and the graphics driver is up to date. ') +
      'Remote Desktop and virtual machines often have no GPU for the browser.');
    return;
  }
  if (adapter.isFallbackAdapter || adapter.info?.isFallbackAdapter)
    console.warn('WebGPU: only a software (fallback) adapter is available; the game will be slow');
  // Some private windows expose the storage API but refuse even the root directory.
  try { await navigator.storage.getDirectory(); }
  catch { throw new Error('Game storage is unavailable. Open a regular browser tab and allow site storage.'); }
  let onlineReady = false;
  const goOnline = () => {
    if (!onlineReady) { setupOnline(); onlineReady = true; }
    show('online');
    ($('np-code').value ? $('np-join') : $('np-name')).focus();
  };
  const graphics = $('graphics');
  try {
    const saved = localStorage.getItem('rc-graphics');
    if ([...graphics.options].some(o => o.value === saved)) graphics.value = saved;
  } catch {}
  graphics.onchange = () => {
    try { localStorage.setItem('rc-graphics', graphics.value); } catch {}
  };
  const ready = async () => {
    const dir = await gameDir(false);
    const files = await installedFiles(dir);
    const config = files.find(f => /^config\.ini$/i.test(f.dest));
    if (!config) throw new Error('Config.ini is missing. Choose the complete installed game folder.');
    const games = await gameExecutables(files);
    if (!games.length) {
      const base = await findBase(await installedFiles(dir, true)) || await chooseBase();
      await writeFile(await dir.getFileHandle('rc-base.exe', { create: true }), base);
      games.push('rc-base.exe');
    }
    await configureVideo(config.handle);
    try { await useOnboardView(); } catch (err) { console.warn('Keeping current camera settings', err); }
    const select = $('game-exe');
    select.replaceChildren(...games.map(name => new Option(name, name)));
    const requested = params.get('exe') || params.get('rc_exe') || games[Number.parseInt(params.get('gameIndex'), 10)];
    const preferred = requested || 'F1 Challenge 99-02.exe';
    const match = games.find(name => name.toLowerCase() === preferred.toLowerCase());
    if (match) select.value = match;
    $('game-choice').classList.toggle('hidden', games.length === 1);
    $('play-hint').textContent = sessionVersion ? 'Low storage. Temporary session only. Reopen files next time.' : 'Game saved in this browser.';
    show('home');
    if (params.get('join')) goOnline();   // an invite link goes straight to joining
    if (params.has('autoplay') && (match || (!requested && games.length === 1))) $('play').click();
  };
  $('play').onclick = () => run().catch(fail);
  const hosted = () => hasDirectory($('lan-url').value.trim().replace(/\/$/, ''));
  const listed = () => hosted() && $('lan-public').value === 'public';
  const directory = LOCAL_DEV ? LOCAL_RELAY.replace('ws:', 'http:') : '/relay';
  async function fetchList(path) {
    const response = await fetch(directory + path, {cache:'no-store', signal:AbortSignal.timeout(8000)});
    if (!response.ok) throw new Error();
    return response.json();
  }
  function serverRow(race) {
    const row = $('server-row').content.firstElementChild.cloneNode(true);
    const title = race.title || race.room;
    row.querySelector('b').textContent = title;
    const [track, details] = row.querySelectorAll('small');
    track.textContent = race.waiting ? 'Waiting for the host to load a circuit' :
      [race.circuit, race.version && 'v' + race.version].filter(Boolean).join(' · ');
    details.textContent = [race.players + '/' + race.limit + ' drivers', race.dedicated ? 'Dedicated' :
      race.room !== title && race.room].filter(Boolean).join(' · ');
    const button = row.querySelector('button');
    const state = race.locked ? 'Locked' : race.waiting ? 'Waiting' : race.closed ? 'Closed' : race.full ? 'Full' : '';
    button.disabled = !!state;
    button.textContent = state || 'Join';
    button.setAttribute('aria-label', button.textContent + ' ' + title);
    button.dataset.server = race.id;
    button.onclick = () => enterRoom('join', race);
    return row;
  }
  let previousServers;
  async function refreshServers() {
    const button = $('refresh-servers'), list = $('server-list');
    if (button.disabled || $('view-servers').classList.contains('hidden')) return;
    button.disabled = true;
    if (!list.textContent) list.textContent = 'Finding races…';
    try {
      const races = await fetchList('/servers?waiting=1');
      const snapshot = JSON.stringify(races);
      if (snapshot === previousServers) return;
      const focused = document.activeElement.dataset.server;
      const rows = races.map(serverRow);
      list.replaceChildren(...(rows.length ? rows : ['No live races. Open Rooms & hosting to start one.']));
      if (focused) Array.from(list.querySelectorAll('button')).find(b => b.dataset.server === focused)?.focus({preventScroll:true});
      previousServers = snapshot;
    } catch {
      previousServers = null;
      list.textContent = 'Server list unavailable. Refresh to retry or open Rooms & hosting.';
    }
    finally { button.disabled = false; }
  }
  $('refresh-servers').onclick = refreshServers;
  let refreshing = false;
  async function refreshRooms() {
    if (refreshing || !hosted() || $('view-lan').classList.contains('hidden')) return;
    refreshing = true;
    const list = $('public-rooms');
    try {
      const rooms = await fetchList('/rooms?live=1');
      const entries = rooms.map(({name, players, limit, state}) => {
        const button = document.createElement('button');
        button.disabled = state !== 'open';
        const label = {open:'Join', full:'Full', closed:'Closed', locked:'Locked'}[state] || 'Choosing circuit';
        button.textContent = label + ' · ' + name + ' · ' + players + '/' + limit;
        button.onclick = () => {
          $('lan-room').value = name;
          $('lan-public').value = 'public';
          $('lan-join').click();
        };
        return button;
      });
      list.replaceChildren(...(entries.length ? entries : ['No public rooms yet. Start one below.']));
    } catch { list.textContent = 'Room list unavailable. Retry or enter a room by name.'; }
    finally { refreshing = false; }
  }
  $('refresh-rooms').onclick = refreshRooms;
  $('lan-url').oninput = () => {
    for (const id of ['room-list','room-visibility']) $(id).classList.toggle('hidden', !hosted());
    refreshRooms();
  };
  setInterval(() => { if (!document.hidden) { refreshRooms(); refreshServers(); } }, 15000);
  function openServers() {
    $('server-name').value = $('lan-name').value;
    $('server-msg').textContent = '';
    show('servers');
    refreshServers();
  }
  function openRooms() {
    show('lan');
    $('lan-url').oninput();
  }
  $('open-rooms').onclick = () => {
    $('lan-name').value = $('server-name').value;
    openRooms();
  };
  $('go-online').onclick = () => {
    try {
      $('lan-room').value = '';
      $('lan-msg').textContent = '';
      $('lan-url').value = localStorage.getItem('rc-lan-url') || '';
      $('lan-name').value = localStorage.getItem('rc-lan-name') || '';
      $('lan-public').value = localStorage.getItem('rc-lan-public') || 'public';
    } catch {}
    if (LOCAL_DEV && params.has('rooms')) {
      $('lan-url').value = LOCAL_RELAY;
      $('lan-public').value = 'public';
    }
    if (!$('lan-url').value) $('lan-url').value = PUBLIC_RELAY || 'ws://localhost:8765';
    const browse = PAGES || hosted();
    document.querySelector('#view-lan .back').onclick = browse ? openServers : () => show('home');
    if (browse) openServers();
    else openRooms();
  };
  $('lan-start').onclick = () => enterRoom('create');
  $('lan-join').onclick = () => enterRoom('join');
  function enterRoom(action, race) {
    const url = race ? (LOCAL_DEV ? LOCAL_RELAY : PUBLIC_RELAY) : $('lan-url').value.trim();
    const name = $(race ? 'server-name' : 'lan-name').value.trim() || 'Driver ' + crypto.randomUUID().slice(0, 6);
    const message = $(race ? 'server-msg' : 'lan-msg');
    let room = race ? race.room : $('lan-room').value.trim();
    if (!room && action === 'join') { message.textContent = 'Enter a room name or pick a public room.'; return; }
    if (!room) room = newRoomName();
    if (!/^wss?:\/\//.test(url)) { message.textContent = 'The relay address starts with ws:// or wss://.'; return; }
    if ((race || listed()) && !/^[a-zA-Z0-9][a-zA-Z0-9 _-]{0,23}$/.test(room)) {
      message.textContent = 'Start the public room name with a letter or number. Use letters, numbers, spaces, _ or -.'; return;
    }
    if (name && !validPlayerName(name)) { message.textContent = "Use letters, numbers, spaces or . _ ' - [ ] in your name."; return; }
    try {
      if (!race) localStorage.setItem('rc-lan-url', url);
      localStorage.setItem('rc-lan-name', name);
      if (!race) localStorage.setItem('rc-lan-public', listed() ? 'public' : 'unlisted');
    } catch {}
    const query = new URLSearchParams({lan:url, room, playername:name, action});
    if (race || listed()) query.set('public', '1');
    if (race) query.set('server', race.id);
    else if (action === 'join' && hosted()) query.set('server', 'auto');
    run(null, query).catch(fail);
  }
  for (const b of document.querySelectorAll('[data-go]')) b.onclick = () => show(b.dataset.go);
  $('archive').onchange = $('folder').onchange = async (e) => {
    if (!e.target.files.length) return;
    $('pick').classList.add('hidden');
    $('pick-zip').classList.add('hidden');
    $('help').classList.add('hidden');
    try {
      if (e.target === $('archive')) {
        const archive = e.target.files[0];
        await copyIn(await archiveFiles(archive), true, /\.7z$/i.test(archive.name) ? '7z' : 'zip');
      }
      else await importFromPicker(e.target.files);
      await ready();
    } catch (err) {
      showPicker(err.name === 'QuotaExceededError'
        ? 'This window has too little space even for settings and small files. Free storage or try a normal window.'
        : err.message);
    }
    finally { e.target.value = ''; }
  };
  const showPicker = (msg) => {
    status(msg);
    $('progress').classList.add('hidden');
    $('pick').classList.remove('hidden');
    $('pick-zip').classList.remove('hidden');
    $('help').classList.remove('hidden');
  };

  $('bucket').classList.toggle('hidden', !GAME_API);
  $('bucket').onclick = async () => {
    let token = '';
    try { token = localStorage.getItem('rc-game-token') || ''; } catch { /* storage blocked */ }
    token = token || (prompt('Token for your private game bucket:') || '').trim();
    if (!token) return;
    $('pick').classList.add('hidden');
    $('pick-zip').classList.add('hidden');
    $('bucket').classList.add('hidden');
    try {
      await copyIn(await fetchBucketManifest(token));
      try { localStorage.setItem('rc-game-token', token); } catch { /* storage blocked */ }
      await ready();
    } catch (err) {
      try { localStorage.removeItem('rc-game-token'); } catch { /* storage blocked */ }
      $('bucket').classList.remove('hidden');
      showPicker(err.message);
    }
  };
  $('clear-game').onclick = async () => {
    if (!confirm('Delete this site’s cached game files and browser saves, including driver profiles? Your original archive or folder, graphics settings and control layouts will stay on this device.')) return;
    try {
      assets?.close();
      const root = await navigator.storage.getDirectory();
      const games = [];
      for await (const key of root.keys()) {
        if (key === 'rcgame' || key === 'rcstream' || /^rcnetplay-\d+$/.test(key)) games.push(key);
      }
      for (const key of games) await root.removeEntry(key, {recursive:true});
      try { sessionStorage.removeItem(IOS_LAUNCH); } catch {}
      location.replace(location.pathname + '?choose');
    } catch { fail(new Error('Could not clear all game files. Close other game tabs and retry.')); }
  };
  const pickMessage = 'Choose a ZIP, 7z or installed game folder.';
  const replaceMessage = 'Installing another game replaces this browser’s game and saves.';
  $('reset').onclick = (e) => { e.preventDefault(); show('loading'); showPicker(replaceMessage); };
  // WebKit can reload the tab without delivering an error during startup.
  let interrupted;
  if (IOS) {
    try {
      interrupted = sessionStorage.getItem(IOS_LAUNCH);
      sessionStorage.removeItem(IOS_LAUNCH);
    } catch {}
  }
  const have = await cachedGame();
  if (params.has('choose')) {
    const url = new URL(location.href);
    url.searchParams.delete('choose');
    history.replaceState(null, '', url);
    showPicker(have ? replaceMessage : pickMessage);
    return;
  }
  if (interrupted && have?.version === interrupted) {
    params.delete('autoplay');
    graphics.value = 'low';
    try {
      await ready();
      $('play-hint').textContent = 'Startup was interrupted. Your game is ready to retry on Low.';
    } catch (err) { showPicker(err.message); }
    return;
  }
  // A manually selected game takes precedence over the local development preview.
  const served = LOCAL_DEV && !(have?.picked ?? (gamePath === 'rcstream')) ? await fetchGameManifest() : null;
  if (served) {
    const want = await sigOf(served.filter((e) => e.dest && !SKIP.test(e.dest)));
    if (!have || have.version !== want) {
      $('pick').classList.add('hidden');
      try { await copyIn(served); } catch (err) { showPicker(err.message); return; }
    }
  } else if (!have) {
    showPicker(pickMessage);
    return;
  }
  try { await ready(); }
  catch (err) { showPicker(err.message); }
}

// ------------------------------------------------------------------ fullscreen

// The stage goes fullscreen with its overlays. Alt+Enter (Option+Enter on a Mac) toggles it and is caught
// before the game's own key handling so Enter doesn't also reach a menu.
function setupFullscreen() {
  const stage = $('stage');
  const help = $('fullscreen-help');
  let helpTimer;
  const active = () => document.fullscreenElement || document.webkitFullscreenElement || stage.classList.contains('expanded');
  const toggle = async () => {
    $('canvas').focus();
    clearTimeout(helpTimer);
    help.classList.add('hidden');
    const request = stage.requestFullscreen || stage.webkitRequestFullscreen;
    if (stage.classList.contains('expanded')) {
      stage.classList.remove('expanded');
      sync();
      return;
    }
    if (active()) return (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    // Some mobile browsers only offer native fullscreen for video.
    if (request) {
      try {
        if (stage.requestFullscreen) await stage.requestFullscreen({navigationUI:'hide'});
        else stage.webkitRequestFullscreen();
        if (document.fullscreenElement || document.webkitFullscreenElement) return;
      } catch {
        try { await request.call(stage); if (active()) return; } catch {}
      }
    }
    if (!navigator.standalone && !matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches) {
      help.textContent = IOS
        ? 'For a view without browser bars, use Safari → Share → Add to Home Screen. Enable Open as Web App if shown, then launch from the icon.'
        : 'This browser kept its toolbar. Try Install app or Add to Home Screen from the browser menu.';
      help.classList.remove('hidden');
      helpTimer = setTimeout(() => help.classList.add('hidden'), 8000);
    }
    stage.classList.add('expanded');
    sync();
  };
  // the game cycles its cockpit cameras (cockpit, nose, TV cockpit) on Insert, which Mac keyboards lack, and its broadcast cameras on Home
  // (fn + Left on a Mac); the button taps Insert
  $('cam').onclick = () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Insert' }));
    setTimeout(() => window.dispatchEvent(new KeyboardEvent('keyup', { code: 'Insert' })), 80);   // a tap shorter than a frame is missed
    $('canvas').focus();
  };
  $('fs').onclick = toggle;
  const swallow = (e) => {
    if (e.code !== 'Enter' && e.code !== 'NumpadEnter') return;
    if (!e.altKey || !$('panel').classList.contains('hidden')) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.type === 'keydown' && !e.repeat) toggle();
  };
  window.addEventListener('keydown', swallow, true);
  window.addEventListener('keyup', swallow, true);
  const sync = () => {
    if (document.fullscreenElement || document.webkitFullscreenElement) {
      stage.classList.remove('expanded');
      help.classList.add('hidden');
    }
    $('fs').setAttribute('aria-pressed', !!active());
    $('fs-icon').setAttribute('d', active() ? 'M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5' : 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5');
    $('fs').title = stage.classList.contains('expanded') ? 'Exit expanded view' : active() ? 'Exit fullscreen (Alt+Enter or Esc)' : 'Fullscreen (Alt+Enter)';
  };
  document.addEventListener('fullscreenchange', sync);
  // fullscreen needs a user gesture: the first click or key once the game is running enters it (?fullscreen=0 turns that off)
  if (params.get('fullscreen') !== '0') {
    const auto = (e) => {
      if (stage.classList.contains('preview') || $('panel').classList.contains('hidden') === false || (e.type === 'keydown' && e.code === 'Escape')) return;
      window.removeEventListener('pointerdown', auto, true); window.removeEventListener('keydown', auto, true);
      if (!active() && !stage.classList.contains('mobile') && !e.target.closest?.('#game-tools')) toggle();
    };
    window.addEventListener('pointerdown', auto, true); window.addEventListener('keydown', auto, true);
  }
  document.addEventListener('webkitfullscreenchange', sync);
  // the button shows while the mouse moves over the stage and fades after a few still seconds
  let idle;
  const wake = () => { stage.classList.add('awake'); clearTimeout(idle); idle = setTimeout(() => stage.classList.remove('awake'), 2500); };
  stage.addEventListener('mousemove', wake);
  stage.addEventListener('mouseleave', () => stage.classList.remove('awake'));
  wake();
}

// once the game starts: a short hint, so players learn the shortcut
function fullscreenTip() {
  const tip = $('fstip');
  if (document.fullscreenElement || document.webkitFullscreenElement || $('fs').classList.contains('hidden')) return;
  tip.classList.remove('hidden');
  tip.style.opacity = '1';
  setTimeout(() => { tip.style.opacity = '0'; }, 5000);
  setTimeout(() => tip.classList.add('hidden'), 5500);
}

// ------------------------------------------------------------------ online lobby

async function buildVersion() {
  // peers must run the same build and game files, or their simulations diverge
  const marker = await readMarker();
  const wasm = await fetch('build/recomp.wasm', { method: 'HEAD' }).catch(() => null);
  // the ETag comes back weak (W/"...") when the response is compressed: compare only its value
  const etag = (wasm?.headers.get('ETag') || '').replace(/^W\//, '').replace(/"/g, '');
  return `${marker?.version || 'local'}:${$('game-exe').selectedIndex}:${etag || wasm?.headers.get('Content-Length') || '?'}`;
}

function setupOnline() {
  const msg = (t) => { $('np-msg').textContent = t; $('np-lobbymsg').textContent = t; };
  try {
    $('np-name').value = localStorage.getItem('rc-name') || '';
    const region = localStorage.getItem('rc-region');
    if ([...$('np-region').options].some((o) => o.value === region)) $('np-region').value = region;
  } catch { /* storage blocked */ }
  if (params.get('join')) $('np-code').value = params.get('join').toUpperCase();
  let client = null;
  let lastPlayers = [];

  // create: the host's first connection, which places the room in `region` (the Worker's location hint)
  async function enter(code, create) {
    if (client) return;
    const name = $('np-name').value.trim() || 'Player';
    try { localStorage.setItem('rc-name', name); localStorage.setItem('rc-region', $('np-region').value); } catch { /* storage blocked */ }
    msg('Connecting…');
    let iceServers;   // from the first ticket (TURN credentials last a day)
    const roomUrl = async () => {   // a fresh ticket each time (they expire after an hour)
      const res = await fetch(NETPLAY_BASE + '_netplay_ticket', { cache: 'no-store' });
      if (!res.ok) throw new Error('Online play is not available on this server.');
      const { ticket, iceServers: ice } = await res.json();
      iceServers ??= ice;
      const url = new URL(`netplay/${code}?ticket=${encodeURIComponent(ticket)}`, NETPLAY_BASE);
      if (create) { url.searchParams.set('create', '1'); url.searchParams.set('region', $('np-region').value); create = false; }
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      return url.href;
    };
    let url;
    try { url = await roomUrl(); } catch (e) { msg(e.message); return; }
    const invite = new URL(location.href);
    invite.search = `?join=${code}` + (params.get('netplay') ? `&netplay=${encodeURIComponent(params.get('netplay'))}` : '');
    $('np-room').textContent = code;
    $('invite').textContent = invite.href;
    const version = await buildVersion();
    let session = null;
    const left = new Set();
    const me = client = RcNetplay.connect({
      url, name, version, reconnectUrl: roomUrl, iceServers, relayOnly: params.get('turn') === 'only',
      onReconnect(state) { if (session) session.reconnecting = state === 'connecting'; },
      onLobby(l) {
        if (client !== me) return;   // a room this page already left
        if (l.started) { msg('That game has already started.'); leave(); return; }
        if ($('view-lobby').classList.contains('hidden')) { msg(''); show('lobby'); }
        $('np-colo').textContent = l.colo ? `Server in ${l.colo}` : '';
        $('np-players').innerHTML = '';
        const mine = l.players.find((p) => p.slot === l.you);
        const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
        for (const p of l.players) {
          const li = el('li');
          const direct = p.slot === l.you ? 0 : Math.max(mine?.p2p?.[p.slot] || 0, p.p2p?.[l.you] || 0);
          const link = p.slot === l.you ? (p.rtt ? `${p.rtt} ms to the room` : 'Connected')
            : direct ? `Direct connection · ${direct} ms` : 'Connected through the room';
          const who = el('div', 'who');
          who.append(el('b', null, p.name), el('small', null, link));
          li.append(el('div', 'avatar', (p.name || '?').trim().charAt(0).toUpperCase() || '?'), who);
          if (p.slot === 0) li.append(el('span', 'tag', 'Host'));
          if (p.slot === l.you) li.append(el('span', 'tag', 'You'));
          $('np-players').appendChild(li);
        }
        if (l.players.length < 2) {
          const li = el('li', 'empty');
          li.append(el('div', 'avatar', '?'), el('div', 'who', 'Waiting for your friend to join…'));
          $('np-players').appendChild(li);
        }
        $('np-hostctl').classList.toggle('hidden', !l.host);
        $('np-start').disabled = l.players.length !== 2;
        if (l.players.length > 2) msg('This is a 1v1 game: only two players can be in the room.');
        lastPlayers = l.players;
        const auto = RcNetplay.autoDelay(l.players);
        $('np-delay').options[0].textContent = `Auto (${auto} frames, ${Math.round(auto * 1000 / 60)} ms)`;
        $('np-wait').classList.toggle('hidden', l.host);
      },
      onStart(s) {
        session = { ...s, client, left };
        run(session).catch(fail);
      },
      onLeft(slot) { left.add(slot); },
      onError(e) { msg(e); setTimeout(() => { if ($('np-msg').textContent === e) msg(''); }, 8000); },
      onClose() { if (!session && client === me) { client = null; show('online'); msg('Disconnected from the room.'); } },
    });
  }
  function leave() {
    const c = client;
    client = null;
    c?.close();
    show('online');
  }
  $('np-leave').onclick = () => { leave(); msg(''); };
  $('np-copy').onclick = async () => {
    const b = $('np-copy');
    try { await navigator.clipboard.writeText($('invite').textContent); b.textContent = 'Link copied'; }
    catch { b.textContent = 'Copy failed: share the code instead'; }
    setTimeout(() => { b.textContent = 'Copy invite link'; }, 2000);
  };

  const code5 = () => Array.from(crypto.getRandomValues(new Uint8Array(5)), (b) => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b % 32]).join('');
  $('np-host').onclick = () => enter(code5(), true).catch((e) => msg(e.message));
  $('np-join').onclick = () => {
    const code = $('np-code').value.trim().toUpperCase();
    if (!/^[A-Z0-9]{4,12}$/.test(code)) { msg('Enter the room code from the host.'); return; }
    enter(code).catch((e) => msg(e.message));
  };
  $('np-start').onclick = () => {
    const v = $('np-delay').value;
    client?.start(v === 'auto' ? RcNetplay.autoDelay(lastPlayers) : Number(v));
  };
}

// Keyboard cheat sheet beside the stage: in-game prompts use controller glyphs (triangle/circle/×/square,
// L1, R1), so keyboard players need a reference. The CSS (index.html) reserves the panel's space on
// viewports wide enough and shrinks the stage to match; the body's .kbd-off class (set when the player
// dismisses the panel, remembered in localStorage) hides the panel and lets the stage reclaim the space.
function setupKbdHelp() {
  const off = () => { try { return localStorage.getItem('rc-kbd') === 'hide'; } catch { return false; } };
  const save = (v) => { try { localStorage.setItem('rc-kbd', v); } catch { /* storage blocked */ } };
  const apply = () => document.body.classList.toggle('kbd-off', off());
  $('kbd-close').onclick = () => { save('hide'); apply(); };
  $('kbd-show').onclick = () => { save('show'); apply(); };
  apply();
}

const connectControlLayout = setupControlLayout();
setupFullscreen();
setupKbdHelp();
boot().catch(fail);
