/* Relay for the virtual LAN (host/winsock.c); the same protocol as server/lan_relay.py, one Durable Object per room.
 *
 * Binary frames (little endian): kind u8, peer u8, sport u16, dport u16, conn u32, payload. A client sends peer = the
 * player to deliver to (0 = everyone else in the room); the relay rewrites it to the sender's id. On connect the relay
 * sends kind 0 with peer = the id assigned (1-16). */
import { DurableObject } from "cloudflare:workers";

const MAX_PLAYERS = 16;
const OFFICIAL = "F1 Challenge 24h";

// Browsers hide HTTP errors during a WebSocket upgrade. Return a close reason before the hello.
function decline(reason: string) {
  const { 0: client, 1: server } = new WebSocketPair();
  server.accept();
  server.close(4000, reason);
  return new Response(null, { status: 101, webSocket: client });
}
const MAX_FRAME = 10 + 32768; // header plus one ws_send chunk
const STATUS_TTL_MS = 20_000;
const SERVER_TTL_MS = 45_000;
const STATUS_PROBE = "\\status\\";
const STATUS_REPLY = "\\gamename\\";

const startsWith = (b: Uint8Array, s: string, at = 10) => b.length >= at + s.length && [...s].every((c, i) => b[at + i] === c.charCodeAt(0));

// A public room is a network. Only an actual game answering a status query is a race server.
function raceInfo(reply: Uint8Array) {
  const fields = new TextDecoder("windows-1252").decode(reply).split("\\");
  const data = new Map<string, string>();
  for (let i = 1; i + 1 < fields.length && fields[i] !== "player_0"; i += 2) {
    if (data.has(fields[i])) return;
    data.set(fields[i], fields[i + 1]);
  }
  const number = (key: string) => /^\d{1,5}$/.test(data.get(key) || "") ? Number(data.get(key)) : 0;
  const port = number("hostport"), players = number("numplayers"), limit = number("maxplayers");
  // The game's TCP port is the advertised UDP port plus 50.
  if (data.get("gamename") !== "f1comp" || port < 1025 || port > 65485 ||
      players < 1 || players > limit || limit > 255 || !data.has("gamemode") || !/^[01]$/.test(data.get("password") || "")) return;
  const label = (key: string) => (data.get(key) || "").replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 64);
  return { port, title: label("hostname"), circuit: label("mapname"), version: label("gamever"),
    players, limit: Math.min(limit, MAX_PLAYERS), locked: data.get("password") === "1",
    closed: data.get("gamemode") !== "openplaying" };
}

class Channel {
  constructor(readonly official: boolean) {}

  get ready() {
    return !this.official || Date.now() - (this.status.get("1:34297")?.t ?? 0) < SERVER_TTL_MS;
  }

  peers = new Map<number, WebSocket>();
  admin?: WebSocket;
  locked = false;
  queryPort = 0;
  lastProbe = 0;
  drivers = new Map<WebSocket, { id: string; name: string }>();
  streams = new Map<number, Set<number>>();
  // a game host's last \status\ answer, keyed "<host id>:<port>": a host in a background tab replies seconds late,
  // after the searching game has stopped listening, so the relay answers probes from here
  status = new Map<string, { reply: Uint8Array; t: number }>();

  races = new Map<number, { id: string; t: number; info: NonNullable<ReturnType<typeof raceInfo>> }>();

  *servers(room: string) {
    for (const [peer, { id, t, info }] of this.races) {
      if (Date.now() - t >= SERVER_TTL_MS || !this.peers.has(peer)) continue;
      const { port, ...details } = info;
      const offset = this.official ? 1 : 0;
      yield { id, room, ...details, locked: this.locked || info.locked, players: info.players - offset, limit: info.limit - offset,
        full: this.peers.size >= MAX_PLAYERS || info.players >= info.limit, dedicated: this.official, peer, port };
    }
  }

  forgetHost(pid: number) {
    if (pid === 1) this.queryPort = 0;
    this.races.delete(pid);
    for (const key of this.status.keys()) if (key.startsWith(pid + ":")) this.status.delete(key);
  }

  roomRace() {
    const races = [...this.servers("")];
    return races.find(s => !s.closed && !s.locked && !s.full) ?? races[0];
  }

