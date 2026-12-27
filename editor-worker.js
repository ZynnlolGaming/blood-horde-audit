// Blood Horde Audit — roster editor (Cloudflare Worker, free plan is enough)
// Lets people with the edit password add/remove players from config.json in the GitHub repo.
// The password and the GitHub token live here as Worker secrets, never in the website.
//
// Worker settings → Variables and Secrets:
//   EDIT_PASSWORD  (secret)  the edit password
//   GITHUB_TOKEN   (secret)  fine-grained token: only this repo, "Contents: Read and write"
//   REPO           (text)    ZynnlolGaming/blood-horde-audit
//   ALLOWED_ORIGIN (text)    https://zynnlolgaming.github.io

const CLASSES = ['Warrior', 'Paladin', 'Hunter', 'Rogue', 'Priest', 'Shaman', 'Mage', 'Warlock', 'Druid'];
const ROLES = ['Tank', 'Healer', 'DPS', 'Melee', 'Ranged'];
const STATUSES = ['Main', 'Trial', 'Sub', 'Bench'];
const entrySlug = (e) => slugify(typeof e === 'string' ? e : e.char);
function setStatus(entry, status) {
  delete entry.bench;
  if (!status || status === 'Main') delete entry.status;
  else entry.status = status;
}
const slugify = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, '-');

export default {
  async fetch(req, env) {
    const origin = env.ALLOWED_ORIGIN || '*';
    const cors = {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
    };
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (req.method !== 'POST') return json({ ok: false, error: 'POST only' }, 405);

    let body;
    try { body = await req.json(); } catch { return json({ ok: false, error: 'Bad request' }, 400); }
    if (!env.EDIT_PASSWORD || !env.GITHUB_TOKEN || !env.REPO) return json({ ok: false, error: 'Editor is not set up (missing Worker secrets).' }, 500);
    if (!(await same(String(body.password || ''), env.EDIT_PASSWORD))) {
      await new Promise((r) => setTimeout(r, 800)); // slow down guessing
      return json({ ok: false, error: 'Wrong password' }, 401);
    }

    const path = new URL(req.url).pathname;
    if (path.endsWith('/check')) return json({ ok: true });
    if (!path.endsWith('/roster')) return json({ ok: false, error: 'Not found' }, 404);

    // Up to 3 tries in case two people save at the same moment.
    for (let attempt = 0; attempt < 3; attempt++) {
      const file = await gh(env, `/repos/${env.REPO}/contents/config.json`);
      if (!file.ok) return json({ ok: false, error: `GitHub read failed (${file.status}). Check GITHUB_TOKEN and REPO.` }, 502);
      const meta = await file.json();
      const cfg = JSON.parse(b64decode(meta.content));
      cfg.teams ||= {};

      let msg;
      try { msg = applyChange(cfg, body); } catch (e) { return json({ ok: false, error: e.message }, 400); }

      const put = await gh(env, `/repos/${env.REPO}/contents/config.json`, {
        method: 'PUT',
        body: JSON.stringify({ message: `${msg} (from the website)`, content: b64encode(JSON.stringify(cfg, null, 2) + '\n'), sha: meta.sha }),
      });
      if (put.ok) return json({ ok: true, message: msg });
      if (put.status !== 409 && put.status !== 422) return json({ ok: false, error: `GitHub save failed (${put.status}).` }, 502);
    }
    return json({ ok: false, error: 'Someone else saved at the same time. Try again.' }, 409);
  },
};

function applyChange(cfg, { action, team, player, slug }) {
  if (action === 'add') {
    const t = String(team || '').trim();
    if (!t || t.length > 30) throw new Error('Pick a group.');
    const name = String(player?.char || '').trim().replace(/\s+/g, ' ');
    if (!/^[^\s<>"'`]{2,24}( [^\s<>"'`]{1,24})?$/u.test(name)) throw new Error('Name must be "Firstname Surname" as in game.');
    if (player.class && !CLASSES.includes(player.class)) throw new Error('Unknown class.');
    if (player.role && !ROLES.includes(player.role)) throw new Error('Unknown role.');
    const list = (cfg.teams[t] ||= []);
    const s = slugify(name);
    if (list.some((e) => slugify(typeof e === 'string' ? e : e.char) === s)) throw new Error(`${name} is already in ${t}.`);
    const entry = { char: name };
    if (player.class) entry.class = player.class;
    if (player.role) entry.role = player.role;
    const note = String(player.note || '').trim().slice(0, 60);
    if (note) entry.note = note;
    const status = player.status || (player.bench ? 'Bench' : 'Main');
    if (!STATUSES.includes(status)) throw new Error('Unknown status.');
    setStatus(entry, status);
    list.push(entry);
    return `Add ${name} to ${t}`;
  }
  if (action === 'update') {
    const list = cfg.teams[team];
    if (!list) throw new Error('That group does not exist.');
    const i = list.findIndex((e) => entrySlug(e) === slug);
    if (i < 0) throw new Error('That player is not in this group anymore.');
    const entry = typeof list[i] === 'string' ? { char: list[i] } : list[i];
    const f = player || {};
    const changes = [];
    if ('note' in f) {
      const note = String(f.note || '').trim().slice(0, 60);
      if (note) entry.note = note; else delete entry.note;
      changes.push('note');
    }
    if ('role' in f && f.role) {
      if (!ROLES.includes(f.role)) throw new Error('Unknown role.');
      entry.role = f.role; changes.push('role');
    }
    if ('status' in f) {
      if (!STATUSES.includes(f.status)) throw new Error('Unknown status.');
      setStatus(entry, f.status); changes.push('status');
    }
    list[i] = entry;
    return `Update ${entry.char} in ${team} (${changes.join(', ') || 'no change'})`;
  }
  if (action === 'remove') {
    const list = cfg.teams[team];
    if (!list) throw new Error('That group does not exist.');
    const i = list.findIndex((e) => slugify(typeof e === 'string' ? e : e.char) === slug);
    if (i < 0) throw new Error('That player is not in this group anymore.');
    const [gone] = list.splice(i, 1);
    return `Remove ${typeof gone === 'string' ? gone : gone.char} from ${team}`;
  }
  throw new Error('Unknown action.');
}

function gh(env, path, init = {}) {
  return fetch('https://api.github.com' + path, {
    ...init,
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'blood-horde-audit-editor',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
    },
  });
}

function b64decode(b64) {
  const bin = atob(b64.replace(/\n/g, ''));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}
function b64encode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}
async function same(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))]);
  const u = new Uint8Array(x), v = new Uint8Array(y);
  let d = 0;
  for (let i = 0; i < u.length; i++) d |= u[i] ^ v[i];
  return d === 0;
}
