// With web/serve.py on 8014 and server/local_race.py running, pass a stock 800x600 game archive.
const {chromium} = require('playwright');
const assert = require('node:assert/strict');

(async () => {
  const browser = await chromium.launch({channel:process.env.BROWSER || 'msedge'});
  try {
    const page = await browser.newPage();
    await page.goto('http://localhost:8014/?choose&rooms&mute&log&fps&fullscreen=0');
    await page.locator('#pick-zip').waitFor();
    await page.locator('#archive').setInputFiles(process.argv[2]);
    // A race can end between the directory refresh and the driver clicking Join.
    await page.route('**/servers?waiting=1', async route => {
      const response = await route.fetch();
      const race = (await response.json()).find(s => s.dedicated);
      assert(race, 'Start the local race host first');
      await route.fulfill({response, json:[{...race, id:'expired', title:'Expired'}]});
    }, {times:1});
    await page.click('#go-online', {timeout:180000});
    await page.getByRole('button', {name:'Join Expired'}).click();
    await page.locator('#server-msg').filter({hasText:'unavailable'}).waitFor();
    assert.equal(await page.evaluate(() => !!window.recomp), false);
    await page.fill('#server-name', 'Test Racer');
    await page.click('#open-rooms');
    assert.equal(await page.inputValue('#lan-name'), 'Test Racer');
    await page.click('#view-lan .back');
    await page.getByRole('button', {name:'Join F1 Challenge 24h'}).click();
    // No input before the game connects directly to the race host.
    await page.waitForFunction(() => window.__net?.some(s => s.includes('connect(') && s.includes('10.77.0.1:34447')),
      null, {timeout:60000});
    assert.match(await page.textContent('#netstatus'), /Test Racer/);
    assert.doesNotMatch(await page.textContent('#netstatus'), /Refresh/);
    console.log('Stale server recovery and direct in-game connection passed');
  } finally { await browser.close(); }
})();
