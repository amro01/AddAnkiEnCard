/*
 * llm.js — OpenAI-compatible chat completion client and the constrained
 * "feature example" prompt. No SDK, no build step; runs in the browser.
 */

export const DEFAULT_LLM = {
  baseUrl: "https://api.openai.com/v1",
  apiKey: "",
  model: "gpt-4o-mini",
  temperature: 0.7,
  maxTokens: 1600,
  timeoutMs: 60000,
};

export function normalizeBaseUrl(baseUrl) {
  return String(baseUrl || "").trim().replace(/\/+$/, "");
}

export function chatEndpoint(baseUrl) {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) throw new Error("尚未填写 API Base URL");
  if (/\/chat\/completions$/i.test(base)) return base;
  return base + "/chat/completions";
}

function modelsEndpoint(baseUrl) {
  const base = normalizeBaseUrl(baseUrl).replace(/\/chat\/completions$/i, "");
  return base + "/models";
}

const SYSTEM_PROMPT = [
  "你是英语词汇教学与 Anki 卡片设计专家，面向中国英语学习者。",
  "你的任务是覆盖单词现代英语中最常用的全部主要义项，并为每个义项写极简、能体现典型搭配或句法特征的“特征例句”。",
  "例句必须自然、具体、可记忆，避免“I like ...”“This is a ...”这类空泛模板。",
  "如果目标单词有明显拼写错误，请在 didYouMean 中给出最可能的正确拼写；正常拼写必须返回空字符串。",
  "只输出一个合法 JSON 对象，不要输出 Markdown、代码围栏、解释或任何额外文字。",
].join("\n");

export function buildMessages({ word, context = "", avoidSentence = "" }) {
  const contextLine = context.trim()
    ? `学习者指定义项/语境：${context.trim()}`
    : "未指定义项：请选择现代英语中最常用、最有教学价值的义项。";
  const avoidLine = avoidSentence.trim()
    ? `上一版例句：${avoidSentence.trim()}\n请重写一个不同的例句，不要复用上一版的场景、搭配和句式。`
    : "";

  const user = `目标单词：${word}
${contextLine}
${avoidLine}

请输出 JSON，结构如下：
{
  "word": "目标单词原形（保留学习者输入的主词头）",
  "phonetic": "英式或美式通用 IPA 音标，用 / / 包裹，例如 /rɪˈzɪliənt/",
  "didYouMean": "仅当目标单词明显拼写错误时给出最可能的正确拼写；否则为空字符串",
  "senses": [
    {
      "pos": "词性缩写，如 n. / v. / adj. / adv. / phr.",
      "meaning": "该义项的精炼中文释义，不超过 30 个汉字",
      "examples": [
        {
          "sentence": "特征例句：5–16 个英文单词",
          "translation": "例句的自然中文翻译"
        }
      ]
    }
  ],
  "collocation": "1–3 个高频搭配，用 ' / ' 分隔，例如 make a decision / reach a decision",
  "usage": "一句中文用法提示：点明该词与近义词的区别、常见搭配或中国学习者易错点"
}

多义项与例句要求：
1. senses 必须覆盖该词现代英语中常用的全部主要义项（通常 2–4 个；确实只有单一核心义的词可以 1 个），按使用频率从高到低排列。
2. 每个义项写 2–3 个极简特征例句；全卡至少 3 个例句。例句要短、具体、可记忆，只呈现一个清晰语境，体现高频搭配、介词搭配、句型或语域特征。
3. 每个句子都必须包含目标单词原形（优先）或其正确的屈折形式；句子要完整、地道、语法正确，并以句号、问号或感叹号结尾。
4. 不要用目标词造定义句或空泛模板句；不要使用中文标点写英文例句。
5. 只输出 JSON，不要输出其他内容。`;

  return [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: user },
  ];
}

/** Extract the first balanced JSON object from a possibly chatty response. */
export function parseJsonLoose(content) {
  let text = String(content ?? "").trim();
  if (!text) throw new Error("模型返回为空");

  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) text = fenced[1].trim();

  try {
    return JSON.parse(text);
  } catch {
    // Fall through to balanced-brace extraction.
  }

  const start = text.indexOf("{");
  if (start < 0) throw new Error("模型返回中找不到 JSON 对象");

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, index + 1));
        } catch (error) {
          throw new Error(`模型返回的 JSON 无法解析：${error.message}`);
        }
      }
    }
  }
  throw new Error("模型返回的 JSON 不完整");
}

