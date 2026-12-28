# 分析插件化：计划

> 状态：**实施中**（2026-12-28 定稿；P0–P3 在 `analysis-plugins` 分支）。下文用「文件 · 符号」定位代码，目录 `web/src/` 省略。
> 设计图在本机 `recordings/exports/mockups-percussion/`（运行态，不进 git）：`E`/`F` 是乐队条，`G`/`H` 是最左侧分析栏。

## 目标

1. **腾出纵向空间**：退役声部呼吸条（`orchestra-beatmap`）。
2. **让无音高打击乐有地方呈现**：现在它几乎不出现在画面上。
3. **加细动机标注**：一个大乐章有 3–6 个主动机和若干子动机，谱面要能标到子动机这一级。
4. **动机和其他音乐分析都做成插件**：插件契约成为继乐章数据包、`render(t)`、导出命令行之后的第四个核心契约。现在只服务自用，但要干净到以后能开放。

## 已定的决策

1. **退役声部呼吸条**：删除插件、`guide/beatmap.json`、`pipeline/generate_beatmap.py`，以及相关的 UI 状态和导出设置，不做兼容。
2. **新增最左侧分析栏**（新位置 `side-left`）：多个分析插件自上而下堆叠，顺序就是 `work.json` 里 `enabledPlugins` 的顺序。
3. **无音高打击乐移出导播**：在乐队条里每件乐器单独一行呈现。有音高的打击乐（定音鼓、钟琴、管钟）照旧作为谱表由导播摆放。
4. **动机独立成插件**：谱面上色和导播都通过谱面插件开放的通用接口接入。插件只提供数据，不直接改谱面 DOM，也不进导播内部。
5. **子动机默认只用于显示**：只有主动机发导播提示。要改这一点，只凭具体乐段做 A/B 对比。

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

## 插件契约 v2

只补今天有具体使用方的口子：

