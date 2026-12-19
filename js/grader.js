/*
 * grader.js — 1:1 port of the grading rules in amro01/anki-vocab-grader's
 * process_deck.py (word cleaning, Longman OCR parsing, lemmatization,
 * 1600/3500 parsing, tags and the exact gray/red hint HTML).
 *
 * The only intentional change is the data source: plain text fetched from
 * wordlists/ instead of local files read by Python.
 */

// ---------------------------------------------------------------------------
// Configuration (same defaults as process_deck.py)
// ---------------------------------------------------------------------------

export const DEFAULT_LONGMAN_TARGETS = ["S1", "W1"];

export const CORE_TAG = "lm3k_core";
export const OLD_CORE_TAG = "lm3kw1";
export const ZK_TAG = "zk16k";
export const GK_TAG = "gk35k";
export const MANAGED_TAGS = new Set([CORE_TAG, OLD_CORE_TAG, ZK_TAG, GK_TAG]);

export const LEVEL_ORDER = ["S1", "S2", "S3", "W1", "W2", "W3"];

export const GRAY_HINT_TEMPLATE =
  '<div style="color: #888888; font-size: 0.9em; margin-bottom: 4px;">' +
  "Longman Core ({levels})</div>";

export const RED_HINT =
  '<div style="color: red; font-weight: bold; margin-bottom: 8px;">' +
  "中小学1600词（必须掌握听说读写）</div>";

export const OLD_HINT_MARK = "LongMan 3000 W1";

// ---------------------------------------------------------------------------
// Longman OCR entry parsing
// ---------------------------------------------------------------------------

const POS_WORDS = new Set([
  "n", "v", "vt", "vi", "adj", "odj", "adv", "prep", "pron", "pran", "pra",
  "conj", "con]", "con/", "conl", "cony", "det",
  "determiner", "determiners", "predeterminer", "predeterminers",
  "interjection", "interjections", "modal", "mode", "mode/", "mode|",
  "moda/", "moda|", "auxiliary", "indefinite", "ad", "ad]", "ad/", "ad}", "ad|",
  "int", "ir", "article", "articles", "number", "definite",
]);

const HEAD_POS_COLLISIONS = new Set(["article", "articles", "number"]);

const POS_ATOM = String.raw`(?:n|v|vt|vi|adj|odj|ad(?:j|[\]/}|])?|adv|prep|pron|pra[n]?|con(?:j|y|[/\]])|determiners?|predeterminers?|interjections?|mode(?:l|[/|])?|moda(?:l|[/|])|auxiliary|indefinite|definite|articles?|number|ir)`;
const MARK_ATOM = String.raw`(?:(?:[SW]|VV)[1-3lLI!|])`;
const OCR_V_ATOM = String.raw`(?:[il1]?[/\\!|]+)`;
const TAIL_ATOM = `(?:${POS_ATOM}|${MARK_ATOM}|${OCR_V_ATOM})`;
const TAIL_RE = new RegExp(
  String.raw`^[\s,.;:]*` + TAIL_ATOM + String.raw`(?:[\s,.;:]*` + TAIL_ATOM + String.raw`)*[\s,.;:]*$`,
  "i",
);
const MARK_RE = new RegExp(MARK_ATOM, "i");
const MARK_FULL_RE = new RegExp("^" + MARK_ATOM + "$", "i");
const MARK_START_RE = new RegExp("^" + MARK_ATOM, "i");
const MULTI_POS_RE =
  /(?:adj|odj|adv|prep|pron|conj|det|determiners?|predeterminers?|interjections?|mode(?:l|[\/|])?|moda(?:l|[\/|])|auxiliary|indefinite|definite)/i;
const TRAILING_POS = new Set([
  "n", "v", "vt", "vi", "adj", "adv", "prep", "pron", "conj",
  "modal", "a", "ad", "art", "num", "int", "aux",
]);

function stripChars(text, chars) {
  let start = 0;
  let end = text.length;
  while (start < end && chars.includes(text[start])) start += 1;
  while (end > start && chars.includes(text[end - 1])) end -= 1;
  return text.slice(start, end);
}

/** Same as Python's token.strip(",.;:"). */
function stripTailPunct(token) {
  return stripChars(token, " .,;:");
}

