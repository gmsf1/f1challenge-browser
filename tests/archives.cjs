// Requires 7zz and Playwright. Uses only synthetic files.
const { chromium, devices } = require('playwright');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

(async () => {
  const browser = await chromium.launch({channel: process.env.BROWSER || 'msedge'});
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'f1-archives-'));
  try {
    fs.mkdirSync(path.join(cwd, 'Game/Options'), {recursive:true});
    fs.writeFileSync(path.join(cwd, 'Game/Config.ini'), 'fixture');
    fs.writeFileSync(path.join(cwd, 'Game/Options/data.bin'), Buffer.alloc(1048579, 42));
    fs.writeFileSync(path.join(cwd, 'Game/Options/empty.txt'), '');
    const page = await browser.newPage();
    await page.goto((process.env.TEST_ORIGIN || 'http://localhost:8014') + '/?choose');
    await page.waitForSelector('#pick-zip');
    const picker = page.locator('#archive');
    assert((await picker.getAttribute('accept')).includes('.7z'));
    await picker.evaluate(el => { el.onchange = null; });
    for (const [name, flags] of [['solid.7Z', ['-ms=on']], ['files.7z', ['-ms=off']], ['game.zip', []], ['encrypted.7z', ['-ptest']]]) {
      execFileSync('7zz', ['a', ...flags, name, 'Game'], {cwd});
      await picker.setInputFiles(path.join(cwd, name));
      const read = () => picker.evaluate(async el => {
        const entries = await archiveFiles(el.files[0]);
        return Promise.all(entries.map(async e => {
          const data = new Uint8Array(await (await e.get()).arrayBuffer());
          return [e.dest, data.length, data[0] ?? null, data.at(-1) ?? null];
        }));
      });
      if (name === 'encrypted.7z') await assert.rejects(read, /unencrypted/);
      else assert.deepEqual((await read()).sort(), [
        ['Config.ini', 7, 102, 101], ['Options/data.bin', 1048579, 42, 42], ['Options/empty.txt', 0, null, null],
      ]);
    }
    await picker.setInputFiles({name:'bad.7z', mimeType:'application/x-7z-compressed', buffer: Buffer.from('truncated')});
    await assert.rejects(picker.evaluate(el => archiveFiles(el.files[0])), /7z/i);
    for (const [filename, uncompressedSize, error] of [['../outside', 1, /relative paths/], ['file', 2**30, /too large/]]) {
      await assert.rejects(page.evaluate(e => archiveEntries([e]), {filename, uncompressedSize}), error);
    }
    // A local import must reach the same first-read patch code as Pages.
    const index = await page.request.get(new URL('/grid/index.json', page.url()).href);
    assert(index.ok());
    assert.equal(typeof await index.json(), 'object');
    const scene = 'Billboard=True';
    const hash = createHash('sha256').update(scene).digest('hex');
    await page.route('**/grid/index.json', r => r.fulfill({json: {[hash]: [0]}}));
    // Pages bundles this hook into recomp.js. Test it in isolation with a fake WasmFS handle.
    await page.route('**/stream-assets.js', r => r.fulfill({path: path.join(__dirname, '../web/stream-assets.js')}));
    const patched = await page.evaluate(async scene => {
      window.ENVIRONMENT_IS_PTHREAD = true;
      window.wasmfsOPFSGetOrCreateFile = async () => 1;
      window.wasmfsOPFSFileHandles = new Map([[1, { getFile: () => new Blob([scene]) }]]);
      await import('/stream-assets.js');
      const id = await wasmfsOPFSGetOrCreateFile(null, 'track.SCN', false);
      const file = await wasmfsOPFSFileHandles.get(id).getFile();
      return new TextDecoder().decode(await file.slice(0, file.size).arrayBuffer());
    }, scene);
    assert.equal(patched, ' '.repeat(scene.length));
    // A minimal PE header lets the launcher reach Play. Interrupt it before engine startup.
    const exe = Buffer.alloc(512);
    exe.write('MZ');
    exe.writeUInt32LE(64, 60);
    exe.write('PE', 64);
    exe.writeUInt16LE(1, 64 + 6);
    exe.writeUInt16LE(224, 64 + 20);
    exe.writeUInt16LE(0x10b, 64 + 24);
    exe.writeUInt32LE(0x18a19e, 64 + 40);
    exe.writeUInt32LE(0x400000, 64 + 52);
    fs.writeFileSync(path.join(cwd, 'Game/Game.exe'), exe);
    fs.renameSync(path.join(cwd, 'Game/Options/data.bin'), path.join(cwd, 'Game/Options/test.mas'));
    execFileSync('7zz', ['a', 'ios.7z', 'Game'], {cwd});
    execFileSync('7zz', ['a', 'installed.zip', 'Game'], {cwd});
    const desktop = await browser.newPage();
    for (const source of ['installed.zip', 'ios.7z', 'Game']) {
      await desktop.goto(new URL('/?choose', page.url()).href);
      await desktop.waitForSelector('#pick-zip');
      await desktop.locator(source === 'Game' ? '#folder' : '#archive').setInputFiles(path.join(cwd, source));
      await desktop.waitForSelector('#play');
      await desktop.evaluate(async name => {
        await writeFile(await fileHandle(await gameDir(false), 'Save/test.txt', true), name);
      }, source);
      await desktop.reload();
      await desktop.waitForSelector('#play');
      assert(await desktop.isVisible('#go-online'));
      assert.deepEqual(await desktop.evaluate(async () => {
        const dir = await gameDir(false);
        const read = async path => (await fileHandle(dir, path, false)).getFile();
        return [!assets, (await read('Options/test.mas')).size, await (await read('Save/test.txt')).text()];
      }), [true, 1048579, source]);
    }
    // A failed replacement or a low-quota stream must not displace the complete installation.
    for (const error of ['DataError', 'QuotaExceededError']) {
      const result = await desktop.evaluate(async error => {
        const files = await installedFiles(await gameDir(false));
        for (const f of files) f.size = (await f.get()).size;
        files.push({dest:'Options/test.mas', size:1048579, get() { throw new DOMException('test', error); }});
        try { await copyIn(files, true, 'zip'); return !!assets; }
        catch (err) { return err.name; }
      }, error);
      assert.equal(result, error === 'DataError' ? error : true);
      await desktop.reload();
      await desktop.waitForSelector('#play');
      assert.equal(await desktop.evaluate(async () =>
        (await (await fileHandle(await gameDir(false), 'Save/test.txt', false)).getFile()).text()), 'Game');
    }
    const phone = await browser.newPage(devices['iPhone 15 Pro']);
    await phone.goto(new URL('/?choose', page.url()).href);
    await phone.waitForSelector('#pick-zip');
    await phone.locator('#archive').setInputFiles(path.join(cwd, 'ios.7z'));
    await phone.waitForSelector('#play');
    await phone.selectOption('#graphics', 'medium');
    await phone.route('**/build/recomp.js', r => r.abort());
    await phone.click('#play');
    await phone.waitForSelector('#retry');
    await phone.reload();
    await phone.waitForSelector('#play');
    assert.match(await phone.locator('#play-hint').textContent(), /interrupted/);
    assert.equal(await phone.locator('#graphics').inputValue(), 'low');
    assert.deepEqual(await phone.evaluate(async () => {
      const file = await (await fileHandle(await gameDir(false), 'Options/test.mas', false)).getFile();
      return [file.size, !assets, localStorage.getItem('rc-graphics'), sessionStorage.getItem(IOS_LAUNCH)];
    }), [1048579, true, 'medium', null]);
    console.log('Archive formats, cache restoration, failed replacement, quota fallback, patches and iPhone recovery passed');
  } finally {
    fs.rmSync(cwd, {recursive:true, force:true});
    await browser.close();
  }
})();
