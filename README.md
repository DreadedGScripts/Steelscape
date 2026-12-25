# SteelScape Multiplayer Server (Render free hosting)

Node.js WebSocket relay server for SteelScape: rooms/world presence, player
position/state relay, world/clan/trade chat, face-to-face trade relay,
Market Exchange listings, clans, and player saves. Market listings, clans
and saves persist in **Neon free Postgres** (via `DATABASE_URL`), so they
survive Render redeploys and spin-downs. Dependencies: `ws`, `pg`. Binds
`process.env.PORT`, health check at `GET /` (includes `"db":"neon"` when
the database is connected, `"file"`/`"fallback"` when it is not).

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
   `render.yaml`, `README.md`, `test/`, `examples/` — NOT `node_modules`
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
   `https://steelscape-server-xxxx.onrender.com`.
   Open it in a browser — you should see JSON like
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
2. `npm start` → http://localhost:3000 shows the health JSON.
3. `npm test` → boots the server (no `DATABASE_URL` needed — file
   fallback), connects two clients, and checks presence, movement, chat,
   trade, market, clan chat, save/load and abuse guards.
4. To test against Neon locally: `DATABASE_URL='postgresql://...' npm start`
   — never commit that string anywhere.