function isTailToken(token) {
  const stripped = stripTailPunct(token);
  if (!stripped) return true;
  const low = stripped.toLowerCase();
  if (POS_WORDS.has(low) || MARK_FULL_RE.test(stripped)) return true;
  // OCR often yields deferm/ner, ad], mode/ and similar non-words.
  if (/[\/\\\]\}|]/.test(stripped)) return true;
  // nSI / vSI / S1W1: pure letters that still carry a frequency marker.
  if (/^[A-Za-z]+$/.test(stripped)) {
    return MARK_RE.test(stripped) && TAIL_RE.test(stripped);
  }
  return TAIL_RE.test(token);
}

/**
 * Slice acidnW3 between the headword and its POS/frequency tail.
 * Search from the right so leadvS1 becomes lead + vS1, not le + advS1.
 */
function attachedCut(token) {
  for (let pos = token.length - 1; pos > 0; pos -= 1) {
    const head = token.slice(0, pos);
    const tail = token.slice(pos);
    if (!/^[A-Za-z][A-Za-z'\-]*$/.test(head)) continue;
    if (/[SW][1-3lLI!|]$/i.test(head)) continue; // areanSI.WI
    if (!TAIL_RE.test(tail)) continue;
    if (MARK_RE.test(tail) || /[\/\\!|]/.test(tail) || MULTI_POS_RE.test(tail)) {
      return pos;
    }
  }
  return null;
}

function cleanHeadword(text) {
  text = stripTailPunct(text.replace(/\s+/g, " "));
  if (!/^[A-Za-z][A-Za-z'\- ]*$/.test(text)) return null;
  return text.toLowerCase();
}

function splitHeadword(line) {
  const tokens = line.split(/\s+/).filter(Boolean);
  const heads = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (index === 0 && HEAD_POS_COLLISIONS.has(token.toLowerCase().replace(/[.,;:]/g, ""))) {
      // article/number are both POS and headword at the start of a line.
      heads.push(token);
      continue;
    }
    if (isTailToken(token)) {
      return [cleanHeadword(heads.join(" ")), tokens.slice(index).join(" ")];
    }
    const cut = attachedCut(token);
    if (cut !== null) {
      heads.push(token.slice(0, cut));
      let tail = token.slice(cut);
      if (index + 1 < tokens.length) tail += " " + tokens.slice(index + 1).join(" ");
      return [cleanHeadword(heads.join(" ")), tail];
    }
    heads.push(token);
  }
  return [null, ""];
}

function stripAbsorbedPos(headword, tail) {
  // "earn SI, Wl" is really "ear n S1, W1": n was OCR-joined to the word.
  if (headword && tail && headword.length >= 3 && "nv".includes(headword.slice(-1))) {
    if (MARK_START_RE.test(tail.replace(/^\s+/, ""))) return headword.slice(0, -1);
  }
  return headword;
}

function normalizeFrequencyOcr(text) {
  return text.replace(/\bVV(?=[1-3])/gi, "W");
}

const LEVEL_RE = /([SW])([1-3lLI!|])(?![A-Za-z0-9])/g;

function extractLevels(text) {
  const levels = new Set();
  const normalized = normalizeFrequencyOcr(text);
  for (const match of normalized.matchAll(LEVEL_RE)) {
    const marker = match[1].toUpperCase();
    const digitChar = match[2];
    const digit = "1lLI!|".includes(digitChar) ? "1" : digitChar;
    levels.add(marker + digit);
  }
  return levels;
}

/** State machine over the djvu OCR text, same as _parse_longman_entries. */
export function parseLongmanEntries(text) {
  const entries = [];
  let current = null;
  let buffer = [];
  let started = false;

  const flush = () => {
    if (current !== null) entries.push([current, buffer.join(" ")]);
    current = null;
    buffer = [];
  };

  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || /^\d+$/.test(line) || line.toUpperCase().includes("LONGMAN")) continue;

    if (!started) {
      const [head] = splitHeadword(line);
      if (head === null) continue;
      started = true;
    }

    const firstToken = line.split(/\s+/)[0];
    if (
      isTailToken(firstToken) &&
      !HEAD_POS_COLLISIONS.has(firstToken.toLowerCase().replace(/[.,;:]/g, ""))
    ) {
      if (current !== null) buffer.push(line);
      continue;
    }

    const [head, tail] = splitHeadword(line);
    if (head !== null) {
      flush();
      const cleaned = stripAbsorbedPos(head, tail);
      current = cleaned;
      buffer = [line];
    } else if (current !== null) {
      buffer.push(line);
    }
  }
  flush();
  return entries;
}

export function parseLongmanLevels(text) {
  const result = new Map();
  for (const [headword, entryText] of parseLongmanEntries(text)) {
    if (!result.has(headword)) result.set(headword, new Set());
    for (const level of extractLevels(entryText)) result.get(headword).add(level);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Lemmatization (self-contained, deliberately conservative)
// ---------------------------------------------------------------------------

const IRREGULAR_VERBS = {
  be: "am is are was were been being",
  have: "has had having",
  do: "does did done doing",
  go: "goes went gone",
  eat: "ate eaten",
  buy: "bought",
  come: "came",
  drink: "drank drunk",
  fall: "fell fallen",
  feel: "felt",
  get: "got gotten",
  hold: "held",
  learn: "learnt learned",
  lose: "lost",
  meet: "met",
  run: "ran",
  sing: "sang sung",
  see: "saw seen",
  swim: "swam swum",
  teach: "taught",
  take: "took taken",
  write: "wrote written",
  speak: "spoke spoken",
  break: "broke broken",
  choose: "chose chosen",
  drive: "drove driven",
  fly: "flew flown",
  grow: "grew grown",
  know: "knew known",
  throw: "threw thrown",
  wear: "wore worn",
  tear: "tore torn",
  ride: "rode ridden",
  rise: "rose risen",
  wake: "woke woken",
  freeze: "froze frozen",
  steal: "stole stolen",
  hide: "hid hidden",
  bite: "bit bitten",
  feed: "fed",
  lead: "led",
  flee: "fled",
  build: "built",
  send: "sent",
  spend: "spent",
  lend: "lent",
  bend: "bent",
  keep: "kept",
  sleep: "slept",
  weep: "wept",
  sweep: "swept",
  creep: "crept",
  deal: "dealt",
  mean: "meant",
  hear: "heard",
  make: "made",
  pay: "paid",
  say: "said",
  sell: "sold",
  tell: "told",
  stand: "stood",
  understand: "understood",
  find: "found",
  bind: "bound",
  wind: "wound",
  fight: "fought",
  catch: "caught",
  bring: "brought",
  think: "thought",
  seek: "sought",
  shoot: "shot",
  shine: "shone",
  win: "won",
  sit: "sat",
  leave: "left",
  light: "lit",
  burn: "burnt burned",
  dream: "dreamt dreamed",
  smell: "smelt smelled",
  spell: "spelt spelled",
  spill: "spilt spilled",
  spoil: "spoilt spoiled",
  show: "showed shown",
  shake: "shook shaken",
  sew: "sewed sewn",
  sow: "sowed sown",
  prove: "proved proven",
  strike: "struck",
  swear: "swore sworn",
  draw: "drew drawn",
  withdraw: "withdrew withdrawn",
  become: "became",
  begin: "began begun",
  forget: "forgot forgotten",
  forgive: "forgave forgiven",
  give: "gave given",
  ring: "rang rung",
  spring: "sprang sprung",
  sink: "sank sunk",
  shrink: "shrank shrunk",
  stick: "stuck",
  sting: "stung",
  stink: "stank stunk",
  swing: "swung",
  hang: "hung",
  kneel: "knelt",
  lean: "leant leaned",
  leap: "leapt leaped",
  mistake: "mistook mistaken",
  overcome: "overcame",
  speed: "sped speeded",
  spin: "spun",
  spit: "spat",
  arise: "arose arisen",
  awake: "awoke awoken",
  bear: "bore born borne",
  beat: "beaten",
  bleed: "bled",
  breed: "bred",
  cling: "clung",
  dig: "dug",
  fling: "flung",
  grind: "ground",
  lie: "lain",
  mislead: "misled",
  rebuild: "rebuilt",
  repay: "repaid",
  retell: "retold",
  rewrite: "rewrote rewritten",
  slay: "slew slain",
  slide: "slid",
  sling: "slung",
  string: "strung",
  strive: "strove striven",
  swell: "swelled swollen",
  tread: "trod trodden",
  weave: "wove woven",
  wring: "wrung",
};

const IRREGULAR_NOUNS = {
  children: ["child"],
  men: ["man"],
  women: ["woman"],
  people: ["person"],
  feet: ["foot"],
  teeth: ["tooth"],
  geese: ["goose"],
  mice: ["mouse"],
  oxen: ["ox"],
  dice: ["die"],
  lives: ["life"],
  wives: ["wife"],
  knives: ["knife"],
  leaves: ["leaf"],
  halves: ["half"],
  shelves: ["shelf"],
  wolves: ["wolf"],
  calves: ["calf"],
  elves: ["elf"],
  loaves: ["loaf"],
  scarves: ["scarf"],
  thieves: ["thief"],
  selves: ["self"],
  analyses: ["analysis"],
  bases: ["base", "basis"],
  crises: ["crisis"],
  theses: ["thesis"],
  diagnoses: ["diagnosis"],
  parentheses: ["parenthesis"],
  indices: ["index"],
  matrices: ["matrix"],
  vertices: ["vertex"],
  axes: ["axis", "axe"],
  criteria: ["criterion"],
  phenomena: ["phenomenon"],
  alumni: ["alumnus"],
  cacti: ["cactus"],
  fungi: ["fungus"],
  nuclei: ["nucleus"],
  radii: ["radius"],
  stimuli: ["stimulus"],
  syllabi: ["syllabus"],
  bacteria: ["bacterium"],
  curricula: ["curriculum"],
  data: ["datum"],
  media: ["medium"],
};

const IRREGULAR_ADJ = {
  better: ["good", "well"],
  best: ["good", "well"],
  worse: ["bad", "ill"],
  worst: ["bad", "ill"],
  more: ["much", "many"],
  most: ["much", "many"],
  less: ["little"],
  least: ["little"],
  further: ["far"],
  furthest: ["far"],
  farther: ["far"],
  farthest: ["far"],
  elder: ["old"],
  eldest: ["old"],
  bigger: ["big"], biggest: ["big"],
  smaller: ["small"], smallest: ["small"],
  happier: ["happy"], happiest: ["happy"],
  easier: ["easy"], easiest: ["easy"],
  earlier: ["early"], earliest: ["early"],
  later: ["late"], latest: ["late"],
  longer: ["long"], longest: ["long"],
  older: ["old"], oldest: ["old"],
  younger: ["young"], youngest: ["young"],
  higher: ["high"], highest: ["high"],
  lower: ["low"], lowest: ["low"],
  stronger: ["strong"], strongest: ["strong"],
  faster: ["fast"], fastest: ["fast"],
  slower: ["slow"], slowest: ["slow"],
  taller: ["tall"], tallest: ["tall"],
  shorter: ["short"], shortest: ["short"],
  hotter: ["hot"], hottest: ["hot"],
  colder: ["cold"], coldest: ["cold"],
  warmer: ["warm"], warmest: ["warm"],
  thinner: ["thin"], thinnest: ["thin"],
  fatter: ["fat"], fattest: ["fat"],
  sadder: ["sad"], saddest: ["sad"],
  nicer: ["nice"], nicest: ["nice"],
  fewer: ["few"], fewest: ["few"],
};

const CONTRACTIONS = {
  "won't": ["will"],
  "can't": ["can"],
  cannot: ["can"],
  "shan't": ["shall"],
  "ain't": ["be", "have"],
  "i'm": ["i", "be"],
  "i've": ["i", "have"],
  "i'll": ["i", "will"],
  "i'd": ["i", "would", "had"],
};

const IRREGULAR_FORMS = new Map();

function registerIrregular(form, ...lemmas) {
  if (!IRREGULAR_FORMS.has(form)) IRREGULAR_FORMS.set(form, []);
  const bucket = IRREGULAR_FORMS.get(form);
  for (const lemma of lemmas) {
    if (lemma && !bucket.includes(lemma)) bucket.push(lemma);
  }
}

for (const [base, forms] of Object.entries(IRREGULAR_VERBS)) {
  for (const form of forms.split(/\s+/)) registerIrregular(form, base);
}
for (const [form, lemmas] of Object.entries(IRREGULAR_NOUNS)) {
  registerIrregular(form, ...lemmas);
}
for (const [form, lemmas] of Object.entries(IRREGULAR_ADJ)) {
  registerIrregular(form, ...lemmas);
}

const NON_PLURAL_S = new Set(["news", "means", "series", "species", "clothes"]);
const NON_VERB_ING = new Set(["morning", "evening"]);

function regularCandidates(word) {
  const out = [];
  const add = (candidate) => {
    if (candidate && candidate !== word && !out.includes(candidate)) out.push(candidate);
  };

  if (word.length > 3 && word.endsWith("s") && !NON_PLURAL_S.has(word)) {
    if (word.endsWith("sses")) {
      add(word.slice(0, -2));
      add(word.slice(0, -1));
    } else if (word.endsWith("ies")) {
      add(word.slice(0, -1));
      add(word.slice(0, -3) + "y");
    } else if (word.endsWith("oes")) {
      add(word.slice(0, -1));
      add(word.slice(0, -2));
    } else if (word.endsWith("ses")) {
      add(word.slice(0, -1));
      add(word.slice(0, -2));
    } else if (/(xes|zes|ches|shes)$/.test(word)) {
      add(word.slice(0, -2));
      add(word.slice(0, -1));
    } else if (!/(ss|us|is|ous|ics)$/.test(word)) {
      add(word.slice(0, -1));
    }
  }

  if (word.length >= 4 && word.endsWith("ied")) {
    add(word.slice(0, -1));
    add(word.slice(0, -3) + "y");
  } else if (word.length >= 5 && word.endsWith("ed")) {
    const base = word.slice(0, -2);
    add(base + "e");
    add(base);
    if (base.length >= 3 && base[base.length - 1] === base[base.length - 2]) {
      add(base.slice(0, -1));
    }
  }

  if (word.length >= 5 && word.endsWith("ing") && !NON_VERB_ING.has(word)) {
    if (word.endsWith("ying")) add(word.slice(0, -4) + "ie");
    const base = word.slice(0, -3);
    add(base + "e");
    add(base);
    if (base.length >= 3 && base[base.length - 1] === base[base.length - 2]) {
      add(base.slice(0, -1));
    }
  }
  return out;
}

function contractionCandidates(word) {
  const out = [];
  if (Object.prototype.hasOwnProperty.call(CONTRACTIONS, word)) {
    return [...CONTRACTIONS[word]];
  }

  if (word.endsWith("n't")) {
    const base = word.slice(0, -3);
    if (base === "wo") out.push("will");
    else if (base === "ca") out.push("can");
    else if (base === "sha") out.push("shall");
    else if (base === "ai") out.push("be", "have");
    else {
      out.push(base);
      out.push(...(IRREGULAR_FORMS.get(base) || []));
    }
    return out;
  }

  if (word.endsWith("'s")) out.push(word.slice(0, -2));
  else if (word.endsWith("'re")) out.push(word.slice(0, -3));
  else if (word.endsWith("'ve")) out.push(word.slice(0, -3));
  else if (word.endsWith("'ll")) out.push(word.slice(0, -3));
  else if (word.endsWith("'d")) out.push(word.slice(0, -2), "would", "had");
  else if (word.endsWith("'m")) out.push(word.slice(0, -2), "be");
  return out;
}

/**
 * Damerau-Levenshtein distance (optimal string alignment) with an optional
 * cutoff. Returns maxDistance + 1 when the distance exceeds the cutoff.
 */
export function damerauLevenshtein(source, target, maxDistance = Infinity) {
  const a = String(source || "");
  const b = String(target || "");
  if (a === b) return 0;
  const lengthA = a.length;
  const lengthB = b.length;
  if (!lengthA) return lengthB;
  if (!lengthB) return lengthA;
  if (lengthB - lengthA > maxDistance || lengthA - lengthB > maxDistance) {
    return maxDistance + 1;
  }

  let prevPrev = null;
  let prev = Array.from({ length: lengthB + 1 }, (_, index) => index);
  for (let i = 1; i <= lengthA; i += 1) {
    const current = new Array(lengthB + 1);
    current[0] = i;
    for (let j = 1; j <= lengthB; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let value = Math.min(
        prev[j] + 1,
        current[j - 1] + 1,
        prev[j - 1] + cost,
      );
      if (
        i > 1 &&
        j > 1 &&
        a[i - 1] === b[j - 2] &&
        a[i - 2] === b[j - 1]
      ) {
        value = Math.min(value, prevPrev[j - 2] + 1);
      }
      current[j] = value;
    }
    prevPrev = prev;
    prev = current;
  }
  return prev[lengthB] > maxDistance ? maxDistance + 1 : prev[lengthB];
}

function isSpellWord(word) {
  return /^[a-z][a-z'’-]*$/.test(word);
}

/** Candidate lemmas in confidence order; phrases and hyphenated words are skipped. */
export function lemmaCandidates(word) {
  if (!word || word.includes(" ") || word.includes("-")) return [];
  word = word.toLowerCase();
  const out = [];
  const add = (candidate) => {
    candidate = String(candidate || "").toLowerCase().trim();
    if (
      candidate &&
      candidate !== word &&
      /^[a-z]+$/.test(candidate) &&
      !out.includes(candidate)
    ) {
      out.push(candidate);
    }
  };
  for (const candidate of IRREGULAR_FORMS.get(word) || []) add(candidate);
  for (const candidate of contractionCandidates(word)) add(candidate);
  if (!word.includes("'")) {
    for (const candidate of regularCandidates(word)) add(candidate);
  }
  return out;
}

function listHit(word, target) {
  if (target.has(word)) return [true, null];
  for (const lemma of lemmaCandidates(word)) {
    if (target.has(lemma)) return [true, lemma];
  }
  return [false, null];
}

function coreHit(word, levelMap, targets) {
  const exact = new Set([...(levelMap.get(word) || [])].filter((level) => targets.has(level)));
  if (exact.size) return [exact, null];
  for (const lemma of lemmaCandidates(word)) {
    const levels = new Set(
      [...(levelMap.get(lemma) || [])].filter((level) => targets.has(level)),
    );
    if (levels.size) return [levels, lemma];
  }
  return [new Set(), null];
}

// ---------------------------------------------------------------------------
// 1600 / 3500 wordlist parsing
// ---------------------------------------------------------------------------

function fallbackPrefix(line) {
  let match = line.match(/^([A-Za-z][A-Za-z'\-]*)\s*\//);
  if (match && /\/\s*(?:n|v|a|ad|adv|prep|pron|conj|vt|vi|int)\./.test(line)) {
    return match[1];
  }
  match = line.match(/^([A-Za-z][A-Za-z'\-]*)\s*[ˈˌ]/);
  if (match) return match[1];
  match = line.match(
    /^([A-Za-z][A-Za-z'\-]*)\s+(?:n|v|a|ad|adv|prep|pron|conj|vt|vi|int|num|art)\./,
  );
  if (match) return match[1];
  return null;
}

function addForms(expr, out) {
  for (let chunk of expr.split(/[=/]/)) {
    chunk = stripTailPunct(chunk.replace(/\s+/g, " "));
    if (chunk && /^[A-Za-z][A-Za-z'\- ]*$/.test(chunk)) out.push(chunk.toLowerCase());
  }
  return out;
}

function prefixVariants(prefix) {
  prefix = prefix.trim().replace(/\s+/g, " ");
  if (!prefix) return [];

  const match = prefix.match(/^([\s\S]*?)\s*[\(（]([^)）]*)[\)）]/);
  let base;
  let inside;
  if (match) {
    base = match[1].trim();
    inside = match[2].trim();
  } else {
    base = prefix;
    inside = "";
  }

  const tokens = base.split(/\s+/).filter(Boolean);
  if (tokens.length > 1 && TRAILING_POS.has(tokens[tokens.length - 1].toLowerCase().replace(/[.,]/g, ""))) {
    base = tokens.slice(0, -1).join(" ");
  }

  const forms = [];
  addForms(base, forms);

  if (/^[A-Za-z][A-Za-z'\-]*$/.test(inside) && inside.length >= 2) {
    forms.push(inside.toLowerCase());
  } else if (inside === "s") {
    for (const form of [...forms]) {
      if (!form.includes(" ")) forms.push(form + "s");
    }
  }
  return forms;
}

export function parseVocab(text) {
  const words = new Set();
  for (const raw of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    let prefix;
    if (line.includes("[")) {
      prefix = line.split("[")[0].trim();
    } else {
      if (/^[A-Z]$/.test(line)) continue; // section heading A / B / ...
      prefix = fallbackPrefix(line);
      if (!prefix) continue;
    }
    for (const word of prefixVariants(prefix)) words.add(word);
  }
  return words;
}

// ---------------------------------------------------------------------------
// Hints, tags, front-field cleaning
// ---------------------------------------------------------------------------

const HINT_STRIP_RE = new RegExp(
  "\\s*<div\\b[^>]*>\\s*(?:" +
    "Longman Core\\s*\\([^)]*\\)" +
    "|LongMan 3000 W1（必须掌握听说读写）" +
    "|中小学1600词（必须掌握听说读写）" +
    ")\\s*</div>",
  "is",
);
const GRAY_HINT_RE =
  /^<div style="color: #888888; font-size: 0\.9em; margin-bottom: 4px;">Longman Core \([^)]*\)<\/div>/;
const RED_HINT_RE = new RegExp(RED_HINT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));

export function grayHint(levels) {
  const ordered = LEVEL_ORDER.filter((level) => levels.has(level));
  return GRAY_HINT_TEMPLATE.replace("{levels}", ordered.join(", "));
}

export function stripInjectedHints(back) {
  let rest = back || "";
  let match;
  HINT_STRIP_RE.lastIndex = 0;
  while ((match = HINT_STRIP_RE.exec(rest)) && match.index === 0) {
    rest = rest.slice(match[0].length);
    HINT_STRIP_RE.lastIndex = 0;
  }
  return rest;
}

export function hintFlags(back) {
  let gray = false;
  let red = false;
  let rest = back || "";
  let match = rest.match(GRAY_HINT_RE);
  if (match) {
    gray = true;
    rest = rest.slice(match[0].length);
  }
  match = rest.match(RED_HINT_RE);
  if (match) red = true;
  return { gray, red };
}

const PY_PUNCTUATION = "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~";
const FRONT_STRIP_CHARS = PY_PUNCTUATION + "，。！？；：、（）【】“”‘’ ";

const HTML_ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
};

function decodeHtml(text) {
  if (typeof document !== "undefined" && document.createElement) {
    const area = document.createElement("textarea");
    area.innerHTML = text;
    return area.value;
  }
  return String(text)
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&([a-z]+);/gi, (entity, name) => HTML_ENTITIES[name.toLowerCase()] ?? entity);
}

export function cleanFront(field) {
  let text = String(field || "").replace(/<[^>]+>/g, "");
  text = decodeHtml(text);
  text = text.replace(/\s+/g, " ").trim();
  text = stripChars(text, FRONT_STRIP_CHARS);
  return text.toLowerCase();
}

/** Rebuild managed tags while preserving user tags, exactly like _merge_tags. */
export function mergeTags(existing, additions) {
  const tags = [];
  const seen = new Set();
  for (const tag of String(existing || "").split(/\s+/).filter(Boolean)) {
    if (MANAGED_TAGS.has(tag) || seen.has(tag)) continue;
    seen.add(tag);
    tags.push(tag);
  }
  for (const tag of additions) {
    if (!seen.has(tag)) {
      seen.add(tag);
      tags.push(tag);
    }
  }
  return tags.length ? ` ${tags.join(" ")} ` : "";
}

/** True when the sentence contains the word, its plural/past/participle form. */
export function containsTargetForm(text, word) {
  const target = String(word || "").trim().toLowerCase();
  if (!target) return false;
  if (target.includes(" ")) return String(text || "").toLowerCase().includes(target);
  const tokens = String(text || "").match(/[A-Za-z][A-Za-z'’-]*/g) || [];
  return tokens.some((token) => {
    const low = token.toLowerCase();
    return low === target || lemmaCandidates(low).includes(target);
  });
}

// ---------------------------------------------------------------------------
// Grading
// ---------------------------------------------------------------------------

/**
 * Grade a front field (or bare word). Returns tags, matched levels/lemmas and
 * the exact hint markup used by process_deck.py.
 */
export function gradeWord(front, options) {
  const {
    levelMap,
    zk16k,
    gk35k,
    targets = new Set(DEFAULT_LONGMAN_TARGETS),
    insertHints = true,
  } = options;
  const word = cleanFront(front);
  if (!word) {
    return {
      word: "",
      levels: [],
      core: false,
      zk: false,
      gk: false,
      coreLemma: null,
      zkLemma: null,
      gkLemma: null,
      tags: [],
      gray: "",
      red: "",
      hintPrefix: "",
    };
  }

  const [coreLevels, coreLemma] = coreHit(word, levelMap, targets);
  const [zk, zkLemma] = listHit(word, zk16k);
  const [gk, gkLemma] = listHit(word, gk35k);

  const levels = LEVEL_ORDER.filter((level) => coreLevels.has(level));
  const core = levels.length > 0;
  const gray = core ? grayHint(coreLevels) : "";
  const red = zk ? RED_HINT : "";
  const tags = [];
  if (core) tags.push(CORE_TAG);
  if (zk) tags.push(ZK_TAG);
  if (gk) tags.push(GK_TAG);

  return {
    word,
    levels,
    core,
    zk,
    gk,
    coreLemma,
    zkLemma,
    gkLemma,
    tags,
    gray,
    red,
    hintPrefix: insertHints ? gray + red : "",
  };
}

/** Fetch + parse the three wordlists, then grade entirely in the browser. */
export class VocabGrader {
  constructor() {
    this.levelMap = new Map();
    this.zk16k = new Set();
    this.gk35k = new Set();
    this.spellWords = new Map();
    this.spellList = [];
    this.loaded = false;
  }

  async load(baseUrl = "wordlists/") {
    const base = baseUrl.endsWith("/") ? baseUrl : baseUrl + "/";
    const names = ["LONGMAN3000.txt", "1600.txt", "3500.txt"];
    const responses = await Promise.all(names.map((name) => fetch(base + name, { cache: "no-cache" })));
    const texts = await Promise.all(
      responses.map((response, index) => {
        if (!response.ok) {
          throw new Error(`加载 ${names[index]} 失败（HTTP ${response.status}）`);
        }
        return response.text();
      }),
    );
    this.setData({ longman: texts[0], zk16k: texts[1], gk35k: texts[2] });
    return this.stats();
  }

  setData({ longman, zk16k, gk35k }) {
    this.levelMap = parseLongmanLevels(longman);
    this.zk16k = parseVocab(zk16k);
    this.gk35k = parseVocab(gk35k);
    this.buildSpellIndex();
    this.loaded = true;
  }

  buildSpellIndex() {
    const words = new Map();
    const add = (word, priority) => {
      if (!isSpellWord(word)) return;
      const existing = words.get(word);
      if (existing === undefined || priority < existing) words.set(word, priority);
    };
    // 0 = 1600, 1 = Longman, 2 = 3500. Lower priority sorts first.
    for (const word of this.zk16k) add(word, 0);
    for (const word of this.levelMap.keys()) add(word, 1);
    for (const word of this.gk35k) add(word, 2);
    // Include lemmatized forms, inheriting the source word's priority.
    for (const [word, priority] of [...words.entries()]) {
      for (const lemma of lemmaCandidates(word)) add(lemma, priority);
    }
    this.spellWords = words;
    this.spellList = [...words.keys()];
  }

  /**
   * Non-blocking offline spelling check. Returns at most 5 edit-distance
   * candidates, nearest first and 1600/Longman words ahead of 3500 words.
   */
  spellCheck(input, limit = 5) {
    const fallback = { checked: false, known: false, word: "", candidates: [] };
    if (!this.loaded) return fallback;
    const raw = String(input || "").trim();
    if (!raw || /\s/.test(raw)) return fallback;
    const word = raw
      .toLowerCase()
      .replace(/^[^a-z]+/, "")
      .replace(/[^a-z'’-]+$/, "");
    if (!isSpellWord(word)) return fallback;
    if (word.length < 3) {
      return { checked: true, known: this.spellWords.has(word), word, candidates: [] };
    }

    const forms = [word, ...lemmaCandidates(word)];
    if (forms.some((form) => this.spellWords.has(form))) {
      return { checked: true, known: true, word, candidates: [] };
    }

    const candidates = [];
    for (const candidate of this.spellList) {
      if (candidate === word || candidate.length < 3) continue;
      if (Math.abs(candidate.length - word.length) > 2) continue;
      const distance = damerauLevenshtein(word, candidate, 2);
      if (distance > 2) continue;
      candidates.push({
        word: candidate,
        distance,
        priority: this.spellWords.get(candidate) ?? 3,
      });
    }
    candidates.sort(
      (a, b) =>
        a.distance - b.distance ||
        a.priority - b.priority ||
        Math.abs(a.word.length - word.length) - Math.abs(b.word.length - word.length) ||
        a.word.localeCompare(b.word),
    );
    return {
      checked: true,
      known: false,
      word,
      candidates: candidates.slice(0, Math.max(1, Math.min(5, limit))),
    };
  }

  stats() {
    return {
      longmanEntries: this.levelMap.size,
      zk16k: this.zk16k.size,
      gk35k: this.gk35k.size,
      spellWords: this.spellWords.size,
    };
  }

  grade(front, { targets = DEFAULT_LONGMAN_TARGETS, insertHints = true } = {}) {
    if (!this.loaded) throw new Error("词表尚未加载");
    return gradeWord(front, {
      levelMap: this.levelMap,
      zk16k: this.zk16k,
      gk35k: this.gk35k,
      targets: new Set(targets),
      insertHints,
    });
  }
}
