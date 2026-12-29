// TEST_ORIGIN=http://localhost:8014 node tests/mobile.cjs
const { chromium } = require('playwright');
const assert = require('node:assert/strict');

(async () => {
  const browser = await chromium.launch({ channel: process.env.BROWSER || 'msedge' });
  try {
    const origin = process.env.TEST_ORIGIN || 'http://localhost:8014';
    const page = await browser.newPage({ isMobile: true, hasTouch: true, viewport: {width: 844, height: 390} });
    await page.goto(origin + '/?choose');
    assert(await page.locator('#touch-pad').isHidden());
    // Exercise the actual input bridge without importing an installation.
    await page.evaluate(() => {
      window.keys = [];
      window.mouse = [];
      hookInput({
        _input_key_hid: (...args) => keys.push(args),
        _input_mouse_pos: (x, y) => mouse.push([x, y]),
        _input_mouse_move() {},
        _input_mouse_button: (b, down) => mouse.push(down),
      }, false);
      $('fx').classList.remove('hidden');
      $('panel').classList.add('hidden');
      setupTouchControls();
    });
    const cdp = await page.context().newCDPSession(page);
    const touch = (type, ...touchPoints) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
    const point = async (code, id) => {
      const {x, y, width, height} = await page.locator('[data-code="' + code + '"]').boundingBox();
      return { x: x + width / 2, y: y + height / 2, id };
    };
    const gas = await point('ArrowUp', 1), left = await point('ArrowLeft', 2);
    await touch('touchStart', gas);
    await touch('touchStart', gas, left);
    await touch('touchEnd', left);
    assert.deepEqual(await page.evaluate(() => keys), [[82, 1], [80, 1], [80, 0]]);
    await touch('touchCancel');
    assert.deepEqual(await page.evaluate(() => keys), [[82, 1], [80, 1], [80, 0], [82, 0]]);
    await page.tap('#canvas');
    await page.waitForFunction(() => mouse.includes(0));
    assert.deepEqual(await page.evaluate(() => mouse.slice(-3)), [[320, 240], 1, 0]);
    assert.equal(await page.evaluate(() => !!document.fullscreenElement), false);
    await page.tap('#fs');
    await page.waitForFunction(() => document.fullscreenElement === $('stage'));
    await touch('touchStart', await point('ArrowDown', 3));
    await page.setViewportSize({ width: 320, height: 568 });
    await page.waitForFunction(() => !document.querySelector('.held'));
    assert.deepEqual(await page.evaluate(() => keys.slice(-2)), [[81, 1], [81, 0]]);
    await touch('touchEnd');
    for (const button of await page.locator('#touch-pad button, #game-tools button:visible').all()) {
      const {x, y, width, height} = await button.boundingBox();
      assert(width >= 44 && height >= 44 && x >= 0 && y >= 0 && x + width <= 320 && y + height <= 568);
    }
    await page.tap('#touch-toggle');
    assert(await page.locator('#touch-pad').isHidden());
    await page.tap('#touch-toggle');
    for (const code of ['ArrowRight', 'KeyA', 'KeyZ', 'KeyP', 'Escape']) {
      await page.tap('[data-code="' + code + '"]');
    }
    assert.deepEqual(await page.evaluate(() => keys.slice(-10)), [79, 4, 29, 19, 41].flatMap(k => [[k, 1], [k, 0]]));
    await page.tap('#fs');
    await page.waitForFunction(() => !document.fullscreenElement);
    await page.evaluate(() => { $('stage').requestFullscreen = undefined; $('stage').webkitRequestFullscreen = undefined; });
    await page.tap('#fs');
    assert(await page.locator('#stage.expanded #touch-pad').isVisible());
    await page.tap('#fs');
    assert.equal(await page.locator('#stage.expanded').count(), 0);

    const desktop = await browser.newPage();
    await desktop.goto(origin + '/?choose');
    await desktop.evaluate(() => { $('panel').classList.add('hidden'); setupTouchControls(); });
    for (const id of ['touch-pad', 'touch-toggle']) assert(await desktop.locator('#' + id).isHidden());
    console.log('Touch input, rotation, fullscreen, fallback and desktop controls passed');
  } finally { await browser.close(); }
})();
