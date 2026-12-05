/* Sing-along: reads vocab-miner data files (vm web) kept on this device. No data leaves the device. */
"use strict";

const $ = (sel) => document.querySelector(sel);
const view = $("#view");
const DOCS_URL = "https://github.com/theoneisneo/vocab-miner/blob/main/docs/";

// ---------- storage ----------
const DB_NAME = "vocab-miner", STORE = "kv";

function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function kvGet(key) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const r = db.transaction(STORE).objectStore(STORE).get(key);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function kvSet(key, value) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
async function kvDel(key) {
  const db = await idb();
  return new Promise((resolve) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).delete(key);
    tx.oncomplete = () => resolve();
  });
}
async function kvKeys() {
  const db = await idb();
  return new Promise((resolve) => {
    const r = db.transaction(STORE).objectStore(STORE).getAllKeys();
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => resolve([]);
  });
}

const PREFS_KEY = "vm.prefs";
const ALL_RATES = [2, 1.75, 1.5, 1.25, 1, 0.75, 0.5, 0.25];
const prefs = Object.assign({ ruby: true, romaji: true, tr: true, gloss: false, struct: false, ex: false,
  follow: true, loop: false, rate: 1, rates: [1, 0.75, 0.5, 0.25], ask: "auto", showDisplay: true, lessonOpen: true,
  loopGap: 0.5,      // 單句重複: seconds of silence before the line starts again (kept per device, like the rest)
  loopTail: 0,       // 單句重複: seconds played past the line's end, for a last sound that runs on
  fontScale: 1,      // size of the lines' text (per device: a laptop may want it bigger than a phone)
  karaoke: false,    // experimental: light the line being sung piece by piece (播放設定)
  tapLead: 0.3,      // 對時: seconds a tap is moved back, since it always comes after the sound
  dictation: false,  // 聽寫: words left out of each line, put back from a few words below it
  concert: false,    // 只看歌詞: no player and no practice buttons; a tap marks the line being sung, the screen stays on
  autoSec: 5,        // 單字卡／五十音卡 自動播放: seconds per card
  autoSay: true },   // ... and say each card as it comes
  safeJson(localStorageGet(PREFS_KEY)));
// a song side by side (player and controls left, lines right): the same query as in app.css
const WIDE_QUERY = "(min-width: 900px) and (orientation: landscape)";
function localStorageGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function localStorageSet(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } }
function safeJson(s) { try { return JSON.parse(s) || {}; } catch { return {}; } }
// a tab opened from a quiz's example (?line=n&loop=1) repeats that line: 單句重複 is on in that tab only, the
// saved setting stays as it was until the chip is pressed there
let loopThisTab = false;
function savePrefs() {
  const keep = loopThisTab ? { ...prefs, loop: !!safeJson(localStorageGet(PREFS_KEY)).loop } : prefs;
  localStorageSet(PREFS_KEY, JSON.stringify(keep));
}

// ---------- state ----------
let datasets = new Map();   // dataset id -> imported data file
let data = null;            // the dataset of the song being shown
const LANG_NAMES = { ja: "日文", en: "英文", ko: "韓文", zh: "中文" };
const langName = (ds) => LANG_NAMES[(ds && ds.lang || "").split("-")[0]] || "外語";
const SPACED_LANGS = new Set(["en", "ko", "fr", "de", "es", "it", "pt", "nl", "vi", "id"]);
let known = new Map();      // word key -> true/false (overrides status from the data files; shared by all datasets)
let lookups = new Map();    // word key -> how many times the word card was opened (words you keep checking)
let favorites = new Map();  // dataset id -> favourite songs in your order, with separators: [{t:"doc", id} | {t:"sep", label}]
let editingFav = null;      // dataset id whose favourites are being arranged
let player = null, ticker = null, currentLine = -1, loopLine = -1;
let pendingLine = -1;       // line to play as soon as the player is ready (opened from a word card's example)
let loopWait = null;        // timer of the pause between two repeats of a line

function isKnown(w) {
  return known.has(w.key) ? known.get(w.key) : w.status === "known";
}
async function setKnown(w, value) {
  known.set(w.key, value);
  await kvSet("known", Object.fromEntries(known));
}
const saveDatasets = () => kvSet("datasets", Object.fromEntries(datasets));

// ---------- optional features ----------
// Each lives in its own folder and is loaded only when opened. To switch one off, set it to false;
// to remove it, also delete its folder. Data it created stays usable (it uses the normal data file format).
const FEATURES = { create: true,     // web/create/: create a song in the browser
  cards: true };                     // web/cards/: word cards and quiz (the 單字卡 tab of Japanese data)

/** The only interface optional features get to the app. */
function featureApi() {
  return {
    el, toast, dialog, askAI, loadYouTubeApi, validate, isKnown, exampleLine, speakJa, autoRow,
    get autoSay() { return prefs.autoSay !== false; },
    get autoSec() { return autoSeconds(); },
    get datasets() { return datasets; },
    async saveDataset(id, d) { datasets.set(id, d); await saveDatasets(); },
    openDoc(dsId, docId) { location.hash = `#/doc/${encodeURIComponent(dsId)}/${encodeURIComponent(docId)}`; route(); },
    refresh: () => route(),
  };
}

async function openFeature(name) {
  stopPlayer();
  try {
    if (name === "create") (await import("./create/create.js")).openCreate(featureApi());
  } catch (err) {
    dialog("無法開啟這個功能", el("p", {}, "需要網路才能第一次載入。"), el("p", { class: "hint" }, String(err.message || err)));
  }
}

