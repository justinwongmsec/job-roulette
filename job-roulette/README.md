# 🎯 Job Roulette — hosted multiplayer edition

A live, six-player spin wheel that hides exactly **one** secret job among five safe
outcomes. Your team opens the same room from anywhere — phone, laptop, another
country — claims a slot, and spins at their leisure. The first person to land on
**THE JOB** ends the round instantly for everyone; the rest are automatically off
the hook.

This folder is a complete, deployable web app. It is the original single-file
`job_roulette_remote_multiplayer.html`, rebuilt to run on any ordinary web host.

> **Going live step by step?** See [DEPLOY.md](DEPLOY.md) — exact commands and
> clicks for pushing to GitHub and deploying on Render.

```
job-roulette/
├── server.js              # Node server: static files, JSON API, live SSE sync
├── package.json           # "npm start" — zero runtime dependencies
├── public/
│   ├── index.html         # Lobby + room UI (unchanged look and feel)
│   ├── app.js             # Client: claims, spins, wheel animation, sound
│   ├── styles.css         # Animations, wheel pointer, background wash
│   ├── manifest.webmanifest / favicon.svg / icons/   # installable PWA
│   └── ...
├── scripts/smoke-test.js  # 47-check end-to-end game test
├── Dockerfile  render.yaml  fly.toml  railway.json  Procfile
└── data/                  # room snapshots (auto-created, gitignored)
```

---

## Why it changed from the original file

The original was written for the Google AI Studio "artifact" sandbox. It required
three globals (`__app_id`, `__firebase_config`, `__initial_auth_token`) that only
exist inside that sandbox, so opening it in a normal browser or putting it on a
host both failed with `__firebase_config is not defined`.

| | Before (single HTML file) | Now (hosted app) |
|---|---|---|
| Realtime transport | Firestore `onSnapshot` | Server-Sent Events, auto-reconnect |
| Identity | Firebase anonymous auth | Persistent per-device ID (localStorage) |
| Where logic lives | Client JS + security rules | Server, single source of truth |
| Config needed | Firebase project + 3 globals | None — just `npm start` |
| Where it runs | Only the AI Studio sandbox | Any Node host, or Docker |
| Race protection | `runTransaction` | Server-side serial mutation |
| Secret outcome | Stored in a readable doc | Held server-side; hidden from every browser until you spin |
| Offline behaviour | Fails to initialise | Static UI still loads; room state restored on reconnect |
| Extras | — | Live presence counter, native share sheet, PWA icons/manifest, health endpoint |

**Everything you recognised is still there**: the same dark UI, the canvas wheel
with ticker-click sounds, claim/release slots, renaming before spinning, live odds,
the game-over banner, "Start New Round (Same Room)", and the copy-code / copy-invite
buttons. Only the plumbing underneath changed.

---

## Run it locally

You need Node.js 18 or newer (check with `node -v`).

```bash
cd job-roulette
npm start        # → http://localhost:3000
```

Open `http://localhost:3000` in **two browser windows** (one incognito) to see the
multiplayer sync working: claim a slot in one, spin in the other, watch both update.

Verify the whole game in one command:

```bash
npm run smoke
```

That boots a throwaway server and asserts 47 things — room creation, live fan-out,
claim conflicts, concurrent-claim races, the full spin sequence, round resets, bad
input handling, presence bookkeeping, and that the job lands on all six slots over
30 rounds.

---

## Deploy it online

Pick one. All of them work because the app is a single `node server.js` with no
build step and no dependencies.

### Render (easiest, free tier)

1. Push this folder to a GitHub repo.
2. Render → **New → Blueprint**, pick the repo (it reads `render.yaml`).
3. Open the URL it gives you and change the page title/OG tags in `public/index.html` if you like.

> The free tier sleeps after inactivity, which drops live SSE connections. Your
> clients reconnect automatically, but for an always-on game a paid "Starter"
> instance is the honest recommendation.

### Railway

```bash
npx @railway/cli init
npx @railway/cli deploy
```

