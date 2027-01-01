// node tests/public_rooms.cjs [https://example.pages.dev/relay]
const assert = require('node:assert/strict');
const { once } = require('node:events');
const base = process.argv[2] || 'http://127.0.0.1:18991';
const prefix = 'Check-' + Date.now().toString(36) + '-';
const clients = [];
const event = (ws, type) => once(ws, type, {signal: AbortSignal.timeout(10000)});
async function connect(name, action, reason, listed = true, server) {
  const query = new URLSearchParams({public:Number(listed), action});
  if (server !== undefined) query.set('server', server);
  const path = '/' + encodeURIComponent(name) + '?' + query;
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
  ws.hello = Buffer.from(hello.data);
  assert.equal(ws.hello[0], 0);
  return ws;
}
async function servers() {
  const response = await fetch(base + '/servers');
  assert.equal(response.status, 200);
  return (await response.json()).filter(s => s.room.startsWith(prefix));
}
async function advertise(ws, {port=35123, players=2, password=0, mode='openplaying'} = {}) {
  const packet = Buffer.alloc(10);
  packet[0] = 1;
  packet[1] = ws.hello[1];
  packet.writeUInt16LE(34297, 2);
  packet.writeUInt16LE(45000, 4);
  const echo = event(ws, 'message');
  const status = '\\gamename\\f1comp\\gamever\\1.026\\hostname\\Test race\\hostport\\' + port +
    '\\mapname\\Monza\\numplayers\\' + players + '\\maxplayers\\8\\gamemode\\' + mode + '\\password\\' + password;
  ws.send(Buffer.concat([packet, Buffer.from(status)]));
  await echo;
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
    const server = (await (await fetch(base + '/servers')).json()).find(s => s.dedicated);
    assert.equal(server.room, race.name);
    assert.equal(server.limit, 15);
    const driver = await connect(race.name, 'join', null, true, server.id);
    assert.equal(driver.hello[2], 1);
    assert.equal(driver.hello.readUInt16LE(3), 34397);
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
  const unlisted = await connect(first, 'create', null, false);
  await advertise(unlisted);
  await connect(first, 'create', /in use/, false);
  const privateDriver = await connect(first, 'join', null, false, 'auto');
  assert.equal(privateDriver.hello[2], 1);
  assert.equal(privateDriver.hello.readUInt16LE(3), 35123);
  assert.deepEqual(await rooms(), []);
  await connect(first, 'join', /unavailable/);
  // The second channel is a legacy LAN without an explicit room creator.
  const hosts = await Promise.all(names.map((name,i) => connect(name, i === 1 ? '' : 'create')));
  await connect(first, 'create', /in use/);
  const guests = await Promise.all(names.map(name => connect(name, 'join')));
  const pong = event(hosts[0], 'message');
  hosts[0].send(Uint8Array.of(0));
  assert.deepEqual([...new Uint8Array((await pong)[0].data)], [0]);
  assert.deepEqual(await rooms(), names.map(name => ({name, players:2, limit:16})));
  assert.deepEqual(await servers(), []);
  const waiting = (await (await fetch(base + '/servers?waiting=1')).json()).filter(s => s.room.startsWith(prefix));
  assert.equal(waiting.length, 20);
  assert(waiting.every(s => s.waiting && !s.id));
  // A host with a throttled tab and non-default GameSpy port can be queried by the relay.
  hosts[3].send('query 34301');
  const sync = event(hosts[3], 'message');
  hosts[3].send(Uint8Array.of(0));
  await sync;
  const probe = event(hosts[3], 'message');
  await servers();
  const frame = Buffer.from((await probe)[0].data);
  assert.equal(frame.readUInt16LE(4), 34301);
  assert.equal(frame.subarray(10).toString(), '\\status\\');
  const host = guests[1], room = names[1];
  const roomState = async () => (await (await fetch(base + '/rooms?live=1')).json()).find(r => r.name === room).state;
  assert.equal(await roomState(), 'waiting');
  await connect(room, 'join', /Waiting/, true, 'auto');
  await advertise(host, {port:99999});
  assert.deepEqual(await servers(), []);
  await Promise.all(hosts.map((ws,i) => advertise(i === 1 ? host : ws)));
  const races = await servers();
  assert.equal(races.length, 20);
  const race = races.find(s => s.room === room);
  assert.deepEqual(race, {id:race.id, room, title:'Test race', circuit:'Monza', version:'1.026',
    players:2, limit:8, locked:false, closed:false, full:false, dedicated:false});
  const join = reason => connect(room, 'join', reason, true, race.id);
  const driver = await join();
  assert.equal(await roomState(), 'open');
  const byName = await connect(room, 'join', null, true, 'auto');
  assert.equal(byName.hello[2], 2);
  assert.equal(byName.hello.readUInt16LE(3), 35123);
  assert.equal(driver.hello[2], 2);
  assert.equal(driver.hello.readUInt16LE(3), 35123);
  await connect(first, 'join', /unavailable/, true, race.id);
  for (const state of [{password:1}, {players:8}, {mode:'closedplaying'}]) {
    await advertise(host, state);
    await join(/unavailable/);
    await connect(room, 'join', /unavailable/, true, 'auto');
  }
  host.send(Uint8Array.of(1));
  await join(/unavailable/);
  assert.equal((await servers()).length, 19);
  await advertise(host);
  await join(/unavailable/);
  console.log('Public race listing, direct targets, room isolation, locked, full, closed and withdrawn servers passed');
  const admin = hosts[2], guest = guests[2];
  assert.equal(admin.hello[5], 1);
  assert.equal(guest.hello[5], 0);
  const control = async command => {
    const reply = event(admin, 'message');
    admin.send(command);
    return JSON.parse((await reply)[0].data);
  };
  guest.send('lock');
  guest.send('name Visitor');
  const ack = event(guest, 'message');
  guest.send(Uint8Array.of(0));
  await ack;
  const roster = await control('roster');
  assert.equal(roster.locked, false);
  assert.equal(roster.guests[0].name, 'Visitor');
  assert.equal((await control('lock')).locked, true);
  await connect(names[2], 'join', /locked/);
  assert.equal((await control('unlock')).locked, false);
  const removed = event(guest, 'close');
  const remove = 'remove ' + roster.guests[0].id;
  await control(remove);
  assert.equal((await removed)[0].code, 4002);
  const replacement = guests[2] = await connect(names[2], 'join', null, true, 'auto');
  assert.equal(replacement.hello[5], 0);
  assert.equal((await control(remove)).guests.length, 1);
  console.log('Creator-only moderation, lock, remove and stale driver protection passed');
  const seen = guests.map(() => []);
  const messages = guests.map((ws,i) => {
    ws.onmessage = e => seen[i].push([...new Uint8Array(e.data)]);
    return event(ws, 'message');
  });
  hosts.forEach((ws,i) => ws.send(Uint8Array.from([1,0,1,0,2,0,0,0,0,0,i])));
  await Promise.all(messages);
  await Promise.all(Array.from({length:14}, () => connect(first, 'join')));
  await connect(first, 'join', /full/);
  assert((await servers()).find(s => s.room === first).full);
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
  const ended = event(guests[0], 'close');
  hosts[0].close();
  assert.deepEqual([...new Uint8Array((await fin)[0].data)], [6,1,0,0,0,0,0,0,0,0]);
  assert.equal((await ended)[0].code, 4001);
  await Promise.all(clients.filter(ws => ws.readyState === 1).map(ws => {
    const done = event(ws, 'close');
    ws.close();
    return done;
  }));
  for (let n=0; n<20 && (await rooms()).length; n++) await new Promise(r => setTimeout(r, 200));
  assert.deepEqual(await rooms(), []);
  assert.deepEqual(await servers(), []);
  console.log('20 simultaneous rooms, isolation, unlisted names, collisions, full room and cleanup passed');
})().finally(() => { for (const ws of clients) ws.close(); });
