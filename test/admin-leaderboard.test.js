// Local test: owner/admin roles, grant/revoke, leaderboard (real
// password accounts with saves only). File fallback, no Neon needed.
'use strict';
const { spawn } = require('child_process');
const WebSocket = require('ws');
const fs = require('fs');
const os = require('os');
const PORT = 34569;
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
// OSRS XP table (mirrors game + server)
const XP = [0, 0]; { let pts = 0; for (let l = 1; l < 99; l++) { pts += Math.floor(l + 300 * Math.pow(2, l / 7)); XP[l + 1] = Math.floor(pts / 4); } }
const SKILLS = ['marksmanship','firepower','armor','vitality','hacking','engineering','scavenging','medic','mobility','fishing','cooking','woodcutting','firemaking','mining','smithing','crafting','farming','thieving','hunter','chemistry','construction','bounty'];
function saveFor(name, levels, bossKillsById) {
  const xp = {};
  for (const id of SKILLS) xp[id] = XP[levels[id] || 1] || 0;
  return { name, xp, bossKills: {}, bossKillsById, credits: 100 };
}
async function registerJoin(name, password) {
  const c = client(); await c.ready;
  c.send({ type: 'auth', action: 'register', name, password });
  const reg = await c.waitFor(m => m.type === 'auth' && m.event === 'register');
  c.send({ type: 'join', name, room: 'world-1', authToken: reg.token });
  const welcome = await c.waitFor(m => m.type === 'welcome');
  return { c, reg, welcome };
}

