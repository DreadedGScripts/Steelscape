// Local test: PvP warzone validation + cheat detection + moderation.
// File fallback, no Neon needed.
'use strict';
const { spawn } = require('child_process');
const WebSocket = require('ws');
const fs = require('fs');
const os = require('os');
const PORT = 34570;
const URL = `ws://127.0.0.1:${PORT}`;
let passed = 0, failed = 0;
const check = (name, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); ok ? passed++ : failed++; };
const wait = ms => new Promise(r => setTimeout(r, ms));
function client() {
  const ws = new WebSocket(URL);
  const inbox = [];
  ws.on('message', d => { try { inbox.push(JSON.parse(d.toString())); } catch {} });
  const ready = new Promise(r => ws.on('open', r));
  async function waitFor(pred, timeout = 15000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const i = inbox.findIndex(pred);
      if (i >= 0) return inbox.splice(i, 1)[0];
      await wait(20);
    }
    return null;
  }
  return { ws, ready, waitFor, send: o => ws.send(JSON.stringify(o)) };
}
const SKILLS = ['marksmanship','firepower','armor','vitality','hacking','engineering','scavenging','medic','mobility','fishing','cooking','woodcutting','firemaking','mining','smithing','crafting','farming','thieving','hunter','chemistry','construction','bounty'];
const xpFor = lvl => { let pts = 0; const t = [0, 0]; for (let l = 1; l < 99; l++) { pts += Math.floor(l + 300 * Math.pow(2, l / 7)); t[l + 1] = Math.floor(pts / 4); } return t[lvl] || 0; };
function saveFor(name, marksmanship, credits, pvp) {
  const xp = {};
  for (const id of SKILLS) xp[id] = id === 'marksmanship' ? xpFor(marksmanship) : 0;
  return { name, xp, bossKills: {}, bossKillsById: {}, credits, pvp: pvp || { kills: 0, deaths: 0 } };
}
async function registerJoin(name, password, state) {
  const c = client(); await c.ready;
  c.send({ type: 'auth', action: 'register', name, password });
  const reg = await c.waitFor(m => m.type === 'auth' && m.event === 'register');
  c.send({ type: 'join', name, room: 'world-1', authToken: reg.token, state });
  const welcome = await c.waitFor(m => m.type === 'welcome');
  return { c, reg, welcome };
}

