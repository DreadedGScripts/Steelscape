// SteelScape server — built for Render free web services.
// Binds process.env.PORT (Render sets it). GET / serves the standalone
// game client from public/ (so https://steelscape.onrender.com IS the
// game), health JSON at GET /health and /healthz, WebSocket upgrade on
// the same port. Protocol is JSON messages; see README.md.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS_PER_ROOM = 100;
const MAX_MESSAGE_BYTES = 16 * 1024;
const STATE_FILE = path.join(__dirname, 'data', 'state.json');

// ---------- persistence (market listings + clans + player saves) ----------
// Preferred: Neon free Postgres via DATABASE_URL env var (see README).
// Tables are auto-created on boot; listings/clans are loaded into memory
// and written through to Postgres on every change, so they survive
// Render redeploys/spin-downs (Render's own disk is ephemeral).
// Fallback: if DATABASE_URL is unset OR unreachable, the server still
// boots on in-memory + data/state.json so local dev/tests keep working.
// The fallback is NOT durable on Render free — set DATABASE_URL there.
let listings = new Map(); // id -> {id, sellerId, sellerName, item, qty, price, createdAt}
let clans = new Map();    // name(lower) -> {name, leader, members:Set of names}
let playerSaves = new Map(); // name(lower) -> {name, data, updatedAt} (fallback mode only)
let db = null;            // pg Pool when Neon is connected
let dbMode = 'file';      // 'neon' | 'file' | 'fallback' (URL set but failed)

function loadFileState() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    for (const l of raw.listings || []) listings.set(l.id, l);
    for (const c of raw.clans || []) clans.set(c.name.toLowerCase(), { name: c.name, leader: c.leader, members: new Set(c.members) });
    for (const s of raw.playerSaves || []) playerSaves.set(s.name.toLowerCase(), s);
    console.log(`Loaded file state: ${listings.size} listings, ${clans.size} clans, ${playerSaves.size} saves`);
  } catch { /* first boot */ }
}
let saveTimer = null;
function saveState() { // file fallback only; no-op when Neon is live
  if (db) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
      fs.writeFileSync(STATE_FILE, JSON.stringify({
        listings: [...listings.values()],
        clans: [...clans.values()].map(c => ({ name: c.name, leader: c.leader, members: [...c.members] })),
        playerSaves: [...playerSaves.values()],
      }, null, 2));
    } catch (e) { console.error('state save failed:', e.message); }
  }, 500);
}

// fire-and-forget Postgres writes; a DB hiccup logs but never crashes play
function dbWrite(label, sql, params) {
  if (!db) return;
  db.query(sql, params).catch(e => console.error(`db ${label} failed:`, e.message));
}
const persistListing = l => dbWrite('listing upsert',
  `INSERT INTO market_listings (id, seller_id, seller_name, item, qty, price, created_at)
   VALUES ($1,$2,$3,$4,$5,$6,to_timestamp($7/1000.0))
   ON CONFLICT (id) DO UPDATE SET qty=EXCLUDED.qty, price=EXCLUDED.price`,
  [l.id, l.sellerId, l.sellerName, l.item, l.qty, l.price, l.createdAt]);
const deleteListing = id => dbWrite('listing delete', 'DELETE FROM market_listings WHERE id=$1', [id]);
const persistClan = c => dbWrite('clan upsert',
  `INSERT INTO clans (name, leader, members, updated_at) VALUES ($1,$2,$3::jsonb,now())
   ON CONFLICT (name) DO UPDATE SET leader=EXCLUDED.leader, members=EXCLUDED.members, updated_at=now()`,
  [c.name, c.leader, JSON.stringify([...c.members])]);