(async () => {
  const stateFile = os.tmpdir() + '/steelscape-admin-lb-test-state.json';
  try { fs.unlinkSync(stateFile); } catch {}
  const env = { ...process.env, PORT: String(PORT), STEELSCAPE_STATE_FILE: stateFile, OWNER_CALLSIGNS: 'drahmah' };
  delete env.DATABASE_URL; delete env.AUTH_SECRET; delete env.ADMIN_CALLSIGNS;
  const srv = spawn('node', ['server.js'], { env, cwd: __dirname + '/..' });
  let booted = false;
  srv.stdout.on('data', d => { if (d.toString().includes('listening')) booted = true; });
  srv.stderr.on('data', d => process.stderr.write(d));
  for (let i = 0; i < 50 && !booted; i++) await wait(100);
  check('server boots', booted);

  // owner unclaimed warning flag
  const probe = client(); await probe.ready;
  probe.send({ type: 'auth', action: 'status', name: 'DrahMah' });
  const st = await probe.waitFor(m => m.type === 'auth' && m.event === 'status');
  check('status flags owner callsign unclaimed', !!st && st.ownerUnclaimed === true && st.hasAccount === false);
  probe.ws.close();

  // unauthenticated DrahMah (unclaimed) gets NO admin
  const impostor = client(); await impostor.ready;
  impostor.send({ type: 'join', name: 'DrahMah', room: 'world-1' });
  const impWelcome = await impostor.waitFor(m => m.type === 'welcome');
  check('unclaimed owner name without password = player role, no admin',
    !!impWelcome && impWelcome.role === 'player' && impWelcome.admin === false && impWelcome.ownerUnclaimed === true);
  impostor.send({ type: 'admin', action: 'announce', text: 'hax' });
  const impErr = await impostor.waitFor(m => m.type === 'error');
  check('unauthenticated admin action rejected', !!impErr && impErr.code === 'admin-only');
  // unclaimed save must never reach the leaderboard
  impostor.send({ type: 'save', data: saveFor('DrahMah', { marksmanship: 99 }, { mech: 999 }) });
  await impostor.waitFor(m => m.type === 'saved');
  impostor.ws.close();

  // owner claims with password
  const { c: owner, reg: ownerReg, welcome: ownerWelcome } = await registerJoin('DrahMah', 'ownerpass1');
  check('owner register role=owner', !!ownerReg && ownerReg.role === 'owner' && ownerReg.admin === true);
  check('owner welcome role=owner', !!ownerWelcome && ownerWelcome.role === 'owner' && ownerWelcome.admin === true);

  // two more real players + one claimed-but-no-save + NPC-ish unclaimed
  const { c: side, welcome: sideWelcome } = await registerJoin('Sidekick', 'sidekick1');
  check('regular player welcome role=player, no admin', !!sideWelcome && sideWelcome.role === 'player' && sideWelcome.admin === false);
  const { c: rival } = await registerJoin('Rival', 'rivalpass1');
  const { c: nosave } = await registerJoin('NoSaveNed', 'nedpass123');
  nosave.ws.close();
  const npc = client(); await npc.ready;
  npc.send({ type: 'join', name: 'Cpl. Wren', room: 'world-1' });
  await npc.waitFor(m => m.type === 'welcome');
  npc.send({ type: 'save', data: saveFor('Cpl. Wren', { marksmanship: 99, fishing: 99 }, { queen: 500 }) });
  await npc.waitFor(m => m.type === 'saved');
  npc.ws.close();

  // saves: owner total level beats sidekick; rival best fishing + mech KC
  owner.send({ type: 'save', data: saveFor('DrahMah', { marksmanship: 50, firepower: 40, armor: 40, vitality: 45, fishing: 30 }, { mech: 5, queen: 2 }) });
  await owner.waitFor(m => m.type === 'saved');
  side.send({ type: 'save', data: saveFor('Sidekick', { marksmanship: 50, fishing: 60 }, { mech: 12 }) });
  await side.waitFor(m => m.type === 'saved');
  rival.send({ type: 'save', data: saveFor('Rival', { marksmanship: 20, fishing: 80 }, { mech: 3, vex: 9 }) });
  await rival.waitFor(m => m.type === 'saved');

  async function board(c, boardName, category, search) {
    c.send({ type: 'leaderboard', action: 'get', board: boardName, category, search: search || '' });
    return c.waitFor(m => m.type === 'leaderboard' && m.event === 'board' && m.board === boardName && m.category === category);
  }
  const overall = await board(side, 'skills', 'overall');
  check('overall board: only 3 real accounts (no NPC/unclaimed/no-save)',
    !!overall && overall.totalPlayers === 3 && overall.rows.length === 3 &&
    !overall.rows.some(r => /Wren|NoSave/.test(r.name)));
  check('overall order owner > sidekick > rival by total level',
    overall.rows.map(r => r.name).join(',') === 'DrahMah,Sidekick,Rival');
  check('owner badge role on board + you highlight/rank',
    overall.rows[0].role === 'owner' && overall.you && overall.you.name === 'Sidekick' && overall.you.rank === 2);
  const fishing = await board(side, 'skills', 'fishing');
  check('per-skill fishing board order rival > sidekick > owner',
    fishing.rows.map(r => r.name).join(',') === 'Rival,Sidekick,DrahMah' && fishing.rows[0].level === 80);
  const bosses = await board(owner, 'bosses', 'total');
  check('boss total board order sidekick(12) = rival(12, tie total) then owner(7)',
    bosses.rows[2].name === 'DrahMah' && bosses.rows[2].kills === 7 &&
    bosses.rows.slice(0, 2).every(r => r.kills === 12));
  const mech = await board(owner, 'bosses', 'mech');
  check('per-boss mech board sidekick first with 12',
    mech.rows[0].name === 'Sidekick' && mech.rows[0].kills === 12);
  const search = await board(owner, 'skills', 'overall', 'riv');
  check('search by callsign keeps true rank', search.rows.length === 1 && search.rows[0].name === 'Rival' && search.rows[0].rank === 3);

  // non-admin cannot grant / announce / list
  side.send({ type: 'admin', action: 'grant', to: 'Rival' });
  const sideGrant = await side.waitFor(m => m.type === 'error');
  check('non-admin grant rejected', !!sideGrant && sideGrant.code === 'admin-only');
  side.send({ type: 'admin', action: 'list' });
  const sideList = await side.waitFor(m => m.type === 'error');
  check('non-admin access list rejected', !!sideList && sideList.code === 'admin-only');

  // owner grant to unclaimed callsign rejected clearly
  owner.send({ type: 'admin', action: 'grant', to: 'GhostName' });
  const ghost = await owner.waitFor(m => m.type === 'error');
  check('grant to unclaimed callsign rejected with password message',
    !!ghost && ghost.code === 'admin-unclaimed' && /password/i.test(ghost.error));

  // owner grants Sidekick (online) -> immediate role push
  owner.send({ type: 'admin', action: 'grant', to: 'sidekick' });
  const granted = await owner.waitFor(m => m.type === 'admin' && m.event === 'granted');
  check('owner grants admin (case-insensitive), list returned',
    !!granted && granted.name === 'Sidekick' && granted.admins.some(a => a.name === 'Sidekick' && a.grantedBy === 'DrahMah'));
  const rolePush = await side.waitFor(m => m.type === 'admin' && m.event === 'role');
  check('granted admin gets immediate role push online', !!rolePush && rolePush.role === 'admin' && rolePush.admin === true);

  // granted admin: announce works, grant/list/revoke-owner do not
  side.send({ type: 'admin', action: 'announce', text: 'event soon' });
  const ann = await rival.waitFor(m => m.type === 'chat' && /ADMIN/.test(m.from || ''));
  check('granted admin can announce', !!ann);
  side.send({ type: 'admin', action: 'grant', to: 'Rival' });
  const sideGrant2 = await side.waitFor(m => m.type === 'error');
  check('granted admin cannot grant others', !!sideGrant2 && sideGrant2.code === 'owner-only');
  side.send({ type: 'admin', action: 'revoke', to: 'DrahMah' });
  const sideRevoke = await side.waitFor(m => m.type === 'error');
  check('granted admin cannot revoke owner', !!sideRevoke && sideRevoke.code === 'owner-only');
  owner.send({ type: 'admin', action: 'revoke', to: 'DrahMah' });
  const ownerRevoke = await owner.waitFor(m => m.type === 'error');
  check('owner cannot be revoked in-game', !!ownerRevoke && ownerRevoke.code === 'admin-owner');

  // hide cheater from leaderboard (admin), then unhide (owner)
  side.send({ type: 'admin', action: 'hide', to: 'Rival' });
  const hidden = await side.waitFor(m => m.type === 'admin' && m.event === 'hidden');
  check('admin can hide player from leaderboard', !!hidden && hidden.name === 'Rival');
  const afterHide = await board(owner, 'skills', 'overall');
  check('hidden player excluded from board', afterHide.totalPlayers === 2 && !afterHide.rows.some(r => r.name === 'Rival'));
  const rivalView = await board(rival, 'skills', 'overall');
  check('hidden player told they are hidden, no you-row', rivalView.hiddenYou === true && rivalView.you === null);
  owner.send({ type: 'admin', action: 'unhide', to: 'Rival' });
  check('owner unhides', !!(await owner.waitFor(m => m.type === 'admin' && m.event === 'unhidden')));
  const afterUnhide = await board(owner, 'skills', 'overall');
  check('unhidden player back on board', afterUnhide.totalPlayers === 3);

  // revoke: immediate push + next join has no admin
  owner.send({ type: 'admin', action: 'revoke', to: 'Sidekick' });
  const revoked = await owner.waitFor(m => m.type === 'admin' && m.event === 'revoked');
  check('owner revokes admin', !!revoked && revoked.admins.length === 0);
  const revokePush = await side.waitFor(m => m.type === 'admin' && m.event === 'role');
  check('revoked admin gets immediate role push', !!revokePush && revokePush.role === 'player' && revokePush.admin === false);
  side.send({ type: 'admin', action: 'announce', text: 'still admin?' });
  const afterRevoke = await side.waitFor(m => m.type === 'error');
  check('revoked admin actions rejected immediately', !!afterRevoke && afterRevoke.code === 'admin-only');

  // audit log persisted in file state
  await wait(1200);
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const actions = (state.auditLog || []).map(a => a.action);
  check('audit log records grant/revoke/hide/unhide/announce',
    ['admin-grant', 'admin-revoke', 'leaderboard-hide', 'leaderboard-unhide', 'announce'].every(a => actions.includes(a)));

  owner.ws.close(); side.ws.close(); rival.ws.close();
  srv.kill();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
