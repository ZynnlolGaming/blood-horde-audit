# Blood Horde Audit — free roster audit for WoW Forever

A free wowaudit-style page for your guild: item level, missing enchants, empty sockets, talents, professions and raid kills for every raider, split by raid group.

It pulls everything from Blizzard's official WoW Forever API. GitHub refreshes it every 3 hours and hosts the page, both for free. Nobody has to install anything or log in.

## Setup (about 10 minutes, one time)

### 1. Get a free Blizzard API key
1. Go to https://develop.battle.net/access/clients and log in with your Battle.net account.
2. Click **Create Client**. Name it anything (e.g. `blood-horde-audit`). Leave Redirect URLs empty. Tick "I do not have a service URL".
3. Copy the **Client ID** and **Client Secret**. Don't share the secret.

### 2. Put this folder on GitHub
1. Make a free account at https://github.com, then click **New repository**. Name it e.g. `blood-horde-audit`. Set it to **Public** (free GitHub Pages needs public).
2. Click **uploading an existing file** and drag in **everything inside this folder**, including the `.github` folder. Then click **Commit changes**.
   - If the `.github` folder doesn't upload (some browsers hide dot-folders), click **Add file → Create new file**, type the name `.github/workflows/update.yml`, and paste the contents of that file in.

### 3. Add your API key as secrets
Repo → **Settings → Secrets and variables → Actions → New repository secret**. Add two:
- `BLIZZARD_CLIENT_ID` = your Client ID
- `BLIZZARD_CLIENT_SECRET` = your Client Secret

### 4. Turn on the website
Repo → **Settings → Pages** → under "Build and deployment", set **Source** to **GitHub Actions**.

### 5. Run it
Repo → **Actions** tab → **Update audit** → **Run workflow**. It takes 1–3 minutes. Your site is at:

`https://YOUR-GITHUB-NAME.github.io/blood-horde-audit/`

After that it updates by itself every 3 hours. You can also press **Run workflow** any time you want fresh data.

## Set up your raid groups
Edit `config.json` on GitHub (click it, then the pencil icon). Groups A, B and C are already filled in. Each player is one line:

```json
{ "char": "Taynaja Asd", "class": "Warrior", "role": "DPS", "note": "3rd tank" },
{ "char": "Cozzy Hane", "class": "Warrior", "role": "DPS", "bench": true, "note": "level not there yet" }
```

- `char`: first name and surname as in game. Players **don't need to be in the guild**.
- `role`: `Tank`, `Healer`, `DPS`, `Melee` or `Ranged`. `DPS` lets the page pick melee/ranged from talents.
- `note`: shows under the name.
- `bench`: `true` = backup player. Shown at the bottom, not counted in the group's totals.

To add Group D, copy a group block and rename it.

Saving `config.json` re-runs the update and redeploys the page.

Other settings in `config.json`:
- `guild`: your guild's slug (`blood-horde`).
- `useGuildRoster`: `true` loads every guild member at `minLevel` or above (the "All Members" tab).
- `includeRanks`: e.g. `[0,1,2,3]` to only load those guild ranks. Leave `[]` for all.
- `roleOverrides`: fix a role the page guesses wrong, e.g. a feral druid tank: `{ "name-surname": "Tank" }`.
- `enchantSlots`: which slots should have an enchant by default. Anyone viewing the page can change this for themselves under ⚙ Settings.

## What's on the page
- **Overview**: role, talent split, level, item level, 7-day item level change, missing enchants, empty sockets, professions, raid progress, last login.
- **Gear**: every equipped item with its item level. Red dot = missing enchant, yellow dot = empty socket. Hover an item for details. Click it to open it on Wowhead.
- **Raids**: boss-by-boss kill counts for the raid you pick in the dropdown.
- **Professions**: skill levels for everyone.
- Click any column header to sort. The tabs at the top switch between raid groups. You can share links to a specific group/view.

## Good to know
- A character only shows up on Blizzard's API after it reaches **level 10 and logs out**. Data is from the character's last logout, not live.
- Players listed in a group but not found show as "Not found". Usually that means a typo in the slug or they haven't logged out since hitting 10.
- After Blizzard's Nov 24 maintenance, Forever profiles stopped including item level for some characters. When that happens, the script works out item level itself from Blizzard's item data.
- `data/history.json` keeps one item level point per character per day for 90 days. That's where the 7-day change comes from.
- The first version you upload shows **sample data** (made-up characters). It's replaced on the first workflow run.

## Add / remove players from the website (password protected)
The **✎ Edit roster** button lets anyone with the edit password add or remove players. They don't need GitHub, and the password is saved on their computer after the first time.

The password check happens in a small free **Cloudflare Worker** (`editor-worker.js`), not in the page. That's because anything inside the page can be read by anyone. The Worker holds the password and a GitHub key, and saves changes to `config.json`. Saving starts the update, so a new player's gear shows after about 2–3 minutes.

One-time setup (about 10 minutes):
1. **GitHub key:** GitHub → Settings → Developer settings → Personal access tokens → **Fine-grained tokens** → Generate new token.
   - Repository access: **Only select repositories** → `blood-horde-audit`
   - Permissions → Repository → **Contents: Read and write**
   - Copy the token.
2. **Worker:** sign up free at https://dash.cloudflare.com → **Workers & Pages** → **Create** → **Create Worker** → name it `blood-horde-editor` → **Deploy** → **Edit code**. Replace everything with the contents of `editor-worker.js` → **Deploy**.
3. In the Worker → **Settings → Variables and Secrets**, add:
   - `EDIT_PASSWORD` (Secret) = your edit password
   - `GITHUB_TOKEN` (Secret) = the token from step 1
   - `REPO` (Text) = `ZynnlolGaming/blood-horde-audit`
   - `ALLOWED_ORIGIN` (Text) = `https://zynnlolgaming.github.io`
4. Copy the Worker's address (like `https://blood-horde-editor.YOURNAME.workers.dev`) into `"editApi"` in `config.json`.

To change the password later, edit `EDIT_PASSWORD` in Cloudflare. Everyone then types the new one once. "Forget password" on the site removes it from that computer.
