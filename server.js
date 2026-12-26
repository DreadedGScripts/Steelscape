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
// Roles: owner (OWNER_CALLSIGNS, default David's DrahMah — cannot be
// revoked in-game) > admin (granted in-game by the owner, persisted, or
// bootstrap-listed in ADMIN_CALLSIGNS) > player. A role only ever
// applies to a password-claimed callsign joined with a valid token:
// typing someone's name is never enough.
const parseCallsigns = v => new Set(String(v || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean));
const OWNER_CALLSIGNS = parseCallsigns(process.env.OWNER_CALLSIGNS || 'drahmah');
const BOOTSTRAP_ADMINS = parseCallsigns(process.env.ADMIN_CALLSIGNS || '');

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
let accounts = new Map();    // name(lower) -> {name, passHash, createdAt, updatedAt} (legacy recoveryHash may exist on old records; unused)
let friendLists = new Map(); // name(lower) -> {name, friends:[display], requests:[display]}
let grantedAdmins = new Map(); // name(lower) -> {name, grantedBy, grantedAt}
let leaderboardHidden = new Map(); // name(lower) -> {name, hiddenBy, hiddenAt}
let auditLog = []; // [{at, actor, action, target, detail}] newest last, capped
/* Cheat detection + moderation. Detection, not prevention: the relay
   is client-trusted, so flags queue evidence for owner/admin action.
   High-severity flags auto-hide from leaderboards (owner can unhide);
   bans/mutes/freezes only happen by admin action. */
let cheatFlags = [];   // [{id, at, name, type, severity, evidence, reviewed}]
let playerReports = []; // [{id, at, from, target, reason, detail, context, reviewed}]
let modBans = new Map();   // key -> {name, until(0=permanent), reason, by, at}
let modMutes = new Map();  // key -> {name, until, reason, by, at}
let modFreezes = new Map(); // key -> {name, until, reason, by, at} (trade/market)
let chatSettings = { filter: true, slowModeSecs: 0 };
const recentChat = []; // last world-chat lines for report context
const lastSaveStats = new Map(); // key -> {at, totalXp, credits, bossKills, skills}
const flagDedupe = new Map(); // key|type -> at
function addFlag(name, type, severity, evidence) {
  if (!name || name.includes('~')) return;
  const dk = `${name.toLowerCase()}|${type}`;
  const now = Date.now();
  if (now - (flagDedupe.get(dk) || 0) < 10 * 60 * 1000) return; // dedupe flood
  flagDedupe.set(dk, now);
  cheatFlags.push({ id: crypto.randomUUID(), at: now, name, type, severity, evidence: String(evidence).slice(0, 300), reviewed: false });
  if (cheatFlags.length > 500) cheatFlags = cheatFlags.slice(-500);
  console.log(`[flag] ${severity} ${type} ${name}: ${evidence}`);
  persistFlag(cheatFlags[cheatFlags.length - 1]);
  if (severity === 'high') { // every high-severity flag auto-hides; owner can unhide
    const key = name.toLowerCase();
    if (accounts.has(key) && !leaderboardHidden.has(key)) {
      const h = { name: accounts.get(key).name, hiddenBy: 'auto-cheat-detection', hiddenAt: now };
      leaderboardHidden.set(key, h); persistHidden(h);
      audit('system', 'leaderboard-auto-hide', h.name, type);
    }
  }
  saveState();
}
const modActive = (map, name) => {
  const e = map.get(String(name || '').toLowerCase());
  if (!e) return null;
  if (e.until && e.until <= Date.now()) { map.delete(String(name).toLowerCase()); return null; }
  return e;
};
const persistFlag = f => dbWrite('flag insert',
  'INSERT INTO cheat_flags (id, at, name, type, severity, evidence, reviewed) VALUES ($1,to_timestamp($2/1000.0),$3,$4,$5,$6,$7) ON CONFLICT (id) DO UPDATE SET reviewed=EXCLUDED.reviewed',
  [f.id, f.at, f.name, f.type, f.severity, f.evidence, f.reviewed]);
const persistReport = r => dbWrite('report insert',
  'INSERT INTO player_reports (id, at, from_name, target, reason, detail, context, reviewed) VALUES ($1,to_timestamp($2/1000.0),$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO UPDATE SET reviewed=EXCLUDED.reviewed',
  [r.id, r.at, r.from, r.target, r.reason, r.detail, JSON.stringify(r.context || []), r.reviewed]);
const persistMod = (table, e) => dbWrite(`${table} upsert`,
  `INSERT INTO ${table} (name_key, display_name, until_at, reason, by_name, at) VALUES ($1,$2,$3,$4,$5,to_timestamp($6/1000.0))
   ON CONFLICT (name_key) DO UPDATE SET until_at=EXCLUDED.until_at, reason=EXCLUDED.reason, by_name=EXCLUDED.by_name, at=EXCLUDED.at`,
  [e.name.toLowerCase(), e.name, e.until ? new Date(e.until).toISOString() : null, e.reason, e.by, e.at]);
const deleteMod = (table, key) => dbWrite(`${table} delete`, `DELETE FROM ${table} WHERE name_key=$1`, [key]);
const persistChatSettings = () => dbWrite('chat settings',
  `INSERT INTO server_meta (key, value) VALUES ('chat_settings',$1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`,
  [JSON.stringify(chatSettings)]);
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
    for (const a of raw.grantedAdmins || []) grantedAdmins.set(a.name.toLowerCase(), a);
    for (const h of raw.leaderboardHidden || []) leaderboardHidden.set(h.name.toLowerCase(), h);
    auditLog = Array.isArray(raw.auditLog) ? raw.auditLog.slice(-500) : [];
    cheatFlags = Array.isArray(raw.cheatFlags) ? raw.cheatFlags.slice(-500) : [];
    playerReports = Array.isArray(raw.playerReports) ? raw.playerReports.slice(-500) : [];
    for (const e of raw.modBans || []) modBans.set(e.name.toLowerCase(), e);
    for (const e of raw.modMutes || []) modMutes.set(e.name.toLowerCase(), e);
    for (const e of raw.modFreezes || []) modFreezes.set(e.name.toLowerCase(), e);
    if (raw.chatSettings) chatSettings = { filter: raw.chatSettings.filter !== false, slowModeSecs: Number(raw.chatSettings.slowModeSecs) || 0 };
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
        grantedAdmins: [...grantedAdmins.values()],
        leaderboardHidden: [...leaderboardHidden.values()],
        auditLog: auditLog.slice(-500),
        cheatFlags: cheatFlags.slice(-500),
        playerReports: playerReports.slice(-500),
        modBans: [...modBans.values()],
        modMutes: [...modMutes.values()],
        modFreezes: [...modFreezes.values()],
        chatSettings,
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
  `INSERT INTO accounts (name_key, display_name, pass_hash, created_at, updated_at)
   VALUES ($1,$2,$3,to_timestamp($4/1000.0),to_timestamp($5/1000.0))
   ON CONFLICT (name_key) DO UPDATE SET display_name=EXCLUDED.display_name, pass_hash=EXCLUDED.pass_hash,
     updated_at=EXCLUDED.updated_at`,
  [a.name.toLowerCase(), a.name, a.passHash, a.createdAt, a.updatedAt]);
