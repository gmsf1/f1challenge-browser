// With Playwright installed, run against a local server on TEST_ORIGIN.
// node tests/mod_import.cjs /path/to/game.7z /path/to/game.zip /path/to/installed/folder
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const { statSync } = require('node:fs');

async function check(browser, source) {
  const page = await browser.newPage();
  try {
    const origin = process.env.TEST_ORIGIN || 'http://localhost:8007';
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Storage.overrideQuotaForOrigin', {origin, quotaSize: 340 * 1024 * 1024});
    await page.goto(origin + '/?choose&mute&fps');
    await page.locator('#pick-zip').waitFor();
    const limits = await page.evaluate(() => {
      function replay(interval, cost, height = 2160, gap = 0) {
        const sample = renderBudget();
        for (let i = 0; i <= 30; i++) {
          const limit = sample(i * interval + (i > 15 ? gap : 0), cost, height);
          if (limit) return limit;
        }
        return null;
      }
      return [
        replay(1000 / 60, 15), replay(25, 4), replay(25, 18, 2160, 500),
        replay(25, 18), replay(25, 18, 1200), replay(25, 18, 1080), replay(133, 120),
      ];
    });
    assert.deepEqual(limits, [null, null, null, 1728, 1080, null, 1728]);
    assert(await page.locator('#game-tools').isHidden());
    const input = statSync(source).isDirectory() ? '#folder' : '#archive';
    await page.locator(input).setInputFiles(source);
    await page.locator('#play, #pick-base, #pick').filter({visible: true}).first().waitFor({timeout: 180000});
    assert(await page.locator('#play').isVisible(), await page.locator('#status').textContent());
    await page.click('#go-online');
    assert(await page.locator('#lan-room').isVisible());
    await page.click('#view-lan .back');
    const {usage} = await page.evaluate(() => navigator.storage.estimate());
    assert(usage < 340 * 1024 * 1024);
    // An empty menu draws just the 2D backdrop. Wait for the vehicle model.
    const menu = page.waitForEvent('console', {
      predicate: m => /\[fps\].*, [1-9]\d+ draws/.test(m.text()), timeout: 60000,
    });
    await page.locator('#play').click();
    await menu;
    assert(await page.locator('#panel').isHidden());
    console.log(input === '#archive' ? source.split('.').pop() : input, 'menu rendered, storage bytes', usage);
  } finally { await page.close(); }
}

(async () => {
  assert(process.argv.length > 2, 'Pass a complete mod ZIP, 7z or folder with a car selected');
  const browser = await chromium.launch({channel: process.env.BROWSER || 'msedge'});
  try { for (const source of process.argv.slice(2)) await check(browser, source); }
  finally { await browser.close(); }
})();