  // A background tab may throttle its timer. Ask the host's GameSpy socket directly over WSS.
  probeHost() {
    const now = Date.now();
    if (!this.admin || this.admin.readyState !== 1 || !this.queryPort ||
        now - Math.max(this.lastProbe, this.races.get(1)?.t ?? 0) < 10000) return;
    this.lastProbe = now;
    const probe = new Uint8Array(10 + STATUS_PROBE.length);
    probe.set([1, 1]);
    const header = new DataView(probe.buffer);
    header.setUint16(2, 45000, true);
    header.setUint16(4, this.queryPort, true);
    probe.set(new TextEncoder().encode(STATUS_PROBE), 10);
    this.admin.send(probe);
  }

  // Only the creating socket can manage the room. A reused peer number grants no rights.
  control(ws: WebSocket, message: string) {
    const driver = this.drivers.get(ws);
    if (!driver || message.length > 64) return;
    if (message.startsWith("name ") && /^[a-zA-Z0-9 _'.\[\]-]{1,20}$/.test(message.slice(5))) {
      driver.name = message.slice(5);
      return;
    }
    if (ws !== this.admin) return;
    if (/^query \d{4,5}$/.test(message)) {
      const port = Number(message.slice(6));
      if (port >= 1025 && port <= 65535) this.queryPort = port;
      return;
    }
    if (message === "lock" || message === "unlock") this.locked = message === "lock";
    else if (message.startsWith("remove ")) {
      for (const [guest, entry] of this.drivers) {
        if (guest !== ws && entry.id === message.slice(7)) guest.close(4002, "Removed by room admin");
      }
    } else if (message !== "roster") return;
    const guests = [...this.drivers].filter(([guest]) => guest !== ws && guest.readyState === 1).map(([, entry]) => entry);
    ws.send(JSON.stringify({ locked: this.locked, guests }));
  }

  connect(empty: () => void, target = "", create = false): Response {
    if (this.locked) return decline("Room locked by the admin.");
    const race = target === "auto" ? this.roomRace() : target ? [...this.servers("")].find(s => s.id === target) : undefined;
    if (target === "auto" && !race) return decline("Waiting for the host to load a circuit. Try again shortly.");
    if (target && (!race || race.closed || race.locked || race.full))
      return decline("Server unavailable or full. Choose another race.");
    let pid = 0;
    for (let i = 1; i <= MAX_PLAYERS && !pid; i++) if (!this.peers.has(i)) pid = i;
    if (!pid) return decline("Room full. Choose another room.");
    const { 0: client, 1: server } = new WebSocketPair();
    server.accept();
    server.binaryType = "arraybuffer";
    this.peers.set(pid, server);
    if (create) this.admin = server;
    if (this.admin) this.drivers.set(server, { id: crypto.randomUUID(), name: "Driver " + pid });
    this.streams.set(pid, new Set());
    // Direct join extends the existing hello with the selected virtual peer and UDP port.
    const hello = new Uint8Array(10);
    hello[1] = pid;
    hello[5] = Number(server === this.admin);
    if (race) {
      hello[2] = race.peer;
      new DataView(hello.buffer).setUint16(3, race.port, true);
    }
    server.send(hello);
    server.addEventListener("message", (ev) => {
      const d = ev.data as unknown;
      if (d instanceof ArrayBuffer) this.onFrame(pid, server, new Uint8Array(d));
      else if (ArrayBuffer.isView(d)) this.onFrame(pid, server, new Uint8Array(d.buffer, d.byteOffset, d.byteLength));
      else if (typeof d === "string") this.control(server, d);
    });
    const leave = () => {
      if (this.peers.get(pid) !== server) return;
      this.peers.delete(pid);
      this.drivers.delete(server);
      // A closed browser cannot send its own FIN. Release streams before the virtual IP is reused.
      const fin = new Uint8Array([6, pid, 0, 0, 0, 0, 0, 0, 0, 0]);
      for (const other of this.streams.get(pid)!) {
        this.streams.get(other)?.delete(pid);
        try { this.peers.get(other)?.send(fin); } catch { /* peer is closing */ }
      }
      this.streams.delete(pid);
      if (server === this.admin || (this.official && pid === 1)) {
        for (const guest of this.peers.values()) guest.close(4001, this.official ? "Race host restarting" : "Room closed by host");
        this.peers.clear();
        this.drivers.clear();
      }
      if (!this.peers.size) empty();
      this.forgetHost(pid);
    };
    server.addEventListener("close", leave);
    server.addEventListener("error", leave);
    return new Response(null, { status: 101, webSocket: client });
  }

  onFrame(pid: number, ws: WebSocket, msg: Uint8Array) {
    if (this.peers.get(pid) !== ws) return;
    if (msg.length === 1 && msg[0] === 1) { this.forgetHost(pid); return; }
    if (msg.length === 1 && msg[0] === 0) { ws.send(msg); return; }
    if (msg.length < 10 || msg.length > MAX_FRAME || msg[0] < 1 || msg[0] > 6) return;
    const dst = msg[1];
    if (msg[0] === 2 && this.peers.has(dst)) {
      this.streams.get(pid)?.add(dst);
      this.streams.get(dst)?.add(pid);
    }
    const sport = msg[2] | (msg[3] << 8), dport = msg[4] | (msg[5] << 8);
    if (msg[0] === 1 && startsWith(msg, STATUS_REPLY)) {
      if ((this.official && pid !== 1) || (this.admin && this.admin !== ws)) return;
      const reply = msg.slice(10), t = Date.now();
      const info = raceInfo(reply);
      if (info) {
        const old = this.races.get(pid);
        const id = old && old.info.port === info.port && t - old.t < SERVER_TTL_MS ? old.id : crypto.randomUUID();
        this.races.set(pid, { id, t, info });
      }
      this.status.set(`${pid}:${sport}`, { reply, t });
    } else if (msg[0] === 1 && msg.length === 10 + STATUS_PROBE.length && startsWith(msg, STATUS_PROBE)) {
      let fresh = true, answered = false;
      for (const [k, { reply, t }] of this.status) {
        if (Date.now() - t >= SERVER_TTL_MS) { this.status.delete(k); continue; }
        const [hid, hport] = k.split(":").map(Number);
        const defaultSearch = dport === 34297 && hid === 1 && hport === this.queryPort;
        if ((!defaultSearch && hport !== dport) || !this.peers.has(hid) || (dst !== 0 && dst !== hid)) continue;
        const out = new Uint8Array(10 + reply.length);
        out.set([1, hid, msg[4], msg[5], msg[2], msg[3], 0, 0, 0, 0]);
        out.set(reply, 10);
        ws.send(out);
        answered = true;
        fresh &&= Date.now() - t < STATUS_TTL_MS;
      }
      if (answered && fresh) return;   // only bother the host when its entry has gone stale
    }
    const out = msg.slice();
    out[1] = pid;
    const targets = dst === 0 ? [...this.peers].filter(([i]) => i !== pid).map(([, w]) => w) : dst === pid ? [ws] : this.peers.has(dst) ? [this.peers.get(dst)!] : [];
    for (const w of targets) {
      try { w.send(out); } catch { /* peer is closing */ }
    }
  }
}

// Unlisted rooms retain their original IDs. Listed rooms share a directory
// object so its membership always follows the lifetime of the open sockets.
const DIRECTORY = "public-room-directory".padEnd(49, "-"); // private IDs are at most 48 characters
export class Room extends DurableObject<Env> {
  channels = new Map<string, Channel>();

