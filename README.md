# SteelScape — game + multiplayer server (Render free hosting)

**Play at https://steelscape.onrender.com** — that link IS the game now.
`GET /` serves the game from the single self-contained `index.html`
in the repo root (all JS/CSS inlined — no folders); the same Node
service relays multiplayer over WebSocket (presence, world/clan chat,
face-to-face trade, Market Exchange listings, clans, player saves).
Market listings, clans and saves persist in **Neon free Postgres** (via
`DATABASE_URL`), so they survive Render redeploys and spin-downs.
Health JSON moved to `GET /health` (also `/healthz`) — includes
`"db":"neon"` when the database is connected. Dependencies: `ws`, `pg`.
Binds `process.env.PORT`.

## UPDATE your existing GitHub + Render deploy (play outside Muse)

You already have the server live; this update adds the game itself to
the same link. Nothing about Neon or `DATABASE_URL` changes.
**No folders this time** — the whole game is one `index.html` file,
so GitHub's web upload can handle it.

1. Unzip `steelscape-render-onefile.zip` on your PC. Inside are just
   6 flat files: `index.html` (the whole game), `server.js`,
   `package.json`, `render.yaml`, `README.md`, `.gitignore`.
2. Go to your existing GitHub repo (the one Render deploys from) →
   **Add file → Upload files**.
3. Drag in all 6 files (or click "choose your files" and select all
   6). GitHub replaces the ones that already exist — that's expected.
   No folder dragging needed.
4. Click **Commit changes** (commit straight to `main`). Your repo
   should now list `index.html` alongside `server.js`.
5. Render redeploys automatically when `main` changes. Open
   render.com → your `steelscape` service → **Logs** and wait for
   `SteelScape server listening on port ... (game: GET /, health: GET /health, db: neon)`
   and status **Live**. (No auto-deploy? **Manual Deploy → Deploy
   latest commit**.)
