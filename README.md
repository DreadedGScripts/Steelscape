<div align="center">

# ⚔️ STEELSCAPE

### The old-school grind. The modern battlefield.

**A futuristic military MMORPG that runs in your browser — no download, no install, just deploy.**

## ▶️ [PLAY NOW — steelscape.onrender.com](https://steelscape.onrender.com)

*PC-first · Mobile-friendly · Free to play · Your soldier saves automatically*

![Node](https://img.shields.io/badge/Node-%E2%89%A518-339933?logo=node.js&logoColor=white)
![Three.js](https://img.shields.io/badge/3D-Three.js-000000?logo=three.js&logoColor=white)
![Postgres](https://img.shields.io/badge/DB-Neon_Postgres-00E599?logo=postgresql&logoColor=white)
![Render](https://img.shields.io/badge/Hosted_on-Render-46E3B7?logo=render&logoColor=white)
![Status](https://img.shields.io/badge/status-in_development-orange)

</div>

---

> **You start with a knife.**
> **You end up hunting bosses for pets, flipping rares on the market, and watching your back in the warzone.**
>
> SteelScape takes everything that made old-school MMOs addictive — 99-level skills, rare drops, boss pets, a player-driven market, that one item that's always one drop away — and rebuilds it around modern warfare. Plate carriers instead of plate armour. Altyn helmets and ghillie suits instead of robes. Rifles with attachments instead of bows. Gangs holding territory instead of goblins in a field.

---

## 🔥 Why you'll stay

### 🎯 Fighting that makes you think
Tap an enemy and watch numbers? Not here. Every fight is a decision:
- **Enemy weaknesses** — bring the right gun for the job
- **Cover & flank bonuses** — where you stand matters
- **Sniper glint** — see it, move, or eat the shot
- **Interruptible charged specials** — stop the big attack or pay for it
- **Mid-fight stims & armour plates**, kill streaks, headshots, boss final-kill slow-mo

### 👑 Bosses worth farming
**14 bosses** with phases, telegraphed specials and glowing weak points. Honest drop rates, legendary uniques, a **pet from every boss**, and a collection log that shows exactly what you're still missing. Bring friends — boss instances with invites are built in.

### 📈 22 skills to 99
Marksmanship, Firepower, Hacking, Slayer… plus Fishing, Cooking, Mining, Smithing, Farming, Thieving, Hunter, Chemistry, Construction and more. Fish feed Cooking. Ore feeds Smithing. Herbs feed Chemistry. Every skill has training spots, a guide, and a reason to exist.

### 🏙️ A world that feels alive
**7 full towns** with walls, markets, banks, inns and gardens. Walkable buildings with upper floors. Roads, bridges, caves, climbable hills, an island coastline, supply drops falling from the sky. Four **gangs** — Rust Reapers, Neon Vultures, Iron Covenant, Hollow Jackals — patrol their turf, talk trash, and fight each other whether you're watching or not.

### 💰 A real player economy
Trade face-to-face. List gear on the **Market Exchange** and get paid while you're offline. Attachment drops — suppressors, scopes, drum mags, lasers — change how your gun plays *and* how it looks. Chase the rare, flip the market, flex the 99 title in town.

### ☠️ The Warzone
One marked region. Real players. Better loot. Die and you drop what you're carrying — worn gear stays safe, pride doesn't. K/D tracked on the leaderboard for everyone to see.

### 🏆 Leaderboards that mean something
Skills, Bosses and PvP boards built by the server from **real player accounts only**. No NPCs. No filler names. If you're ranked, you earned it.

---

## 🎮 Jump in

1. Open **[steelscape.onrender.com](https://steelscape.onrender.com)** *(first load can take ~1 minute while the free server wakes)*
2. Pick a callsign, set a password to claim it, create your soldier
3. Run the tutorial, grab your knife kit, take your first contract at the FOB
4. Train, loot, gear up — then go see what's east of Checkpoint Delta

| Action | PC | Mobile |
| --- | --- | --- |
| Move | Click ground / WASD | Tap ground |
| Attack / interact | Click target | Tap target |
| Options | Right-click | Long-press |
| Camera | Q / E, scroll zoom | Drag + pinch |
| Reload / Take all / Map | G / X / M | On-screen buttons |

Enemies are passive until you attack them — outside the warzone, a plain click is always safe. Real 3D, detailed characters/guns/bosses, per-area 8-bit music, and quality that defaults to High on PC.

---

## 🛠️ Under the hood

| Layer | Tech |
| --- | --- |
| Client | Single self-contained `index.html` — Three.js 3D, synthesized WebAudio, zero external assets |
| Server | Node.js + `ws` — presence, chat, trade, market, clans, friends, boss instances, leaderboards, admin & moderation |
| Database | Neon Postgres — accounts, saves, listings, clans, admin grants, cheat flags, audit log |
| Hosting | Render — game at `GET /`, health at `GET /health`, WebSocket on the same port |

Owner-granted admin access, cheat-detection flags with evidence, player reports, warn/mute/ban moderation and a full audit log are built in. Honest note: the server is a relay with server-verified accounts/roles/leaderboards, not a fully authoritative simulation yet — detection and moderation cover the gap while that roadmap item lands.

### Run it yourself

```bash
git clone https://github.com/DreadedGScripts/Steelscape.git
cd Steelscape
npm install
npm start        # http://localhost:3000
```

Production needs `DATABASE_URL` (free [Neon](https://neon.tech) Postgres) in your host's environment — never commit it. Optional: `OWNER_CALLSIGNS`, `ADMIN_CALLSIGNS`, `AUTH_SECRET`, `PORT`. Deploying on Render: Web Service → Node → build `npm install` → start `npm start` → health check `/health`.

### Tests

```bash
node test/test.js                    # relay protocol
node test/auth.test.js               # accounts & passwords
node test/admin-leaderboard.test.js  # admin grants & leaderboards
node test/pvp-moderation.test.js     # warzone, cheat flags, moderation
```

### Project structure

```
index.html    # the entire game client
server.js     # multiplayer server
render.yaml   # Render deploy config
test/         # server test suites
examples/     # WebSocket client example
```

## 🗺️ Roadmap

- [ ] Clan/gang territory control
- [ ] Server-authoritative combat & economy
- [ ] More bosses, quests and frontier areas
- [ ] Installable PWA / downloadable client

## ⚠️ Disclaimer

SteelScape is an original game by **DG-Scripts**, in active development. It is not affiliated with, endorsed by, or connected to Jagex or RuneScape — all names, models and content are original.

---

<div align="center">

### ⚔️ Your soldier is waiting. The frontier isn't going to loot itself.

## [▶️ PLAY STEELSCAPE](https://steelscape.onrender.com)

*Built by DG-Scripts*

</div>