function firstString(object, keys) {
  for (const key of keys) {
    const value = object?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function collapse(text) {
  return String(text || "").replace(/\s+/g, " ").trim();
}

function normalizeExample(raw) {
  if (typeof raw === "string") {
    const sentence = collapse(raw);
    return sentence ? { sentence, translation: "" } : null;
  }
  if (!raw || typeof raw !== "object") return null;
  const sentence = collapse(
    firstString(raw, ["sentence", "example", "exampleSentence", "example_sentence", "en"]),
  );
  const translation = collapse(
    firstString(raw, [
      "translation",
      "sentenceZh",
      "sentence_zh",
      "exampleZh",
      "example_zh",
      "zh",
    ]),
  );
  if (!sentence && !translation) return null;
  return { sentence, translation };
}

function normalizeSense(raw) {
  if (!raw || typeof raw !== "object") return null;
  const sense = {
    pos: collapse(firstString(raw, ["pos", "partOfSpeech", "part_of_speech"])),
    meaning: collapse(firstString(raw, ["meaning", "definition", "meaningZh", "meaning_zh"])),
    examples: [],
  };

  const examples = Array.isArray(raw.examples)
    ? raw.examples
    : Array.isArray(raw.exampleSentences)
      ? raw.exampleSentences
      : Array.isArray(raw.sentences)
        ? raw.sentences
        : [];
  for (const item of examples) {
    const example = normalizeExample(item);
    if (example) sense.examples.push(example);
  }
  // Legacy flat sense shape: { pos, meaning, sentence, translation }.
  const legacy = normalizeExample(raw);
  if (
    legacy &&
    !sense.examples.some(
      (example) =>
        example.sentence === legacy.sentence && example.translation === legacy.translation,
    )
  ) {
    sense.examples.push(legacy);
  }

  if (!sense.pos && !sense.meaning && !sense.examples.length) return null;
  return sense;
}

/** Normalize aliases, multi-sense data and legacy flat entries. */
export function normalizeEntry(raw, fallbackWord = "") {
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      throw new Error("模型返回的不是 JSON 对象");
    }
  }
  if (!raw || typeof raw !== "object") throw new Error("模型返回的不是 JSON 对象");

  const entry = {
    word: collapse(raw.word || fallbackWord),
    phonetic: collapse(firstString(raw, ["phonetic", "ipa", "pronunciation"])),
    didYouMean: collapse(
      firstString(raw, ["didYouMean", "did_you_mean", "spellingSuggestion", "suggestion"]),
    ),
    senses: [],
    collocation: collapse(firstString(raw, ["collocation", "collocations", "chunks"])),
    usage: collapse(firstString(raw, ["usage", "note", "usageNote", "usage_note"])),
  };

  const senseSource = Array.isArray(raw.senses)
    ? raw.senses
    : Array.isArray(raw.definitions)
      ? raw.definitions
      : [];
  for (const item of senseSource) {
    const sense = normalizeSense(item);
    if (sense) entry.senses.push(sense);
  }

  // Legacy flat model output: { pos, meaning, sentence, translation }.
  if (!entry.senses.length) {
    const legacy = normalizeSense(raw);
    if (legacy && (legacy.meaning || legacy.examples.length)) entry.senses.push(legacy);
  }

  if (!entry.word) entry.word = collapse(fallbackWord);
  const exampleCount = entry.senses.reduce((total, sense) => total + sense.examples.length, 0);
  if (!exampleCount) throw new Error("模型没有返回例句（senses[].examples）");
  if (!entry.senses.some((sense) => sense.meaning)) {
    entry.senses[0].meaning = entry.senses[0].meaning || "（模型未返回释义，请手动补充）";
  }
  if (entry.didYouMean) {
    entry.didYouMean = entry.didYouMean.replace(/^["'“”‘’]+|["'“”‘’]+$/g, "").trim();
    if (entry.didYouMean.toLowerCase() === entry.word.toLowerCase()) entry.didYouMean = "";
  }

  if (entry.phonetic && !/^[/\[].*[/\]]$/.test(entry.phonetic)) {
    entry.phonetic = `/${entry.phonetic}/`;
  }
  return entry;
}

function createLinkedSignal(externalSignal, timeoutMs) {
  const controller = new AbortController();
  let timer = null;

  const abortFromExternal = () => {
    controller.abort(externalSignal?.reason || new DOMException("已取消", "AbortError"));
  };

  if (externalSignal) {
    if (externalSignal.aborted) abortFromExternal();
    else externalSignal.addEventListener("abort", abortFromExternal, { once: true });
  }
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      controller.abort(new DOMException("请求超时", "TimeoutError"));
    }, timeoutMs);
  }

  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", abortFromExternal);
    },
  };
}

