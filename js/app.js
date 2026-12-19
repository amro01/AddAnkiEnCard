/*
 * app.js — UI state, batch queue, localStorage persistence and the
 * generate → grade → preview → Anki workflow.
 */

import {
  DEFAULT_LONGMAN_TARGETS,
  LEVEL_ORDER,
  VocabGrader,
  containsTargetForm,
  mergeTags,
} from "./grader.js";
import { DEFAULT_LLM, generateEntry, testLlmConnection } from "./llm.js";
import {
  AnkiClient,
  buildBackHtml,
  buildCardFields,
  buildFrontHtml,
  buildTsv,
  copyPlainText,
  copyRichText,
  downloadText,
  escapeHtml,
  htmlToPlain,
} from "./anki.js";

const grader = new VocabGrader();

const STORAGE_KEYS = {
  settings: "acw.settings.v1",
  queue: "acw.queue.v1",
  ui: "acw.ui.v1",
  draft: "acw.draft.v1",
};
const SESSION_KEY = "acw.apiKey.v1";

const DEFAULT_SETTINGS = {
  llm: { ...DEFAULT_LLM },
  anki: {
    url: "http://127.0.0.1:8765",
    deck: "Default",
    noteType: "Basic",
    frontField: "Front",
    backField: "Back",
    extraTags: "",
    addGradingTags: true,
    allowDuplicate: false,
  },
  grading: {
    longmanTargets: [...DEFAULT_LONGMAN_TARGETS],
    insertHints: true,
  },
  ui: {
    rememberKey: false,
  },
};

const EDITOR_FIELDS = {
  eWord: "word",
  ePhonetic: "phonetic",
  eCollocation: "collocation",
  eUsage: "usage",
};

const DUPLICATE_CHECK_STATES = new Set(["idle", "checking", "done", "error"]);

const state = {
  settings: null,
  items: [],
  selectedId: null,
  wordlistStats: null,
  wordlistError: "",
  anki: { online: false, version: null, decks: [], models: [], fields: [], error: "" },
  batchRunning: false,
  addingAll: false,
  batchAbort: null,
  batchProgress: null,
  controllers: new Map(),
  saveTimer: null,
  draftTimer: null,
  fieldTimer: null,
  spellTimer: null,
  spellCache: new Map(),
  duplicateTimers: new Map(),
  inputDuplicateTimer: null,
  inputDuplicateSeq: 0,
  inputDuplicate: null,
  removingDupes: false,
  conflictResolve: null,
  batchConflictResolve: null,
  storageWarned: false,
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const $ = (id) => document.getElementById(id);
const clone = (value) => JSON.parse(JSON.stringify(value));

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function readJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch (error) {
    if (!state.storageWarned) {
      state.storageWarned = true;
      toast(`本地保存失败：${error.message}`, "error", 7000);
    }
    return false;
  }
}

function mergeDefaults(base, patch) {
  const out = Array.isArray(base) ? base.slice() : { ...base };
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return out;
  for (const key of Object.keys(patch)) {
    const value = patch[key];
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      base[key] &&
      typeof base[key] === "object" &&
      !Array.isArray(base[key])
    ) {
      out[key] = mergeDefaults(base[key], value);
    } else if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

function newId() {
  if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  return `card-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function hasContent(entry) {
  if (!entry) return false;
  if (String(entry.collocation || "").trim() || String(entry.usage || "").trim()) return true;
  const senses = Array.isArray(entry.senses) ? entry.senses : [];
  return senses.some((sense) => {
    if (String(sense?.pos || "").trim() || String(sense?.meaning || "").trim()) return true;
    const examples = Array.isArray(sense?.examples) ? sense.examples : [];
    return examples.some(
      (example) => String(example?.sentence || "").trim() || String(example?.translation || "").trim(),
    );
  });
}

function itemHasWord(item) {
  return Boolean(item && String(item.entry?.word || item.word || "").trim());
}

function itemIsReady(item) {
  return itemHasWord(item) && hasContent(item.entry);
}

function blankExample() {
  return { sentence: "", translation: "" };
}

function blankSense() {
  return { pos: "", meaning: "", examples: [blankExample()] };
}

function blankEntry(word = "") {
  return {
    word: word || "",
    phonetic: "",
    didYouMean: "",
    senses: [blankSense()],
    collocation: "",
    usage: "",
  };
}

function toast(message, kind = "info", duration = 4200) {
  const host = $("toastHost");
  if (!host) return;
  const node = document.createElement("div");
  node.className = `toast${kind && kind !== "info" ? ` is-${kind}` : ""}`;
  node.textContent = String(message || "");
  host.append(node);
  window.setTimeout(() => {
    node.classList.add("is-leaving");
    window.setTimeout(() => node.remove(), 180);
  }, Math.max(1200, duration));
}

function run(promise) {
  Promise.resolve(promise).catch((error) => {
    console.error(error);
    toast(error?.message || "操作失败", "error", 7000);
  });
}

async function runButton(button, label, fn) {
  const original = button.textContent;
  button.disabled = true;
  button.textContent = label;
  try {
    return await fn();
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
}

// ---------------------------------------------------------------------------
// Settings, queue and draft persistence
// ---------------------------------------------------------------------------

function normalizeSettings(raw) {
  const settings = mergeDefaults(DEFAULT_SETTINGS, raw || {});
  settings.llm.baseUrl = String(settings.llm.baseUrl || "").trim();
  settings.llm.apiKey = String(settings.llm.apiKey || "").trim();
  settings.llm.model = String(settings.llm.model || "").trim();
  settings.llm.temperature = clampNumber(settings.llm.temperature, 0, 1.5, 0.7);
  settings.llm.maxTokens = Math.round(
    clampNumber(settings.llm.maxTokens, 200, 4000, DEFAULT_LLM.maxTokens),
  );
  settings.llm.timeoutMs = Math.round(
    clampNumber(Number(settings.llm.timeoutMs) / 1000, 10, 300, 60) * 1000,
  );

  settings.anki.url = String(settings.anki.url || "").trim();
  settings.anki.deck = String(settings.anki.deck || "").trim();
  settings.anki.noteType = String(settings.anki.noteType || "").trim();
  settings.anki.frontField = String(settings.anki.frontField || "").trim();
  settings.anki.backField = String(settings.anki.backField || "").trim();
  settings.anki.extraTags = String(settings.anki.extraTags || "").trim();
  settings.anki.addGradingTags = Boolean(settings.anki.addGradingTags);
  settings.anki.allowDuplicate = Boolean(settings.anki.allowDuplicate);

  const targets = Array.isArray(settings.grading.longmanTargets)
    ? settings.grading.longmanTargets
    : [...DEFAULT_LONGMAN_TARGETS];
  settings.grading.longmanTargets = [...new Set(targets.filter((level) => LEVEL_ORDER.includes(level)))];
  settings.grading.insertHints = Boolean(settings.grading.insertHints);
  settings.ui.rememberKey = Boolean(settings.ui.rememberKey);
  return settings;
}

function readSessionKey() {
  try {
    return sessionStorage.getItem(SESSION_KEY) || "";
  } catch {
    return "";
  }
}

function loadSettings() {
  const stored = readJson(STORAGE_KEYS.settings, null);
  const settings = normalizeSettings(stored);
  const sessionKey = readSessionKey();
  if (!settings.ui.rememberKey) {
    settings.llm.apiKey = sessionKey;
  } else if (!settings.llm.apiKey) {
    settings.llm.apiKey = sessionKey;
  }
  return settings;
}

function persistSettings() {
  const stored = clone(state.settings);
  if (stored.ui.rememberKey) {
    try {
      sessionStorage.removeItem(SESSION_KEY);
    } catch {
      // Ignore storage restrictions.
    }
  } else {
    try {
      sessionStorage.setItem(SESSION_KEY, state.settings.llm.apiKey);
    } catch {
      // Ignore storage restrictions.
    }
    stored.llm.apiKey = "";
  }
  writeJson(STORAGE_KEYS.settings, stored);
}

function sanitizeExample(raw) {
  if (typeof raw === "string") return { sentence: raw.trim(), translation: "" };
  if (!raw || typeof raw !== "object") return { sentence: "", translation: "" };
  return {
    sentence: typeof raw.sentence === "string" ? raw.sentence : "",
    translation:
      typeof raw.translation === "string"
        ? raw.translation
        : typeof raw.sentenceZh === "string"
          ? raw.sentenceZh
          : "",
  };
}

function sanitizeSense(raw) {
  if (!raw || typeof raw !== "object") return null;
  const sense = {
    pos: typeof raw.pos === "string" ? raw.pos : "",
    meaning: typeof raw.meaning === "string" ? raw.meaning : "",
    examples: [],
  };
  const source = Array.isArray(raw.examples) ? raw.examples : [];
  for (const example of source) {
    const normalized = sanitizeExample(example);
    if (normalized.sentence || normalized.translation) sense.examples.push(normalized);
  }
  // Legacy flat sense: { pos, meaning, sentence, translation }.
  const legacy = sanitizeExample(raw);
  if (
    (legacy.sentence || legacy.translation) &&
    !sense.examples.some(
      (example) =>
        example.sentence === legacy.sentence && example.translation === legacy.translation,
    )
  ) {
    sense.examples.push(legacy);
  }
  if (!sense.pos && !sense.meaning && !sense.examples.length) return null;
  if (!sense.examples.length) sense.examples.push(blankExample());
  return sense;
}

function sanitizeEntry(raw, fallbackWord = "") {
  if (!raw || typeof raw !== "object") return null;
  const word = typeof raw.word === "string" ? raw.word : fallbackWord;
  const entry = blankEntry(word);
  entry.phonetic = typeof raw.phonetic === "string" ? raw.phonetic : "";
  entry.didYouMean = typeof raw.didYouMean === "string" ? raw.didYouMean : "";
  entry.collocation = typeof raw.collocation === "string" ? raw.collocation : "";
  entry.usage = typeof raw.usage === "string" ? raw.usage : "";
  entry.senses = [];

  const source = Array.isArray(raw.senses) ? raw.senses : [];
  for (const item of source) {
    const sense = sanitizeSense(item);
    if (sense) entry.senses.push(sense);
  }
  // Migrate legacy flat entries from localStorage.
  if (!entry.senses.length) {
    const legacy = sanitizeSense(raw);
    if (legacy && (legacy.meaning || legacy.examples.length)) entry.senses.push(legacy);
  }
  if (!entry.senses.length) entry.senses = [blankSense()];
  if (!entry.word) entry.word = fallbackWord;
  if (!entry.word && !hasContent(entry)) return null;
  return entry;
}

function sanitizeDuplicate(raw) {
  if (!raw || typeof raw !== "object") return null;
  const noteId = raw.noteId ?? raw.id ?? null;
  if (noteId === null || noteId === "") return null;
  return {
    noteId,
    headword: typeof raw.headword === "string" ? raw.headword : "",
    front: typeof raw.front === "string" ? raw.front : "",
    tags: Array.isArray(raw.tags) ? raw.tags.filter((tag) => typeof tag === "string") : [],
  };
}

function sanitizeGrading(raw) {
  if (!raw || typeof raw !== "object") return null;
  return {
    word: typeof raw.word === "string" ? raw.word : "",
    levels: Array.isArray(raw.levels) ? raw.levels.filter((level) => LEVEL_ORDER.includes(level)) : [],
    core: Boolean(raw.core),
    zk: Boolean(raw.zk),
    gk: Boolean(raw.gk),
    coreLemma: typeof raw.coreLemma === "string" ? raw.coreLemma : null,
    zkLemma: typeof raw.zkLemma === "string" ? raw.zkLemma : null,
    gkLemma: typeof raw.gkLemma === "string" ? raw.gkLemma : null,
    tags: Array.isArray(raw.tags) ? raw.tags.filter((tag) => typeof tag === "string") : [],
    gray: typeof raw.gray === "string" ? raw.gray : "",
    red: typeof raw.red === "string" ? raw.red : "",
    hintPrefix: typeof raw.hintPrefix === "string" ? raw.hintPrefix : "",
  };
}

function sanitizeItem(raw) {
  if (!raw || typeof raw !== "object") return null;
  const word = typeof raw.word === "string" ? raw.word : "";
  const entry = sanitizeEntry(raw.entry, word);
  if (!word && !entry) return null;

  let status = ["draft", "ready", "error"].includes(raw.status) ? raw.status : entry ? "ready" : "draft";
  if (raw.status === "generating") status = entry ? "ready" : "draft";
  if (status === "ready" && !entry) status = "draft";

  const now = Date.now();
  const item = {
    id: typeof raw.id === "string" && raw.id ? raw.id : newId(),
    word,
    context: typeof raw.context === "string" ? raw.context : "",
    entry,
    grading: sanitizeGrading(raw.grading),
    status,
    error: typeof raw.error === "string" ? raw.error : "",
    noteId: raw.noteId ?? null,
    addedAt: Number.isFinite(Number(raw.addedAt)) ? Number(raw.addedAt) : null,
    dirty: Boolean(raw.dirty),
    notice: typeof raw.notice === "string" ? raw.notice : "",
    noticeKind:
      raw.noticeKind === "ok" || raw.noticeKind === "error" || raw.noticeKind === "warning"
        ? raw.noticeKind
        : "",
    ankiDuplicate: sanitizeDuplicate(raw.ankiDuplicate),
    ankiCheck: DUPLICATE_CHECK_STATES.has(raw.ankiCheck) ? raw.ankiCheck : "idle",
    ankiCheckedWord: typeof raw.ankiCheckedWord === "string" ? raw.ankiCheckedWord : "",
    ankiError: typeof raw.ankiError === "string" ? raw.ankiError : "",
    createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : now,
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : now,
  };
  return item;
}

function loadQueue() {
  const raw = readJson(STORAGE_KEYS.queue, []);
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  return raw
    .map(sanitizeItem)
    .filter((item) => {
      if (!item || seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    });
}

function persistQueue() {
  return writeJson(STORAGE_KEYS.queue, state.items);
}

function flushQueueSave() {
  clearTimeout(state.saveTimer);
  const ok = persistQueue();
  markSaveState(!ok);
  return ok;
}

function scheduleQueueSave() {
  markSaveState(true);
  clearTimeout(state.saveTimer);
  state.saveTimer = window.setTimeout(() => {
    const ok = persistQueue();
    markSaveState(!ok);
  }, 260);
}

function markSaveState(dirty) {
  const element = $("saveState");
  element.textContent = dirty ? "未保存" : "已保存";
  element.dataset.state = dirty ? "dirty" : "clean";
}

function persistUi() {
  writeJson(STORAGE_KEYS.ui, { selectedId: state.selectedId });
}

function persistDraft() {
  writeJson(STORAGE_KEYS.draft, {
    word: $("wordInput").value,
    context: $("contextInput").value,
    batch: $("batchInput").value,
  });
}

function scheduleDraftSave() {
  clearTimeout(state.draftTimer);
  state.draftTimer = window.setTimeout(persistDraft, 320);
}

// ---------------------------------------------------------------------------
// Grading & item helpers
// ---------------------------------------------------------------------------

function gradeFor(word) {
  if (!grader.loaded || !String(word || "").trim()) return null;
  try {
    return grader.grade(word, {
      targets: state.settings.grading.longmanTargets,
      insertHints: state.settings.grading.insertHints,
    });
  } catch (error) {
    console.warn("Grading failed", error);
    return null;
  }
}

function spellInfo(word) {
  const raw = String(word || "").trim();
  if (!grader.loaded || !raw) return null;
  const key = raw.toLowerCase();
  if (state.spellCache.has(key)) return state.spellCache.get(key);
  let result = null;
  try {
    result = grader.spellCheck(raw);
  } catch (error) {
    console.warn("Spell check failed", error);
  }
  state.spellCache.set(key, result);
  return result;
}

function spellChipHtml(candidate, attributes) {
  return `<button type="button" class="spell-chip" ${attributes} title="替换为 ${escapeHtml(
    candidate,
  )}">${escapeHtml(candidate)}</button>`;
}

