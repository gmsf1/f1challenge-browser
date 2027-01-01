// Exercise the launcher even on browsers without a WebGPU adapter.
const {chromium, webkit} = require('playwright');
const assert = require('node:assert/strict');
const sizes = [[393,852],[852,309],[360,806],[280,653],[320,568],[568,260],[667,248],
  [344,330],[406,360],[806,360],[768,1024],[1024,768],[1440,900],[1920,1080],[2560,1440]];
(async () => {
  for (const engine of [chromium, webkit]) {
    const browser = await engine.launch(engine === chromium ? {channel:process.env.BROWSER || 'msedge'} : {});
    try {
      const page = await browser.newPage({hasTouch:true,isMobile:true});
      await page.goto((process.env.TEST_ORIGIN || 'http://localhost:8014') + '/?choose');
      await page.evaluate(async () => {
        await document.fonts.ready;
        for (const id of ['pick-zip','pick','help','room-list','room-visibility']) $(id).classList.remove('hidden');
        $('status').textContent = 'Choose a ZIP, 7z or installed game folder.';
        $('play-hint').textContent = 'Low storage. Temporary session only. Reopen files next time.';
        $('public-rooms').textContent = 'No public rooms yet. Start one below.';
        const race = $('server-row').content.firstElementChild.cloneNode(true);
        race.querySelector('b').textContent = 'Race'.repeat(16);
        race.querySelector('small').textContent = '2002 Australia · v1.026';
        race.querySelector('small:last-child').textContent = '12/15 drivers · Dedicated';
        race.querySelector('button').id = 'test-join';
        $('server-list').append(race);
      });
      for (const [width,height] of sizes) {
        await page.setViewportSize({width,height});
        for (const [view,actions] of [['loading',['pick','pick-zip','customize']],['home',['play','go-online','customize']],
          ['servers',['open-rooms','refresh-servers','test-join']],['lan',['lan-start','lan-join']]]) {
          const clipped = await page.evaluate(async ([view, actions]) => {
            show(view);
            await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
            if ($('panel').scrollWidth > innerWidth) return 'horizontal scroll';
            return actions.find(id => {
              const el = $(id), r = el.getBoundingClientRect();
              return !r.width || r.left < 0 || r.right > innerWidth || r.bottom > innerHeight ||
                !el.contains(document.elementFromPoint(r.x + r.width/2, r.y + r.height/2));
            });
          },[view,actions]);
          assert(!clipped, engine.name() + ' ' + width + 'x' + height + ' ' + view + ' ' + clipped);
        }
      }
      console.log(engine.name(), sizes.length, 'launcher sizes passed');
    } finally { await browser.close(); }
  }
})();
