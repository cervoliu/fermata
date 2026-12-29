# 分析插件化：计划

> 状态：**实施中**（2026-12-28 定稿；P0–P5 已合入 `main`；2026-12-29 P6 让无音高打击乐回到谱面，见决策 3）。下文用「文件 · 符号」定位代码，目录 `web/src/` 省略。
> 设计图在本机 `recordings/exports/mockups-percussion/` 与 `mockups-texture/`（运行态，不进 git）；现行版面以 `mockups-texture/nocol-*.png` 和 `perc-staff-*.png` 为准。

## 目标

1. **腾出纵向空间**：退役声部呼吸条（`orchestra-beatmap`）。
2. **让无音高打击乐有地方呈现**：现在它几乎不出现在画面上。
3. **加细动机标注**：一个大乐章有 3–6 个主动机，另有大量局部旋律（过渡句、对旋律、模仿、接力）；谱面要让人看出「此刻哪几个声部在奏同一条线」。
4. **动机和其他音乐分析都做成插件**：插件契约成为继乐章数据包、`render(t)`、导出命令行之后的第四个核心契约。现在只服务自用，但要干净到以后能开放。

## 已定的决策

1. **退役声部呼吸条**：删除插件、`guide/beatmap.json`、`pipeline/generate_beatmap.py`，以及相关的 UI 状态和导出设置，不做兼容。
2. **不设分析栏**（2026-12-29 起；P3 曾加过 `side-left` 左栏，P5 撤掉）：只有谱面上读不到、也不适合标在谱面上的分析才值得占一栏。能从谱面读到的不重复；适合标在谱面上的，就标在谱面上或谱面下沿。
3. **无音高打击乐留在谱面里**（2026-12-29 起；P3 曾移出导播，P5 画在谱面下沿）：和出版总谱一样，按总谱顺序作为单线谱表出现在谱面里，发声时出现。它不能挤掉任何有音高的声部：导播先照旧只为有音高的声部规划，打击乐只插进镜头剩下的空间，位置始终是它在总谱里的位置；空间来自细行、重排间距，以及只留给打击乐的三块：小节号那一行（改为压在谱面上）、页眉压矮省下的约 18 px、底部 12 px 边距。插不下就不显示。谱面下沿那条线和 `percussion` 插件已删除。
4. **动机独立成插件**：谱面上色和导播都通过谱面插件开放的通用接口接入。插件只提供数据，不直接改谱面 DOM，也不进导播内部。
5. **局部旋律只用于显示**：只有主动机发导播提示。要改这一点，只凭具体乐段做 A/B 对比。

## 现状

### 插件系统

| 方面 | 现在 |
|---|---|
| 注册 | `plugins/registry.ts` 是一张写死的表：`id`、`name`、一个 `slot`、一个组件 |
| 现有插件 | `score-verovio`（谱面区）、`orchestra-beatmap` 和 `vocal-lyrics`（谱面下方）、`multi-level-commentary`（右侧栏）、`form-timeline`（底部时间轴） |
| 位置 | `core/types.ts` · `PluginSlot` 只有 4 个，`layout/FermataShell.tsx` 按位置渲染 |
| 启用 | 每个乐章在 `work.json` 的 `enabledPlugins` 里列出 |
| 插件拿到的东西 | `PluginProps` = `{ bundle, ui }`；`useFermata()` 提供 `controller.subscribe`（每帧 `RenderFrame`）、`actions` 和 `scoreBridge`；`usePlaybackSelector` 提供低开销的逐帧订阅 |
| 导出就绪 | 插件调用 `CaptureCoordinator.reportViewReady(name)`，但要等哪些视图是按插件 id 写死在 `render/RenderSessionApp.tsx` 里的 |

短板：

