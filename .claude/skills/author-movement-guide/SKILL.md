---
name: author-movement-guide
description: Author or revise score-grounded classical music movement guides for fermata — form.json, motifs.json (Schema v3), commentary.json, optional guide/harmony.json (key areas and cadences), optional guide/direction.json (Schema v2), and optional i18n/zh-CN.json — using objective score fact extraction and hard xcheck_cards.py verification. Use when the user asks to write, annotate, or refine motifs, form sections, listening commentary, or score direction (写动机、写导赏、标注曲式、标调性与终止式、写分镜、生成导赏包) for a movement.
---

# Author Movement Guide (`author-movement-guide`)

为 `fermata` 的某个乐章编写或修订**有总谱事实依据的曲式、动机（Schema v3）、分级导赏与可选导播分镜（`direction.json` v2）**，并通过 `xcheck_cards.py` 硬门禁校验闭环。

## 核心原则

- **主观判断归 Agent，客观事实归总谱**：动机的取舍、命名、戏剧角色与导赏叙事由音乐学判断决定；但**每一个小节号、调号变化、排练号、乐器进入点都必须来自真实总谱**，严禁凭记忆猜“第 17 小节木管进入”。
- **语义寻址 vs 精确声部寻址严格分层**：
  - `commentary.json` 继续使用 [schemas/common.schema.json](../../../schemas/common.schema.json) 定义的标准 `OrchestralFamilyId` 和 `InstrumentId`；
  - `motifs.json`（Schema v3）与可选 `guide/direction.json`（Schema v2）统一使用来自 `inspect_score_facts.py` 的精确 MusicXML 物理 `StaffRef`（如 `P11` / `P14#1`），并用 `staffRosterHash` 绑定总谱版本；`motifs.json` 同时携带由 `staves` 严格推导的 `target`（供缩编谱与语义回退，`xcheck_cards.py` 强制校验二者零漂移）。
- **英文为规范默认源**：所有 `guide/*.json` 均以英文编写；中文内容严格放在稀疏纯文本 sidecar `i18n/zh-CN.json` 中，绝不写入任何结构字段（`direction.json` 不进 i18n）。

---

## 1. 先提取总谱客观事实、转译音高并检索动机（强制第一步）

先从仓库根目录运行以下命令。将 `mvt_dir` 设为乐章目录的绝对路径，确认 `roster` 的 `score` 指向本版总谱。后两条命令以勃三第三乐章为例，使用时替换为本曲实际的谱表、声部和拍位。

```bash
# 1) 提取 staffRosterHash、物理 StaffRef、拍号/调号变化与非休止区间
uv --directory pipeline run --frozen python inspect_score_facts.py roster \
  --movement "$mvt_dir" --json

# 2) 转译关键乐段的真实演奏音高、时值与分声部（voice）时间线
uv --directory pipeline run --frozen python inspect_score_facts.py transcribe \
  --movement "$mvt_dir" --staves P11,P14 --start 137:1 --end 150:1 --pitch concert --ties merge

# 3) 用原型动机在全总谱全声部做确定性检索（interval-rhythm / exact / contour-rhythm / rhythm / approximate）
uv --directory pipeline run --frozen python inspect_score_facts.py match \
  --movement "$mvt_dir" --seed-staff P14 --seed-voice 1 --start 0:1 --end 12:1 \
  --mode interval-rhythm --transposition any
```

重点核对输出中的：
- 规范小节范围（含弱起 `m.0` 或从 `m.1` 起）及末尾哨兵 `terminalEndAnchor`（`m = totalMeasures + 1`）
- `staffRosterHash` 与 `staffRoster`（每条物理谱表的精确 `ref`、`topology`、`rigidGroup` 与非桥接发声区间 `exactActiveRuns`）
- 拍号/调号变化小节与排练号（作为 `form.json` 与 `commentary.json` 的锚点）
- `transcribe` 给出各谱内声部的起音与时值。核对跨小节延音时从原始起音之前开始，`--ties merge` 会把延音并入首次起音。用 `match` 返回的候选复核齐奏、回应和变形。

