// Daily EXP snapshot with a MapleBot cross-check / gap-recovery source.
// Primary: Nexon no-auth ranking (official, current values).
// Secondary: maplebot.io public character payload (one GET/day, personal use).
//   - levelHistory carries exact cumulative per-level EXP snapshots, which lets
//     us rebuild days our own cron missed.
//   - if Nexon is down, its `character.exp` is used as a same-day fallback so
//     the feed never silently freezes for days again.
// Both sources ultimately read Nexon's ranking: MapleBot is a corroborating
// mirror, NOT an independent measurement. It is used for validation, gap
// healing and outage fallback.
//
// maplebot.io/robots.txt marks /api/ as Disallow for crawlers. This job is a
// single-user personal dashboard making exactly ONE request per day, no
// crawling, no rate-limit bypass. Set MAPLEBOT_REF=off to disable it entirely.
import { readFileSync, writeFileSync } from 'node:fs';

const NAME = 'PaLaDingZhen';
const API = 'https://www.nexon.com/api/maplestory/ranking/v1/no-auth/na/overall'
  + '?id=weekly&reboot_index=0&page_index=1&character_name=' + encodeURIComponent(NAME);
const MB_API = 'https://maplebot.io/api/character/' + encodeURIComponent(NAME) + '?region=NA';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const NEXON_REFERER = 'https://www.nexon.com/maplestory/rankings/north-america/overall/weekly?world_type=both';
const MB_REFERER = 'https://maplebot.io/character/' + NAME + '?region=NA';
const FILE = 'snapshot.json';
const KEY = NAME.toLowerCase();

// The ranking response carries characterImgURL: a 96x96 PNG of the character's
// CURRENT hair / cash outfit / weapon. Embed it as a data URI so the app never
// has to reach msavatar*.nexon.net (unreliable on some CN networks).
async function fetchAvatar(url, fallback) {
  if (!url || !/^https:\/\/msavatar\d*\.nexon\.net\//.test(url)) return fallback;
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'image/png,image/*' },
      signal: AbortSignal.timeout(12000),
      cache: 'no-store'
    });
    if (!r.ok) return fallback;
    const b = Buffer.from(await r.arrayBuffer());
    if (b.length < 100 || b.length > 200000) return fallback;
    if (b[0] !== 0x89 || b.toString('ascii', 1, 4) !== 'PNG') return fallback;
    return 'data:image/png;base64,' + b.toString('base64');
  } catch (e) {
    console.warn('avatar fetch skipped: ' + e.message);
    return fallback;
  }
}