- **数据**：插件不能声明自己的数据文件。`motifs`、`beatmap` 写死在 `core/workLoader.ts` 和 `core/types.ts` · `MovementBundle` 里。
- **设置**：插件的设置项（`beatmapOpen`、`showMotifOverlay`……）都进了全局 `AppUIState`、导出预设、导出快照和服务端校验。
- **外壳里的特判**：外壳按插件 id 写特殊逻辑，例如 `beatmapOpen`、`lyricsOpen`，以及"有解说插件才显示侧栏"。
- **不对外开放**：谱面上色和导播都封在 `score-verovio` 里。

### 动机散落的位置

| 用途 | 位置 |
|---|---|
| 读入、中文翻译覆盖 | `core/workLoader.ts`、`core/types.ts` · `MotifDef` |
| 音符上色 | `plugins/score-verovio/motifNoteBindings.ts`，连续滚动和翻页两种视图各调用一份（`ContinuousScoreView.tsx`、`PagedScoreView.tsx`） |
| 导播硬约束和换镜点 | `occurrencePassageModel.ts` · `cues` → `directorEvidence.ts`（ADR-2）、`directorPlanner.ts` |
| 顶部动机列表 | `layout/MotifLegend.tsx`，由外壳直接挂载 |
| 本段动机、阅读时长 | `plugins/multi-level-commentary/CommentaryPlugin.tsx`、`commentarySchedule.ts` |
| 着色开关、聚焦动机 | `AppUIState`、`layout/SettingsPanel.tsx`、`export/presets.ts`、`export/snapshot.ts`、`export/contracts.ts` |

### 无音高打击乐

- **用到的乐章不多**：作品库 19 个乐章里有 9 个用到。起音很稀疏，多数每小节不超过 1 击，只在 2%–20% 的小节里出现。
- **同时敲响的情况**：约 89% 的起音只有一件乐器，2 件同时约 11%。3 件以上全库只有 16 次，都在马勒第五第一、二乐章。
- **几乎不出现在画面上的原因**：
  - 单线谱表在导播排版里仍要占一行。`placementSolver.ts` 的行间距下限按标准谱表高度（720 单位）计算，所以一次镲击也要占一个谱表位置。
  - 导播的总谱先验对无音高声部有 −1.08 的惩罚（ADR-1）。
- **P6 的做法**：打击乐不进导播规划，规划完成后按空间插行（见决策 3），有音高声部的显示与 P5 逐镜头相同。代价是全乐队齐奏时常常没有空间，打击乐反而看不到。

## 插件契约 v2

只补今天有具体使用方的口子：

```ts
type PluginSlot = 'stage-main' | 'stage-aux' | 'side-right' | 'bottom-timeline' | 'settings'

interface FermataPlugin {
  id: string
  name: string
  /** 一个插件可以向多个位置贡献视图（`settings` 是设置面板的分区）。 */
  views: Partial<Record<PluginSlot, ComponentType<PluginProps>>>
  /** 插件自有的乐章数据：`work.json` `paths[key]` 指向的文件，编译后放进 `bundle.plugins[id]`；`localize` 读本地化覆盖文件的 `[key]`。 */
  data?: PluginDataSpec
  /** 从完整总谱派生的数据，乐章加载时算一次，随导出快照冻结。 */
  scoreData?(fullScoreXml: string, meter: MeterSpec): unknown
  /** 返回 false 时这个乐章不显示该插件的任何视图（例如没有内容）。 */
  active?(bundle: MovementBundle): boolean
  /** 导出时必须等到就绪的视图名。 */
  captureViews?(bundle: MovementBundle, ui: AppUIState): string[]
  /** 给谱面的标注层（纯数据），由 score-verovio 统一解析并上色。 */
  scoreLayer?(bundle: MovementBundle, ui: AppUIState): ScoreAnnotationLayer | null
  /** 给导播的提示（纯数据），导播只认这种通用提示。 */
  directorCues?(bundle: MovementBundle): DirectorCueSet | null
}
```

