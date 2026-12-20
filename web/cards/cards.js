/* Optional feature: word cards and a quiz from all the words of a data file (Japanese), not song by song.
 *
 *   cards  kanji / kana / romaji / 🔊 / Chinese, with the words that share the first or last part; 自動播放 turns
 *          to the next card every few seconds (and says it)
 *   quiz   20 questions: pick the Chinese meaning out of 5; the wrong choices come from those related words
 *          first. Results and wrongly answered words are kept on this device until "重計測驗結果".
 *   今日一關 a round of a few minutes: 5 new words from the songs you picked (cards, then a quiz with the words due
 *          for review), and a line of a song with them to listen to. Words met there come back after 1, 3, 7, 14,
 *          30 days while you answer them right, the next day when not. Kept on this device.
 *   ⚑ 有錯 on every card: what is wrong with it (meaning, reading, not one word) and what it should be. The 單字卡
 *          tab lists the reports and exports them as a TSV for `vm gloss-import --replace` (see README.md).
 *
 * "Related": words with kanji share their first / last kanji (okurigana ignored: 歩く → 歩); kana-only words share
 * their first / last two kana (katakana counted as hiragana).
 *
 * Self-contained like web/create: the app loads this file when the 單字卡 tab is opened and talks to it through
 * the `api` object (featureApi in app.js). To switch it off, set FEATURES.cards = false in app.js.
 */

const STORE = "vm.cards";
const QUIZ_SIZE = 20;
const CHOICES = 5;
const FREQ_POOL = 60;           // "高頻詞": 20 drawn from the 60 most frequent words not marked as learned
const EXAMPLE_LENGTH = 12;     // characters of a good example line
const REVIEW_DONE = 2;         // a wrongly answered word leaves review after this many right answers in a row
const KANJI = /[㐀-鿿豈-﫿々〆ヵヶ]/;
const KATAKANA_WORD = /^[゠-ヿー・]+$/;

let api;

// ---------- words ----------

const hira = (s) => s.replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
const kanaOf = (w) => (KATAKANA_WORD.test(w.lemma) ? w.lemma : w.reading || w.lemma);
const hasKanji = (w) => KANJI.test(w.lemma);
const kanaLength = (w) => [...kanaOf(w)].length;

/** The meaning shown as a choice: the first sense, without notes in brackets. */
function meaning(w) {
  return (w.zh || "").replace(/（[^）]*）|\([^)]*\)/g, "").split(/[；;/]/)[0].trim() || w.zh || "";
}

/** First / last part used for "related" words, or null when the word is too short to have one. */
function ends(w) {
  const k = [...w.lemma].filter((c) => KANJI.test(c));
  if (k.length) return { head: `k:${k[0]}`, tail: `k:${k[k.length - 1]}` };
  const r = [...hira(kanaOf(w))];
  return r.length >= 2 ? { head: `h:${r.slice(0, 2).join("")}`, tail: `t:${r.slice(-2).join("")}` } : null;
}

class Deck {
  constructor(dsId, ds) {
    this.dsId = dsId;
    this.ds = ds;
    // where each word occurs: word index -> [{doc, i}] (also: only words in this file's lines are cards, as a
    // setlist file keeps the whole word list but only some songs)
    this.occurs = new Map();
    for (const doc of ds.docs) {
      doc.lines.forEach((l, i) => {
        for (const wi of new Set(l.seg.map((s) => s[2]).filter((x) => x !== null && x !== undefined))) push(this.occurs, wi, { doc, i });
      });
    }
    this.index = new Map(ds.words.map((w, i) => [w, i]));
    const used = this.occurs;
    this.words = ds.words.filter((w, i) => used.has(i) && !w.grammar && !w.foreign && w.lemma && w.zh)
      .sort((a, b) => (a.rank ?? 1e9) - (b.rank ?? 1e9));
    this.byHead = new Map();
    this.byTail = new Map();
    for (const w of this.words) {
      const e = ends(w);
      if (!e) continue;
      push(this.byHead, e.head, w);
      push(this.byTail, e.tail, w);
    }
  }
  /** Lines with the word, easiest first: few words you have not learned, about EXAMPLE_LENGTH characters (a
   * two-word fragment shows little of how the word is used); one per song first. */
  examples(w) {
    const wi = this.index.get(w);
    const score = ({ doc, i }) => {
      const l = doc.lines[i];
      const unknown = new Set(l.seg.map((s) => s[2]).filter((x) => x !== null && x !== undefined && x !== wi
        && !this.ds.words[x]?.grammar && !api.isKnown(this.ds.words[x]))).size;
      const len = l.seg.reduce((a, s) => a + s[0].length, 0);
      return unknown + Math.abs(len - EXAMPLE_LENGTH) / 4 + (l.tr ? 0 : 2);
    };
    const all = (this.occurs.get(wi) || []).map((o) => ({ ...o, score: score(o) })).sort((a, b) => a.score - b.score);
    const firstPerSong = [], rest = [], songs = new Set();
    for (const o of all) (songs.has(o.doc) ? rest : firstPerSong).push(o), songs.add(o.doc);
    return { wi, list: [...firstPerSong, ...rest] };
  }

  sameHead(w) { const e = ends(w); return e ? (this.byHead.get(e.head) || []).filter((x) => x !== w) : []; }
  sameTail(w) { const e = ends(w); return e ? (this.byTail.get(e.tail) || []).filter((x) => x !== w) : []; }