  async fetch(req: Request): Promise<Response> {
    if (req.headers.get("Upgrade") !== "websocket") {
      const url = new URL(req.url);
      const servers = url.pathname === "/servers";
      const rooms = [];
      for (const [name, channel] of this.channels) {
        if (!channel.ready) continue;
        channel.probeHost();
        if (servers) {
          const before = rooms.length;
          for (const { peer, port, ...entry } of channel.servers(name)) rooms.push(entry);
          if (rooms.length === before && url.searchParams.get("waiting") === "1") {
            rooms.push({ room: name, waiting: true, locked: channel.locked, players: channel.peers.size, limit: MAX_PLAYERS });
          }
          continue;
        }
        const players = channel.peers.size;
        const entry = channel.official ? { name, players: players - 1, limit: MAX_PLAYERS - 1, dedicated: true }
          : { name, players, limit: MAX_PLAYERS };
        if (url.searchParams.get("live") === "1") {
          const race = channel.roomRace();
          const state = channel.locked ? "locked" : !race ? "waiting" : race.locked ? "locked" : race.closed ? "closed" : race.full ? "full" : "open";
          Object.assign(entry, { state });
        }
        if (channel.official) rooms.unshift(entry);
        else rooms.push(entry);
      }
      const headers = new Headers({ "Cache-Control": "no-store" });
      const origin = req.headers.get("Origin") || "";
      if (/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin)) headers.set("Access-Control-Allow-Origin", origin);
      return Response.json(rooms, { headers });
    }
    const url = new URL(req.url);
    const name = url.searchParams.get("public") === "1" ? decodeURIComponent(url.pathname.slice(1)) : "";
    const official = name === OFFICIAL;
    if (!official && name.trim().replace(/ +/g, " ").toLowerCase() === OFFICIAL.toLowerCase())
      return decline("Reserved room name. Choose another name.");
    const action = url.searchParams.get("action");
    const target = url.searchParams.get("server");
    if (target !== null && (!target || action !== "join" || (!name && target !== "auto"))) return decline("Invalid server selection.");
    if (official && action === "host" && !await tokenOk(this.env.RACE_TOKEN, req))
      return new Response("unauthorized", { status: 401 });
    let channel = this.channels.get(name);
    if (channel && (action === "create" || action === "host"))
      return decline("Name in use. Join the room or choose another name.");
    if ((action === "join" || (official && action !== "host")) && !channel?.ready)
      return decline("Room unavailable. Refresh the list or create a new room.");
    if (!channel) {
      if (!official && this.channels.size >= 256 + Number(this.channels.has(OFFICIAL))) return decline("Public directory full. Try an unlisted room.");
      channel = new Channel(official);
      this.channels.set(name, channel);
    }
    return channel.connect(() => this.channels.delete(name), target ?? "", action === "create");
  }
}

