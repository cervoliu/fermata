---
name: author-movement-guide
description: Author or revise score-grounded classical music movement guides for fermata — form.json, motifs.json (Schema v2), commentary.json, optional guide/direction.json (Schema v2), and optional i18n/zh-CN.json — using objective score fact extraction and hard xcheck_cards.py verification. Use when the user asks to write, annotate, or refine motifs, form sections, listening commentary, or score direction (写动机、写导赏、标注曲式、写分镜、生成导赏包) for a movement.
---

# Author Movement Guide (`author-movement-guide`)

为 `fermata` 的某个乐章编写或修订**有总谱事实依据的曲式、动机（Schema v2）、分级导赏与可选导播分镜（`direction.json` v2）**，并通过 `xcheck_cards.py` 硬门禁校验闭环。

## 核心原则

- **主观判断归 Agent，客观事实归总谱**：动机的取舍、命名、戏剧角色与导赏叙事由音乐学判断决定；但**每一个小节号、调号变化、排练号、乐器进入点都必须来自真实总谱**，严禁凭记忆猜“第 17 小节木管进入”。
- **语义寻址 vs 精确导演寻址严格分层**：
  - `motifs.json` 与 `commentary.json` 只使用 [schemas/common.schema.json](../../../schemas/common.schema.json) 定义的标准 `OrchestralFamilyId` 和 `InstrumentId`，确保同一份导赏在缩编谱与完整总谱上都能投影；
  - 可选 `guide/direction.json`（Schema v2）专门负责完整总谱的**精确导演意图**（仅接受来自 `inspect_score_facts.py` 的 MusicXML `StaffRef`，如 `P14` / `P14#1`，并用 `staffRosterHash` 绑定总谱版本）。
- **英文为规范默认源**：所有 `guide/*.json` 均以英文编写；中文内容严格放在稀疏纯文本 sidecar `i18n/zh-CN.json` 中，绝不写入任何结构字段（`direction.json` 不进 i18n）。

---

## 1. 先提取总谱客观事实（强制第一步）

动手写任何 JSON 前，先对权威总谱（优先 `score/full.mxl` + `score/study.reduction-map.json`，若无则用 `score/study.musicxml`）跑事实提取（加 `--json` 可获得完整 `staffRoster` 与 `staffRosterHash`）：

```bash
uv --directory pipeline run --frozen python inspect_score_facts.py \
  <movement_dir>/score/full.mxl \
  --reduction-map <movement_dir>/score/study.reduction-map.json --json
```

重点核对输出中的：
- 规范小节范围（含弱起 `m.0` 或从 `m.1` 起）及末尾哨兵 `terminalEndAnchor`（`m = totalMeasures + 1`）
- `staffRosterHash` 与 `staffRoster`（每条谱表的精确 `ref`、`topology`、`rigidGroup` 与非桥接发声区间 `exactActiveRuns`）
- 拍号/调号变化小节与排练号（作为 `form.json` 与 `commentary.json` 的锚点）
- 每件标准乐器的非休止连续区间（作为 `motifs.json` 每个 `occurrence` 的硬边界）

---

## 2. 编写 `guide/form.json`

- 顶层 `sections` 必须**连续、无重叠、完整覆盖** `[min_m, max_m]`；每个 `section` 下的 `subs` 同样连续覆盖父区间。
- 色彩沿用博物墨色系（低饱和、沉静高雅，如 `#2b7a9b`, `#5d7b61`, `#8b5a3c`, `#a87b2d`, `#7c5278`）。

---

## 3. 编写 `guide/motifs.json`（Schema v2）

严格遵守 [schemas/guide.schema.json](../../../schemas/guide.schema.json) 的 `MotifsFile`（`schemaVersion: 2`）：
- **数量克制**：单个乐章提炼 **3–6 个**听众一听就能辨认、贯穿全乐章的视觉/听觉动机，避免堆砌琐碎分析标签。
- **字段规范**：
  - `occurrences`（非 `spans`），每个条目包含稳定的 `id`（如 `M1-1`, `M1-2`）；
  - `start` / `end` 使用 `ScoreAnchor`（`{ "m": <int>, "beat"?: <number> }`，拍号采用 1-based，弱起小节 `m: 0` 同样从 `beat: 1` 起）；
  - `target` 使用 `SemanticTarget`（`{ "families": [...], "instruments"?: [...] }`），严格从 `common.schema.json` 的 28 个标准 `InstrumentId` 中取值；
  - `role` 标明音乐学角色（`exposition` / `response` / `variation` / `counterpoint` / `fragmentation` / `climax` / `reminiscence` / `coda`）。
