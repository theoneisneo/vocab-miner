/* Language pack: Japanese. What the app needs to know about the writing system, used by the 文字表 tab (chart
 * and cards). The layout is the one of scripts/kana_chart.py: a plain kana and its dakuon / handakuon share a
 * cell (が with か, ば and ぱ with は); contracted sounds (きゃ) follow in a table of their own, voiced ones (ぎゃ) in
 * the cell of the plain one. A new language gets a file like this one (see README.md) and an entry in LANG_PACKS
 * in app.js.
 */

const PLAIN = [["あ行", "あいうえお", "a i u e o"], ["か行", "かきくけこ", "ka ki ku ke ko"],
  ["さ行", "さしすせそ", "sa shi su se so"], ["た行", "たちつてと", "ta chi tsu te to"],
  ["な行", "なにぬねの", "na ni nu ne no"], ["は行", "はひふへほ", "ha hi fu he ho"],
  ["ま行", "まみむめも", "ma mi mu me mo"], ["や行", "や ゆ よ", "ya - yu - yo"],
  ["ら行", "らりるれろ", "ra ri ru re ro"], ["わ行", "わ   を", "wa - - - wo"], ["ん", "ん    ", "n - - - -"]];
const VOICED = [["かきくけこ", "がぎぐげご", "ga gi gu ge go"], ["さしすせそ", "ざじずぜぞ", "za ji zu ze zo"],
  ["たちつてと", "だぢづでど", "da ji(di) zu(du) de do"], ["はひふへほ", "ばびぶべぼ", "ba bi bu be bo"],
  ["はひふへほ", "ぱぴぷぺぽ", "pa pi pu pe po"]];
const YOON = [["き", "ky", "ki", [["ぎ", "gy"]]], ["し", "sh", "shi", [["じ", "j"]]], ["ち", "ch", "chi", []],
  ["に", "ny", "ni", []], ["ひ", "hy", "hi", [["び", "by"], ["ぴ", "py"]]], ["み", "my", "mi", []], ["り", "ry", "ri", []]];
const YOON_TAIL = { "ゃ": "a", "ゅ": "u", "ょ": "o" };
const YOON_HEAD = new Set("きしちにひみりぎじぢびぴ");
const FOREIGN_TAIL = new Set("ぁぃぅぇぉ");
const SMALL = new Set("ぁぃぅぇぉっゃゅょゎゕゖ");

const toHira = (ch) => { const c = ch.codePointAt(0); return c >= 0x30a1 && c <= 0x30f6 ? String.fromCodePoint(c - 0x60) : ch; };
const toKata = (s) => [...s].map((ch) => { const c = ch.codePointAt(0); return c >= 0x3041 && c <= 0x3096 ? String.fromCodePoint(c + 0x60) : ch; }).join("");

function tables() {
  const variants = new Map();
  for (const [plain, voiced, roma] of VOICED) {
    const r = roma.split(" ");
    [...plain].forEach((k, c) => variants.set(k, [...(variants.get(k) || []), [voiced[c], r[c]]]));
  }
  const plain = PLAIN.map(([label, kana, roma]) => {
    const r = roma.split(" ");
    return [label, [...kana].map((k, c) => (k === " " ? null : [[k, r[c]], ...(variants.get(k) || [])]))];
  });
  const yoon = YOON.map(([head, ro, label, voiced]) => [[head, label], Object.entries(YOON_TAIL).map(([tail, v]) =>
    [[head + tail, ro + v], ...voiced.map(([vk, vr]) => [vk + tail, vr + v])])]);
  return [
    { cols: ["あ段", "い段", "う段", "え段", "お段"], rows: plain },
    { title: "拗音", note: "い段的音＋小字 ゃ ゅ ょ", cols: ["ゃ ya", "ゅ yu", "ょ yo"], rows: yoon },
  ];
}

export const pack = {
  lang: "ja",
  voice: "ja-JP",
  voiceName: "日文",
  chartName: "五十音",
  cardsName: "五十音卡",
  unitName: "音",
  howCounted: "平假名、片假名合併；拗音「きゃ」算一個音",
  tables: tables(),
  /** Kinds of units, in the order of the summary labels. */
  kinds: [["plain", "清音"], ["voiced", "濁音"], ["sokuon", "促音 っ"], ["yoon", "拗音"], ["long", "長音 ー"],
    ["semi", "半濁音"], ["foreign", "外來音（ファ、ティ…）"], ["other", "其他小字"]],

  /** The sounds of a reading, in hiragana: single kana, contracted pairs (きゃ), foreign pairs (ふぁ), っ and ー.
   * Anything that is not kana is left out. */
  units(reading) {
    const hs = [...reading].map(toHira), out = [];
    for (let i = 0; i < hs.length; i++) {
      const c = hs[i], next = hs[i + 1] || "";
      if (c === "ー") out.push(c);
      else if (c >= "ぁ" && c <= "ゖ") {
        if (!SMALL.has(c) && (next in YOON_TAIL || FOREIGN_TAIL.has(next))) { out.push(c + next); i++; }
        else out.push(c);
      }
    }
    return out;
  },

  kind(s) {
    if (s === "ー") return "long";
    if (s === "っ") return "sokuon";
    if (s.length === 2) return s[1] in YOON_TAIL && YOON_HEAD.has(s[0]) ? "yoon" : "foreign";
    if (SMALL.has(s)) return "other";
    const base = s.normalize("NFD");
    return base.includes("゙") ? "voiced" : base.includes("゚") ? "semi" : "plain";
  },

  /** The same unit in the other script, shown small beside it. */
  alt: toKata,

  /** Text for the voice: katakana, each unit a sentence of its own ("カ。ガ。"), so は / へ are not read as the
   * particles wa / e and a lone kana is not said clipped. */
  speech: (units) => units.map((u) => `${toKata(u)}。`).join(""),
  speechRate: 0.7,
};
