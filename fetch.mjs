#!/usr/bin/env node
// Pulls your WoW Forever roster from Blizzard's official API and writes data/roster.json.
// Needs Node 20+ (built-in fetch). No packages to install.
// Env: BLIZZARD_CLIENT_ID, BLIZZARD_CLIENT_SECRET (free from https://develop.battle.net/access/clients)

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(ROOT, 'data');
const cfg = JSON.parse(await fs.readFile(path.join(ROOT, 'config.json'), 'utf8'));

const region = (cfg.region || 'us').toLowerCase();
const locale = cfg.locale || 'en_US';
const API = process.env.BLIZZARD_API_BASE || `https://${region}.api.blizzard.com`;
const NS = {
  profile: process.env.BLIZZARD_PROFILE_NS || `profile-forever-${region}`,
  static: process.env.BLIZZARD_STATIC_NS || `static-forever-${region}`,
  classic: `static-classic1x-${region}`, // fallback: Forever's item data is missing many old Classic items
};
const CLASS_BY_ID = { 1: 'Warrior', 2: 'Paladin', 3: 'Hunter', 4: 'Rogue', 5: 'Priest', 7: 'Shaman', 8: 'Mage', 9: 'Warlock', 11: 'Druid' };

const log = (...a) => console.log(...a);
const slugify = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, '-');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- auth ----------
async function getToken() {
  const id = process.env.BLIZZARD_CLIENT_ID, secret = process.env.BLIZZARD_CLIENT_SECRET;
  if (!id || !secret) throw new Error('Missing BLIZZARD_CLIENT_ID / BLIZZARD_CLIENT_SECRET (add them as GitHub repo secrets).');
  const res = await fetch(process.env.BLIZZARD_OAUTH_URL || 'https://oauth.battle.net/token', {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${id}:${secret}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });
  if (!res.ok) throw new Error(`Token request failed: HTTP ${res.status} ${await res.text()}`);
  return (await res.json()).access_token;
}
const TOKEN = await getToken();

let calls = 0;
async function api(p, ns = 'profile') {
  const url = `${API}${p}${p.includes('?') ? '&' : '?'}namespace=${NS[ns]}&locale=${locale}`;
  for (let attempt = 0; attempt < 4; attempt++) {
    calls++;
    let res;
    try {
      res = await fetch(url, { headers: { Authorization: `Bearer ${TOKEN}` } });
    } catch (e) {
      await sleep(1000 * (attempt + 1));
      continue;
    }
    if (res.status === 404 || res.status === 403) return null;
    if (res.status === 429 || res.status >= 500) { await sleep(1500 * (attempt + 1)); continue; }
    if (!res.ok) { log(`  ! HTTP ${res.status} ${p}`); return null; }
    try { return await res.json(); } catch { return null; }
  }
  log(`  ! gave up on ${p}`);
  return null;
}

async function pool(items, size, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

async function readJSON(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return fallback; }
}

// ---------- who to load ----------
const guildSlug = slugify(cfg.guild);
const members = new Map(); // slug -> { slug, rank, rosterClass, rosterLevel }
let guildInfo = null;

if (guildSlug) {
  guildInfo = await api(`/data/wow/guild/${encodeURIComponent(guildSlug)}`);
  if (!guildInfo) log(`! Guild "${guildSlug}" not found in ${NS.profile}. Check "guild" in config.json.`);
}
if (cfg.useGuildRoster && guildSlug) {
  const roster = await api(`/data/wow/guild/${encodeURIComponent(guildSlug)}/roster`);
  const ranks = Array.isArray(cfg.includeRanks) ? cfg.includeRanks : [];
  for (const m of roster?.members || []) {
    const c = m.character || {};
    const slug = c.slug || slugify(c.surname ? `${c.name}-${c.surname}` : c.name);
    if (!slug) continue;
    if ((c.level || 0) < (cfg.minLevel || 1)) continue;
    if (ranks.length && !ranks.includes(m.rank)) continue;
    members.set(slug, { slug, rank: m.rank, rosterClass: CLASS_BY_ID[c.playable_class?.id], rosterLevel: c.level });
  }
  log(`Guild roster: ${roster?.members?.length ?? 0} members, keeping ${members.size}`);
}
const teams = {};
const teamInfo = {}; // slug -> { role, cls, note, bench }
for (const [team, list] of Object.entries(cfg.teams || {})) {
  teams[team] = [];
  for (const e of list || []) {
    const entry = typeof e === 'string' ? { char: e } : e || {};
    const slug = slugify(entry.char || entry.slug);
    if (!slug) continue;
    teams[team].push(slug);
    const status = entry.status || (entry.bench ? 'Bench' : 'Main');
    if (!teamInfo[slug]) teamInfo[slug] = { role: entry.role || null, cls: entry.class || null, note: entry.note || null, status, bench: status === 'Bench' || status === 'Sub' };
    if (!members.has(slug)) members.set(slug, { slug, rank: null });
  }
}
log(`Loading ${members.size} characters…`);

