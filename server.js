// SteelScape server — built for Render free web services.
// Binds process.env.PORT (Render sets it). GET / serves the game from
// the single self-contained ./index.html next to this file (so
// https://steelscape.onrender.com IS the game — no public/ folder to
// upload), health JSON at GET /health and /healthz, WebSocket upgrade on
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
const STATE_FILE = process.env.STEELSCAPE_STATE_FILE || path.join(__dirname, 'data', 'state.json');
const ADMIN_CALLSIGNS = new Set(String(process.env.ADMIN_CALLSIGNS || 'drahmah').split(',').map(x => x.trim().toLowerCase()).filter(Boolean));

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
let accounts = new Map();    // name(lower) -> {name, passHash, recoveryHash, createdAt, updatedAt}
let friendLists = new Map(); // name(lower) -> {name, friends:[display], requests:[display]}
let authSecret = process.env.AUTH_SECRET || null; // else generated + persisted (server_meta / state file)
let db = null;            // pg Pool when Neon is connected
let dbMode = 'file';      // 'neon' | 'file' | 'fallback' (URL set but failed)

function loadFileState() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    for (const l of raw.listings || []) listings.set(l.id, l);
    for (const c of raw.clans || []) clans.set(c.name.toLowerCase(), { name: c.name, leader: c.leader, members: new Set(c.members) });
    for (const s of raw.playerSaves || []) playerSaves.set(s.name.toLowerCase(), s);
    for (const a of raw.accounts || []) accounts.set(a.name.toLowerCase(), a);
    for (const f of raw.friendLists || []) friendLists.set(f.name.toLowerCase(), f);
    if (!authSecret && raw.authSecret) authSecret = raw.authSecret;
    console.log(`Loaded file state: ${listings.size} listings, ${clans.size} clans, ${playerSaves.size} saves, ${accounts.size} accounts`);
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
        accounts: [...accounts.values()],
        friendLists: [...friendLists.values()],
        authSecret,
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

const persistAccount = a => dbWrite('account upsert',
  `INSERT INTO accounts (name_key, display_name, pass_hash, recovery_hash, created_at, updated_at)
   VALUES ($1,$2,$3,$4,to_timestamp($5/1000.0),to_timestamp($6/1000.0))
   ON CONFLICT (name_key) DO UPDATE SET display_name=EXCLUDED.display_name, pass_hash=EXCLUDED.pass_hash,
     recovery_hash=EXCLUDED.recovery_hash, updated_at=EXCLUDED.updated_at`,
  [a.name.toLowerCase(), a.name, a.passHash, a.recoveryHash, a.createdAt, a.updatedAt]);
const persistFriends = f => dbWrite('friends upsert',
  `INSERT INTO friend_lists (name_key, display_name, friends, requests, updated_at)
   VALUES ($1,$2,$3::jsonb,$4::jsonb,now())
   ON CONFLICT (name_key) DO UPDATE SET display_name=EXCLUDED.display_name, friends=EXCLUDED.friends,
     requests=EXCLUDED.requests, updated_at=now()`,
  [f.name.toLowerCase(), f.name, JSON.stringify(f.friends), JSON.stringify(f.requests)]);

