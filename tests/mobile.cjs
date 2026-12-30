// TEST_ORIGIN=http://localhost:8014 node tests/mobile.cjs
const { chromium } = require('playwright');
const assert = require('node:assert/strict');

(async () => {
  const browser = await chromium.launch({ channel: process.env.BROWSER || 'msedge' });
  try {
    const origin = process.env.TEST_ORIGIN || 'http://localhost:8014';
    const page = await browser.newPage({ isMobile: true, hasTouch: true, viewport: {width: 844, height: 390} });
    await page.goto(origin + '/?choose');
    await page.waitForSelector('#pick-zip');
    assert(await page.locator('#touch-pad').isHidden());
    await page.evaluate(() => show('home'));
    assert.equal(await page.locator('#graphics').inputValue(), 'full');
    for (const [level, height] of [['low', 480], ['medium', 720], ['full', 960], ['game', 960]]) {
      await page.selectOption('#graphics', level);
      assert.equal(await page.evaluate(() => {
        const canvas = $('canvas');
        canvas.getBoundingClientRect = () => ({width:1280, height:960});
        sizeCanvas();
        return canvas.height;
      }), height);
    }
    await page.goto(origin + '/?choose');
    await page.waitForSelector('#pick-zip');
    assert.equal(await page.locator('#graphics').inputValue(), 'game');
    await page.evaluate(() => localStorage.removeItem('rc-graphics'));
    // Exercise the actual input bridge without importing an installation.
    await page.evaluate(() => {
      window.keys = [];
      window.mouse = [];
      window.mode = [640, 480];
      window.present = hookInput({
        _rc_game_width: () => mode[0], _rc_game_height: () => mode[1],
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
    await page.tap('#type-name');
    assert(await page.locator('#driver-name').evaluate(el => el === document.activeElement));
    await page.keyboard.type('Xx 11');
    assert.deepEqual(await page.evaluate(() => keys), []);
    await page.tap('#name-dialog .btn');
    const finishTyping = () => page.waitForFunction(() => { present(); return !$('name-dialog').open; });
    await finishTyping();
    const nameKeys = [[225,1], [27,1], [27,0], [225,0], ...[27,44,30,30].flatMap(k => [[k,1],[k,0]])];
    assert.deepEqual(await page.evaluate(() => keys), nameKeys);
    await page.tap('#type-name');
    await page.fill('#driver-name', 'Xx 12');
    await page.tap('#name-dialog .btn');
    await finishTyping();
    assert.deepEqual(await page.evaluate(() => keys.slice(-4)), [[42,1],[42,0],[31,1],[31,0]]);
    await page.tap('#type-name');
    await page.tap('#name-cancel');
    for (let i = 0; i < 2; i++) await page.tap('[data-code="ArrowUp"]');
    assert.deepEqual(await page.evaluate(() => keys.slice(-4)), [[82,1],[82,0],[82,1],[82,0]]);
    assert.equal(await page.evaluate(() => visualViewport.scale), 1);
    await page.evaluate(() => { keys.length = 0; });
    await touch('touchStart', gas);
    await touch('touchStart', gas, left);
    await touch('touchEnd', left);
    assert.deepEqual(await page.evaluate(() => keys), [[82, 1], [80, 1], [80, 0]]);
    await touch('touchCancel');
    assert.deepEqual(await page.evaluate(() => keys), [[82, 1], [80, 1], [80, 0], [82, 0]]);
    // A quick tap must survive even if all of it happens between game frames.
    await page.tap('#canvas');
    await page.waitForTimeout(180);
    assert.deepEqual(await page.evaluate(() => mouse), [[320, 240]]);
    await page.evaluate(() => { present(); present(); });
    assert.deepEqual(await page.evaluate(() => mouse), [[320, 240], 1]);
    await page.evaluate(() => { present(); present(); });
    assert.deepEqual(await page.evaluate(() => mouse), [[320, 240], 1, 0]);
    const finger = { x: 422, y: 195, id: 4 };
    await touch('touchStart', finger);
    await touch('touchMove', { ...finger, x: 424 });
    await page.evaluate(() => { present(); present(); });
    assert.deepEqual(await page.evaluate(() => mouse.slice(-2)), [[320, 240], 1]);
    await touch('touchMove', { ...finger, x: 480 });
    await touch('touchCancel');
    assert(await page.evaluate(() => mouse.at(-2)[0] > 350 && mouse.at(-1) === 0));
    assert.equal(await page.evaluate(() => !!document.fullscreenElement), false);
    await page.tap('#fs');
    await page.waitForFunction(() => document.fullscreenElement === $('stage'));
    await touch('touchStart', await point('ArrowDown', 3));
    await page.setViewportSize({ width: 320, height: 568 });
    await page.waitForFunction(() => !document.querySelector('.held'));
    assert.deepEqual(await page.evaluate(() => keys.slice(-2)), [[81, 1], [81, 0]]);
    await touch('touchEnd');
    for (const button of await page.locator('#touch-pad button:visible, #game-tools button:visible').all()) {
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
    await page.evaluate(() => { keys.length = 0; });
    for (const code of ['KeyE', 'Digit1', 'Digit2', 'KeyY']) await page.tap('[data-code="' + code + '"]');
    const taps = [8, 30, 31].flatMap(k => [[k, 1], [k, 0]]);
    assert.deepEqual(await page.evaluate(() => keys), taps);
    const restart = await point('KeyY', 7);
    await touch('touchStart', restart);
    await touch('touchMove', { ...restart, x: restart.x - 100 });
    await touch('touchEnd');
    assert(await page.locator('#restart.holding').isHidden());
    await touch('touchStart', restart);
    await page.waitForSelector('#restart.held', { timeout: 3000 });
    await touch('touchEnd');
    assert.deepEqual(await page.evaluate(() => keys), [...taps, [28, 1], [28, 0]]);
    await page.tap('#fs');
    await page.waitForFunction(() => !document.fullscreenElement);
    await page.evaluate(() => { $('stage').requestFullscreen = undefined; $('stage').webkitRequestFullscreen = undefined; });
    await page.tap('#fs');
    assert(await page.locator('#stage.expanded #touch-pad').isVisible());
    assert(await page.locator('#fullscreen-help').isVisible());
    await page.tap('#fs');
    assert.equal(await page.locator('#stage.expanded').count(), 0);

    // Rotate across phones, browser chrome changes, split views, foldables and tablets.
    // Both the visible icon and the game's hit target must be at the same location.
    for (const [width, height, density] of [
      [360, 806, 2], [806, 360, 2], [806, 292, 2], [320, 568, 2], [568, 260, 2],
      [852, 309, 3], [667, 248, 2],
      [393, 852, 3], [852, 393, 3], [412, 915, 2.625], [915, 412, 2.625],
      [280, 653, 3], [344, 342, 2], [600, 680, 1.5], [720, 718, 2],
      [768, 1024, 2], [1024, 768, 2], [1366, 1024, 2], [1612, 720, 1],
    ]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: density, mobile: true});
      const inset = width === 852 ? 59 : 0;
      await cdp.send('Emulation.setSafeAreaInsetsOverride', {insets: {left: inset, right: inset, bottom: inset ? 21 : 0}});
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const rect = await page.locator('#canvas').boundingBox();
      const label = width + 'x' + height + ' @' + density;
      assert(Math.abs(rect.width - rect.height * 4 / 3) < 1, label);
      const covered = await page.evaluate(() => {
        sizeCanvas();
        const r = $('canvas').getBoundingClientRect();
        for (let x = 0.02; x < 1; x += 0.02) {
          if (document.elementFromPoint(r.x + r.width * x, r.y + r.height * .955) !== $('canvas')) return true;
        }
        if (!$('type-name').offsetWidth || $('cam').offsetWidth) return true;
        return [...document.querySelectorAll('#game-tools button, #touch-pad button')].filter(b => b.offsetWidth).some(b => {
          const q = b.getBoundingClientRect();
          return q.width < 44 || q.height < 44 || q.left < 0 || q.right > innerWidth || q.top < 0 ||
            q.bottom > innerHeight || !b.contains(document.elementFromPoint(q.x + q.width / 2, q.y + q.height / 2));
        });
      });
      assert.equal(covered, false, label);
      for (const [w, h, x] of [[640, 480, .735], [1024, 768, .955], [1280, 720, .955], [1600, 1200, .735]]) {
        await page.evaluate(dims => { window.mode = dims; mouse.length = 0; }, [w, h]);
        await page.touchscreen.tap(rect.x + x * rect.width, rect.y + .956 * rect.height);
        const [pos, press, lift] = await page.evaluate(() => {
          for (let i = 0; i < 5; i++) present();
          return mouse;
        });
        assert.deepEqual([press, lift], [1, 0], label);
        assert(Math.abs(pos[0] / w - x) < .01 && Math.abs(pos[1] / h - .956) < .01, label + ' ' + pos);
      }
      const view = await page.evaluate(() => {
        $('stage').classList.add('track');
        sizeCanvas();
        const c = $('canvas'), r = c.getBoundingClientRect();
        const controls = [...document.querySelectorAll('#game-tools button, #touch-pad button')].filter(b => b.offsetWidth);
        if (!$('cam').offsetWidth || $('type-name').offsetWidth) throw new Error('Expected the driving toolbar');
        const blocked = controls.filter(b => {
          const q = b.getBoundingClientRect();
          return q.width < 44 || q.height < 44 || q.top < 0 || q.bottom > innerHeight ||
            !b.contains(document.elementFromPoint(q.x + q.width / 2, q.y + q.height / 2));
        });
        return {w:r.width, h:r.height, ratio:c.width / c.height, blocked:blocked.map(b => b.outerHTML),
          edge:Math.min(...controls.map(b => b.getBoundingClientRect().left))};
      });
      assert.deepEqual(view.blocked, [], label);
      assert(view.edge >= inset, label);
      if (width > height) {
        assert.equal(view.w, width, label);
        assert.equal(view.h, height, label);
        assert(Math.abs(view.ratio - width / height) < .005, label);
        await page.evaluate(() => { mouse.length = 0; });
        await page.touchscreen.tap(width / 2 + Math.min(width, height * 4/3) * .455,
                                   height / 2 + Math.min(height, width * .75) * .456);
        const tap = await page.evaluate(() => { for (let i=0; i<5; i++) present(); return mouse[0]; });
        assert(tap, label + ' blocked game tap');
        const [x,y] = tap;
        assert(Math.abs(x / 1600 - .955) < .01 && Math.abs(y / 1200 - .956) < .01, label);
      }
      await page.evaluate(() => $('stage').classList.remove('track'));
    }

    const desktop = await browser.newPage({viewport: {width: 1280, height: 720}});
    await desktop.goto(origin + '/?choose&fullscreen=0');
    await desktop.evaluate(() => {
      $('panel').classList.add('hidden');
      setupTouchControls();
      window.mouse = [];
      hookInput({
        _rc_game_width: () => 1024, _rc_game_height: () => 768,
        _input_mouse_pos: (x, y) => mouse.push([x, y]), _input_mouse_move() {},
        _input_mouse_button: (b, down) => mouse.push(down),
      }, false);
    });
    for (const id of ['touch-pad', 'touch-toggle']) assert(await desktop.locator('#' + id).isHidden());
    await desktop.click('#fs');
    await desktop.waitForFunction(() => !!document.fullscreenElement);
    await desktop.evaluate(() => sizeCanvas());
    // 960 x 720 picture with 160 px bars on each side.
    await desktop.mouse.click(1060, 675);
    assert.deepEqual(await desktop.evaluate(() => mouse.slice(-3)), [[960, 720], 1, 0]);
    console.log('Touch input, 19 viewport sizes, landscape overlays, fullscreen, fallback and desktop mouse passed');
  } finally { await browser.close(); }
})();