  /** Length groups ({label, min, max}) with at least one quiz each: rare lengths join their neighbour. */
  lengthGroups() {
    const counts = new Map();
    for (const w of this.words) counts.set(kanaLength(w), (counts.get(kanaLength(w)) || 0) + 1);
    const groups = [...counts].sort((a, b) => a[0] - b[0]).map(([n, c]) => ({ min: n, max: n, count: c }));
    for (let small; groups.length > 1 && (small = groups.findIndex((g) => g.count < QUIZ_SIZE)) >= 0;) {
      const into = small === groups.length - 1 ? small - 1 : small === 0 ? 1 : small - 1;
      const [a, b] = [groups[Math.min(small, into)], groups[Math.max(small, into)]];
      groups.splice(Math.min(small, into), 2, { min: a.min, max: b.max, count: a.count + b.count });
    }
    const last = groups.length - 1;
    return groups.map((g, i) => ({ ...g, label: i === last && i > 0 ? `${g.min} 字以上`
      : g.min === g.max ? `${g.min} 字` : `${g.min}–${g.max} 字` }));
  }
}

function push(map, key, w) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(w);
}

const shuffle = (a) => {
  const b = a.slice();
  for (let i = b.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [b[i], b[j]] = [b[j], b[i]];
  }
  return b;
};

// ---------- records (this device only) ----------

function load() {
  try {
    const r = JSON.parse(localStorage.getItem(STORE) || "{}");
    return { tests: Array.isArray(r.tests) ? r.tests : [], words: r.words && typeof r.words === "object" ? r.words : {} };
  } catch {
    return { tests: [], words: {} };
  }
}
function save(rec) {
  try { localStorage.setItem(STORE, JSON.stringify(rec)); } catch { /* private mode: results last this visit */ }
}
const inReview = (rec, w) => !!rec.words[w.key]?.review;

/** One answer. Words met in 今日一關 (`intro`) also get the day they are due again. */
function record(rec, w, right) {
  const r = rec.words[w.key] || (rec.words[w.key] = { right: 0, wrong: 0, streak: 0, review: false });
  if (right) {
    r.right++;
    r.streak++;
    if (r.review && r.streak >= REVIEW_DONE) r.review = false;
  } else {
    r.wrong++;
    r.streak = 0;
    r.review = true;
  }
  if (r.intro) {
    r.step = right ? Math.min((r.step || 0) + 1, INTERVALS.length) : 0;
    r.due = addDays(right ? INTERVALS[r.step - 1] : 1);
  }
}

// ---------- 今日一關 (this device only) ----------

const TODAY = "vm.today";
const NEW_PER_ROUND = 5;
const DUE_PER_ROUND = 5;
const INTERVALS = [1, 3, 7, 14, 30];      // days to the next review, by right answers in a row
const dayStr = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const addDays = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return dayStr(d); };
const daysUntil = (s) => Math.round((new Date(`${s}T00:00`) - new Date(`${dayStr()}T00:00`)) / 864e5);

/** {goal: rounds a day, days: {date: rounds done}, targets: {dataset id: {docs: [doc ids], date?}}} */
function loadToday() {
  try {
    const t = JSON.parse(localStorage.getItem(TODAY) || "{}");
    return { goal: Number(t.goal) > 0 ? Number(t.goal) : 3, days: t.days && typeof t.days === "object" ? t.days : {},
      targets: t.targets && typeof t.targets === "object" ? t.targets : {} };
  } catch {
    return { goal: 3, days: {}, targets: {} };
  }
}
function saveToday(t) {
  try { localStorage.setItem(TODAY, JSON.stringify(t)); } catch { /* private mode */ }
}

/** The songs of the target (all when none is picked or they are gone) and their words, in learning order. */
function targetOf(deck, today) {
  const docs = new Set((today.targets[deck.dsId]?.docs || []).filter((id) => deck.ds.docs.some((d) => d.id === id)));
  const inTarget = (w) => (deck.occurs.get(deck.index.get(w)) || []).some((o) => docs.has(o.doc.id));
  return { docs, words: docs.size ? deck.words.filter(inTarget) : deck.words };
}

/** The words of the next round: new ones from the target songs, and ones due for review (any song). */
function roundWords(deck, rec, today) {
  const now = dayStr();
  const fresh = targetOf(deck, today).words.filter((w) => !rec.words[w.key]?.intro && !api.isKnown(w));
  const due = deck.words.filter((w) => rec.words[w.key]?.intro && rec.words[w.key].due <= now && !api.isKnown(w))
    .sort((a, b) => (rec.words[a.key].due < rec.words[b.key].due ? -1 : 1));
  return { fresh, due, round: { fresh: fresh.slice(0, NEW_PER_ROUND), due: due.slice(0, DUE_PER_ROUND) } };
}

// ---------- the 單字卡 tab on the home page ----------

