// node tests/public_rooms.cjs [https://example.pages.dev/relay]
const assert = require('node:assert/strict');
const { once } = require('node:events');
const base = process.argv[2] || 'http://127.0.0.1:18991';
const room = 'Check-' + Date.now().toString(36);
const clients = [];
async function connect(name, listed) {
  const path = '/' + name + (listed ? '?public=1' : '');
  const ws = new WebSocket(base.replace(/^http/, 'ws') + path);
  ws.binaryType = 'arraybuffer';
  clients.push(ws);
  const [event] = await once(ws, 'message', { signal: AbortSignal.timeout(10000) });
  assert.equal(new Uint8Array(event.data)[0], 0);
  return ws;
}
(async () => {
  const rooms = async () => {
    const response = await fetch(base + '/rooms');
    assert.equal(response.status, 200);
    return (await response.json()).filter(r => r.name === room);
  };
  await connect(room, false);
  assert.deepEqual(await rooms(), []);
  const a = await connect(room, true), b = await connect(room, true);
  assert.deepEqual(await rooms(), [{name:room, players:2, limit:16}]);
  const msg = once(b, 'message', {signal: AbortSignal.timeout(5000)});
  a.send(Uint8Array.from([1,0,1,0,2,0,0,0,0,0,42]));
  assert.deepEqual([...new Uint8Array((await msg)[0].data)], [1,1,1,0,2,0,0,0,0,0,42]);
  a.close(); b.close();
  for (let n=0; n<10 && (await rooms()).length; n++) await new Promise(r => setTimeout(r, 200));
  assert.deepEqual(await rooms(), []);
  console.log('Public listing, membership, game traffic and cleanup passed');
})().finally(() => { for (const ws of clients) ws.close(); });