### 审读时先按听点取证

先只看待审文字，明确听众会期待哪件乐器在什么时候做什么。再按窗口批量核对。起止用规范小节或 `m:beat`，右端不含。可把多次查询合在一条命令里，共用一次解析。例中每个窗口分别检查席位、跨入音与接答。

```bash
uv --directory pipeline run --frozen python inspect_score_facts.py evidence \
  --movement "$mvt_dir" \
  --window 307 308 oboe clarinet \
  --window 216 217 viola cello contrabass \
  --window 173:2 174 bassoon violin_1
```

- 上例来自贝多芬第二交响曲第一乐章。按本曲替换范围与选择器。可混用精确谱表（如 `'P8#1'`）、规范乐器 ID 和乐组 ID。省略选择器查询全部谱表。同一乐器有多席时，用乐器 ID 一次查全，包括休止行。分类含混时先查名册，再用精确谱表。
- 按谱表与 voice 看 `previous`（窗前最近已结束的音）、`carry`（从窗前延入）、`attacks`（窗内新起音）。缺少可配对起点的续音列为 `unresolved`。后三项均空才显示 `silent`。音名带八度，出现两个音名时按书面音 → 实音读取。起止旁的 `?` 表示延音在这条声部上无法配全。此时回看原谱，不推断新起音或跨声部的完整时值。括号是可确认的时值（每四分音符 480 ticks），末尾是释放拍位。延音按音高分别合并，和弦中各音可有不同结束点。
- 查看来源音符键、MIDI 和精确 tick 时加 `--json`。普通音符查询排除装饰性小音符、提示音和休止。专门讨论这些记号、原谱拼写、换乐器或有疑义的谱表时，回看规范总谱 `full.mxl`。短窗口使用书面顺序，实际反复与听觉突出程度在 Stage 7 另核。
- 查乐思身份仍用 `match`。短音型命中很多加倍时，加 `--by-onset` 按起始 tick 归并。这只说明同时起奏，不能证明属于同一主题。已有长段转录可直接复用，不必为每句话重新读谱。

---

## 2. 编写 `guide/form.json`

- 顶层 `sections` 必须**连续、无重叠、完整覆盖** `[min_m, max_m]`；每个 `section` 下的 `subs` 同样连续覆盖父区间。
- 色彩沿用博物墨色系（低饱和、沉静高雅，如 `#2b7a9b`, `#5d7b61`, `#8b5a3c`, `#a87b2d`, `#7c5278`）。

---

## 3. 编写 `guide/motifs.json`（Schema v3 · 音符级精确动机标注）

严格遵守 [schemas/guide.schema.json](../../../schemas/guide.schema.json) 的 `MotifsFile`（`schemaVersion: 3`）：
- **动机 vs 曲式严格分离**：只标**可凭音高/音程/节奏轮廓直接辨认的乐思、主题或节奏细胞**；严禁把 20–50 小节的整段曲式、织体或情绪高潮当成一条动机（单条 `occurrence` 硬上限 ≤ 16 小节）。
- **两层动机**：`tier` 缺省即主动机（`primary`），单个乐章提炼 **3–6 个**贯穿全曲的核心动机；在此之外可标 `"tier": "secondary"` 的**局部旋律**（过渡句、对旋律、模仿、接力），让观众在主动机不在时也能看出「此刻哪几个声部在奏同一条线」。每条动机都指定规范原型 `prototypeId`（必须是本动机 `occurrences` 内的某条 ID）。
- **局部旋律的取舍**：
  - 判准：把这一声部单独拿出来，听众能否辨认并追踪它的轮廓，或认出它在另一声部中的回应。能才标。
  - 不标：和声填充与持续和弦、普通低音、机械分解和弦、规则震音背景、纯重复伴奏型。保留黑色伴奏，旋律才会从总谱中浮现。
  - 局部旋律只给符头着色、不进导播、不出现在页眉图例里；`code` 用 `L1`、`L2`…，颜色从 `#996078` / `#626b99` / `#36766f` / `#77783f` 中选，并避开同时出现的主动机色相。
  - 同时出现的局部旋律不超过两三条。`staves` 只写真正承担这条旋律的谱表；同度/八度加倍的谱表由渲染端自动检测，并用同一颜色一起染上，不必手写。
