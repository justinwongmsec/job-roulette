# Deploying Job Roulette from scratch

Last rewritten after the repository was deleted and rebuilt. Local state at the
time of writing:

| Item | State |
|---|---|
| Folder | `C:\Users\MSECWDXJ\Downloads\Deepseek Test\job-roulette` |
| Git | initialized, branch `main`, working tree clean |
| Files tracked | 26, all at the repository root |
| Ignored | `data/rooms.json` (live game state never gets pushed) |
| Remote | `origin` → `git@github.com:justinwongmsec/job-roulette.git` |
| Identity | `justinwongmsec` / `justinwong@msec.com.my` |
| SSH key | `~\.ssh\job_roulette_deploy` (public half below), awaiting GitHub |

---

## The two rules that matter more than anything else

1. **Create the repository on GitHub completely empty.** No README, no
   `.gitignore`, no license. Anything GitHub auto-commits makes your first push
   fail with `non-fast-forward`.
2. **Never drag the project folder into the GitHub upload box.** That is exactly
   what broke the last deploy: GitHub preserved the folder, so every file landed
   at `job-roulette/server.js` and Render could not find the start command. The
   correct layout has `server.js` at the very top level.

The reliable way in is git over SSH, which is what the key below is for. No
tokens, no password prompts, no browser popups.

---

## Step 1 — Create the empty repository

Open <https://github.com/new> and set:

- **Owner:** `justinwongmsec`
- **Repository name:** `job-roulette`
- **Visibility:** Private (fine) or Public
- **Add README / .gitignore / license:** all **OFF**
- Click **Create repository**

Leave the page open. The repo should show *"Quick setup — if you've done this
before"* with no files listed.

## Step 2 — Add the SSH deploy key

This is the step that silently failed before, so check each part.

Go to:

<https://github.com/justinwongmsec/job-roulette/settings/deploy-keys>

(or the repo → **Settings** → **Secrets and variables** → **Deploy keys** →
**Add deploy key**)

- **Title:** `job-roulette-push`
- **Key:** the whole line below, one piece, no line break

```
ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJ7EVi5IjlK5bkIEfPZr/vd5XREpO75g55p3NOzXZ9BK job-roulette-deploy
```

- **Allow write access:** ✅ **must be ticked.** Without it GitHub answers
  `Permission denied` to any push, which looks identical to a wrong key.
- **Save key**

The private half stays on this computer at `C:\Users\MSECWDXJ\.ssh\job_roulette_deploy`
and was never displayed. It is not a secret you have to protect like a password,
but GitHub treats it as a write credential for this one repo, so you can revoke
it any time from the same page.

If the deploy-keys page is unavailable to you, the equivalent is
<https://github.com/settings/keys> → **New SSH key** → paste the same line.
Delete it again once the deploy is done.

## Step 3 — Confirm the key is accepted

Run this, or ask me to run it:

```powershell
ssh -T git@github.com
```

* `Hi justinwongmsec! You've successfully authenticated...` → good, push works.
* `Permission denied (publickey)` → the key did not save, or write access is off.
  Fix that before pushing, because every push failure looks the same otherwise.

## Step 4 — Push

```powershell
cd "C:\Users\MSECWDXJ\Downloads\Deepseek Test\job-roulette"
git push -u origin main --force
```

`--force` is used because the old repo's history is unrelated to this folder. It
is safe: everything worth keeping is committed locally, and
`git rev-parse refs/backup/remote-nested` keeps the old snapshot reachable.

Check it landed:

```powershell
git ls-remote --heads origin          # prints refs/heads/main
git ls-tree -r origin/main --name-only | Select-Object -First 5
```

That second command must list `server.js` **at the top level**, not inside a
subfolder.

## Step 5 — Deploy on Render

1. <https://dashboard.render.com> → sign up with the same GitHub account.
2. **New +** → **Blueprint** → pick `job-roulette`. Render reads `render.yaml`
   from the repo root, so runtime, start command and health check are already
   configured. **If Render says no `render.yaml` was found, choose Web Service
   instead** and set Build command *(empty)* and Start command `node server.js`.
3. **Create Blueprint** → **Deploy branch**. About 1–3 minutes.
4. Success looks like a green **Live** badge and this line in the logs:
   `🎯 Job Roulette is live`

If the build fails with `ENOENT: no such file or directory, open 'package.json'`,
the nesting problem is back — one of the files is inside a subfolder.

## Step 6 — Prove it is really online

Open the `*.onrender.com` URL and check three things:

- The header badge turns **Connected • Live sync** (not *Polling*).
- <https> `YOUR-APP.onrender.com/api/health` returns `"ok": true`.
- Create a room, then open the share link on a phone using **mobile data**
  (not your Wi-Fi). The same room and the same spin must appear.

If the phone shows *Polling* instead of *Live sync*, something between the
browser and Render is buffering the stream — a proxy needs `proxy_buffering off`.

## Step 7 — Updating it later

Every `git push` redeploys automatically:

```powershell
cd "C:\Users\MSECWDXJ\Downloads\Deepseek Test\job-roulette"
git add -A
git commit -m "what changed"
git push
```

Broken deploy? Render → your service → **Commits** → pick the last healthy one →
**Roll Back**.