export function renderCards(box, appApi, dsId, ds) {
  api = appApi;
  ensureCss();
  const el = api.el;
  const deck = new Deck(dsId, ds);
  const rec = load();
  const review = deck.words.filter((w) => inReview(rec, w));
  const total = rec.tests.reduce((a, t) => [a[0] + t.ok, a[1] + t.n], [0, 0]);
  const pct = (ok, n) => (n ? `${Math.round(ok / n * 100)}%` : "—");
  const groups = deck.lengthGroups();
  const lengthSel = el("select", { class: "cards-select" },
    groups.map((g, i) => el("option", { value: String(i) }, `${g.label}（${g.count} 個）`)));
  const start = (label, words) => openQuiz(deck, label, words, () => renderCards(box, api, dsId, ds));

  box.replaceChildren(el("div", { class: "cards-home" },
    el("section", { class: "cards-block" },
      el("h3", {}, `單字卡（${deck.words.length} 個詞，不分歌曲）`),
      el("button", { class: "secondary", onclick: () => openBrowser(deck, deck.words, 0) }, "瀏覽單字卡（依學習順序）"),
      el("button", { class: "secondary", onclick: () => openBrowser(deck, shuffle(deck.words), 0) }, "隨機瀏覽")),
    el("section", { class: "cards-block" },
      el("h3", {}, `測驗（每次 ${QUIZ_SIZE} 題，選出中文意思）`),
      el("div", { class: "cards-row" },
        el("button", { class: "secondary", onclick: () => start("高頻詞", pickFrequent(deck)) }, "高頻詞"),
        el("button", { class: "secondary", onclick: () => start("隨機", shuffle(deck.words)) }, "隨機")),
      el("div", { class: "cards-row adv" }, lengthSel,
        el("button", { class: "secondary", onclick: () => {
          const g = groups[Number(lengthSel.value)];
          start(`依字數：${g.label}`, shuffle(deck.words.filter((w) => kanaLength(w) >= g.min && kanaLength(w) <= g.max)));
        } }, "依字數")),
      el("button", { class: "secondary", disabled: !review.length,
        onclick: () => start("答錯複習", shuffle(review)) }, `答錯複習（${review.length} 個）`)),
    el("section", { class: "cards-block adv" },
      el("h3", {}, "測驗紀錄"),
      el("p", {}, `累積答對率 ${pct(...total)}（${rec.tests.length} 次測驗、共 ${total[1]} 題）`),
      rec.tests.length ? el("ol", { class: "cards-tests", reversed: true },
        rec.tests.slice(-10).reverse().map((t) => el("li", {},
          `${t.at.slice(5, 16).replace("T", " ")}　${t.mode}　${t.ok}/${t.n}（${pct(t.ok, t.n)}）`))) : null,
      el("button", { class: "secondary danger-text", disabled: !rec.tests.length && !Object.keys(rec.words).length,
        onclick: () => {
          if (!confirm("清除所有測驗紀錄、答對率和答錯的詞？")) return;
          save({ tests: [], words: {} });
          renderCards(box, api, dsId, ds);
          api.toast("已重計測驗結果");
        } }, "重計測驗結果")),
    flagsBlock(() => renderCards(box, api, dsId, ds))));
}

/** The 今日一關 box at the top of a data file on the home page. */
export function renderToday(box, appApi, dsId, ds) {
  api = appApi;
  ensureCss();
  const el = api.el;
  const deck = new Deck(dsId, ds);
  const rec = load(), today = loadToday();
  const done = today.days[dayStr()] || 0;
  const { fresh, due, round } = roundWords(deck, rec, today);
  const target = today.targets[dsId];
  const { docs } = targetOf(deck, today);
  const left = target?.date ? daysUntil(target.date) : null;
  const again = () => renderToday(box, api, dsId, ds);
  const empty = !round.fresh.length && !round.due.length;
  box.replaceChildren(el("section", { class: "today" },
    el("div", { class: "today-head" },
      el("h3", {}, "今日一關"),
      el("span", { class: done >= today.goal ? "today-count done" : "today-count" },
        `今天 ${done} / ${today.goal} 回合${done >= today.goal ? " ✓" : ""}`)),
    el("p", { class: "today-info" },
      `${docs.size ? `目標 ${docs.size} 首` : "全部歌曲"}・新詞還有 ${fresh.length} 個・待複習 ${due.length} 個`,
      left !== null && left >= 0 ? el("strong", {}, `・距離 ${target.date.slice(5).replace("-", "/")} 還有 ${left} 天`) : null),
    el("div", { class: "cards-row" },
      el("button", { class: done >= today.goal ? "secondary" : "primary", disabled: empty,
        onclick: () => startRound(deck, again) },
        empty ? "今天沒有要學的詞了" : `${done ? "再一回合" : "開始"}（新詞 ${round.fresh.length}・複習 ${round.due.length}・約 3 分鐘）`),
      el("button", { class: "secondary today-set", onclick: () => openTargets(deck, again) }, "設定"))));
}

/** One round: the new words as cards, then a quiz on them and the words due, then a line to listen to. */
function startRound(deck, onDone) {
  const rec = load();
  const { round } = roundWords(deck, rec, loadToday());
  const quiz = () => openQuiz(deck, "今日一關", shuffle([...round.fresh, ...round.due]), onDone, {
    size: round.fresh.length + round.due.length,
    before(r) { for (const w of round.fresh) (r.words[w.key] ||= { right: 0, wrong: 0, streak: 0, review: false }).intro = dayStr(); },
    after() { const t = loadToday(); t.days[dayStr()] = (t.days[dayStr()] || 0) + 1; saveToday(t); },
    again: () => startRound(deck, onDone),
    extra: () => listenLine(deck, [...round.fresh, ...round.due]),
  });
  if (round.fresh.length) newCards(deck, round.fresh, 0, quiz);
  else quiz();
}