- **按实际拍位记录接力**。同一主题由不同乐器先后进入时，将每次陈述分别写为同一动机下的 `occurrence`，保留各自起止和实际重叠。弱起可以早于曲式起点。起止相同、共同陈述动机的谱表可以合写在 `staves` 中。反复段按原谱写一次，导播按所选录音把起止拍映射到各遍的演奏 tick。
- **字段规范**：
  - 顶层必填 `"schemaVersion": 3` 与来自 Step 1 的 16 位 hex `"staffRosterHash"`；
  - `occurrences` 须按 `(startTick, id)` 时间顺序排列，且 `id` 在整个乐章内全局唯一；
  - `start` / `end` 严格采用**左闭右开半开区间 `[start, end)`**（缺省 `beat` 恒为 `1`，支持分数拍如 `3.5`，末尾哨兵为 `{ "m": totalMeasures + 1, "beat": 1 }`）；
  - `staves` 必填精确物理 `StaffRef[]`（如 `["P11", "P14"]`、`["P14#1"]`，仅列真正演奏该动机的谱表，绝不把伴奏声部或未独奏的同组乐器混入）；
  - `voices`（可选）：当同一谱表存在多声部（如双声部木管/弦乐）且仅部分声部演奏动机时，显式指定 `{ "P9": ["1"] }`；
  - `target`：由 `staves` + `staffRoster` 严格推导的 `SemanticTarget`（`xcheck_cards.py` 硬校验二者一致）；
  - `role` 标明音乐学角色（`exposition` / `response` / `variation` / `counterpoint` / `fragmentation` / `climax` / `reminiscence` / `coda`）。
- **硬事实对照**：
  - 逐谱表核实至少两次起音、发声覆盖率 ≥ 35%、开头空休止 ≤ 120 tick。检查末尾拖空和内部静默断层。不要把单个延音当作独立动机。
  - 同一音符 `(staffRef, voice, onsetTick)` 严禁被两条 occurrence 冲突认领；
  - 若某段音乐是已有原型的精确再现，必须归入原动机，严禁另起新动机 ID（`xcheck_cards.py` 会直接拦截跨原型重复）；
  - 渲染端直接为所属音符（含一致和弦符干与一致连音符杠）着色，不再铺五线谱底色带；避免与实时播放朱砂红高亮（`#d43d1a`）混淆，动机色优先从博物墨色系（`#2b7a9b` / `#8b5a3c` / `#4f7356` / `#9a6d1f` / `#754c78`）中选取。

---

## 4. 编写 `guide/commentary.json`