// ---------- item cache (item level / slot type / icon) ----------
const cacheFile = path.join(DATA, 'item-cache.json');
const itemCache = await readJSON(cacheFile, {});
const WEEK = 7 * 864e5;
async function itemInfo(id) {
  const c = itemCache[id];
  if (c && c.v === 2 && (!c.miss || Date.now() - c.t < WEEK)) return c;
  const [item0, media] = await Promise.all([api(`/data/wow/item/${id}`, 'static'), c?.icon ? null : api(`/data/wow/media/item/${id}`, 'static')]);
  let item = item0, src = 'forever';
  if (!item) { item = await api(`/data/wow/item/${id}`, 'classic'); src = 'classic'; }
  const icon = c?.icon || media?.assets?.find((a) => a.key === 'icon')?.value || null;
  itemCache[id] = item
    ? { v: 2, l: item.level ?? null, inv: item.inventory_type?.type || null, sub: item.item_subclass?.name || null, icon, src }
    : { v: 2, miss: true, t: Date.now(), icon };
  return itemCache[id];
}

// ---------- normalizers ----------
function normGear(eq) {
  return (eq?.equipped_items || []).map((it) => {
    const perm = (it.enchantments || []).find((e) => (e.enchantment_slot?.type || 'PERMANENT') === 'PERMANENT');
    const temp = (it.enchantments || []).find((e) => e.enchantment_slot?.type === 'TEMPORARY');
    const clean = (s) => (s || '').replace(/\|A:[^|]*\|a/g, '').replace(/^Enchanted:\s*/i, '').trim();
    return {
      slot: it.slot?.type,
      id: it.item?.id,
      name: it.name,
      q: it.quality?.type,
      ilvl: it.level?.value ?? null,
      inv: it.inventory_type?.type || null,
      ench: perm ? clean(perm.display_string) || `Enchant #${perm.enchantment_id}` : null,
      temp: temp ? clean(temp.display_string) : null,
      sockets: (it.sockets || []).map((s) => ({ type: s.socket_type?.type || null, gem: s.item ? (s.display_string || s.item.name || `Gem #${s.item.id}`) : null })),
      dur: it.durability ? Math.round((100 * it.durability.value) / Math.max(1, it.durability.max_value)) : null,
      set: it.set?.item_set?.name || null,
    };
  });
}

function normTalents(sp) {
  const groups = sp?.specialization_groups || [];
  const active = groups.find((g) => g.is_active) || groups[0];
  const specs = active?.specializations || sp?.specializations || [];
  return specs.map((s) => ({ name: s.specialization_name || s.specialization?.name || '?', pts: s.spent_points ?? (s.talents || []).reduce((a, t) => a + (t.talent_rank || 0), 0) }));
}

function normProfs(pr) {
  const one = (p, kind) => {
    const tiers = p.tiers || [];
    const t = tiers[tiers.length - 1];
    return { name: p.profession?.name || '?', kind, skill: p.skill_points ?? t?.skill_points ?? null, max: p.max_skill_points ?? t?.max_skill_points ?? null };
  };
  return [...(pr?.primaries || []).map((p) => one(p, 'P')), ...(pr?.secondaries || []).map((p) => one(p, 'S'))];
}

function normRaids(r) {
  const out = [];
  for (const ex of r?.expansions || []) for (const ins of ex.instances || []) for (const mode of ins.modes || []) {
    out.push({
      raid: ins.instance?.name || '?',
      mode: mode.difficulty?.name || '',
      done: mode.progress?.completed_count ?? 0,
      total: mode.progress?.total_count ?? 0,
      bosses: (mode.progress?.encounters || []).map((e) => ({ name: e.encounter?.name || '?', kills: e.completed_count || 0, last: e.last_kill_timestamp || null })),
    });
  }
  return out;
}