/** The new words of a round, one card each; the last one leads to the quiz. */
function newCards(deck, words, i, next) {
  const el = api.el;
  const p = panel || openPanel();
  const w = words[i];
  const last = i === words.length - 1;
  p.replaceChildren(el("div", { class: "cards-card" },
    head(`今日一關・新詞 ${i + 1} / ${words.length}`, () => { if (confirm("結束這一回合？")) closePanel(); }),
    el("div", { class: "card" }, ...cardFace(w, deck), el("div", { class: "card-e" }, w.zh)),
    el("div", { class: "cards-row" },
      el("button", { class: "secondary", disabled: i === 0, onclick: () => newCards(deck, words, i - 1, next) }, "‹ 上一個"),
      el("button", { class: "primary", onclick: () => (last ? next() : newCards(deck, words, i + 1, next)) },
        last ? "小測驗 ›" : "下一個 ›")),
    examples(deck, w, true)));                     // a song opens in a new tab, so the round goes on here
  p.scrollTop = 0;
  if (api.autoSay && api.speakJa) api.speakJa(kanaOf(w));
  listenKeys((ev) => {
    if (ev.key === "ArrowRight" || ev.key === "Enter") (last ? next() : newCards(deck, words, i + 1, next));
    else if (ev.key === "ArrowLeft" && i > 0) newCards(deck, words, i - 1, next);
  });
}

/** A line of the target songs with the most of these words (then the fewest other unknown words) to end on. */
function listenLine(deck, words) {
  const el = api.el;
  const { docs } = targetOf(deck, loadToday());
  const want = new Set(words.map((w) => deck.index.get(w)));
  let best = null;
  for (const doc of deck.ds.docs) {
    if (docs.size && !docs.has(doc.id)) continue;
    doc.lines.forEach((l, i) => {
      const ids = new Set(l.seg.map((s) => s[2]).filter((x) => x !== null && x !== undefined));
      const hit = [...ids].filter((x) => want.has(x));
      if (!hit.length || l.start === null || l.start === undefined) return;
      const other = [...ids].filter((x) => !want.has(x) && !deck.ds.words[x]?.grammar && !api.isKnown(deck.ds.words[x])).length;
      const score = hit.length * 10 - other;
      if (!best || score > best.score) best = { doc, i, wi: hit[0], score };
    });
  }
  if (!best) return null;
  const ex = api.exampleLine(deck.dsId, deck.ds, best.doc, best.i, best.wi);
  ex.querySelector(".example-song").addEventListener("click", () => closePanel());
  return el("div", { class: "card-examples" }, el("h3", {}, "最後聽一句（點歌名會從這句開始播）"), ex);
}

/** 設定: which songs the new words come from, the date to be ready by, and rounds a day. */
function openTargets(deck, onDone) {
  const el = api.el;
  const today = loadToday();
  const cur = today.targets[deck.dsId] || { docs: [] };
  const picked = new Set(cur.docs);
  const boxes = deck.ds.docs.map((d) => {
    const c = el("input", { type: "checkbox", checked: picked.has(d.id) });
    c.addEventListener("change", () => (c.checked ? picked.add(d.id) : picked.delete(d.id)));
    return { c, d };
  });
  const date = el("input", { type: "date", class: "today-date", value: cur.date || "" });
  const goal = el("input", { type: "number", class: "auto-sec", min: "1", max: "20", value: String(today.goal) });
  const setAll = (on) => boxes.forEach(({ c, d }) => { c.checked = on; if (on) picked.add(d.id); else picked.delete(d.id); });
  const p = openPanel();
  p.replaceChildren(el("div", { class: "cards-card" },
    head("今日一關：設定", () => { closePanel(); onDone(); }),
    el("p", { class: "hint" }, "新詞只從勾選的歌裡挑（依學習順序）；都不勾就是全部歌曲。複習的詞不限歌曲。"),
    el("div", { class: "cards-row" },
      el("button", { class: "chip small-chip", onclick: () => setAll(true) }, "全選"),
      el("button", { class: "chip small-chip", onclick: () => setAll(false) }, "全不選")),
    el("div", { class: "today-songs" }, boxes.map(({ c, d }) => el("label", { class: "today-song" }, c, d.title))),
    el("label", { class: "auto-label" }, "目標日期（例如演唱會，可不填）", date),
    el("label", { class: "auto-label" }, "每天", goal, "回合"),
    el("button", { class: "primary", onclick: () => {
      const t = loadToday();
      t.targets[deck.dsId] = { docs: [...picked], ...(date.value ? { date: date.value } : {}) };
      const g = Math.round(Number(goal.value));
      if (g >= 1 && g <= 20) t.goal = g;
      saveToday(t);
      closePanel();
      onDone();
    } }, "儲存")));
}

function pickFrequent(deck) {
  const notKnown = deck.words.filter((w) => !api.isKnown(w));
  return shuffle((notKnown.length >= QUIZ_SIZE ? notKnown : deck.words).slice(0, FREQ_POOL));
}

// ---------- full screen panel ----------