- **`ScoreAnnotationLayer`**：一组 `ScoreInkSpan`，每段包含 `tickStart`/`tickEnd`（总谱 tick）、`staves`、可选的 `voices`、语义回退用的 `target` 和墨色（`headOnly` 时只染符头）；层上带 `rosterHash`。把 `motifNoteBindings.ts` 里"出现位置 → 音符 id"的解析推广成解析任意片段，这样两种视图共用一份实现。上色仍在谱面插件自己的确定性渲染里完成，不影响谱面布局变化后通知导出的那套确认机制。
- **`DirectorCue`**：`{ id, tickStart, tickEnd, staves, target, weight }`，按 `DirectorCueSet`（带 `rosterHash`）成组提交。现有的 `occurrencePassageModel.ts` · `cues` 改成从这里取，导播不再认识"动机"。
- **核心保留的数据**：总谱、对齐、拍号、曲式（`form.json`）。曲式同时被导播、解说和时间轴使用，所以算结构性契约，不归任何插件所有。
- **传递方式**：外壳用 `plugins/registry.ts` 汇总已启用插件的标注层和导播提示，经 `core/pluginHost.tsx` 的 `PluginHostContext` 交给谱面插件；预览和导出都走外壳。
- **随契约一起删掉的特判**：`RenderSessionApp.tsx` 里按 id 写死的就绪列表，外壳里的 `beatmapOpen`、`lyricsOpen`、"有解说才显示侧栏"特判，设置面板里按插件 id 判断的分区。
- **插件之间可以直接引用**：例如解说插件读取 `bundle.plugins.motifs` 来显示动机名和颜色，不再经过核心类型。

## 动机插件

**负责**：

- `motifs.json` 的读入、校验和中文翻译覆盖。
- 页眉的主动机图例（正在出现的主动机用正常墨色，其余淡化；工作台里单击单独显示、双击跳到下一次出现）；解说栏里的"本段动机"和"焦点乐器"暂时保留。
- 设置分区：着色开关、聚焦某个动机。
- `scoreLayer`：主动机整个音符着色；局部旋律（`headOnly`）只给符头着色。
- `directorCues`：只包括主动机。
- 底部曲式轴上方一排细标记：每个主动机在全曲的出现位置（`form-timeline` 读取动机数据）。

**局部旋律（P4，取代原「子动机」方案）**：

- **数据**：`motifs.json` 里的动机加可选 `"tier": "secondary"`（缺省为主动机）。其余字段、原型、认领规则与主动机相同：同一音符 `(staff, voice, onset)` 全乐章只能被一条出现位置认领。
- **显示**：只给符头着色，符干、符杠和共享的和弦结构保持原墨色；不进页眉图例、不进曲式轴标记。
- **导播**：不发提示。
- **工具链**：`schemas/guide.schema.json` 加 `tier`；`author-movement-guide` 技能写明取舍判准和局部色板。试写：马勒 6/II 的 `L1`（单簧管三度对位，m.60–65）和 `L2`（小提琴高音句，m.64–67）。

## 其他分析插件

- **加倍自动染色**（动机插件，P5）：载入时从总谱逐小节找出与某次陈述同度或八度、在几乎每个起音上都对得上的谱表，用该动机的颜色和写法（主动机整个音符，局部旋律只染符头）一起染上。不引入新颜色；不是动机的加倍（例如低音八度齐奏）不染。只用于显示，不进导播。
- **`percussion`（打击乐线，P5，P6 已删）**：曾把打击乐画在最后一行谱表下方的空白里。打击乐回到谱面后删除，`scoreMargin` 接口也随之删除。
- **`harmony`（和声骨架，P7）**：`scoreLabels` 接口给出谱面标签，谱面插件把它们画在当前最上面一行可见谱表的墨水上方、对应小节处，像排练号一样随镜头移动，不占布局高度。段落起点写「段落编号  调」（完整段落名在曲式轴上），换调处只写调名，终止式和张力点写 PAC / IAC / HC / DC / PC / V/V，属持续音和模进用斜体加细延长线。谱面已经顶到舞台上沿时（打击乐把谱面抬进小节号行），标签贴住上沿。翻页模式不画。
- **曲式轴**：当前子段名后面写本段的调和速度术语；有和声骨架的乐章只写段落和子段名（调在谱面标签上，速度谱面上本来就有）。翻页模式在页眉右端显示小节号。
- **以后的候选**：和声/调性、力度曲线等。等有了数据再说，现在不为它们预留接口。