async function initDb() {
  const url = process.env.DATABASE_URL;
  if (!url) { console.log('DATABASE_URL not set — using in-memory/file state (not durable on Render).'); loadFileState(); return; }
  try {
    const { Pool } = require('pg');
    // Neon requires SSL. Only skip it for a local Postgres or explicit opt-out.
    const noSsl = /@(localhost|127\.0\.0\.1)[:/]/.test(url) || /sslmode=disable/.test(url);
    db = new Pool({
      connectionString: url,
      ssl: noSsl ? false : { rejectUnauthorized: false },
      max: 5, // Neon free tier: keep the pool small
      connectionTimeoutMillis: 8000,
      idleTimeoutMillis: 30000,
    });
    db.on('error', e => console.error('db pool error:', e.message));
    await db.query(`
      CREATE TABLE IF NOT EXISTS market_listings (
        id TEXT PRIMARY KEY, seller_id TEXT, seller_name TEXT, item TEXT,
        qty BIGINT, price BIGINT, created_at TIMESTAMPTZ DEFAULT now());
      CREATE TABLE IF NOT EXISTS clans (
        name TEXT PRIMARY KEY, leader TEXT, members JSONB DEFAULT '[]'::jsonb,
        updated_at TIMESTAMPTZ DEFAULT now());
      CREATE TABLE IF NOT EXISTS player_saves (
        name TEXT PRIMARY KEY, data JSONB, updated_at TIMESTAMPTZ DEFAULT now());`);
    const l = await db.query('SELECT * FROM market_listings ORDER BY created_at');
    for (const r of l.rows) listings.set(r.id, {
      id: r.id, sellerId: r.seller_id, sellerName: r.seller_name, item: r.item,
      qty: Number(r.qty), price: Number(r.price),
      createdAt: r.created_at ? new Date(r.created_at).getTime() : Date.now(),
    });
    const c = await db.query('SELECT * FROM clans');
    for (const r of c.rows) clans.set(r.name.toLowerCase(), { name: r.name, leader: r.leader, members: new Set(r.members || []) });
    dbMode = 'neon';
    console.log(`Neon Postgres connected: ${listings.size} listings, ${clans.size} clans loaded`);
  } catch (e) {
    // Clear error + graceful fallback: game stays up, data is just not durable.
    console.error('DATABASE_URL set but Neon connection FAILED — falling back to in-memory/file state.');
    console.error('Check the connection string in Render > Environment (never share it). Error:', e.message);
    if (db) { try { await db.end(); } catch {} db = null; }
    dbMode = 'fallback';
    loadFileState();
  }
}

// ---------- helpers ----------
const clean = (s, max) => String(s ?? '').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, max);
const num = (v, lo, hi) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : 0; };
const int = (v, lo, hi) => Math.round(num(v, lo, hi));

const rooms = new Map(); // roomName -> Map(id -> player)
function room(name) { if (!rooms.has(name)) rooms.set(name, new Map()); return rooms.get(name); }
function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }
function broadcast(roomName, obj, exceptId) {
  for (const p of room(roomName).values()) if (p.id !== exceptId) send(p.ws, obj);
}
function publicPlayer(p) {
  return { id: p.id, name: p.name, clan: p.clan || null, x: p.x, y: p.y, z: p.z, facing: p.facing, hp: p.hp, maxHp: p.maxHp, level: p.level, gear: p.gear || null };
}

// simple per-connection rate limiter: buckets of timestamps
function rateOk(p, bucket, limit, windowMs) {
  const now = Date.now();
  const arr = (p.rates[bucket] ||= []).filter(t => now - t < windowMs);
  if (arr.length >= limit) { p.rates[bucket] = arr; return false; }
  arr.push(now); p.rates[bucket] = arr; return true;
}