async function initDb() {
  const url = process.env.DATABASE_URL;
  if (!url) { console.log('DATABASE_URL not set — using in-memory/file state (not durable on Render).'); loadFileState(); ensureSecret(); return; }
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
        name TEXT PRIMARY KEY, data JSONB, updated_at TIMESTAMPTZ DEFAULT now());
      CREATE TABLE IF NOT EXISTS accounts (
        name_key TEXT PRIMARY KEY, display_name TEXT, pass_hash TEXT, recovery_hash TEXT,
        created_at TIMESTAMPTZ DEFAULT now(), updated_at TIMESTAMPTZ DEFAULT now());
      CREATE TABLE IF NOT EXISTS friend_lists (
        name_key TEXT PRIMARY KEY, display_name TEXT, friends JSONB DEFAULT '[]'::jsonb,
        requests JSONB DEFAULT '[]'::jsonb, updated_at TIMESTAMPTZ DEFAULT now());
      CREATE TABLE IF NOT EXISTS server_meta (key TEXT PRIMARY KEY, value TEXT);`);
    const l = await db.query('SELECT * FROM market_listings ORDER BY created_at');
    for (const r of l.rows) listings.set(r.id, {
      id: r.id, sellerId: r.seller_id, sellerName: r.seller_name, item: r.item,
      qty: Number(r.qty), price: Number(r.price),
      createdAt: r.created_at ? new Date(r.created_at).getTime() : Date.now(),
    });
    const c = await db.query('SELECT * FROM clans');
    for (const r of c.rows) clans.set(r.name.toLowerCase(), { name: r.name, leader: r.leader, members: new Set(r.members || []) });
    const a = await db.query('SELECT * FROM accounts');
    for (const r of a.rows) accounts.set(r.name_key, {
      name: r.display_name, passHash: r.pass_hash, recoveryHash: r.recovery_hash,
      createdAt: r.created_at ? new Date(r.created_at).getTime() : Date.now(),
      updatedAt: r.updated_at ? new Date(r.updated_at).getTime() : Date.now(),
    });
    const f = await db.query('SELECT * FROM friend_lists');
    for (const r of f.rows) friendLists.set(r.name_key, { name: r.display_name, friends: r.friends || [], requests: r.requests || [] });
    if (!authSecret) {
      const m = await db.query("SELECT value FROM server_meta WHERE key='auth_secret'");
      if (m.rows[0]?.value) authSecret = m.rows[0].value;
      else {
        authSecret = crypto.randomBytes(32).toString('hex');
        await db.query("INSERT INTO server_meta (key, value) VALUES ('auth_secret',$1) ON CONFLICT (key) DO NOTHING", [authSecret]);
        const m2 = await db.query("SELECT value FROM server_meta WHERE key='auth_secret'");
        if (m2.rows[0]?.value) authSecret = m2.rows[0].value;
      }
    }
    dbMode = 'neon';
    console.log(`Neon Postgres connected: ${listings.size} listings, ${clans.size} clans, ${accounts.size} accounts loaded`);
  } catch (e) {
    // Clear error + graceful fallback: game stays up, data is just not durable.
    console.error('DATABASE_URL set but Neon connection FAILED — falling back to in-memory/file state.');
    console.error('Check the connection string in Render > Environment (never share it). Error:', e.message);
    if (db) { try { await db.end(); } catch {} db = null; }
    dbMode = 'fallback';
    loadFileState(); ensureSecret();
  }
}

// ---------- accounts: password + recovery code (hashes only, ever) ----------
const { promisify } = require('util');
const scryptAsync = promisify(crypto.scrypt);
function ensureSecret() {
  if (!authSecret) { authSecret = crypto.randomBytes(32).toString('hex'); saveState(); }
}
async function hashSecret(secret) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = await scryptAsync(String(secret), salt, 64);
  return `${salt}:${hash.toString('hex')}`;
}
async function verifySecret(secret, stored) {
  if (!stored || !String(stored).includes(':')) return false;
  const [salt, hex] = String(stored).split(':');
  const hash = await scryptAsync(String(secret), salt, 64);
  const want = Buffer.from(hex, 'hex');
  return want.length === hash.length && crypto.timingSafeEqual(want, hash);
}
const RECOVERY_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function newRecoveryCode() {
  const part = () => Array.from({ length: 4 }, () => RECOVERY_ALPHABET[crypto.randomInt(RECOVERY_ALPHABET.length)]).join('');
  return `SS-${part()}-${part()}-${part()}`;
}
const normRecovery = code => String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
function makeToken(name) {
  ensureSecret();
  const payload = Buffer.from(JSON.stringify({
    n: name.toLowerCase(), exp: Date.now() + 90 * 24 * 3600 * 1000,
    adm: ADMIN_CALLSIGNS.has(name.toLowerCase()) ? 1 : 0,
  })).toString('base64url');
  const sig = crypto.createHmac('sha256', authSecret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}
function verifyToken(token, baseName) {
  if (!token || typeof token !== 'string' || !authSecret) return null;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;
  const want = crypto.createHmac('sha256', authSecret).update(payload).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (data.n !== String(baseName).toLowerCase() || data.exp < Date.now()) return null;
    return data;
  } catch { return null; }
}
const authFails = new Map(); // name(lower) -> [timestamps]
function authFailOk(key) {
  const now = Date.now();
  const arr = (authFails.get(key) || []).filter(t => now - t < 3600 * 1000);
  authFails.set(key, arr);
  return arr.length < 20;
}
function authFailed(key) {
  const arr = authFails.get(key) || []; arr.push(Date.now()); authFails.set(key, arr);
}
async function hasSaveFor(name) {
  if (db) {
    try {
      const r = await db.query('SELECT 1 FROM player_saves WHERE lower(name)=lower($1) LIMIT 1', [name]);
      return r.rows.length > 0;
    } catch { return false; }
  }
  return playerSaves.has(name.toLowerCase());
}
function friendEntry(name) {
  const key = name.toLowerCase();
  if (!friendLists.has(key)) friendLists.set(key, { name, friends: [], requests: [] });
  return friendLists.get(key);
}
function saveFriends(entry) { persistFriends(entry); saveState(); }
const instances = new Map(); // id -> {id, bossId, hostId, hostName, members:Set(playerId)}
function onlineByName(name) {
  const key = String(name).toLowerCase();
  for (const p of room('world-1').values()) if (p.name && p.name.toLowerCase() === key) return p;
  return null;
}
function friendPayload(name) {
  const entry = friendEntry(name);
  return {
    friends: entry.friends.map(f => {
      const p = onlineByName(f);
      return { name: f, online: !!p, level: p?.level ?? null, instanceId: p?.instanceId ?? null, bossId: p?.bossId ?? null };
    }),
    requests: [...entry.requests],
  };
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
  return { id: p.id, name: p.name, clan: p.clan || null, x: p.x, y: p.y, z: p.z, facing: p.facing, hp: p.hp, maxHp: p.maxHp, level: p.level, gear: p.gear || null, instanceId: p.instanceId || null, bossId: p.bossId || null, admin: !!p.admin };
}

// simple per-connection rate limiter: buckets of timestamps
function rateOk(p, bucket, limit, windowMs) {
  const now = Date.now();
  const arr = (p.rates[bucket] ||= []).filter(t => now - t < windowMs);
  if (arr.length >= limit) { p.rates[bucket] = arr; return false; }
  arr.push(now); p.rates[bucket] = arr; return true;
}

// ---------- HTTP (game at /, health at /health + /healthz) ----------
// The whole game is ONE self-contained index.html in the repo root
// (JS/CSS inlined), so uploading to GitHub is flat files only —
// no folders to drag.
const INDEX_FILE = path.join(__dirname, 'index.html');
let indexCache = null; // {mtimeMs, body, gz, etag}
function serveIndex(req, res) {
  let stat;
  try { stat = fs.statSync(INDEX_FILE); } catch { return false; }
  if (!stat.isFile()) return false;
  if (!indexCache || indexCache.mtimeMs !== stat.mtimeMs) {
    const body = fs.readFileSync(INDEX_FILE);
    indexCache = {
      mtimeMs: stat.mtimeMs, body,
      gz: body.length > 1024 ? zlib.gzipSync(body, { level: 9 }) : null,
      etag: '"' + crypto.createHash('sha1').update(body).digest('hex').slice(0, 16) + '"',
    };
  }
  const headers = {
    'Content-Type': 'text/html; charset=utf-8',
    // Filename is stable across deploys, so revalidate every load
    // (ETag makes an unchanged file a cheap 304) — updates just appear.
    'Cache-Control': 'no-cache',
    ETag: indexCache.etag,
    'X-Content-Type-Options': 'nosniff',
  };
  if (req.headers['if-none-match'] === indexCache.etag) { res.writeHead(304, headers); res.end(); return true; }
  const useGz = indexCache.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  const payload = useGz ? indexCache.gz : indexCache.body;
  if (useGz) { headers['Content-Encoding'] = 'gzip'; headers.Vary = 'Accept-Encoding'; }
  headers['Content-Length'] = payload.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : payload);
  return true;
}
function healthJson(res) {
  let players = 0; for (const r of rooms.values()) players += r.size;
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ ok: true, game: 'SteelScape', players, rooms: rooms.size, listings: listings.size, clans: clans.size, accounts: accounts.size, instances: instances.size, db: dbMode, uptimeSec: Math.round(process.uptime()) }));
}
const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end('method not allowed'); }
  if (urlPath === '/health' || urlPath === '/healthz') return healthJson(res);
  if (urlPath === '/' || urlPath === '/index.html') {
    if (serveIndex(req, res)) return;
    // index.html not uploaded yet: answer health-style instead of erroring.
    return healthJson(res);
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

// ---------- WebSocket ----------
const wss = new WebSocketServer({ server, maxPayload: MAX_MESSAGE_BYTES });

wss.on('connection', (ws) => {
  const player = {
    id: crypto.randomUUID(), ws, name: null, room: null, clan: null,
    x: 0, y: 0, z: 0, facing: 0, hp: 100, maxHp: 100, level: 1, gear: null, rates: {},
    authenticated: false, admin: false, instanceId: null, bossId: null,
  };
  send(ws, { type: 'hello', id: player.id, protocol: 1, hint: 'send {type:"join",name:"YourName",room:"world-1"}' });

  ws.on('message', async (data) => {
    let msg; try { msg = JSON.parse(data.toString()); } catch { return send(ws, { type: 'error', error: 'bad json' }); }
    if (!msg || typeof msg.type !== 'string') return send(ws, { type: 'error', error: 'missing type' });
    if (!rateOk(player, 'all', 120, 1000)) return send(ws, { type: 'error', error: 'rate limited' });

    // ---- account auth (allowed before join; passwords never stored) ----
    if (msg.type === 'auth') {
      if (!rateOk(player, 'auth', 12, 60000)) return send(ws, { type: 'auth', event: String(msg.action || ''), ok: false, code: 'rate-limited', error: 'Too many attempts — wait a minute.' });
      const name = clean(msg.name, 24);
      const key = name.toLowerCase();
      const action = String(msg.action || '');
      const fail = (code, error) => send(ws, { type: 'auth', event: action, ok: false, code, error, name });
      if (!name || name.includes('~')) return fail('bad-name', 'Enter your callsign first.');
      const account = accounts.get(key);
      const isAdminName = ADMIN_CALLSIGNS.has(key);
      if (action === 'status') {
        return send(ws, { type: 'auth', event: 'status', ok: true, name, hasAccount: !!account, hasSave: await hasSaveFor(name), admin: !!account && isAdminName });
      }
      if (action === 'register') {
        if (account) return fail('account-exists', 'That callsign already has a password. Log in, or reset with your recovery code.');
        const password = String(msg.password || '');
        if (password.length < 6 || password.length > 128) return fail('weak-password', 'Password must be 6-128 characters.');
        const recoveryCode = newRecoveryCode();
        const now = Date.now();
        const acct = { name, passHash: await hashSecret(password), recoveryHash: await hashSecret(normRecovery(recoveryCode)), createdAt: now, updatedAt: now };
        accounts.set(key, acct); persistAccount(acct); saveState();
        return send(ws, { type: 'auth', event: 'register', ok: true, name, token: makeToken(name), recoveryCode, admin: isAdminName });
      }
      if (action === 'login') {
        if (!account) return send(ws, { type: 'auth', event: 'login', ok: false, code: 'no-account', error: 'No password set for that callsign yet.', name, hasSave: await hasSaveFor(name) });
        if (!authFailOk(key)) return fail('locked', 'Too many wrong passwords. Wait, or reset with your recovery code.');
        if (!(await verifySecret(String(msg.password || ''), account.passHash))) { authFailed(key); return fail('bad-password', 'Wrong password for that callsign.'); }
        authFails.delete(key);
        return send(ws, { type: 'auth', event: 'login', ok: true, name: account.name, token: makeToken(account.name), admin: isAdminName });
      }
      if (action === 'token') {
        const data = account && verifyToken(msg.token, name);
        if (!data) return fail('bad-token', 'Session expired — log in with your password.');
        return send(ws, { type: 'auth', event: 'token', ok: true, name: account.name, token: makeToken(account.name), admin: isAdminName });
      }
      if (action === 'reset') {
        if (!account) return fail('no-account', 'No password set for that callsign yet — set one instead.');
        if (!authFailOk(key)) return fail('locked', 'Too many attempts. Wait a while, then try your recovery code again.');
        const password = String(msg.password || '');
        if (password.length < 6 || password.length > 128) return fail('weak-password', 'New password must be 6-128 characters.');
        if (!(await verifySecret(normRecovery(msg.recoveryCode), account.recoveryHash))) { authFailed(key); return fail('bad-recovery', 'That recovery code does not match this callsign.'); }
        const recoveryCode = newRecoveryCode();
        account.passHash = await hashSecret(password);
        account.recoveryHash = await hashSecret(normRecovery(recoveryCode));
        account.updatedAt = Date.now();
        persistAccount(account); saveState(); authFails.delete(key);
        return send(ws, { type: 'auth', event: 'reset', ok: true, name: account.name, token: makeToken(account.name), recoveryCode, admin: isAdminName });
      }
      if (action === 'change' || action === 'rotate-recovery') {
        if (!account) return fail('no-account', 'No password set for that callsign yet.');
        const viaToken = verifyToken(msg.token, name);
        const viaPassword = msg.password ? await verifySecret(String(msg.password), account.passHash) : false;
        if (!viaToken && !viaPassword) { authFailed(key); return fail('bad-password', 'Current password is wrong.'); }
        let recoveryCode = null;
        if (action === 'change') {
          const password = String(msg.newPassword || '');
          if (password.length < 6 || password.length > 128) return fail('weak-password', 'New password must be 6-128 characters.');
          account.passHash = await hashSecret(password);
        } else {
          recoveryCode = newRecoveryCode();
          account.recoveryHash = await hashSecret(normRecovery(recoveryCode));
        }
        account.updatedAt = Date.now();
        persistAccount(account); saveState();
        return send(ws, { type: 'auth', event: action, ok: true, name: account.name, token: makeToken(account.name), recoveryCode, admin: isAdminName });
      }
      return fail('bad-action', 'Unknown account action.');
    }

    // ---- join ----
    if (msg.type === 'join') {
      if (player.name) return send(ws, { type: 'error', error: 'already joined' });
      player.name = clean(msg.name, 24) || 'Soldier';
      player.room = clean(msg.room, 32) || 'world-1';
      // Protected callsigns need their session token (save-vault side
      // joins use "<name>~<part>" and check the base callsign).
      const baseName = player.name.split('~')[0];
      const account = accounts.get(baseName.toLowerCase());
      if (account) {
        if (!verifyToken(msg.authToken, baseName)) {
          return send(ws, { type: 'error', code: 'auth-required', error: 'password required for this callsign' });
        }
        player.authenticated = true;
        player.admin = ADMIN_CALLSIGNS.has(baseName.toLowerCase());
      }
      const r = room(player.room);
      if (r.size >= MAX_PLAYERS_PER_ROOM) return send(ws, { type: 'error', error: 'room full' });
      if (msg.state) applyState(player, msg.state);
      r.set(player.id, player);
      send(ws, { type: 'welcome', id: player.id, room: player.room, players: [...r.values()].map(publicPlayer), listings: [...listings.values()], admin: player.admin, authenticated: player.authenticated, friends: player.room === 'world-1' ? friendPayload(baseName) : null });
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

      // ---- friends + boss invites ----
      case 'friend': {
        if (!rateOk(player, 'friend', 20, 10000)) return send(ws, { type: 'error', error: 'friend rate limited' });
        const me = friendEntry(player.name);
        const sendList = () => send(ws, { type: 'friend', event: 'list', ...friendPayload(player.name) });
        const toName = clean(msg.to || msg.from || '', 24);
        const toKey = toName.toLowerCase();
        if (msg.action === 'list') return sendList();
        if (!toName || toKey === player.name.toLowerCase()) return send(ws, { type: 'error', error: 'bad friend name' });
        if (msg.action === 'request') {
          if (me.friends.some(f => f.toLowerCase() === toKey)) return sendList();
          const them = friendEntry(toName);
          if (them.requests.some(r => r.toLowerCase() === player.name.toLowerCase())) return sendList();
          if (me.requests.some(r => r.toLowerCase() === toKey)) {
            // they already asked me: requesting back accepts
            me.requests = me.requests.filter(r => r.toLowerCase() !== toKey);
            if (!me.friends.some(f => f.toLowerCase() === toKey)) me.friends.push(them.name);
            if (!them.friends.some(f => f.toLowerCase() === player.name.toLowerCase())) them.friends.push(player.name);
            saveFriends(me); saveFriends(them);
            const p = onlineByName(toName);
            if (p) send(p.ws, { type: 'friend', event: 'accepted', from: player.name, ...friendPayload(toName) });
            return send(ws, { type: 'friend', event: 'accepted', from: them.name, ...friendPayload(player.name) });
          }
          them.requests.push(player.name); saveFriends(them);
          const p = onlineByName(toName);
          if (p) send(p.ws, { type: 'friend', event: 'request', from: player.name, ...friendPayload(toName) });
          return send(ws, { type: 'friend', event: 'requested', to: them.name, online: !!p, ...friendPayload(player.name) });
        }
        if (msg.action === 'accept') {
          if (!me.requests.some(r => r.toLowerCase() === toKey)) return send(ws, { type: 'error', error: 'no such friend request' });
          const them = friendEntry(toName);
          me.requests = me.requests.filter(r => r.toLowerCase() !== toKey);
          if (!me.friends.some(f => f.toLowerCase() === toKey)) me.friends.push(them.name);
          if (!them.friends.some(f => f.toLowerCase() === player.name.toLowerCase())) them.friends.push(player.name);
          saveFriends(me); saveFriends(them);
          const p = onlineByName(toName);
          if (p) send(p.ws, { type: 'friend', event: 'accepted', from: player.name, ...friendPayload(toName) });
          return send(ws, { type: 'friend', event: 'accepted', from: them.name, ...friendPayload(player.name) });
        }
        if (msg.action === 'decline') {
          me.requests = me.requests.filter(r => r.toLowerCase() !== toKey);
          saveFriends(me); return sendList();
        }
        if (msg.action === 'remove') {
          const them = friendEntry(toName);
          me.friends = me.friends.filter(f => f.toLowerCase() !== toKey);
          them.friends = them.friends.filter(f => f.toLowerCase() !== player.name.toLowerCase());
          saveFriends(me); saveFriends(them);
          const p = onlineByName(toName);
          if (p) send(p.ws, { type: 'friend', event: 'list', ...friendPayload(toName) });
          return sendList();
        }
        if (msg.action === 'invite-boss') {
          if (!me.friends.some(f => f.toLowerCase() === toKey)) return send(ws, { type: 'error', error: 'boss invites go to friends — add them first' });
          const inst = instances.get(String(msg.instanceId || ''));
          if (!inst || !inst.members.has(player.id)) return send(ws, { type: 'error', error: 'create a boss instance first' });
          const p = onlineByName(toName);
          if (!p) return send(ws, { type: 'error', error: `${toName} is not online` });
          send(p.ws, { type: 'friend', event: 'boss-invite', from: player.name, bossId: inst.bossId, instanceId: inst.id, at: Date.now() });
          return send(ws, { type: 'friend', event: 'invite-sent', to: p.name, bossId: inst.bossId });
        }
        return send(ws, { type: 'error', error: 'bad friend action' });
      }

      // ---- boss instances: private arena party (relay only; each
      // client spawns its own boss copy when the host starts) ----
      case 'instance': {
        if (!rateOk(player, 'instance', 20, 10000)) return send(ws, { type: 'error', error: 'instance rate limited' });
        const leaveCurrent = () => {
          const cur = player.instanceId && instances.get(player.instanceId);
          if (cur) {
            cur.members.delete(player.id);
            for (const id of cur.members) {
              const m = room(player.room).get(id);
              if (m) send(m.ws, { type: 'instance', event: 'member-left', instanceId: cur.id, name: player.name, members: cur.members.size });
            }
            if (!cur.members.size) instances.delete(cur.id);
          }
          player.instanceId = null; player.bossId = null;
        };
        if (msg.action === 'create') {
          leaveCurrent();
          const bossId = clean(msg.bossId, 48) || 'mech';
          const inst = { id: crypto.randomUUID(), bossId, hostId: player.id, hostName: player.name, members: new Set([player.id]) };
          instances.set(inst.id, inst);
          player.instanceId = inst.id; player.bossId = bossId;
          broadcast(player.room, { type: 'presence', event: 'update', player: publicPlayer(player) }, player.id);
          return send(ws, { type: 'instance', event: 'created', instanceId: inst.id, bossId, host: player.name, members: 1 });
        }
        if (msg.action === 'enter') {
          const inst = instances.get(String(msg.instanceId || ''));
          if (!inst) return send(ws, { type: 'error', error: 'that boss instance is gone' });
          if (inst.members.size >= 8 && !inst.members.has(player.id)) return send(ws, { type: 'error', error: 'boss instance is full (8)' });
          leaveCurrent();
          inst.members.add(player.id);
          player.instanceId = inst.id; player.bossId = inst.bossId;
          const names = [...inst.members].map(id => room(player.room).get(id)?.name).filter(Boolean);
          for (const id of inst.members) {
            const m = room(player.room).get(id);
            if (m && id !== player.id) send(m.ws, { type: 'instance', event: 'member-joined', instanceId: inst.id, name: player.name, members: inst.members.size, names });
          }
          broadcast(player.room, { type: 'presence', event: 'update', player: publicPlayer(player) }, player.id);
          return send(ws, { type: 'instance', event: 'entered', instanceId: inst.id, bossId: inst.bossId, host: inst.hostName, members: inst.members.size, names });
        }
        if (msg.action === 'start') {
          const inst = player.instanceId && instances.get(player.instanceId);
          if (!inst) return send(ws, { type: 'error', error: 'not in a boss instance' });
          if (inst.hostId !== player.id) return send(ws, { type: 'error', error: 'only the instance host can start the boss' });
          for (const id of inst.members) {
            const m = room(player.room).get(id);
            if (m) send(m.ws, { type: 'instance', event: 'boss-start', instanceId: inst.id, bossId: inst.bossId, partySize: inst.members.size, host: inst.hostName });
          }
          return;
        }
        if (msg.action === 'leave') {
          leaveCurrent();
          broadcast(player.room, { type: 'presence', event: 'update', player: publicPlayer(player) }, player.id);
          return send(ws, { type: 'instance', event: 'left' });
        }
        return send(ws, { type: 'error', error: 'bad instance action' });
      }

      // ---- admin (server-verified callsign + password token) ----
      case 'admin': {
        if (!player.admin) return send(ws, { type: 'error', error: 'admin only' });
        if (msg.action === 'announce') {
          const text = clean(msg.text, 240); if (!text) return;
          return broadcast(player.room, { type: 'chat', channel: 'world', from: `[ADMIN] ${player.name}`, fromId: player.id, clan: null, text, at: Date.now() });
        }
        if (msg.action === 'kick') {
          const target = onlineByName(clean(msg.to, 24));
          if (!target) return send(ws, { type: 'error', error: 'player not online' });
          send(target.ws, { type: 'error', code: 'kicked', error: 'kicked by admin' });
          try { target.ws.close(); } catch {}
          return send(ws, { type: 'admin', event: 'kicked', name: target.name });
        }
        return send(ws, { type: 'error', error: 'bad admin action' });
      }

      default: return send(ws, { type: 'error', error: 'unknown type: ' + clean(msg.type, 32) });
    }
  });

  ws.on('close', () => {
    if (player.instanceId) {
      const inst = instances.get(player.instanceId);
      if (inst) {
        inst.members.delete(player.id);
        if (!inst.members.size) instances.delete(inst.id);
      }
      player.instanceId = null;
    }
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
