// Shelfwatch update checker.
// GitHub Actions runs this on a schedule. It reads data/tracking.json (the titles
// you're reading, sent from the site), visits each title's page on its source,
// finds the newest chapter number, and writes data/latest.json for the site to read.
// Needs Node 20 or newer. No packages to install.

import fs from "node:fs/promises";

const TRACKING = "data/tracking.json";
const OUTPUT = "data/latest.json";
const DELAY_MS = 1500;          // pause between two visits to the same site
const GIVE_UP_AFTER = 3;        // stop visiting a site after this many blocks in a row
const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";
const BOT_UA = "Shelfwatch-checker/1.0 (personal reading tracker)";
const PAID = ["tapas.io", "tappytoon.com", "lezhinus.com", "webtoons.com"];

const sleep = ms => new Promise(r => setTimeout(r, ms));
const norm = s => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
class Blocked extends Error {}

/* ---------- Fetching ---------- */
async function get(url, { json = false, ua = BROWSER_UA, body = null } = {}) {
  const res = await fetch(url, {
    method: body ? "POST" : "GET",
    body: body ? JSON.stringify(body) : undefined,
    headers: {
      "User-Agent": ua,
      "Accept": json ? "application/json" : "text/html,application/xhtml+xml",
      "Accept-Language": "en-US,en;q=0.9",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    signal: AbortSignal.timeout(25000),
  });
  const text = await res.text();
  const challenge = /Just a moment\.\.\.|cf-browser-verification|challenge-platform|Attention Required/i.test(text.slice(0, 20000));
  if ([403, 429, 503].includes(res.status) || (challenge && text.length < 60000)) {
    throw new Blocked(`blocked by the site (HTTP ${res.status}${challenge ? ", bot check" : ""})`);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if (!json) return text;
  try { return JSON.parse(text); } catch { throw new Error("answer wasn't JSON"); }
}

/* ---------- Reading chapter numbers ---------- */
const MAX_CHAPTER = 5000;
function keep(nums, v) {
  const n = parseFloat(String(v).replace(",", "."));
  if (Number.isFinite(n) && n >= 0 && n < MAX_CHAPTER) nums.push(n);
}

// Pull chapter numbers out of a page's HTML. Works for most reader themes:
// data-num attributes, chapter links, "Chapter 123" labels, and data embedded as JSON.
function fromHtml(html, { mangago = false, url = "" } = {}) {
  // Keep only the part of the page about this title when its chapter links can be told apart:
  // their address contains this title's own address (e.g. /title/207r5-ouroboros/…).
  let path = ""; try { path = new URL(url).pathname.replace(/\/+$/, ""); } catch {}
  if (path && path.split("/").filter(Boolean).length >= 2) {
    const own = [...html.matchAll(/href=["']([^"']+)["']/gi)].map(m => m[1]).filter(h => h.includes(path + "/"));
    const ownNums = [];
    for (const h of own) { const m = h.match(/(?:chapter|chapitre|ch|episode|ep)[-_/]?(\d+(?:\.\d+)?)(?=$|[/?#-])/i); if (m) keep(ownNums, m[1]); }
    if (ownNums.length >= 1) return Math.max(...ownNums);
  }
  const nums = [];
  for (const m of html.matchAll(/data-num=["']([\d.]+)["']/gi)) keep(nums, m[1]);
  for (const m of html.matchAll(/href=["'][^"']*?\/(?:chapter|chapitre|ch|episode|ep)[-_/]?(\d+(?:\.\d+)?)(?=[/"'?#-])/gi)) keep(nums, m[1]);
  for (const m of html.matchAll(/>\s*(?:Chapter|Ch\.?|Episode|Ep\.?)\s*(\d+(?:\.\d+)?)/gi)) keep(nums, m[1]);
  for (const m of html.matchAll(/"(?:chapter|chapterNumber|chapter_number|chap|chapterNum)"\s*:\s*"?(\d+(?:\.\d+)?)"?/gi)) keep(nums, m[1]);
  if (mangago) for (const m of html.matchAll(/\/c(\d+(?:\.\d+)?)\//g)) keep(nums, m[1]);
  // Embedded app data (Next.js and similar)
  const next = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (next) { try { const n = fromJson(JSON.parse(next[1])); if (n != null) nums.push(n); } catch {} }
  return nums.length ? Math.max(...nums) : null;
}

// Walk JSON and collect numbers found inside anything whose key mentions "chapter".
function fromJson(data) {
  const nums = [];
  const walk = (o, inChapters) => {
    if (Array.isArray(o)) { for (const x of o) walk(x, inChapters); return; }
    if (!o || typeof o !== "object") return;
    for (const [k, v] of Object.entries(o)) {
      const chapterKey = /chapter|chap/i.test(k);
      if ((inChapters || chapterKey) && /^(number|chapter|chapterNumber|chapter_number|num|chap|chapterNum)$/i.test(k) && (typeof v === "number" || typeof v === "string")) keep(nums, v);
      if (v && typeof v === "object") walk(v, inChapters || chapterKey);
    }
  };
  walk(data, false);
  return nums.length ? Math.max(...nums) : null;
}

/* ---------- Sources ---------- */
async function mangadex(item) {
  let id = item.mdId || item.url?.match(/mangadex\.org\/title\/([0-9a-f-]{36})/)?.[1];
  if (!id) {
    const found = await get(`https://api.mangadex.org/manga?limit=10&title=${encodeURIComponent(item.title)}&contentRating[]=safe&contentRating[]=suggestive&contentRating[]=erotica&contentRating[]=pornographic`, { json: true, ua: BOT_UA });
    const want = norm(item.title);
    const LANG = { manhwa: ["ko"], manga: ["ja"], manhua: ["zh", "zh-hk"] }[item.cat];
    const hit = (found.data || []).find(m => {
      const a = m.attributes || {};
      if (LANG && a.originalLanguage && !LANG.includes(a.originalLanguage)) return false;
      const names = [...Object.values(a.title || {}), ...(a.altTitles || []).flatMap(t => Object.values(t))];
      return names.some(n => norm(n) === want);
    });
    if (!hit) throw new Error("not found on MangaDex by title");
    id = hit.id;
    await sleep(300);
  }
  const ch = await get(`https://api.mangadex.org/chapter?manga=${id}&limit=1&translatedLanguage%5B%5D=en&order%5Bchapter%5D=desc&contentRating%5B%5D=safe&contentRating%5B%5D=suggestive&contentRating%5B%5D=erotica&contentRating%5B%5D=pornographic`, { json: true, ua: BOT_UA });
  const n = parseFloat(ch.data?.[0]?.attributes?.chapter);
  if (!Number.isFinite(n)) throw new Error("no English chapters on MangaDex");
  return { latest: n, mdId: id };
}

async function atsumaru(item) {
  const id = item.url.match(/atsu\.moe\/manga\/([^/?#]+)/)?.[1];
  if (id) {
    // Atsumaru's app loads its data from its own API. Try the likely addresses first.
    for (const api of [`https://atsu.moe/api/manga/page?id=${id}`, `https://atsu.moe/api/manga/info?mangaId=${id}`, `https://atsu.moe/api/manga/chapters?id=${id}`]) {
      try {
        const n = fromJson(await get(api, { json: true }));
        if (n != null) return { latest: n, how: "api" };
      } catch (e) { if (e instanceof Blocked) throw e; }
      await sleep(400);
    }
  }
  return page(item);
}

function meta(html, prop) {
  const m = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]*content=["']([^"']+)["']`, "i"))
    || html.match(new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["']${prop}["']`, "i"));
  return m ? m[1].replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"').trim() : "";
}
async function page(item, opts = {}) {
  const html = await get(item.url);
  const n = fromHtml(html, { ...opts, url: item.url });
  if (n == null) throw new Error("page loaded but no chapter numbers found");
  // The page's picture and name, for titles added with just a link
  const cover = meta(html, "og:image");
  const title = meta(html, "og:title").replace(/\s*[|–-]\s*(Comix|Read|Manga|Manhwa).*$/i, "").replace(/^Read\s+/i, "").trim();
  return { latest: n, ...(cover ? { cover } : {}), ...(title ? { title } : {}) };
}

const COMIX_HOSTS = ["comix.to", "comix.li", "comix.io", "comix.so", "comix.cc"];
function route(item) {
  const host = item.url ? new URL(item.url).hostname.replace(/^www\./, "") : "";
  // The link you read on comes first; MangaDex is the fallback.
  if (host.endsWith("atsu.moe")) return ["Atsumaru", () => atsumaru(item)];
  if (host.endsWith("violetmanga.com")) return ["Violet Scans", () => page(item)];
  if (host.endsWith("theblank.net")) return ["TheBlank", () => page(item)];
  if (host.endsWith("mangafire.to")) return ["MangaFire", () => page(item)];
  if (COMIX_HOSTS.some(h => host.endsWith(h))) return ["Comix", () => page(item)];
  if (item.mdId || host === "mangadex.org") return ["MangaDex", () => mangadex(item)];
  if (host.includes("mangago")) return ["Mangago", () => page(item, { mangago: true })];
  if (host && !PAID.some(p => host.endsWith(p))) return [host, () => page(item)];
  // No usable link: MangaUpdates (if linked), else MangaDex by title, with MangaUpdates as the backup.
  if (item.muId) return ["MangaUpdates", () => mangaupdatesById(item)];
  return ["MangaDex (by title)", () => mangadex(item)];
}

// MangaUpdates tracks scanlation releases for almost every manhwa, so it's the backup
// when a reading site blocks the checker or the page has no chapter list.
function similar(a, b) {
  a = norm(a); b = norm(b); if (!a || !b) return 0; if (a === b) return 1;
  const bg = t => { const m = new Map(); for (let i = 0; i < t.length - 1; i++) { const k = t.slice(i, i + 2); m.set(k, (m.get(k) || 0) + 1); } return m; };
  const x = bg(a), y = bg(b); let hit = 0; for (const [k, n] of x) hit += Math.min(n, y.get(k) || 0);
  return (2 * hit) / (a.length + b.length - 2 || 1);
}
// MangaUpdates lists the light novel and the comic of a series as separate entries with the same name,
// so only entries of the right kind count: never a novel for a manga/manhwa/manhua, and the matching type first.
const MU_TYPE = { manhwa: "manhwa", manga: "manga", manhua: "manhua", ln: "novel" };
async function mangaupdates(item) {
  const want = MU_TYPE[item.cat] || "";
  for (const name of [item.title, item.altTitle].filter(Boolean)) {
    const d = await get("https://api.mangaupdates.com/v1/series/search", { json: true, ua: BOT_UA, body: { search: name, perpage: 10 } });
    const best = (d.results || []).map(r => {
      const rec = r.record || {}, type = String(rec.type || "").toLowerCase();
      const novel = type === "novel";
      if (want !== "novel" && novel) return null;
      if (want === "novel" && !novel) return null;
      const sim = Math.max(similar(name, r.hit_title), similar(name, rec.title));
      return { r: rec, sim, exact: !want || type === want };
    }).filter(x => x && x.exact && x.sim >= 0.8)
      .sort((a, b) => b.sim - a.sim)[0];
    if (best) {
      let n = Number(best.r.latest_chapter);
      if (!(n > 0) && best.r.series_id) {
        // search results don't always carry the chapter count: read it from the series itself
        await sleep(500);
        const full = await get(`https://api.mangaupdates.com/v1/series/${best.r.series_id}`, { json: true, ua: BOT_UA });
        n = Number(full.latest_chapter);
      }
      if (n > 0) return { latest: n, via: "MangaUpdates", muId: best.r.series_id };
    }
    await sleep(800);
  }
  throw new Error("not found on MangaUpdates");
}
async function mangaupdatesById(item) {
  const d = await get(`https://api.mangaupdates.com/v1/series/${item.muId}`, { json: true, ua: BOT_UA });
  const n = Number(d.latest_chapter);
  if (!(n > 0)) throw new Error("MangaUpdates has no chapter count for it");
  return { latest: n, via: "MangaUpdates" };
}
async function fallback(item, source) {
  if (item.muId) { try { return await mangaupdatesById(item); } catch (e) {} await sleep(400); }
  if (!source.startsWith("MangaDex")) { try { return { ...(await mangadex(item)), via: "MangaDex" }; } catch (e) {} await sleep(400); }
  return mangaupdates(item);
}

/* ---------- Run ---------- */
// Reading lists: shared from each logged-in account through Firestore, plus data/tracking.json if present.
async function firestoreLists(project) {
  const out = [];
  let page = "";
  do {
    const url = `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents/trackers?pageSize=100${page ? "&pageToken=" + encodeURIComponent(page) : ""}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Firestore answered ${res.status}`);
    const d = await res.json();
    for (const doc of d.documents || []) {
      try { out.push(...JSON.parse(doc.fields?.json?.stringValue || "[]")); } catch (e) {}
    }
    page = d.nextPageToken || "";
  } while (page);
  return out;
}
const fileList = JSON.parse(await fs.readFile(TRACKING, "utf8").catch(() => "[]"));
let cloudList = [];
if (process.env.FIRESTORE_PROJECT) {
  try { cloudList = await firestoreLists(process.env.FIRESTORE_PROJECT); console.log(`Read ${cloudList.length} titles from accounts.`); }
  catch (e) { console.log("Couldn't read reading lists from Firestore: " + e.message); }
}
const seenIds = new Set();
const tracking = [...cloudList, ...fileList].filter(t => t && t.id && !seenIds.has(t.id) && seenIds.add(t.id));
const previous = JSON.parse(await fs.readFile(OUTPUT, "utf8").catch(() => "{}"));
const results = { ...(previous.results || {}) };
const now = new Date().toISOString();

// Group titles by source so each site gets one visit at a time.
const groups = new Map();
for (const item of tracking) {
  if (!item?.id || !item?.title) continue;
  const [source, run] = route(item);
  if (!groups.has(source)) groups.set(source, []);
  groups.get(source).push({ item, run });
}

const sites = {};
await Promise.all([...groups].map(async ([source, jobs]) => {
  const s = sites[source] = { titles: jobs.length, found: 0, blocked: 0, failed: 0, skipped: 0, errors: {} };
  let blockedRow = 0;
  for (const { item, run } of jobs) {
    const prev = results[item.id] || {};
    const skip = blockedRow >= GIVE_UP_AFTER;
    if (skip) s.skipped++;
    try {
      let r;
      try { if (skip) throw new Blocked("site skipped"); r = await run(); }
      catch (e) { if (e instanceof Blocked && !skip){ blockedRow++; s.blocked++; } r = await fallback(item, source); s.fallback = (s.fallback || 0) + 1; if (!skip) s.errors["used a backup source"] = (s.errors["used a backup source"] || 0) + 1; }
      if (!skip) blockedRow = r.via ? blockedRow : 0;
      s.found++;
      results[item.id] = { latest: r.latest, checkedAt: now, source: r.via ? `${r.via} (backup)` : source, ok: true, ...(r.mdId ? { mdId: r.mdId } : {}), ...(r.muId ? { muId: r.muId } : {}), ...(r.cover ? { cover: r.cover } : {}), ...(r.title ? { title: r.title } : {}) };
    } catch (e) {
      const blocked = e instanceof Blocked;
      blocked ? s.blocked++ : s.failed++;
      const msg = e.name === "TimeoutError" ? "timed out" : (e.message || String(e));
      s.errors[msg] = (s.errors[msg] || 0) + 1;
      results[item.id] = { ...prev, checkedAt: now, source, ok: false, error: msg };
    }
    await sleep(DELAY_MS);
  }
}));

// Forget titles that are no longer on the tracking list.
const ids = new Set(tracking.map(t => t.id));
for (const id of Object.keys(results)) if (!ids.has(id)) delete results[id];

await fs.mkdir("data", { recursive: true });
await fs.writeFile(OUTPUT, JSON.stringify({ updatedAt: now, sites, results }, null, 1));

/* ---------- Report (shows on the GitHub Actions run page) ---------- */
let md = `## Chapter check\n\n${tracking.length} titles · ${now}\n\n| Source | Titles | Found | Blocked | Failed | Skipped |\n|---|---:|---:|---:|---:|---:|\n`;
for (const [k, s] of Object.entries(sites)) md += `| ${k} | ${s.titles} | ${s.found} | ${s.blocked} | ${s.failed} | ${s.skipped} |\n`;
const problems = Object.entries(sites).filter(([, s]) => Object.keys(s.errors).length);
if (problems.length) {
  md += `\n### What went wrong\n\n`;
  for (const [k, s] of problems) for (const [msg, n] of Object.entries(s.errors)) md += `- **${k}**: ${msg} (${n})\n`;
}
console.log(md);
if (process.env.GITHUB_STEP_SUMMARY) await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, md);