interface Env {
  ROOM: DurableObjectNamespace<Room>;
  RACE_TOKEN?: string;     // private credential of the always-on host
  GAME?: R2Bucket;          // the owner's own copy of the game (cloud/upload_game.py), never public
  GAME_TOKEN?: string;     // secret: Authorization: Bearer <token> unlocks /game/*
}

const originOk = (o: string) => /^https:\/\/f1challenge\.[a-z0-9-]+\.workers\.dev$/.test(o) || o === "http://localhost:8007";

async function tokenOk(token: string | undefined, req: Request): Promise<boolean> {
  const given = (req.headers.get("Authorization") || "").replace(/^Bearer /, "");
  if (!token || !given) return false;
  const sha = async (t: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)));
  const [a, b] = await Promise.all([sha(given), sha(token)]);
  const subtle = crypto.subtle as any;
  return subtle.timingSafeEqual ? subtle.timingSafeEqual(a, b) : a.every((x: number, i: number) => x === b[i]);
}

async function game(req: Request, env: Env): Promise<Response> {
  const origin = req.headers.get("Origin") || "";
  const cors: Record<string, string> = originOk(origin) ? { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Headers": "Authorization", Vary: "Origin" } : {};
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (!env.GAME || !env.GAME_TOKEN) return new Response("not enabled", { status: 503, headers: cors });
  if (!(await tokenOk(env.GAME_TOKEN, req))) return new Response("unauthorized", { status: 401, headers: cors });
  const key = decodeURIComponent(new URL(req.url).pathname.slice("/game/".length));
  const obj = key ? await env.GAME.get(key) : null;
  if (!obj) return new Response("not found", { status: 404, headers: cors });
  return new Response(obj.body, { headers: { ...cors, "Content-Length": String(obj.size), "Cache-Control": "private, no-store", "Content-Type": key.endsWith(".json") ? "application/json" : "application/octet-stream" } });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/game/")) return game(req, env);
    const socket = req.headers.get("Upgrade") === "websocket";
    const list = !socket && req.method === "GET" && (url.pathname === "/rooms" || url.pathname === "/servers");
    if (!socket && !list) return new Response("F1 Challenge LAN relay. Connect with a WebSocket to /<room>.\n");
    let name;
    try { name = decodeURIComponent(url.pathname.slice(1)); }
    catch { return new Response("invalid room", { status: 400 }); }
    const listed = socket && url.searchParams.get("public") === "1";
    if (listed && !/^[a-zA-Z0-9][a-zA-Z0-9 _-]{0,23}$/.test(name)) return new Response("invalid room", { status: 400 });
    const id = list || listed ? DIRECTORY : name.slice(0, 48) || "lobby";
    return env.ROOM.get(env.ROOM.idFromName(id)).fetch(req);
  },
};