// Character sheet stats from /statistics (Forever: hit and crit are combined stats)
function normStats(st) {
  if (!st) return null;
  const r2 = (x) => (typeof x === 'number' && isFinite(x) ? Math.round(x * 100) / 100 : null);
  const val = (k) => { const v = st[k]; if (v == null) return null; if (typeof v === 'number') return r2(v); return r2(v.effective ?? v.value); };
  const out = {
    hp: val('health'), power: val('power'), pt: st.power_type?.name || null,
    str: val('strength'), agi: val('agility'), sta: val('stamina'), int: val('intellect'), spi: val('spirit'),
    ap: val('attack_power'), rap: val('ranged_attack_power'), sp: val('spell_power'), heal: val('spell_healing'), pen: val('spell_penetration'),
    hit: val('melee_hit'), rhit: val('ranged_hit'), shit: val('spell_hit'), exp: val('expertise'), arp: val('armor_penetration'),
    mcrit: val('melee_crit'), rcrit: val('ranged_crit'), scrit: val('spell_crit'),
    haste: val('melee_haste'), rhaste: val('ranged_haste'), shaste: val('spell_haste'),
    mp5: val('mana_regen_combat'), mp5o: val('mana_regen'),
    mhdps: val('main_hand_dps'), mhspeed: val('main_hand_speed'),
    armor: val('armor'), def: val('defense'), dodge: val('dodge'), parry: val('parry'), block: val('block'),
    fire: val('fire_resistance'), frost: val('frost_resistance'), nature: val('nature_resistance'), shadow: val('shadow_resistance'), arcane: val('arcane_resistance'),
  };
  for (const k of Object.keys(out)) if (out[k] == null) delete out[k];
  return out;
}