// ---------- HTTP (game client at /, health at /health + /healthz) ----------
const PUBLIC_DIR = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2', '.map': 'application/json',
};
const staticCache = new Map(); // file -> {mtimeMs, body, gz, etag}
function serveStatic(req, res, urlPath) {
  let rel;
  try { rel = decodeURIComponent(urlPath); } catch { res.writeHead(400); return res.end('bad request'), true; }
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); res.end('forbidden'); return true; }
  let stat;
  try { stat = fs.statSync(file); } catch { return false; } // not a file: caller 404s
  if (!stat.isFile()) return false;
  let entry = staticCache.get(file);
  if (!entry || entry.mtimeMs !== stat.mtimeMs) {
    const body = fs.readFileSync(file);
    entry = {
      mtimeMs: stat.mtimeMs, body,
      gz: body.length > 1024 ? zlib.gzipSync(body, { level: 9 }) : null,
      etag: '"' + crypto.createHash('sha1').update(body).digest('hex').slice(0, 16) + '"',
    };
    staticCache.set(file, entry);
  }
  const headers = {
    'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
    // Filenames are stable across deploys, so revalidate every load
    // (ETag makes unchanged files a cheap 304) — updates just appear.
    'Cache-Control': 'no-cache',
    ETag: entry.etag,
    'X-Content-Type-Options': 'nosniff',
  };
  if (req.headers['if-none-match'] === entry.etag) { res.writeHead(304, headers); res.end(); return true; }
  const useGz = entry.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  const payload = useGz ? entry.gz : entry.body;
  if (useGz) { headers['Content-Encoding'] = 'gzip'; headers.Vary = 'Accept-Encoding'; }
  headers['Content-Length'] = payload.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : payload);
  return true;
}
function healthJson(res) {
  let players = 0; for (const r of rooms.values()) players += r.size;
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ ok: true, game: 'SteelScape', players, rooms: rooms.size, listings: listings.size, clans: clans.size, db: dbMode, uptimeSec: Math.round(process.uptime()) }));
}
const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end('method not allowed'); }
  if (urlPath === '/health' || urlPath === '/healthz') return healthJson(res);
  if (serveStatic(req, res, urlPath)) return;
  // No public/ client deployed yet: keep the old behaviour at / so the
  // service still answers health-style instead of erroring.
  if (urlPath === '/') return healthJson(res);
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

// ---------- WebSocket ----------
const wss = new WebSocketServer({ server, maxPayload: MAX_MESSAGE_BYTES });