const persistFriends = f => dbWrite('friends upsert',
  `INSERT INTO friend_lists (name_key, display_name, friends, requests, updated_at)
   VALUES ($1,$2,$3::jsonb,$4::jsonb,now())
   ON CONFLICT (name_key) DO UPDATE SET display_name=EXCLUDED.display_name, friends=EXCLUDED.friends,
     requests=EXCLUDED.requests, updated_at=now()`,
  [f.name.toLowerCase(), f.name, JSON.stringify(f.friends), JSON.stringify(f.requests)]);

const persistAdminGrant = a => dbWrite('admin grant upsert',
  `INSERT INTO admin_grants (name_key, display_name, granted_by, granted_at)
   VALUES ($1,$2,$3,to_timestamp($4/1000.0))
   ON CONFLICT (name_key) DO UPDATE SET display_name=EXCLUDED.display_name,
     granted_by=EXCLUDED.granted_by, granted_at=EXCLUDED.granted_at`,
  [a.name.toLowerCase(), a.name, a.grantedBy, a.grantedAt]);
const deleteAdminGrant = key => dbWrite('admin grant delete',
  'DELETE FROM admin_grants WHERE name_key=$1', [key]);
const persistHidden = h => dbWrite('leaderboard hide upsert',
  `INSERT INTO leaderboard_hidden (name_key, display_name, hidden_by, hidden_at)
   VALUES ($1,$2,$3,to_timestamp($4/1000.0))
   ON CONFLICT (name_key) DO UPDATE SET display_name=EXCLUDED.display_name,
     hidden_by=EXCLUDED.hidden_by, hidden_at=EXCLUDED.hidden_at`,
  [h.name.toLowerCase(), h.name, h.hiddenBy, h.hiddenAt]);
const deleteHidden = key => dbWrite('leaderboard hide delete',
  'DELETE FROM leaderboard_hidden WHERE name_key=$1', [key]);

