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
  "你的任务是选取单词现代英语中最常用的主要义项（通常 2–3 个，最多 4 个；单一核心义的词可只列 1 个），为每个义项写简短、能体现典型搭配或句法特征且语境能锁定该义项的“特征例句”。",
  "只保留高频、有教学价值的义项，不列生僻、过时、专业或地区变体义项。",
  "例句必须自然、地道、具体、可记忆，避免“I like ...”“This is a ...”这类空泛模板；除目标词外尽量使用常见基础词汇。",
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
      "meaning": "该义项的精炼中文释义，不超过 25 个汉字",
      "examples": [
        {
          "sentence": "特征例句：5–14 个英文单词，用词简单但语境能明确体现当前义项",
          "translation": "例句的简洁自然中文翻译（不超过 35 个汉字），不要扩写解释"
        }
      ]
    }
  ],
  "collocation": "1–2 个高频搭配，用 ' / ' 分隔，例如 make a decision / reach a decision",
  "usage": "一句简洁中文用法提示（不超过 40 个汉字）：点明该词与近义词的区别、常见搭配或中国学习者易错点"
}

多义项与例句要求：
1. senses 只列现代英语中高频、有教学价值的主要义项，按使用频率从高到低排列；通常 2–3 个，最多 4 个；单一核心义的词可只列 1 个。不列生僻、过时、专业或地区变体义项，也不要把同一义项拆成多条重复释义。
2. 每个义项写 2 个特征例句（单一义项可写 2–3 个）；多义项时通常 4–6 个例句，最多 8 个。避免同一场景或句式重复。
3. 例句必须同时满足：
   - 长度 5–14 个英文单词，以简单句或最多一个短从句为主；除目标词外优先使用常见基础词汇，避免冷僻词、专有名词、专业术语和复杂嵌套。
   - 语境能直接锁定当前义项：句中的宾语、搭配、主语或场景应指向该义项，不能写成“包含目标词但看不出具体含义”的空句（例如 letter 表“信”时应有 mail/from/to 等线索，而不是 “I saw a letter.”；theatre 表“戏院”时应有 play/seat/stage 等线索，而不是 “She likes the theatre.”）。
   - 必须包含目标单词原形（优先）或其正确屈折形式；句子完整、自然、地道、语法正确，以句号、问号或感叹号结尾；不要使用中文标点写英文例句。
4. 不要用目标词造定义句或空泛模板句；不要为了凑简单而写生硬的中式英语。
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

  const choice = Array.isArray(data?.choices) ? data.choices[0] : null;
  const message = choice?.message && typeof choice.message === "object" ? choice.message : null;
  const finishReason = choice?.finish_reason ?? null;
  const rawContent = message?.content;
  const contentType =
    rawContent === null ? "null" : Array.isArray(rawContent) ? "array" : typeof rawContent;
  let content = "";
  let contentLength = 0;
  let refusal = typeof message?.refusal === "string" ? message.refusal.trim() : "";

  if (typeof rawContent === "string") {
    content = rawContent;
    contentLength = rawContent.length;
  } else if (Array.isArray(rawContent)) {
    const textParts = [];
    for (const part of rawContent) {
      if (typeof part === "string") {
        textParts.push(part);
      } else if (part && typeof part === "object") {
        if (part.type === "refusal") {
          const partRefusal = typeof part.refusal === "string" ? part.refusal.trim() : "";
          if (partRefusal && !refusal) refusal = partRefusal;
        } else if (typeof part.text === "string") {
          textParts.push(part.text);
        }
      }
    }
    content = textParts.join("");
    contentLength = content.length;
  }

  const hasUsableContent =
    (typeof rawContent === "string" || Array.isArray(rawContent)) && content.trim().length > 0;
  if (!hasUsableContent) {
    const errorInfo = data?.error && typeof data.error === "object" ? data.error : null;
    const completionTokens = data?.usage?.completion_tokens ?? null;
    const reasoningTokens =
      data?.usage?.completion_tokens_details?.reasoning_tokens ??
      data?.usage?.reasoning_tokens ??
      null;
    const totalTokens = data?.usage?.total_tokens ?? null;
    const reasoningContentLength =
      typeof message?.reasoning_content === "string" ? message.reasoning_content.length : 0;
    const reasoningLength =
      typeof message?.reasoning === "string" ? message.reasoning.length : 0;
    const hasReasoning =
      typeof message?.reasoning_content === "string" ||
      typeof message?.reasoning === "string" ||
      (reasoningTokens !== null && Number(reasoningTokens) > 0);
    const messageKeys = message ? Object.keys(message) : [];
    const diagnostics = {
      httpStatus: response.status,
      model: data?.model || body.model || null,
      finishReason,
      maxTokens: body.max_tokens,
      completionTokens,
      reasoningTokens,
      totalTokens,
      messageKeys,
      contentType,
      contentLength,
      reasoningContentLength,
      reasoningLength,
      refusal: refusal || null,
      error: errorInfo
        ? {
            code: errorInfo.code ?? null,
            type: errorInfo.type ?? null,
            message: errorInfo.message ?? null,
          }
        : null,
    };

    let detail;
    if (errorInfo?.message || data?.message) {
      detail = errorInfo?.message || data?.message;
    } else if (refusal) {
      detail = `模型拒绝回答：${refusal}`;
    } else if (!choice) {
      detail = "choices 为空或缺少 choices[0]";
    } else if (!message) {
      detail = "choices[0].message 缺失";
    } else if (
      rawContent !== null &&
      rawContent !== undefined &&
      typeof rawContent !== "string" &&
      !Array.isArray(rawContent)
    ) {
      detail = `choices[0].message.content 类型异常（${contentType}）`;
    } else {
      detail = "choices[0].message.content 为空";
    }

    const errorSummary = errorInfo
      ? [errorInfo.code, errorInfo.type, errorInfo.message].filter(Boolean).join(" / ") || "有"
      : "无";
    const summary = [
      `HTTP ${response.status}`,
      `model=${diagnostics.model ?? "未知"}`,
      `finish_reason=${finishReason ?? "未知"}`,
      `max_tokens=${body.max_tokens}`,
      `completion_tokens=${completionTokens ?? "未知"}`,
      `reasoning_tokens=${reasoningTokens ?? "未知"}`,
      `total_tokens=${totalTokens ?? "未知"}`,
      `message keys=[${messageKeys.join(", ")}]`,
      `content=${contentType}(${contentLength})`,
      `reasoning_content=${reasoningContentLength}`,
      `reasoning=${reasoningLength}`,
      `refusal=${refusal || "无"}`,
      `error=${errorSummary}`,
    ].join("，");
    const lengthHint =
      finishReason === "length" && hasReasoning
        ? "输出额度可能被思考过程耗尽，请提高 max_tokens 或关闭/降低思考模式"
        : "";
    const error = new Error(
      `LLM 返回异常：${detail}\n诊断：${summary}${lengthHint ? `\n${lengthHint}` : ""}`,
    );
    error.diagnostics = diagnostics;
    console.error("LLM 返回异常诊断", diagnostics);
    throw error;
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