Railway injects `PORT`; `server.js` already handles both `PORT` and
`0.0.0.0:8080`-style values.

### Fly.io

```bash
fly launch          # detects the Node app, uses the Dockerfile
fly deploy
fly volumes create job_roulette_data --size 1
fly secrets set DATA_DIR=/data
```

### Koyeb / Railway alternative

Build a Docker image straight from `Dockerfile` (`docker build -t job-roulette .`)
and point the host at it. Non-root, health-checked, 256 MB of RAM is plenty.

### Any VPS (Ubuntu/Debian)

```bash
sudo apt install -y nodejs npm
git clone <your-repo> && cd job-roulette
sudo tee /etc/systemd/system/job-roulette.service >/dev/null <<'EOF'
[Unit]
Description=Job Roulette
After=network.target

[Service]
Environment=NODE_ENV=production
Environment=PORT=3000
ExecStart=/usr/bin/node server.js
Restart=always
User=www-data

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable --now job-roulette
```

Then put nginx or Caddy in front for HTTPS — SSE needs the proxy not to buffer:

```nginx
location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_buffering off;            # required for text/event-stream
    proxy_read_timeout 3600s;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

### What will **not** work

Static-only hosts (GitHub Pages, Netlify/Cloudflare Pages functions-only, S3
bucket websites) cannot host this game, because room state and live fan-out need a
long-lived server process. Those platforms will serve the page and then fail on
every action. If you must use one, you would need to swap `server.js` for
Firebase/Supabase — which is exactly what the original file required.

---

## Configuration

Nothing is required. Optional environment variables:

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | Listen port; accepts `8080` or `0.0.0.0:8080` |
| `HOST` | `0.0.0.0` | Bind address |
| `DATA_DIR` | `./data` | Where live rooms are snapshotted, so a redeploy does not wipe active games |

---

## API surface

All responses are JSON. `clientId` is a stable per-device identifier the browser
generates.

| Method & path | Purpose |
|---|---|
| `GET /api/health` | Uptime, room count, live connections |
| `POST /api/rooms` | `{ jobTitle, names[6], clientId }` → `{ code, state }` |
| `GET /api/rooms/:code` | Current room state |
| `POST /api/rooms/:code/actions` | `{ action: claim \| rename \| spin \| newRound, slotIndex?, ... }` |
| `GET /api/events?code=..&id=..&name=..` | Live SSE stream of `state` frames |

The game is deliberately **fail-closed**: 409 when a slot is already claimed or
spun or the round is over, 404 for unknown rooms, 400 for malformed codes, 413 for
oversized payloads. Angles brackets are stripped from names, so nothing team-typed
can be interpreted as markup.

---

## How the wheel stays honest

1. On room creation the server shuffles `['JOB','SAFE','SAFE','SAFE','SAFE','SAFE']`
   with `crypto.randomInt` (CSPRNG) and keeps the mapping.
2. Broadcast state replaces every unspun slot's outcome with `null`. Watching the
   network traffic therefore tells you nothing.
3. A spin resolves server-side: it looks up *your* claimed slot, writes the result,
   and returns the outcome to you alone. Two devices cannot spin the same slot, and
   the same device cannot spin twice.
4. Landing on the job marks all other unspun slots `skipped`, flips the room to
   `finished`, and the broadcast reaches every connected browser within one frame.
5. `newRound` reshuffles in place, so the same room code survives for round 2, 3, 4…

Idle rooms are reaped (14 days absolute, or 7 days with nobody connected), and
room state is snapshotted to `data/rooms.json` so a deploy in the middle of a game
does not end it.

---

## Sharing

Invite links are `https://your-host/#ROOMCODE`, and `?room=ROOMCODE` works too.
The room code, invite message, and native share sheet all use the copy paths from
the original — including the `execCommand` → Clipboard API fallback, so copying
works even in awkward embedded browsers.

If you want your own domain branding, edit `<title>`, the `og:*` tags, and the
footer line in `public/index.html`.