- **事实对照**：逐条核对每个 `occurrence` 的 `start.m..end.m` 在 Step 1 的 `Instrument Active Measure Runs` 中确实有音（非休止覆盖率 ≥ 50%，开头不得连续 3+ 小节全休止；极少数刻意留白段落才允许标 `"allowSparse": true`）。

---

## 4. 编写 `guide/commentary.json`

- 每条 `entry` 锚定到真实 `sectionId` 与 `mStart..mEnd`，关联本段出现的 `motifIds`。
- `focus` 使用与 `motifs.json` 一致的 `SemanticTarget`（`families` + `instruments`），绝不写 `P1`/`P3` 等 XML ID。
- **分级双轨写法**：
  - `beginner`：具象画面、情绪与听觉抓手，零晦涩术语，2–3 句精炼文字，适合 16:9 成片同步阅读；
  - `advanced`：准确乐理术语、排练号、调性/配器手法与版本考据（可附 `refs`）。

---

## 5. 可选精确导播分镜（`guide/direction.json`，Schema v2）

由于 v3 引擎已将 `motifs.json` 与 `commentary.json` 视为一等覆盖需求并具备局部排版与外声部保护，**常规段落无需手写分镜**。仅当需要精确导演构图（例如「某几小节锁定特定独奏席位」「某高潮强切全奏全景」「反复第二遍换视角」或「克制地只展示四部弦乐」）时，编写稀疏或整乐章 `guide/direction.json`，严格遵守 [schemas/guide.schema.json](../../../schemas/guide.schema.json) 的 `DirectionFile`：

- 顶层必填 `"schemaVersion": 2`、来自 Step 1 的 `"staffRosterHash"`（16 位 hex）与非空 `"shots"`；
- 每个 shot 遵循半开区间 `[start, end)`（缺省 `beat` 恒为 `1`，末尾哨兵为 `totalMeasures + 1`），兼容 `pass` 下严禁重叠；
- `intent` 缺省为 `"focus"`（必填精确 `primary` `StaffRef`，如 `"P14#1"` / `"P26"`，大谱表如竖琴仅写 `"P24"`；禁止写 `"horn"` 等语义词）；`"overview"` 禁止写 `primary`/`context`/`fill`/`allowSilent`；
- `fill` 默认 `"none"`（严格只展示 `primary` + 装得下的 `context`）；做「锁死 1–2 个主角、其余交给自动导播补全」的外科手术式覆盖时显式写 `"fill": "auto"`；
- `transition` 仅支持 `"auto"`（默认）或 `"cut"`（绝不写录音相关的秒数）；
- 若某个 `primary` 在整个 `[start, end)` 区间内零发声，需显式 `"allowSilent": true` 并写明非空 `"note"`。

---

## 6. 可选中文 Sidecar（`i18n/zh-CN.json`）

若 `work.json` 声明了 `"zh-CN"`：
- 严格遵循纯文本白名单（`motifs.<id>.occurrences.<occId>.note`、`commentary.<id>.{beginner,advanced}` 等），绝不复制 `mStart`/`mEnd`/`target`/`color` 等结构字段。
- 确保每个翻译键的 ID 与规范英文 JSON 一一对应，无孤立键。

---

## 7. 硬门禁闭环校验（完成前必跑）

```bash
uv --directory pipeline run --frozen python xcheck_cards.py <movement_dir>
```

**必须退出码为 0（`[xcheck] OK`）才算完成。** 若报任何 Schema、连续性、声部覆盖率不足、开头空休止、`direction.json` 指纹/重叠/静默主角或 i18n 孤立键错误，立即对照 Step 1 的 Score Fact Sheet 修正并重跑直到全绿。