// ---------- helpers ----------
function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined && v !== false) e.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined) e.append(c);
  return e;
}
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), 3000);
}
/** A message that stays until dismissed (errors, settings). */
function dialog(title, ...body) {
  const box = $("#dialog");
  const close = () => { box.hidden = true; };
  const hasAction = body.some((b) => b instanceof Element && b.matches("button.primary"));
  box.replaceChildren(el("div", { class: "dialog-card" },
    el("h2", {}, title), ...body,
    el("button", { class: hasAction ? "secondary" : "primary", onclick: close }, hasAction ? "取消" : "關閉")));
  box.onclick = (ev) => { if (ev.target === box) close(); };
  box.hidden = false;
}
function fmtTime(s) {
  if (s === null || s === undefined) return "";
  const m = Math.floor(s / 60), sec = Math.floor(s % 60);
  return `${m}:${String(sec).padStart(2, "0")}`;
}
function download(name, text) {
  const a = el("a", { href: URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" })), download: name });
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}
const docRoute = (dsId, doc) => `#/doc/${encodeURIComponent(dsId)}/${encodeURIComponent(doc.id)}`;
// local media belongs to the song, not to the data file, so it survives renaming or updating a data file
const mediaKey = (doc) => `media:${doc.id}`;

/** Share of content-word tokens in a doc that are known, and the number of distinct new content words. */
function docStats(ds, doc) {
  let total = 0, ok = 0;
  const fresh = new Set();
  for (const line of doc.lines) for (const s of line.seg) {
    const wi = s[2];
    if (wi === null || wi === undefined) continue;
    const w = ds.words[wi];
    if (!w || w.grammar || w.foreign) continue;     // grammar and other-language words are not the target
    total++;
    if (isKnown(w)) ok++; else fresh.add(w.key);
  }
  return { pct: total ? Math.round((100 * ok) / total) : 0, fresh: fresh.size };
}

// ---------- validation ----------
/** Problems with an imported file, in plain language; empty when the file can be used. */
function validate(d) {
  const p = [];
  if (!d || typeof d !== "object" || Array.isArray(d)) return ["檔案內容不是一個 JSON 物件。"];
  if (d.format !== "vocab-miner-web") p.push(`format 應該是 "vocab-miner-web"，這個檔案是 ${JSON.stringify(d.format)}。`);
  if (d.version !== 1) p.push(`version 應該是 1，這個檔案是 ${JSON.stringify(d.version)}（可能是較新或較舊的工具產生的）。`);
  if (!Array.isArray(d.words)) p.push("缺少 words 陣列（詞彙清單）。");
  if (!Array.isArray(d.docs) || !d.docs.length) p.push("缺少 docs 陣列，或裡面沒有任何歌曲。");
  if (d.albums !== undefined && !Array.isArray(d.albums)) p.push("albums 應該是陣列（專輯分組，選填）。");
  if (p.length) return p;
  d.words.forEach((w, i) => {
    if (p.length < 8 && (!w || typeof w.key !== "string" || typeof w.lemma !== "string"))
      p.push(`words[${i}] 需要文字欄位 key 和 lemma。`);
  });
  const ids = new Set();
  d.docs.forEach((doc, i) => {
    if (p.length >= 8) return;
    const where = `docs[${i}]${doc && doc.title ? `（${doc.title}）` : ""}`;
    if (!doc || typeof doc.id !== "string") { p.push(`${where} 需要文字欄位 id。`); return; }
    if (ids.has(doc.id)) p.push(`${where} 的 id 重複：${doc.id}`);
    ids.add(doc.id);
    if (!Array.isArray(doc.lines)) { p.push(`${where} 需要 lines 陣列。`); return; }
    doc.lines.forEach((line, j) => {
      if (p.length >= 8) return;
      if (!line || !Array.isArray(line.seg)) { p.push(`${where} 第 ${j + 1} 句需要 seg 陣列。`); return; }
      for (const s of line.seg) {
        if (!Array.isArray(s) || typeof s[0] !== "string") { p.push(`${where} 第 ${j + 1} 句的 seg 格式不對（每段應為 [文字, 讀音, 詞編號]）。`); return; }
        if (s[2] !== null && s[2] !== undefined && !(Number.isInteger(s[2]) && s[2] >= 0 && s[2] < d.words.length)) {
          p.push(`${where} 第 ${j + 1} 句指到不存在的詞編號 ${s[2]}。`); return;
        }
      }
      for (const k of ["start", "end"]) {
        if (line[k] !== null && line[k] !== undefined && typeof line[k] !== "number") p.push(`${where} 第 ${j + 1} 句的 ${k} 應該是秒數。`);
      }
    });
  });
  return p;
}

// ---------- routing ----------
function route() {
  stopPlayer();
  // #/doc/<data file>/<song>, optionally ?line=<n> (from a word card's example: start at that line), and &loop=1
  // (from a quiz, in a new tab: repeat that line)
  const m = location.hash.match(/^#\/doc\/([^/]+)\/([^?]+)(?:\?line=(\d+)(&loop=1)?)?$/);
  if (m) {
    const ds = datasets.get(decodeURIComponent(m[1]));
    const doc = ds && ds.docs.find((d) => d.id === decodeURIComponent(m[2]));
    if (doc && m[4]) {
      loopThisTab = true;
      prefs.loop = true;
    }
    if (doc) return renderDoc(decodeURIComponent(m[1]), ds, doc, m[3] === undefined ? null : Number(m[3]));
  }
  // #/ds/<data file>: the home page on that data file's tab (the middle part of the breadcrumb)
  const d = location.hash.match(/^#\/ds\/(.+)$/);
  if (d && datasets.has(decodeURIComponent(d[1]))) {
    prefs.homeDs = decodeURIComponent(d[1]);
    savePrefs();
  }
  renderHome();
}

/** The breadcrumb in the top bar: Sing-along › data file › song (on a phone: the icon › song). */
function setCrumbs(dsId = null, dsTitle = "", page = null) {
  $(".topbar").classList.toggle("in-doc", !!page);
  $("#crumb-ds").hidden = !dsId;
  if (dsId) {
    const a = $("#crumb-ds-link");
    a.textContent = dsTitle || dsId;
    a.href = `./#/ds/${encodeURIComponent(dsId)}`;
  }
  $("#crumb-page").hidden = !page;
  $("#title").textContent = page || "";
  document.title = page ? `${page} · Sing-along` : "Sing-along";
}
window.addEventListener("hashchange", route);

// ---------- home ----------
function renderHome() {
  renderSeq++;
  editCtx = null;
  editingLines = false;
  setCrumbs();
  $("#fav-btn").hidden = true;
  view.replaceChildren();
  if (!datasets.size) {
    view.append(el("div", { class: "empty" },
      el("h2", {}, "還沒有資料"),
      el("p", {}, "這個網頁顯示 vocab-miner 產生的資料檔（songs.json）：歌詞或台詞、讀音、拼音、翻譯和單字釋義。"),
      el("p", {}, "產生資料檔：在電腦上用 vocab-miner 處理你自己的字幕或歌詞，再執行 ", el("code", {}, "uv run vm web"),
        "。步驟見 ", el("a", { href: DOCS_URL + "getting-started.md", target: "_blank", rel: "noopener" }, "入門教學"),
        "；想自己產生檔案，格式見 ", el("a", { href: DOCS_URL + "web-data-format.md", target: "_blank", rel: "noopener" }, "資料檔格式"), "。"),
      el("p", {}, "資料只會存在這個裝置上，不會上傳。"),
      el("button", { class: "primary", onclick: () => $("#file").click() }, "匯入資料檔"),
      FEATURES.create ? el("p", {}, el("button", { class: "secondary", onclick: () => openFeature("create") },
        "或者：在這裡自己建立一首歌")) : null));
    return;
  }
  const often = renderOftenLooked();
  if (often) view.append(often);
  // one tab per data file (e.g. Japanese / English); the last one opened is remembered on this device
  const ids = [...datasets.keys()];
  const current = ids.includes(prefs.homeDs) ? prefs.homeDs : ids[0];
  if (ids.length > 1) {
    view.append(el("div", { class: "tabs ds-tabs", role: "tablist" }, ids.map((id) => el("button", {
      class: "tab", role: "tab", "aria-selected": String(id === current),
      onclick: () => { prefs.homeDs = id; editingFav = null; savePrefs(); renderHome(); },
    }, datasets.get(id).title || id))));
  }
  view.append(renderDataset(current, datasets.get(current)));
  view.append(el("div", { class: "home-actions" },
    el("button", { class: "secondary", onclick: () => $("#file").click() }, "匯入或更新資料檔（songs.json）"),
    FEATURES.create ? el("button", { class: "secondary", onclick: () => openFeature("create") }, "在這裡建立一首歌") : null,
    el("p", { class: "hint" }, "同名的資料檔會被更新，不同名的會新增在上面；已學會的詞所有資料共用。")));
}

// ---------- songs of a data file: all (by album or by difficulty) | favourites ----------

/** How the home page shows a data file (remembered on this device): tab, sort and folded albums. */
function homeView(id) {
  prefs.home = prefs.home || {};
  return (prefs.home[id] = Object.assign({ tab: "all", sort: "album", folded: [] }, prefs.home[id]));
}

function setHomeView(id, change) {
  Object.assign(homeView(id), change);
  savePrefs();
  renderHome();
}

function renderDataset(id, ds) {
  const v = homeView(id);
  const content = ds.words.filter((w) => !w.grammar && !w.foreign);
  const favCount = favItems(id, ds).filter((it) => it.t === "doc").length;
  const tab = (key, label) => el("button", { class: "tab", role: "tab", "aria-selected": String(v.tab === key),
    onclick: () => { editingFav = null; setHomeView(id, { tab: key }); } }, label);
  return el("section", { class: "dataset" },
    el("div", { class: "dataset-head" },
      el("h2", {}, ds.title || id),
      el("button", { class: "icon-btn small", "aria-label": `移除 ${ds.title || id}`, onclick: () => removeDataset(id) }, "✕")),
    webLinks(ds.links).length ? el("div", { class: "versions dataset-links" }, linkButtons(webLinks(ds.links))) : null,
    el("div", { class: "section-title" },
      `已學會 ${content.filter(isKnown).length} / ${content.length} 個詞 · 產生於 ${(ds.generated || "").slice(0, 10)}`),
    el("div", { class: "tabs", role: "tablist" }, tab("all", "全部"), tab("fav", `★ 最愛${favCount ? ` ${favCount}` : ""}`),
      isJapanese(ds) ? tab("kana", "五十音") : null, isJapanese(ds) && FEATURES.cards ? tab("cards", "單字卡") : null),
    v.tab === "fav" ? renderFavorites(id, ds)
      : v.tab === "kana" && isJapanese(ds) ? renderKana(ds)
      : v.tab === "cards" && isJapanese(ds) && FEATURES.cards ? renderCardsTab(id, ds) : renderAll(id, ds, v));
}

/** The 單字卡 tab (optional feature, loaded when opened). */
function renderCardsTab(id, ds) {
  const box = el("div", { class: "hint" }, "載入中…");
  import("./cards/cards.js").then((m) => m.renderCards(box, featureApi(), id, ds))
    .catch((err) => box.replaceChildren(`無法載入單字卡：${err.message || err}（第一次需要網路）`));
  return box;
}

/** Album groups: each doc under the first album that lists it; the rest under "其他". */
function albumGroups(ds) {
  const byId = new Map(ds.docs.map((d) => [d.id, d]));
  const placed = new Set();
  const groups = [];
  for (const a of Array.isArray(ds.albums) ? ds.albums : []) {
    const docs = (a.docs || []).filter((x) => byId.has(x) && !placed.has(x)).map((x) => byId.get(x));
    docs.forEach((d) => placed.add(d.id));
    if (docs.length) groups.push({ id: String(a.id || a.title), title: a.title || a.id, docs });
  }
  const rest = ds.docs.filter((d) => !placed.has(d.id));
  if (rest.length) groups.push({ id: "_other", title: groups.length ? "其他" : "", docs: rest });
  return groups;
}

function renderAll(id, ds, v) {
  const hasAlbums = Array.isArray(ds.albums) && ds.albums.length > 0;
  const sort = hasAlbums ? v.sort : "easy";
  const out = [];
  if (hasAlbums) {
    const opt = (key, label) => el("button", { class: "chip small-chip", "aria-pressed": String(sort === key),
      onclick: () => setHomeView(id, { sort: key }) }, label);
    out.push(el("div", { class: "sort-row" }, el("span", { class: "hint" }, "排序："), opt("album", "專輯"), opt("easy", "難易度")));
  }
  if (sort === "easy") {
    const scored = ds.docs.map((d) => ({ d, s: docStats(ds, d) }));
    const main = scored.filter((x) => !x.d.noStats).sort((a, b) => b.s.pct - a.s.pct || a.s.fresh - b.s.fresh);
    const extra = scored.filter((x) => x.d.noStats);
    out.push(el("p", { class: "hint" }, "越上面越容易學（依已懂比例）"));
    out.push(el("ul", { class: "songs" },
      main.map((x) => songRow(id, ds, x.d)),
      extra.length ? el("li", { class: "song-sep" }, el("span", { class: "sep-label" }, "其他版本（不列入統計）")) : null,
      extra.map((x) => songRow(id, ds, x.d))));
    return out;
  }
  const groups = albumGroups(ds);
  const anchor = (g) => `album-${encodeURIComponent(id)}-${encodeURIComponent(g.id)}`;
  out.push(el("div", { class: "album-jump" }, groups.map((g) => el("button", { class: "chip small-chip",
    onclick: () => {
      if (v.folded.includes(g.id)) setHomeView(id, { folded: v.folded.filter((x) => x !== g.id) });
      document.getElementById(anchor(g))?.scrollIntoView({ behavior: "smooth", block: "start" });
    } }, g.title))));
  for (const g of groups) {
    const folded = v.folded.includes(g.id);
    out.push(el("ul", { class: "songs album" + (folded ? " folded" : ""), id: anchor(g) },
      el("li", { class: "song-sep album-head" },
        el("button", { class: "album-toggle", "aria-expanded": String(!folded),
          onclick: () => setHomeView(id, { folded: folded ? v.folded.filter((x) => x !== g.id) : [...v.folded, g.id] }) },
          el("span", { class: "sep-label" }, g.title), el("span", { class: "album-count" }, `${g.docs.length} 首 ${folded ? "▸" : "▾"}`))),
      folded ? null : g.docs.map((d) => songRow(id, ds, d))));
  }
  return out;
}

// ---------- the same song in another language ----------
const titleNorm = (t) => String(t || "").toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, "");

/** [data file id, doc] of a version listed in doc.alt, if that language's data file is loaded. */
function findVersion(alt) {
  for (const [id, ds] of datasets) {
    if ((ds.lang || "").split("-")[0] !== (alt.lang || "").split("-")[0]) continue;
    const doc = ds.docs.find((d) => titleNorm(d.title) === titleNorm(alt.title));
    if (doc) return [id, doc];
  }
  return null;
}

/** "yoru ni kakeru · よるにかける" for a title written in kana/kanji: romaji first, kana after. */
function titleReading(d) {
  return d ? [d.titleRomaji, d.titleReading].filter(Boolean).join(" · ") : "";
}

/** Other-language titles of a song, each with its reading when that data file is loaded. */
function altTitles(d) {
  return (Array.isArray(d.alt) ? d.alt : []).map((a) => {
    const hit = findVersion(a);
    const r = hit ? titleReading(hit[1]) : "";
    return r ? `${a.title}（${r}）` : a.title;
  }).join(" · ");
}

// Web links that also have an app: the button text, the Android package (intent:// link that falls back to the
// web page when the app is not installed) and the app's own URI scheme for other systems (spotify:track:ID).
const APPS = {
  "open.spotify.com": {
    button: "Spotify app",                          // text of the "open in the app" button
    package: "com.spotify.music",
    uri: (u) => {                                   // /track/ID -> spotify:track:ID, /search/q -> spotify:search:q
      const [kind, ...rest] = u.pathname.split("/").filter(Boolean);
      return kind && rest.length ? `spotify:${kind}:${rest.join("/")}` : null;
    },
  },
};

/** {label, url, web} of the "open in the app" button for a web link, or null when there is no app for it. */
function appButton(url) {
  try {
    const u = new URL(url);
    const app = APPS[u.host];
    if (!app) return null;
    const uri = app.uri(u);                         // e.g. spotify:track:ID
    if (!uri) return null;
    if (/Android/i.test(navigator.userAgent)) {
      // intent:track:ID#Intent;scheme=spotify;end = spotify:track:ID; a browser cannot open it itself (unlike an
      // https:// intent, which Edge keeps as a web page). No package / fallback in it: when no app takes it,
      // nothing happens
      const [scheme, ...rest] = uri.split(":");
      return { label: app.button, url: `intent:${rest.join(":")}#Intent;scheme=${scheme};end`, web: url };
    }
    return { label: app.button, url: uri, web: url };
  } catch {
    return null;
  }
}

/** Valid [{label, url}] links of a doc or a data file. */
function webLinks(links) {
  return (Array.isArray(links) ? links : []).filter((l) => /^https?:\/\//.test(l.url || ""));
}

/** Buttons for links: the web page, and the installed app when there is one (see APPS above). */
function linkButtons(links) {
  return links.flatMap((l) => {
    const app = appButton(l.url);
    return [
      // the web page (e.g. Spotify's web player); text: the label from the data file + " web"
      el("a", { class: "chip small-chip song-link", href: l.url, target: "_blank", rel: "noopener" },
        `${l.label || "連結"} web`),
      app ? el("a", { class: "chip small-chip song-link", href: app.url }, app.label) : null,
    ];
  });
}

function renderVersions(doc) {
  const alts = Array.isArray(doc.alt) ? doc.alt : [];
  const reading = titleReading(doc);
  const links = webLinks(doc.links);
  if (!alts.length && !(doc.labels || []).length && !reading && !links.length) return null;
  return el("div", { class: "versions" },
    reading ? el("div", { class: "title-reading" }, reading) : null,
    (doc.labels || []).length
      ? el("div", { class: "song-labels" }, doc.labels.map((l) => el("span", { class: "song-label" }, l))) : null,
    linkButtons(links),
    alts.map((a) => {
      const hit = findVersion(a);
      const name = LANG_NAMES[(a.lang || "").split("-")[0]] || a.lang;
      return hit
        ? el("a", { class: "chip small-chip version-link", href: docRoute(hit[0], hit[1]) }, `切換到${name}版：${a.title}`)
        : el("span", { class: "hint" }, `${name}版：${a.title}（匯入${name}資料後可以切換）`);
    }));
}

function songRow(id, ds, d, controls = null) {
  const s = docStats(ds, d);
  const body = [
    el("div", { class: "song-title" }, d.title,
      titleReading(d) ? el("div", { class: "song-reading" }, titleReading(d)) : null,
      Array.isArray(d.alt) && d.alt.length ? el("div", { class: "song-alt" }, altTitles(d)) : null,
      el("div", { class: "song-sub" }, `${d.lines.length} 句 · 生詞 ${s.fresh}`,
        d.untimed ? el("span", { class: "song-label untimed-label" }, "無時間軸") : null,
        (d.labels || []).map((l) => el("span", { class: "song-label" }, l)))),
    el("div", { class: "meter" }, `已懂 ${s.pct}%`, el("div", { class: "meter-bar" }, el("span", { style: `width:${s.pct}%` })))];
  const fav = isFav(id, d.id);
  return el("li", { class: "song-row" },
    controls ? el("div", { class: "song" }, ...body) : el("a", { class: "song", href: docRoute(id, d) }, ...body),
    el("button", { class: "icon-btn small star" + (fav ? " on" : ""), "aria-pressed": String(fav),
      "aria-label": fav ? `從最愛移除 ${d.title}` : `加入最愛 ${d.title}`,
      onclick: async () => { await toggleFav(id, d.id); renderHome(); } }, fav ? "★" : "☆"),
    controls);
}

// ---------- 五十音: plain kana with how often each occurs in this data file; tap to hear it ----------
const isJapanese = (ds) => (ds.lang || "").split("-")[0] === "ja";
// The same layout as scripts/kana_chart.py: a plain kana and its dakuon / handakuon share a cell (が with か, ば and
// ぱ with は); contracted sounds (きゃ) follow in a table of their own, voiced ones (ぎゃ) in the cell of the plain one.
const KANA_ROWS = [["あ行", "あいうえお", "a i u e o"], ["か行", "かきくけこ", "ka ki ku ke ko"],
  ["さ行", "さしすせそ", "sa shi su se so"], ["た行", "たちつてと", "ta chi tsu te to"],
  ["な行", "なにぬねの", "na ni nu ne no"], ["は行", "はひふへほ", "ha hi fu he ho"],
  ["ま行", "まみむめも", "ma mi mu me mo"], ["や行", "や ゆ よ", "ya - yu - yo"],
  ["ら行", "らりるれろ", "ra ri ru re ro"], ["わ行", "わ   を", "wa - - - wo"], ["ん", "ん    ", "n - - - -"]];
const KANA_VOICED = [["かきくけこ", "がぎぐげご", "ga gi gu ge go"], ["さしすせそ", "ざじずぜぞ", "za ji zu ze zo"],
  ["たちつてと", "だぢづでど", "da ji(di) zu(du) de do"], ["はひふへほ", "ばびぶべぼ", "ba bi bu be bo"],
  ["はひふへほ", "ぱぴぷぺぽ", "pa pi pu pe po"]];
const YOON = [["き", "ky", "ki", [["ぎ", "gy"]]], ["し", "sh", "shi", [["じ", "j"]]], ["ち", "ch", "chi", []],
  ["に", "ny", "ni", []], ["ひ", "hy", "hi", [["び", "by"], ["ぴ", "py"]]], ["み", "my", "mi", []], ["り", "ry", "ri", []]];
const YOON_TAIL = { "ゃ": "a", "ゅ": "u", "ょ": "o" };
const YOON_HEAD = new Set("きしちにひみりぎじぢびぴ");
const FOREIGN_TAIL = new Set("ぁぃぅぇぉ");
const SMALL_KANA = new Set("ぁぃぅぇぉっゃゅょゎゕゖ");
const KANA_KINDS = [["plain", "清音"], ["voiced", "濁音"], ["sokuon", "促音 っ"], ["yoon", "拗音"], ["long", "長音 ー"],
  ["semi", "半濁音"], ["foreign", "外來音（ファ、ティ…）"], ["other", "其他小字"]];

/** The kana table: {plain: [[label, [cell or null] x5]], yoon: [[[head, romaji], cells]]}; a cell is
 * [[kana, romaji], ...]: the plain sound first, then its voiced ones. */
const KANA_TABLE = (() => {
  const variants = new Map();
  for (const [plain, voiced, roma] of KANA_VOICED) {
    const r = roma.split(" ");
    [...plain].forEach((k, c) => variants.set(k, [...(variants.get(k) || []), [voiced[c], r[c]]]));
  }
  const plain = KANA_ROWS.map(([label, kana, roma]) => {
    const r = roma.split(" ");
    return [label, [...kana].map((k, c) => (k === " " ? null : [[k, r[c]], ...(variants.get(k) || [])]))];
  });
  const yoon = YOON.map(([head, ro, label, voiced]) => [[head, label], Object.entries(YOON_TAIL).map(([tail, v]) =>
    [[head + tail, ro + v], ...voiced.map(([vk, vr]) => [vk + tail, vr + v])])]);
  return { plain, yoon };
})();

const toHira = (ch) => { const c = ch.codePointAt(0); return c >= 0x30a1 && c <= 0x30f6 ? String.fromCodePoint(c - 0x60) : ch; };
const toKata = (s) => [...s].map((ch) => { const c = ch.codePointAt(0); return c >= 0x3041 && c <= 0x3096 ? String.fromCodePoint(c + 0x60) : ch; }).join("");

function kanaKind(s) {
  if (s === "ー") return "long";
  if (s === "っ") return "sokuon";
  if (s.length === 2) return s[1] in YOON_TAIL && YOON_HEAD.has(s[0]) ? "yoon" : "foreign";
  if (SMALL_KANA.has(s)) return "other";
  const base = s.normalize("NFD");
  return base.includes("゙") ? "voiced" : base.includes("゚") ? "semi" : "plain";
}

/** Counts of the sounds in the readings of every line (kanji by ruby, kana as written; katakana counted as
 * hiragana). A contracted sound (きゃ) or a foreign pair (ふぁ) is one sound, not two. */
function kanaCounts(ds) {
  const counts = new Map(), kinds = {};
  let total = 0;
  const add = (s) => { counts.set(s, (counts.get(s) || 0) + 1); const k = kanaKind(s); kinds[k] = (kinds[k] || 0) + 1; total++; };
  for (const doc of ds.docs) for (const line of doc.lines) {
    const hs = [...line.seg.map((sg) => sg[1] || sg[0]).join("")].map(toHira);
    for (let i = 0; i < hs.length; i++) {
      const c = hs[i], next = hs[i + 1] || "";
      if (c === "ー") add(c);
      else if (c >= "ぁ" && c <= "ゖ") {
        if (!SMALL_KANA.has(c) && (next in YOON_TAIL || FOREIGN_TAIL.has(next))) { add(c + next); i++; }
        else add(c);
      }
    }
  }
  return { counts, kinds, total: total || 1 };
}

/** Say kana. Katakana goes to the voice so は / へ are not read as the particles wa / e. */
function sayKana(...kana) {
  // a lone kana is said clipped; as a sentence of its own ("ア。") it gets its full length and a proper ending
  speakJa(kana.map((k) => `${toKata(k)}。`).join(""), 0.7);
}

/** Say Japanese text with the device's voice (kana chart, word cards). Written for Safari's engine, which every
 * browser on iPhone / iPad uses: cancel() right before speak() can swallow the new utterance, and an utterance
 * nobody keeps a reference to can be dropped before it plays. (In silent mode iOS says nothing at all.) */
let speaking = null;
function speakJa(text, rate = 1) {
  if (!("speechSynthesis" in window)) return toast("這個瀏覽器不支援語音");
  const voices = speechSynthesis.getVoices();
  const voice = voices.find((v) => (v.lang || "").toLowerCase().replace("_", "-").startsWith("ja"));
  if (voices.length && !voice) toast("這台裝置沒有日文語音：到系統設定的「文字轉語音」（iPad：輔助使用 → 朗讀內容 → 聲音）下載日文語音");
  const u = new SpeechSynthesisUtterance(text);
  u.lang = "ja-JP";
  if (voice) u.voice = voice;
  u.rate = rate;
  u.onerror = (e) => { if (e.error !== "interrupted" && e.error !== "canceled") toast(`無法朗讀（${e.error}）`); };
  u.onend = () => { if (speaking === u) speaking = null; };
  speaking = u;
  if (speechSynthesis.speaking || speechSynthesis.pending) speechSynthesis.cancel();
  speechSynthesis.speak(u);
}

// ---------- 自動播放 for cards (五十音卡, 單字卡): the next card every few seconds ----------
const autoSeconds = () => Math.min(60, Math.max(1, Number(prefs.autoSec) || 5));

/** ▶ 自動播放 / ⏸ 停止, the seconds per card and 唸出來 (kept per device). onToggle() switches it; onChange()
 * is called when the seconds change, to start the wait again. */
function autoRow(on, onToggle, onChange = () => {}) {
  const sec = el("input", { type: "number", class: "auto-sec", min: "1", max: "60", step: "1", value: String(autoSeconds()),
    "aria-label": "每張卡的秒數" });
  sec.addEventListener("change", () => {
    const v = Math.round(Number(sec.value));
    if (Number.isFinite(v) && v >= 1 && v <= 60) { prefs.autoSec = v; savePrefs(); onChange(); }
    sec.value = String(autoSeconds());
  });
  const say = el("input", { type: "checkbox", checked: prefs.autoSay !== false });
  say.addEventListener("change", () => { prefs.autoSay = say.checked; savePrefs(); });
  return el("div", { class: "auto-row" },
    el("button", { class: on ? "primary" : "secondary", onclick: onToggle }, on ? "⏸ 停止" : "▶ 自動播放"),
    el("label", { class: "auto-label" }, "每", sec, "秒換一張"),
    el("label", { class: "auto-label" }, say, "唸出來"));
}

/** 五十音卡: one cell of the chart at a time (か with が, きゃ with ぎゃ), big, with romaji and counts; ‹ › or 自動播放. */
function openKanaCards(ds) {
  const { counts, total } = kanaCounts(ds);
  const table = [...KANA_TABLE.plain, ...KANA_TABLE.yoon].flatMap(([, cells]) => cells.filter(Boolean));
  let order = table, i = 0, on = false, random = false, timer = null;
  const box = el("div", { class: "kana-cards", role: "dialog", "aria-modal": "true", "aria-label": "五十音卡" });
  const close = () => { clearTimeout(timer); box.remove(); document.removeEventListener("keydown", onKey); };
  const go = (d) => { i = (i + d + order.length) % order.length; show(on && prefs.autoSay !== false); };
  const onKey = (ev) => {
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (ev.key === "Escape") close();
    else if (ev.key === "ArrowRight") go(1);
    else if (ev.key === "ArrowLeft") go(-1);
  };
  const count = (k) => { const n = counts.get(k) || 0; return `${n.toLocaleString("en-US")} 次（${(n / total * 100).toFixed(2)}%）`; };
  function show(say) {
    clearTimeout(timer);
    const cell = order[i];
    const [[h, r], ...more] = cell;
    box.replaceChildren(el("div", { class: "kana-card-wrap" },
      el("div", { class: "kana-card-head" },
        el("strong", {}, `五十音卡 ${i + 1} / ${order.length}`),
        el("button", { class: "icon-btn", "aria-label": "關閉", onclick: close }, "✕")),
      el("div", { class: "kana-card" },
        el("button", { class: "kana-card-main", "aria-label": `${h} ${r}，點一下發音`, onclick: () => sayKana(h) },
          el("span", { class: h.length > 1 ? "kana-card-h long" : "kana-card-h" }, h, el("span", { class: "kana-card-k" }, toKata(h))),
          el("span", { class: "kana-card-r" }, r),
          el("span", { class: "kana-card-n" }, `出現 ${count(h)}`)),
        more.length ? el("div", { class: "kana-card-vars" }, more.map(([vk, vr]) =>
          el("button", { class: "kana-card-var", "aria-label": `${vk} ${vr}，點一下發音`, onclick: () => sayKana(vk) },
            el("span", { class: "kana-card-vh" }, vk, el("span", { class: "kana-card-vk" }, toKata(vk))),
            el("span", { class: "kana-card-r small" }, vr),
            el("span", { class: "kana-card-n" }, count(vk))))) : null),
      el("div", { class: "kana-card-row" },
        el("button", { class: "secondary", onclick: () => go(-1) }, "‹ 上一個"),
        el("button", { class: "primary", onclick: () => go(1) }, "下一個 ›")),
      autoRow(on, () => { on = !on; show(on && prefs.autoSay !== false); }, () => show(false)),
      el("label", { class: "auto-label" }, el("input", { type: "checkbox", checked: random, onchange: (ev) => {
        random = ev.target.checked;
        const cur = order[i];
        order = random ? shuffled(table) : table;
        i = Math.max(0, order.indexOf(cur));
        show(false);
      } }), "隨機順序")));
    if (say) sayKana(...cell.map(([k]) => k));
    if (on) timer = setTimeout(() => { if (box.isConnected) go(1); }, autoSeconds() * 1000);
  }
  document.body.append(box);
  document.addEventListener("keydown", onKey);
  show(false);
}

/** One table of the chart: column heads, row labels (text or [kana, romaji]), cells with the plain sound on the left
 * and its voiced ones on the right. Tap a sound to hear it. */
function kanaGrid(rows, cols, counts, total) {
  const digits = Math.max(...counts.values(), 0).toLocaleString("en-US").length;
  const pct = (n) => `${(n / total * 100).toFixed(2)}%`;
  const grid = el("div", { class: "kana-grid", style: `--cols:${cols.length}` }, el("div", {}),cols.map((c) => el("div", { class: "kana-col" }, c)));
  const sound = ([k, r], main) => {
    const n = counts.get(k) || 0;
    const b = el("button", { class: main ? "kana-s main" : "kana-s", "aria-label": `${k} ${r}，出現 ${n} 次，點一下發音` },
      el("span", { class: "kana-h" }, k, el("span", { class: "kana-k" }, toKata(k))),
      el("span", { class: "kana-r" }, r),
      el("span", { class: "kana-n" }, n.toLocaleString("en-US").padStart(digits, " ")),   // figure space keeps width
      el("span", { class: "kana-n" }, pct(n)));
    b.addEventListener("click", () => {
      sayKana(k);
      b.classList.remove("ping");
      void b.offsetWidth;                      // restart the highlight animation
      b.classList.add("ping");
    });
    return b;
  };
  for (const [label, cells] of rows) {
    grid.append(Array.isArray(label)
      ? el("div", { class: "kana-row" }, el("span", {}, label[0]), el("span", { class: "kana-r" }, label[1]))
      : el("div", { class: "kana-row" }, label));
    for (const cell of cells) {
      if (!cell) { grid.append(el("div", { class: "kana-cell empty" })); continue; }
      const [main, ...more] = cell;
      grid.append(el("div", { class: `kana-cell v${more.length}` }, sound(main, true),
        more.length ? el("div", { class: "kana-vars" }, more.map((v) => sound(v, false))) : null));
    }
  }
  return grid;
}

function renderKana(ds) {
  const { counts, kinds, total } = kanaCounts(ds);
  const mix = KANA_KINDS.filter(([k]) => kinds[k]).sort((a, b) => kinds[b[0]] - kinds[a[0]]);
  return [
    el("p", { class: "hint" }, `點假名聽發音。數字是這份資料的歌詞讀音裡，每個音出現的次數和占全部的比例`
      + `（平假名、片假名合併；拗音「きゃ」算一個音；共 ${total.toLocaleString("en-US")} 個音）。`),
    el("button", { class: "secondary", onclick: () => openKanaCards(ds) }, "五十音卡（可自動播放）"),
    kanaGrid(KANA_TABLE.plain, ["あ段", "い段", "う段", "え段", "お段"], counts, total),
    el("h3", { class: "kana-sec" }, "拗音", el("small", {}, "い段的音＋小字 ゃ ゅ ょ")),
    kanaGrid(KANA_TABLE.yoon, ["ゃ ya", "ゅ yu", "ょ yo"], counts, total),
    el("h3", { class: "kana-sec" }, "全部的音的組成"),
    el("ul", { class: "kana-mix" }, mix.map(([k, name]) => el("li", {},
      el("span", { class: "kana-n" }, `${(kinds[k] / total * 100).toFixed(2)}%`),
      `${name}　${kinds[k].toLocaleString("en-US")} 個`))),
  ];
}

// ---------- favourites: your own order with named separators ----------

function favItems(id, ds) {
  const has = new Set(ds.docs.map((d) => d.id));
  return (favorites.get(id) || []).filter((it) => it.t === "sep" || has.has(it.id));
}

function isFav(id, docId) {
  return (favorites.get(id) || []).some((it) => it.t === "doc" && it.id === docId);
}

async function saveFavorites(id, items) {
  favorites.set(id, items);
  await kvSet("favorites", Object.fromEntries(favorites));
}

async function toggleFav(id, docId) {
  const items = favorites.get(id) || [];
  await saveFavorites(id, isFav(id, docId) ? items.filter((it) => !(it.t === "doc" && it.id === docId))
    : [...items, { t: "doc", id: docId }]);                       // new favourites go to the end
}

async function editFav(id, ds, change) {
  const items = favItems(id, ds);
  change(items);
  await saveFavorites(id, items);
  renderHome();
}

function renderFavorites(id, ds) {
  const editing = editingFav === id;
  const items = favItems(id, ds);
  const byId = new Map(ds.docs.map((d) => [d.id, d]));
  if (!items.some((it) => it.t === "doc")) {
    return el("p", { class: "hint fav-empty" }, "還沒有最愛的歌。在「全部」或歌曲頁面點 ☆ 加入。");
  }
  const name = (old) => { const v = prompt("分隔線的名稱（可以留空）", old); return v === null ? null : v.trim(); };
  const controls = (i, extra = []) => el("span", { class: "order-controls" },
    el("button", { class: "icon-btn small", "aria-label": "往上移", disabled: i === 0,
      onclick: () => editFav(id, ds, (a) => { [a[i - 1], a[i]] = [a[i], a[i - 1]]; }) }, "↑"),
    el("button", { class: "icon-btn small", "aria-label": "往下移", disabled: i === items.length - 1,
      onclick: () => editFav(id, ds, (a) => { [a[i + 1], a[i]] = [a[i], a[i + 1]]; }) }, "↓"),
    ...extra);
  return [
    el("div", { class: "layout-actions" },
      el("button", { class: "chip small-chip", "aria-pressed": String(editing),
        onclick: () => { editingFav = editing ? null : id; renderHome(); } }, editing ? "完成" : "排列"),
      editing ? el("button", { class: "secondary", onclick: () => {
        const label = name("");
        if (label !== null) editFav(id, ds, (a) => a.unshift({ t: "sep", label }));
      } }, "＋ 加分隔線") : null,
      editing ? el("p", { class: "hint" }, "用 ↑ ↓ 調整順序；分隔線可以命名（例如「最有興趣」「比較熟」），可以加很多條。") : null),
    el("ul", { class: "songs" }, items.map((it, i) => {
      if (it.t === "sep") {
        return el("li", { class: "song-sep" }, el("span", { class: "sep-label" }, it.label || ""),
          editing ? controls(i, [
            el("button", { class: "icon-btn small", "aria-label": "重新命名", onclick: () => {
              const label = name(it.label || "");
              if (label !== null) editFav(id, ds, (a) => { a[i] = { t: "sep", label }; });
            } }, "✎"),
            el("button", { class: "icon-btn small", "aria-label": "刪除分隔線",
              onclick: () => editFav(id, ds, (a) => a.splice(i, 1)) }, "✕")]) : null);
      }
      return songRow(id, ds, byId.get(it.id), editing ? controls(i) : null);
    })),
  ];
}

async function removeDataset(id) {
  const ds = datasets.get(id);
  if (!confirm(`移除「${ds.title || id}」？已學會的詞會保留。`)) return;
  datasets.delete(id);
  await saveDatasets();
  if (favorites.delete(id)) await kvSet("favorites", Object.fromEntries(favorites));
  const stillUsed = new Set([...datasets.values()].flatMap((d) => d.docs.map((x) => x.id)));
  for (const doc of ds.docs) if (!stillUsed.has(doc.id)) await kvDel(mediaKey(doc));
  route();
}

// ---------- song ----------
let renderSeq = 0;   // a newer render wins when two overlap (renderDoc waits for storage before drawing)

async function renderDoc(dsId, ds, orig, startAt = null) {
  const seq = ++renderSeq;
  data = ds;
  // the song as shown: its lines as edited or merged on this device (see "edited lines"); a copy, so editing
  // changes only `lines`
  const doc = Object.assign({}, orig, { lines: songLines(dsId, ds, orig) });
  setCrumbs(dsId, ds.title, doc.title);
  const favBtn = $("#fav-btn");
  const showFav = () => {
    const on = isFav(dsId, doc.id);
    favBtn.textContent = on ? "★" : "☆";
    favBtn.classList.toggle("on", on);
    favBtn.setAttribute("aria-pressed", String(on));
    favBtn.setAttribute("aria-label", on ? "從最愛移除" : "加入最愛");
  };
  favBtn.hidden = false;
  favBtn.onclick = async () => { await toggleFav(dsId, doc.id); showFav(); toast(isFav(dsId, doc.id) ? "已加入最愛" : "已從最愛移除"); };
  showFav();
  view.replaceChildren();
  bookmarkKey = `${dsId}/${doc.id}`;
  bookmarkDoc = doc;
  const root = el("div", { class: "doc" });
  applyPrefClasses(root);

  // 只看歌詞 (e.g. reading the lyrics at a concert): the lines and how they are shown, nothing to play
  const concert = !!prefs.concert;
  const keep = keepLine;                                  // the line marked before 只看歌詞 was pressed
  keepLine = -1;
  const local = await kvGet(mediaKey(doc)).catch(() => null);
  if (seq !== renderSeq) return;
  const youtube = doc.media && doc.media.kind === "youtube" ? doc.media.uri : null;
  const timed = doc.lines.some((l) => l.start !== null && l.start !== undefined);
  const stick = el("div", { class: "stick" });             // player + toolbar stay under the top bar
  // everything but the lines: on a wide landscape screen it is a column of its own, left of the lines (CSS)
  const side = el("div", { class: "doc-side" });
  root.append(side);
  side.append(stick);
  const playerBox = el("div", { class: "player-wrap" });
  if ((local || youtube) && !concert) stick.append(playerBox);

  const chip = (label, key, onToggle) => el("button", {
    class: "chip", "aria-pressed": String(!!prefs[key]),
    onclick: (ev) => {
      prefs[key] = !prefs[key];
      if (key === "loop") loopThisTab = false;       // pressed by hand: save it as usual
      savePrefs();
      ev.currentTarget.setAttribute("aria-pressed", String(prefs[key]));
      applyPrefClasses(root);
      if (onToggle) onToggle();
    },
  }, label);
  const rateBtn = el("button", { class: "chip rate-chip", "aria-label": "播放速度：左右滑動調整，點一下切換",
    title: "點左右兩端（‹ ›）調整速度，點中間切換" },
    `‹ ${prefs.rate}× ›`);
  const applyRate = (r) => {
    prefs.rate = r;
    savePrefs();
    rateBtn.textContent = `‹ ${r}× ›`;
    if (player) player.setRate(r);
  };
  swipeable(rateBtn, (dir) => applyRate(stepRate(prefs.rate, dir)), () => applyRate(nextRate(prefs.rate)));
  const playable = !concert && !!(local || youtube);
  const concertChip = el("button", { class: "chip", "aria-pressed": String(concert),
    title: "只看歌詞：不載入影片、收起練習用的按鈕，點句子標出唱到哪裡，螢幕不會自動關閉",
    onclick: () => {
      prefs.concert = !prefs.concert;
      savePrefs();
      const cur = root.querySelector(".line.current");
      keepLine = cur ? Number(cur.dataset.i) : -1;
      route();
    } }, "只看歌詞");
  // row 1: what you press while singing; row 2: how lines are shown (set once, then fold away)
  const has = (f) => doc.lines.some(f);
  const fontBtn = el("button", { class: "chip rate-chip", "aria-label": "字的大小：左右滑動調整，點一下切換",
    title: "點左右兩端（‹ ›）調整字的大小" }, fontLabel());
  const applyFont = (s) => {
    prefs.fontScale = s;
    savePrefs();
    fontBtn.textContent = fontLabel();
    applyPrefClasses(root);
    const cur = root.querySelector(".line.current");
    if (cur) followLine(cur, "auto");
  };
  swipeable(fontBtn, (dir) => applyFont(stepFont(prefs.fontScale, dir)), () => applyFont(stepFont(prefs.fontScale, 1, true)));
  const displayRow = el("div", { class: "toolbar display-row" + (playable && !prefs.showDisplay ? " collapsed" : "") },
    concertChip,                                        // first: a phone's first row is full
    has((l) => l.seg.some((s) => s[1])) ? chip("假名", "ruby") : null, has((l) => l.romaji) ? chip("拼音", "romaji") : null,
    has((l) => l.tr) ? chip("中文", "tr") : null, chip("逐詞", "gloss"), chip("結構", "struct"),
    has((l) => l.ex) ? chip("解說", "ex") : null, fontBtn);
  if (playable) {
    const label = () => (prefs.showDisplay ? "顯示 ▴" : "顯示 ▾");
    const toggle = el("button", { class: "chip toggle-chip", "aria-expanded": String(!!prefs.showDisplay),
      "aria-label": "顯示設定" }, label());
    toggle.addEventListener("click", () => {
      prefs.showDisplay = !prefs.showDisplay;
      savePrefs();
      displayRow.classList.toggle("collapsed", !prefs.showDisplay);
      toggle.textContent = label();
      toggle.setAttribute("aria-expanded", String(prefs.showDisplay));
    });
    stick.append(el("div", { class: "toolbar play-row" },
      chip("單句重複", "loop", () => { loopLine = prefs.loop ? currentLine : -1; }), rateBtn, chip("跟隨", "follow"),
      chip("聽寫", "dictation", () => (prefs.dictation ? dictPrepare(doc, ol) : dictClear())), toggle));
  }
  stick.append(displayRow);
  stick.append(data.lang === "en"
    ? el("div", { class: "legend" },
        el("span", { class: "role-prt" }, "介系詞・連接詞"), el("span", { class: "role-pred" }, "動詞・形容詞"),
        el("span", { class: "role-aux" }, "助動詞（be、can、will…）"))
    : el("div", { class: "legend" },
        el("span", { class: "role-prt" }, "助詞"), el("span", { class: "role-pred" }, "動詞・形容詞"),
        el("span", { class: "role-aux" }, "時態・否定・句型"), el("span", { class: "legend-note" }, "動詞通常在句尾")));
  if (doc.transcribed) {
    stick.append(el("div", { class: "transcribed-note" },
      "這首的歌詞是 AI 聽寫的（沒有找到正式歌詞），可能有聽錯的地方，請邊聽邊對照。"));
  }
  if (doc.untimed && !concert) {
    stick.append(el("div", { class: "transcribed-note" },
      "無時間軸：這首的歌詞還沒有對上時間，不會跟著影片捲動，點句子也不會跳到那裡。"));
  }

  if (timed && !concert) {
    const pick = () => { $("#media-file").dataset.target = mediaKey(doc); $("#media-file").click(); };
    side.append(el("div", { class: "media-bar" },
      local
        ? [el("span", {}, `本機檔案：${local.name}`),
           el("button", { class: "link-btn", onclick: pick }, "更換"),
           el("button", { class: "link-btn", onclick: async () => { await kvDel(mediaKey(doc)); route(); } }, "移除")]
        : el("button", { class: "link-btn", onclick: pick },
            youtube ? "改用手機裡的影片／音檔播放" : "選擇手機裡的影片／音檔來播放")));
  }

  const versions = renderVersions(doc);
  if (versions) side.append(versions);
  const lesson = renderLesson(doc);
  if (lesson && !concert) side.append(lesson);
  const ol = el("ol", { class: "lines" }, doc.lines.map((line, i) => renderLine(doc, line, i)));
  root.append(ol);
  view.append(root);
  editCtx = { dsId, ds, orig, doc, root, ol };
  dict = null;
  if (prefs.dictation && !prefs.concert) dictPrepare(doc, ol);
  showEditing();
  showBookmark();
  pendingLine = -1;
  if (startAt !== null && orig.lines[startAt]) {     // a word card's example: show that line, play it when ready
    const t = orig.lines[startAt].start;
    let i = doc.lines.indexOf(orig.lines[startAt]);
    if (i < 0) doc.lines.forEach((l, k) => { if (typeof l.start === "number" && l.start <= t + 0.01) i = k; });
    const li = ol.querySelector(`.line[data-i="${i}"]`);
    if (li) {
      li.classList.add("current");
      setTimeout(() => followLine(li, "auto"), 50);          // after layout; a long jump, so no animation
      if (typeof t === "number" && !concert) pendingLine = i;
    }
  } else if (keep >= 0) markLine(ol.querySelector(`.line[data-i="${keep}"]`), "auto");

  keepAwake(concert);
  if (concert) return;
  if (local) startLocalPlayer(playerBox, local, doc);
  else if (youtube) startYouTube(playerBox, youtube, doc);
}

function applyPrefClasses(root) {
  root.classList.toggle("hide-ruby", !prefs.ruby);
  root.classList.toggle("hide-romaji", !prefs.romaji);
  root.classList.toggle("hide-tr", !prefs.tr);
  root.classList.toggle("show-gloss", !!prefs.gloss);
  root.classList.toggle("show-struct", !!prefs.struct);
  root.classList.toggle("show-ex", !!prefs.ex);
  root.classList.toggle("loop-on", !!prefs.loop && !prefs.concert);      // bookmarks are for practising several lines in a row
  root.style.setProperty("--fs", String(prefs.fontScale || 1));
  root.classList.toggle("karaoke", !!prefs.karaoke);
  root.classList.toggle("dictation", !!prefs.dictation && !prefs.concert);
  root.classList.toggle("concert", !!prefs.concert);
}

// ---------- 只看歌詞 ----------
let keepLine = -1;
/** 只看歌詞: the line being sung, marked by a tap (there is no player to follow), moved up the screen. */
function markLine(li, behavior = "smooth") {
  if (!li) return;
  for (const o of li.parentElement.querySelectorAll(".line.current")) o.classList.remove("current");
  li.classList.add("current");
  followLine(li, behavior);
}
/** 只看歌詞: mark the next (dir 1) or previous (-1) line; with none marked, start from the first line in view. */
function stepLine(dir) {
  const lines = [...document.querySelectorAll(".doc.concert .line")];
  if (!lines.length) return;
  const cur = lines.findIndex((l) => l.classList.contains("current"));
  let i;
  if (cur >= 0) i = Math.max(0, Math.min(lines.length - 1, cur + dir));
  else {
    const over = document.querySelector(WIDE.matches ? ".topbar" : ".stick");
    const covered = over ? over.getBoundingClientRect().bottom : 0;
    i = Math.max(0, lines.findIndex((l) => l.getBoundingClientRect().bottom > covered + 1));
  }
  markLine(lines[i]);
}
// keys (also a Bluetooth page turner or presenter remote): ↓ → PageDown space = next line, ↑ ← PageUp = previous
document.addEventListener("keydown", (ev) => {
  if (ev.ctrlKey || ev.metaKey || ev.altKey || !document.querySelector(".doc.concert")) return;
  if (ev.target.closest?.("input, textarea, select, [contenteditable]")) return;
  const dir = { ArrowDown: 1, ArrowRight: 1, PageDown: 1, " ": 1, ArrowUp: -1, ArrowLeft: -1, PageUp: -1 }[ev.key];
  if (!dir) return;
  ev.preventDefault();
  document.activeElement?.blur?.();
  stepLine(dir);
});
// a sideways swipe anywhere on the lines: to the left = next line, to the right = previous (up and down still scroll)
let swipeFrom = null;
document.addEventListener("touchstart", (ev) => {
  const t = ev.touches[0];
  swipeFrom = ev.touches.length === 1 && document.querySelector(".doc.concert") && !ev.target.closest?.(".toolbar, .sheet")
    ? { x: t.clientX, y: t.clientY } : null;
}, { passive: true });
document.addEventListener("touchend", (ev) => {
  if (!swipeFrom) return;
  const t = ev.changedTouches[0];
  const dx = t.clientX - swipeFrom.x, dy = t.clientY - swipeFrom.y;
  swipeFrom = null;
  if (Math.abs(dx) >= 50 && Math.abs(dx) > 2 * Math.abs(dy)) stepLine(dx < 0 ? 1 : -1);
}, { passive: true });
/** Keep the screen on while 只看歌詞 is on (Screen Wake Lock; the system lets go when the page is hidden, so it
 * is asked for again when the page comes back). */
let wakeLock = null;
async function keepAwake(on) {
  if (!on) {
    const w = wakeLock;
    wakeLock = null;
    if (w) w.release().catch(() => {});
    return;
  }
  if (wakeLock || !navigator.wakeLock || document.visibilityState !== "visible") return;
  try {
    const w = await navigator.wakeLock.request("screen");
    if (!document.querySelector(".doc.concert")) { w.release().catch(() => {}); return; }   // left meanwhile
    wakeLock = w;
    w.addEventListener("release", () => { if (wakeLock === w) wakeLock = null; });
  } catch { /* refused (e.g. low battery): the screen goes off as usual */ }
}
document.addEventListener("visibilitychange", () => { if (document.querySelector(".doc.concert")) keepAwake(true); });

const FONT_SCALES = [0.8, 0.9, 1, 1.15, 1.3, 1.5, 1.75];
function fontLabel() { return `‹ 字 ${Math.round((prefs.fontScale || 1) * 100)}% ›`; }
/** One size up or down; `wrap` goes round from the biggest to the smallest (a tap on a phone). */
function stepFont(current, dir, wrap = false) {
  let i = FONT_SCALES.indexOf(current);
  if (i < 0) i = FONT_SCALES.indexOf(1);
  i += dir;
  if (wrap) i = (i + FONT_SCALES.length) % FONT_SCALES.length;
  return FONT_SCALES[Math.max(0, Math.min(FONT_SCALES.length - 1, i))];
}

// ---------- bookmark: one line per song to start practising from (when 單句重複 is off) ----------
let bookmarkKey = null;                                 // "<data file>/<doc id>" of the song on screen
let bookmarkDoc = null;
// prefs.bookmarkAt: {song: start time of the line}, so it stays on the right line when lines are merged or the
// data file is regenerated (a time inside a merged line finds that line)
function getBookmark() {
  const old = (prefs.bookmarks || {})[bookmarkKey];   // first version kept the line number
  if (old !== undefined && bookmarkDoc) {
    delete prefs.bookmarks[bookmarkKey];
    const s = bookmarkDoc.lines[old]?.start;
    if (s !== null && s !== undefined) (prefs.bookmarkAt = prefs.bookmarkAt || {})[bookmarkKey] = s;
    savePrefs();
  }
  const t = (prefs.bookmarkAt || {})[bookmarkKey];
  if (t === undefined || !bookmarkDoc) return -1;
  let found = -1;
  bookmarkDoc.lines.forEach((l, i) => { if (l.start !== null && l.start !== undefined && l.start <= t + 0.01) found = i; });
  return found;
}

/** Play from the bookmarked line: the ↩ on the line being played, or the B key. */
function backToBookmark() {
  if (bookmarkDoc && getBookmark() >= 0 && !prefs.loop) playLine(bookmarkDoc, getBookmark());
}

document.addEventListener("keydown", (ev) => {
  if (ev.key !== "b" && ev.key !== "B") return;
  if (ev.ctrlKey || ev.metaKey || ev.altKey || !document.querySelector(".doc")) return;
  if (ev.target.closest?.("input, textarea, select, [contenteditable]")) return;
  backToBookmark();
});

/** Put the song's bookmark on line i (moving it from another line), or remove it when it is already there. */
function toggleBookmark(i) {
  prefs.bookmarkAt = prefs.bookmarkAt || {};
  const off = getBookmark() === i;
  if (off) delete prefs.bookmarkAt[bookmarkKey]; else prefs.bookmarkAt[bookmarkKey] = bookmarkDoc.lines[i].start;
  savePrefs();
  showBookmark();
  toast(off ? "已取消書籤" : `書籤設在第 ${i + 1} 句：播放中那句的 ↩（或按 B 鍵）會回到這句`);
}

// ---------- merged lines: lines that run together, merged on this device ----------
// prefs.merges = {song: [[start, start, ...], ...]}: each group is the start times of the original lines shown as one.
// Kept by time, so a regenerated data file still matches; a group that no longer matches (the data file has it
// merged already, or the song changed) is dropped. Export writes a data file with them; on the computer
// `vm apply-edits <file>` writes them back to the lyrics files. prefs.mergesExported = {song: groups at export}.
let editingLines = false;
let editCtx = null;                                     // the song on screen: {dsId, ds, orig, doc, root, ol}
const songKey = (dsId, doc) => `${dsId}/${doc.id}`;
const sameTime = (a, b) => typeof a === "number" && typeof b === "number" && Math.abs(a - b) < 0.01;
/** This device's merge group a shown line comes from (null for a line as it is in the data file, which may itself
 * be merged already: that one is split in the lyrics file, not here). */
const localGroup = (l) => ((prefs.merges || {})[bookmarkKey] || []).find((g) => sameTime(g[0], l.start)) || null;
const lineStarts = (l) => localGroup(l) || [l.start];

/** One line made of several: text, readings, translations and explanations joined, timed first start → last end. */
function joinLines(ls) {
  const seg = [], wr = [];
  // no space between Japanese lines, as the lyrics file gives them once `vm apply-edits` has joined them
  const spaced = SPACED_LANGS.has((data.lang || "").split("-")[0]);
  ls.forEach((l, k) => {
    if (k && spaced) seg.push([" ", null, null]);
    const base = wr.length;
    let n = Array.isArray(l.wr) ? l.wr.length : 0;
    for (const s of l.seg) {
      if (s[3] === null || s[3] === undefined) { seg.push(s); continue; }
      seg.push([s[0], s[1], s[2] ?? null, s[3] + base, ...s.slice(4)]);     // s[4]: when it is sung
      n = Math.max(n, s[3] + 1);
    }
    for (let t = 0; t < n; t++) wr.push((l.wr || [])[t] || "");
  });
  const join = (key, sep) => ls.map((l) => l[key]).filter((x) => x).join(sep) || undefined;
  return Object.assign({}, ls[0], {
    end: ls[ls.length - 1].end, seg, wr: wr.some((x) => x) ? wr : undefined,
    romaji: join("romaji", " "), tr: join("tr", " "), ex: join("ex", "\n"),
    merged: ls.flatMap((l) => l.merged || [{ id: l.id ?? null, start: l.start, text: segText(l) }]),
  });
}

/** The lines of a song with this device's merges applied (and groups that no longer match dropped). */
function mergedLines(dsId, doc) {
  const key = songKey(dsId, doc);
  const groups = (prefs.merges || {})[key] || [];
  if (!groups.length) return doc.lines;
  const lines = [], kept = [];
  for (let i = 0; i < doc.lines.length;) {
    const g = groups.find((g) => g.every((t, k) => sameTime(t, doc.lines[i + k]?.start)));
    if (g && g.length > 1) {
      lines.push(joinLines(doc.lines.slice(i, i + g.length)));
      kept.push(g);
      i += g.length;
    } else {
      lines.push(doc.lines[i]);
      i++;
    }
  }
  if (kept.length !== groups.length) setMerges(key, kept);
  return lines;
}

function setMerges(key, groups) {
  prefs.merges = prefs.merges || {};
  if (groups.length) prefs.merges[key] = groups;
  else {
    delete prefs.merges[key];
    if (prefs.mergesExported) delete prefs.mergesExported[key];
  }
  savePrefs();
}

const unexported = (key) => !!lineEdits.get(key)?.dirty || (((prefs.merges || {})[key] || []).length > 0
  && JSON.stringify(prefs.merges[key]) !== (prefs.mergesExported || {})[key]);

// ---------- edited lines: a song's lines as changed on this device (✎: web/edit/) ----------
// lineEdits = {song: {base, lines, words, dirty}}: once a song is edited (text, readings, splits, times,
// translations), its whole list of lines is kept here and shown instead of the data file's. Each line has `from`
// (the data file's lines it came from: [{id, start, text}]) and `changed` (anything but joining them).
// Words are stored by key with a copy of each word, so the edit still works after the data file is regenerated;
// `base` fingerprints the data file's lines the edit was made on, to say so when they changed.
let lineEdits = new Map();
const saveLineEdits = () => kvSet("lineEdits", Object.fromEntries(lineEdits)).catch(() => toast("無法儲存修改"));

function linesFingerprint(lines) {
  const s = lines.map((l) => `${l.start}|${segText(l)}`).join("\n");
  let h = 0;
  for (let k = 0; k < s.length; k++) h = (h * 31 + s.charCodeAt(k)) | 0;
  return `${lines.length}:${h}`;
}
const fromOf = (l) => l.from || l.merged || [{ id: l.id ?? null, start: l.start, text: segText(l) }];
/** How many data-file lines a shown line joins, when ✂ can put them back (null otherwise). */
function mergedParts(line) {
  if (line.from) return line.from.length > 1 && !line.changed ? line.from.length : null;
  return localGroup(line)?.length || null;
}

/** A stored edit -> lines whose seg points into ds.words (words the data file lacks are added, in memory). */
function resolveEdited(ds, entry) {
  const index = new Map(ds.words.map((w, k) => [w.key, k]));
  const wi = (key) => {
    if (key === null || key === undefined) return null;
    if (!index.has(key)) {
      const w = (entry.words || {})[key];
      if (!w) return null;
      index.set(key, ds.words.length);
      ds.words.push({ ...w });
    }
    return index.get(key);
  };
  return entry.lines.map((l) => ({ ...l, seg: l.seg.map(([t, r, k, ti, ...rest]) => [t, r, wi(k), ti ?? null, ...rest]) }));
}

/** The lines of a song as shown on this device: its edit, else the data file's with this device's merges. */
function songLines(dsId, ds, doc) {
  const key = songKey(dsId, doc);
  const entry = lineEdits.get(key);
  if (entry && entry.base !== linesFingerprint(doc.lines) && editInData(entry, doc.lines)) {
    lineEdits.delete(key);              // the data file has the edit now (`vm apply-edits`): this copy is done
    saveLineEdits();
    return mergedLines(dsId, doc);
  }
  return entry ? resolveEdited(ds, entry) : mergedLines(dsId, doc);
}

/** Does the data file say what the edit says (text with readings, start, translation, line by line)? */
function editInData(entry, lines) {
  const said = (seg) => seg.map((s) => s[0] + (s[1] ? `(${s[1]})` : "")).join("");
  return entry.lines.length === lines.length && entry.lines.every((e, k) => {
    const l = lines[k];
    return said(e.seg) === said(l.seg) && (e.tr || "") === (l.tr || "")
      && (e.start === l.start || (typeof e.start === "number" && typeof l.start === "number"
        && Math.abs(e.start - l.start) < 0.05));
  });
}

/** The song's lines ready to edit: every line with `from` and `changed`. */
function editableLines() {
  const { dsId, ds, orig } = editCtx;
  return songLines(dsId, ds, orig).map((l) => {
    const c = { ...l, from: fromOf(l), changed: !!l.changed };
    delete c.merged;
    return c;
  });
}

/** Keep an edited list of lines for the song on screen and show it. */
function saveSongLines(lines) {
  const { dsId, ds, orig } = editCtx;
  const key = songKey(dsId, orig);
  const words = {};
  const stored = lines.map((l) => ({ ...l, seg: l.seg.map(([t, r, w, ti, ...rest]) => {
    const word = w === null || w === undefined ? null : ds.words[w];
    if (word) words[word.key] = word;
    return [t, r, word ? word.key : null, ti ?? null, ...rest];
  }) }));
  lineEdits.set(key, { base: linesFingerprint(orig.lines), lines: stored, words, dirty: true });
  if ((prefs.merges || {})[key]) setMerges(key, []);          // the older kind of merges are part of the edit now
  saveLineEdits();
  refreshLines();
}

function discardSongEdits() {
  const { dsId, orig } = editCtx;
  if (!confirm("捨棄這首歌在這台裝置上的所有修改（合併、拆句、改字、時間、翻譯）？")) return;
  lineEdits.delete(songKey(dsId, orig));
  setMerges(songKey(dsId, orig), []);
  saveLineEdits();
  refreshLines();
}

/** Two lines as one: text, readings, translations joined, timed first start -> last end. */
function joinEdited(a, b) {
  const j = joinLines([a, b]);
  delete j.merged;
  // a line split and joined again comes from the same data-file line twice: list it once
  const from = [...fromOf(a), ...fromOf(b)].filter((f, k, all) =>
    all.findIndex((g) => (f.id && g.id === f.id) || (!f.id && sameTime(g.start, f.start))) === k);
  return Object.assign(j, { from, changed: !!(a.changed || b.changed) });
}

function mergeWithNext(i) {
  const lines = editableLines();
  if (!lines[i + 1]) return;
  lines.splice(i, 2, joinEdited(lines[i], lines[i + 1]));
  saveSongLines(lines);
}

/** Put a joined line back as the data file's lines it came from. */
function splitMerged(i) {
  const { orig } = editCtx;
  const lines = editableLines();
  const parts = lines[i].from.map((f) => orig.lines.find((l) => (f.id && l.id === f.id) || sameTime(l.start, f.start)));
  if (parts.some((p) => !p)) return toast("資料檔裡找不到原本的句子，請用 ✎ 編輯拆開");
  lines.splice(i, 1, ...parts.map((p) => ({ ...p, from: fromOf(p), changed: false })));
  saveSongLines(lines);
}

/** ✎: the line editor (optional feature in web/edit/, loaded when first used). */
async function openLineEditor(i) {
  try {
    (await import("./edit/edit.js")).openLineEditor({
      el, toast, dialog, i,
      datasets: () => datasets.values(),
      get ds() { return editCtx.ds; },
      lines: editableLines,
      save: saveSongLines,
      join: joinEdited,
      time: () => (player && player.ready() ? player.time() : null),
      playLine: (k) => playLine(editCtx.doc, k),
      spaced: SPACED_LANGS.has((editCtx.ds.lang || "").split("-")[0]),
    });
  } catch (err) {
    dialog("無法開啟編輯", el("p", {}, "需要網路才能第一次載入。"), el("p", { class: "hint" }, String(err.message || err)));
  }
}

/** 對時: time the lines by tapping as the song plays (optional feature in web/edit/tap.js). */
async function openTapTiming() {
  try {
    (await import("./edit/tap.js")).openTapTiming({
      el, toast,
      lines: editableLines,
      save: saveSongLines,
      time: () => (player && player.ready() ? player.time() : null),
      seek: (t) => { if (player && player.ready()) { player.seek(t); player.play(); } },
      rate: () => prefs.rate || 1,
      lead: () => (typeof prefs.tapLead === "number" ? prefs.tapLead : 0.3),
      setLead: (v) => { prefs.tapLead = v; savePrefs(); },
    });
  } catch (err) {
    dialog("無法開啟對時", el("p", {}, "需要網路才能第一次載入。"), el("p", { class: "hint" }, String(err.message || err)));
  }
}

/** Re-draw the lines after a change, without restarting the player. */
function refreshLines() {
  const { dsId, ds, orig, doc, ol } = editCtx;
  doc.lines = songLines(dsId, ds, orig);           // the player and ticker read doc.lines
  loopLine = -1;
  ol.replaceChildren(...doc.lines.map((line, i) => renderLine(doc, line, i)));
  if (currentLine >= 0) ol.querySelector(`.line[data-i="${currentLine}"]`)?.classList.add("current");
  dict = null;
  if (prefs.dictation && !prefs.concert) dictPrepare(doc, ol);
  showEditing();
  showBookmark();
}

/** Edit mode bar, and the red * in the title while this song has merges that were not exported. */
function showEditing() {
  if (!editCtx) return;
  const { dsId, orig, root } = editCtx;
  root.classList.toggle("editing-lines", editingLines);
  root.querySelector(".edit-bar")?.remove();
  if (editingLines) {
    const entry = lineEdits.get(songKey(dsId, orig));
    const stale = entry && entry.base !== linesFingerprint(orig.lines);
    root.querySelector(".stick").append(el("div", { class: "edit-bar" },
      el("span", {}, "編輯歌詞：✎ 改字、刪詞、拆句、調時間和翻譯，⊕ 和下一句合併，對時：邊聽邊按來設每句的開始。修改存在這台裝置上。"),
      stale ? el("span", { class: "unsaved" }, "資料檔更新過：這首顯示的是你根據舊版做的修改。") : null,
      el("button", { class: "chip small-chip", onclick: openTapTiming }, "對時"),
      el("button", { class: "chip small-chip", onclick: () => exportEdited(dsId) }, "匯出資料檔"),
      entry || (prefs.merges || {})[songKey(dsId, orig)]
        ? el("button", { class: "chip small-chip", onclick: discardSongEdits }, "捨棄這首的修改") : null,
      el("button", { class: "chip small-chip", onclick: () => { editingLines = false; showEditing(); } }, "完成")));
  }
  const dirty = unexported(songKey(dsId, orig));
  $("#title").replaceChildren(orig.title, dirty
    ? el("button", { class: "song-label unexported-label", title: "歌詞有修改，還沒匯出", onclick: () => dialog("還沒匯出",
      el("p", {}, "這首歌的修改只存在這台裝置上。要帶到其他裝置，或留一份備份，請匯出資料檔。"),
      el("button", { class: "primary", onclick: () => { $("#dialog").hidden = true; exportEdited(dsId); } }, "匯出資料檔"))
    }, "未匯出") : "");
}

/** A shown line as written to an exported data file: joined lines keep `merged` (what `vm apply-edits` reads);
 * otherwise changed lines get `edited` and `orig` (the data file's lines they came from). */
function exportLine(l) {
  const out = { ...l };
  delete out.from;
  delete out.changed;
  if (l.from && l.changed) Object.assign(out, { edited: true, orig: l.from });
  else if (l.from && l.from.length > 1) out.merged = l.from;
  return out;
}

/** Download the data file with this device's edits, to re-import elsewhere or for `vm apply-edits`. */
function exportEdited(dsId) {
  const ds = datasets.get(dsId);
  const out = Object.assign({}, ds, { docs: ds.docs.map((d) => Object.assign({}, d,
    { lines: songLines(dsId, ds, d).map(exportLine) })) });
  out.words = ds.words;                               // after songLines: words of edited lines are in it now
  const n = out.docs.reduce((a, d) => a + d.lines.filter((l) => l.merged || l.edited).length, 0);
  download(`${dsId}.json`, JSON.stringify(out));
  prefs.mergesExported = prefs.mergesExported || {};
  for (const d of ds.docs) {
    const key = songKey(dsId, d);
    if ((prefs.merges || {})[key]) prefs.mergesExported[key] = JSON.stringify(prefs.merges[key]);
    if (lineEdits.has(key)) lineEdits.get(key).dirty = false;
  }
  savePrefs();
  saveLineEdits();
  showEditing();
  toast(`已匯出「${dsId}.json」（${n} 句有修改）。可以匯入其他裝置`);
}

function showBookmark() {
  const b = getBookmark();
  for (const li of document.querySelectorAll(".line")) {
    const on = Number(li.dataset.i) === b;
    li.classList.toggle("bookmarked", on);
    li.querySelector(".bm-btn")?.setAttribute("aria-pressed", String(on));
  }
  document.querySelector(".doc")?.classList.toggle("has-bookmark", b >= 0);
}

/** Sentence role used for colouring: particles, predicates (verbs/adjectives), auxiliaries (tense, negation...). */
function role(w) {
  if (["ADP", "PART", "SCONJ"].includes(w.upos)) return "prt";
  if (w.upos === "AUX") return "aux";
  if (["VERB", "ADJ"].includes(w.upos)) return "pred";
  return "";
}

/** Short meaning under a word; falls back to the first sense of the gloss for older data files. */
function shortGloss(w) {
  if (w.short !== undefined) return w.short;
  const g = (w.zh || "").replace(/（[^）]*）|\([^)]*\)/g, "").split(/[；;/、，,]/)[0].replace(/^[\s…]+|[\s…]+$/g, "");
  return g.length <= 6 ? g : g.slice(0, 5) + "…";
}

/** The original text of a line: ruby, and per word a block with its romaji and short meaning (shown in
 * word-by-word mode). onWord(w, block) is called when a word is tapped; `mark` (a word index) is highlighted. */
function lineJp(ds, line, onWord, mark = null) {
  const jp = el("div", { class: "line-jp" });
  const wr = Array.isArray(line.wr) ? line.wr : [];
  // pieces of one token (or, in older files, of one word) share a block: the text, its romaji and its meaning
  let text = null, group;
  // languages written with spaces: a token right after another one (", 's n't") hugs it in word-by-word mode
  const spaced = SPACED_LANGS.has((ds.lang || "").split("-")[0]);
  let afterBlock = false;
  const alt = { on: false };                          // syllable colours keep alternating across the words
  for (const [k, s] of line.seg.entries()) {
    const [t, ruby, wi = null, ti = null] = s;
    // each piece in its own span (.p), so the word-by-word highlight can light it when it is sung
    const node = el("span", { class: "p", "data-p": k }, ruby ? el("ruby", {}, t, el("rt", {}, ruby)) : t);
    const g = ti !== null ? `t${ti}` : wi !== null ? `w${wi}` : null;
    if (g === null) { text = null; group = undefined; jp.append(node); afterBlock = !/\s$/.test(t) && afterBlock; continue; }
    if (g !== group) {
      group = g;
      const w = wi !== null ? ds.words[wi] : null;
      const r = w ? role(w) : "";
      const cls = "w" + (!w ? " plain" : w.grammar ? " grammar" : isKnown(w) ? "" : " new") + (r ? ` role-${r}` : "")
        + (spaced && afterBlock ? " tight" : "") + (mark !== null && wi === mark ? " marked" : "");
      afterBlock = true;
      const block = el("span", { class: cls, "data-w": wi === null ? null : wi });
      text = el("span", { class: "wt" });
      block.append(text);
      if (ti !== null && wr[ti]) {
        // a word written in Latin letters (English) keeps its romaji plain
        block.append(el("span", { class: "wr" }, .../[A-Za-z]/.test(t) ? [wr[ti]] : moraParts(wr[ti], alt)));
      }
      block.append(el("span", { class: "gl" }, w ? shortGloss(w) : ""));
      if (w && onWord) block.addEventListener("click", (ev) => { ev.stopPropagation(); onWord(w, block); });
      jp.append(block);
    }
    text.append(node);
  }
  return jp;
}

// two overlapping sheets: the usual "copy" sign (drawn, so it looks the same on every phone)
const COPY_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" '
  + 'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/>'
  + '<path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/></svg>';

// one romanized syllable: consonants + a vowel, or a syllable-final n (しんぱい -> shi n pa i); a doubled
// consonant goes with the syllable after it (きって -> ki tte). A word can end in that doubled consonant when the
// syllable after it is the next word (嬉しかっ|た -> ureshikat ta): the "t" stands alone and takes the colour of
// the syllable after it, so "t ta" reads like "tta".
const MORA = /n(?![aeiouy'])|[bcdfghjkmnprstvwyz]{0,3}[aeiou]|[bcdfghjkmpstwz]$/g;
const ROMANIZED = /^(?:n(?![aeiouy])|[bcdfghjkmnprstvwyz]{0,3}[aeiou])*[bcdfghjkmpstwz]?$/;
const SYLLABLE_END = /[aeiou]$|^n$/;

/** Romaji as syllable spans in alternating colours (alt.on carries the colour on to the next call); text that is
 * not plain romaji (capitals, punctuation, English) comes back as it is. */
function moraParts(text, alt) {
  if (!text || text !== text.toLowerCase() || !ROMANIZED.test(text)) return [text];
  return text.match(MORA).map((m) => {
    const span = el("span", { class: alt.on ? "mora-b" : "mora-a" }, m);
    if (SYLLABLE_END.test(m)) alt.on = !alt.on;      // a lone doubled consonant leaves the colour to the next one
    return span;
  });
}

/** The romaji line, its syllables in two alternating colours so a long run (hashiridashita) reads as
 * ha·shi·ri·da·shi·ta when sung fast. English words and anything else stay as they are. */
function romajiLine(line) {
  if (!line.romaji) return null;
  // words written in Latin letters in the lyrics themselves ("Whoa-oh", "rock") are English, not romaji
  const latin = new Set((segText(line).toLowerCase().match(/[a-z]+/g) || []));
  const parts = [];
  const alt = { on: false };
  for (const piece of line.romaji.split(/(\s+)/)) {
    if (latin.has(piece)) parts.push(piece);
    else parts.push(...moraParts(piece, alt));
  }
  return el("div", { class: "line-romaji" + (Array.isArray(line.wr) && line.wr.length ? " has-wr" : "") }, ...parts);
}

/** A lyric line as an example of word `wi` (word cards): the line word by word, its translation and the song,
 * which opens at that line; then the song's links (Spotify web / app), as on the song page. */
function exampleLine(dsId, ds, doc, i, wi) {
  const line = doc.lines[i];
  const links = webLinks(doc.links);
  const yt = youtubeAppButton(doc, line.start);
  return el("div", { class: "example show-gloss" },
    lineJp(ds, line, null, wi),
    romajiLine(line),
    line.tr ? el("div", { class: "line-tr" }, line.tr) : null,
    el("a", { class: "example-song", href: `${docRoute(dsId, doc)}?line=${i}` }, `${doc.title} ${fmtTime(line.start)} ▶`),
    yt || links.length ? el("div", { class: "example-links" }, yt, linkButtons(links)) : null);
}

/** "YouTube app": the song's video in the YouTube app from `start` seconds (no 單句重複 there, but the app uses
 * the account signed in on the phone, e.g. Premium). On Android an intent for the app, falling back to the web
 * page; elsewhere the web link, which the system hands to the app when it is installed. */
function youtubeAppButton(doc, start) {
  const id = doc.media?.kind === "youtube" ? doc.media.uri : "";
  if (!id || !/^[\w-]+$/.test(id)) return null;
  const t = typeof start === "number" ? Math.max(0, Math.floor(start)) : 0;
  const web = `https://www.youtube.com/watch?v=${id}${t ? `&t=${t}s` : ""}`;
  const url = /Android/i.test(navigator.userAgent)
    ? `intent://www.youtube.com/watch?v=${id}${t ? `&t=${t}` : ""}#Intent;scheme=https;package=com.google.android.youtube;`
      + `S.browser_fallback_url=${encodeURIComponent(web)};end`
    : web;
  return el("a", { class: "chip small-chip song-link", href: url, target: "_blank", rel: "noopener" }, "YouTube app");
}

function renderLine(doc, line, i) {
  const wr = Array.isArray(line.wr) ? line.wr : [];
  // 只看歌詞: a tap anywhere on the line (words too) marks it as the line being sung
  const jp = lineJp(data, line, prefs.concert ? null : (w, block) => openWord(w, block, doc, i));
  const ask = el("button", { class: "ask-btn", "aria-label": "問 AI 這句的翻譯", title: "問 AI 這句的翻譯" }, "?");
  ask.addEventListener("click", (ev) => { ev.stopPropagation(); askAI(linePrompt(doc, i)); });
  // pronunciation: only the line and its romaji, copied; you write what you hear below it in the AI app
  const say = line.romaji ? el("button", { class: "ask-btn", "aria-label": "複製歌詞+拼音",
    title: "複製歌詞+拼音" }) : null;
  if (say) say.innerHTML = COPY_ICON;
  if (say) say.addEventListener("click", async (ev) => {
    ev.stopPropagation();
    const ok = await copyText(`${segText(line)}\n${line.romaji}\n\n`);
    toast(ok ? "已複製歌詞和拼音：貼到 AI，在下面寫你的問題" : "無法複製到剪貼簿");
  });
  const ex = line.ex ? el("details", { class: "line-ex" }, el("summary", {}, "解說"), el("p", {}, line.ex)) : null;
  if (ex) ex.addEventListener("click", (ev) => ev.stopPropagation());
  const timed = line.start !== null && line.start !== undefined;
  const bm = timed ? el("button", { class: "bm-btn", "aria-pressed": "false", "aria-label": "書籤：從這句開始練習",
    title: "書籤：從這句開始練習" }, "🔖") : null;
  if (bm) bm.addEventListener("click", (ev) => { ev.stopPropagation(); toggleBookmark(i); });
  // ⏸ and ↩ are shown only on the line being played (CSS), right where you are looking
  const pause = timed ? el("button", { class: "line-pause", "aria-label": "暫停／繼續（空白鍵）",
    title: "暫停／繼續（空白鍵）" }, PAUSE_ICON) : null;
  if (pause) pause.addEventListener("click", (ev) => { ev.stopPropagation(); togglePause(); });
  const back = timed ? el("button", { class: "bm-back", "aria-label": "回到書籤那句（B 鍵）",
    title: "回到書籤那句（B 鍵）" }, "↩") : null;
  if (back) back.addEventListener("click", (ev) => { ev.stopPropagation(); backToBookmark(); });
  // shown only while editing lines (menu → 編輯分句)
  const parts = mergedParts(line);
  const edit = el("div", { class: "line-edit" },
    el("button", { class: "chip small-chip", onclick: (ev) => { ev.stopPropagation(); openLineEditor(i); } }, "✎ 編輯"),
    i + 1 < doc.lines.length ? el("button", { class: "chip small-chip", onclick: (ev) => { ev.stopPropagation(); mergeWithNext(i); } },
      "⊕ 與下一句合併") : null,
    parts ? el("button", { class: "chip small-chip", onclick: (ev) => { ev.stopPropagation(); splitMerged(i); } },
      `✂ 拆回 ${parts} 句`) : null,
    line.changed ? el("span", { class: "line-edited" }, "已修改") : null);
  const li = el("li", { class: "line" + (parts || line.changed ? " merged" : ""), "data-i": i },
    el("div", { class: "line-side" },
      timed ? el("span", { class: "line-time" }, fmtTime(line.start)) : null,
      say, ask, timed ? el("div", { class: "bm-row" }, pause, back, bm) : null),
    jp,
    romajiLine(line),
    line.tr ? el("div", { class: "line-tr" }, line.tr) : null,
    ex, edit);
  // a tap always plays the line from its start (also the line being played); ⏸ / the space bar pause
  li.addEventListener("click", () => (prefs.concert ? markLine(li) : playLine(doc, i)));
  return li;
}

// ---------- learning this song ----------
const LESSON_SIZE = 10;

/** New content words of a song in learning order, with how often each occurs in the song. */
function songNewWords(doc) {
  const seen = new Map();
  doc.lines.forEach((line, i) => {
    let last;
    for (const s of line.seg) {
      const wi = s[2], ti = s[3] ?? null;
      if (wi === null || wi === undefined) continue;
      const tag = ti !== null ? `t${ti}` : `w${wi}`;
      if (tag === last) continue;                   // pieces of one token count once
      last = tag;
      const w = data.words[wi];
      if (!w || w.grammar || w.foreign || isKnown(w)) continue;
      const e = seen.get(w.key) || { w, n: 0, line: i };
      e.n++;
      seen.set(w.key, e);
    }
  });
  return [...seen.values()].sort((a, b) => (a.w.rank ?? 1e9) - (b.w.rank ?? 1e9));
}

function wordButton(cls, w, extra, onOpen) {
  const b = el("button", { class: cls + (isKnown(w) ? " known" : ""), "data-key": w.key },
    el("span", { class: "lw-lemma" }, w.lemma),
    w.reading && w.reading !== w.lemma ? el("span", { class: "lw-reading" }, w.reading) : null,
    el("span", { class: "lw-gloss" }, shortGloss(w)),
    extra ? el("span", { class: "lw-n" }, extra) : null);
  b.addEventListener("click", (ev) => { ev.stopPropagation(); onOpen(b); });
  return b;
}

/** "Learn these first": the song's most useful new words, before you start singing. */
function renderLesson(doc) {
  const fresh = songNewWords(doc);
  if (!fresh.length) return null;
  const first = fresh.slice(0, LESSON_SIZE);
  const rest = fresh.slice(LESSON_SIZE);
  const button = ({ w, n, line }) => wordButton("lesson-word", w, `×${n}`, (b) => openWord(w, b, doc, line));
  const more = rest.length ? el("details", { class: "lesson-more", open: !!prefs.lessonMore },
    el("summary", {}, `其他 ${rest.length} 個生詞`),
    el("div", { class: "lesson-words" }, rest.map(button))) : null;
  if (more) more.addEventListener("toggle", () => { prefs.lessonMore = more.open; savePrefs(); });
  const card = el("details", { class: "lesson", open: prefs.lessonOpen !== false },
    el("summary", {}, `這首先學這 ${first.length} 個詞`, el("span", { class: "lesson-sub" }, `（這首共有 ${fresh.length} 個生詞）`)),
    el("div", { class: "lesson-words" }, first.map(button)),
    more,
    el("p", { class: "hint" }, "依「在你所有歌裡最常出現」排序，學了最划算。點詞看讀音和意思；查過的次數會記下來，常查的就是還沒記住的。"));
  card.addEventListener("toggle", () => { prefs.lessonOpen = card.open; savePrefs(); });
  return card;
}

/** Home: the words opened most often across all data files. */
function renderOftenLooked() {
  const byKey = new Map();
  for (const [, ds] of datasets) for (const w of ds.words) if (!byKey.has(w.key)) byKey.set(w.key, { w, ds });
  const top = [...lookups.entries()].filter(([k, n]) => n > 0 && byKey.has(k))
    .sort((a, b) => b[1] - a[1]).slice(0, 12);
  if (!top.length) return null;
  return el("section", { class: "often" },
    el("div", { class: "section-title" }, "你最常查的詞（還沒記住的）"),
    el("div", { class: "lesson-words" }, top.map(([k, n]) => {
      const { w, ds } = byKey.get(k);
      return wordButton("often-word", w, `查 ${n} 次`, (b) => { data = ds; openWord(w, b); });
    })));
}

// ---------- word sheet ----------
let sheetWord = null, sheetSpan = null, sheetLine = null;
function openWord(w, span, doc, i) {
  sheetWord = w;
  sheetLine = doc ? { doc, i } : null;
  lookups.set(w.key, (lookups.get(w.key) || 0) + 1);
  kvSet("lookups", Object.fromEntries(lookups)).catch(() => {});
  document.querySelectorAll(".w.sel").forEach((e) => e.classList.remove("sel"));
  sheetSpan = span;
  span.classList.add("sel");
  $("#sheet-lemma").textContent = w.lemma;
  $("#sheet-reading").textContent = [w.reading !== w.lemma ? w.reading : "", w.romaji].filter(Boolean).join(" · ");
  $("#sheet-meaning").textContent = w.zh || "（還沒有中文釋義）";
  $("#sheet-ff").hidden = !w.ff;
  $("#sheet-ff").textContent = w.ff ? `⚠ 和中文意思不同：${w.ff}` : "";
  $("#sheet-en").textContent = w.en || "";
  $("#sheet-origin").hidden = !w.origin;
  $("#sheet-origin").textContent = w.origin ? `外來語，來自：${w.origin}（字典標註，僅供參考）` : "";
  $("#sheet-meta").textContent = (w.grammar
    ? `${w.pos || ""} · 文法詞 · 出現 ${w.count ?? "?"} 次`
    : w.foreign ? `${w.pos || "外語"} · 出現在 ${w.docFreq ?? "?"} 首、共 ${w.count ?? "?"} 次`
    : `${w.pos || ""} · 學習順序 #${w.rank ?? "?"} · 出現在 ${w.docFreq ?? "?"} 首、共 ${w.count ?? "?"} 次`)
    + ` · 你查過 ${lookups.get(w.key)} 次`;
  updateKnownButton();
  $("#sheet").hidden = false;
}
function updateKnownButton() {
  const b = $("#sheet-known");
  const k = isKnown(sheetWord);
  b.textContent = k ? "✓ 已學會（點一下取消）" : "標記為已學會";
  b.classList.toggle("is-known", k);
}
function closeSheet() {
  $("#sheet").hidden = true;
  if (sheetSpan) sheetSpan.classList.remove("sel");
}
$("#sheet-close").addEventListener("click", closeSheet);
$("#sheet-ask").addEventListener("click", () =>
  askAI(wordPrompt(sheetWord, sheetLine && sheetLine.doc, sheetLine && sheetLine.i)));
$("#sheet").addEventListener("click", (ev) => { if (ev.target.id === "sheet") closeSheet(); });
$("#sheet-known").addEventListener("click", async () => {
  await setKnown(sheetWord, !isKnown(sheetWord));
  updateKnownButton();
  const wi = data ? String(data.words.indexOf(sheetWord)) : null;
  if (wi !== null) {
    document.querySelectorAll(`.w[data-w="${wi}"]`).forEach((e) =>
      e.classList.toggle("new", !sheetWord.grammar && !isKnown(sheetWord)));
  }
  document.querySelectorAll(".lesson-word, .often-word").forEach((e) => {
    if (e.dataset.key === sheetWord.key) e.classList.toggle("known", isKnown(sheetWord));
  });
});

// ---------- players ----------
// Both players expose: seek(t), play(), pause(), time(), setRate(r), destroy().

function loadYouTubeApi() {
  if (window.YT && window.YT.Player) return Promise.resolve();
  if (loadYouTubeApi.p) return loadYouTubeApi.p;
  loadYouTubeApi.p = new Promise((resolve, reject) => {
    window.onYouTubeIframeAPIReady = resolve;
    const s = el("script", { src: "https://www.youtube.com/iframe_api" });
    s.onerror = () => { loadYouTubeApi.p = null; reject(new Error("offline")); };
    document.head.append(s);
  });
  return loadYouTubeApi.p;
}

async function startYouTube(box, videoId, doc) {
  const host = el("div", { id: "yt" });
  box.append(el("div", { class: "player" }, host));
  try {
    await loadYouTubeApi();
  } catch {
    host.replaceWith(el("div", { class: "offline-note" }, "離線中：影片無法載入，歌詞仍可閱讀；也可以改用手機裡的檔案。"));
    return;
  }
  if (!document.getElementById("yt")) return;          // navigated away meanwhile
  let ready = false;
  const yt = new YT.Player("yt", {
    videoId,
    playerVars: { playsinline: 1, rel: 0, modestbranding: 1 },
    events: {
      onReady: () => { ready = true; yt.setPlaybackRate(prefs.rate); },
      onStateChange: (e) => { if (e.data === YT.PlayerState.PLAYING) startTicker(doc); else stopTicker(); },
    },
  });
  player = {
    ready: () => ready,
    paused: () => ![YT.PlayerState.PLAYING, YT.PlayerState.BUFFERING].includes(yt.getPlayerState()),
    seek: (t) => yt.seekTo(t, true), play: () => yt.playVideo(), pause: () => yt.pauseVideo(),
    time: () => yt.getCurrentTime(), setRate: (r) => ready && yt.setPlaybackRate(r),
    destroy: () => { try { yt.destroy(); } catch { /* gone */ } },
  };
}

function startLocalPlayer(box, file, doc) {
  const isVideo = (file.type || "").startsWith("video/");
  const url = URL.createObjectURL(file.blob);
  const media = el(isVideo ? "video" : "audio", { src: url, controls: true, playsinline: true, preload: "metadata",
    class: isVideo ? "local-video" : "local-audio" });
  box.append(media);
  media.playbackRate = prefs.rate;
  media.addEventListener("play", () => startTicker(doc));
  media.addEventListener("pause", stopTicker);
  media.addEventListener("ended", stopTicker);
  media.addEventListener("error", () => toast("這個檔案無法播放，請換成 mp3、m4a、mp4 等常見格式"));
  player = {
    ready: () => true,
    paused: () => media.paused,
    seek: (t) => { media.currentTime = t; }, play: () => media.play().catch(() => {}), pause: () => media.pause(),
    time: () => media.currentTime, setRate: (r) => { media.playbackRate = r; },
    destroy: () => { media.pause(); media.removeAttribute("src"); media.load(); URL.revokeObjectURL(url); },
  };
}

function stopPlayer() {
  keepAwake(false);
  stopTicker();
  if (player) player.destroy();
  player = null; currentLine = -1; loopLine = -1;
  clearTimeout(loopWait);
  loopWait = null;
  closeSheet();
}

function playLine(doc, i) {
  const line = doc.lines[i];
  if (!player || !player.ready() || line.start === null || line.start === undefined) return;
  clearTimeout(loopWait);
  loopWait = null;
  player.seek(line.start);
  const st = dict?.lines.get(i);
  if (st) st.paused = false;                          // played again: stop at its end again while not filled
  if (dict) dictLine = st ? i : -1;                   // the line tapped is the one to fill now
  player.play();
  setCurrent(i);
  if (prefs.loop) loopLine = i;
}

// text presentation, not emoji (iOS draws ⏸ and ▶ as coloured emoji otherwise)
const PAUSE_ICON = "⏸︎", PLAY_ICON = "▶︎";

/** Pause, or go on from where it was paused (⏸ on the line being played, or the space bar). */
function togglePause() {
  if (!player || !player.ready()) return;
  if (loopWait) {                                    // in the pause between two repeats: stay paused
    clearTimeout(loopWait);
    loopWait = null;
  } else if (player.paused()) player.play(); else player.pause();
  showPaused();
}

/** ▶ on the current line's button while paused (a pause between two repeats counts as playing). */
function showPaused() {
  const b = document.querySelector(".line.current .line-pause");
  if (!b || !player || !player.ready()) return;
  const icon = player.paused() && !loopWait ? PLAY_ICON : PAUSE_ICON;
  if (b.textContent !== icon) b.textContent = icon;
}

document.addEventListener("keydown", (ev) => {
  if (ev.key !== " " || ev.ctrlKey || ev.metaKey || ev.altKey || !document.querySelector(".doc")) return;
  if (document.querySelector(".doc.concert")) return;     // 只看歌詞: the space bar goes to the next line
  if (ev.target.closest?.("input, textarea, select, [contenteditable]")) return;
  ev.preventDefault();
  document.activeElement?.blur?.();                  // else the space would also press the focused button
  togglePause();
});

function startTicker(doc) {
  stopTicker();
  ticker = setInterval(() => {
    if (!player || !player.ready()) return;
    if (pendingLine >= 0) { const i = pendingLine; pendingLine = -1; playLine(doc, i); return; }
    const t = player.time();
    if (prefs.dictation && dictHold(doc, t)) return;
    if (prefs.loop && loopLine >= 0) {
      const l = doc.lines[loopLine];
      const end = (l.end ?? (l.start + 6)) + (prefs.loopTail || 0);
      if (t < l.start - 1) { player.seek(l.start); return; }
      if (t >= end - 0.05) {
        if (!(prefs.loopGap > 0)) { player.seek(l.start); return; }
        player.pause();                              // a breath before the line again
        player.seek(l.start);
        loopWait = setTimeout(() => { loopWait = null; if (player) player.play(); }, prefs.loopGap * 1000);
        return;
      }
    }
    let idx = -1;
    for (let i = 0; i < doc.lines.length; i++) {
      const s = doc.lines[i].start;
      if (s !== null && s !== undefined && s <= t + 0.15) idx = i;
    }
    if (idx !== currentLine) setCurrent(idx);
    showPaused();                                    // also when paused in the video itself
    if (prefs.karaoke) lightPieces(doc, t);
  }, 150);
}
function stopTicker() { clearInterval(ticker); ticker = null; }

// ---------- 聽寫 (word arrangement): words of each line left out; put them back from the words below ----------
// prefs.dictation turns it on (a chip in the song's toolbar). In each line 1-3 content words are blanked out; the
// line being played shows those words, and one or two from other lines, below it, and playback stops at the end
// of the line until its blanks are filled. Tap a word to put it in the first empty blank, tap a filled blank to
// take it back; once every blank is filled, right words turn green and wrong ones go back after a moment.
let dict = null;                 // {doc, ol, lines: Map(i -> {blanks: [{block, answer, fill, got, ok}], words, done, paused})}
let dictLine = -1;               // the line whose blanks playback waits for
const DICT_TEXT = /[぀-ヿ㐀-鿿豈-﫿A-Za-z0-9]/;

const shuffled = (a) => {
  const b = a.slice();
  for (let i = b.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [b[i], b[j]] = [b[j], b[i]]; }
  return b;
};

/** Blank out words in every line of the song (the same blanks until the lines are drawn again). */
function dictPrepare(doc, ol) {
  dict = { doc, ol, lines: new Map() };
  dictLine = -1;
  for (const li of ol.querySelectorAll(".line")) {
    const i = Number(li.dataset.i);
    const blocks = [...li.querySelectorAll(".line-jp .w[data-w]:not(.grammar):not(.plain)")]
      .filter((b) => DICT_TEXT.test(b.querySelector(".wt")?.textContent || ""));
    if (!blocks.length) continue;
    const chosen = new Set(shuffled(blocks).slice(0, blocks.length <= 2 ? 1 : blocks.length <= 5 ? 2 : 3));
    const blanks = blocks.filter((b) => chosen.has(b)).map((block) => {
      const fill = el("span", { class: "dict-fill" });
      block.classList.add("blank");
      block.prepend(fill);
      return { block, answer: block.querySelector(".wt").textContent, fill, got: null, ok: false };
    });
    li.classList.add("has-blanks");
    // a tap on a blank takes its word back (it does not open the word or play the line)
    li.addEventListener("click", (ev) => {
      const b = ev.target.closest?.(".w.blank");
      if (!b || !prefs.dictation || !dict) return;
      ev.stopPropagation();
      const st = dict.lines.get(i);
      const k = st ? st.blanks.findIndex((x) => x.block === b) : -1;
      if (k >= 0 && !st.done && st.blanks[k].got && !st.blanks[k].ok) { dictSet(st, k, null); dictBank(i); }
    }, true);
    dict.lines.set(i, { blanks, words: null, done: false, paused: false });
  }
  if (currentLine >= 0) dictCurrent(currentLine);
}

/** Dictation off: the lines as they were. */
function dictClear() {
  if (!dict) return;
  for (const li of dict.ol.querySelectorAll(".line")) {
    li.classList.remove("has-blanks", "dict-done");
    li.querySelector(".dict-bank")?.remove();
  }
  for (const b of dict.ol.querySelectorAll(".w.blank")) {
    b.classList.remove("blank", "filled", "ok", "bad");
    b.querySelector(".dict-fill")?.remove();
  }
  dict = null;
  dictLine = -1;
}

/** The line being played changed: it is the one to fill now (when it has blanks). */
function dictCurrent(i) {
  if (!dict || !dict.lines.has(i)) return;
  // the ticker moves to the next line a moment early: the line before still waits to stop at its end
  const st = dict.lines.get(dictLine);
  if (i === dictLine + 1 && st && !st.done && !st.paused) return;
  dictLine = i;
  dictBank(i);
}

/** Put a word in blank k (null: empty it). */
function dictSet(st, k, word) {
  const b = st.blanks[k];
  b.got = word;
  b.fill.replaceChildren(...(word ? word.nodes.map((n) => n.cloneNode(true)) : []));
  b.block.classList.toggle("filled", !!word);
}

/** The words to choose from for line i: its blanks' words and one or two from the song's other blanks. */
function dictWords(i) {
  const st = dict.lines.get(i);
  if (st.words) return st.words;
  const word = (b) => ({ text: b.answer, nodes: [...b.block.querySelector(".wt").childNodes],
    roma: b.block.querySelector(".wr")?.textContent || "" });
  const mine = st.blanks.map(word);
  const taken = new Set(mine.map((w) => w.text));
  const others = [];
  for (const [k, s] of shuffled([...dict.lines.entries()])) {
    if (k === i) continue;
    for (const b of s.blanks) if (!taken.has(b.answer)) { taken.add(b.answer); others.push(word(b)); }
  }
  st.words = shuffled([...mine, ...others.slice(0, mine.length > 1 ? 2 : 1)]);
  return st.words;
}

/** The words to choose from, under line i (only under the line being played). */
function dictBank(i) {
  if (!dict) return;
  for (const b of dict.ol.querySelectorAll(".dict-bank")) if (Number(b.closest(".line")?.dataset.i) !== i) b.remove();
  const st = dict.lines.get(i);
  const li = dict.ol.querySelector(`.line[data-i="${i}"]`);
  if (!st || !li) return;
  const used = new Set(st.blanks.map((b) => b.got).filter((w) => w));
  const tap = (fn) => (ev) => { ev.stopPropagation(); fn(); };
  const chips = st.done ? null : el("div", { class: "dict-words" }, dictWords(i).map((w) => el("button", {
    class: "dict-word", disabled: used.has(w), onclick: tap(() => dictPick(i, w)) },
  el("span", { class: "dict-jp" }, ...w.nodes.map((n) => n.cloneNode(true))),
  w.roma ? el("span", { class: "dict-ro" }, w.roma) : null)));
  const next = st.done && dict.doc.lines[i + 1]
    ? el("button", { class: "chip small-chip", onclick: tap(() => playLine(dict.doc, i + 1)) }, "下一句 ›") : null;
  const bank = el("div", { class: "dict-bank", onclick: (ev) => ev.stopPropagation() },
    st.done ? el("span", { class: "dict-ok" }, "✓ 完成") : chips,
    el("div", { class: "dict-actions" },
      el("button", { class: "chip small-chip", onclick: tap(() => playLine(dict.doc, i)) }, "↻ 再聽一次"),
      st.done ? null : el("button", { class: "chip small-chip", onclick: tap(() => dictReveal(i)) }, "看答案"),
      next));
  const old = li.querySelector(".dict-bank");
  if (old) old.replaceWith(bank); else li.append(bank);
}

function dictPick(i, w) {
  const st = dict.lines.get(i);
  const k = st.blanks.findIndex((b) => !b.got);
  if (k < 0) return;
  dictSet(st, k, w);
  if (st.blanks.every((b) => b.got)) {
    for (const b of st.blanks) {
      b.ok = b.got.text === b.answer;
      b.block.classList.toggle("ok", b.ok);
      b.block.classList.toggle("bad", !b.ok);
    }
    if (st.blanks.every((b) => b.ok)) return dictDone(i);
    setTimeout(() => {                                     // the wrong words go back to the bank
      if (!dict || dict.lines.get(i) !== st) return;
      st.blanks.forEach((b, n) => { if (!b.ok) { b.block.classList.remove("bad"); dictSet(st, n, null); } });
      dictBank(i);
    }, 900);
  }
  dictBank(i);
}

function dictReveal(i) {
  const st = dict.lines.get(i);
  const words = dictWords(i);
  st.blanks.forEach((b, n) => {
    dictSet(st, n, words.find((w) => w.text === b.answer));
    b.ok = true;
    b.block.classList.remove("bad");
    b.block.classList.add("ok");
  });
  dictDone(i);
}

function dictDone(i) {
  const st = dict.lines.get(i);
  st.done = true;
  dict.ol.querySelector(`.line[data-i="${i}"]`)?.classList.add("dict-done");
  dictBank(i);
  // playback stopped at the end of this line for it: go on with the song
  if (st.paused && player && player.ready() && player.paused()) { st.paused = false; player.play(); }
}

/** Ticker: stop at the end of the line being filled while it has empty blanks. True when it paused. */
function dictHold(doc, t) {
  if (!dict || dict.doc !== doc || dictLine < 0) return false;
  const st = dict.lines.get(dictLine);
  if (!st || st.done || st.paused) return false;
  const line = doc.lines[dictLine], next = doc.lines[dictLine + 1];
  if (typeof line.start !== "number") return false;
  const end = typeof line.end === "number" ? line.end : typeof next?.start === "number" ? next.start : line.start + 6;
  if (t < end - 0.1 || t > end + 1.5) return false;        // far past it: the song was moved on by hand
  st.paused = true;
  player.pause();
  if (currentLine !== dictLine) setCurrent(dictLine);
  return true;
}

// ---------- word-by-word highlight (experimental, 播放設定) ----------
// seg[k][4], when present, is the time a piece was heard (vm web, from speech recognition); the other pieces get
// times spread between their neighbours by their length (readings count kana, not kanji).
const pieceTimes = new WeakMap();
const PIECE_CHARS = /[぀-ヿ㐀-鿿豈-﫿A-Za-z0-9]/g;

function piecesOf(doc, i) {
  const line = doc.lines[i];
  if (pieceTimes.has(line)) return pieceTimes.get(line);
  const n = line.seg.length;
  const w = line.seg.map((s) => ((s[1] || s[0]).match(PIECE_CHARS) || []).length);
  const next = doc.lines.slice(i + 1).find((l) => typeof l.start === "number");
  const end = typeof line.end === "number" ? line.end : next ? next.start : line.start + 4;
  // known anchors: the line's start, the heard pieces, and (when nothing was heard) 90% of the line
  const t = line.seg.map((s) => (typeof s[4] === "number" ? s[4] : null));
  const anchors = [[-1, line.start], ...t.flatMap((x, k) => (x === null ? [] : [[k, x]]))];
  const last = anchors[anchors.length - 1];
  anchors.push([n, Math.max(last[1], anchors.length > 1 ? end : line.start + (end - line.start) * 0.9)]);
  for (let a = 0; a + 1 < anchors.length; a++) {
    const [k0, t0] = anchors[a], [k1, t1] = anchors[a + 1];
    // piece k0 starts at t0, k1 at t1: the pieces between start after the ones before them have been sung
    const inner = [];
    for (let k = k0 + 1; k < k1; k++) inner.push(k);
    let acc = k0 >= 0 ? w[k0] : 0;
    const sum = inner.reduce((s, k) => s + w[k], acc) || 1;
    for (const k of inner) { t[k] = t0 + ((t1 - t0) * acc) / sum; acc += w[k]; }
  }
  pieceTimes.set(line, t);
  return t;
}

let litLine = null;
function lightPieces(doc, t) {
  const li = currentLine >= 0 ? document.querySelector(`.line[data-i="${currentLine}"]`) : null;
  if (litLine && litLine !== li) litLine.querySelectorAll(".p.sung").forEach((p) => p.classList.remove("sung"));
  litLine = li;
  if (!li || typeof doc.lines[currentLine]?.start !== "number") return;
  const times = piecesOf(doc, currentLine);
  for (const p of li.querySelectorAll(".line-jp .p")) {
    const k = Number(p.dataset.p);
    p.classList.toggle("sung", times[k] !== null && times[k] <= t + 0.05);
  }
}

function setCurrent(i) {
  document.querySelector(".line.current")?.classList.remove("current");
  currentLine = i;
  if (prefs.loop && loopLine < 0) loopLine = i;
  const li = document.querySelector(`.line[data-i="${i}"]`);
  if (!li) return;
  li.classList.add("current");
  if (prefs.follow) followLine(li);
  if (prefs.dictation) dictCurrent(i);
}

/** Keep the current line in the upper third of the area below the sticky header, player and toolbar. */
const WIDE = window.matchMedia(WIDE_QUERY);

function followLine(li, behavior = "smooth") {
  // what covers the top of the lines: the player and toolbar, or (side by side) only the top bar
  const over = document.querySelector(WIDE.matches ? ".topbar" : ".stick");
  const covered = over ? over.getBoundingClientRect().bottom : 0;
  const visible = window.innerHeight - covered;
  const r = li.getBoundingClientRect();
  if (r.top >= covered + visible * 0.15 && r.bottom <= covered + visible * 0.7) return;   // already comfortable
  const top = window.scrollY + r.top - covered - visible / 3;
  window.scrollTo({ top: Math.max(0, top), behavior });
}

// ---------- ask an AI ----------
// No API key and no cost: the question is handed to an AI app the user already has.
// "auto": share sheet on phones (pick Claude, ChatGPT, Gemini ...), clipboard on computers.
const ASK_MODES = {
  auto: "自動：手機用分享選單、電腦複製到剪貼簿",
  copy: "一律複製到剪貼簿",
  chatgpt: "開啟 ChatGPT 網頁並填好問題（實驗性）",
  claude: "開啟 Claude 網頁並填好問題（實驗性）",
};
const ASK_URLS = { chatgpt: "https://chatgpt.com/?q=", claude: "https://claude.ai/new?q=" };

const segText = (line) => line.seg.map((s) => s[0]).join("");

// Short on purpose: few tokens in, an answer you can read through (who you are can go at the start of the chat)
const ASK_STYLE = "請用正體中文簡短回答（5 行以內），不要用文法術語。";

function linePrompt(doc, i) {
  const line = doc.lines[i];
  return [
    ASK_STYLE,
    `原文：${segText(line)}${line.romaji ? `（${line.romaji}）` : ""}`,
    line.tr ? `翻譯：${line.tr}` : null,
    line.tr ? "請說明每個詞對應翻譯的哪裡，和一個值得記住的重點。" : "請翻譯，並說明每個詞的意思。",
  ].filter(Boolean).join("\n");
}

function wordPrompt(w, doc, i) {
  const line = doc && doc.lines[i];
  return [
    ASK_STYLE,
    `「${w.lemma}${w.reading && w.reading !== w.lemma ? `（${w.reading}）` : ""}」在這句裡是什麼意思？`
      + "如果是變化形，原形是什麼？再給一個簡單例句（附拼音）。",
    line ? `句子：${segText(line)}${line.tr ? `（${line.tr}）` : ""}` : null,
  ].filter(Boolean).join("\n");
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = el("textarea", { style: "position:fixed;opacity:0" });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }
}

const isPhone = () => matchMedia("(pointer: coarse)").matches && !!navigator.share;

async function askAI(text) {
  const mode = prefs.ask || "auto";
  if (mode === "chatgpt" || mode === "claude") {
    await copyText(text);                       // in case the site ignores the prefilled question
    window.open(ASK_URLS[mode] + encodeURIComponent(text), "_blank", "noopener");
    return;
  }
  if (mode === "auto" && isPhone()) {
    try {
      await navigator.share({ text });
      return;
    } catch (err) {
      if (err && err.name === "AbortError") return;   // the user closed the share sheet
    }
  }
  if (await copyText(text)) toast("問題已複製，貼到你的 AI app（Ctrl+V／⌘V）");
  else dialog("請手動複製", el("textarea", { class: "ask-text", readonly: true }, text));
}

function openAskSettings() {
  const current = prefs.ask || "auto";
  const options = Object.entries(ASK_MODES).map(([k, label]) =>
    el("label", { class: "ask-option" },
      el("input", { type: "radio", name: "ask-mode", value: k, checked: k === current }), ` ${label}`));
  const save = el("button", { class: "primary", onclick: () => {
    const picked = document.querySelector('#dialog input[name="ask-mode"]:checked');
    prefs.ask = picked ? picked.value : "auto";
    savePrefs();
    $("#dialog").hidden = true;
    toast(`問 AI：${ASK_MODES[prefs.ask]}`);
  } }, "儲存");
  dialog("問 AI 的方式",
    el("p", { class: "hint" }, "每句的「問」按鈕和詞卡的「問這個詞」會把整理好的問題交給你手邊的 AI app，不需要 API 金鑰、不花錢。"),
    el("div", { class: "ask-options" }, options), save);
}

// ---------- playback speed ----------
function rateCycle() {
  const r = (Array.isArray(prefs.rates) ? prefs.rates : []).filter((x) => ALL_RATES.includes(x));
  return (r.length ? r : [1]).slice().sort((a, b) => b - a);
}
/** Next speed in the user's cycle, going down and wrapping to the fastest: 1 → 0.75 → 0.5 → 0.25 → 1. */
function nextRate(current) {
  const cycle = rateCycle();
  const i = cycle.indexOf(current);
  return i < 0 ? (cycle.includes(1) ? 1 : cycle[0]) : cycle[(i + 1) % cycle.length];
}
/** Swipe right: 0.25x faster, swipe left: slower; wraps around between 0.25x and 2x. */
function stepRate(current, dir) {
  const min = 0.25, max = 2;
  let r = Math.round((current + 0.25 * dir) * 100) / 100;
  if (r > max) r = min;
  if (r < min) r = max;
  return r;
}

/** Horizontal swipe calls onSwipe(+1 / -1); a tap (or Enter/Space) calls onTap; arrow keys call onSwipe. With a
 * mouse, a click on the left / right end also calls onSwipe. */
function swipeable(node, onSwipe, onTap) {
  let x0 = null;
  node.addEventListener("pointerdown", (ev) => { x0 = ev.clientX; node.setPointerCapture?.(ev.pointerId); });
  node.addEventListener("pointerup", (ev) => {
    if (x0 === null) return;
    const dx = ev.clientX - x0;
    x0 = null;
    if (Math.abs(dx) >= 24) return onSwipe(dx > 0 ? 1 : -1);
    if (ev.pointerType === "mouse") {           // nobody drags with a mouse: clicking the ‹ / › ends steps instead
      const r = node.getBoundingClientRect();
      const at = (ev.clientX - r.left) / r.width;
      if (at < 0.35) return onSwipe(-1);
      if (at > 0.65) return onSwipe(1);
    }
    onTap();
  });
  node.addEventListener("pointercancel", () => { x0 = null; });
  node.addEventListener("click", (ev) => { if (ev.detail === 0) onTap(); });   // keyboard activation
  node.addEventListener("keydown", (ev) => {
    if (ev.key === "ArrowRight") { ev.preventDefault(); onSwipe(1); }
    if (ev.key === "ArrowLeft") { ev.preventDefault(); onSwipe(-1); }
  });
}

function openRateSettings() {
  const boxes = ALL_RATES.map((r) => {
    const input = el("input", { type: "checkbox", value: String(r), checked: rateCycle().includes(r) });
    return el("label", { class: "rate-option" }, input, ` ${r}×`);
  });
  const seconds = (key, values) => el("select", { class: "setting-select" },
    values.map((v) => el("option", { value: String(v), selected: v === (prefs[key] ?? 0) }, `${v} 秒`)));
  const gap = seconds("loopGap", [0, 0.25, 0.5, 0.75, 1, 1.5, 2, 3]);
  const tail = seconds("loopTail", [0, 0.1, 0.2, 0.3, 0.4, 0.5]);
  const karaoke = el("input", { type: "checkbox", checked: !!prefs.karaoke });
  const save = el("button", { class: "primary", onclick: () => {
    prefs.karaoke = karaoke.checked;
    const chosen = boxes.map((b) => b.querySelector("input")).filter((i) => i.checked).map((i) => Number(i.value));
    if (!chosen.length) return toast("至少要選一個速度");
    prefs.rates = chosen;
    if (!chosen.includes(prefs.rate)) prefs.rate = chosen.includes(1) ? 1 : Math.max(...chosen);
    prefs.loopGap = Number(gap.value);
    prefs.loopTail = Number(tail.value);
    savePrefs();
    $("#dialog").hidden = true;
    toast(`已儲存。速度按鈕依序切換：${rateCycle().join(" → ")}`);
    route();
  } }, "儲存");
  dialog("播放設定",
    el("h3", { class: "setting-head" }, "播放速度"),
    el("p", { class: "hint" },
      "速度按鈕：往右滑快 0.25 倍、往左滑慢 0.25 倍（0.25～2 倍循環）；點一下則依序切換下面勾選的速度（由快到慢）。"),
    el("div", { class: "rate-grid" }, boxes),
    el("h3", { class: "setting-head" }, "單句重複"),
    el("label", { class: "setting-row" }, "每次重播前停", gap),
    el("label", { class: "setting-row" }, "句尾多播", tail),
    el("p", { class: "hint" }, "最後一個字被切掉時調高「句尾多播」。設定存在這台裝置上，手機和電腦可以各設各的。"),
    el("h3", { class: "setting-head" }, "實驗性功能"),
    el("label", { class: "setting-row" }, karaoke, " 逐字跟隨"),
    el("p", { class: "hint" }, "播放中的那句，唱到的字會亮起來，還沒唱到的比較淡。有 AI 聽過的歌會照它聽到的時間，"
      + "其他歌依字數平均估算，可能會有快慢誤差。"),
    save);
}

// ---------- menu & import/export ----------
if (FEATURES.create) {   // optional feature
  $("#menu").insertBefore(el("button", { "data-action": "create" }, "建立歌曲…"), $('#menu [data-action="rates"]'));
}
$("#menu-btn").addEventListener("click", (ev) => { ev.stopPropagation(); $("#menu").hidden = !$("#menu").hidden; });
document.addEventListener("click", () => { $("#menu").hidden = true; });
$("#menu").addEventListener("click", async (ev) => {
  const action = ev.target.dataset.action;
  if (action === "home") location.hash = "";
  if (action === "import") $("#file").click();
  if (action === "rates") openRateSettings();
  if (action === "edit-lines") {
    if (!editCtx) return toast("先打開一首歌，再編輯它的分句");
    editingLines = !editingLines;
    showEditing();
  }
  if (action === "create") openFeature("create");   // optional feature
  if (action === "ask") openAskSettings();
  if (action === "import-known") $("#known-file").click();
  if (action === "export-known") {
    const byLang = new Map();   // lang -> key -> word
    for (const ds of datasets.values()) {
      const lang = ds.lang || "ja";
      if (!byLang.has(lang)) byLang.set(lang, new Map());
      for (const w of ds.words) if (isKnown(w) && !w.foreign) byLang.get(lang).set(w.key, w);
    }
    const done = [];
    for (const [lang, words] of byLang) {
      if (!words.size) continue;
      const lines = [...words.values()].map((w) => `${w.lemma}\t${w.reading}`);
      download(`known-${lang}.txt`, `# known words exported from Sing-along\n${lines.join("\n")}\n`);
      done.push(`${lines.length} 個${LANG_NAMES[lang] || lang}詞 → data/known/${lang}.txt`);
    }
    toast(done.length ? `已匯出：${done.join("；")}（放到電腦的對應位置即可同步）` : "還沒有標記已學會的詞");
  }
  if (action === "clear" && confirm("清除這個裝置上所有的資料檔、本機影音檔和學習紀錄？")) {
    for (const k of await kvKeys()) await kvDel(k);
    datasets = new Map(); known = new Map();
    location.hash = "";
    route();
  }
});

$("#file").addEventListener("change", async (ev) => {
  const f = ev.target.files[0];
  ev.target.value = "";
  if (!f) return;
  let d;
  try {
    d = JSON.parse(await f.text());
  } catch (err) {
    return dialog("無法匯入", el("p", {}, `「${f.name}」不是有效的 JSON 檔。`),
      el("p", { class: "hint" }, `詳細：${err.message}`),
      el("p", { class: "hint" }, "請確認選的是 vocab-miner 產生的 songs.json（不是 .apkg 或其他檔案）。"));
  }
  const problems = validate(d);
  if (problems.length) {
    return dialog("無法匯入", el("p", {}, `「${f.name}」的格式不符：`),
      el("ul", { class: "problems" }, problems.map((x) => el("li", {}, x))),
      el("p", { class: "hint" }, "格式說明：", el("a", { href: DOCS_URL + "web-data-format.md", target: "_blank", rel: "noopener" }, "資料檔格式")));
  }
  const id = (d.title || f.name.replace(/\.json$/i, "") || "資料").trim();
  // same title, or exactly the same songs (e.g. an older file without a title): update instead of adding
  const songsOf = (x) => x.docs.map((doc) => doc.id).sort().join("|");
  const same = datasets.has(id) ? id : [...datasets.keys()].find((k) => songsOf(datasets.get(k)) === songsOf(d));
  const replaced = same !== undefined;
  const entries = [...datasets].map(([k, v]) => (k === same ? [id, d] : [k, v]));
  if (!replaced) entries.push([id, d]);
  const before = datasets;
  datasets = new Map(entries);
  try {
    await saveDatasets();
  } catch (err) {
    datasets = before;
    return dialog("無法儲存", el("p", {}, `手機空間不足或瀏覽器拒絕儲存：${err.message}`));
  }
  toast(`${replaced ? "已更新" : "已新增"}「${id}」：${d.docs.length} 首、${d.words.length} 個詞`);
  location.hash = "";
  route();
});

$("#media-file").addEventListener("change", async (ev) => {
  const f = ev.target.files[0];
  const key = ev.target.dataset.target;
  ev.target.value = "";
  if (!f || !key) return;
  if (!/^(audio|video)\//.test(f.type) && !/\.(mp3|m4a|aac|wav|ogg|opus|flac|mp4|webm|mkv|mov)$/i.test(f.name)) {
    return dialog("無法使用這個檔案", el("p", {}, `「${f.name}」看起來不是影片或音檔。`));
  }
  try {
    await kvSet(key, { name: f.name, type: f.type, blob: f });
  } catch (err) {
    return dialog("無法儲存", el("p", {}, `檔案可能太大，或手機空間不足：${err.message}`));
  }
  toast(`已設定本機檔案：${f.name}（存在這支手機上）`);
  route();
});

$("#known-file").addEventListener("change", async (ev) => {
  const f = ev.target.files[0];
  ev.target.value = "";
  if (!f || !datasets.size) return;
  const lemmas = new Map();
  for (const l of (await f.text()).split(/\r?\n/)) {
    if (!l || l.startsWith("#")) continue;
    const [lemma, reading] = l.split("\t");
    lemmas.set(lemma, reading || "");
  }
  let n = 0;
  for (const ds of datasets.values()) for (const w of ds.words) {
    if (lemmas.has(w.lemma) && (!lemmas.get(w.lemma) || lemmas.get(w.lemma) === w.reading) && !known.get(w.key)) {
      known.set(w.key, true); n++;
    }
  }
  await kvSet("known", Object.fromEntries(known));
  toast(`已標記 ${n} 個詞為已學會`);
  route();
});

// ---------- start ----------
(async function init() {
  try {
    datasets = new Map(Object.entries((await kvGet("datasets")) || {}));
    const legacy = await kvGet("data");                 // single data file from the first version of the app
    if (legacy && !datasets.size) {
      datasets.set(legacy.title || "我的資料", legacy);
      await saveDatasets();
    }
    if (legacy) await kvDel("data");
    known = new Map(Object.entries((await kvGet("known")) || {}));
    lookups = new Map(Object.entries((await kvGet("lookups")) || {}));
    favorites = new Map(Object.entries((await kvGet("favorites")) || {}));
    lineEdits = new Map(Object.entries((await kvGet("lineEdits")) || {}));
    kvDel("layouts").catch(() => {});      // the old "arrange all songs" order is replaced by favourites
  } catch (err) {
    toast(`無法讀取本機資料：${err.message}`);
  }
  route();
  if ("serviceWorker" in navigator && location.protocol !== "file:") {
    navigator.serviceWorker.register("sw.js").catch(() => { /* offline support is optional */ });
  }
  showVersion();
})();

/* The version is the cache name in sw.js (singalong-vNN), so there is only one number to bump. */
async function showVersion() {
  const pick = (s) => (String(s).match(/singalong-(v\d+)/) || [])[1];
  // the server's sw.js first: the page's files come from the network when online, while the cache name only
  // changes once the new service worker has taken over (one load later)
  let v;
  try { v = pick(await (await fetch("sw.js", { cache: "no-cache" })).text()); } catch { /* offline */ }
  if (!v) {
    try { v = (await caches.keys()).map(pick).filter(Boolean).sort((a, b) => a.slice(1) - b.slice(1)).pop(); } catch { /* no cache API */ }
  }
  if (v) {
    $("#version").textContent = v;
    $("#menu-version").textContent = `版本 ${v}`;              // on a phone the top bar has no room for it
  }
}
