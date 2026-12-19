/*
 * anki.js — AnkiConnect client, inline-styled card HTML, rich-text clipboard
 * and TSV export. Everything Anki-facing lives here.
 */

import { lemmaCandidates } from "./grader.js";

const HIGHLIGHT_STYLE = "color: #c0392b; font-weight: 700;";
const MUTED = "color: #6b7280;";
const BODY_FONT = "font-size: 1.05em; line-height: 1.65;";

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escWithBreaks(value) {
  return escapeHtml(value).replace(/\r?\n/g, "<br>");
}

function tokenMatchesTarget(token, target) {
  const low = token.toLowerCase();
  if (low === target) return true;
  return lemmaCandidates(low).includes(target);
}

/** Highlight the target word or a correctly lemmatized inflection. */
export function highlightTarget(text, word) {
  const raw = String(text || "");
  const target = String(word || "").trim().toLowerCase();
  if (!target) return escWithBreaks(raw);

  if (target.includes(" ")) {
    const index = raw.toLowerCase().indexOf(target);
    if (index < 0) return escWithBreaks(raw);
    return (
      escWithBreaks(raw.slice(0, index)) +
      `<span style="${HIGHLIGHT_STYLE}">${escapeHtml(raw.slice(index, index + target.length))}</span>` +
      escWithBreaks(raw.slice(index + target.length))
    );
  }

  let chosen = null;
  for (const match of raw.matchAll(/[A-Za-z][A-Za-z'’-]*/g)) {
    if (tokenMatchesTarget(match[0], target)) {
      chosen = match;
      break;
    }
  }
  if (!chosen) return escWithBreaks(raw);

  const start = chosen.index;
  const end = start + chosen[0].length;
  return (
    escWithBreaks(raw.slice(0, start)) +
    `<span style="${HIGHLIGHT_STYLE}">${escapeHtml(raw.slice(start, end))}</span>` +
    escWithBreaks(raw.slice(end))
  );
}

/**
 * Front field: the plain headword only, with no tags and no phonetic.
 * Anki's native first-field duplicate detection compares this field verbatim,
 * so it must match a word typed by hand into the same template.
 */
export function buildFrontHtml(entry) {
  return String(entry?.word || "");
}

function buildPhoneticHtml(entry) {
  const phonetic = String(entry?.phonetic || "").trim();
  if (!phonetic) return "";
  return `<div lang="en" style="margin-bottom: 10px; font-size: 0.95em; line-height: 1.5; color: inherit; opacity: 0.72;">${escapeHtml(phonetic)}</div>`;
}

export function buildBackBodyHtml(entry) {
  const parts = [];
  const collocation = String(entry?.collocation || "").trim();
  const usage = String(entry?.usage || "").trim();
  let senses = Array.isArray(entry?.senses) ? entry.senses : [];
  // Legacy flat entry fallback for old localStorage data.
  if (!senses.length && (entry?.meaning || entry?.sentence)) {
    senses = [
      {
        pos: entry.pos || "",
        meaning: entry.meaning || "",
        examples: [{ sentence: entry.sentence || "", translation: entry.translation || "" }],
      },
    ];
  }

  for (const sense of senses) {
    const meaning = String(sense?.meaning || "").trim();
    const pos = String(sense?.pos || "").trim();
    const examples = Array.isArray(sense?.examples) ? sense.examples : [];
    if (!pos && !meaning && !examples.length) continue;

    const senseParts = [];
    if (pos || meaning) {
      const posHtml = pos
        ? `<span style="color: #c0392b; font-weight: 600; margin-right: 6px;">${escapeHtml(pos)}</span>`
        : "";
      senseParts.push(
        `<div style="margin-bottom: 7px; font-size: 1.02em;">${posHtml}<span>${escapeHtml(meaning)}</span></div>`,
      );
    }
    for (const example of examples) {
      const sentence = String(example?.sentence || "").trim();
      const translation = String(example?.translation || "").trim();
      if (!sentence && !translation) continue;
      if (sentence) {
        senseParts.push(
          `<div lang="en" style="${BODY_FONT} margin-bottom: 3px;">${highlightTarget(sentence, entry?.word)}</div>`,
        );
      }
      if (translation) {
        senseParts.push(
          `<div style="margin-bottom: 9px; font-size: 0.95em; ${MUTED}">${escWithBreaks(translation)}</div>`,
        );
      }
    }
    if (senseParts.length) {
      parts.push(`<div style="margin-bottom: 12px;">${senseParts.join("")}</div>`);
    }
  }

  const notes = [];
  if (collocation) {
    notes.push(
      `<div style="margin-bottom: 4px;"><span style="font-weight: 600;">搭配</span>　${escWithBreaks(collocation)}</div>`,
    );
  }
  if (usage) {
    notes.push(`<div><span style="font-weight: 600;">用法</span>　${escWithBreaks(usage)}</div>`);
  }
  if (notes.length) {
    parts.push(
      `<div style="border-left: 3px solid #b5442c; padding: 2px 0 2px 10px; font-size: 0.92em; line-height: 1.6; color: #374151;">${notes.join("")}</div>`,
    );
  }

  if (!parts.length) {
    parts.push('<div style="color: #888888;">（尚未填写卡片内容）</div>');
  }
  return `<div style="text-align: left;">${parts.join("")}</div>`;
}

/**
 * Back field: the gray hint, then the red hint, then the card body.
 * Order and markup are copied verbatim from process_deck.py.
 */
export function buildBackHtml(entry, grading, { insertHints = true } = {}) {
  const hint = insertHints && grading ? (grading.gray || "") + (grading.red || "") : "";
  return hint + buildPhoneticHtml(entry) + buildBackBodyHtml(entry);
}

function splitExtraTags(extraTags) {
  return String(extraTags || "")
    .split(/[\s,，;；]+/)
    .map((tag) => tag.trim())
    .filter(Boolean);
}

export function collectTags(grading, { extraTags = "", addGradingTags = true } = {}) {
  const tags = [];
  if (addGradingTags && grading?.tags) tags.push(...grading.tags);
  tags.push(...splitExtraTags(extraTags));
  return [...new Set(tags)];
}

export function buildCardFields(entry, grading, settings = {}) {
  return {
    front: buildFrontHtml(entry),
    back: buildBackHtml(entry, grading, { insertHints: settings.insertHints !== false }),
    tags: collectTags(grading, {
      extraTags: settings.extraTags || "",
      addGradingTags: settings.addGradingTags !== false,
    }),
  };
}

export function htmlToPlain(html) {
  const text = String(html || "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/div>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  return text
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function normalizeHeadword(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/^[\s.,;:!?"'“”‘’()[\]{}<>]+|[\s.,;:!?"'“”‘’()[\]{}<>]+$/g, "")
    .trim();
}

/**
 * Extract the actual headword from an Anki front field. The card format is
 * "word + phonetic", so tags, /IPA/ and [IPA] are stripped before comparison.
 */
export function extractFrontHeadword(field) {
  let text = htmlToPlain(field);
  text = text
    .replace(/\/[^/\n]*\//g, " ")
    .replace(/\[[^\]\n]*\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return normalizeHeadword(text);
}

function ankiQuote(value) {
  return String(value || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function ankiSearchTerm(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/["\\*_]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// ---------------------------------------------------------------------------
// AnkiConnect
// ---------------------------------------------------------------------------

export class AnkiClient {
  constructor({ url = "http://127.0.0.1:8765", timeoutMs = 15000 } = {}) {
    this.url = String(url || "").trim();
    this.timeoutMs = timeoutMs;
  }

  async invoke(action, params = {}) {
    if (!this.url) throw new Error("尚未填写 AnkiConnect 地址");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response;
    try {
      response = await fetch(this.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, version: 6, params }),
        signal: controller.signal,
      });
    } catch (error) {
      if (error.name === "AbortError") {
        throw new Error(`AnkiConnect 请求超时（${Math.round(this.timeoutMs / 1000)} 秒）`);
      }
      throw new Error(
        `无法连接 AnkiConnect。请确认 Anki 正在运行、AnkiConnect 已安装，且 ${location.origin} 已加入 webCorsOriginList。`,
      );
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      throw new Error(`AnkiConnect HTTP ${response.status}：${await response.text()}`);
    }

    let data;
    try {
      data = await response.json();
    } catch {
      throw new Error("AnkiConnect 返回的不是 JSON");
    }
    if (data.error) throw new Error(String(data.error));
    return data.result;
  }

  version() {
    return this.invoke("version");
  }

  deckNames() {
    return this.invoke("deckNames");
  }

  modelNames() {
    return this.invoke("modelNames");
  }

  modelFieldNames(modelName) {
    return this.invoke("modelFieldNames", { modelName });
  }

  notesInfo(noteIds) {
    return this.invoke("notesInfo", { notes: noteIds });
  }

  findNotes(query) {
    return this.invoke("findNotes", { query });
  }

  /**
   * Find notes in a deck whose actual front headword equals `word`.
   * findNotes is only a fuzzy/prefix candidate scan; every candidate is then
   * verified against the stripped front-field headword so "car" cannot match
   * "card" and "/.../" phonetics cannot hide a real match.
   */
  async findDuplicateNotes(deckName, frontFieldName, word) {
    const target = normalizeHeadword(word);
    if (!target) return [];
    const deck = String(deckName || "").trim();
    const field = String(frontFieldName || "").trim();
    if (!deck || !field) throw new Error("查重需要牌组与正面字段");

    const variants = [...new Set([target, ...lemmaCandidates(target)].filter(Boolean))];
    const acceptable = new Set(variants);
    const fieldToken = /\s/.test(field) ? `"${ankiQuote(field)}"` : field;
    const queries = [];
    for (const variant of variants) {
      const term = ankiSearchTerm(variant);
      if (!term) continue;
      queries.push(`deck:"${ankiQuote(deck)}" ${fieldToken}:${term}*`);
    }
    if (!queries.length) return [];

    const ids = new Set();
    for (const query of queries) {
      try {
        const found = await this.findNotes(query);
        for (const id of Array.isArray(found) ? found : []) ids.add(id);
      } catch {
        // Some Anki versions reject a field-specific prefix query. The
        // unqualified deck fallback below still runs.
      }
    }
    if (!ids.size) {
      for (const variant of variants) {
        const term = ankiSearchTerm(variant);
        if (!term) continue;
        try {
          const found = await this.findNotes(`deck:"${ankiQuote(deck)}" ${term}*`);
          for (const id of Array.isArray(found) ? found : []) ids.add(id);
        } catch {
          // Keep trying other variants; notesInfo still verifies candidates.
        }
      }
    }
    if (!ids.size) return [];

    const notes = await this.notesInfo([...ids]);
    const matches = [];
    for (const note of Array.isArray(notes) ? notes : []) {
      if (!note || note.noteId === undefined || note.noteId === null) continue;
      const value = note.fields?.[field]?.value;
      if (typeof value !== "string") continue;
      const headword = extractFrontHeadword(value);
      const headwordForms = [headword, ...lemmaCandidates(headword)];
      if (!headwordForms.some((form) => acceptable.has(form))) continue;
      matches.push({
        noteId: note.noteId,
        headword,
        front: value,
        tags: Array.isArray(note.tags) ? note.tags.filter((tag) => typeof tag === "string") : [],
      });
    }
    return matches;
  }

  addNote({ deckName, modelName, fields, tags = [], allowDuplicate = false }) {
    return this.invoke("addNote", {
      note: {
        deckName,
        modelName,
        fields,
        tags,
        options: {
          allowDuplicate: Boolean(allowDuplicate),
          duplicateScope: "deck",
        },
      },
    });
  }

  updateNoteFields(noteId, fields) {
    return this.invoke("updateNoteFields", { note: { id: noteId, fields } });
  }

  async updateNoteTags(noteId, tags) {
    return this.invoke("updateNoteTags", { note: noteId, tags });
  }
}

// ---------------------------------------------------------------------------
// TSV
// ---------------------------------------------------------------------------

function tsvSafe(value) {
  return String(value ?? "")
    .replace(/\t/g, "    ")
    .replace(/\r?\n/g, "<br>");
}

export function buildTsv(rows) {
  const header = "#separator:tab\n#html:true\n#tags column:3\n";
  const lines = rows.map((row) =>
    [tsvSafe(row.front), tsvSafe(row.back), tsvSafe((row.tags || []).join(" "))].join("\t"),
  );
  return header + lines.join("\n") + (lines.length ? "\n" : "");
}

export function downloadText(filename, content, mime = "text/plain;charset=utf-8") {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---------------------------------------------------------------------------
// Clipboard
// ---------------------------------------------------------------------------

function legacyCopy(html, plain) {
  const holder = document.createElement("div");
  holder.contentEditable = "true";
  holder.style.position = "fixed";
  holder.style.left = "-9999px";
  holder.style.top = "0";
  holder.innerHTML = html;
  document.body.append(holder);
  const selection = window.getSelection();
  const range = document.createRange();
  range.selectNodeContents(holder);
  selection.removeAllRanges();
  selection.addRange(range);
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  } finally {
    selection.removeAllRanges();
    holder.remove();
  }
  if (!ok) throw new Error("浏览器不允许复制，请手动选择卡片内容复制");
  return plain;
}

function legacyCopyPlain(text) {
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.left = "-9999px";
  textarea.style.top = "0";
  document.body.append(textarea);
  textarea.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  } finally {
    textarea.remove();
  }
  if (!ok) throw new Error("浏览器不允许复制，请手动选择单词复制");
}

/** Copy plain text only, used for the tag-free front field. */
export async function copyPlainText(text) {
  const value = String(text ?? "");
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return;
    } catch {
      // Fall back to execCommand for browsers that block the async API.
    }
  }
  legacyCopyPlain(value);
}

/** Copy HTML + plain text so pasting into Anki keeps bold/highlighting. */
export async function copyRichText(html, plain = null) {
  const plainText = plain ?? htmlToPlain(html);
  if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
    try {
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/html": new Blob([html], { type: "text/html" }),
          "text/plain": new Blob([plainText], { type: "text/plain" }),
        }),
      ]);
      return;
    } catch {
      // Fall back to execCommand for browsers that block ClipboardItem.
    }
  }
  legacyCopy(html, plainText);
}