- 每条 `entry` 锚定到真实 `sectionId` 与 `mStart..mEnd`，关联本段出现的 `motifIds`。
- `focus` 使用 `SemanticTarget`（`families` + `instruments`），提示本段听点。具体哪次动机在何时由谁演奏，以 `occurrences` 为准。核对正文点名的独奏、应答和交接顺序与转录一致。
- **分级双轨写法**：
  - `beginner`：具象画面、情绪与听觉抓手，零晦涩术语，2–3 句精炼文字，适合 16:9 成片同步阅读；
  - `advanced`：**总谱边注体（Score Margin Notes）**——去散文化，让观众在 3–5 秒内扫完，只提供总谱上**一眼看不出来的结构功能与写法门道**：
    1. **一处一事实（零重复）**：`title` 禁写小节号（卡片眉标已有 `sectionId · m.X–Y`）；不复述 `form-timeline` 的静态调名/速度与 `harmony.json` 已上谱的调区和终止式标签（只解释其戏剧意图，如“HC 悬停引出副部”）；不逐音报音名，不报已被渲染端自动染色的动机加倍。
    2. **字数硬上限**：
       - `title`：`结构锚点 · 核心动作/技法`，**≤ 16 汉字 / ≤ 8 英文词**（奏鸣曲用标准简写 `Intro / P / TR / MC / S / C / Dev / Recap / Coda`，非奏鸣曲用 `A / B / Ep / Refrain / Var.N`；有排练号可附于标题或首条，如 `Reh. 87`）。
       - `body`：**2–3 条短行**，用 `\n` 分行（渲染端按 `\n` 逐条排布）；单行 **≤ 22 汉字 / ≤ 14 英文词**，整卡 **≤ 65 汉字 / ≤ 40 英文词**。
    3. **三槽位内容（按需取 2–3 条，宁缺毋滥）**：
       - 句法/结构：曲式功能、排练号、乐句比例或变形（如 `4+4+2 紧缩`、10 小节不对称主乐句、省略再现）。
       - 接力/配器：用 `→` 写清关键交接与有戏剧意图的音色变化（如 `裸音 Vl.1 → Ob.1 / Hn.1 应答`、`大提琴摘弱音器`）。
       - 技法/张力点：一句点破和声、对位、节奏、反复走法或跨乐章伏笔。
    4. **版本考据移出正文**：乐章顺序、出版谱排练号差异等背景考据，一律放入 `work.json` 的 `historicalNote` 或 `advanced.refs`，绝不挤占正文阅读窗口。

---

## 5. 可选和声骨架（`guide/harmony.json`）

只写骨架：调区在哪里换，加少数终止式和张力点。不写逐拍罗马数字。一个大乐章通常 5–10 个调区、10–20 个标记。格式见 [HarmonyFile](../../../schemas/guide.schema.json)。

- **调区** `keyAreas`：`{ "at": ScoreAnchor, "key": "E♭ major" }`，按时间排列。第一个从乐章第一拍开始，每个持续到下一个开始，相邻两个不能同调。调名拼写同 `form.json` 段落的 `key`（`C♯ minor`，不写 `c# minor`、`Eb major`）。
  - 算调区：新主音被终止式或长属持续音确立，并至少停留一个乐句。
  - 不算调区：借用和弦、副属链、几小节的离调色彩。
  - 调号变化只是线索。作曲家可能在调号不变时转调，也可能提前换调号，以低音和终止为准。
- **标记** `markers`：`{ "at", "kind" }`，按时间排列，每小节最多一个（画面上每个标记是谱面上方、该小节处的一枚小标签）。
  - 终止式 `PAC` / `IAC` / `HC` / `DC` / `PC`：锚在解决和弦（HC 锚在 V）到达的拍位。
  - `V-pedal`、`sequence` 必填半开 `end`，写到低音离开或模进结束的拍位。`V/V` 锚在副属和弦到达处，不写 `end`。
  - 标记按所在调区理解，所以调区要从新主音开始被确立处切换；引向新调的 HC 归新调。
  - 只标收束段落或子段的终止式、至少两小节的属持续音、指向结构性 V 的 V/V、推动转调的模进。乐句内部的普通 V–I 不标。
- **取证**：用 `transcribe` 同时看低音和旋律（低音常分散在大提琴、低音提琴、低音单簧管、低音大管、大号等多条谱表，以实际最低声部为准）。

  ```bash
  uv --directory pipeline run --frozen python inspect_score_facts.py transcribe \
    --movement "$mvt_dir" --staves P2,P8,P14,P41,P43 --start 9:3 --end 10:2 --non-empty
  ```

  - 低音 5→1 且解决和弦最高声部落在主音为 PAC，落在三音或五音为 IAC；停在 5 为 HC；5→6 为 DC；4→1 为 PC。
  - `--ties merge` 后，低音一个音持续两小节以上才算持续音。
  - 调号变化和排练号看 `roster` 输出。