let panel = null;
const auto = { on: false, timer: null };     // 自動播放 in the card browser: the next card every few seconds
function openPanel() {
  closePanel();
  panel = api.el("div", { class: "cards-panel", role: "dialog", "aria-modal": "true" });
  document.body.append(panel);
  document.body.classList.add("cards-open");
  return panel;
}
function closePanel() {
  clearTimeout(auto.timer);
  auto.on = false;
  panel?.remove();
  panel = null;
  document.body.classList.remove("cards-open");
  document.removeEventListener("keydown", onKey);
}
let onKey = () => {};
function listenKeys(fn) {
  document.removeEventListener("keydown", onKey);
  onKey = (ev) => { if (!ev.ctrlKey && !ev.metaKey && !ev.altKey) fn(ev); };
  document.addEventListener("keydown", onKey);
}

function head(title, onClose) {
  const el = api.el;
  return el("div", { class: "cards-head" }, el("h2", {}, title),
    el("button", { class: "icon-btn", "aria-label": "關閉", onclick: onClose }, "✕"));
}

/** Lines a–d of a card (kanji, kana, romaji, 🔊 and ⚑ 有錯); e (Chinese) is added by the caller. `flag` false: no
 * ⚑ (a quiz question: the report form shows the meaning, so it comes after answering). */
function cardFace(w, deck, flag = true) {
  const el = api.el;
  return [
    el("div", { class: "card-jp card-a" }, hasKanji(w) ? w.lemma : ""),
    el("div", { class: "card-jp card-b" }, kanaOf(w)),
    el("div", { class: "card-c" }, w.romaji || ""),
    el("div", { class: "card-tools" },
      el("button", { class: "card-d", "aria-label": "唸出來", onclick: () => (api.speakJa ? api.speakJa(kanaOf(w))
        : api.toast("網頁的程式還沒更新完：請重新整理網頁")) }, "🔊"),
      flag ? flagButton(w, deck) : null),
  ];
}

/** ⚑ 有錯 / ⚑ 已回報; in a quiz (`choices`: the other choices of the question) ⚑ 這題有問題. */
function flagButton(w, deck, choices = null) {
  const el = api.el;
  const idle = choices ? "⚑ 這題有問題" : "⚑ 有錯";
  const b = el("button", { class: "card-flag", "aria-label": choices ? "回報這題有問題" : "回報這張卡有錯" });
  const mark = () => {
    const on = !!loadFlags()[w.key];
    b.textContent = on ? "⚑ 已回報" : idle;
    b.classList.toggle("on", on);
  };
  b.addEventListener("click", () => openFlag(w, deck, mark, choices));
  mark();
  return b;
}

// ---------- ⚑ 有錯: reports on cards, kept on this device until exported ----------

const FLAGS = "vm.cards.flags";
const PROBLEMS = [["meaning", "意思不對"], ["reading", "讀音不對"], ["split", "不是一個詞（切錯了）"], ["other", "其他"]];
const CLOSE = "close";                          // 選項太接近: kept as the pairs, and never asked together again

/** {word key: {lemma, reading, upos, zh, problems: [...], close: [{key, lemma, zh}], note, example, at}} */
function loadFlags() {
  try {
    const f = JSON.parse(localStorage.getItem(FLAGS) || "{}");
    return f && typeof f === "object" ? f : {};
  } catch {
    return {};
  }
}
function saveFlags(f) {
  try { localStorage.setItem(FLAGS, JSON.stringify(f)); } catch { /* private mode */ }
}

/** What is wrong with this card, over whatever is open. In a quiz (`choices`: the other choices) also which
 * choices mean too nearly the same as the answer. */
function openFlag(w, deck, onSaved, choices = null) {
  const el = api.el;
  const cur = loadFlags()[w.key];
  const close = (choices || []).map((x) => {
    const c = el("input", { type: "checkbox", checked: !!cur?.close?.some((y) => y.key === x.key) });
    return { x, label: el("label", { class: "flag-option" }, c, `${meaning(x)}（${x.lemma}）`), c };
  });
  const checks = PROBLEMS.map(([k, label]) => {
    const c = el("input", { type: "checkbox", value: k, checked: !!cur?.problems?.includes(k) });
    return el("label", { class: "flag-option" }, c, label);
  });
  const note = el("textarea", { class: "flag-note", rows: "3",
    placeholder: "正確的應該是…（可不填，例如正確的意思或讀音）" });
  note.value = cur?.note || "";
  const shut = () => box.remove();
  const save = () => {
    const near = close.filter((o) => o.c.checked).map(({ x }) => ({ key: x.key, lemma: x.lemma, zh: x.zh || "" }));
    const problems = [...(near.length ? [CLOSE] : []),
      ...checks.map((l) => l.querySelector("input")).filter((c) => c.checked).map((c) => c.value)];
    if (!problems.length && !note.value.trim()) return api.toast("勾選哪裡不對，或寫下正確的內容");
    const { list } = deck ? deck.examples(w) : { list: [] };
    const ex = list[0] ? list[0].doc.lines[list[0].i].seg.map((sg) => sg[0]).join("") : "";
    const f = loadFlags();
    f[w.key] = { lemma: w.lemma, reading: w.reading || "", upos: w.upos || "", zh: w.zh || "", problems,
      ...(near.length ? { close: near } : {}), note: note.value.trim(), example: ex, at: new Date().toISOString() };
    saveFlags(f);
    shut();
    onSaved();
    api.toast(near.length ? "已記下：這幾個選項以後不會和這個詞一起出現" : "已記下，到「單字卡」分頁可以匯出所有回報");
  };
  const box = el("div", { class: "cards-peek", onclick: (ev) => { if (ev.target === box) shut(); } },
    el("div", { class: "card flag-card" },
      el("h3", {}, `${choices ? "這題" : "這張卡"}哪裡有錯？　${w.lemma}${hasKanji(w) ? `（${kanaOf(w)}）` : ""}`),
      el("div", { class: "hint" }, `目前的意思：${w.zh || "（沒有）"}`),
      close.length ? el("div", { class: "flag-group" }, "選項太接近（和正確答案幾乎一樣的意思）：") : null,
      ...close.map((o) => o.label),
      close.length ? el("div", { class: "flag-group" }, "這個詞本身：") : null,
      ...checks, note,
      el("div", { class: "cards-row" },
        cur ? el("button", { class: "secondary danger-text", onclick: () => {
          const f = loadFlags();
          delete f[w.key];
          saveFlags(f);
          shut();
          onSaved();
        } }, "取消回報") : null,
        el("button", { class: "secondary", onclick: shut }, "關閉"),
        el("button", { class: "primary", onclick: save }, "儲存"))));
  (panel || document.body).append(box);
}