async function readError(response) {
  const text = await response.text().catch(() => "");
  try {
    const data = JSON.parse(text);
    return data?.error?.message || data?.message || text || `HTTP ${response.status}`;
  } catch {
    return text || `HTTP ${response.status}`;
  }
}

async function chatCompletion({ config, messages, signal, maxTokens }) {
  const model = String(config.model || "").trim();
  if (!model) throw new Error("尚未填写模型名称");
  const endpoint = chatEndpoint(config.baseUrl);
  const timeoutMs = Number(config.timeoutMs) || DEFAULT_LLM.timeoutMs;
  const linked = createLinkedSignal(signal, timeoutMs);
  const headers = { "Content-Type": "application/json" };
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;

  const body = {
    model,
    messages,
    temperature: Number.isFinite(Number(config.temperature)) ? Number(config.temperature) : 0.7,
    max_tokens: Number(maxTokens) || Number(config.maxTokens) || DEFAULT_LLM.maxTokens,
    stream: false,
  };

  let response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: linked.signal,
    });
  } catch (error) {
    linked.cleanup();
    if (error.name === "AbortError") {
      if (linked.signal.reason?.name === "TimeoutError") {
        throw new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒）`);
      }
      throw error;
    }
    throw new Error(
      `无法连接 LLM 接口：${error.message}。常见原因是网络不可达，或该接口未允许浏览器跨域（CORS）。`,
    );
  }

  if (!response.ok) {
    const detail = await readError(response);
    linked.cleanup();
    throw new Error(`LLM 接口错误（HTTP ${response.status}）：${detail}`);
  }

  let data;
  try {
    data = await response.json();
  } catch (error) {
    linked.cleanup();
    if (error.name === "AbortError") {
      if (linked.signal.reason?.name === "TimeoutError") {
        throw new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒）`);
      }
      throw error;
    }
    throw new Error("LLM 接口返回的不是 JSON");
  }
  linked.cleanup();

  let content = data?.choices?.[0]?.message?.content;
  if (Array.isArray(content)) {
    content = content.map((part) => (typeof part === "string" ? part : part?.text || "")).join("");
  }
  if (!content) {
    const detail = data?.error?.message || data?.message || "choices[0].message.content 为空";
    throw new Error(`LLM 返回异常：${detail}`);
  }

  return {
    content,
    usage: data.usage || null,
    model: data.model || body.model,
  };
}

/**
 * Generate one card. Throws with a user-readable message on failure.
 * @returns {Promise<{entry: object, usage: object|null, model: string}>}
 */
export async function generateEntry({ config, word, context = "", avoidSentence = "", signal }) {
  const target = collapse(word);
  if (!target) throw new Error("单词为空");
  const messages = buildMessages({ word: target, context, avoidSentence });
  const result = await chatCompletion({ config, messages, signal });
  const raw = parseJsonLoose(result.content);
  const entry = normalizeEntry(raw, target);
  // Keep the user's spelling as the card headword; the model sometimes adds articles.
  entry.word = target;
  return { entry, usage: result.usage, model: result.model };
}

/** Test the endpoint. Tries /models, then a minimal chat request. */
export async function testLlmConnection(config) {
  const headers = {};
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
  const timeoutMs = Math.min(Number(config.timeoutMs) || 20000, 20000);
  const linked = createLinkedSignal(null, timeoutMs);
  try {
    const response = await fetch(modelsEndpoint(config.baseUrl), {
      headers,
      signal: linked.signal,
    });
    if (response.ok) {
      const data = await response.json().catch(() => ({}));
      const count = Array.isArray(data?.data) ? data.data.length : 0;
      return { ok: true, message: count ? `连接成功，可用模型 ${count} 个` : "连接成功" };
    }
    if (![401, 403, 404, 405].includes(response.status)) {
      return { ok: false, message: `HTTP ${response.status}：${await readError(response)}` };
    }
  } catch (error) {
    if (error.name === "AbortError") return { ok: false, message: "连接超时" };
    return { ok: false, message: `无法连接：${error.message}` };
  } finally {
    linked.cleanup();
  }

  // Some OpenAI-compatible servers do not expose /models; make a 1-token call.
  try {
    const result = await chatCompletion({
      config,
      messages: [{ role: "user", content: "Reply with OK." }],
      maxTokens: 2,
    });
    return { ok: true, message: `连接成功（${result.model}）` };
  } catch (error) {
    return { ok: false, message: error.message };
  }
}