```ts
type PluginSlot = 'side-left' | 'stage-main' | 'stage-aux' | 'side-right' | 'bottom-timeline' | 'settings'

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

- **`ScoreAnnotationLayer`**：一组 `ScoreInkSpan`，每段包含 `tickStart`/`tickEnd`（总谱 tick）、`staves`、可选的 `voices`、语义回退用的 `target` 和墨色；层上带 `rosterHash`。子动机的括号标签在 P4 加。把 `motifNoteBindings.ts` 里"出现位置 → 音符 id"的解析推广成解析任意片段，这样两种视图共用一份实现。上色仍在谱面插件自己的确定性渲染里完成，不影响谱面布局变化后通知导出的那套确认机制。
- **`DirectorCue`**：`{ id, tickStart, tickEnd, staves, target, weight }`，按 `DirectorCueSet`（带 `rosterHash`）成组提交。现有的 `occurrencePassageModel.ts` · `cues` 改成从这里取，导播不再认识"动机"。
- **核心保留的数据**：总谱、对齐、拍号、曲式（`form.json`）。曲式同时被导播、解说和时间轴使用，所以算结构性契约，不归任何插件所有。
- **传递方式**：外壳用 `plugins/registry.ts` 汇总已启用插件的标注层和导播提示，经 `core/pluginHost.tsx` 的 `PluginHostContext` 交给谱面插件；预览和导出都走外壳。
- **随契约一起删掉的特判**：`RenderSessionApp.tsx` 里按 id 写死的就绪列表，外壳里的 `beatmapOpen`、`lyricsOpen`、"有解说才显示侧栏"特判，设置面板里按插件 id 判断的分区。
- **插件之间可以直接引用**：例如解说插件读取 `bundle.plugins.motifs` 来显示动机名和颜色，不再经过核心类型。

## 动机插件

**负责**：

- `motifs.json` 的读入、校验和中文翻译覆盖。
- 左栏的"动机"模块，取代了顶部的动机列表（单击单独显示、双击跳到下一次出现的交互搬到了动机行上）；解说栏里的"本段动机"和"焦点乐器"暂时保留。
- 设置分区：着色开关、聚焦某个动机。
- `scoreLayer`：音符墨色，以及子动机的括号和字母。
- `directorCues`：只包括主动机。

**子动机（P4）**：

- **数据**：
  - `motifs.json` 里的动机可以带 `parent`，指向一个主动机，编号写成 `M2a`、`M2b`。层级只有两级。
  - 子动机的出现位置可以嵌在父动机的某次出现里，也可以单独出现（片段化）。
  - 同一个音符在同一层级只能被认领一次，跨层级可以重叠。
- **显示**：
  - 子动机沿用父动机的色相。
  - 谱表上方画分析括号，起点标字母。括号只画在当前显示的谱表上，字母只标一次。
  - 左栏只展开正在演奏的那个主动机的子动机行。
- **工具链**：
  - 更新 `schemas/guide.schema.json`。
  - `pipeline/xcheck_cards.py` 新增三项检查：`parent` 必须存在且是主动机；层级只有两级；同层不得冲突认领。
  - 子动机多是短小的音型，正好适合 `pipeline/motif_matcher.py` 的节奏模式和音程加节奏模式自动找。
  - `author-movement-guide` 技能把数量约束改成"主动机 3–6 个，外加子动机"。

## 其他分析插件

- **`orchestra-strip`（乐队条）**：按总谱顺序每个声部一行，横向是 −4.5 s 到 +2.5 s 的时间窗，中间竖线表示此刻。
  - 有音高的声部画成发声细条，无音高打击乐画成短竖线；同时敲响的几下自然落在同一条竖线上。
  - 当前在谱面上显示的声部，这一行垫浅底。这需要谱面插件把每个时刻显示了哪些谱表公开出来：从确定性的规划按 `t` 取样，可以经 `scoreBridge` 提供。
  - 发声细条按动机插件的标注层着色。
  - 数据从 `core/scoreResources.ts` 共享的总谱缓存解析。
- **`movement-position`（位置模块）**：当前段落、子段、小节、调、速度，取代顶部的副标题行。
- **以后的候选**：和声/调性、力度曲线等。等有了数据再说，现在不为它们预留接口。

**版面**：左栏约 312 px，右侧解说约 330 px。谱面因此往前少看约一小节。

## 分阶段

| 阶段 | 内容 | 验证 |
|---|---|---|
| P0 | 退役声部呼吸条：插件、数据、生成脚本、UI 状态、预设、导出校验、技能文档 | `npm run typecheck` · `npm test` · `uv run pytest`；导播基线指纹全部一致 |
| P1 | 契约 v2 的前半：插件按位置贡献视图（`views`）、导出就绪由插件声明（`captureViews`）；歌词显隐收回插件内部 | 同上，再加 `npm run test:render-gate` |
| P2 | 契约 v2 的后半：插件数据（`data` + `bundle.plugins`）、`active`、`masthead`/`settings` 两个位置；动机、解说、歌词的数据和设置分区归各自插件；拆出动机插件，`scoreLayer` 和 `directorCues` 上线，谱面两种视图和导播改为消费这两个接口 | 纯重构：导播基线指纹和渲染门禁都必须逐位一致 |
| P3 | 新增 `side-left` 位置；左栏：位置模块、动机模块、乐队条；无音高打击乐移出导播，删掉 −1.08 惩罚和声学先验里的独立噪声池 | 导播基线对比：只允许那 9 个有打击乐的乐章出现差异，并抽样导出对比 |
| P4 | 子动机：数据格式、校验、匹配、技能文档、括号、左栏展开；先拿一个乐章试写 | 只用于显示：导播基线指纹必须一致 |

调整说明：插件数据、插件设置和 `side-left` 原定在 P1，改为跟各自的第一个使用方同批落地（P2、P3），避免先写出没人用的机制。

导播基线的跑法见 [director-architecture-decisions.md](director-architecture-decisions.md) 的 ADR-7（`web/scripts/director-baseline.mjs` 的 `--out` / `--compare`）。

## 风险与待定

- **取景框宽度**：导播按 1788 px 宽的规划取景框计算（ADR-5）。加了左栏以后，实际取景框更窄。按 ADR-5 实际取景框总是规划取景框的子集，所以不出错，但要在 P3 核对墨水避让和往前看的距离。
- **翻页模式和 `clean-paged` 预设**：要不要显示左栏，P3 再定。
- **括号密度**：赋格段里子动机很密，靠"只画显示中的谱表、字母只标起点"控制。如果还是太乱，再按乐段做取舍。
- **插件设置状态**：动机、解说、歌词的设置值（`showMotifOverlay`、`commentaryLevel`、`lyricsOpen` 等）仍是核心 `AppUIState` 和导出设置里的字段，只有设置面板的分区归了插件。按插件分组要改导出契约、预设和服务端校验，而服务端在 Node 里不能引用带界面组件的插件模块，所以等有插件真正需要自定义设置时再做。
- **契约的稳定性**：契约 v2 现在只在仓库内部使用，不对外承诺稳定。真要开放时再冻结。
- **另一个独立问题**：换镜头时滑行阶段的空带，与本计划无关，单独处理。