/** The reports as a TSV: the columns of the gloss table (gloss left for the corrected meaning), then context. */
function flagsTsv(flags) {
  const clean = (x) => String(x || "").replace(/[\t\r\n]+/g, " ").trim();
  const rows = [["lemma", "reading", "gloss", "origin", "pos", "short", "problem", "note", "current_gloss", "example"]];
  for (const f of Object.values(flags)) {
    const near = (f.close || []).map((c) => `${c.lemma}=${c.zh}`).join(" / ");
    const note = [near ? `太接近：${near}` : "", f.note].filter(Boolean).join("；");
    rows.push([f.lemma, f.reading, "", "user", "", "", f.problems.join(","), note, f.zh, f.example].map(clean));
  }
  return rows.map((r) => r.join("\t")).join("\n") + "\n";
}

/** The 單字卡 tab's list of reports, with 匯出 and 全部清除. */
function flagsBlock(onChange) {
  const el = api.el;
  const flags = loadFlags();
  const list = Object.values(flags).sort((a, b) => (a.at < b.at ? 1 : -1));
  if (!list.length) return null;
  const label = { ...Object.fromEntries(PROBLEMS), [CLOSE]: "選項太接近" };
  return el("section", { class: "cards-block" },
    el("h3", {}, `回報有錯的卡片（${list.length} 張）`),
    el("ul", { class: "flag-list" }, list.map((f) => el("li", {},
      el("b", {}, f.lemma), f.reading && f.reading !== f.lemma ? `（${f.reading}）` : "",
      `　${f.problems.map((k) => label[k] || k).join("、")}`,
      f.close?.length ? `（${f.close.map((c) => c.lemma).join("、")}）` : "", f.note ? `：${f.note}` : ""))),
    el("p", { class: "hint" }, "匯出成 TSV，在電腦上修正（見入門教學「修正單字卡」）。"),
    el("div", { class: "cards-row" },
      el("button", { class: "secondary", onclick: () => {
        const d = new Date().toISOString().slice(0, 10);
        if (api.download) api.download(`card-reports-${d}.tsv`, flagsTsv(loadFlags()));
        else api.toast("網頁的程式還沒更新完：請重新整理網頁");
      } }, "匯出（TSV）"),
      el("button", { class: "secondary danger-text", onclick: () => {
        if (!confirm(`清除這 ${list.length} 筆回報？（先匯出再清除）`)) return;
        saveFlags({});
        onChange();
      } }, "全部清除")));
}

/** "同字首 / 同字尾" buttons; the list opens below them and each word in it opens its card. */
function related(deck, w, open) {
  const el = api.el;
  const list = el("div", { class: "card-related" });
  const show = (label, words) => {
    list.replaceChildren(words.length
      ? el("div", { class: "cards-row wrap" }, words.map((x) => el("button", { class: "chip small-chip",
        onclick: () => open(x) }, `${x.lemma}${hasKanji(x) ? `（${kanaOf(x)}）` : ""}`)))
      : el("p", { class: "hint" }, `沒有${label}的詞`));
  };
  const head = deck.sameHead(w), tail = deck.sameTail(w);
  return el("div", {},
    el("div", { class: "cards-row" },
      el("button", { class: "chip small-chip", onclick: () => show("同字首", head) }, `同字首（${head.length}）`),
      el("button", { class: "chip small-chip", onclick: () => show("同字尾", tail) }, `同字尾（${tail.length}）`)),
    list);
}

const EXAMPLES = 3;

/** The lyric lines a word appears in (EXAMPLES first, the rest on request); a line opens its song there.
 * `newTab` (in a quiz): the song opens in a new tab and repeats that line, so the quiz goes on here. */