// Role lookup. `authenticated` must mean: password account exists AND
// this connection proved it (password or valid session token).
function roleFor(name, authenticated) {
  if (!authenticated) return 'player';
  const key = String(name || '').toLowerCase();
  if (OWNER_CALLSIGNS.has(key)) return 'owner';
  if (BOOTSTRAP_ADMINS.has(key) || grantedAdmins.has(key)) return 'admin';
  return 'player';
}
function audit(actor, action, target, detail) {
  const entry = { at: Date.now(), actor, action, target: target || '', detail: detail || '' };
  auditLog.push(entry);
  if (auditLog.length > 500) auditLog = auditLog.slice(-500);
  console.log(`[audit] ${actor} ${action}${target ? ' -> ' + target : ''}${detail ? ' (' + detail + ')' : ''}`);
  dbWrite('audit insert',
    'INSERT INTO admin_audit (at, actor, action, target, detail) VALUES (to_timestamp($1/1000.0),$2,$3,$4,$5)',
    [entry.at, entry.actor, entry.action, entry.target, entry.detail]);
  saveState();
}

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
      CREATE TABLE IF NOT EXISTS server_meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS admin_grants (
        name_key TEXT PRIMARY KEY, display_name TEXT, granted_by TEXT,
        granted_at TIMESTAMPTZ DEFAULT now());
      CREATE TABLE IF NOT EXISTS leaderboard_hidden (
        name_key TEXT PRIMARY KEY, display_name TEXT, hidden_by TEXT,
        hidden_at TIMESTAMPTZ DEFAULT now());
      CREATE TABLE IF NOT EXISTS admin_audit (
        id BIGSERIAL PRIMARY KEY, at TIMESTAMPTZ DEFAULT now(),
        actor TEXT, action TEXT, target TEXT, detail TEXT);
      CREATE TABLE IF NOT EXISTS cheat_flags (
        id TEXT PRIMARY KEY, at TIMESTAMPTZ DEFAULT now(), name TEXT,
        type TEXT, severity TEXT, evidence TEXT, reviewed BOOLEAN DEFAULT false);
      CREATE TABLE IF NOT EXISTS player_reports (
        id TEXT PRIMARY KEY, at TIMESTAMPTZ DEFAULT now(), from_name TEXT,
        target TEXT, reason TEXT, detail TEXT, context JSONB DEFAULT '[]'::jsonb,
        reviewed BOOLEAN DEFAULT false);
      CREATE TABLE IF NOT EXISTS mod_bans (
        name_key TEXT PRIMARY KEY, display_name TEXT, until_at TIMESTAMPTZ,
        reason TEXT, by_name TEXT, at TIMESTAMPTZ DEFAULT now());
      CREATE TABLE IF NOT EXISTS mod_mutes (
        name_key TEXT PRIMARY KEY, display_name TEXT, until_at TIMESTAMPTZ,
        reason TEXT, by_name TEXT, at TIMESTAMPTZ DEFAULT now());
      CREATE TABLE IF NOT EXISTS mod_freezes (
        name_key TEXT PRIMARY KEY, display_name TEXT, until_at TIMESTAMPTZ,
        reason TEXT, by_name TEXT, at TIMESTAMPTZ DEFAULT now());`);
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
      name: r.display_name, passHash: r.pass_hash,
      createdAt: r.created_at ? new Date(r.created_at).getTime() : Date.now(),
      updatedAt: r.updated_at ? new Date(r.updated_at).getTime() : Date.now(),
    });
    const f = await db.query('SELECT * FROM friend_lists');
    for (const r of f.rows) friendLists.set(r.name_key, { name: r.display_name, friends: r.friends || [], requests: r.requests || [] });
    const ag = await db.query('SELECT * FROM admin_grants');
    for (const r of ag.rows) grantedAdmins.set(r.name_key, {
      name: r.display_name, grantedBy: r.granted_by,
      grantedAt: r.granted_at ? new Date(r.granted_at).getTime() : Date.now(),
    });
    const lh = await db.query('SELECT * FROM leaderboard_hidden');
    for (const r of lh.rows) leaderboardHidden.set(r.name_key, {
      name: r.display_name, hiddenBy: r.hidden_by,
      hiddenAt: r.hidden_at ? new Date(r.hidden_at).getTime() : Date.now(),
    });
    const cf = await db.query('SELECT * FROM cheat_flags ORDER BY at DESC LIMIT 500');
    cheatFlags = cf.rows.reverse().map(r => ({ id: r.id, at: new Date(r.at).getTime(), name: r.name, type: r.type, severity: r.severity, evidence: r.evidence, reviewed: !!r.reviewed }));
    const pr = await db.query('SELECT * FROM player_reports ORDER BY at DESC LIMIT 500');
    playerReports = pr.rows.reverse().map(r => ({ id: r.id, at: new Date(r.at).getTime(), from: r.from_name, target: r.target, reason: r.reason, detail: r.detail, context: r.context || [], reviewed: !!r.reviewed }));
    for (const [table, map] of [['mod_bans', modBans], ['mod_mutes', modMutes], ['mod_freezes', modFreezes]]) {
      const rows = await db.query(`SELECT * FROM ${table}`);
      for (const r of rows.rows) map.set(r.name_key, {
        name: r.display_name, until: r.until_at ? new Date(r.until_at).getTime() : 0,
        reason: r.reason || '', by: r.by_name || '', at: r.at ? new Date(r.at).getTime() : Date.now(),
      });
    }
    const cs = await db.query("SELECT value FROM server_meta WHERE key='chat_settings'");
    if (cs.rows[0]?.value) { try { const v = JSON.parse(cs.rows[0].value); chatSettings = { filter: v.filter !== false, slowModeSecs: Number(v.slowModeSecs) || 0 }; } catch {} }
    const au = await db.query('SELECT * FROM admin_audit ORDER BY id DESC LIMIT 500');
    auditLog = au.rows.reverse().map(r => ({ at: new Date(r.at).getTime(), actor: r.actor, action: r.action, target: r.target || '', detail: r.detail || '' }));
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
    console.log(`Neon Postgres connected: ${listings.size} listings, ${clans.size} clans, ${accounts.size} accounts, ${grantedAdmins.size} granted admins loaded`);
  } catch (e) {
    // Clear error + graceful fallback: game stays up, data is just not durable.
    console.error('DATABASE_URL set but Neon connection FAILED — falling back to in-memory/file state.');
    console.error('Check the connection string in Render > Environment (never share it). Error:', e.message);
    if (db) { try { await db.end(); } catch {} db = null; }
    dbMode = 'fallback';
    loadFileState(); ensureSecret();
  }
}

// ---------- accounts: password claim/login/change (hashes only, ever) ----------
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
function makeToken(name) {
  ensureSecret();
  const payload = Buffer.from(JSON.stringify({
    n: name.toLowerCase(), exp: Date.now() + 90 * 24 * 3600 * 1000,
    adm: roleFor(name, true) !== 'player' ? 1 : 0, // informational; join recomputes the role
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

// ---------- leaderboards (real players only) ----------
// Built server-side from password-claimed accounts that have a server
// save. No NPCs, no AI soldiers, no unclaimed/blank-password names, no
// filler: if one real player exists, the board has one row. Stats come
// from player saves on this relay (not authoritative anti-cheat), so
// owner/admin can hide a cheater from the board (persisted).
const SKILL_IDS = ['marksmanship','firepower','armor','vitality','hacking','engineering',
  'scavenging','medic','mobility','fishing','cooking','woodcutting','firemaking','mining',
  'smithing','crafting','farming','thieving','hunter','chemistry','construction','bounty'];
const BOSS_IDS = ['mech','queen','vex','warden','lt_reapers','lt_vultures','lt_covenant',
  'lt_jackals','karg','mother','widow','sentinel','vault_sentinel','vault_warden'];
// Legacy saves counted boss kills by enemy kind; map those onto boss ids.
// gang_lt merged all four lieutenants, so it only counts toward the total.
const LEGACY_BOSS_KIND = { mech:'mech', queen:'queen', vex:'vex', warden:'warden',
  shield_bearer:'karg', ember_brute:'mother', glass_scorpion:'widow', sentinel_bot:'sentinel' };
const XP_TABLE = (() => {
  const t = [0, 0]; let pts = 0;
  for (let lvl = 1; lvl < 99; lvl++) { pts += Math.floor(lvl + 300 * Math.pow(2, lvl / 7)); t[lvl + 1] = Math.floor(pts / 4); }
  return t;
})();
const levelForXp = xp => { let l = 1; for (let i = 2; i <= 99; i++) if (xp >= XP_TABLE[i]) l = i; return l; };
const clampXp = v => { const n = Number(v); return Number.isFinite(n) ? Math.min(200000000, Math.max(0, Math.floor(n))) : 0; };
const clampKills = v => { const n = Number(v); return Number.isFinite(n) ? Math.min(1000000, Math.max(0, Math.floor(n))) : 0; };

let leaderboardCache = null; // {at, entries:[stats per real account]}
function invalidateLeaderboard() { leaderboardCache = null; }

// Reassemble a chunked save (part 0 under the callsign, parts under
// "<name>~<n>") or accept a raw game object. Returns null if unusable.
function parseSaveData(head, partLookup) {
  if (!head || typeof head !== 'object') return null;
  if (head.kind !== 'ss-save') return head.xp ? head : null;
  const of = Math.max(1, Math.min(64, Number(head.of) || 1));
  const chunks = [String(head.chunk || '')];
  for (let part = 1; part < of; part++) {
    const d = partLookup(part);
    if (!d || d.kind !== 'ss-save' || Number(d.part) !== part ||
        Number(d.of) !== of || Number(d.savedAt) !== Number(head.savedAt)) return null;
    chunks.push(String(d.chunk || ''));
  }
  try { const game = JSON.parse(chunks.join('')); return game && game.xp ? game : null; }
  catch { return null; }
}
function statsFromGame(name, game) {
  const skills = {};
  let totalLevel = 0, totalXp = 0;
  for (const id of SKILL_IDS) {
    const xp = clampXp(game.xp?.[id]);
    const level = levelForXp(xp);
    skills[id] = { level, xp };
    totalLevel += level; totalXp += xp;
  }
  const combat = Math.max(3, Math.floor(
    (skills.armor.level + skills.vitality.level) / 4 +
    0.325 * (skills.marksmanship.level + skills.firepower.level)));
  const bosses = {};
  for (const id of BOSS_IDS) bosses[id] = 0;
  let totalBossKills = 0;
  if (game.bossKillsById && typeof game.bossKillsById === 'object') {
    for (const id of BOSS_IDS) { bosses[id] = clampKills(game.bossKillsById[id]); totalBossKills += bosses[id]; }
    totalBossKills += clampKills(game.bossKillsById.lt_legacy);
  } else if (game.bossKills && typeof game.bossKills === 'object') {
    for (const [kind, count] of Object.entries(game.bossKills)) {
      const n = clampKills(count);
      totalBossKills += n;
      const bossId = LEGACY_BOSS_KIND[kind];
      if (bossId) bosses[bossId] += n;
    }
  }
  const pvpKills = clampKills(game.pvp?.kills);
  const pvpDeaths = clampKills(game.pvp?.deaths);
  return { name, combat, totalLevel, totalXp, skills, bosses, totalBossKills, pvpKills, pvpDeaths };
}
/* Compare each new server save with the previous one: impossible
   values and implausible gain rates become flags. Generous caps —
   legit grinding (even efficient bossing) stays well under them. */
function analyzeSave(name, game) {
  if (!game || !game.xp || name.includes('~')) return;
  const key = name.toLowerCase();
  const now = Date.now();
  let totalXp = 0;
  for (const id of SKILL_IDS) {
    const xp = Number(game.xp[id]);
    if (!Number.isFinite(xp) || xp < 0 || xp > 200000000)
      addFlag(name, 'impossible-xp', 'high', `${id} xp=${String(game.xp[id]).slice(0, 40)}`);
    else totalXp += xp;
  }
  const credits = Number(game.credits);
  if (!Number.isFinite(credits) || credits < 0 || credits > 2000000000)
    addFlag(name, 'impossible-credits', 'high', `credits=${String(game.credits).slice(0, 40)}`);
  const bossKills = game.bossKillsById && typeof game.bossKillsById === 'object'
    ? Object.values(game.bossKillsById).reduce((a, n) => a + (Number(n) || 0), 0) : 0;
  const prev = lastSaveStats.get(key);
  if (prev) {
    const hours = Math.max((now - prev.at) / 3600000, 1 / 60);
    const xpGain = totalXp - prev.totalXp;
    if (xpGain > 3000000 && xpGain / hours > 3000000)
      addFlag(name, 'xp-rate', 'high', `+${xpGain.toLocaleString()} XP in ${Math.round(hours * 60)} min (${Math.round(xpGain / hours).toLocaleString()}/hr, cap 3,000,000/hr)`);
    const creditGain = (Number.isFinite(credits) ? credits : 0) - prev.credits;
    if (creditGain > 5000000 && creditGain / hours > 5000000)
      addFlag(name, 'credit-rate', 'high', `+${creditGain.toLocaleString()} credits in ${Math.round(hours * 60)} min`);
    const kcGain = bossKills - prev.bossKills;
    if (kcGain > 60 && kcGain / hours > 120)
      addFlag(name, 'boss-kc-rate', 'medium', `+${kcGain} boss KC in ${Math.round(hours * 60)} min`);
  }
  lastSaveStats.set(key, { at: now, totalXp, credits: Number.isFinite(credits) ? credits : 0, bossKills });
}
async function analyzeSaveData(player, data) {
  try {
    if (data && data.xp) return analyzeSave(player.name, data);
    if (data && data.kind === 'ss-save' && Number(data.part) === Number(data.of) - 1) {
      const base = player.name.split('~')[0];
      const rows = new Map();
      if (db) {
        const r = await db.query("SELECT name, data FROM player_saves WHERE name=$1 OR name LIKE $2", [base, `${base}~%`]);
        for (const row of r.rows) rows.set(String(row.name).toLowerCase(), row.data);
      } else {
        for (const sv of playerSaves.values()) rows.set(sv.name.toLowerCase(), sv.data);
      }
      const game = parseSaveData(rows.get(base.toLowerCase()), part => rows.get(`${base.toLowerCase()}~${part}`));
      if (game) analyzeSave(base, game);
    }
  } catch (e) { console.error('save analysis failed:', e.message); }
}
async function leaderboardEntries() {
  if (leaderboardCache && Date.now() - leaderboardCache.at < 15000) return leaderboardCache.entries;
  // Gather every stored save row, then keep only password accounts.
  const rows = new Map(); // stored name(lower) -> data
  if (db) {
    const r = await db.query('SELECT name, data FROM player_saves');
    for (const row of r.rows) rows.set(String(row.name).toLowerCase(), row.data);
  } else {
    for (const s of playerSaves.values()) rows.set(s.name.toLowerCase(), s.data);
  }
  const entries = [];
  for (const [key, account] of accounts) {
    const head = rows.get(key);
    if (!head) continue; // claimed but never saved: not on the board yet
    const game = parseSaveData(head, part => rows.get(`${key}~${part}`));
    if (!game) continue;
    entries.push({ key, ...statsFromGame(account.name, game) });
  }
  leaderboardCache = { at: Date.now(), entries };
  return entries;
}
async function leaderboardBoard(board, category, search, viewerName) {
  const all = (await leaderboardEntries()).filter(e => !leaderboardHidden.has(e.key));
  const isBoss = board === 'bosses';
  const isPvp = board === 'pvp';
  const cat = isBoss
    ? (BOSS_IDS.includes(category) ? category : 'total')
    : (SKILL_IDS.includes(category) ? category : 'overall');
  const value = e => isPvp ? e.pvpKills : isBoss
    ? (cat === 'total' ? e.totalBossKills : e.bosses[cat])
    : (cat === 'overall' ? e.totalLevel : e.skills[cat].level);
  const tiebreak = e => isPvp ? -e.pvpDeaths : isBoss ? e.totalBossKills : (cat === 'overall' ? e.totalXp : e.skills[cat].xp);
  const sorted = [...all].sort((a, b) =>
    value(b) - value(a) || tiebreak(b) - tiebreak(a) || a.name.localeCompare(b.name));
  const row = (e, rank) => ({
    rank, name: e.name, role: roleFor(e.name, true), combat: e.combat,
    totalLevel: e.totalLevel, totalXp: e.totalXp,
    level: (isBoss || isPvp) ? null : (cat === 'overall' ? e.totalLevel : e.skills[cat].level),
    xp: (isBoss || isPvp) ? null : (cat === 'overall' ? e.totalXp : e.skills[cat].xp),
    kills: (isBoss || isPvp) ? value(e) : null, totalBossKills: e.totalBossKills,
    pvpKills: e.pvpKills, pvpDeaths: e.pvpDeaths,
    you: !!viewerName && e.key === viewerName.toLowerCase(),
  });
  const ranked = sorted.map((e, i) => row(e, i + 1));
  const q = String(search || '').trim().toLowerCase();
  const rows = (q ? ranked.filter(r => r.name.toLowerCase().includes(q)) : ranked).slice(0, 50);
  const you = viewerName ? ranked.find(r => r.you) || null : null;
  return {
    type: 'leaderboard', event: 'board', board: isPvp ? 'pvp' : isBoss ? 'bosses' : 'skills', category: isPvp ? 'kills' : cat,
    rows, you, totalPlayers: ranked.length,
    hiddenYou: !!viewerName && leaderboardHidden.has(viewerName.toLowerCase()),
    updatedAt: leaderboardCache?.at || Date.now(),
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
  return { id: p.id, name: p.name, clan: p.clan || null, x: p.x, y: p.y, z: p.z, facing: p.facing, hp: p.hp, maxHp: p.maxHp, level: p.level, gear: p.gear || null, instanceId: p.instanceId || null, bossId: p.bossId || null, admin: !!p.admin, role: p.role || 'player' };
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
  res.end(JSON.stringify({ ok: true, game: 'SteelScape', players, rooms: rooms.size, listings: listings.size, clans: clans.size, accounts: accounts.size, admins: grantedAdmins.size, instances: instances.size, db: dbMode, uptimeSec: Math.round(process.uptime()) }));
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
    authenticated: false, admin: false, role: 'player', instanceId: null, bossId: null,
    joinedAt: 0, pvpGraceUntil: 0, inPvpZone: false, lastPvpHitAt: 0,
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
      const role = roleFor(name, !!account || action === 'register'); // register claims the account
      const isAdminName = role !== 'player';
      const ownerUnclaimed = OWNER_CALLSIGNS.has(key) && !account;
      if (action === 'status') {
        return send(ws, { type: 'auth', event: 'status', ok: true, name, hasAccount: !!account, hasSave: await hasSaveFor(name), admin: isAdminName, role, ownerUnclaimed });
      }
      if (action === 'register') {
        if (account) return fail('account-exists', 'That callsign already has a password. Log in with it instead.');
        const password = String(msg.password || '');
        if (password.length < 6 || password.length > 128) return fail('weak-password', 'Password must be 6-128 characters.');
        const now = Date.now();
        const acct = { name, passHash: await hashSecret(password), createdAt: now, updatedAt: now };
        accounts.set(key, acct); persistAccount(acct); saveState();
        return send(ws, { type: 'auth', event: 'register', ok: true, name, token: makeToken(name), admin: isAdminName, role });
      }
      if (action === 'login') {
        if (!account) return send(ws, { type: 'auth', event: 'login', ok: false, code: 'no-account', error: 'No password set for that callsign yet.', name, hasSave: await hasSaveFor(name) });
        if (!authFailOk(key)) return fail('locked', 'Too many wrong passwords. Wait a while, then try again.');
        if (!(await verifySecret(String(msg.password || ''), account.passHash))) { authFailed(key); return fail('bad-password', 'Wrong password for that callsign.'); }
        authFails.delete(key);
        return send(ws, { type: 'auth', event: 'login', ok: true, name: account.name, token: makeToken(account.name), admin: isAdminName, role });
      }
      if (action === 'token') {
        const data = account && verifyToken(msg.token, name);
        if (!data) return fail('bad-token', 'Session expired — log in with your password.');
        return send(ws, { type: 'auth', event: 'token', ok: true, name: account.name, token: makeToken(account.name), admin: isAdminName, role });
      }
      if (action === 'change') {
        if (!account) return fail('no-account', 'No password set for that callsign yet.');
        const viaToken = verifyToken(msg.token, name);
        const viaPassword = msg.password ? await verifySecret(String(msg.password), account.passHash) : false;
        if (!viaToken && !viaPassword) { authFailed(key); return fail('bad-password', 'Current password is wrong.'); }
        const password = String(msg.newPassword || '');
        if (password.length < 6 || password.length > 128) return fail('weak-password', 'New password must be 6-128 characters.');
        account.passHash = await hashSecret(password);
        account.updatedAt = Date.now();
        persistAccount(account); saveState();
        return send(ws, { type: 'auth', event: action, ok: true, name: account.name, token: makeToken(account.name), admin: isAdminName, role });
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
      }
      const ban = modActive(modBans, baseName);
      if (ban && !OWNER_CALLSIGNS.has(baseName.toLowerCase())) {
        return send(ws, { type: 'error', code: 'banned',
          error: `Banned${ban.until ? ` until ${new Date(ban.until).toLocaleString()}` : ' permanently'}${ban.reason ? `: ${ban.reason}` : ''}. Appeals are manual — talk to David.` });
      }
      if ([...room(player.room).values()].some(p => p.name && p.name.toLowerCase() === baseName.toLowerCase() && !player.name.includes('~')))
        addFlag(baseName, 'duplicate-session', 'low', 'second concurrent session with same callsign');
      player.role = roleFor(baseName, player.authenticated);
      player.admin = player.role !== 'player';
      const r = room(player.room);
      if (r.size >= MAX_PLAYERS_PER_ROOM) return send(ws, { type: 'error', error: 'room full' });
      if (msg.state) applyState(player, msg.state);
      player.joinedAt = Date.now();
      player.pvpGraceUntil = Date.now() + 10000; // loading protection
      player.inPvpZone = inPvpZone(player.x, player.y);
      r.set(player.id, player);
      send(ws, { type: 'welcome', id: player.id, room: player.room, players: [...r.values()].map(publicPlayer), listings: [...listings.values()], admin: player.admin, role: player.role, ownerUnclaimed: OWNER_CALLSIGNS.has(baseName.toLowerCase()) && !account, authenticated: player.authenticated, friends: player.room === 'world-1' ? friendPayload(baseName) : null });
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
        const mute = modActive(modMutes, player.name);
        if (mute) return send(ws, { type: 'error', code: 'muted', error: `You are muted${mute.until ? ` until ${new Date(mute.until).toLocaleString()}` : ' permanently'}${mute.reason ? `: ${mute.reason}` : ''}` });
        if (chatSettings.slowModeSecs > 0 && player.role === 'player'
            && Date.now() - (player.lastChatAt || 0) < chatSettings.slowModeSecs * 1000)
          return send(ws, { type: 'error', code: 'slow-mode', error: `Slow mode: one message every ${chatSettings.slowModeSecs}s.` });
        let text = clean(msg.text, 240); if (!text) return;
        if (chatSettings.filter) {
          text = text
            .replace(/https?:\/\/\S+/gi, '[link removed]')
            .replace(/\b(free\s*(credits|gold|items)|visit\s+\S+\.(com|net|xyz|io))\b/gi, '[filtered]')
            .replace(/\b(fuck|shit|bitch|cunt|nigger|faggot)\w*/gi, '****');
        }
        player.lastChatAt = Date.now();
        const channel = ['world', 'clan', 'trade'].includes(msg.channel) ? msg.channel : 'world';
        const out = { type: 'chat', channel, from: player.name, fromId: player.id, clan: player.clan, text, at: Date.now() };
        if (channel === 'clan') {
          if (!player.clan) return send(ws, { type: 'error', error: 'not in a clan' });
          for (const p of room(player.room).values()) if (p.clan === player.clan) send(p.ws, out);
        } else {
          recentChat.push({ from: player.name, text, at: Date.now() });
          if (recentChat.length > 30) recentChat.shift();
          broadcast(player.room, out); // includes sender (echo confirms delivery)
        }
        return;
      }

      // ---- trade: relayed to one target player; server does NOT move items.
      // The game client must verify both sides confirmed before swapping.
      case 'trade': {
        if (!rateOk(player, 'trade', 10, 5000)) return send(ws, { type: 'error', error: 'trade rate limited' });
        const freeze = modActive(modFreezes, player.name);
        if (freeze) return send(ws, { type: 'error', code: 'frozen', error: `Trading is frozen for your account${freeze.until ? ` until ${new Date(freeze.until).toLocaleString()}` : ''}${freeze.reason ? `: ${freeze.reason}` : ''}` });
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
        const mFreeze = modActive(modFreezes, player.name);
        if (mFreeze && msg.action !== 'search') return send(ws, { type: 'error', code: 'frozen', error: `Market is frozen for your account${mFreeze.until ? ` until ${new Date(mFreeze.until).toLocaleString()}` : ''}${mFreeze.reason ? `: ${mFreeze.reason}` : ''}` });
        if (msg.action === 'list' && (Number(msg.price) > 10000000 || Number(msg.qty) > 100000))
          addFlag(player.name, 'market-abuse', 'medium', `listed ${clean(msg.item, 48)} x${msg.qty} @ ${msg.price}`);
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
        invalidateLeaderboard();
        void analyzeSaveData(player, msg.data);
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

      // ---- leaderboards: real password accounts with saves only ----
      // ---- PvP warzone: server-relayed, zone-validated. Relay-trusted
      // (clients own HP/inventory), but the server refuses anything
      // outside the marked zone, during grace, or across a huge level gap.
      case 'pvp': {
        if (!rateOk(player, 'pvp', 30, 10000)) return send(ws, { type: 'error', code: 'pvp-rate', error: 'pvp rate limited' });
        const now = Date.now();
        if (msg.action === 'hit') {
          const target = room(player.room).get(String(msg.to || ''));
          const reject = (code, error) => send(ws, { type: 'pvp', event: 'rejected', code, error });
          if (!target || target.id === player.id) return reject('pvp-target', 'Target not online.');
          if (!inPvpZone(player.x, player.y) || !inPvpZone(target.x, target.y)) return reject('pvp-zone', 'PvP is only allowed inside the marked PvP Warzone.');
          if (now < player.pvpGraceUntil || now < target.pvpGraceUntil) return reject('pvp-grace', 'Entry protection — give them a few seconds.');
          if (Math.abs((player.level || 1) - (target.level || 1)) > 20) return reject('pvp-level', 'Level difference too big for PvP (max 20).');
          if (Math.hypot(player.x - target.x, player.y - target.y) > 14) return reject('pvp-range', 'Target out of range.');
          if (now - player.lastPvpHitAt < 500) return reject('pvp-rate', 'Too fast.');
          player.lastPvpHitAt = now;
          if (Number(msg.dmg) > 60) addFlag(player.name, 'pvp-damage', 'high', `sent PvP hit dmg=${msg.dmg} (cap 60)`);
          const dmg = int(msg.dmg, 0, 60);
          return send(target.ws, { type: 'pvp', event: 'hit', from: player.name, fromId: player.id, dmg, weapon: clean(msg.weapon, 48) });
        }
        if (msg.action === 'died') {
          // Victim reports death; carried pack goes to the killer.
          // Worn gear + bank never move. Server checks the victim was
          // actually in the zone; items are relayed, not created.
          if (!inPvpZone(player.x, player.y)) return send(ws, { type: 'pvp', event: 'rejected', code: 'pvp-zone', error: 'Death outside the warzone drops nothing.' });
          const killer = room(player.room).get(String(msg.killerId || ''));
          const items = Array.isArray(msg.items) ? msg.items.slice(0, 28)
            .map(i => ({ item: clean(i.item, 48), qty: int(i.qty, 1, 100000) })).filter(i => i.item) : [];
          if (killer && killer.id !== player.id) {
            send(killer.ws, { type: 'pvp', event: 'loot', from: player.name, fromId: player.id, items });
            broadcast(player.room, { type: 'pvp', event: 'killfeed', killer: killer.name, victim: player.name });
          }
          player.pvpGraceUntil = now + 10000; // respawn protection
          return;
        }
        return send(ws, { type: 'error', error: 'bad pvp action' });
      }

      case 'leaderboard': {
        if (!rateOk(player, 'leaderboard', 20, 10000)) return send(ws, { type: 'error', error: 'leaderboard rate limited' });
        if (msg.action !== 'get') return send(ws, { type: 'error', error: 'bad leaderboard action' });
        try {
          return send(ws, await leaderboardBoard(
            ['bosses', 'pvp'].includes(msg.board) ? msg.board : 'skills',
            clean(msg.category, 32), clean(msg.search, 24), player.name));
        } catch (e) {
          console.error('leaderboard failed:', e.message);
          return send(ws, { type: 'error', error: 'leaderboard unavailable right now' });
        }
      }

      case 'report': {
        if (!rateOk(player, 'report', 5, 60000)) return send(ws, { type: 'error', error: 'report rate limited' });
        const target = clean(msg.to, 24);
        if (!target || target.toLowerCase() === player.name.toLowerCase())
          return send(ws, { type: 'error', error: 'bad report target' });
        const report = {
          id: crypto.randomUUID(), at: Date.now(), from: player.name, target,
          reason: clean(msg.reason, 40) || 'other', detail: clean(msg.detail, 240),
          context: recentChat.slice(-8), reviewed: false,
        };
        playerReports.push(report);
        if (playerReports.length > 500) playerReports = playerReports.slice(-500);
        persistReport(report); saveState();
        return send(ws, { type: 'report', event: 'filed', target });
      }

      // ---- admin (server-verified role: owner > granted admin) ----
      case 'admin': {
        // Re-verify on every action: role can be revoked mid-session.
        player.role = roleFor(player.name, player.authenticated);
        player.admin = player.role !== 'player';
        if (!player.admin) {
          addFlag(player.name, 'admin-attempt', 'medium', `non-admin tried admin action '${clean(msg.action, 32)}'`);
          return send(ws, { type: 'error', code: 'admin-only', error: 'admin only' });
        }
        const targetName = clean(msg.to, 24);
        const targetKey = targetName.toLowerCase();
        const pushRole = name => {
          for (const p of room('world-1').values()) {
            if (!p.name || p.name.toLowerCase() !== name.toLowerCase()) continue;
            p.role = roleFor(p.name, p.authenticated);
            p.admin = p.role !== 'player';
            send(p.ws, { type: 'admin', event: 'role', role: p.role, admin: p.admin });
            broadcast(p.room, { type: 'presence', event: 'update', player: publicPlayer(p) }, p.id);
          }
        };
        const accessList = () => ({
          type: 'admin', event: 'access-list',
          owners: [...OWNER_CALLSIGNS].map(k => accounts.get(k)?.name || k),
          bootstrap: [...BOOTSTRAP_ADMINS].filter(k => !OWNER_CALLSIGNS.has(k))
            .map(k => accounts.get(k)?.name || k),
          admins: [...grantedAdmins.values()]
            .sort((a, b) => a.grantedAt - b.grantedAt)
            .map(a => ({ name: a.name, grantedBy: a.grantedBy, grantedAt: a.grantedAt })),
          hidden: [...leaderboardHidden.values()]
            .map(h => ({ name: h.name, hiddenBy: h.hiddenBy, hiddenAt: h.hiddenAt })),
        });
        if (msg.action === 'announce') {
          const text = clean(msg.text, 240); if (!text) return;
          audit(player.name, 'announce', '', text.slice(0, 80));
          return broadcast(player.room, { type: 'chat', channel: 'world', from: `[ADMIN] ${player.name}`, fromId: player.id, clan: null, text, at: Date.now() });
        }
        if (msg.action === 'kick') {
          const target = onlineByName(targetName);
          if (!target) return send(ws, { type: 'error', error: 'player not online' });
          audit(player.name, 'kick', target.name, '');
          send(target.ws, { type: 'error', code: 'kicked', error: 'kicked by admin' });
          try { target.ws.close(); } catch {}
          return send(ws, { type: 'admin', event: 'kicked', name: target.name });
        }
        if (msg.action === 'hide' || msg.action === 'unhide') {
          const account = accounts.get(targetKey);
          if (!targetName || !account)
            return send(ws, { type: 'error', code: 'admin-unclaimed', error: `${targetName || 'That callsign'} has no password account, so they are not on the leaderboard.` });
          if (msg.action === 'hide') {
            const h = { name: account.name, hiddenBy: player.name, hiddenAt: Date.now() };
            leaderboardHidden.set(targetKey, h); persistHidden(h);
          } else {
            leaderboardHidden.delete(targetKey); deleteHidden(targetKey);
          }
          audit(player.name, msg.action === 'hide' ? 'leaderboard-hide' : 'leaderboard-unhide', account.name, '');
          saveState();
          return send(ws, { type: 'admin', event: msg.action === 'hide' ? 'hidden' : 'unhidden', name: account.name, hidden: accessList().hidden });
        }
        if (msg.action === 'list-hidden') {
          return send(ws, { type: 'admin', event: 'hidden-list', hidden: accessList().hidden });
        }
        // ---- moderation (owner + granted admins; permanent ban and
        // unban are owner-only below) ----
        const modList = () => ({
          type: 'admin', event: 'mod-list',
          flags: cheatFlags.slice(-100).reverse(),
          reports: playerReports.slice(-100).reverse(),
          bans: [...modBans.values()], mutes: [...modMutes.values()], freezes: [...modFreezes.values()],
          chatSettings, audit: auditLog.slice(-60).reverse(),
        });
        if (msg.action === 'mod-list') return send(ws, modList());
        if (msg.action === 'flag-review' || msg.action === 'report-review') {
          const list = msg.action === 'flag-review' ? cheatFlags : playerReports;
          const item = list.find(f => f.id === String(msg.id || ''));
          if (item) {
            item.reviewed = true;
            if (msg.action === 'flag-review') persistFlag(item); else persistReport(item);
            audit(player.name, msg.action, item.target || item.name || '', '');
            saveState();
          }
          return send(ws, modList());
        }
        if (msg.action === 'chat-filter' || msg.action === 'slow-mode') {
          if (msg.action === 'chat-filter') chatSettings.filter = msg.enabled !== false;
          else chatSettings.slowModeSecs = Math.max(0, Math.min(120, int(msg.secs, 0, 120)));
          persistChatSettings(); saveState();
          audit(player.name, msg.action, '', JSON.stringify(chatSettings));
          return send(ws, modList());
        }
        if (['warn', 'mute', 'unmute', 'ban', 'freeze', 'unfreeze'].includes(msg.action)) {
          if (!targetName) return send(ws, { type: 'error', error: 'enter a callsign' });
          if (OWNER_CALLSIGNS.has(targetKey))
            return send(ws, { type: 'error', code: 'admin-owner', error: 'The owner cannot be moderated.' });
          const reason = clean(msg.reason, 160);
          const hours = Math.max(0, Math.min(24 * 365, Number(msg.hours) || 0));
          const until = hours > 0 ? Date.now() + hours * 3600000 : 0;
          if (msg.action === 'ban' && until === 0 && player.role !== 'owner')
            return send(ws, { type: 'error', code: 'owner-only', error: 'Permanent bans are owner-only. Pick a duration.' });
          const entry = { name: accounts.get(targetKey)?.name || targetName, until, reason, by: player.name, at: Date.now() };
          const online = onlineByName(targetName);
          if (msg.action === 'warn') {
            if (online) send(online.ws, { type: 'admin', event: 'warned', from: player.name, reason });
          } else if (msg.action === 'mute') {
            modMutes.set(targetKey, entry); persistMod('mod_mutes', entry);
            if (online) send(online.ws, { type: 'admin', event: 'muted', until, reason });
          } else if (msg.action === 'unmute') {
            modMutes.delete(targetKey); deleteMod('mod_mutes', targetKey);
          } else if (msg.action === 'freeze') {
            modFreezes.set(targetKey, entry); persistMod('mod_freezes', entry);
            if (online) send(online.ws, { type: 'admin', event: 'frozen', until, reason });
          } else if (msg.action === 'unfreeze') {
            modFreezes.delete(targetKey); deleteMod('mod_freezes', targetKey);
          } else if (msg.action === 'ban') {
            modBans.set(targetKey, entry); persistMod('mod_bans', entry);
            if (online) {
              send(online.ws, { type: 'error', code: 'banned', error: `Banned${until ? ` until ${new Date(until).toLocaleString()}` : ' permanently'}${reason ? `: ${reason}` : ''}` });
              try { online.ws.close(); } catch {}
            }
          }
          audit(player.name, `mod-${msg.action}`, entry.name, `${reason}${until ? ` until ${new Date(until).toISOString()}` : msg.action === 'ban' || msg.action === 'mute' ? ' permanent' : ''}`);
          saveState();
          return send(ws, { ...modList(), event: 'mod-done', action: msg.action, name: entry.name });
        }
        if (msg.action === 'unban') {
          if (player.role !== 'owner')
            return send(ws, { type: 'error', code: 'owner-only', error: 'Unbanning is owner-only.' });
          modBans.delete(targetKey); deleteMod('mod_bans', targetKey);
          audit(player.name, 'mod-unban', targetName, '');
          saveState();
          return send(ws, { ...modList(), event: 'mod-done', action: 'unban', name: targetName });
        }
        // Grant / revoke / list: owner only. Granted admins cannot
        // promote anyone or touch the owner.
        if (player.role !== 'owner')
          return send(ws, { type: 'error', code: 'owner-only', error: 'Only the owner can grant or revoke admin access.' });
        if (msg.action === 'list') return send(ws, accessList());
        if (msg.action === 'grant') {
          const account = accounts.get(targetKey);
          if (!targetName || !account)
            return send(ws, { type: 'error', code: 'admin-unclaimed', error: `${targetName || 'That callsign'} must set a password first — admin access is tied to their password account, not just a name.` });
          if (OWNER_CALLSIGNS.has(targetKey))
            return send(ws, { type: 'error', code: 'admin-owner', error: `${account.name} is already the owner.` });
          const grant = { name: account.name, grantedBy: player.name, grantedAt: Date.now() };
          grantedAdmins.set(targetKey, grant); persistAdminGrant(grant); saveState();
          audit(player.name, 'admin-grant', account.name, '');
          pushRole(account.name);
          return send(ws, { ...accessList(), event: 'granted', name: account.name });
        }
        if (msg.action === 'revoke') {
          if (OWNER_CALLSIGNS.has(targetKey))
            return send(ws, { type: 'error', code: 'admin-owner', error: 'The owner cannot be revoked in-game.' });
          if (BOOTSTRAP_ADMINS.has(targetKey) && !grantedAdmins.has(targetKey))
            return send(ws, { type: 'error', code: 'admin-bootstrap', error: `${targetName} is an admin from the ADMIN_CALLSIGNS server setting — remove them there.` });
          const existing = grantedAdmins.get(targetKey);
          if (!existing)
            return send(ws, { type: 'error', code: 'admin-not-admin', error: `${targetName || 'That callsign'} is not a granted admin.` });
          grantedAdmins.delete(targetKey); deleteAdminGrant(targetKey); saveState();
          audit(player.name, 'admin-revoke', existing.name, '');
          pushRole(existing.name); // takes effect immediately if online
          return send(ws, { ...accessList(), event: 'revoked', name: existing.name });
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

/* PvP Warzone: the ONLY place players can fight players. East of
   Checkpoint Delta. Client mirrors these bounds for signs/map/skull. */
const PVP_ZONE = { x0: 90, x1: 136, y0: 28, y1: 80 };
const inPvpZone = (x, y) => x >= PVP_ZONE.x0 && x < PVP_ZONE.x1 && y >= PVP_ZONE.y0 && y < PVP_ZONE.y1;
function applyState(p, s) {
  if (!s || typeof s !== 'object') return;
  if ('x' in s) p.x = num(s.x, -1000, 2000);
  if ('y' in s) p.y = num(s.y, -1000, 2000);
  if (p.name && p.joinedAt && ('x' in s || 'y' in s)) {
    const nowMs = Date.now();
    if (p.lastPosAt && nowMs - p.lastPosAt < 2000) {
      const jump = Math.hypot(p.x - (p.lastX ?? p.x), p.y - (p.lastY ?? p.y));
      const secs = Math.max((nowMs - p.lastPosAt) / 1000, 0.05);
      // Run speed is ~7 tiles/s; dropships/respawns are big jumps but
      // rare — flag only repeated impossible speed (dedupe handles one-offs
      // becoming a single low flag; severity rises via evidence review).
      if (jump > 25 && jump / secs > 40) addFlag(p.name, 'teleport', jump > 120 ? 'medium' : 'low', `moved ${Math.round(jump)} tiles in ${secs.toFixed(1)}s`);
    }
    if (p.x < -2 || p.x > 346 || p.y < -2 || p.y > 234)
      addFlag(p.name, 'out-of-bounds', 'medium', `position ${Math.round(p.x)},${Math.round(p.y)}`);
    p.lastX = p.x; p.lastY = p.y; p.lastPosAt = nowMs;
  }
  const nowInZone = inPvpZone(p.x, p.y);
  if (nowInZone && !p.inPvpZone && p.joinedAt) p.pvpGraceUntil = Math.max(p.pvpGraceUntil, Date.now() + 5000); // entry protection
  p.inPvpZone = nowInZone;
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