- **没有自由文本**，不进 `i18n`。启用时在 `work.json` 该乐章加 `"paths": { "harmony": "guide/harmony.json" }`，并把 `"harmony"` 加进 `enabledPlugins`。
- **校验**：`xcheck_cards.py` 检查 schema、锚点在乐章内、调区顺序、标记顺序与每小节一个，以及 `form.json` 各段 `key` 中能识别的调名按顺序出现在该段的调区里（`E minor → E major` 要求本段内先有 E minor 调区、后有 E major 调区）。不一致时，先判断是曲式标注还是调区划分有误，再改正。
- 试写：马勒第六交响曲第二乐章。

---

## 6. 可选精确导播分镜（`guide/direction.json`，Schema v2）

**常规段落无需分镜。** 完整总谱的谱表指纹匹配时，导播按 `staves` 定位动机，音符着色还会按 `voices` 筛选。缩编谱或指纹不匹配时按 `target` 回退，不能据此确认具体席位。若总谱不匹配，先核对谱本和名单，勿直接替换指纹。

自动导播优先考虑动机，仍受视区、声部重叠与音乐覆盖取舍影响。仅当需要保留特定席位、指定某遍构图或展示全编制时，再按 [DirectionFile](../../../schemas/guide.schema.json) 编写分镜。已有有效分镜的区间优先遵循其导演意图。

- 顶层必填 `"schemaVersion": 2`、来自 Step 1 的 `"staffRosterHash"`（16 位 hex）与非空 `"shots"`；
- 每个 shot 遵循半开区间 `[start, end)`（缺省 `beat` 恒为 `1`，末尾哨兵为 `totalMeasures + 1`），同一遍内严禁重叠。仅在特定遍次需要不同构图时指定 `pass`（从 1 开始）。逐遍核对实际录音，演示对齐无法保证该遍存在。
- `intent` 缺省为 `"focus"`（必填精确 `primary` `StaffRef`，如 `"P14#1"` / `"P26"`，大谱表如竖琴仅写 `"P24"`；禁止写 `"horn"` 等语义词）；`"overview"` 禁止写 `primary`/`context`/`fill`/`allowSilent`；
- `primary` 只列必须保留的谱表，过多会迫使谱表缩小。配角按优先级写入 `context`，空间允许才纳入。`fill` 默认 `"none"`，需要自动补全时用 `"auto"`。跨谱表依赖可能额外带入关联行。
- `transition` 仅支持 `"auto"`（默认）或 `"cut"`（绝不写录音相关的秒数）；
- 若某个 `primary` 在整个 `[start, end)` 区间内零发声，需显式 `"allowSilent": true` 并写明非空 `"note"`。

---

## 7. 可选中文 Sidecar（`i18n/zh-CN.json`）

若 `work.json` 声明了 `"zh-CN"`：
- 严格遵循纯文本白名单（`motifs.<id>.occurrences.<occId>.note`、`commentary.<id>.{beginner,advanced}` 等），绝不复制 `mStart`/`mEnd`/`target`/`color` 等结构字段。
- 确保每个翻译键的 ID 与规范英文 JSON 一一对应，无孤立键。

---

## 8. 硬门禁闭环校验（完成前必跑）

```bash
uv --directory pipeline run --frozen python xcheck_cards.py "$mvt_dir" --json
```

**要求退出码 0 且 `"ok": true`。** 出错时按谱面证据修正并重跑，逐条检查警告。校验器不能代替导赏审读。交付前对照总谱复核曲式说明、动机与中英文正文中的乐器身份及拍位。制作视频时按 [Stage 7](../produce-symphony-video/SKILL.md) 在实际录音、反复遍次和目标版式中验证可见性。