function examples(deck, w, newTab = false) {
  const el = api.el;
  const { wi, list } = deck.examples(w);
  if (!list.length) return null;
  const box = el("div", { class: "card-examples" });
  const show = (n) => {
    box.replaceChildren(...[el("h3", {}, `歌詞裡的例句（${list.length} 句）`),
      newTab ? el("p", { class: "hint" }, "點歌名在新分頁重複播放那句，測驗不會中斷") : null,
      ...list.slice(0, n).map(({ doc, i }) => {
        const ex = api.exampleLine(deck.dsId, deck.ds, doc, i, wi);
        const a = ex.querySelector(".example-song");
        if (newTab) {
          a.href += "&loop=1";
          a.target = "_blank";
          a.rel = "noopener";
          a.textContent = a.textContent.replace(/▶$/, "🔁");
        } else a.addEventListener("click", () => closePanel());
        return ex;
      }),
      n < list.length ? el("button", { class: "link-btn", onclick: () => show(list.length) }, `顯示全部 ${list.length} 句`) : null]
      .filter(Boolean));                               // replaceChildren would write a null as the text "null"
  };
  show(EXAMPLES);
  return box;
}

// ---------- 1. cards ----------

function openBrowser(deck, words, i, back = [], say = false) {
  const el = api.el;
  const p = panel || openPanel();
  const w = words[i];
  clearTimeout(auto.timer);
  const go = (j) => openBrowser(deck, words, (j + words.length) % words.length, back, auto.on && api.autoSay);
  const open = (x) => { auto.on = false; openBrowser(deck, [x], 0, [...back, { words, i }]); };
  // an app from before 自動播放 has no autoRow: the cards still work, without it
  const autoRow = words.length > 1 && api.autoRow
    ? api.autoRow(auto.on, () => { auto.on = !auto.on; openBrowser(deck, words, i, back, auto.on && api.autoSay); },
      () => openBrowser(deck, words, i, back))
    : null;
  p.replaceChildren(el("div", { class: "cards-card" },
    head(`單字卡 ${words.length > 1 ? `${i + 1} / ${words.length}` : ""}`, closePanel),
    back.length ? el("button", { class: "link-btn", onclick: () => {
      const prev = back[back.length - 1];
      openBrowser(deck, prev.words, prev.i, back.slice(0, -1));
    } }, "← 回上一張") : null,
    el("div", { class: "card" }, ...cardFace(w, deck), el("div", { class: "card-e" }, w.zh)),
    related(deck, w, open),
    words.length > 1 ? el("div", { class: "cards-row" },
      el("button", { class: "secondary", onclick: () => go(i - 1) }, "‹ 上一張"),
      el("button", { class: "primary", onclick: () => go(i + 1) }, "下一張 ›")) : null,
    autoRow,
    examples(deck, w)));
  p.scrollTop = 0;
  if (say && api.speakJa) api.speakJa(kanaOf(w));
  if (auto.on && words.length > 1) auto.timer = setTimeout(() => { if (panel === p) go(i + 1); }, api.autoSec * 1000);
  listenKeys((ev) => {
    if (ev.key === "ArrowRight" && words.length > 1) go(i + 1);
    else if (ev.key === "ArrowLeft" && words.length > 1) go(i - 1);
    else if (ev.key === "Escape") closePanel();
  });
}

// ---------- 2. quiz ----------

/** A meaning without punctuation, ellipses and brackets, for telling whether two choices say the same thing. */
const core = (s) => (s || "").replace(/[\s…・、，,。．.!！?？~〜「」『』（）()［］\[\]\-—–;；:：/]/g, "");

/** All senses of a meaning ("見面、遇見；碰到" -> 見面, 遇見, 碰到), without brackets and punctuation. */
const senses = (zh) => (zh || "").replace(/（[^）]*）|\([^)]*\)/g, "").split(/[；;、，,/]/).map(core).filter(Boolean);

/** Characters that say little about a meaning: shared ones do not make two meanings close. */
const FILLER = new Set("的了地得著是有在個們一這那");

/** Whether two meanings are too close to be told apart in a quiz: a sense in common or inside the other's (想 /
 * 想起), senses sharing a character that carries meaning when one is short (時間 / 時候, 相遇 / 遇見, 懷抱 / 緊緊擁抱),
 * or longer ones sharing most of their characters. */
function tooClose(a, b) {
  const chars = (s) => [...s].filter((c) => !FILLER.has(c));
  for (const p of senses(a.zh)) for (const q of senses(b.zh)) {
    if (p.includes(q) || q.includes(p)) return true;
    const cp = chars(p), cq = chars(q);
    const both = cp.filter((c) => cq.includes(c)).length;
    if (!both) continue;
    if (Math.min(cp.length, cq.length) <= 2 || Math.max(cp.length, cq.length) <= 3) return true;   // 懷抱 / 緊緊擁抱
    if (both / new Set([...cp, ...cq]).size >= 0.5) return true;
  }
  return false;
}

/** Four wrong meanings: words with the same first / last part first (4 drawn at random when there are more),
 * then words of the same part of speech, then any. Left out, so that only one choice is right: the same word
 * written the same way (あの as 那個… and as 嗯 are two entries), a homophone of a kana-only answer, a meaning that
 * contains or is contained in another choice's or appears in the answer's full meaning, meanings too close to
 * another choice's (tooClose), and pairs you reported as 選項太接近 (⚑ 這題有問題). */