(async () => {
  const stateFile = os.tmpdir() + '/steelscape-pvp-mod-test-state.json';
  try { fs.unlinkSync(stateFile); } catch {}
  const env = { ...process.env, PORT: String(PORT), STEELSCAPE_STATE_FILE: stateFile, OWNER_CALLSIGNS: 'drahmah' };
  delete env.DATABASE_URL; delete env.AUTH_SECRET; delete env.ADMIN_CALLSIGNS;
  const srv = spawn('node', ['server.js'], { env, cwd: __dirname + '/..' });
  let booted = false;
  srv.stdout.on('data', d => { if (d.toString().includes('listening')) booted = true; });
  srv.stderr.on('data', d => process.stderr.write(d));
  for (let i = 0; i < 50 && !booted; i++) await wait(100);
  check('server boots', booted);

  const { c: owner } = await registerJoin('DrahMah', 'ownerpass1', { x: 74, y: 54, level: 30 });
  // two fighters inside the warzone (x90-136, y28-80), similar level
  const { c: alpha, welcome: alphaW } = await registerJoin('Alpha', 'alphapass1', { x: 100, y: 54, level: 30 });
  const { c: bravo, welcome: bravoW } = await registerJoin('Bravo', 'bravopass1', { x: 103, y: 54, level: 32 });
  const alphaId = alphaW.id, bravoId = bravoW.id;
  check('fighters joined', !!alphaId && !!bravoId);

  // entry grace: immediate hit rejected
  alpha.send({ type: 'pvp', action: 'hit', to: bravoId, dmg: 10 });
  const grace = await alpha.waitFor(m => m.type === 'pvp' && m.event === 'rejected');
  check('PvP hit during entry grace rejected', !!grace && grace.code === 'pvp-grace');

  // outside zone: move alpha west, wait out grace, hit rejected by zone
  alpha.send({ type: 'state', x: 74, y: 54, level: 30 });
  await wait(10500); // join grace 10s
  alpha.send({ type: 'pvp', action: 'hit', to: bravoId, dmg: 10 });
  const zone = await alpha.waitFor(m => m.type === 'pvp' && m.event === 'rejected');
  check('PvP hit from outside warzone rejected', !!zone && zone.code === 'pvp-zone');

  // back inside (entry grace 5s), then a real hit lands
  alpha.send({ type: 'state', x: 100, y: 54, level: 30 });
  await wait(5300);
  alpha.send({ type: 'pvp', action: 'hit', to: bravoId, dmg: 50 });
  const hit = await bravo.waitFor(m => m.type === 'pvp' && m.event === 'hit');
  check('PvP hit inside warzone relayed', !!hit && hit.dmg === 50 && hit.from === 'Alpha');

  // death drops carried pack to killer + killfeed
  bravo.send({ type: 'pvp', action: 'died', killerId: alphaId, items: [{ item: 'stim', qty: 3 }, { item: 'scrap', qty: 10 }] });
  const loot = await alpha.waitFor(m => m.type === 'pvp' && m.event === 'loot');
  check('PvP death loot relayed to killer', !!loot && loot.from === 'Bravo' && loot.items.length === 2);
  const feed = await owner.waitFor(m => m.type === 'pvp' && m.event === 'killfeed');
  check('killfeed broadcast', !!feed && feed.killer === 'Alpha' && feed.victim === 'Bravo');

  // level gap protection
  const { c: noob, welcome: noobW } = await registerJoin('Noob', 'noobpass12', { x: 101, y: 54, level: 3 });
  await wait(10500); // join grace
  alpha.send({ type: 'pvp', action: 'hit', to: noobW.id, dmg: 10 });
  const lvl = await alpha.waitFor(m => m.type === 'pvp' && m.event === 'rejected');
  check('PvP level gap >20 rejected', !!lvl && lvl.code === 'pvp-level');
  noob.ws.close();

  // ---- cheat detection ----
  // legit save first, then impossible jump
  const { c: cheater } = await registerJoin('Cheater', 'cheatpass1', { x: 74, y: 54, level: 10 });
  cheater.send({ type: 'save', data: saveFor('Cheater', 10, 500) });
  await cheater.waitFor(m => m.type === 'saved');
  await wait(300);
  const huge = saveFor('Cheater', 99, 900000000);
  for (const id of SKILLS) huge.xp[id] = xpFor(99);
  cheater.send({ type: 'save', data: huge });
  await cheater.waitFor(m => m.type === 'saved');
  await wait(500);
  owner.send({ type: 'admin', action: 'mod-list' });
  const mod1 = await owner.waitFor(m => m.type === 'admin' && m.event === 'mod-list');
  const cheaterFlags = (mod1?.flags || []).filter(f => f.name === 'Cheater');
  check('impossible XP/credit jump flagged', cheaterFlags.some(f => f.type === 'xp-rate' || f.type === 'credit-rate'));
  check('no pvp-damage flag for legit hit', !(mod1?.flags || []).some(f => f.type === 'pvp-damage'));

  // legit player save not flagged
  alpha.send({ type: 'save', data: saveFor('Alpha', 30, 2000, { kills: 1, deaths: 0 }) });
  await alpha.waitFor(m => m.type === 'saved');
  alpha.send({ type: 'save', data: saveFor('Alpha', 31, 2600, { kills: 1, deaths: 0 }) });
  await alpha.waitFor(m => m.type === 'saved');
  await wait(400);
  owner.send({ type: 'admin', action: 'mod-list' });
  const mod2 = await owner.waitFor(m => m.type === 'admin' && m.event === 'mod-list');
  check('legit save progression not flagged for xp/credits',
    !(mod2?.flags || []).some(f => f.name === 'Alpha' && (f.type === 'xp-rate' || f.type === 'credit-rate')));

  // high-severity auto-hide: Cheater off leaderboard, Alpha on PvP board
  bravo.send({ type: 'save', data: saveFor('Bravo', 32, 1500, { kills: 0, deaths: 1 }) });
  await bravo.waitFor(m => m.type === 'saved');
  owner.send({ type: 'leaderboard', action: 'get', board: 'skills', category: 'overall', search: '' });
  const board = await owner.waitFor(m => m.type === 'leaderboard');
  check('high-severity cheater auto-hidden from leaderboard',
    !!board && !board.rows.some(r => r.name === 'Cheater') && board.rows.some(r => r.name === 'Alpha'));
  owner.send({ type: 'leaderboard', action: 'get', board: 'pvp', category: 'kills', search: '' });
  const pvpBoard = await owner.waitFor(m => m.type === 'leaderboard' && m.board === 'pvp');
  check('PvP leaderboard ranks real accounts by kills',
    !!pvpBoard && pvpBoard.rows[0]?.name === 'Alpha' && pvpBoard.rows[0]?.pvpKills === 1);

  await wait(600);
  bravo.send({ type: 'pvp', action: 'hit', to: alphaId, dmg: 999 });
  const clampHit = await alpha.waitFor(m => m.type === 'pvp' && m.event === 'hit');
  check('impossible PvP dmg clamped to 60', !!clampHit && clampHit.dmg === 60);
  await wait(400);
  owner.send({ type: 'admin', action: 'mod-list' });
  const modDmg = await owner.waitFor(m => m.type === 'admin' && m.event === 'mod-list');
  check('PvP dmg 999 flagged high + auto-hidden',
    (modDmg?.flags || []).some(f => f.name === 'Bravo' && f.type === 'pvp-damage' && f.severity === 'high'));
  owner.send({ type: 'leaderboard', action: 'get', board: 'pvp', category: 'kills', search: '' });
  const pvpBoard2 = await owner.waitFor(m => m.type === 'leaderboard' && m.board === 'pvp');
  check('high-severity PvP flag auto-hides from board', !!pvpBoard2 && !pvpBoard2.rows.some(r => r.name === 'Bravo'));
  owner.send({ type: 'admin', action: 'unhide', to: 'Bravo' });
  await owner.waitFor(m => m.type === 'admin' && m.event === 'unhidden');

  // ---- moderation ----
  // non-admin cannot moderate
  alpha.send({ type: 'admin', action: 'ban', to: 'Bravo', hours: 24, reason: 'test' });
  const noAdmin = await alpha.waitFor(m => m.type === 'error');
  check('non-admin moderation rejected', !!noAdmin && noAdmin.code === 'admin-only');

  // report creates queue entry
  alpha.send({ type: 'report', to: 'Cheater', reason: 'cheating', detail: 'maxed overnight' });
  const filed = await alpha.waitFor(m => m.type === 'report' && m.event === 'filed');
  check('player report filed', !!filed);
  owner.send({ type: 'admin', action: 'mod-list' });
  const mod3 = await owner.waitFor(m => m.type === 'admin' && m.event === 'mod-list');
  check('report in moderation queue', (mod3?.reports || []).some(r => r.target === 'Cheater' && r.reason === 'cheating'));

  // mute blocks chat server-side
  owner.send({ type: 'admin', action: 'mute', to: 'Bravo', hours: 1, reason: 'spam' });
  const muteDone = await owner.waitFor(m => m.type === 'admin' && m.event === 'mod-done');
  check('owner mutes Bravo', !!muteDone && muteDone.action === 'mute');
  bravo.send({ type: 'chat', channel: 'world', text: 'hello?' });
  const mutedErr = await bravo.waitFor(m => m.type === 'error' && m.code === 'muted');
  check('muted chat blocked server-side with reason', !!mutedErr && /spam/.test(mutedErr.error));
  owner.send({ type: 'admin', action: 'unmute', to: 'Bravo' });
  await owner.waitFor(m => m.type === 'admin' && m.event === 'mod-done');

  // chat filter strips links
  alpha.send({ type: 'chat', channel: 'world', text: 'free credits at https://scam.example.com now' });
  const chatMsg = await bravo.waitFor(m => m.type === 'chat' && m.from === 'Alpha');
  check('chat filter removes scam link', !!chatMsg && !chatMsg.text.includes('scam.example.com'));

  // timed ban blocks join; expiry/unban restores
  owner.send({ type: 'admin', action: 'ban', to: 'Cheater', hours: 24, reason: 'cheating' });
  await owner.waitFor(m => m.type === 'admin' && m.event === 'mod-done');
  await wait(300);
  const cheater2 = client(); await cheater2.ready;
  cheater2.send({ type: 'auth', action: 'login', name: 'Cheater', password: 'cheatpass1' });
  const login = await cheater2.waitFor(m => m.type === 'auth' && m.event === 'login');
  cheater2.send({ type: 'join', name: 'Cheater', room: 'world-1', authToken: login?.token });
  const banned = await cheater2.waitFor(m => m.type === 'error' && m.code === 'banned');
  check('banned account cannot join, reason shown', !!banned && /cheating/.test(banned.error));
  cheater2.ws.close();
  owner.send({ type: 'admin', action: 'unban', to: 'Cheater' });
  await owner.waitFor(m => m.type === 'admin' && m.event === 'mod-done');
  const cheater3 = client(); await cheater3.ready;
  cheater3.send({ type: 'auth', action: 'login', name: 'Cheater', password: 'cheatpass1' });
  const login3 = await cheater3.waitFor(m => m.type === 'auth' && m.event === 'login');
  cheater3.send({ type: 'join', name: 'Cheater', room: 'world-1', authToken: login3?.token });
  const back = await cheater3.waitFor(m => m.type === 'welcome');
  check('unbanned account can join again', !!back);
  cheater3.ws.close();

  // audit log records moderation
  owner.send({ type: 'admin', action: 'mod-list' });
  const mod4 = await owner.waitFor(m => m.type === 'admin' && m.event === 'mod-list');
  check('audit log records ban/mute/unban',
    (mod4?.audit || []).some(a => a.action === 'mod-ban') &&
    (mod4?.audit || []).some(a => a.action === 'mod-mute') &&
    (mod4?.audit || []).some(a => a.action === 'mod-unban'));

  // persistence: state file holds bans/flags/reports
  await wait(800);
  const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  check('flags/reports persisted to state file',
    Array.isArray(raw.cheatFlags) && raw.cheatFlags.length > 0 &&
    Array.isArray(raw.playerReports) && raw.playerReports.length > 0);

  for (const c of [owner, alpha, bravo, cheater]) try { c.ws.close(); } catch {}
  srv.kill();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
