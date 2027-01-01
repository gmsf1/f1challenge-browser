// Local 800x600 stock archive, with web/serve.py and server/local_race.py running.
// node tests/solo_host.cjs "/path/to/F1 Challenge 99-02.7z"
const {chromium} = require('playwright');
const assert = require('node:assert/strict');

(async () => {
  const browser = await chromium.launch({channel:process.env.BROWSER || 'msedge'});
  try {
    const page = await browser.newPage();
    const sockets = [];
    page.on('websocket', ws => sockets.push(ws.url()));
    const input = [];
    function click(frame, x, y) {
      input.push(frame + ':at=' + Math.round(x * 1.25) + ':' + Math.round(y * 1.25), (frame + 15) + ':click');
    }
    // Race → Championship → Multiplayer → Create → game name → Australia.
    click(180, 617, 108);
    click(240, 617, 108);
    click(300, 611, 457);
    click(900, 566, 457);
    input.push('990:key=14','1020:key=12','1050:key=1f','1080:key=14');
    click(1150, 611, 457);
    click(1260, 279, 159);
    click(1340, 611, 457);
    click(1440, 611, 457);
    const params = new URLSearchParams({choose:'1',rooms:'1',mute:'1',playername:'Racer',rc_input:input.join(',')});
    await page.goto('http://localhost:8014/?' + params);
    await page.locator('#pick-zip').waitFor();
    await page.locator('#archive').setInputFiles(process.argv[2]);
    await page.locator('#play').click({timeout:180000});
    const button = page.getByRole('button', {name:'Host publicly'});
    await button.waitFor({timeout:90000});
    assert.deepEqual(sockets, []);
    await button.click();
    await page.waitForFunction(() => document.querySelector('#netstatus').querySelector('button')?.textContent === 'Admin');
    const room = decodeURIComponent(new URL(sockets[0]).pathname.slice(1));
    let race;
    for (let i = 0; i < 60 && !race; i++) {
      const servers = await (await fetch('http://127.0.0.1:18991/servers')).json();
      race = servers.find(s => s.room === room && s.circuit === '2002 Australia' && !s.closed);
      if (!race) await page.waitForTimeout(1000);
    }
    assert(race, 'Published Solo host missing from server list');
    console.log('Published Solo race listed before the first guest connected');
    const ws = new WebSocket(sockets[0].replace('action=create','action=join'));
    ws.binaryType = 'arraybuffer';
    try {
      const probe = Buffer.alloc(18);
      probe[0] = 1;
      probe.writeUInt16LE(45000, 2);
      probe.writeUInt16LE(34297, 4);
      probe.write('\\status\\', 10);
      const reply = await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('No LAN response after circuit selection')), 60000);
        const timer = setInterval(() => { if (ws.readyState === 1) ws.send(probe); }, 1000);
        ws.onmessage = e => {
          const data = Buffer.from(e.data).subarray(10).toString();
          if (!data.startsWith('\\gamename\\')) return;
          clearTimeout(timeout);
          clearInterval(timer);
          resolve(data);
        };
        ws.onclose = e => { clearTimeout(timeout); clearInterval(timer); reject(new Error('Disconnected ' + e.code + ' ' + e.reason)); };
      });
      assert.match(reply, /2002 Australia/);
      console.log('Solo → Multiplayer → host → Australia answered a LAN query');
    } finally { ws.close(); }
  } finally { await browser.close(); }
})();