function distractors(deck, w) {
  const full = core(w.zh);
  const seen = [core(meaning(w))];
  const out = [];
  const flags = loadFlags();
  const reported = (a, b) => !!flags[a.key]?.close?.some((c) => c.key === b.key);
  const clash = (x, m) => full.includes(m) || seen.some((s) => s.includes(m) || m.includes(s))
    || [w, ...out].some((y) => tooClose(x, y) || reported(y, x) || reported(x, y));
  const take = (cands) => {
    for (const x of shuffle(cands)) {
      if (out.length >= CHOICES - 1) return;
      const m = core(meaning(x));
      if (x === w || !m || x.lemma === w.lemma || (!hasKanji(w) && kanaOf(x) === kanaOf(w)) || clash(x, m)) continue;
      seen.push(m);
      out.push(x);
    }
  };
  take([...new Set([...deck.sameHead(w), ...deck.sameTail(w)])]);
  take(deck.words.filter((x) => x.upos && x.upos === w.upos));
  take(deck.words);
  return out;
}

/** opts (今日一關): size, before(rec) / after() around recording, again() for the next round, extra() below the
 * result. */
function openQuiz(deck, mode, pool, onDone, opts = {}) {
  const questions = pool.slice(0, opts.size || QUIZ_SIZE);
  if (!questions.length) return api.toast("沒有可以考的詞");
  const answers = [];
  openPanel();
  const ask = (n) => {
    const el = api.el;
    const w = questions[n];
    const choices = shuffle([w, ...distractors(deck, w)]);
    let done = false;
    const e = el("div", { class: "card-e quiz-hidden" }, "？");
    const buttons = choices.map((x, k) => el("button", { class: "quiz-choice", onclick: () => answer(k) },
      el("span", { class: "quiz-num" }, String(k + 1)), meaning(x)));
    const next = el("button", { class: "primary", hidden: true, onclick: () => advance() },
      n + 1 < questions.length ? "下一題 ›" : "看結果");
    const after = el("div", {});
    const answer = (k) => {
      if (done) return;
      done = true;
      const right = choices[k] === w;
      answers.push({ w, right });
      buttons.forEach((b, j) => {
        b.disabled = true;
        if (choices[j] === w) b.classList.add("right");
        else if (j === k) b.classList.add("wrong");
      });
      e.textContent = w.zh;
      e.classList.remove("quiz-hidden");
      after.replaceChildren(el("div", { class: "quiz-flag" }, flagButton(w, deck, choices.filter((x) => x !== w))),
        related(deck, w, (x) => openPeek(deck, x)) || "", examples(deck, w, true) || "");
      next.hidden = false;
      next.focus();
    };
    const advance = () => (n + 1 < questions.length ? ask(n + 1) : finish());
    panel.replaceChildren(el("div", { class: "cards-card" },
      head(`${mode}　${n + 1} / ${questions.length}`, () => { if (confirm("結束這次測驗？這次的結果不會記錄。")) closePanel(); }),
      el("div", { class: "card" }, ...cardFace(w, deck, false), e),
      el("div", { class: "quiz-choices" }, buttons), next, after));
    listenKeys((ev) => {
      if (!done && /^[1-5]$/.test(ev.key) && Number(ev.key) <= choices.length) answer(Number(ev.key) - 1);
      else if (done && ev.key === "Enter") { ev.preventDefault(); advance(); }
    });
  };
  const finish = () => {
    const el = api.el;
    const rec = load();
    opts.before?.(rec);
    for (const a of answers) record(rec, a.w, a.right);
    const ok = answers.filter((a) => a.right).length;
    rec.tests.push({ at: new Date().toISOString(), mode, n: answers.length, ok });
    save(rec);
    opts.after?.();
    const wrong = answers.filter((a) => !a.right);
    panel.replaceChildren(el("div", { class: "cards-card" },
      head("測驗結果", () => { closePanel(); onDone(); }),
      el("p", { class: "quiz-score" }, `${ok} / ${answers.length}（${Math.round(ok / answers.length * 100)}%）`),
      wrong.length ? el("div", {}, el("h3", {}, opts.again ? "答錯的詞（明天再複習）" : "答錯的詞（已加進答錯複習）"),
        el("ul", { class: "quiz-wrong" }, wrong.map(({ w }) => el("li", {},
          el("b", {}, w.lemma), hasKanji(w) ? `（${kanaOf(w)}）` : "", `　${w.zh}`))))
        : el("p", {}, "全部答對！"),
      opts.extra?.() || null,
      opts.again
        ? el("div", { class: "cards-row" },
          el("button", { class: "secondary", onclick: () => { closePanel(); onDone(); } }, "完成"),
          el("button", { class: "primary", onclick: () => opts.again() }, "再一回合"))
        : el("div", { class: "cards-row" },
          el("button", { class: "secondary", onclick: () => { closePanel(); onDone(); } }, "回到單字卡"),
          el("button", { class: "primary", onclick: () => openQuiz(deck, mode, shuffle(pool), onDone) }, "再考一次"))));
    listenKeys((ev) => { if (ev.key === "Escape") { closePanel(); onDone(); } });
  };
  ask(0);
}

/** A related word's card over the quiz, without leaving the question. */
function openPeek(deck, w) {
  const el = api.el;
  const box = el("div", { class: "cards-peek", onclick: (ev) => { if (ev.target === box) box.remove(); } },
    el("div", { class: "card" }, ...cardFace(w, deck), el("div", { class: "card-e" }, w.zh),
      el("button", { class: "secondary", onclick: () => box.remove() }, "關閉")));
  panel.append(box);
}

function ensureCss() {
  if (document.querySelector("link[data-cards-css]")) return;
  document.head.append(api.el("link", { rel: "stylesheet", href: new URL("cards.css", import.meta.url).href,
    "data-cards-css": "" }));
}
