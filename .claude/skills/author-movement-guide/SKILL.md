---
name: author-movement-guide
description: Author or revise score-grounded classical music movement guides for fermata — form.json, motifs.json (Schema v2), commentary.json, optional guide/direction.json (Schema v2), and optional i18n/zh-CN.json — using objective score fact extraction and hard xcheck_cards.py verification. Use when the user asks to write, annotate, or refine motifs, form sections, listening commentary, or score direction (写动机、写导赏、标注曲式、写分镜、生成导赏包) for a movement.
---

# Author Movement Guide (`author-movement-guide`)

为 `fermata` 的某个乐章编写或修订**有总谱事实依据的曲式、动机（Schema v2）、分级导赏与可选导播分镜（`direction.json` v2）**，并通过 `xcheck_cards.py` 硬门禁校验闭环。

## 核心原则

- **主观判断归 Agent，客观事实归总谱**：动机的取舍、命名、戏剧角色与导赏叙事由音乐学判断决定；但**每一个小节号、调号变化、排练号、乐器进入点都必须来自真实总谱**，严禁凭记忆猜“第 17 小节木管进入”。
- **语义寻址 vs 精确声部寻址严格分层**：
  - `commentary.json` 继续使用 [schemas/common.schema.json](../../../schemas/common.schema.json) 定义的标准 `OrchestralFamilyId` 和 `InstrumentId`；
  - `motifs.json`（Schema v3）与可选 `guide/direction.json`（Schema v2）统一使用来自 `inspect_score_facts.py` 的精确 MusicXML 物理 `StaffRef`（如 `P11` / `P14#1`），并用 `staffRosterHash` 绑定总谱版本；`motifs.json` 同时携带由 `staves` 严格推导的 `target`（供缩编谱与 BeatMap 投影，`xcheck_cards.py` 强制校验二者零漂移）。
- **英文为规范默认源**：所有 `guide/*.json` 均以英文编写；中文内容严格放在稀疏纯文本 sidecar `i18n/zh-CN.json` 中，绝不写入任何结构字段（`direction.json` 不进 i18n）。

---

## 1. 先提取总谱客观事实、转译音高并检索动机（强制第一步）

动手写任何 JSON 前，先用 `inspect_score_facts.py` 的三个确定性子命令提取真实总谱事实（严禁仅凭“非休止小节区间”猜动机）：

```bash
# 1) 提取 staffRosterHash、物理 StaffRef、拍号/调号变化与非休止区间
uv --directory pipeline run --frozen python inspect_score_facts.py roster \
  --movement <movement_dir> --json

# 2) 转译关键乐段的真实演奏音高、时值与分声部（voice）时间线
uv --directory pipeline run --frozen python inspect_score_facts.py transcribe \
  --movement <movement_dir> --staves P11,P14 --start 138:3 --end 150:1 --pitch concert --ties merge

# 3) 用原型动机在全总谱全声部做确定性检索（interval-rhythm / exact / contour-rhythm / rhythm / approximate）
uv --directory pipeline run --frozen python inspect_score_facts.py match \
  --movement <movement_dir> --seed-staff P14 --seed-voice 1 --start 0:1 --end 12:1 \
  --mode interval-rhythm --transposition any
```

重点核对输出中的：
- 规范小节范围（含弱起 `m.0` 或从 `m.1` 起）及末尾哨兵 `terminalEndAnchor`（`m = totalMeasures + 1`）
- `staffRosterHash` 与 `staffRoster`（每条物理谱表的精确 `ref`、`topology`、`rigidGroup` 与非桥接发声区间 `exactActiveRuns`）
- 拍号/调号变化小节与排练号（作为 `form.json` 与 `commentary.json` 的锚点）
- `transcribe` 与 `match` 给出的逐音符演奏声部、精确起始/终止拍位（含弱起分数拍如 `138:3`、`138:3.75`）与所有齐奏/再现声部

---

## 2. 编写 `guide/form.json`

- 顶层 `sections` 必须**连续、无重叠、完整覆盖** `[min_m, max_m]`；每个 `section` 下的 `subs` 同样连续覆盖父区间。
- 色彩沿用博物墨色系（低饱和、沉静高雅，如 `#2b7a9b`, `#5d7b61`, `#8b5a3c`, `#a87b2d`, `#7c5278`）。

---

## 3. 编写 `guide/motifs.json`（Schema v3 · 音符级精确动机标注）

严格遵守 [schemas/guide.schema.json](../../../schemas/guide.schema.json) 的 `MotifsFile`（`schemaVersion: 3`）：
- **动机 vs 曲式严格分离**：只标**可凭音高/音程/节奏轮廓直接辨认的乐思、主题或节奏细胞**；严禁把 20–50 小节的整段曲式、织体或情绪高潮当成一条动机（单条 `occurrence` 硬上限 ≤ 16 小节）。
- **数量克制**：单个乐章提炼 **3–5 个**核心动机，每条动机指定一个规范原型 `prototypeId`（必须是本动机 `occurrences` 内的某条 ID）。
- **字段规范**：
  - 顶层必填 `"schemaVersion": 3` 与来自 Step 1 的 16 位 hex `"staffRosterHash"`；
  - `occurrences` 须按 `(startTick, id)` 时间顺序排列，且 `id` 在整个乐章内全局唯一；
  - `start` / `end` 严格采用**左闭右开半开区间 `[start, end)`**（缺省 `beat` 恒为 `1`，支持分数拍如 `3.5`，末尾哨兵为 `{ "m": totalMeasures + 1, "beat": 1 }`）；
  - `staves` 必填精确物理 `StaffRef[]`（如 `["P11", "P14"]`、`["P14#1"]`，仅列真正演奏该动机的谱表，绝不把伴奏声部或未独奏的同组乐器混入）；
  - `voices`（可选）：当同一谱表存在多声部（如双声部木管/弦乐）且仅部分声部演奏动机时，显式指定 `{ "P9": ["1"] }`；
  - `target`：由 `staves` + `staffRoster` 严格推导的 `SemanticTarget`（`xcheck_cards.py` 硬校验二者一致）；
  - `role` 标明音乐学角色（`exposition` / `response` / `variation` / `counterpoint` / `fragmentation` / `climax` / `reminiscence` / `coda`）。
- **硬事实对照**：
  - 每一条 `staves` 独立核验发声（覆盖率 ≥ 35%、开头无超 120 tick 空休止、结尾无冗余空小节、内部无 >1.5 小节静默断层）；
  - 同一音符 `(staffRef, voice, onsetTick)` 严禁被两条 occurrence 冲突认领；
  - 若某段音乐是已有原型的精确再现，必须归入原动机，严禁另起新动机 ID（`xcheck_cards.py` 会直接拦截跨原型重复）；
  - 渲染端直接为所属音符（含一致和弦符干与一致连音符杠）着色，不再铺五线谱底色带；避免与实时播放朱砂红高亮（`#d43d1a`）混淆，动机色优先从博物墨色系（`#2b7a9b` / `#8b5a3c` / `#4f7356` / `#9a6d1f` / `#754c78`）中选取。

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
uv --directory pipeline run --frozen python xcheck_cards.py <movement_dir> --json
```

**必须退出码为 0（`"ok": true`）才算完成。** 若报任何 Schema v3、曲式连续性、单谱表发声覆盖率/首尾静默/跨原型重复/音符重叠冲突、`direction.json` 指纹/重叠/静默主角或 i18n 孤立键错误，立即对照 Step 1 的 `transcribe`/`match` 客观事实修正并重跑直到全绿。