// Forever has no per-boss raid data in the API. The game only keeps one kill statistic per raid
// (its end boss) plus "Total N-player raids entered". Both carry a last-updated timestamp.
const RAID_STAT = /\((Barrow Deeps|Hyjal Summit|Onyxia's Lair)\)|player raids entered/i;
function raidStats(as) {
  const out = [];
  const walk = (cat) => {
    for (const st of cat?.statistics || []) if (RAID_STAT.test(st.name || '')) out.push({ n: st.name, q: st.quantity ?? 0, t: st.last_updated_timestamp || null });
    for (const sub of cat?.sub_categories || []) walk(sub);
  };
  for (const c of as?.categories || as?.statistics || []) walk(c);
  return out;
}

const TREE_ROLE = {
  Protection: 'Tank', Holy: 'Healer', Discipline: 'Healer', Restoration: 'Healer',
  Shadow: 'Ranged', Balance: 'Ranged', Elemental: 'Ranged', Arcane: 'Ranged', Fire: 'Ranged', Frost: 'Ranged',
  Affliction: 'Ranged', Demonology: 'Ranged', Destruction: 'Ranged',
  'Beast Mastery': 'Ranged', Marksmanship: 'Ranged', Survival: 'Ranged',
  Arms: 'Melee', Fury: 'Melee', Retribution: 'Melee', Enhancement: 'Melee', Assassination: 'Melee', Combat: 'Melee', Subtlety: 'Melee',
  'Feral Combat': 'Melee', Feral: 'Melee',
};
const CLASS_ROLE = { Hunter: 'Ranged', Mage: 'Ranged', Warlock: 'Ranged', Rogue: 'Melee', Warrior: 'Melee', Priest: 'Healer', Shaman: 'Healer', Druid: 'Healer', Paladin: 'Healer' };
function guessRole(cls, talents) {
  const top = [...talents].sort((a, b) => b.pts - a.pts)[0];
  if (top && top.pts > 0 && TREE_ROLE[top.name]) return TREE_ROLE[top.name];
  return CLASS_ROLE[cls] || 'Melee';
}

const DPS_BY_CLASS = { Warrior: 'Melee', Rogue: 'Melee', Paladin: 'Melee', Hunter: 'Ranged', Mage: 'Ranged', Warlock: 'Ranged', Priest: 'Ranged' };
const ROLE_NAMES = { tank: 'Tank', healer: 'Healer', heal: 'Healer', melee: 'Melee', ranged: 'Ranged', dps: 'DPS' };
function resolveRole(slug, cls, talents) {
  const want = ROLE_NAMES[String(cfg.roleOverrides?.[slug] || teamInfo[slug]?.role || '').toLowerCase()] || null;
  if (want && want !== 'DPS') return want;
  const guess = guessRole(cls, talents);
  if (want !== 'DPS') return guess;
  if (guess === 'Melee' || guess === 'Ranged') return guess;
  return DPS_BY_CLASS[cls] || 'Melee'; // talents say tank/heal but the raid lead said DPS
}

function avgIlvl(gear) {
  const bySlot = Object.fromEntries(gear.map((g) => [g.slot, g]));
  const slots = ['HEAD', 'NECK', 'SHOULDER', 'BACK', 'CHEST', 'WRIST', 'HANDS', 'WAIST', 'LEGS', 'FEET', 'FINGER_1', 'FINGER_2', 'TRINKET_1', 'TRINKET_2', 'MAIN_HAND', 'OFF_HAND', 'RANGED'];
  let sum = 0, n = 0;
  for (const s of slots) {
    let g = bySlot[s];
    if (s === 'OFF_HAND' && !g && bySlot.MAIN_HAND && /TWOHWEAPON|2HWEAPON/.test(bySlot.MAIN_HAND.inv || '')) g = bySlot.MAIN_HAND;
    if (g?.ilvl != null) { sum += g.ilvl; n++; }
  }
  return n ? Math.round((sum / n) * 10) / 10 : null;
}

// ---------- per-boss raid kills (Conqueror achievements list every boss with a lifetime kill count) ----------
const RAID_ACH = { hs: [62034, 64019], bd: [62035, 64020] };
const BOSSES = {}; // key -> [{ name, crit: { achId: criteriaId } }]
for (const [key, ids] of Object.entries(RAID_ACH)) {
  const lists = [];
  for (const id of ids) {
    const a = await api(`/data/wow/achievement/${id}`, 'static');
    lists.push({ id, kids: a?.criteria?.child_criteria || [] });
  }
  const main = lists.find((l) => l.kids.length) || { kids: [] };
  BOSSES[key] = main.kids.map((k, i) => {
    const crit = {};
    for (const l of lists) if (l.kids[i]) crit[l.id] = l.kids[i].id;
    return { name: k.description || `Boss ${i + 1}`, crit };
  });
}
log(`Raid boss lists: Hyjal ${BOSSES.hs.length}, Barrow Deeps ${BOSSES.bd.length}`);
function bossKills(achs) {
  if (!achs) return null;
  const byId = new Map((achs.achievements || []).map((a) => [a.id, a]));
  const out = {};
  for (const [key, ids] of Object.entries(RAID_ACH)) {
    const mine = ids.map((id) => byId.get(id)).filter(Boolean);
    out[key] = BOSSES[key].map((b) => {
      let best = 0;
      for (const a of mine) {
        const cid = b.crit[a.id];
        const kid = (a.criteria?.child_criteria || []).find((k) => k.id === cid);
        if (kid) best = Math.max(best, kid.amount ?? (kid.is_completed ? 1 : 0));
      }
      return best;
    });
  }
  return out;
}

// ---------- load characters ----------
const chars = await pool([...members.values()], 4, async (m) => {
  const base = `/profile/wow/character/${encodeURIComponent(m.slug)}`;
  const prof = await api(base);
  if (!prof) {
    log(`  - ${m.slug}: not found (must be level 10+ and logged out at least once)`);
    const t = teamInfo[m.slug] || {};
    const [fn, ...ln] = m.slug.split('-');
    const cap = (w) => w ? w[0].toUpperCase() + w.slice(1) : w;
    return { slug: m.slug, name: cap(fn), surname: ln.length ? cap(ln.join('-')) : null, cls: m.rosterClass || t.cls || null, level: m.rosterLevel || null, rank: m.rank,
      role: resolveRole(m.slug, m.rosterClass || t.cls, []), note: t.note || null, status: t.status || null, bench: t.bench || false, missing: true };
  }
  const [eq, sp, pr, rd, md, st, as, ac] = await Promise.all([
    api(`${base}/equipment`), api(`${base}/specializations`), api(`${base}/professions`),
    api(`${base}/encounters/raids`), api(`${base}/character-media`), api(`${base}/statistics`), api(`${base}/achievements/statistics`), api(`${base}/achievements`),
  ]);
  const gear = normGear(eq);
  for (const g of gear) {
    if (!g.id) continue;
    const info = await itemInfo(g.id);
    if (g.ilvl == null && info.l != null) g.ilvl = info.l;
    if (!g.inv && info.inv) g.inv = info.inv;
    g.sub = info.sub || null;
    g.icon = info.icon || null;
  }
  const talents = normTalents(sp);
  const cls = prof.character_class?.name || m.rosterClass || null;
  const avatar = md?.assets?.find((a) => a.key === 'avatar')?.value || null;
  const role = resolveRole(m.slug, cls, talents);
  log(`  ✓ ${prof.name} ${prof.surname || ''} (${cls} ${prof.level})`);
  return {
    slug: m.slug,
    name: prof.name,
    surname: prof.surname || null,
    cls,
    race: prof.race?.name || null,
    level: prof.level,
    rank: m.rank,
    guild: prof.guild?.name || null,
    lastLogin: prof.last_login_timestamp || null,
    ilvl: prof.equipped_item_level || avgIlvl(gear),
    talents,
    role,
    profs: normProfs(pr),
    raids: normRaids(rd),
    stats: normStats(st),
    rstats: raidStats(as),
    bk: bossKills(ac),
    gear,
    avatar,
    note: teamInfo[m.slug]?.note || null,
    status: teamInfo[m.slug]?.status || null,
    bench: teamInfo[m.slug]?.bench || false,
  };
});

// ---------- item level history (one point per day, 90 days) ----------
const histFile = path.join(DATA, 'history.json');
const oldHistory = await readJSON(histFile, {});
const history = Object.fromEntries(chars.map((c) => [c.slug, oldHistory[c.slug]]).filter(([, h]) => h));
const today = new Date().toISOString().slice(0, 10);
const cutoff = new Date(Date.now() - 90 * 864e5).toISOString().slice(0, 10);
for (const c of chars) {
  if (c.missing || c.ilvl == null) continue;
  const h = (history[c.slug] ||= []).filter((p) => p.d >= cutoff && p.d !== today);
  h.push({ d: today, i: c.ilvl, l: c.level });
  history[c.slug] = h;
}

// ---------- weekly raid kills: lifetime counts minus a snapshot from just before the weekly reset ----------
function lastResetTs(now = Date.now()) {
  const eu = region === 'eu';
  const day = eu ? 3 : 2, hour = eu ? 4 : 15; // UTC: US Tue 15:00, EU Wed 04:00
  const d = new Date(now);
  const r = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour));
  r.setUTCDate(r.getUTCDate() - ((r.getUTCDay() - day + 7) % 7));
  if (r.getTime() > now) r.setUTCDate(r.getUTCDate() - 7);
  return r.getTime();
}
const weekFile = path.join(DATA, 'raid-weeks.json');
const wk = await readJSON(weekFile, { weekStart: 0, base: {}, baseAt: {}, last: {}, lastAt: {} });
const ws = lastResetTs();
const nowTs = Date.now();
if (wk.weekStart !== ws) {
  // New week: the newest snapshot taken before the reset becomes this week's starting point.
  const base = {}, baseAt = {};
  for (const [slug, snap] of Object.entries(wk.last || {})) {
    if ((wk.lastAt?.[slug] || 0) <= ws) { base[slug] = snap; baseAt[slug] = wk.lastAt[slug]; }
  }
  Object.assign(wk, { weekStart: ws, base, baseAt });
}
for (const c of chars) {
  if (!c.bk) continue;
  if (!wk.base[c.slug]) { wk.base[c.slug] = c.bk; wk.baseAt[c.slug] = nowTs; } // first time we see them: start counting now
  const b = wk.base[c.slug];
  c.wk = { since: Math.max(wk.baseAt[c.slug] || ws, ws) };
  for (const key of Object.keys(c.bk)) c.wk[key] = c.bk[key].map((n, i) => Math.max(0, n - (b[key]?.[i] || 0)));
  wk.last[c.slug] = c.bk; wk.lastAt[c.slug] = nowTs;
}

// ---------- write ----------
await fs.mkdir(DATA, { recursive: true });
const out = {
  generatedAt: new Date().toISOString(),
  region,
  siteTitle: cfg.siteTitle || 'Guild Audit',
  guild: guildInfo ? { name: guildInfo.name, faction: guildInfo.faction?.name, members: guildInfo.member_count, ruleset: guildInfo.ruleset?.name || null } : { name: cfg.guild },
  teams,
  enchantSlots: cfg.enchantSlots || [],
  weekStart: ws,
  raidBosses: Object.fromEntries(Object.entries(BOSSES).map(([k, v]) => [k, v.map((b) => b.name)])),
  characters: chars,
};
await fs.writeFile(path.join(DATA, 'roster.json'), JSON.stringify(out));
await fs.writeFile(histFile, JSON.stringify(history));
await fs.writeFile(cacheFile, JSON.stringify(itemCache));
await fs.writeFile(weekFile, JSON.stringify(wk));
log(`Done: ${chars.length} characters, ${chars.filter((c) => c.missing).length} not found, ${calls} API calls.`);