wss.on('connection', (ws) => {
  const player = {
    id: crypto.randomUUID(), ws, name: null, room: null, clan: null,
    x: 0, y: 0, z: 0, facing: 0, hp: 100, maxHp: 100, level: 1, gear: null, rates: {},
  };
  send(ws, { type: 'hello', id: player.id, protocol: 1, hint: 'send {type:"join",name:"YourName",room:"world-1"}' });

  ws.on('message', async (data) => {
    let msg; try { msg = JSON.parse(data.toString()); } catch { return send(ws, { type: 'error', error: 'bad json' }); }
    if (!msg || typeof msg.type !== 'string') return send(ws, { type: 'error', error: 'missing type' });
    if (!rateOk(player, 'all', 120, 1000)) return send(ws, { type: 'error', error: 'rate limited' });

    // ---- join ----
    if (msg.type === 'join') {
      if (player.name) return send(ws, { type: 'error', error: 'already joined' });
      player.name = clean(msg.name, 24) || 'Soldier';
      player.room = clean(msg.room, 32) || 'world-1';
      const r = room(player.room);
      if (r.size >= MAX_PLAYERS_PER_ROOM) return send(ws, { type: 'error', error: 'room full' });
      if (msg.state) applyState(player, msg.state);
      r.set(player.id, player);
      send(ws, { type: 'welcome', id: player.id, room: player.room, players: [...r.values()].map(publicPlayer), listings: [...listings.values()] });
      broadcast(player.room, { type: 'presence', event: 'join', player: publicPlayer(player) }, player.id);
      return;
    }
    if (!player.name) return send(ws, { type: 'error', error: 'join first' });

    switch (msg.type) {
      case 'ping': return send(ws, { type: 'pong', t: msg.t || null });

      case 'move': case 'state': {
        if (!rateOk(player, 'move', 30, 1000)) return;
        applyState(player, msg);
        return broadcast(player.room, { type: 'state', player: publicPlayer(player) }, player.id);
      }

      case 'chat': {
        if (!rateOk(player, 'chat', 6, 5000)) return send(ws, { type: 'error', error: 'chat rate limited' });
        const text = clean(msg.text, 240); if (!text) return;
        const channel = ['world', 'clan', 'trade'].includes(msg.channel) ? msg.channel : 'world';
        const out = { type: 'chat', channel, from: player.name, fromId: player.id, clan: player.clan, text, at: Date.now() };
        if (channel === 'clan') {
          if (!player.clan) return send(ws, { type: 'error', error: 'not in a clan' });
          for (const p of room(player.room).values()) if (p.clan === player.clan) send(p.ws, out);
        } else broadcast(player.room, out); // includes sender (echo confirms delivery)
        return;
      }

      // ---- trade: relayed to one target player; server does NOT move items.
      // The game client must verify both sides confirmed before swapping.
      case 'trade': {
        if (!rateOk(player, 'trade', 10, 5000)) return send(ws, { type: 'error', error: 'trade rate limited' });
        const target = room(player.room).get(String(msg.to || ''));
        if (!target) return send(ws, { type: 'error', error: 'trade target not online' });
        const action = ['request', 'offer', 'accept', 'decline', 'cancel', 'confirm'].includes(msg.action) ? msg.action : null;
        if (!action) return send(ws, { type: 'error', error: 'bad trade action' });
        const items = Array.isArray(msg.items) ? msg.items.slice(0, 28).map(i => ({ item: clean(i.item, 48), qty: int(i.qty, 1, 1e9) })) : [];
        return send(target.ws, { type: 'trade', action, from: player.name, fromId: player.id, items, credits: int(msg.credits, 0, 1e12) });
      }

      // ---- market exchange scaffolding ----
      case 'market': {
        if (!rateOk(player, 'market', 10, 5000)) return send(ws, { type: 'error', error: 'market rate limited' });
        if (msg.action === 'list') {
          const item = clean(msg.item, 48); if (!item) return send(ws, { type: 'error', error: 'bad item' });
          const listing = { id: crypto.randomUUID(), sellerId: player.id, sellerName: player.name, item, qty: int(msg.qty, 1, 1e9), price: int(msg.price, 1, 1e12), createdAt: Date.now() };
          listings.set(listing.id, listing); persistListing(listing); saveState();
          broadcast(player.room, { type: 'market', event: 'listed', listing });
          return send(ws, { type: 'market', event: 'listed', listing, yours: true });
        }
        if (msg.action === 'cancel') {
          const l = listings.get(String(msg.id || ''));
          if (!l || l.sellerId !== player.id) return send(ws, { type: 'error', error: 'not your listing' });
          listings.delete(l.id); deleteListing(l.id); saveState();
          return broadcast(player.room, { type: 'market', event: 'cancelled', id: l.id });
        }
        if (msg.action === 'buy') {
          const l = listings.get(String(msg.id || ''));
          if (!l) return send(ws, { type: 'error', error: 'listing gone' });
          if (l.sellerId === player.id) return send(ws, { type: 'error', error: 'cannot buy your own listing' });
          listings.delete(l.id); deleteListing(l.id); saveState();
          broadcast(player.room, { type: 'market', event: 'sold', id: l.id, buyer: player.name });
          const seller = room(player.room).get(l.sellerId);
          if (seller) send(seller.ws, { type: 'market', event: 'your-sale', listing: l, buyer: player.name, buyerId: player.id });
          return send(ws, { type: 'market', event: 'bought', listing: l });
        }
        if (msg.action === 'search') return send(ws, { type: 'market', event: 'listings', listings: [...listings.values()] });
        return send(ws, { type: 'error', error: 'bad market action' });
      }

      // ---- clans ----
      case 'clan': {
        if (!rateOk(player, 'clan', 10, 5000)) return send(ws, { type: 'error', error: 'clan rate limited' });
        const name = clean(msg.name, 32);
        if (msg.action === 'create') {
          if (!name) return send(ws, { type: 'error', error: 'bad clan name' });
          if (clans.has(name.toLowerCase())) return send(ws, { type: 'error', error: 'clan exists' });
          const clan = { name, leader: player.name, members: new Set([player.name]) };
          clans.set(name.toLowerCase(), clan);
          player.clan = name; persistClan(clan); saveState();
          return send(ws, { type: 'clan', event: 'created', clan: name });
        }
        if (msg.action === 'join') {
          const c = clans.get(name.toLowerCase());
          if (!c) return send(ws, { type: 'error', error: 'no such clan' });
          c.members.add(player.name); player.clan = c.name; persistClan(c); saveState();
          broadcast(player.room, { type: 'presence', event: 'update', player: publicPlayer(player) });
          return send(ws, { type: 'clan', event: 'joined', clan: c.name, members: [...c.members] });
        }
        if (msg.action === 'leave') {
          const c = player.clan && clans.get(player.clan.toLowerCase());
          if (c) { c.members.delete(player.name); persistClan(c); saveState(); }
          player.clan = null;
          broadcast(player.room, { type: 'presence', event: 'update', player: publicPlayer(player) });
          return send(ws, { type: 'clan', event: 'left' });
        }
        if (msg.action === 'list') return send(ws, { type: 'clan', event: 'list', clans: [...clans.values()].map(c => ({ name: c.name, leader: c.leader, members: c.members.size })) });
        return send(ws, { type: 'error', error: 'bad clan action' });
      }

      // ---- player save (keyed by character name; no password yet — see README) ----
      case 'save': {
        if (!rateOk(player, 'save', 6, 10000)) return send(ws, { type: 'error', error: 'save rate limited' });
        if (!msg.data || typeof msg.data !== 'object' || Array.isArray(msg.data))
          return send(ws, { type: 'error', error: 'save data must be an object' });
        if (db) {
          try {
            await db.query(
              `INSERT INTO player_saves (name, data, updated_at) VALUES ($1,$2::jsonb,now())
               ON CONFLICT (name) DO UPDATE SET data=EXCLUDED.data, updated_at=now()`,
              [player.name, JSON.stringify(msg.data)]);
          } catch (e) { console.error('db save failed:', e.message); return send(ws, { type: 'error', error: 'save failed' }); }
        } else {
          playerSaves.set(player.name.toLowerCase(), { name: player.name, data: msg.data, updatedAt: Date.now() });
          saveState();
        }
        return send(ws, { type: 'saved', at: Date.now(), db: dbMode });
      }
      case 'load': {
        if (!rateOk(player, 'save', 6, 10000)) return send(ws, { type: 'error', error: 'load rate limited' });
        if (db) {
          try {
            const r = await db.query('SELECT data, updated_at FROM player_saves WHERE name=$1', [player.name]);
            return send(ws, { type: 'save-data', data: r.rows[0]?.data ?? null, updatedAt: r.rows[0]?.updated_at ?? null });
          } catch (e) { console.error('db load failed:', e.message); return send(ws, { type: 'error', error: 'load failed' }); }
        }
        const s = playerSaves.get(player.name.toLowerCase());
        return send(ws, { type: 'save-data', data: s?.data ?? null, updatedAt: s?.updatedAt ?? null });
      }

      default: return send(ws, { type: 'error', error: 'unknown type: ' + clean(msg.type, 32) });
    }
  });

  ws.on('close', () => {
    if (player.room && player.name) {
      room(player.room).delete(player.id);
      broadcast(player.room, { type: 'presence', event: 'leave', id: player.id, name: player.name });
    }
  });
  ws.on('error', () => {});
});

function applyState(p, s) {
  if (!s || typeof s !== 'object') return;
  if ('x' in s) p.x = num(s.x, -1000, 2000);
  if ('y' in s) p.y = num(s.y, -1000, 2000);
  if ('z' in s) p.z = num(s.z, -100, 500);
  if ('facing' in s) p.facing = num(s.facing, -Math.PI * 2, Math.PI * 2);
  if ('hp' in s) p.hp = int(s.hp, 0, 100000);
  if ('maxHp' in s) p.maxHp = int(s.maxHp, 1, 100000);
  if ('level' in s) p.level = int(s.level, 1, 10000);
  if ('gear' in s && s.gear && typeof s.gear === 'object') {
    p.gear = {};
    for (const [k, v] of Object.entries(s.gear).slice(0, 16)) p.gear[clean(k, 24)] = clean(v, 48);
  }
}

// keep idle connections alive through proxies
setInterval(() => { for (const ws of wss.clients) if (ws.readyState === 1) ws.ping(); }, 30000).unref();

initDb().then(() =>
  server.listen(PORT, () => console.log(`SteelScape server listening on port ${PORT} (game: GET /, health: GET /health, db: ${dbMode})`)));
