// node tests/public_rooms.cjs [https://example.pages.dev/relay]
const assert = require('node:assert/strict');
const { once } = require('node:events');
const base = process.argv[2] || 'http://127.0.0.1:18991';
const prefix = 'Check-' + Date.now().toString(36) + '-';
const clients = [];
const event = (ws, type) => once(ws, type, {signal: AbortSignal.timeout(10000)});
async function connect(name, action, reason, listed = true) {
  const path = '/' + encodeURIComponent(name) + (action ? '?public=' + Number(listed) + '&action=' + action : '');
  const ws = new WebSocket(base.replace(/^http/, 'ws') + path);
  ws.binaryType = 'arraybuffer';
  clients.push(ws);
  if (reason) {
    const [close] = await event(ws, 'close');
    assert.equal(close.code, 4000);
    assert.match(close.reason, reason);
    return;
  }
  const [hello] = await event(ws, 'message');
  assert.equal(new Uint8Array(hello.data)[0], 0);
  return ws;
}
async function rooms() {
  const response = await fetch(base + '/rooms');
  assert.equal(response.status, 200);
  return (await response.json()).filter(r => r.name.startsWith(prefix)).sort((a,b) => a.name.localeCompare(b.name));
}
(async () => {
  if (process.env.TEST_RACE) {
    const [race] = await (await fetch(base + '/rooms')).json();
    assert.equal(race.dedicated, true);
    assert.equal(race.limit, 15);
    await connect(race.name, 'create', /in use/);
    const driver = await connect(race.name, 'join');
    const status = event(driver, 'message');
    const probe = Buffer.alloc(18);
    probe[0] = 1;
    probe.writeUInt16LE(45000, 2);
    probe.writeUInt16LE(34297, 4);
    probe.write('\\status\\', 10);
    driver.send(probe);
    const reply = Buffer.from((await status)[0].data);
    assert.equal(reply[1], 1);
    assert(reply.subarray(10).toString().includes('\\hostname\\' + race.name + '\\hostport\\'));
    console.log('Race host confirmed via the LAN game list');
  }
  const names = Array.from({length:20}, (_,i) => prefix + (10+i));
  const first = names[0];
  await connect(first, 'join', /unavailable/, false);
  await connect(first, 'create', null, false);
  await connect(first, 'create', /in use/, false);
  await connect(first, 'join', null, false);
  assert.deepEqual(await rooms(), []);
  await connect(first, 'join', /unavailable/);
  const hosts = await Promise.all(names.map(name => connect(name, 'create')));
  await connect(first, 'create', /in use/);
  const guests = await Promise.all(names.map(name => connect(name, 'join')));
  const pong = event(hosts[0], 'message');
  hosts[0].send(Uint8Array.of(0));
  assert.deepEqual([...new Uint8Array((await pong)[0].data)], [0]);
  assert.deepEqual(await rooms(), names.map(name => ({name, players:2, limit:16})));
  const seen = guests.map(() => []);
  const messages = guests.map((ws,i) => {
    ws.onmessage = e => seen[i].push([...new Uint8Array(e.data)]);
    return event(ws, 'message');
  });
  hosts.forEach((ws,i) => ws.send(Uint8Array.from([1,0,1,0,2,0,0,0,0,0,i])));
  await Promise.all(messages);
  await Promise.all(Array.from({length:14}, () => connect(first, 'join')));
  await connect(first, 'join', /full/);
  assert.equal((await rooms())[0].players, 16);
  seen.forEach((packets,i) => assert.deepEqual(packets, [[1,1,1,0,2,0,0,0,0,0,i]]));
  const syn = event(guests[0], 'message');
  hosts[0].send(Uint8Array.from([2,2,0,0,0,0,1,0,0,1]));
  assert.equal(new Uint8Array((await syn)[0].data)[0], 2);
  const chunk = new Uint8Array(10 + 32768);
  chunk.set([5,2,0,0,0,0,1,0,0,1]);
  const data = event(guests[0], 'message');
  hosts[0].send(chunk);
  assert.equal((await data)[0].data.byteLength, chunk.length);
  const fin = event(guests[0], 'message');
  hosts[0].close();
  assert.deepEqual([...new Uint8Array((await fin)[0].data)], [6,1,0,0,0,0,0,0,0,0]);
  await Promise.all(clients.filter(ws => ws.readyState === 1).map(ws => {
    const done = event(ws, 'close');
    ws.close();
    return done;
  }));
  for (let n=0; n<20 && (await rooms()).length; n++) await new Promise(r => setTimeout(r, 200));
  assert.deepEqual(await rooms(), []);
  console.log('20 simultaneous rooms, isolation, unlisted names, collisions, full room and cleanup passed');
})().finally(() => { for (const ws of clients) ws.close(); });
