# Anki 词卡工坊

> 本地浏览器运行的 Anki 单词录入与“特征例句”生成工具。纯 HTML / CSS / Vanilla JS，无 Node 构建，无后端数据库。

输入单词后，工具调用 OpenAI 兼容接口生成多义项释义、每个义项 2–3 个极简特征例句、翻译、搭配与易错点；同时用三份词表做分级，把 `zk16k` / `lm3k_core` / `gk35k` 标签和精确的灰字 / 红字提示写进卡片背面；最后通过 AnkiConnect 入库，或导出 TSV。录入阶段还提供离线拼写纠错和 Anki 目标牌组查重，避免拼错词或重复建卡。

---

## 快速开始

### Windows

1. 保持目录结构完整，双击 `start.bat`。
2. 命令行窗口会启动 `http://localhost:18888/` 的本地服务并打开浏览器。
3. **不要关闭命令行窗口**；否则页面刷新后词表与脚本会加载失败。
4. 在页面右上角“设置”里填写 LLM 接口与 Anki 配置。

不要直接双击 `index.html`：浏览器对 `file://` 的 `fetch` 限制会导致 `wordlists/*.txt` 无法加载。

### 手动启动（任意系统）

在项目根目录运行任意静态服务器，例如：

```bash
python3 -m http.server 18888
```

然后打开 `http://localhost:18888/`。内置 `start.bat` 使用 PowerShell `System.Net.HttpListener`，已为 `.txt`、`.json` 配置 UTF-8 MIME。

---

## 配置 LLM

设置 → LLM 接口：

| 字段 | 说明 |
|---|---|
| Base URL | 填到版本路径，如 `https://api.openai.com/v1`；程序自动追加 `/chat/completions`。也接受完整的 `/chat/completions` 地址。 |
| API Key | 作为 `Authorization: Bearer <key>` 发送。默认只存 sessionStorage；勾选“记住”才写入 localStorage。 |
| 模型 | 任意支持 Chat Completions 的模型名。 |
| Temperature | 默认 0.7。 |
| 最大输出 tokens | 默认 1600；多义项卡片输出较长，建议不要低于 1200。 |
| 超时 | 默认 60 秒。 |

**CORS 是关键限制。** 浏览器直接请求 LLM 服务，服务端必须允许本页来源。若控制台出现 `Failed to fetch` 且网络正常，通常是该服务商未返回 CORS 头；需要换用允许浏览器调用的服务，或自行加本地代理。本工具不代管 API Key，也不经过第三方服务器。

生成结果要求为 JSON：

```json
{
  "word": "light",
  "phonetic": "/laɪt/",
  "didYouMean": "",
  "senses": [
    {
      "pos": "n.",
      "meaning": "光；光线；灯",
      "examples": [
        {
          "sentence": "Turn on the light in the dark room.",
          "translation": "把黑屋子里的灯打开。"
        },
        {
          "sentence": "The sun gives us warm light.",
          "translation": "太阳给了我们温暖的光。"
        }
      ]
    },
    {
      "pos": "adj.",
      "meaning": "轻的；浅色的",
      "examples": [
        {
          "sentence": "A feather is very light.",
          "translation": "羽毛非常轻。"
        }
      ]
    }
  ],
  "collocation": "turn on the light / light blue",
  "usage": "作名词表示“光线”时不可数；表示“灯”时可数。"
}
```

`senses` 覆盖主要义项，每个义项建议 2–3 个极简例句；`didYouMean` 只在输入明显拼错时返回正确拼写，否则为空字符串。模型返回 Markdown 代码围栏、前后说明或多余文本时，程序会提取第一个平衡的 JSON 对象；旧版扁平字段（`pos` / `meaning` / `sentence` / `translation`）仍能解析并自动迁移。缺字段会给出可读错误，不会静默写入空卡片。

---

## 配置 AnkiConnect