**版面**：谱面占满宽度；右侧解说约 330 px（自动隐藏时淡出）。

## 分阶段

| 阶段 | 内容 | 验证 |
|---|---|---|
| P0 | 退役声部呼吸条：插件、数据、生成脚本、UI 状态、预设、导出校验、技能文档 | `npm run typecheck` · `npm test` · `uv run pytest`；导播基线指纹全部一致 |
| P1 | 契约 v2 的前半：插件按位置贡献视图（`views`）、导出就绪由插件声明（`captureViews`）；歌词显隐收回插件内部 | 同上，再加 `npm run test:render-gate` |
| P2 | 契约 v2 的后半：插件数据（`data` + `bundle.plugins`）、`active`、`masthead`/`settings` 两个位置；动机、解说、歌词的数据和设置分区归各自插件；拆出动机插件，`scoreLayer` 和 `directorCues` 上线，谱面两种视图和导播改为消费这两个接口 | 纯重构：导播基线指纹和渲染门禁都必须逐位一致 |
| P3 | 新增 `side-left` 位置；左栏：位置模块、动机模块、乐队条；无音高打击乐移出导播，删掉 −1.08 惩罚和声学先验里的独立噪声池 | 导播基线对比：只允许那 9 个有打击乐的乐章出现差异，并抽样导出对比 |
| P4 | 左栏重做（P5 已撤）：局部旋律（`tier`）、符头着色、页眉主动机图例、曲式轴标记、位置模块回左栏、织体插件取代乐队条和动机模块；马勒 6/II 试写 | 局部旋律只用于显示：导播基线指纹必须一致 |
| P5 | 撤掉左栏：删除织体插件、乐章位置插件和 `side-left` 位置；新增 `scoreMargin` 接口和打击乐线；加倍自动染色；曲式轴加调和速度；翻页模式恢复小节号 | 导播基线指纹必须与 P4 一致 |
| P6 | 无音高打击乐回到谱面：规划后插行（细行、墨水决定间距、可上移进小节号行），小节号行改为压在谱面上；删除 `percussion` 插件 | 导播基线对比：有音高声部的镜头、字号、显示比例与 `main` 逐乐章相同 |
| P7 | 和声骨架上谱面：`scoreLabels` 接口取代 `scoreMargin`；有和声骨架的乐章曲式轴不再写调和速度 | 只用于显示：导播基线指纹必须与 P6 一致 |

调整说明：插件数据、插件设置和 `side-left` 原定在 P1，改为跟各自的第一个使用方同批落地（P2、P3），避免先写出没人用的机制。

导播基线的跑法见 [director-architecture-decisions.md](director-architecture-decisions.md) 的 ADR-7（`web/scripts/director-baseline.mjs` 的 `--out` / `--compare`）。

## 风险与待定

- **加倍检测**：按「固定八度偏移、几乎每个起音都对得上」判断，较保守；大型齐奏里可能一次染很多谱表，属实情。漏判（例如中途才加入的加倍在加入那一小节）可以接受。
- **插件设置状态**：动机、解说、歌词的设置值（`showMotifOverlay`、`commentaryLevel`、`lyricsOpen` 等）仍是核心 `AppUIState` 和导出设置里的字段，只有设置面板的分区归了插件。按插件分组要改导出契约、预设和服务端校验，而服务端在 Node 里不能引用带界面组件的插件模块，所以等有插件真正需要自定义设置时再做。
- **契约的稳定性**：契约 v2 现在只在仓库内部使用，不对外承诺稳定。真要开放时再冻结。
- **另一个独立问题**：换镜头时滑行阶段的空带，与本计划无关，单独处理。