function renderInputSpellHint() {
  const element = $("spellHint");
  if (!element) return;
  const value = $("wordInput").value.trim();
  const result = spellInfo(value);
  if (!result || !result.checked || result.known) {
    element.hidden = true;
    element.innerHTML = "";
    return;
  }
  if (!result.candidates.length && String(value).trim().length < 3) {
    element.hidden = true;
    element.innerHTML = "";
    return;
  }

  element.hidden = false;
  if (result.candidates.length) {
    element.innerHTML =
      '<span class="spell-hint-label">未在核心词表找到，是否想输入：</span>' +
      result.candidates
        .map((candidate) =>
          spellChipHtml(candidate.word, `data-input-spell="${escapeHtml(candidate.word)}"`),
        )
        .join("");
  } else {
    element.innerHTML =
      '<span class="spell-hint-label">未在核心词表找到，可保留原词继续。</span>';
  }
}

function scheduleInputSpellHint() {
  clearTimeout(state.spellTimer);
  state.spellTimer = window.setTimeout(renderInputSpellHint, 160);
}

function normalizeLookupWord(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function isListLikeInput(value) {
  return /[\r\n,;，；]/.test(String(value || ""));
}

function inputWordMatches(word) {
  return (
    normalizeLookupWord($("wordInput").value).toLowerCase() ===
    normalizeLookupWord(word).toLowerCase()
  );
}

function renderInputDuplicateHint() {
  const element = $("inputDupeHint");
  if (!element) return;
  const info = state.inputDuplicate;
  const current = normalizeLookupWord($("wordInput").value);
  const sameWord =
    info &&
    current &&
    normalizeLookupWord(info.word).toLowerCase() === current.toLowerCase();
  if (!sameWord || info.status === "pending" || info.status === "checking") {
    element.hidden = true;
    element.className = "spell-hint dupe-hint";
    element.innerHTML = "";
    return;
  }
  if (info.status === "done" && info.matches.length) {
    const duplicate = info.matches[0];
    const count = info.matches.length;
    const deck = state.settings?.anki?.deck || "?";
    element.className = "spell-hint dupe-hint is-duplicate";
    element.hidden = false;
    element.innerHTML =
      `<span class="spell-hint-label">Anki 中已存在 “${escapeHtml(info.word)}”（牌组 “${escapeHtml(
        deck,
      )}” · 笔记 ${escapeHtml(String(duplicate?.noteId ?? "?"))} · 共 ${count} 条）</span>` +
      '<button type="button" class="spell-chip" data-input-dupe="view">查看原有卡片</button>';
    return;
  }
  if (info.status === "unavailable" || info.status === "error") {
    element.className = "spell-hint dupe-hint is-muted";
    element.hidden = false;
    element.textContent =
      info.status === "unavailable" ? "Anki 未连接，未即时查重" : "即时查重失败，可稍后重试";
    return;
  }
  element.hidden = true;
  element.className = "spell-hint dupe-hint";
  element.innerHTML = "";
}

function resetInputDuplicateHint() {
  clearTimeout(state.inputDuplicateTimer);
  state.inputDuplicateTimer = null;
  state.inputDuplicateSeq += 1;
  state.inputDuplicate = null;
  renderInputDuplicateHint();
}

async function runInputDuplicateCheck(word, seq) {
  const stillCurrent = () =>
    seq === state.inputDuplicateSeq &&
    inputWordMatches(word) &&
    !isListLikeInput($("wordInput").value);
  if (!stillCurrent()) return;

  const configured = duplicateConfig({ requireOnline: false });
  if (!configured) {
    if (stillCurrent()) {
      state.inputDuplicate = null;
      renderInputDuplicateHint();
    }
    return;
  }
  const anki = duplicateConfig();
  if (!anki) {
    if (stillCurrent()) {
      state.inputDuplicate = { word, status: "unavailable", matches: [], error: "" };
      renderInputDuplicateHint();
    }
    return;
  }

  state.inputDuplicate = { word, status: "checking", matches: [], error: "" };
  renderInputDuplicateHint();
  try {
    const client = new AnkiClient({ url: anki.url });
    const matches = await client.findDuplicateNotes(anki.deck, anki.frontField, word);
    if (!stillCurrent()) return;
    state.inputDuplicate = {
      word,
      status: "done",
      matches: Array.isArray(matches) ? matches : [],
      error: "",
    };
    renderInputDuplicateHint();
  } catch (error) {
    if (!stillCurrent()) return;
    state.inputDuplicate = {
      word,
      status: "error",
      matches: [],
      error: error?.message || "查重失败",
    };
    renderInputDuplicateHint();
  }
}

function scheduleInputDuplicateCheck(delay = 300) {
  clearTimeout(state.inputDuplicateTimer);
  state.inputDuplicateTimer = null;
  state.inputDuplicateSeq += 1;
  const seq = state.inputDuplicateSeq;
  const raw = $("wordInput").value;
  const word = normalizeLookupWord(raw);
  if (!word || isListLikeInput(raw)) {
    state.inputDuplicate = null;
    renderInputDuplicateHint();
    return;
  }
  state.inputDuplicate = { word, status: "pending", matches: [], error: "" };
  renderInputDuplicateHint();
  const run = () => {
    state.inputDuplicateTimer = null;
    runInputDuplicateCheck(word, seq).catch((error) =>
      console.warn("Input duplicate check failed", error),
    );
  };
  if (delay <= 0) {
    run();
  } else {
    state.inputDuplicateTimer = window.setTimeout(run, delay);
  }
}

function handleWordInputBlur() {
  const raw = $("wordInput").value;
  const word = normalizeLookupWord(raw);
  if (!word || isListLikeInput(raw)) return;
  const info = state.inputDuplicate;
  const sameWord =
    info && normalizeLookupWord(info.word).toLowerCase() === word.toLowerCase();
  if (sameWord && (info.status === "checking" || info.status === "done")) return;
  if (sameWord && info.status === "pending") {
    clearTimeout(state.inputDuplicateTimer);
    state.inputDuplicateTimer = null;
    const seq = state.inputDuplicateSeq;
    runInputDuplicateCheck(word, seq).catch((error) =>
      console.warn("Input duplicate check failed", error),
    );
    return;
  }
  scheduleInputDuplicateCheck(0);
}

function createItem(word, context = "") {
  const now = Date.now();
  return {
    id: newId(),
    word,
    context,
    entry: null,
    grading: gradeFor(word),
    status: "draft",
    error: "",
    noteId: null,
    addedAt: null,
    dirty: false,
    notice: "",
    noticeKind: "",
    ankiDuplicate: null,
    ankiCheck: "idle",
    ankiCheckedWord: "",
    ankiError: "",
    createdAt: now,
    updatedAt: now,
  };
}

function ensureEntry(item) {
  if (!item.entry) item.entry = blankEntry(item.word || "");
  if (!item.entry.word && item.word) item.entry.word = item.word;
  return item.entry;
}

function getSelected() {
  return state.items.find((item) => item.id === state.selectedId) || null;
}

function findItemByWord(word) {
  const target = String(word || "").trim().toLowerCase();
  if (!target) return null;
  return state.items.find((item) => String(item.word || "").trim().toLowerCase() === target) || null;
}

function needsGeneration(item) {
  return item.status === "draft" || item.status === "error" || (!item.entry && Boolean(item.word));
}

function pendingItems() {
  return state.items.filter(needsGeneration);
}

function addCandidates() {
  return state.items.filter(
    (item) =>
      item.entry &&
      String(item.entry.word || item.word || "").trim() &&
      hasContent(item.entry) &&
      (!item.noteId || item.dirty),
  );
}

function displayState(item) {
  if (item.status === "generating") return ["生成中", "generating"];
  if (item.status === "error") return ["生成失败", "error"];
  if (item.addedAt) return [item.dirty ? "已入库 · 有修改" : "已入库", "added"];
  if (itemIsReady(item)) return ["待入库", "ready"];
  return ["待完善", ""];
}

function regradeAll({ markTagDirty = false } = {}) {
  if (!grader.loaded && !markTagDirty) return;
  for (const item of state.items) {
    if (grader.loaded) {
      const before = JSON.stringify(item.grading);
      const next = gradeFor(item.entry?.word || item.word);
      if (item.noteId && before !== JSON.stringify(next)) item.dirty = true;
      item.grading = next;
    }
    if (markTagDirty && item.noteId) item.dirty = true;
  }
  persistQueue();
  renderAll();
}

// ---------------------------------------------------------------------------
// Status chips, settings form and wordlists
// ---------------------------------------------------------------------------

function setWordlistChip(mode, text, title = "") {
  const chip = $("wordlistStatus");
  chip.dataset.state = mode;
  chip.title = title || text;
  $("wordlistStatusText").textContent = text;
}

function setAnkiChip(mode, text, title = "") {
  const chip = $("ankiStatus");
  chip.dataset.state = mode;
  chip.title = title || text;
  $("ankiStatusText").textContent = text;
}

function updateWordlistDetail() {
  const element = $("wordlistDetail");
  if (state.wordlistError) {
    element.textContent = `词表加载失败：${state.wordlistError}。请用 start.bat 启动本地服务。`;
  } else if (state.wordlistStats) {
    const stats = state.wordlistStats;
    element.textContent = `Longman ${stats.longmanEntries} 词条 · 1600 词 ${stats.zk16k} · 3500 词 ${stats.gk35k} · 拼写词典 ${stats.spellWords || 0}。`;
  } else {
    element.textContent = "词表加载中…";
  }
}

function updateGenerateHint() {
  const bits = [];
  const { baseUrl, model, apiKey } = state.settings.llm;
  if (!baseUrl || !model) {
    bits.push("先在设置中配置 LLM 接口；也可以手动新建。");
  } else {
    bits.push(`模型 ${model} · 生成时访问 ${baseUrl}`);
    if (/openai\.com/i.test(baseUrl) && !apiKey) bits.push("未填写 API Key。");
  }
  if (state.wordlistError) bits.push("词表未加载，分级暂不可用。");
  $("generateHint").textContent = bits.join(" ");
}

function fillDatalist(id, values, sortValues = true) {
  const list = $(id);
  if (!list) return;
  let unique = [...new Set((values || []).filter((value) => typeof value === "string" && value.trim()))];
  if (sortValues) unique = unique.sort((a, b) => a.localeCompare(b));
  list.innerHTML = unique
    .map((value) => `<option value="${escapeHtml(value)}"></option>`)
    .join("");
}

function fillDatalists() {
  fillDatalist("deckOptions", state.anki.decks || []);
  fillDatalist("modelOptions", state.anki.models || []);
  fillDatalist("fieldOptions", state.anki.fields || [], false);
}

function applySettingsToForm({ resetResults = false } = {}) {
  const { llm, anki, grading, ui } = state.settings;
  $("setBaseUrl").value = llm.baseUrl;
  $("setApiKey").value = llm.apiKey;
  $("setModel").value = llm.model;
  $("setTemperature").value = llm.temperature;
  $("tempValue").textContent = Number(llm.temperature).toFixed(1);
  $("setMaxTokens").value = llm.maxTokens;
  $("setTimeoutSec").value = Math.round(llm.timeoutMs / 1000);
  $("setRememberKey").checked = ui.rememberKey;

  $("setAnkiUrl").value = anki.url;
  $("setDeck").value = anki.deck;
  $("setNoteType").value = anki.noteType;
  $("setFrontField").value = anki.frontField;
  $("setBackField").value = anki.backField;
  $("setExtraTags").value = anki.extraTags;
  $("setAddGradingTags").checked = anki.addGradingTags;
  $("setAllowDuplicate").checked = anki.allowDuplicate;

  for (const checkbox of document.querySelectorAll(".target-checkbox")) {
    checkbox.checked = grading.longmanTargets.includes(checkbox.value);
  }
  $("setInsertHints").checked = grading.insertHints;

  fillDatalists();
  updateWordlistDetail();
  if (resetResults) {
    $("llmTestResult").textContent = "";
    $("llmTestResult").className = "test-result";
    $("ankiTestResult").textContent = "";
    $("ankiTestResult").className = "test-result";
    $("settingsSaved").textContent = "";
    $("settingsSaved").className = "test-result";
  }
}

function readSettingsForm() {
  const next = clone(state.settings);
  next.llm.baseUrl = $("setBaseUrl").value.trim();
  next.llm.apiKey = $("setApiKey").value.trim();
  next.llm.model = $("setModel").value.trim();
  next.llm.temperature = clampNumber($("setTemperature").value, 0, 1.5, 0.7);
  next.llm.maxTokens = Math.round(
    clampNumber($("setMaxTokens").value, 200, 4000, DEFAULT_LLM.maxTokens),
  );
  next.llm.timeoutMs = Math.round(
    clampNumber($("setTimeoutSec").value, 10, 300, 60) * 1000,
  );
  next.ui.rememberKey = $("setRememberKey").checked;

  next.anki.url = $("setAnkiUrl").value.trim();
  next.anki.deck = $("setDeck").value.trim();
  next.anki.noteType = $("setNoteType").value.trim();
  next.anki.frontField = $("setFrontField").value.trim();
  next.anki.backField = $("setBackField").value.trim();
  next.anki.extraTags = $("setExtraTags").value.trim();
  next.anki.addGradingTags = $("setAddGradingTags").checked;
  next.anki.allowDuplicate = $("setAllowDuplicate").checked;

  next.grading.longmanTargets = [...document.querySelectorAll(".target-checkbox:checked")]
    .map((checkbox) => checkbox.value)
    .filter((level) => LEVEL_ORDER.includes(level));
  next.grading.insertHints = $("setInsertHints").checked;
  return normalizeSettings(next);
}

function validateSettings(settings) {
  if (settings.llm.baseUrl) {
    try {
      const url = new URL(settings.llm.baseUrl);
      if (!["http:", "https:"].includes(url.protocol)) throw new Error("protocol");
    } catch {
      toast("LLM Base URL 需要是 http(s) 地址", "error");
      return false;
    }
  }
  if (
    settings.anki.frontField &&
    settings.anki.backField &&
    settings.anki.frontField === settings.anki.backField
  ) {
    toast("正面字段与背面字段不能相同", "error");
    return false;
  }
  return true;
}

function openSettings() {
  if ($("settingsDialog").open) return;
  applySettingsToForm({ resetResults: true });
  $("settingsDialog").showModal();
  $("setBaseUrl").focus();
}

function saveSettings(event) {
  event.preventDefault();
  if (state.batchRunning || state.addingAll) {
    toast("任务进行中，请先停止再修改设置。", "warning");
    return;
  }
  const next = readSettingsForm();
  if (!validateSettings(next)) return;
  const tagsChanged =
    state.settings.anki.extraTags !== next.anki.extraTags ||
    state.settings.anki.addGradingTags !== next.anki.addGradingTags;
  const ankiChanged = ["url", "deck", "noteType", "frontField", "backField"].some(
    (key) => state.settings.anki[key] !== next.anki[key],
  );
  state.settings = next;
  persistSettings();
  applySettingsToForm();
  regradeAll({ markTagDirty: tagsChanged });
  if (ankiChanged) {
    invalidateDuplicateChecks();
    renderQueue();
    scheduleDuplicateChecks();
  }
  updateGenerateHint();
  updateControls();
  $("settingsDialog").close();
  if (!next.grading.longmanTargets.length) {
    toast("设置已保存；未选择 Longman 频级，灰字提示不会出现。", "warning", 5200);
  } else {
    toast("设置已保存", "success");
  }
}

function updateAnkiResult(message, kind = "") {
  const element = $("ankiTestResult");
  element.textContent = message;
  element.className = `test-result${kind ? ` is-${kind}` : ""}`;
}

function updateLlmResult(message, kind = "") {
  const element = $("llmTestResult");
  element.textContent = message;
  element.className = `test-result${kind ? ` is-${kind}` : ""}`;
}

function pickField(fields, preferred, index) {
  const wanted = String(preferred || "").trim().toLowerCase();
  return fields.find((field) => field.trim().toLowerCase() === wanted) || fields[index] || "";
}

function alignFieldsWithModel(fields) {
  if (!Array.isArray(fields) || !fields.length) return;
  const anki = state.settings.anki;
  const currentFront = ($("setFrontField").value || anki.frontField || "").trim();
  const currentBack = ($("setBackField").value || anki.backField || "").trim();
  const front = fields.includes(currentFront) ? currentFront : pickField(fields, "front", 0);
  const back = fields.includes(currentBack) ? currentBack : pickField(fields, "back", 1);
  $("setFrontField").value = front;
  $("setBackField").value = back;
  // While the settings dialog is open, keep the mapping in the form only so
  // Cancel truly cancels. Save settings reads these inputs.
  if (!$("settingsDialog").open) {
    anki.frontField = front;
    anki.backField = back;
    persistSettings();
  }
}

async function refreshAnki({
  silent = false,
  url = null,
  noteType = null,
  skipQueueChecks = false,
} = {}) {
  const targetUrl = String(url || state.settings.anki.url || "").trim();
  setAnkiChip("loading", "Anki 连接中");
  try {
    const client = new AnkiClient({ url: targetUrl });
    const version = await client.version();
    const [decks, models] = await Promise.all([client.deckNames(), client.modelNames()]);
    let fields = [];
    const model = String(noteType || state.settings.anki.noteType || "").trim();
    if (model && models.includes(model)) {
      try {
        fields = await client.modelFieldNames(model);
      } catch {
        fields = [];
      }
    }
    state.anki = {
      online: true,
      version,
      decks: Array.isArray(decks) ? decks : [],
      models: Array.isArray(models) ? models : [],
      fields: Array.isArray(fields) ? fields : [],
      error: "",
    };
    fillDatalists();
    alignFieldsWithModel(state.anki.fields);
    setAnkiChip(
      "ok",
      "Anki 在线",
      `AnkiConnect v${version} · ${state.anki.decks.length} 副牌组 · ${state.anki.models.length} 个笔记类型`,
    );
    if (!skipQueueChecks) {
      invalidateDuplicateChecks();
      renderQueue();
      scheduleDuplicateChecks();
    }
    scheduleInputDuplicateCheck(0);
    if (!silent) toast("AnkiConnect 已连接", "success");
    return { ok: true, ...state.anki };
  } catch (error) {
    state.anki = {
      online: false,
      version: null,
      decks: state.anki.decks || [],
      models: state.anki.models || [],
      fields: [],
      error: error.message,
    };
    setAnkiChip("error", "Anki 未连接", error.message);
    if (!silent) toast(friendlyAnkiError(error), "error", 7000);
    return { ok: false, error: error.message };
  }
}

async function handleRefreshAnki() {
  const result = await runButton($("refreshAnkiBtn"), "刷新中…", () =>
    refreshAnki({
      silent: true,
      url: $("setAnkiUrl").value.trim(),
      noteType: $("setNoteType").value.trim(),
    }),
  );
  if (result.ok) {
    if (!$("setDeck").value && result.decks.length) $("setDeck").value = result.decks[0];
    if (!$("setNoteType").value && result.models.length) $("setNoteType").value = result.models[0];
    if (!$("setFrontField").value && result.fields[0]) $("setFrontField").value = result.fields[0];
    if (!$("setBackField").value && result.fields[1]) $("setBackField").value = result.fields[1];
    updateAnkiResult(
      `连接成功：${result.decks.length} 副牌组 / ${result.models.length} 个笔记类型`,
      "ok",
    );
  } else {
    updateAnkiResult(result.error, "error");
  }
}

async function handleTestAnki() {
  const result = await runButton($("testAnkiBtn"), "测试中…", () =>
    refreshAnki({
      silent: true,
      url: $("setAnkiUrl").value.trim(),
      noteType: $("setNoteType").value.trim(),
    }),
  );
  if (result.ok) updateAnkiResult(`连接成功（AnkiConnect v${result.version}）`, "ok");
  else updateAnkiResult(result.error, "error");
}

async function handleNoteTypeChange() {
  clearTimeout(state.fieldTimer);
  const model = $("setNoteType").value.trim();
  if (!model) return;
  state.fieldTimer = window.setTimeout(async () => {
    const client = new AnkiClient({ url: $("setAnkiUrl").value.trim() });
    try {
      const fields = await client.modelFieldNames(model);
      state.anki.fields = Array.isArray(fields) ? fields : [];
      fillDatalist("fieldOptions", state.anki.fields, false);
      alignFieldsWithModel(state.anki.fields);
      updateAnkiResult(`已读取 ${model} 的 ${fields.length} 个字段`, "ok");
    } catch (error) {
      updateAnkiResult(friendlyAnkiError(error), "error");
    }
  }, 280);
}

async function handleTestLlm() {
  const config = {
    ...state.settings.llm,
    baseUrl: $("setBaseUrl").value.trim(),
    apiKey: $("setApiKey").value.trim(),
    model: $("setModel").value.trim(),
    timeoutMs: Math.round(clampNumber($("setTimeoutSec").value, 10, 300, 60) * 1000),
  };
  if (!config.baseUrl) {
    updateLlmResult("请先填写 Base URL", "error");
    return;
  }
  const result = await runButton($("testLlmBtn"), "测试中…", () => testLlmConnection(config));
  updateLlmResult(result.message, result.ok ? "ok" : "error");
}

async function loadWordlists() {
  setWordlistChip("loading", "词表加载中");
  try {
    const stats = await grader.load("wordlists/");
    state.wordlistStats = stats;
    state.wordlistError = "";
    state.spellCache.clear();
    setWordlistChip(
      "ok",
      `词表 ${stats.zk16k} / ${stats.gk35k}`,
      `Longman ${stats.longmanEntries} 词条 · 1600 词 ${stats.zk16k} · 3500 词 ${stats.gk35k} · 拼写词典 ${stats.spellWords || 0}`,
    );
    updateWordlistDetail();
    regradeAll();
    renderInputSpellHint();
  } catch (error) {
    state.wordlistStats = null;
    state.wordlistError = error.message;
    setWordlistChip("error", "词表加载失败", error.message);
    updateWordlistDetail();
    toast(
      `词表加载失败：${error.message}。请双击 start.bat 启动本地服务，不要直接打开 index.html。`,
      "error",
      9000,
    );
  }
  updateGenerateHint();
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function renderAll() {
  if (state.selectedId && !getSelected()) state.selectedId = null;
  if (!state.selectedId && state.items.length) state.selectedId = state.items[0].id;
  const selected = getSelected();

  $("emptyState").hidden = Boolean(selected);
  $("cardWorkspace").hidden = !selected;
  if (selected) renderWorkspace(selected);
  else document.title = "Anki 词卡工坊 · 分级与特征例句";
  renderQueue();
  updateStats();
  updateControls();
  persistUi();
}

function renderWorkspace(item) {
  fillEditor(item);
  renderPreview(item);
  renderGradeBar(item);
  renderLlmSpellHint(item);
  setEditorDisabled(item.status === "generating" || state.addingAll);
  renderFooter(item);
  document.title = `${item.entry?.word || item.word || "未命名"} · Anki 词卡工坊`;
}

function renderSenseEditor(senses) {
  const editor = $("sensesEditor");
  if (!senses.length) {
    editor.innerHTML = '<p class="micro-copy">还没有义项。点击下方“添加义项”。</p>';
    return;
  }
  editor.innerHTML = senses
    .map((sense, senseIndex) => {
      const examples = Array.isArray(sense.examples) ? sense.examples : [];
      const examplesHtml = examples
        .map(
          (example, exampleIndex) => `<div class="example-row" data-example-index="${exampleIndex}">
            <div class="example-head">
              <span class="example-label">EXAMPLE ${exampleIndex + 1}</span>
              <button type="button" class="icon-mini" data-example-remove>移除例句</button>
            </div>
            <label class="field field-wide">
              <span class="field-label">英文例句</span>
              <textarea class="textarea" rows="2" lang="en" spellcheck="true" data-example-field="sentence" placeholder="5–14 个英文单词，体现典型搭配">${escapeHtml(example.sentence || "")}</textarea>
            </label>
            <label class="field field-wide">
              <span class="field-label">例句翻译</span>
              <input class="input" type="text" data-example-field="translation" value="${escapeHtml(example.translation || "")}" placeholder="例句的自然中文翻译" />
            </label>
          </div>`,
        )
        .join("");
      return `<div class="sense-card" data-sense-index="${senseIndex}">
        <div class="sense-head">
          <span class="sense-title">义项 ${senseIndex + 1}</span>
          <button type="button" class="icon-mini" data-sense-remove>移除义项</button>
        </div>
        <div class="editor-grid">
          <label class="field">
            <span class="field-label">词性</span>
            <input class="input" type="text" data-sense-field="pos" value="${escapeHtml(sense.pos || "")}" placeholder="n. / v. / adj." />
          </label>
          <label class="field field-wide">
            <span class="field-label">中文释义</span>
            <input class="input" type="text" data-sense-field="meaning" value="${escapeHtml(sense.meaning || "")}" placeholder="该义项的精炼中文释义" />
          </label>
        </div>
        <div class="examples-list">${examplesHtml}</div>
        <button type="button" class="btn btn-small" data-example-add>添加例句</button>
      </div>`;
    })
    .join("");
}

function fillEditor(item) {
  const entry = item.entry || blankEntry(item.word || "");
  $("eWord").value = entry.word || item.word || "";
  $("ePhonetic").value = entry.phonetic || "";
  $("eCollocation").value = entry.collocation || "";
  $("eUsage").value = entry.usage || "";
  renderSenseEditor(Array.isArray(entry.senses) ? entry.senses : []);
}

function renderLlmSpellHint(item) {
  const element = $("llmSpellHint");
  const word = String(item?.entry?.word || item?.word || "").trim();
  const suggestion = String(item?.entry?.didYouMean || "").trim();
  if (!suggestion || suggestion.toLowerCase() === word.toLowerCase()) {
    element.hidden = true;
    element.innerHTML = "";
    return;
  }
  element.hidden = false;
  element.innerHTML =
    "LLM 提示可能拼错，建议改为 " +
    `<button type="button" class="inline-spell-btn" data-llm-suggestion="${escapeHtml(
      suggestion,
    )}">${escapeHtml(suggestion)}</button>` +
    "（点击替换并重新生成）";
}

function renderPreview(item) {
  const entry = item.entry;
  const frontEntry = entry || { word: item.word || "", phonetic: "" };
  $("previewTitle").textContent = entry?.word || item.word || "未命名";
  const [label, pillState] = displayState(item);
  const pill = $("previewMeta");
  pill.textContent = label;
  pill.dataset.state = pillState || "draft";

  const frontWord = buildFrontHtml(frontEntry);
  $("frontPreview").innerHTML = frontWord
    ? `<div lang="en" style="text-align: center; padding: 8px 0; font-size: 2em; font-weight: 700; letter-spacing: 0.01em;">${escapeHtml(frontWord)}</div>`
    : `<div style="text-align: center; padding: 8px 0; font-size: 1.1em; color: #888888;">（未填写单词）</div>`;
  $("backPreview").innerHTML = buildBackHtml(entry, item.grading, {
    insertHints: state.settings.grading.insertHints,
  });

  const warnings = [];
  if (!grader.loaded) {
    warnings.push(
      state.wordlistError
        ? "词表未加载：分级与红/灰提示暂不可用。"
        : "词表加载中：分级与红/灰提示稍后可用。",
    );
  }
  const senses = Array.isArray(entry?.senses) ? entry.senses : [];
  const examples = senses.flatMap((sense) => (Array.isArray(sense.examples) ? sense.examples : []));
  const mismatched = examples.filter(
    (example) =>
      String(example?.sentence || "").trim() &&
      entry?.word &&
      !containsTargetForm(example.sentence, entry.word),
  );
  if (mismatched.length) {
    warnings.push(
      `有 ${mismatched.length} 个例句未检测到目标词“${entry.word}”的原形或标准屈折形式，请检查。`,
    );
  }
  if (entry?.word && hasContent(entry) && examples.length < 2) {
    warnings.push("例句偏少：每个单词建议至少 2–3 个极简特征例句。");
  }
  const quality = $("qualityHint");
  quality.hidden = warnings.length === 0;
  quality.textContent = warnings.join(" ");
}

function renderGradeBar(item) {
  const bar = $("gradeBar");
  const grading = item.grading;
  if (!grading) {
    bar.innerHTML = `<span class="grade-reason">${
      !grader.loaded
        ? state.wordlistError
          ? "词表未加载，暂不能分级。"
          : "词表加载中…"
        : "填写单词后自动分级。"
    }</span>`;
    return;
  }
  if (!grading.word) {
    bar.innerHTML = '<span class="grade-reason">填写单词后自动分级。</span>';
    return;
  }

  const chips = [];
  if (grading.zk) chips.push('<span class="tag-chip tag-zk">zk16k</span>');
  if (grading.core) chips.push('<span class="tag-chip tag-core">lm3k_core</span>');
  if (grading.gk) chips.push('<span class="tag-chip tag-gk">gk35k</span>');
  if (!grading.tags.length) {
    chips.push('<span class="grade-reason">三份词表均未命中</span>');
  }

  const reasons = [];
  if (grading.core) reasons.push(`Longman ${grading.levels.join(", ")}`);
  const lemmas = [];
  if (grading.zkLemma) lemmas.push(`zk16k → ${grading.zkLemma}`);
  if (grading.coreLemma) lemmas.push(`Longman → ${grading.coreLemma}`);
  if (grading.gkLemma) lemmas.push(`gk35k → ${grading.gkLemma}`);
  if (lemmas.length) reasons.push(`词形还原 ${lemmas.join(" / ")}`);

  const hintLabels = [];
  if (grading.core) hintLabels.push("灰字");
  if (grading.zk) hintLabels.push("红字");
  if (!state.settings.grading.insertHints) {
    reasons.push("背面提示已关闭");
  } else if (hintLabels.length) {
    reasons.push(`背面 ${hintLabels.join(" + ")}`);
  }

  if (reasons.length) {
    chips.push(`<span class="grade-reason">${escapeHtml(reasons.join(" · "))}</span>`);
  }
  bar.innerHTML = chips.join("");
}

function renderFooter(item) {
  const button = $("addToAnkiBtn");
  const send = $("sendState");
  if (!item) {
    button.disabled = true;
    button.textContent = "添加到 Anki";
    send.textContent = "";
    send.className = "send-state";
    return;
  }

  const entry = item.entry;
  button.disabled =
    item.status === "generating" ||
    state.batchRunning ||
    state.addingAll ||
    !entry ||
    !String(entry.word || item.word || "").trim() ||
    !hasContent(entry);
  if (item.noteId) {
    button.textContent = item.dirty ? "同步修改" : "同步到 Anki";
  } else {
    button.textContent = "添加到 Anki";
  }

  let message = "";
  let kind = "";
  if (item.status === "generating") {
    message = "正在请求模型，生成例句与释义…";
  } else if (item.notice) {
    message = item.notice;
    kind = item.noticeKind;
  } else if (item.error) {
    message = item.error;
    kind = "error";
  } else if (item.ankiDuplicate) {
    message = `Anki 牌组中已存在 “${entry?.word || item.word}”（笔记 ${item.ankiDuplicate.noteId}）；入库时可选择覆盖、跳过或新建。`;
    kind = "warning";
  } else {
    const anki = state.settings.anki;
    message =
      anki.deck || anki.noteType
        ? `写入 ${anki.deck || "?"} / ${anki.noteType || "?"} · ${anki.frontField || "?"} / ${anki.backField || "?"}`
        : "先在设置中配置牌组与字段。";
  }
  send.textContent = message;
  send.className = `send-state${kind ? ` is-${kind}` : ""}`;
}

function setEditorDisabled(disabled) {
  const controls = document.querySelectorAll(
    "#cardWorkspace .editor-panel input, #cardWorkspace .editor-panel textarea, #cardWorkspace .editor-panel button",
  );
  for (const control of controls) control.disabled = disabled;
}

function updateControls() {
  const generating = state.items.some((item) => item.status === "generating");
  const busy = state.batchRunning || state.addingAll || generating;
  const pending = pendingItems();

  $("generateBtn").disabled = state.batchRunning || state.addingAll || generating;
  $("generateBtn").textContent = generating && !state.batchRunning ? "生成中…" : "生成卡片";
  $("manualBtn").disabled = state.batchRunning || state.addingAll;
  $("addBatchBtn").disabled = state.batchRunning || state.addingAll;
  $("generateAllBtn").disabled = busy || pending.length === 0;
  $("generateAllBtn").textContent =
    state.batchRunning && state.batchProgress
      ? `生成中 ${state.batchProgress.done}/${state.batchProgress.total}`
      : "生成全部";
  $("stopBatchBtn").hidden = !(state.batchRunning || state.controllers.size > 0);

  $("addAllBtn").disabled = busy || addCandidates().length === 0;
  $("exportTsvBtn").disabled = !state.items.some((item) => hasContent(item.entry));
  $("clearDoneBtn").disabled =
    busy || !state.items.some((item) => item.addedAt && !item.dirty);
  $("removeAnkiDupesBtn").disabled =
    state.batchRunning ||
    state.addingAll ||
    state.removingDupes ||
    !state.items.some((item) => !item.noteId && itemHasWord(item));
  $("removeAnkiDupesBtn").textContent = state.removingDupes ? "查重中…" : "移除 Anki 重复词";

  const selected = getSelected();
  const unavailable = !selected || selected.status === "generating" || state.batchRunning || state.addingAll;
  $("regenerateBtn").disabled = unavailable;
  $("deleteBtn").disabled = unavailable;
  $("checkDuplicateBtn").disabled = unavailable || !itemHasWord(selected);
  $("copyFrontBtn").disabled = !selected || !selected.entry;
  $("copyBackBtn").disabled = !selected || !hasContent(selected.entry);

  renderFooter(selected);
}

function renderQueue() {
  const list = $("queueList");
  $("queueCount").textContent = String(state.items.length);
  if (!state.items.length) {
    list.innerHTML = '<div class="queue-empty">队列还是空的。</div>';
    return;
  }

  list.innerHTML = state.items
    .map((item) => {
      const [label] = displayState(item);
      const word = item.entry?.word || item.word || "未命名";
      const dotState =
        item.status === "generating"
          ? "generating"
          : item.status === "error"
            ? "error"
            : item.addedAt
              ? "added"
              : itemIsReady(item)
                ? "ready"
                : "";
      let tagHtml = "";
      if (item.grading?.zk) tagHtml = '<span class="tag-chip tag-zk">zk16k</span>';
      else if (item.grading?.core) tagHtml = '<span class="tag-chip tag-core">core</span>';
      else if (item.grading?.gk) tagHtml = '<span class="tag-chip tag-gk">gk35k</span>';

      let dupeHtml = "";
      if (item.ankiDuplicate) {
        const duplicate = item.ankiDuplicate;
        const frontText = htmlToPlain(duplicate.front).replace(/\s+/g, " ").trim();
        const tagsText = duplicate.tags.join(" ");
        const title = `笔记 ${duplicate.noteId} · 正面：${frontText || duplicate.headword || "?"}${
          tagsText ? ` · 标签：${tagsText}` : ""
        }`;
        dupeHtml = `<button type="button" class="dupe-badge" data-dupe-id="${escapeHtml(
          item.id,
        )}" title="${escapeHtml(title)}">Anki 中已存在</button>`;
      }

      let spellHtml = "";
      const spell = spellInfo(word);
      if (spell?.checked && !spell.known && spell.candidates.length) {
        spellHtml = `<div class="q-spell"><span class="q-spell-label">拼写</span>${spell.candidates
          .map((candidate) =>
            spellChipHtml(
              candidate.word,
              `data-spell-id="${escapeHtml(item.id)}" data-spell-word="${escapeHtml(
                candidate.word,
              )}"`,
            ),
          )
          .join("")}</div>`;
      }

      const active = item.id === state.selectedId ? " is-active" : "";
      return `<div class="queue-item${active}" data-id="${escapeHtml(
        item.id,
      )}" role="button" tabindex="0">
        <span class="q-dot" data-state="${dotState}"></span>
        <span class="q-main">
          <span class="q-word">${escapeHtml(word)}</span>
          <span class="q-sub">${escapeHtml(label)}</span>
        </span>
        <span class="q-side">${tagHtml}${dupeHtml}</span>
        ${spellHtml}
      </div>`;
    })
    .join("");
}

function updateStats() {
  $("statTotal").textContent = String(state.items.length);
  $("statGraded").textContent = String(state.items.filter(itemIsReady).length);
  $("statAdded").textContent = String(state.items.filter((item) => item.addedAt).length);
}

function updateBatchCount() {
  const words = parseBatchWords($("batchInput").value);
  $("batchCount").textContent = String(words.length);
}

// ---------------------------------------------------------------------------
// Generation
// ---------------------------------------------------------------------------

function ensureLlm() {
  const { baseUrl, model } = state.settings.llm;
  if (!baseUrl || !model) {
    toast("先在设置中配置 LLM 的 Base URL 与模型。", "warning", 5600);
    openSettings();
    return false;
  }
  return true;
}

function selectItem(id) {
  if (!state.items.some((item) => item.id === id)) return;
  state.selectedId = id;
  persistUi();
  $("emptyState").hidden = true;
  $("cardWorkspace").hidden = false;
  const item = getSelected();
  if (item) renderWorkspace(item);
  renderQueue();
  updateControls();
}

async function generateItem(item, { signal } = {}) {
  const previous = item.entry;
  item.status = "generating";
  item.error = "";
  item.notice = "";
  item.noticeKind = "";
  item.updatedAt = Date.now();
  flushQueueSave();
  if (state.selectedId === item.id) renderWorkspace(item);
  renderQueue();
  updateStats();
  updateControls();

  try {
    const previousExamples = Array.isArray(previous?.senses)
      ? previous.senses.flatMap((sense) => (Array.isArray(sense.examples) ? sense.examples : []))
      : [];
    const result = await generateEntry({
      config: state.settings.llm,
      word: String(item.word || previous?.word || "").trim(),
      context: item.context || "",
      avoidSentence: previousExamples[0]?.sentence || "",
      signal,
    });
    if (signal?.aborted) {
      throw new DOMException("已取消", "AbortError");
    }
    const previousHeadword = duplicateTargetWord(item);
    item.entry = result.entry;
    item.word = result.entry.word;
    item.grading = gradeFor(result.entry.word);
    item.status = "ready";
    item.error = "";
    item.notice = "";
    item.noticeKind = "";
    const nextHeadword = duplicateTargetWord(item);
    const normalizeWord = (value) =>
      String(value || "").replace(/\s+/g, " ").trim().toLowerCase();
    const headwordChanged =
      normalizeWord(previousHeadword) !== normalizeWord(nextHeadword);
    const hasValidCheck =
      Boolean(item.ankiCheckedWord) &&
      normalizeWord(item.ankiCheckedWord) === normalizeWord(nextHeadword) &&
      (item.ankiCheck === "done" || item.ankiCheck === "checking");
    if (headwordChanged || !hasValidCheck) {
      item.ankiDuplicate = null;
      item.ankiCheck = "idle";
      item.ankiCheckedWord = "";
      item.ankiError = "";
    }
    if (item.noteId) item.dirty = true;
    item.updatedAt = Date.now();
    flushQueueSave();
    if (state.selectedId === item.id) renderWorkspace(item);
    renderQueue();
    updateStats();
    updateControls();
    scheduleItemDuplicateCheck(item);
    return { ok: true };
  } catch (error) {
    const cancelled = error.name === "AbortError" || signal?.aborted;
    if (cancelled) {
      item.status = previous ? "ready" : "draft";
      item.error = "";
    } else {
      item.status = "error";
      item.error = error.message || "生成失败";
    }
    item.updatedAt = Date.now();
    flushQueueSave();
    if (state.selectedId === item.id) renderWorkspace(item);
    renderQueue();
    updateStats();
    updateControls();
    return { ok: false, cancelled, error: item.error };
  }
}

async function handleGenerate() {
  if (state.batchRunning || state.addingAll || state.items.some((item) => item.status === "generating")) {
    return;
  }
  const word = $("wordInput").value.trim();
  if (!word) {
    toast("先输入一个单词", "warning");
    $("wordInput").focus();
    return;
  }
  const context = $("contextInput").value.trim();
  let item = findItemByWord(word);

  if (item) {
    selectItem(item.id);
    if (hasContent(item.entry)) {
      toast("队列里已有这个单词，已载入卡片。");
      return;
    }
    item.context = context || item.context;
    if (!item.entry) item.entry = null;
  } else {
    item = createItem(word, context);
    state.items.unshift(item);
    persistQueue();
    selectItem(item.id);
    scheduleItemDuplicateCheck(item, 0);
  }

  if (!ensureLlm()) return;
  const controller = new AbortController();
  state.controllers.set(item.id, controller);
  updateControls();
  const result = await generateItem(item, { signal: controller.signal });
  state.controllers.delete(item.id);
  updateControls();

  if (result.ok) {
    $("wordInput").value = "";
    $("contextInput").value = "";
    resetInputDuplicateHint();
    renderInputSpellHint();
    persistDraft();
    toast(`已生成 “${item.entry.word}”`, "success");
  } else if (!result.cancelled) {
    toast(`生成失败：${result.error}`, "error", 8000);
  }
}

function handleManualNew() {
  if (state.batchRunning || state.addingAll) return;
  const word = $("wordInput").value.trim();
  let item = word ? findItemByWord(word) : null;
  if (item) {
    if (!item.entry) {
      item.entry = blankEntry(word);
      item.status = "ready";
      flushQueueSave();
    }
    selectItem(item.id);
    scheduleItemDuplicateCheck(item, 0);
    toast("已载入队列中的卡片。");
    return;
  }

  item = createItem(word, "");
  item.entry = blankEntry(word);
  item.status = "ready";
  state.items.unshift(item);
  persistQueue();
  selectItem(item.id);
  renderAll();
  $("wordInput").value = "";
  resetInputDuplicateHint();
  renderInputSpellHint();
  persistDraft();
  requestAnimationFrame(() =>
    (word
      ? $("sensesEditor").querySelector('input[data-sense-field="meaning"]')
      : $("eWord")
    )?.focus(),
  );
  scheduleItemDuplicateCheck(item, 0);
  toast("已新建手动卡片，填写字段后即可预览。");
}

async function handleRegenerate() {
  const item = getSelected();
  if (!item || item.status === "generating") return;
  if (!ensureLlm()) return;
  const controller = new AbortController();
  state.controllers.set(item.id, controller);
  updateControls();
  const result = await generateItem(item, { signal: controller.signal });
  state.controllers.delete(item.id);
  updateControls();
  if (result.ok) toast("已重新生成", "success");
  else if (!result.cancelled) toast(`生成失败：${result.error}`, "error", 8000);
}

function applySpellingCorrection(item, nextWord) {
  const word = String(nextWord || "").trim();
  if (
    !item ||
    item.status === "generating" ||
    state.batchRunning ||
    state.addingAll ||
    !word ||
    !/^[A-Za-z][A-Za-z'’-]*$/.test(word)
  ) {
    return false;
  }
  item.word = word;
  if (item.entry) {
    item.entry.word = word;
    item.entry.didYouMean = "";
  }
  item.grading = gradeFor(word);
  item.ankiDuplicate = null;
  item.ankiCheck = "idle";
  item.ankiCheckedWord = "";
  item.ankiError = "";
  if (item.noteId || item.addedAt) item.dirty = true;
  if (item.status === "error" || item.status === "draft") {
    item.status = hasContent(item.entry) ? "ready" : "draft";
  }
  item.error = "";
  item.notice = "";
  item.noticeKind = "";
  item.updatedAt = Date.now();
  flushQueueSave();
  renderAll();
  scheduleItemDuplicateCheck(item, 0);
  toast(`已替换为 “${word}”`, "success");
  return true;
}

async function handleLlmSuggestion(suggestion) {
  const item = getSelected();
  if (!item) return;
  if (state.batchRunning || state.addingAll || item.status === "generating") {
    toast("任务进行中，请先停止再替换单词。", "warning");
    return;
  }
  const word = String(suggestion || "").trim();
  if (!word || !/^[A-Za-z][A-Za-z'’-]*$/.test(word)) {
    toast("LLM 建议的拼写格式不合法，未替换。", "warning");
    return;
  }
  item.word = word;
  if (item.entry) {
    item.entry.word = word;
    item.entry.didYouMean = "";
  }
  item.grading = gradeFor(word);
  item.ankiDuplicate = null;
  item.ankiCheck = "idle";
  item.ankiCheckedWord = "";
  item.ankiError = "";
  item.error = "";
  item.notice = "";
  item.noticeKind = "";
  if (item.noteId || item.addedAt) item.dirty = true;
  item.updatedAt = Date.now();
  flushQueueSave();
  renderAll();
  if (!ensureLlm()) {
    scheduleItemDuplicateCheck(item, 0);
    return;
  }
  toast(`已替换为 “${word}”，正在重新生成…`);
  await handleRegenerate();
}

function stopAllGeneration() {
  state.batchAbort?.abort();
  for (const controller of state.controllers.values()) controller.abort();
  toast("已请求停止…", "warning");
}

async function handleGenerateAll() {
  if (state.batchRunning || state.addingAll) return;
  const pending = pendingItems();
  if (!pending.length) {
    toast("没有待生成的单词。先加入队列或手动新建。", "warning");
    return;
  }
  if (!ensureLlm()) return;

  const controller = new AbortController();
  state.batchAbort = controller;
  state.batchRunning = true;
  state.batchProgress = { done: 0, total: pending.length };
  updateControls();

  let ok = 0;
  let fail = 0;
  let firstError = "";
  for (const item of pending) {
    if (controller.signal.aborted) break;
    selectItem(item.id);
    const result = await generateItem(item, { signal: controller.signal });
    state.batchProgress.done += 1;
    if (result.ok) ok += 1;
    else if (!result.cancelled) {
      fail += 1;
      if (!firstError) firstError = result.error;
    }
    updateControls();
  }

  state.batchRunning = false;
  state.batchAbort = null;
  state.batchProgress = null;
  updateControls();
  renderAll();

  if (controller.signal.aborted) {
    toast(`已停止：完成 ${ok} 张，失败 ${fail} 张。`, "warning", 6000);
  } else if (fail) {
    toast(`批量完成：成功 ${ok} 张，失败 ${fail} 张${firstError ? `。首个错误：${firstError}` : ""}`, "error", 9000);
  } else {
    toast(`批量完成：${ok} 张卡片`, "success");
  }
}

// ---------------------------------------------------------------------------
// Anki push / TSV / clipboard
// ---------------------------------------------------------------------------

function friendlyAnkiError(error) {
  const message = String(error?.message || error || "未知错误");
  if (/duplicate/i.test(message)) {
    return "Anki 判定为重复笔记。可在设置中勾选“允许重复笔记”，或换一副牌组。";
  }
  if (/model was not found|cannot find model/i.test(message)) {
    return "Anki 中找不到该笔记类型，请在设置里刷新并重新选择。";
  }
  if (/deck was not found|deck.*not found/i.test(message)) {
    return "Anki 中找不到该牌组，请在设置里刷新并重新选择。";
  }
  return message;
}

function assertAnkiConfig() {
  const anki = state.settings.anki;
  const missing = [];
  if (!anki.url) missing.push("AnkiConnect 地址");
  if (!anki.deck) missing.push("牌组");
  if (!anki.noteType) missing.push("笔记类型");
  if (!anki.frontField) missing.push("正面字段");
  if (!anki.backField) missing.push("背面字段");
  if (missing.length) {
    const error = new Error(`请先在设置中填写：${missing.join("、")}`);
    error.needsSettings = true;
    throw error;
  }
  if (anki.frontField === anki.backField) {
    const error = new Error("正面字段与背面字段不能相同");
    error.needsSettings = true;
    throw error;
  }
  return anki;
}

function cardFor(item) {
  return buildCardFields(item.entry, item.grading, {
    insertHints: state.settings.grading.insertHints,
    extraTags: state.settings.anki.extraTags,
    addGradingTags: state.settings.anki.addGradingTags,
  });
}

function duplicateTargetWord(item) {
  return String(item?.entry?.word || item?.word || "").trim();
}

function duplicateConfig({ requireOnline = true } = {}) {
  const anki = state.settings?.anki;
  if (!anki) return null;
  if (requireOnline && !state.anki.online) return null;
  if (!anki.url || !anki.deck || !anki.frontField) return null;
  return anki;
}

async function checkItemDuplicate(item, { force = false, requireOnline = true } = {}) {
  if (!item) return null;
  const word = duplicateTargetWord(item);
  if (!word) {
    item.ankiDuplicate = null;
    item.ankiCheck = "done";
    item.ankiCheckedWord = "";
    return null;
  }
  if (item.noteId) {
    item.ankiDuplicate = null;
    item.ankiCheck = "done";
    item.ankiCheckedWord = word;
    return null;
  }
  if (
    !force &&
    item.ankiCheckedWord === word &&
    (item.ankiCheck === "done" || item.ankiCheck === "checking")
  ) {
    return item.ankiDuplicate;
  }

  const anki = duplicateConfig({ requireOnline });
  if (!anki) {
    item.ankiCheck = "idle";
    item.ankiCheckedWord = "";
    return item.ankiDuplicate ?? null;
  }

  item.ankiCheck = "checking";
  item.ankiCheckedWord = word;
  item.ankiError = "";
  renderQueue();
  try {
    const client = new AnkiClient({ url: anki.url });
    const matches = await client.findDuplicateNotes(anki.deck, anki.frontField, word);
    if (duplicateTargetWord(item) !== word) {
      item.ankiCheck = "idle";
      item.ankiCheckedWord = "";
      return null;
    }
    item.ankiDuplicate = matches[0] || null;
    item.ankiCheck = "done";
    item.ankiError = "";
    scheduleQueueSave();
    renderQueue();
    if (state.selectedId === item.id) renderFooter(item);
    return item.ankiDuplicate;
  } catch (error) {
    if (duplicateTargetWord(item) !== word) return null;
    item.ankiCheck = "error";
    item.ankiError = error?.message || "查重失败";
    scheduleQueueSave();
    renderQueue();
    if (state.selectedId === item.id) renderFooter(item);
    return item.ankiDuplicate ?? null;
  }
}

function scheduleItemDuplicateCheck(item, delay = 300) {
  if (!item || !duplicateConfig()) return;
  clearTimeout(state.duplicateTimers.get(item.id));
  const timer = window.setTimeout(() => {
    state.duplicateTimers.delete(item.id);
    if (!state.items.includes(item)) return;
    checkItemDuplicate(item).catch((error) => console.warn("Duplicate check failed", error));
  }, Math.max(0, delay));
  state.duplicateTimers.set(item.id, timer);
}

async function scheduleDuplicateChecks(
  items = state.items,
  { force = false, requireOnline = true } = {},
) {
  if (!duplicateConfig({ requireOnline })) return;
  const targets = (items || []).filter(
    (item) => item && !item.noteId && itemHasWord(item),
  );
  if (!targets.length) return;
  let cursor = 0;
  const worker = async () => {
    while (cursor < targets.length) {
      const item = targets[cursor];
      cursor += 1;
      await checkItemDuplicate(item, { force, requireOnline });
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(4, targets.length) }, () => worker()),
  );
}

function invalidateDuplicateChecks() {
  for (const item of state.items) {
    if (!item.noteId) {
      item.ankiDuplicate = null;
      item.ankiCheck = "idle";
      item.ankiCheckedWord = "";
      item.ankiError = "";
    }
  }
}

function duplicateSummaryHtml(duplicate) {
  const front = htmlToPlain(duplicate?.front || "").trim();
  const tags = Array.isArray(duplicate?.tags) ? duplicate.tags : [];
  const tagHtml = tags.length
    ? tags
        .map((tag) => `<span class="tag-chip">${escapeHtml(tag)}</span>`)
        .join("")
    : '<span class="micro-copy">无标签</span>';
  return `<div>笔记 ID <code>${escapeHtml(String(duplicate?.noteId ?? "?"))}</code></div>
    <div class="dupe-front">${escapeHtml(front || "（正面没有文本）")}</div>
    <div>已有标签</div>
    <div class="dupe-tags">${tagHtml}</div>`;
}

function showDuplicateDetail(item) {
  if (!item?.ankiDuplicate) return;
  const word = duplicateTargetWord(item);
  $("dupeDetailSubtitle").textContent = `牌组 “${state.settings.anki.deck}” · 单词 “${word}”`;
  $("dupeDetailBody").innerHTML = duplicateSummaryHtml(item.ankiDuplicate);
  $("dupeDetailDialog").showModal();
}

function askSingleConflict(item, duplicate) {
  return new Promise((resolve) => {
    state.conflictResolve = resolve;
    const word = duplicateTargetWord(item);
    $("conflictMessage").textContent = `Anki 牌组 “${state.settings.anki.deck}” 中已存在单词 “${word}”，是否覆盖原有卡片内容？`;
    $("conflictSummary").innerHTML = duplicateSummaryHtml(duplicate);
    $("conflictDialog").showModal();
  });
}

function finishSingleConflict(value) {
  const resolve = state.conflictResolve;
  state.conflictResolve = null;
  const dialog = $("conflictDialog");
  if (dialog.open) dialog.close();
  resolve?.(value);
}

function askBatchConflict(entries) {
  return new Promise((resolve) => {
    state.batchConflictResolve = resolve;
    $("batchConflictMessage").textContent = `发现 ${entries.length} 个单词已存在于牌组 “${state.settings.anki.deck}”。请选择处理方式。`;
    $("batchConflictList").innerHTML = entries
      .map(({ item, duplicate }) => {
        const word = duplicateTargetWord(item);
        const front = htmlToPlain(duplicate?.front || "").replace(/\s+/g, " ").trim();
        const meta = `笔记 ${duplicate?.noteId ?? "?"}${front ? ` · ${front}` : ""}`;
        return `<li><span class="conflict-word">${escapeHtml(word)}</span><span class="conflict-meta">${escapeHtml(
          meta,
        )}</span></li>`;
      })
      .join("");
    $("batchConflictDialog").showModal();
  });
}

function finishBatchConflict(value) {
  const resolve = state.batchConflictResolve;
  state.batchConflictResolve = null;
  const dialog = $("batchConflictDialog");
  if (dialog.open) dialog.close();
  resolve?.(value);
}

async function syncExistingNote(client, noteId, card, fields) {
  await client.updateNoteFields(noteId, fields);
  let tagsLoaded = false;
  let tagsOk = false;
  try {
    const notes = await client.notesInfo([noteId]);
    const existing = Array.isArray(notes) ? notes[0] : null;
    if (!existing) throw new Error("AnkiConnect 未返回该笔记");
    const merged = mergeTags(
      Array.isArray(existing.tags) ? existing.tags.join(" ") : "",
      card.tags,
    );
    const tags = merged.trim() ? merged.trim().split(/\s+/).filter(Boolean) : [];
    tagsLoaded = true;
    await client.updateNoteTags(noteId, tags);
    tagsOk = true;
  } catch (error) {
    return {
      tagsOk: false,
      notice: tagsLoaded
        ? `字段已更新，但标签同步失败：${friendlyAnkiError(error)}`
        : "字段已更新；未能读取原标签，标签未同步。",
    };
  }
  return {
    tagsOk,
    notice: `已同步到 Anki · 笔记 ${noteId}`,
  };
}

async function overwriteDuplicateNote(item, duplicate) {
  const anki = assertAnkiConfig();
  if (!item.entry || !duplicateTargetWord(item)) throw new Error("卡片还没有单词");
  const card = cardFor(item);
  const fields = { [anki.frontField]: card.front, [anki.backField]: card.back };
  const client = new AnkiClient({ url: anki.url });
  const result = await syncExistingNote(client, duplicate.noteId, card, fields);

  item.noteId = duplicate.noteId;
  item.addedAt = item.addedAt || Date.now();
  item.dirty = !result.tagsOk;
  item.ankiDuplicate = null;
  item.ankiCheck = "done";
  item.ankiCheckedWord = duplicateTargetWord(item);
  item.ankiError = "";
  item.notice = result.notice;
  item.noticeKind = result.tagsOk ? "ok" : "error";
  item.error = "";
  item.updatedAt = Date.now();
  flushQueueSave();
  return item;
}

async function handleCheckDuplicate() {
  const item = getSelected();
  if (!item || !itemHasWord(item)) {
    toast("先填写单词再检查重复", "warning");
    return;
  }
  if (!duplicateConfig({ requireOnline: false })) {
    toast("请先在设置中配置 AnkiConnect 地址、牌组与正面字段。", "warning", 6000);
    openSettings();
    return;
  }

  const button = $("checkDuplicateBtn");
  const original = button.textContent;
  button.disabled = true;
  button.textContent = "检查中…";
  try {
    if (!state.anki.online) await refreshAnki({ silent: true });
    const duplicate = await checkItemDuplicate(item, {
      force: true,
      requireOnline: false,
    });
    flushQueueSave();
    renderAll();
    if (item.ankiCheck === "error") {
      toast(`检查失败：${item.ankiError}`, "error", 8000);
    } else if (duplicate) {
      toast(
        `Anki 中已存在 “${duplicateTargetWord(item)}”（笔记 ${duplicate.noteId}）`,
        "warning",
        7000,
      );
    } else {
      toast("Anki 中未发现重复单词", "success");
    }
  } finally {
    button.disabled = false;
    button.textContent = original;
    updateControls();
  }
}

async function pushItem(item, { forceNew = false } = {}) {
  const anki = assertAnkiConfig();
  if (!item.entry || !String(item.entry.word || item.word || "").trim()) {
    throw new Error("卡片还没有单词");
  }
  const card = cardFor(item);
  const fields = { [anki.frontField]: card.front, [anki.backField]: card.back };
  const client = new AnkiClient({ url: anki.url });

  if (item.noteId) {
    const result = await syncExistingNote(client, item.noteId, card, fields);
    item.notice = result.notice;
    item.noticeKind = result.tagsOk ? "ok" : "error";
    item.dirty = !result.tagsOk;
    item.addedAt = item.addedAt || Date.now();
  } else {
    const noteId = await client.addNote({
      deckName: anki.deck,
      modelName: anki.noteType,
      fields,
      tags: card.tags,
      allowDuplicate: anki.allowDuplicate || forceNew,
    });
    if (!noteId) throw new Error("AnkiConnect 没有返回笔记 ID");
    item.noteId = noteId;
    item.addedAt = Date.now();
    item.dirty = false;
    item.notice = `已写入 Anki · 笔记 ${noteId}`;
    item.noticeKind = "ok";
  }

  item.ankiDuplicate = null;
  item.ankiCheck = "done";
  item.ankiCheckedWord = duplicateTargetWord(item);
  item.ankiError = "";
  item.error = "";
  item.updatedAt = Date.now();
  flushQueueSave();
  return item;
}

async function handlePushSelected() {
  const item = getSelected();
  if (!item) return;
  if (!item.entry || !hasContent(item.entry)) {
    toast("先填写释义或例句，再写入 Anki。", "warning");
    return;
  }
  const button = $("addToAnkiBtn");
  const original = button.textContent;
  button.disabled = true;
  button.textContent = "写入中…";
  try {
    assertAnkiConfig();
    let forceNew = false;
    if (!item.noteId) {
      const duplicate = await checkItemDuplicate(item, {
        force: true,
        requireOnline: false,
      });
      if (duplicate) {
        const choice = await askSingleConflict(item, duplicate);
        if (choice === "skip") {
          item.notice = `已跳过：Anki 牌组中已存在 “${duplicateTargetWord(item)}”`;
          item.noticeKind = "warning";
          item.updatedAt = Date.now();
          flushQueueSave();
          renderAll();
          toast("已跳过，未写入 Anki", "warning", 6000);
          return;
        }
        if (choice === "overwrite") {
          await overwriteDuplicateNote(item, duplicate);
          renderAll();
          const ok = item.noticeKind === "ok";
          toast(ok ? "已覆盖更新原有卡片" : item.notice, ok ? "success" : "warning", 8000);
          return;
        }
        forceNew = true;
      }
    }

    await pushItem(item, { forceNew });
    flushQueueSave();
    renderAll();
    if (item.noticeKind === "ok") toast("已写入 Anki", "success");
    else toast(item.notice, "warning", 7000);
  } catch (error) {
    const message = friendlyAnkiError(error);
    item.notice = message;
    item.noticeKind = "error";
    item.updatedAt = Date.now();
    flushQueueSave();
    renderAll();
    toast(message, "error", 8000);
    if (error.needsSettings) openSettings();
  } finally {
    button.textContent = original;
    updateControls();
  }
}

async function handleAddAll() {
  if (state.batchRunning || state.addingAll) return;
  const candidates = addCandidates();
  if (!candidates.length) {
    toast("没有可入库的完整卡片。先填写释义或例句。", "warning");
    return;
  }
  try {
    assertAnkiConfig();
  } catch (error) {
    toast(friendlyAnkiError(error), "error", 7000);
    if (error.needsSettings) openSettings();
    return;
  }

  state.addingAll = true;
  updateControls();

  const scanTargets = candidates.filter((item) => !item.noteId && itemHasWord(item));
  if (scanTargets.length && duplicateConfig()) {
    toast(`正在检查 ${scanTargets.length} 张卡片的 Anki 重复…`, "info", 3200);
    await scheduleDuplicateChecks(scanTargets, { force: true });
  }
  const duplicateEntries = candidates
    .filter((item) => !item.noteId && item.ankiDuplicate)
    .map((item) => ({ item, duplicate: item.ankiDuplicate }));
  const duplicateById = new Map(
    duplicateEntries.map(({ item, duplicate }) => [item.id, duplicate]),
  );

  let mode = "clean";
  if (duplicateEntries.length) {
    mode = await askBatchConflict(duplicateEntries);
  }

  let ok = 0;
  let fail = 0;
  let skipped = 0;
  let overwritten = 0;
  let firstError = "";

  for (const item of candidates) {
    selectItem(item.id);
    const duplicate = duplicateById.get(item.id);
    if (duplicate && mode !== "overwrite") {
      skipped += 1;
      item.notice = `已跳过：Anki 牌组中已存在 “${duplicateTargetWord(item)}”`;
      item.noticeKind = "warning";
      item.updatedAt = Date.now();
      flushQueueSave();
      renderAll();
      continue;
    }
    try {
      if (duplicate) {
        await overwriteDuplicateNote(item, duplicate);
        overwritten += 1;
      } else {
        await pushItem(item);
      }
      ok += 1;
    } catch (error) {
      fail += 1;
      const message = friendlyAnkiError(error);
      if (!firstError) firstError = message;
      item.notice = message;
      item.noticeKind = "error";
      item.updatedAt = Date.now();
    }
    flushQueueSave();
    renderAll();
  }

  state.addingAll = false;
  updateControls();
  renderAll();
  if (fail) {
    toast(`入库完成：成功 ${ok} 张，失败 ${fail} 张。${firstError}`, "error", 9000);
  } else {
    const extra = [
      overwritten ? `覆盖 ${overwritten} 张` : "",
      skipped ? `跳过 ${skipped} 张重复项` : "",
    ]
      .filter(Boolean)
      .join("，");
    toast(`入库完成：${ok} 张卡片${extra ? `（${extra}）` : ""}`, "success", 7000);
  }
}

async function handleCopy(side) {
  const item = getSelected();
  if (!item || !item.entry) {
    toast("先填写卡片内容", "warning");
    return;
  }
  if (side === "back" && !hasContent(item.entry)) {
    toast("背面还没有内容可复制", "warning");
    return;
  }
  const card = cardFor(item);
  try {
    if (side === "front") {
      await copyPlainText(card.front);
      toast("正面已复制为纯文本", "success");
    } else {
      await copyRichText(card.back);
      toast("背面已复制为富文本", "success");
    }
  } catch (error) {
    toast(error.message, "error", 7000);
  }
}

function handleExportTsv() {
  const rows = state.items
    .filter((item) => item.entry && (String(item.entry.word || item.word || "").trim()) && hasContent(item.entry))
    .map((item) => {
      const card = cardFor(item);
      return { front: card.front, back: card.back, tags: card.tags };
    });
  if (!rows.length) {
    toast("没有可导出的完整卡片", "warning");
    return;
  }
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  downloadText(`anki-cards-${date}.tsv`, buildTsv(rows), "text/tab-separated-values;charset=utf-8");
  toast(`已导出 ${rows.length} 张卡片`, "success");
}

// ---------------------------------------------------------------------------
// Editing
// ---------------------------------------------------------------------------

function markItemEdited(item, { wordChanged = false } = {}) {
  if (item.noteId || item.addedAt) item.dirty = true;
  if (item.status === "error" || item.status === "draft") {
    item.status = hasContent(item.entry) ? "ready" : "draft";
  }
  if (wordChanged) {
    item.ankiDuplicate = null;
    item.ankiCheck = "idle";
    item.ankiCheckedWord = "";
    item.ankiError = "";
    if (item.entry) item.entry.didYouMean = "";
  }
  item.error = "";
  item.notice = "";
  item.noticeKind = "";
  item.updatedAt = Date.now();
}

function refreshAfterEdit(item) {
  renderPreview(item);
  renderGradeBar(item);
  renderFooter(item);
  renderQueue();
  updateStats();
  updateControls();
  scheduleQueueSave();
}

function handleEditorInput(event) {
  const item = getSelected();
  if (!item || item.status === "generating") return;
  const key = EDITOR_FIELDS[event.target.id];
  if (!key) return;
  const entry = ensureEntry(item);
  entry[key] = event.target.value;
  if (key === "word") {
    item.word = event.target.value;
    item.grading = gradeFor(event.target.value);
  }
  markItemEdited(item, { wordChanged: key === "word" });
  if (key === "word") {
    renderLlmSpellHint(item);
    scheduleItemDuplicateCheck(item, 420);
  }
  refreshAfterEdit(item);
}

function handleSensesInput(event) {
  const item = getSelected();
  if (!item || item.status === "generating") return;
  const senseCard = event.target.closest("[data-sense-index]");
  if (!senseCard) return;
  const entry = ensureEntry(item);
  const senseIndex = Number(senseCard.dataset.senseIndex);
  const sense = entry.senses?.[senseIndex];
  if (!sense) return;

  if (event.target.matches("[data-sense-field]")) {
    sense[event.target.dataset.senseField] = event.target.value;
  } else if (event.target.matches("[data-example-field]")) {
    const exampleRow = event.target.closest("[data-example-index]");
    if (!exampleRow) return;
    const exampleIndex = Number(exampleRow.dataset.exampleIndex);
    if (!Array.isArray(sense.examples)) sense.examples = [];
    if (!sense.examples[exampleIndex]) sense.examples[exampleIndex] = blankExample();
    sense.examples[exampleIndex][event.target.dataset.exampleField] = event.target.value;
  } else {
    return;
  }

  markItemEdited(item);
  refreshAfterEdit(item);
}

function handleSensesClick(event) {
  const item = getSelected();
  if (!item || item.status === "generating") return;
  const entry = ensureEntry(item);
  if (!Array.isArray(entry.senses)) entry.senses = [];

  if (event.target.closest("[data-example-add]")) {
    const senseCard = event.target.closest("[data-sense-index]");
    if (!senseCard) return;
    const senseIndex = Number(senseCard.dataset.senseIndex);
    const sense = entry.senses[senseIndex];
    if (!sense) return;
    if (!Array.isArray(sense.examples)) sense.examples = [];
    sense.examples.push(blankExample());
    markItemEdited(item);
    renderSenseEditor(entry.senses);
    refreshAfterEdit(item);
    const row = $("sensesEditor").querySelector(
      `[data-sense-index="${senseIndex}"] [data-example-index="${sense.examples.length - 1}"]`,
    );
    row?.querySelector('[data-example-field="sentence"]')?.focus();
    return;
  }

  if (event.target.closest("[data-example-remove]")) {
    const senseCard = event.target.closest("[data-sense-index]");
    const exampleRow = event.target.closest("[data-example-index]");
    if (!senseCard || !exampleRow) return;
    const senseIndex = Number(senseCard.dataset.senseIndex);
    const exampleIndex = Number(exampleRow.dataset.exampleIndex);
    const sense = entry.senses[senseIndex];
    if (!sense || !Array.isArray(sense.examples)) return;
    sense.examples.splice(exampleIndex, 1);
    markItemEdited(item);
    renderSenseEditor(entry.senses);
    refreshAfterEdit(item);
    return;
  }

  if (event.target.closest("[data-sense-remove]")) {
    const senseCard = event.target.closest("[data-sense-index]");
    if (!senseCard) return;
    const senseIndex = Number(senseCard.dataset.senseIndex);
    entry.senses.splice(senseIndex, 1);
    markItemEdited(item);
    renderSenseEditor(entry.senses);
    refreshAfterEdit(item);
  }
}

function handleAddSense() {
  const item = getSelected();
  if (!item || item.status === "generating") return;
  const entry = ensureEntry(item);
  if (!Array.isArray(entry.senses)) entry.senses = [];
  entry.senses.push(blankSense());
  markItemEdited(item);
  renderSenseEditor(entry.senses);
  refreshAfterEdit(item);
  $("sensesEditor")
    .querySelector(`[data-sense-index="${entry.senses.length - 1}"] [data-sense-field="meaning"]`)
    ?.focus();
}

// ---------------------------------------------------------------------------
// Batch parsing, selection & delete
// ---------------------------------------------------------------------------

function parseBatchWords(text) {
  const seen = new Set();
  const words = [];
  for (let line of String(text || "").split(/[\n,，;；]+/)) {
    line = line.trim().replace(/^(?:\d+[.)、]|[-*•])\s*/, "").trim();
    if (!line) continue;
    if (line.length > 80) continue;
    if (!/[A-Za-z]/.test(line)) continue;
    const key = line.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    words.push(line);
  }
  return words;
}

function handleAddBatch() {
  if (state.batchRunning || state.addingAll) return;
  const words = parseBatchWords($("batchInput").value);
  if (!words.length) {
    toast("没有识别到英文单词", "warning");
    return;
  }
  const newItems = [];
  for (const word of words) {
    if (findItemByWord(word)) continue;
    newItems.push(createItem(word, ""));
  }
  const added = newItems.length;
  if (added) state.items.unshift(...newItems);
  flushQueueSave();
  $("batchInput").value = "";
  updateBatchCount();
  persistDraft();
  renderAll();
  if (added) {
    scheduleDuplicateChecks(newItems);
    toast(`已加入 ${added} 个单词`, "success");
  } else toast("这些单词已经都在队列里了", "warning");
}

function removeItemsFromQueue(ids) {
  const removeIds = new Set(ids);
  if (!removeIds.size) return 0;
  const before = state.items.length;
  const selectedIndex = state.items.findIndex((item) => item.id === state.selectedId);
  const selectedRemoved = removeIds.has(state.selectedId);
  state.items = state.items.filter((item) => !removeIds.has(item.id));
  if (selectedRemoved) {
    const nextIndex = Math.max(0, Math.min(selectedIndex, state.items.length - 1));
    state.selectedId = state.items.length ? state.items[nextIndex].id : null;
  }
  for (const id of removeIds) {
    clearTimeout(state.duplicateTimers.get(id));
    state.duplicateTimers.delete(id);
  }
  flushQueueSave();
  renderAll();
  return before - state.items.length;
}

function handleDelete() {
  const item = getSelected();
  if (!item) return;
  if (item.status === "generating" || state.batchRunning || state.addingAll) {
    toast("任务进行中，请先停止。", "warning");
    return;
  }
  const word = item.entry?.word || item.word || "未命名";
  const noteHint = item.noteId ? "\n\n已写入 Anki 的笔记不会被删除。" : "";
  if (!window.confirm(`从队列中移除 “${word}”？${noteHint}`)) return;
  const removed = removeItemsFromQueue([item.id]);
  if (removed) toast("已从队列移除");
}

function handleClearDone() {
  if (state.batchRunning || state.addingAll) {
    toast("任务进行中，请先停止。", "warning");
    return;
  }
  const removable = state.items.filter((item) => item.addedAt && !item.dirty);
  if (!removable.length) {
    toast("没有已入库且无修改的卡片", "warning");
    return;
  }
  if (!window.confirm(`清除 ${removable.length} 张已入库卡片？\n\nAnki 中的笔记不会被删除。`)) return;
  const removed = removeItemsFromQueue(removable.map((item) => item.id));
  toast(`已清除 ${removed} 张队列记录`);
}

async function handleRemoveAnkiDuplicates() {
  if (state.removingDupes) return;
  if (state.batchRunning || state.addingAll) {
    toast("任务进行中，请先停止。", "warning");
    return;
  }
  if (!duplicateConfig({ requireOnline: false })) {
    toast("请先在设置中配置 AnkiConnect 地址、牌组与正面字段。", "warning", 6000);
    openSettings();
    return;
  }
  state.removingDupes = true;
  updateControls();
  try {
    if (!state.anki.online) {
      const result = await refreshAnki({ silent: true, skipQueueChecks: true });
      if (!result.ok) {
        toast(`无法连接 AnkiConnect：${result.error || "连接失败"}`, "error", 8000);
        return;
      }
    }
    const candidates = state.items.filter((item) => !item.noteId && itemHasWord(item));
    if (!candidates.length) {
      toast("队列中没有可查重的单词", "warning");
      return;
    }
    await scheduleDuplicateChecks(candidates, { force: true, requireOnline: false });
    const current = state.items.filter((item) => !item.noteId && itemHasWord(item));
    const failed = current.filter((item) => item.ankiCheck === "error");
    const duplicates = current.filter(
      (item) => item.ankiCheck === "done" && item.ankiDuplicate,
    );
    const generatingDupes = duplicates.filter((item) => item.status === "generating");
    const removable = duplicates.filter((item) => item.status !== "generating");
    if (!removable.length) {
      const notes = [];
      if (generatingDupes.length) notes.push(`${generatingDupes.length} 个正在生成，已跳过`);
      if (failed.length) notes.push(`${failed.length} 个查重失败，未参与移除`);
      toast(
        `队列中没有可移除的 Anki 重复词${notes.length ? `；${notes.join("，")}` : ""}`,
        generatingDupes.length || failed.length ? "warning" : "success",
        6000,
      );
      return;
    }
    const generated = removable.filter((item) => hasContent(item.entry));
    const ungenerated = removable.filter((item) => !hasContent(item.entry));
    const lines = [
      `将移除 ${removable.length} 个 Anki 中已存在的队列词条：`,
      `- 未生成 ${ungenerated.length} 个`,
      `- 已生成 ${generated.length} 个（已生成的卡片内容会从队列移除）`,
    ];
    if (generatingDupes.length) {
      lines.push(`- 跳过正在生成 ${generatingDupes.length} 个`);
    }
    if (failed.length) {
      lines.push(`有 ${failed.length} 个词查重失败，未参与移除`);
    }
    lines.push("", "Anki 中已有的笔记不会被删除。是否继续？");
    if (!window.confirm(lines.join("\n"))) return;
    const removeIds = state.items
      .filter(
        (item) =>
          !item.noteId &&
          item.ankiCheck === "done" &&
          item.ankiDuplicate &&
          item.status !== "generating",
      )
      .map((item) => item.id);
    const removed = removeItemsFromQueue(removeIds);
    toast(`已从队列移除 ${removed} 个 Anki 重复词`, "success", 6000);
  } finally {
    state.removingDupes = false;
    updateControls();
  }
}

function handleClearData() {
  if (state.batchRunning || state.addingAll || state.items.some((item) => item.status === "generating")) {
    toast("批量任务进行中，请先停止再清空。", "warning");
    return;
  }
  if (!window.confirm("清空队列、草稿与本地缓存？\n\n设置会保留，已写入 Anki 的笔记不会删除。")) return;
  state.items = [];
  state.selectedId = null;
  state.batchProgress = null;
  $("batchInput").value = "";
  $("wordInput").value = "";
  $("contextInput").value = "";
  resetInputDuplicateHint();
  try {
    localStorage.removeItem(STORAGE_KEYS.queue);
    localStorage.removeItem(STORAGE_KEYS.ui);
    localStorage.removeItem(STORAGE_KEYS.draft);
  } catch {
    // Ignore storage restrictions.
  }
  renderAll();
  renderInputSpellHint();
  updateBatchCount();
  toast("本地队列已清空");
}

// ---------------------------------------------------------------------------
// Event wiring
// ---------------------------------------------------------------------------

function wireDialog(dialog) {
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
}

function bindEvents() {
  $("generateBtn").addEventListener("click", () => run(handleGenerate()));
  $("manualBtn").addEventListener("click", handleManualNew);
  $("emptyManualBtn").addEventListener("click", handleManualNew);
  $("emptySettingsBtn").addEventListener("click", openSettings);
  $("regenerateBtn").addEventListener("click", () => run(handleRegenerate()));
  $("deleteBtn").addEventListener("click", handleDelete);
  $("copyFrontBtn").addEventListener("click", () => run(handleCopy("front")));
  $("copyBackBtn").addEventListener("click", () => run(handleCopy("back")));
  $("checkDuplicateBtn").addEventListener("click", () => run(handleCheckDuplicate()));
  $("addToAnkiBtn").addEventListener("click", () => run(handlePushSelected()));
  $("addAllBtn").addEventListener("click", () => run(handleAddAll()));
  $("exportTsvBtn").addEventListener("click", handleExportTsv);
  $("clearDoneBtn").addEventListener("click", handleClearDone);
  $("removeAnkiDupesBtn").addEventListener("click", () => run(handleRemoveAnkiDuplicates()));
  $("addBatchBtn").addEventListener("click", handleAddBatch);
  $("generateAllBtn").addEventListener("click", () => run(handleGenerateAll()));
  $("stopBatchBtn").addEventListener("click", stopAllGeneration);

  $("wordInput").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      run(handleGenerate());
    }
  });
  $("contextInput").addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      run(handleGenerate());
    }
  });
  document.addEventListener("keydown", (event) => {
    if (!(event.ctrlKey || event.metaKey) || event.key !== "Enter") return;
    if ($("settingsDialog").open || $("helpDialog").open) return;
    const active = document.activeElement;
    if (active?.closest(".editor-panel")) return;
    if (active?.tagName === "TEXTAREA" && active !== $("batchInput")) return;
    event.preventDefault();
    run(handleGenerate());
  });

  $("queueList").addEventListener("click", (event) => {
    const spellButton = event.target.closest("[data-spell-word]");
    if (spellButton) {
      event.stopPropagation();
      const item = state.items.find((candidate) => candidate.id === spellButton.dataset.spellId);
      if (item) applySpellingCorrection(item, spellButton.dataset.spellWord);
      return;
    }
    const dupeButton = event.target.closest("[data-dupe-id]");
    if (dupeButton) {
      event.stopPropagation();
      const item = state.items.find((candidate) => candidate.id === dupeButton.dataset.dupeId);
      if (item) showDuplicateDetail(item);
      return;
    }
    const button = event.target.closest(".queue-item");
    if (button) selectItem(button.dataset.id);
  });
  $("queueList").addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    if (event.target.closest("button")) return;
    const row = event.target.closest(".queue-item");
    if (!row) return;
    event.preventDefault();
    selectItem(row.dataset.id);
  });

  $("spellHint").addEventListener("click", (event) => {
    const button = event.target.closest("[data-input-spell]");
    if (!button) return;
    $("wordInput").value = button.dataset.inputSpell;
    renderInputSpellHint();
    scheduleInputDuplicateCheck(0);
    scheduleDraftSave();
    $("wordInput").focus();
  });
  $("inputDupeHint").addEventListener("click", (event) => {
    const button = event.target.closest("[data-input-dupe]");
    if (!button) return;
    const info = state.inputDuplicate;
    if (!info?.matches?.length) return;
    showDuplicateDetail({ word: info.word, entry: null, ankiDuplicate: info.matches[0] });
  });
  $("llmSpellHint").addEventListener("click", (event) => {
    const button = event.target.closest("[data-llm-suggestion]");
    if (button) run(handleLlmSuggestion(button.dataset.llmSuggestion));
  });
  $("sensesEditor").addEventListener("input", handleSensesInput);
  $("sensesEditor").addEventListener("click", handleSensesClick);
  $("addSenseBtn").addEventListener("click", handleAddSense);

  for (const id of Object.keys(EDITOR_FIELDS)) {
    $(id).addEventListener("input", handleEditorInput);
  }
  $("wordInput").addEventListener("input", () => {
    scheduleDraftSave();
    scheduleInputSpellHint();
    scheduleInputDuplicateCheck();
  });
  $("wordInput").addEventListener("blur", handleWordInputBlur);
  $("contextInput").addEventListener("input", scheduleDraftSave);
  $("batchInput").addEventListener("input", () => {
    updateBatchCount();
    scheduleDraftSave();
  });

  $("settingsBtn").addEventListener("click", openSettings);
  $("settingsCloseBtn").addEventListener("click", () => $("settingsDialog").close());
  $("settingsCancelBtn").addEventListener("click", () => $("settingsDialog").close());
  $("settingsForm").addEventListener("submit", saveSettings);
  $("toggleKeyBtn").addEventListener("click", () => {
    const input = $("setApiKey");
    const showing = input.type === "text";
    input.type = showing ? "password" : "text";
    $("toggleKeyBtn").textContent = showing ? "显示" : "隐藏";
  });
  $("setTemperature").addEventListener("input", () => {
    $("tempValue").textContent = Number($("setTemperature").value).toFixed(1);
  });
  $("testLlmBtn").addEventListener("click", () => run(handleTestLlm()));
  $("refreshAnkiBtn").addEventListener("click", () => run(handleRefreshAnki()));
  $("testAnkiBtn").addEventListener("click", () => run(handleTestAnki()));
  $("setNoteType").addEventListener("change", () => run(handleNoteTypeChange()));
  $("clearDataBtn").addEventListener("click", handleClearData);

  $("helpBtn").addEventListener("click", () => $("helpDialog").showModal());
  $("helpCloseBtn").addEventListener("click", () => $("helpDialog").close());
  $("helpDoneBtn").addEventListener("click", () => $("helpDialog").close());

  $("conflictOverwriteBtn").addEventListener("click", () =>
    finishSingleConflict("overwrite"),
  );
  $("conflictNewBtn").addEventListener("click", () => finishSingleConflict("new"));
  $("conflictSkipBtn").addEventListener("click", () => finishSingleConflict("skip"));
  $("conflictCloseBtn").addEventListener("click", () => finishSingleConflict("skip"));
  $("conflictDialog").addEventListener("cancel", (event) => {
    event.preventDefault();
    finishSingleConflict("skip");
  });

  $("batchConflictOverwriteBtn").addEventListener("click", () =>
    finishBatchConflict("overwrite"),
  );
  $("batchConflictSkipBtn").addEventListener("click", () => finishBatchConflict("skip"));
  $("batchConflictCleanBtn").addEventListener("click", () => finishBatchConflict("clean"));
  $("batchConflictCloseBtn").addEventListener("click", () => finishBatchConflict("clean"));
  $("batchConflictDialog").addEventListener("cancel", (event) => {
    event.preventDefault();
    finishBatchConflict("clean");
  });

  $("dupeDetailCloseBtn").addEventListener("click", () => $("dupeDetailDialog").close());
  $("dupeDetailDoneBtn").addEventListener("click", () => $("dupeDetailDialog").close());

  wireDialog($("settingsDialog"));
  wireDialog($("helpDialog"));
  wireDialog($("dupeDetailDialog"));

  window.addEventListener("beforeunload", (event) => {
    if (state.batchRunning) {
      event.preventDefault();
      event.returnValue = "";
    }
    persistQueue();
    persistDraft();
  });
  window.addEventListener("pagehide", () => {
    persistQueue();
    persistDraft();
  });
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

function init() {
  state.settings = loadSettings();
  state.items = loadQueue();
  const ui = readJson(STORAGE_KEYS.ui, {});
  state.selectedId =
    typeof ui.selectedId === "string" && state.items.some((item) => item.id === ui.selectedId)
      ? ui.selectedId
      : state.items[0]?.id || null;

  const draft = readJson(STORAGE_KEYS.draft, {});
  if (typeof draft.word === "string") $("wordInput").value = draft.word;
  if (typeof draft.context === "string") $("contextInput").value = draft.context;
  if (typeof draft.batch === "string") $("batchInput").value = draft.batch;

  bindEvents();
  applySettingsToForm();
  updateBatchCount();
  renderAll();
  renderInputSpellHint();
  scheduleInputDuplicateCheck(0);
  updateGenerateHint();
  markSaveState(false);

  setWordlistChip("loading", "词表加载中");
  setAnkiChip("loading", "Anki 连接中");
  run(loadWordlists());
  run(refreshAnki({ silent: true }));
}

init();