1. Anki 中安装 [AnkiConnect](https://ankiweb.net/shared/info/2055492159)（代码 `2055492159`），重启 Anki。
2. 打开 Anki → 工具 → 插件 → AnkiConnect → 配置，把本页来源加入 `webCorsOriginList`：

```json
{
  "webCorsOriginList": [
    "http://localhost",
    "http://localhost:18888"
  ]
}
```

3. 保存并重启 Anki。
4. 页面设置中填 `http://127.0.0.1:8765`，点“刷新牌组 / 字段”，选择牌组、笔记类型、正面/背面字段。

字段映射只使用两个字段：正面（仅单词本身，纯文本、无 HTML、无音标）与背面（提示 + 音标 + 全部义项、例句、翻译、搭配、用法）。正面刻意与手动输入单词完全一致，以保留 Anki 原生第一字段查重。其余字段留空。AnkiConnect 默认地址是 `127.0.0.1:8765`；如果浏览器报 CORS 或连接失败，先确认 Anki 正在运行、插件已启用、白名单包含 `http://localhost:18888`。

---

## 拼写检查

单卡输入框、批量输入框以及例句编辑框都启用浏览器英文拼写检查（`spellcheck="true" lang="en"`）。此外，页面加载三份词表后会合并出本地拼写词典（含词形还原结果），对未精确命中的单词用 **Damerau-Levenshtein 编辑距离 1–2**（漏字母、多字母、替换、相邻颠倒）找出最多 5 个候选：

- 单卡输入区下方显示“未在核心词表找到，是否想输入：[friend] [fried]”；
- 队列卡片里同样显示候选词，点击后立即替换单词、重算分级标签并重新触发 Anki 查重；
- 候选排序优先距离更小，其次 1600 / Longman 词，再是 3500 词；
- 词表外的合法词（如 `resilient`）只提示、不阻止，可直接继续生成；没有候选时显示“可保留原词继续”。

LLM 返回的 `didYouMean` 是第二道兜底：若模型认为输入明显拼错，卡片顶部显示“LLM 提示可能拼错，建议改为 `xxx`”，点击后才会替换单词并重新生成，不会擅自修改输入。

---

## Anki 查重与冲突处理

新卡片的正面字段只写入纯单词（例如 `resilient`），音标位于背面。为兼容历史卡片（旧版正面曾是 `单词 + 音标`，例如 `resilient /rɪˈzɪliənt/`），`AnkiClient.findDuplicateNotes()` 仍会剥离 HTML 与音标后再比对：

1. 用 `findNotes` 按 `deck:"<牌组>" Front:<词>*` 查询目标词及其词形还原候选；
2. 用 `notesInfo` 读取候选笔记的实际正面字段；
3. 剥离 HTML 标签与 `/.../`、`[...]` 音标后提取主词头，再做忽略大小写、忽略首尾空格的比对，避免 `car` 误匹配 `card`，也避免音标导致漏检。

AnkiConnect 在线时，单词加入队列会自动后台查重；队列卡片显示醒目的“Anki 中已存在”徽标，点击可查看原有正面文本与标签。也可在卡片顶部点“检查 Anki 重复”手动复核。入库时：

- **单张**：若目标牌组已有该词且尚未绑定 `noteId`，弹窗提供 `覆盖更新` / `跳过` / `仍新建卡片`。覆盖会调用 `updateNoteFields`，并重建受管标签（`zk16k` / `lm3k_core` / `gk35k`），同时保留用户在 Anki 中的自定义标签。
- **批量**：先扫描全部待入库条目的重复状态；若存在重复，弹窗列出重复单词，支持 `覆盖所有重复项` / `跳过所有重复项` / `仅先入库无冲突项`。

---

## 分级逻辑（迁移自 anki-vocab-grader）

三份词表位于 `wordlists/`：

- `1600.txt`：中考核心 1600 词；
- `3500.txt`：高考 3500 词；
- `LONGMAN3000.txt`：Longman Communication 3000 OCR 文本（S1–S3 / W1–W3）。

`js/grader.js` 是参考项目 `process_deck.py` 的 1:1 前端移植，包括：

- Longman OCR 状态机解析：词条与词性/频级粘连、跨行、`W1 → Wl/WI/VV1` 等误识；
- 1600 / 3500 词表音标前词头提取、`a (an)`、`afterward(s)`、`grey / gray`、`bike = bicycle` 等写法；
- 保守词形还原：不规则动词/复数/形容词、be 动词变体、常见缩写、规则复数/过去式/现在分词；多词短语与连字符词只做精确匹配；
- 原形命中优先，原形不中才尝试词元；
- 受管标签重建和用户标签保留规则；
- 精确的提示 HTML 与顺序。

| 命中 | 标签 | 背面顶部提示 |
|---|---|---|
| 1600 词 | `zk16k` | 红字：`中小学1600词（必须掌握听说读写）` |
| Longman 目标频级（默认 S1 / W1） | `lm3k_core` | 灰字：`Longman Core (S1, W1)` |
| 3500 词 | `gk35k` | 无视觉提示 |

灰字与红字可同时出现，顺序固定为**灰字在上、红字在下**，然后才是卡片正文。提示使用内联样式，迁移自原脚本：

```html
<div style="color: #888888; font-size: 0.9em; margin-bottom: 4px;">Longman Core (S1, W1)</div>
<div style="color: red; font-weight: bold; margin-bottom: 8px;">中小学1600词（必须掌握听说读写）</div>
```

Longman 目标频级可在设置中勾选 S1–S3 / W1–W3；默认 `S1 + W1`，与参考项目一致。

---

## 使用流程

1. **单张生成**：输入单词（可选义项/语境），点“生成卡片”或按 `Ctrl + Enter`。
2. **手动新建**：没有 API 时也能先建空卡片；字段编辑区按“义项”组织，每个义项可加多个例句，点“添加义项 / 添加例句”即可扩展。
3. **批量加入**：每行一个单词；支持 `1. word`、`- word` 形式，自动去重。点“生成全部”后按顺序调用接口。
4. **校对**：卡片预览分正面/背面，背面按义项顺序列出全部例句；字段编辑区修改后实时更新预览和分级。若例句未包含目标词（含标准屈折形式）或例句少于 2 个，会显示警告。
5. **入库**：单张“添加到 Anki”或“全部入库”。已入库后修改字段，按钮变为“同步修改”，通过 `updateNoteFields` / `updateNoteTags` 更新，不会重复建卡；遇到同名词可选择覆盖 / 跳过 / 新建。
6. **导出 / 复制**：正面复制为纯单词文本，背面复制为富文本（粘贴进 Anki 保留 HTML）；TSV 导出第 1 列同样只含纯单词，3 列格式带 Anki 导入头。

队列、生成结果、字段编辑与设置保存在 localStorage；刷新不会丢失。Anki 笔记不会被“清空队列”操作删除。

### 卡片数据结构与旧数据迁移

当前条目使用多义项结构：

```json
{
  "word": "light",
  "phonetic": "/laɪt/",
  "didYouMean": "",
  "senses": [
    {
      "pos": "n.",
      "meaning": "光；光线；灯",
      "examples": [
        { "sentence": "Turn on the light in the dark room.", "translation": "把黑屋子里的灯打开。" }
      ]
    }
  ],
  "collocation": "turn on the light / light blue",
  "usage": "作名词表示“光线”时不可数；表示“灯”时可数。"
}
```

读取旧版 localStorage 时，扁平的 `pos` / `meaning` / `sentence` / `translation` 会自动迁移成单个 `sense` + 单个 `example`；旧队列、分级结果和 `noteId` 都保留。写回 localStorage 后统一使用新结构。

---

## 目录结构

```text
AddAnkiEnCard/
├── index.html            # 主界面
├── css/
│   └── style.css         # 亮/暗色、响应式布局
├── js/
│   ├── app.js            # 状态、批量队列、持久化、事件
│   ├── grader.js         # 词表解析、词形还原、拼写纠错、标签与提示 HTML
│   ├── llm.js            # OpenAI 兼容接口、多义项 Prompt、JSON 提取
│   └── anki.js           # AnkiConnect、查重、卡片 HTML、TSV、富文本剪贴板
├── wordlists/
│   ├── 1600.txt
│   ├── 3500.txt
│   └── LONGMAN3000.txt
├── start.bat             # Windows 一键启动（PowerShell HttpListener）
└── README.md
```

无打包步骤：浏览器直接加载 ES Modules。`start.bat` 只负责静态文件服务，不参与业务逻辑。

---

## 验证与限制

分级移植已用 Python 参考实现做过逐项比对：

- Longman 词条数 `3146`、1600 词 `1904`、3500 词 `3861` 完全一致；
- 所有词条频级集合、两份词表集合完全一致；
- 10,654 个单词/合成词形的 `lemma_candidates` 顺序与内容完全一致。

已知限制：

- 浏览器 CORS 决定 LLM / AnkiConnect 能否直连，这不是前端代码能绕过的；
- LLM 输出质量依赖模型，例句包含目标词的检查只覆盖原形和内置词形规则；
- 词表来自 OCR，源文本损坏严重处仍可能漏匹配；离线拼写词典也只包含这三份词表及其词元，超纲词只能给候选提示或交给 LLM `didYouMean` 兜底；
- Anki 查重依赖 AnkiConnect 的 `findNotes` 前缀查询；若自定义模板把单词埋在复杂 HTML 中，候选可能查不到，仍以实际正面主词头比对为准；
- 只映射正面/背面两个字段；多字段模板需自行调整 `js/anki.js` 的 `buildCardFields` 与 `app.js` 的 `pushItem`；
- 这是一个本地个人工具，没有账号、同步或云端备份。

## 词表与参考项目

分级规则与三份词表迁移自 [amro01/anki-vocab-grader](https://github.com/amro01/anki-vocab-grader)。词表来源于公开考试大纲与 Longman 词典 OCR 文本，版权归原权利人所有，仅供个人学习研究；公开再分发前请自行确认许可条件。
