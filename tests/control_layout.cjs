// TEST_ORIGIN=http://localhost:8014 node tests/control_layout.cjs
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
(async () => {
  const browser = await chromium.launch({channel:process.env.BROWSER || 'msedge'});
  try {
    const page = await browser.newPage({isMobile:true,hasTouch:true,viewport:{width:852,height:393}});
    const origin = process.env.TEST_ORIGIN || 'http://localhost:8014';
    const open = async () => {
      await page.goto(origin + '/?choose');
      await page.waitForSelector('#pick-zip');
      await page.evaluate(() => {
        window.axes = [];
        window.keys = [];
        window.addEventListener('keydown', e => keys.push(e.code));
        $('panel').classList.add('hidden');
        $('stage').classList.add('track');
        $('fx').classList.remove('hidden');
        setupTouchControls(x => axes.push(x));
      });
    };
    const cdp = await page.context().newCDPSession(page);
    const touch = (type,...touchPoints) => cdp.send('Input.dispatchTouchEvent',{type,touchPoints});
    const point = async (selector,id=1) => {
      const r = await page.locator(selector).boundingBox();
      return {id,x:r.x+r.width/2,y:r.y+r.height/2};
    };
    await open();
    await page.tap('#edit-controls');
    await page.selectOption('#steering-mode','stick');
    await page.waitForSelector('#stick');
    assert.equal(await page.inputValue('#sensitivity'),'65');
    assert.equal(await page.inputValue('#travel'),'85');
    await page.fill('#sensitivity','50');
    await page.fill('#travel','105');
    const gas = await point('.gas');
    await touch('touchStart',gas);
    await touch('touchMove',{id:1,x:600,y:305});
    await touch('touchEnd');
    await page.fill('#control-size','125');
    await page.fill('#control-opacity','50');
    await page.tap('#layout-save');
    assert.deepEqual(await page.evaluate(() => keys),[]);
    await open();
    const moved = await point('.gas',2);
    assert(Math.abs(moved.x-600)<2 && Math.abs(moved.y-305)<2);
    assert.equal(await page.locator('.gas').evaluate(b=>b.style.opacity),'0.5');
    assert.equal(await page.inputValue('#sensitivity'),'50');
    assert.equal(await page.inputValue('#travel'),'105');
    const center = await point('#stick');
    await touch('touchStart',center);
    await touch('touchMove',{...center,x:center.x+4});
    await touch('touchMove',{...center,x:center.x+55});
    assert.deepEqual(await page.evaluate(()=>axes.slice(-2)),[0,8192]);
    await touch('touchMove',{...center,x:center.x-25});
    await touch('touchMove',{...center,x:center.x-110});
    await touch('touchStart',{...center,x:center.x-110},moved);
    await touch('touchMove',{...center,x:center.x+110},moved);
    await touch('touchCancel');
    const values = await page.evaluate(()=>axes);
    assert(values.some(v=>v<0 && v>-32767) && values.includes(32767) && values.includes(-32767) && values.at(-1)===0,values);
    assert.deepEqual(await page.evaluate(()=>keys),['ArrowUp']);
    await page.tap('#edit-controls');
    await page.tap('#layout-reset');
    await page.tap('#layout-cancel');
    assert.deepEqual(await point('.gas',2),moved);
    await page.setViewportSize({width:393,height:852});
    await page.waitForFunction(() => !document.querySelector('.gas').style.opacity);
    await page.tap('#edit-controls');
    await page.selectOption('#steering-mode','arrows');
    await page.tap('#layout-save');
    assert(await page.locator('.steer').first().isVisible());
    await page.goto(origin+'/?choose');
    await page.waitForSelector('#pick-zip');
    await page.tap('#customize');
    await page.selectOption('#steering-mode','stick');
    await page.tap('#layout-reset');
    assert.equal(await page.inputValue('#travel'),'85');
    await page.tap('#layout-save');
    await page.waitForSelector('#pick-zip');
    await page.evaluate(async () => {
      const root = await navigator.storage.getDirectory();
      for (const key of ['rcgame','rcstream','unrelated']) await root.getDirectoryHandle(key,{create:true});
    });
    page.once('dialog', d=>d.dismiss());
    await page.click('#clear-game');
    assert(await page.evaluate(async () => !!(await gameDir(false))));
    page.once('dialog', d=>d.accept());
    await Promise.all([page.waitForEvent('load'),page.click('#clear-game')]);
    await page.waitForSelector('#pick-zip');
    assert.deepEqual(await page.evaluate(async () => {
      const result = [];
      for await (const name of (await navigator.storage.getDirectory()).keys()) result.push(name);
      return result;
    }),['unrelated']);
    console.log('Layout saving, analog steering, multi-touch, reset, rotation and cache deletion passed');
  } finally { await browser.close(); }
})();
