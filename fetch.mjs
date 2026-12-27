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

// ---------- one-time check: any retail-style route with per-boss raid kills? ----------
const debugDump = {};
{
  const slug = 'brain-required';
  const tryGet = async (url) => {
    try { const r = await fetch(url, { headers: { Authorization: `Bearer ${TOKEN}` } }); const t = await r.text(); return { status: r.status, len: t.length, body: t }; }
    catch (e) { return { status: 0, len: 0, body: String(e) }; }
  };
  const base = `${API}/profile/wow/character/${encodeURIComponent(slug)}`;
  for (const ns of [`profile-${region}`, `profile-classic-${region}`, `profile-classic1x-${region}`, `profile-forever-${region}`]) {
    const r = await tryGet(`${base}/encounters/raids?namespace=${ns}&locale=${locale}`);
    debugDump['raids@' + ns] = { status: r.status, len: r.len, body: r.body.slice(0, 1500) };
  }
  // full statistics: every name that mentions a Forever raid or boss
  const st = await tryGet(`${base}/achievements/statistics?namespace=${NS.profile}&locale=${locale}`);
  const names = [...st.body.matchAll(/"name":"([^"]+)"/g)].map((m) => m[1]);
  debugDump.statistics = { status: st.status, len: st.len, raidish: names.filter((n) => /Barrow|Hyjal|Onyxia|raid|Sonya|Wild King|Bandalar|Deepscar|Khalith|Amethrax|Ravus|Tangleclaw|Well of Sorrow|Del'lynar|Umbrinoth|Gloomlurker|Kathris|Minderel|Council|Sylvestris|Gharalis|Ancient of Decay|Battalion|Nythus/i.test(n)) };
  // achievements incl. criteria (retail shows per-boss criteria on raid achievements)
  const ach = await tryGet(`${base}/achievements?namespace=${NS.profile}&locale=${locale}`);
  let achJson = null; try { achJson = JSON.parse(ach.body); } catch {}
  const list = achJson?.achievements || [];
  debugDump.achievements = { status: ach.status, total: list.length, sample: list.slice(0, 3), raidish: list.filter((a) => /Barrow|Hyjal|Onyxia|Conqueror|Wild|raid/i.test(JSON.stringify(a))).slice(0, 10) };
  // static achievement index: find Forever raid achievements (Legacy challenges) and their criteria
  const idx = await tryGet(`${API}/data/wow/achievement/index?namespace=${NS.static}&locale=${locale}`);
  let ij = null; try { ij = JSON.parse(idx.body); } catch {}
  const raidAch = (ij?.achievements || []).filter((a) => /Barrow|Hyjal|Onyxia|Conqueror|Wild|Warden|Prison/i.test(a.name || ''));
  debugDump.achievementIndex = { status: idx.status, count: (ij?.achievements || []).length, raidAch };
  for (const a of raidAch.slice(0, 6)) {
    const one = await tryGet(`${API}/data/wow/achievement/${a.id}?namespace=${NS.static}&locale=${locale}`);
    debugDump['ach_' + a.id] = { status: one.status, body: one.body.slice(0, 3000) };
    const mine = list.find((x) => x.id === a.id);
    debugDump['mine_' + a.id] = mine || null;
  }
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
  const [eq, sp, pr, rd, md, st, as] = await Promise.all([
    api(`${base}/equipment`), api(`${base}/specializations`), api(`${base}/professions`),
    api(`${base}/encounters/raids`), api(`${base}/character-media`), api(`${base}/statistics`), api(`${base}/achievements/statistics`),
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

// ---------- write ----------
await fs.mkdir(DATA, { recursive: true });
const out = {
  generatedAt: new Date().toISOString(),
  region,
  siteTitle: cfg.siteTitle || 'Guild Audit',
  guild: guildInfo ? { name: guildInfo.name, faction: guildInfo.faction?.name, members: guildInfo.member_count, ruleset: guildInfo.ruleset?.name || null } : { name: cfg.guild },
  teams,
  enchantSlots: cfg.enchantSlots || [],
  characters: chars,
};
await fs.writeFile(path.join(DATA, 'roster.json'), JSON.stringify(out));
await fs.writeFile(path.join(DATA, 'debug-raw.json'), JSON.stringify(debugDump, null, 1));
await fs.writeFile(histFile, JSON.stringify(history));
await fs.writeFile(cacheFile, JSON.stringify(itemCache));
log(`Done: ${chars.length} characters, ${chars.filter((c) => c.missing).length} not found, ${calls} API calls.`);