async function fetchNexon() {
  const res = await fetch(API, {
    headers: { 'User-Agent': UA, Accept: 'application/json', Referer: NEXON_REFERER },
    signal: AbortSignal.timeout(15000),
    cache: 'no-store'
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const j = await res.json();
  const row = (j.ranks || []).find(r => String(r.characterName || '').toLowerCase() === KEY);
  if (!row) throw new Error('character not found in ranking response');
  const expT = Number(row.exp) / 1e12;
  if (!isFinite(expT) || expT <= 0) throw new Error('unexpected exp value ' + row.exp);
  return {
    level: +row.level, expT,
    worldID: +row.worldID || 0, legionLevel: +row.legionLevel || 0,
    rank: +row.rank || 0, img: row.characterImgURL || '', source: 'nexon'
  };
}

async function fetchMaplebot() {
  if (process.env.MAPLEBOT_REF === 'off') return null;
  try {
    const r = await fetch(MB_API, {
      headers: {
        'User-Agent': UA + ' MapleProgress-PersonalDashboard/1.0',
        Accept: 'application/json',
        Referer: MB_REFERER
      },
      signal: AbortSignal.timeout(15000),
      cache: 'no-store'
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    if (!j.success || !j.data) throw new Error('unexpected payload');
    return j.data;
  } catch (e) {
    console.warn('MapleBot reference unavailable (non-fatal): ' + e.message);
    return null;
  }
}

function fallbackFromMaplebot(mb) {
  if (!mb || !mb.character) return null;
  const c = mb.character;
  const expT = Number(c.expExact != null ? c.expExact : c.exp) / 1e12;
  if (!isFinite(expT) || expT <= 0 || !c.level) return null;
  return {
    level: +c.level, expT,
    worldID: 0, legionLevel: +(c.legion && c.legion.level) || 0,
    rank: 0, img: c.imageUrl || '', source: 'maplebot'
  };
}

const DAY = 86400000;
function shiftDate(d, n) {
  return new Date(Date.parse(d + 'T00:00:00Z') + n * DAY).toISOString().slice(0, 10);
}

// Rebuild calendar days our cron missed using MapleBot's exact cumulative EXP
// snapshots. The two feeds changed their relative date labelling on 2026-11-07,
// so a single global offset is WRONG: calibrate the offset per gap from the
// EXP values of the two known boundary rows, then fill only interior holes.
function healHistory(arr, mb) {
  const lv = (mb && Array.isArray(mb.levelHistory)) ? mb.levelHistory : [];
  if (lv.length < 5) return null;
  const mbExp = new Map(), mbLv = new Map();
  lv.forEach(r => {
    if (!r || !r.date || r.exp == null) return;
    mbExp.set(r.date, +r.exp / 1e12);
    mbLv.set(r.date, +r.level || 0);
  });
  const own = arr.filter(p => !p.src).slice().sort((a, b) => a.d < b.d ? -1 : 1);
  const allDates = new Set(arr.map(p => p.d));
  const added = [];
  let offUsed = null;

  // Find the MapleBot row whose cumulative EXP equals one of OUR boundary
  // rows; the date difference is the local offset for this gap.
  function offsetFor(p) {
    let best = null, bestDiff = Infinity;
    for (let off = -3; off <= 3; off++) {
      const md = shiftDate(p.d, -off);
      const v = mbExp.get(md);
      if (v == null) continue;
      const diff = Math.abs(v - (+p.exp));
      if (diff < 0.002 && diff < bestDiff) { bestDiff = diff; best = off; }
    }
    return best;
  }

  for (let i = 1; i < own.length; i++) {
    const a = own[i - 1], b = own[i];
    const n = Math.round((Date.parse(b.d + 'T00:00:00Z') - Date.parse(a.d + 'T00:00:00Z')) / DAY);
    if (n < 2 || n > 60) continue;
    if ((+a.level || 0) !== (+b.level || 0)) continue;   // never span a level-up
    const oa = offsetFor(a), ob = offsetFor(b);
    const off = oa != null ? oa : ob;
    const gapDates = [];
    for (let k = 1; k < n; k++) gapDates.push(shiftDate(a.d, k));
    if (gapDates.every(d => allDates.has(d))) continue;   // already healed, idempotent

    if (off == null) {
      // No boundary match: fall back to value-based assignment. If MapleBot
      // has exactly one cumulative row per missing day, map them in order.
      const inside = [...mbExp.entries()]
        .filter(([, v]) => v > (+a.exp) + 1e-6 && v < (+b.exp) - 1e-6)
        .sort((x, y) => x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0);
      if (inside.length === gapDates.length) {
        inside.forEach(([md, v], k) => added.push({
          d: gapDates[k], exp: +v.toFixed(6), level: +mbLv.get(md) || +b.level, src: 'maplebot'
        }));
      } else {
        gapDates.forEach(d => added.push({ d, exp: null, level: +b.level, src: 'interp' }));
      }
      continue;
    }
    offUsed = off;
    gapDates.forEach(d => {
      const md = shiftDate(d, -off), v = mbExp.get(md);
      if (v != null && isFinite(v) && v > (+a.exp) + 1e-6 && v < (+b.exp) - 1e-6) {
        added.push({ d, exp: +v.toFixed(6), level: +mbLv.get(md) || +b.level, src: 'maplebot' });
      } else {
        added.push({ d, exp: null, level: +b.level, src: 'interp' });
      }
    });
  }
  if (!added.length) return null;

  // Days with no MapleBot snapshot are linearly interpolated between the two
  // nearest exact cumulative values (never averaged over the whole gap).
  const anchors = arr.concat(added.filter(p => p.exp != null))
    .sort((a, b) => a.d < b.d ? -1 : a.d > b.d ? 1 : 0);
  added.forEach(p => {
    if (p.exp != null) return;
    let before = null, after = null;
    anchors.forEach(q => {
      if (q.exp == null) return;
      if (q.d < p.d && (!before || q.d > before.d)) before = q;
      if (q.d > p.d && (!after || q.d < after.d)) after = q;
    });
    if (!before || !after) return;
    const n = Math.round((Date.parse(after.d + 'T00:00:00Z') - Date.parse(before.d + 'T00:00:00Z')) / DAY);
    const k = Math.round((Date.parse(p.d + 'T00:00:00Z') - Date.parse(before.d + 'T00:00:00Z')) / DAY);
    if (n < 1) return;
    p.exp = +((+before.exp) + ((+after.exp) - (+before.exp)) * k / n).toFixed(6);
  });

  const good = added.filter(p => p.exp != null && isFinite(p.exp));
  const merged = arr.concat(good).sort((a, b) => a.d < b.d ? -1 : a.d > b.d ? 1 : 0);
  const out = [], seen = new Set();
  merged.forEach(p => { if (!seen.has(p.d)) { seen.add(p.d); out.push(p); } });
  const exact = good.filter(p => p.src === 'maplebot');
  return {
    arr: out,
    stats: {
      offsetDays: offUsed,
      recovered: exact.length,
      estimated: good.length - exact.length,
      dates: exact.map(p => p.d).sort()
    }
  };
}

function buildReference(mb, stats, fallbackUsed) {
  if (!mb || !mb.character) return null;
  const c = mb.character;
  const avg = {};
  Object.keys(mb.averageExp || {}).forEach(k => { avg[k] = +(+mb.averageExp[k] / 1e12).toFixed(6); });
  const lv = mb.levelHistory || [];
  const eh = mb.expHistory || [];
  return {
    source: 'maplebot.io',
    asOf: new Date().toISOString(),
    sameUpstream: true,
    fallbackUsed: !!fallbackUsed,
    char: {
      name: c.name, level: +c.level, expT: +(Number(c.expExact != null ? c.expExact : c.exp) / 1e12).toFixed(6),
      expPercent: +c.expPercent || 0, world: c.world || '', job: c.job || '',
      legionLevel: +(c.legion && c.legion.level) || 0
    },
    avgExpT: avg,
    lastDate: lv.length ? lv[lv.length - 1].date : null,
    lastExpT: lv.length ? +(+lv[lv.length - 1].exp / 1e12).toFixed(6) : null,
    daily: eh.slice(-14).map(r => ({
      d: r.date, g: r.exp == null ? null : +(+r.exp / 1e12).toFixed(6), status: r.gainStatus || ''
    })),
    freshness: mb.freshness || {},
    backfill: stats || null
  };
}

async function main() {
  const old = JSON.parse(readFileSync(FILE, 'utf8'));
  const mb = await fetchMaplebot();

  let primary = null, nexonErr = '';
  try { primary = await fetchNexon(); }
  catch (e) { nexonErr = e.message; }
  let fallbackUsed = false;
  if (!primary) {
    primary = fallbackFromMaplebot(mb);
    if (primary) { fallbackUsed = true; console.warn('Nexon failed (' + nexonErr + '), using MapleBot fallback'); }
    else throw new Error('Nexon: ' + nexonErr + ' | MapleBot fallback unavailable');
  }

  const d = new Date().toISOString().slice(0, 10);
  const hist = { ...(old.history || {}) };
  let arr = (hist[NAME] || hist[KEY] || []).filter(p => p.d !== d);
  arr.push({ d, exp: +primary.expT.toFixed(6), level: primary.level, ...(fallbackUsed ? { src: 'maplebot' } : {}) });
  arr.sort((a, b) => a.d < b.d ? -1 : a.d > b.d ? 1 : 0);

  const healed = healHistory(arr, mb);
  if (healed) arr = healed.arr;
  hist[NAME] = arr.slice(-180);

  const prev = (old.characters || [])[0] || {};
  const out = {
    updatedAt: new Date().toISOString(),
    stale: false,
    source: fallbackUsed
      ? 'MapleBot fallback (Nexon ranking unavailable) via GitHub Actions -> jsDelivr mirror'
      : 'Nexon ranking v1 via GitHub Actions -> jsDelivr mirror (MapleBot cross-check)',
    characters: [{
      name: NAME,
      level: primary.level,
      exp: +primary.expT.toFixed(6),
      job: prev.job || (mb && mb.character && mb.character.job) || 'Paladin',
      worldID: primary.worldID || prev.worldID || 0,
      legionLevel: primary.legionLevel || prev.legionLevel || 0,
      rank: primary.rank || prev.rank || 0,
      region: 'NA',
      avatar: await fetchAvatar(primary.img, prev.avatar || ''),
      avatarSource: primary.img || prev.avatarSource || '',
      d: d
    }],
    history: hist,
    reference: buildReference(mb,
      (healed && healed.stats) || (old.reference && old.reference.backfill) || null,
      fallbackUsed)
  };
  writeFileSync(FILE, JSON.stringify(out, null, 2) + '\n');
  console.log('OK ' + d + ' Lv' + primary.level + ' exp=' + primary.expT.toFixed(6) + 'T'
    + ' source=' + primary.source
    + (healed ? ' backfill=' + JSON.stringify(healed.stats) : '')
    + ' reference=' + (out.reference ? 'yes' : 'no'));
}

// A failed fetch must NOT look like a green run. Exit non-zero so GitHub
// reports the failed run (and sends its failure notification), keep yesterday's
// snapshot untouched, and let the app's freshness badge warn on the phone once
// the data is >30h old. No silent success, no fake timestamp.
main().catch(e => { console.error('FAILED (kept previous snapshot): ' + e.message); process.exit(1); });