6. Optional but recommended: Render → your service → **Settings →
   Health Check Path** → set it to `/health` → Save. (`/` is the game
   now; `/health` is the JSON. The game page also returns 200, so this
   isn't an emergency — but `/health` is the honest check.)
7. Open **https://steelscape.onrender.com** — the SteelScape login
   screen loads instead of the JSON. First load after idle can take
   ~1 minute while the free server wakes.
8. **Your soldier:** log in with your exact callsign (**DrahMah**).
   Your save is mirrored on the server (Neon) from Muse, and the
   standalone site loads it automatically on login — same level,
   credits, gear and progress. Wait for the server to wake/connect
   before creating anything new; if a creation screen shows while it
   wakes, don't deploy a new soldier over it — the check runs first
   and a fresh character can't overwrite your server save.
9. From then on: the site keeps a local copy in that browser and
   backs up to Neon under your callsign, so phone and PC stay in sync
   through the server.
9b. **Set your password (new):** first login *with* a password claims
   your callsign — the server stores only a scrypt hash, and you get a
   one-time recovery code (`SS-XXXX-XXXX-XXXX`) to screenshot/save.
   Forgot password → login screen → reset with that code (it rotates).
   Until you claim it, the callsign stays legacy/unprotected and
   first-come — claim DrahMah promptly. Local/offline play always
   works; a protected server soldier needs the password (or the
   session token this browser saved). Admin mode unlocks for
   authenticated callsigns in `ADMIN_CALLSIGNS` (default `drahmah`):
   Settings → Admin / F10, chat `/help`. Friends + boss instances live
   in the Clan tab.

Future game updates work the same way: replace `index.html` (and
`server.js` if it changed) in GitHub, commit, Render redeploys.

Sizes/limits, honestly: the game is one ~1.6 MB `index.html`
(~460 KB gzipped, which is what browsers download). Render free:
512 MB RAM, sleeps after ~15 min idle (~30–60 s wake), 100 players
per room cap in code. Neon free: 1 GB. Plenty for friends/testing,
not a launch MMO; the server is a relay, not authoritative (clients
own inventories — a modified client could cheat).

## Deploy on Render (free) — step by step

You need a free GitHub account, a free Render account, and a free Neon
account. No card needed for any of them.

### Part 1 — Neon free database (the permanent disk)

1. Go to **neon.tech** → sign up (GitHub sign-in works).
2. Click **Create project** → name it `steelscape` → pick a region near
   you (e.g. US East) → Create. The free plan is plenty (1 GB storage).
3. On the project dashboard, find **Connection string** (or
   Connect → Connection string). Copy the whole string — it looks like
   `postgresql://user:password@ep-xxxx.region.aws.neon.tech/neondb?sslmode=require`.
4. **That string is a password. Never share it, never paste it into
   GitHub, chat, or screenshots.** It only goes into Render in Part 2 step 6
   below. If it ever leaks, reset the password in Neon → Roles.
5. You do NOT need to create tables — the server auto-creates
   `market_listings`, `clans`, and `player_saves` on first boot.

### Part 2 — Render free web service

1. Unzip `steelscape-server-render.zip` on your PC.
2. Go to github.com → sign in → **New repository** → name it
   `steelscape-server` → Create.
3. On the repo page click **uploading an existing file**, drag in
   everything from the unzipped folder (`server.js`, `package.json`,
   `render.yaml`, `README.md`, `public/`, `test/`, `examples/` — NOT `node_modules`
   if present), then **Commit changes**.
4. Go to render.com → sign up / sign in (use "Sign in with GitHub").
5. Click **New +** → **Blueprint** → connect your GitHub → pick the
   `steelscape-server` repo. Render reads `render.yaml` and creates the
   free web service for you.
6. Render will prompt for **DATABASE_URL** — paste the Neon connection
   string from Part 1 step 3. (Already deployed without it? Open the
   service → **Environment** → Add Environment Variable →
   Key `DATABASE_URL`, Value = the Neon string → Save; Render redeploys.)
   - No-blueprint alternative: **New +** → **Web Service** → pick the repo →
     Runtime: Node, Build command: `npm install`, Start command:
     `npm start`, Instance type: **Free**, and add the `DATABASE_URL`
     environment variable the same way → Create Web Service.
7. Wait for the deploy log to say `Neon Postgres connected: ...` and
   `SteelScape server listening on port ...`, and the service status to go
   **Live** (first deploy takes a few minutes). If the log instead says
   `DATABASE_URL set but Neon connection FAILED`, the string was pasted
   wrong — re-copy it from Neon and update the Render env var. The game
   still runs meanwhile, just without durable saves.
8. Your server URL is shown at the top, like
   `https://steelscape-server-xxxx.onrender.com`. Open it — that's the
   game login screen. For the health JSON open `<your-url>/health`:
   `{"ok":true,"game":"SteelScape","players":0,...,"db":"neon"}`.
   `"db":"neon"` means listings/clans/saves are permanent.
9. In the game client, connect with the same host over **wss://**:
   `wss://steelscape-server-xxxx.onrender.com`
   (see `examples/browser-client.js`).

Every time you push a change to GitHub, Render redeploys automatically.

## Free tier warnings (read this)

- **Sleep/wake:** Render free web services spin down after ~15 minutes
  with no traffic. The next player to connect waits ~30–60 seconds while
  it wakes. The game should show "waking server…" and retry. While anyone
  is playing, it stays awake.
- **Disk:** Render's own disk is still ephemeral, but it no longer
  matters — market listings, clans, and player saves live in Neon
  Postgres and survive redeploys/spin-downs. Only if `DATABASE_URL` is
  missing or wrong does the server fall back to `data/state.json`, which
  CAN be wiped. Check `"db":"neon"` in the health JSON.
- **Neon free limits:** 1 GB storage, compute sleeps when idle and wakes
  on the next query (adds a second or so to the first save/load after a
  quiet spell). Plenty for friends/testing.
- **Limits:** 512 MB RAM, shared CPU, 100 players per room cap in code.
  Plenty for friends/testing, not a launch MMO.
- **Not authoritative:** this is a relay/scaffold. The server validates
  message shape, sizes, positions and rate-limits chat/trade/market/clan,
  but it does NOT own inventories — trade/market item swaps are confirmed
  by the clients. A modified client could cheat. Before any public launch,
  move inventory/credits to the server + database.

## Protocol (JSON over WebSocket)

Client → server:

| Message | Fields |
|---|---|
| `join` | `name`, `room` (default `world-1`), optional `state` |
| `move` / `state` | `x`, `y`, `z`, `facing`, `hp`, `maxHp`, `level`, `gear{slot:item}` |
| `chat` | `channel`: `world`/`clan`/`trade`, `text` (max 240 chars) |
| `trade` | `to` (player id), `action`: `request/offer/accept/decline/cancel/confirm`, `items[{item,qty}]`, `credits` |
| `market` | `action`: `list` (`item,qty,price`) / `buy` (`id`) / `cancel` (`id`) / `search` |
| `clan` | `action`: `create`/`join` (`name`) / `leave` / `list` |
| `save` | `data` object (your character save, max ~16 KB per message) |
| `load` | — (loads the save for your joined name) |
| `ping` | optional `t` |

Server → client: `hello`, `welcome` (your id, players in room, listings),
`presence` (join/leave/update), `state`, `chat`, `trade`, `market`,
`clan`, `saved`, `save-data` (`data` or `null`), `pong`, `error`.

Saves are keyed by character name with **no password yet** — anyone who
joins with your exact name can load/overwrite your save. Fine for
friends/testing; add real accounts before any public launch.

## Run / test locally

1. `npm install`
2. `npm start` → http://localhost:3000 is the game, http://localhost:3000/health is the health JSON.
3. `npm test` → boots the server (no `DATABASE_URL` needed — file
   fallback), connects two clients, and checks presence, movement, chat,
   trade, market, clan chat, save/load and abuse guards.
4. To test against Neon locally: `DATABASE_URL='postgresql://...' npm start`
   — never commit that string anywhere.
