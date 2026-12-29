# 总谱自动导播（Score Director）：现行设计

> 描述 `main` 上代码的实际行为（R4，`cf82ce9` 之后）。代码注释里的 `ADR-n` 指本文对应小节。
> 为什么这样设计（文献、14 乐章消融、旧版缺陷诊断）见 [director-first-principles-research.md](director-first-principles-research.md)；那份调研针对旧基线 `d77613a`，其中 §1 列出的缺陷都已移除。
> 下文用「文件 · 符号」定位代码，不写行号。目录 `web/src/plugins/score-verovio/` 省略。

导播只在「导播取景」（`scrollFraming === 'directed'`）且对齐点 ≥ 2 时运行；导出（capture）默认就是导播取景。它回答一个问题：**在固定高度的谱面区里，每一刻显示哪些谱表、多大字号、怎样过渡**。规划只依赖纵向：横向一律按固定的规划取景框算（见 ADR-5「取景框」），宿主宽度、gutter、语言、侧栏都不影响规划。整首乐章被当成一条时间轴上的最优路径来求，而不是逐声部分别决定（逐声部 Viterbi + 对偶协调的第一版方案因边界碎片化、对偶震荡和顺序敏感被淘汰）。

---

## 流水线

| 阶段 | 在哪跑 | 代码 | 产出 |
|---|---|---|---|
| 1. 乐段模型 | 主线程（需要 DOMParser） | `occurrencePassageModel.ts` · `buildOccurrencePassageModel` | 不依赖显示名的谱表名单（大谱表拓扑按 GM 音色 / 乐器音色 / 高低音谱号判定）、480-TPQ 音符表（力度、突出/表情/Solo/pizz/tremolo/连线/延音标记；无音高音符不进音符表，纯打击乐谱表也不计入 `+N` 省略提示的发声掩码；它们的发声区间单独记下，规划完成后才插进镜头，见 ADR-5）、每小节熵与音高多样性、动机 cue（同起点按 `cue.weight` 降序、终点和 ID 确定顺序） |
| 2. 规划 | Web Worker，失败时回退主线程 | `directorPlanner.ts` · `runDirectedPlanning` → `createPlacementSolver` → `planDirectedPresentation` | `PresentationPlan`：镜头、运动段、诊断 |
| 3. 运动编译 | 规划线程 | `staffMotion.ts` · `compileMotionRuns` | 经过认证的三阶段运动段 |
| 4. 逐帧采样 | 主线程，每帧 | `trajectorySampler.ts` · `samplePresentationPlan` | 每条谱表的 Y、透明度、缩放 |
| 5. 相机 | 主线程 | `scrollCamera.ts` · `createTimeScrollCamera` | 固定蓝线、实时时域平滑的横向滚动 |

- **Worker 与回退**：`directorClient.ts` 超时 120 s（大乐章规划可能接近一分钟，导出等待首帧就绪也是 120 s）；失败时在主线程同步规划。Worker 内有 3 个场景的 LRU 缓存；只换录音/延迟时 `rebindPassageModelTiming` O(1) 重绑时间。
- **重排**：谱面区高度或对齐校准变化时重新规划，单改宽度只重排横向；Worker 排队时，同一场景较早的规划请求被较新的取代，直接回复 superseded 而不计算；过期回复按代号丢弃；舞台在第一份规划提交前保持隐藏。
- **预览与导出**：首次挂载（含捕获首帧）立即提交规划请求，窗口缩放或对齐时间重绑触发的重规划防抖 180 ms。规划提交前 `__fermataScoreReady` 为 false，捕获等首帧绘制后再 ack。总览模式下，预览支持放大超出视口高度以检查总谱，导出限制在全谱适配比例内避免上下裁切。
- **诊断**只 `console.warn`，不进 CLI 输出。

---

## ADR-1：显著度 = 总谱先验 + 声学先验，没有静态乐器权重表

每个「声学单元」（小节边界、音符端点、起音后 180 ms 切成的时间片）给每条发声谱表一个值 `v[b]`（`directorEvidence.ts` · `buildGapEvidenceAndKnots`）：

- **总谱先验** `max(0.08, 0.38 + raw)`，`raw` 是加权和：
  - 正向：区间熵 1.15、音高多样性 1.82、4 s 连续性 1.09、最高声部 3.10、连线 1.76、相对力度 0.79、突出记号 0.84、espress./dolce 0.59、Solo 1.68；
  - 负向：最低声部 −0.14、pizz −0.67、tremolo −0.43。
- **声学先验**（`directorAcousticSalience.ts` · `createAcousticPrior`）：按 Weinzierl et al. 2018 的乐器辐射功率与频谱斜率（pp/ff 两档，按力度插值），估算 12 m 自由场下每个音的谐波谱，经耳传递函数与 28 个 ERB 带的 roex 滤波，用 Moore–Glasberg–Baer 部分响度模型算出「同一起音 + 音级」组在全体混响中的响度，组内按激励分给各音，起音 180 ms 内 ×(1 + 0.45·attack)；弦乐按 30/12/10/8 人分摊。归一化到「块的总和 = 重复集群数」。认不出乐器时取全部现代乐器的平均。
- **合成**：`v = musicWeight·(0.26·先验 + 0.135·声学)`，量化到 1/16384；入场加分另乘 `entryWeight`。
- **校准**：先验里从区间熵到 espress. 的权重和声学系数，是对 [Hauptstimme](https://github.com/MarkGotham/Hauptstimme) 人工「主旋律在哪件乐器」标注做成对排序回归得到的（贝多芬 2/I、勃拉姆斯 3 与 4 全部乐章，共 5022 s，与我们同一份 OpenScore 转写）。打分第一的线条与标注吻合率：留一乐章交叉验证从 58% 升到 70%。突出记号、Solo、pizz、tremolo 这些在数据里几乎不出现的项不参与拟合，只随整体缩放保持原来的作用。结论：旋律性（音高变化、连线、连续、最高声部）比声学响度更能说明谁是主旋律。
- **整体尺度**：`musicWeight` = 4、`entryWeight` = 3 决定一秒在响的线条、一次入场在画面上，相对一次转场、一行休止谱表、小一号字号值多少。两者为 1 时，主导线条常因省一次转场而被藏；现值下，15 个乐章里排前三、连续 2 s 以上却不在画面上的时间从约 280 s 降到约 105 s，排第一的线条被藏从约 40 s 降到 0，镜头数与原来持平（与「锚定换人不减行」一起），Hauptstimme 主旋律可见率不降。
- 剩下的乐器相关数据只有辐射表和弦乐人数；旧的席位权重表、`d_fermata`、`fresh_entrance_E`、无时长的 `fPeak` 都已删除。

## ADR-2：动机约束契约

`directorEvidence.ts` 生成硬子句：
- 某时刻只有一条谱表发声 → 必显示；突出记号的音 → 必显示；
- 动机里的人工多选 `OR` 原样保留；同一动机条目展开出的多条单行，按发声集群（起音差 ≤ 60 tick、同度/八度音级 Jaccard ≥ 0.75）每集群并成一个 `OR`（`explicit_tutti_cluster_or`）。
- 重复集群的收益为 `(1 − η)·max + η·sum`，η = 0.18。
- 名单哈希匹配时动机 `staves` 用精确谱表；不匹配时退化为语义（乐器族）`OR`。

## ADR-3：目标函数与搜索

**稳态收益**：`r(h)·Σ集群收益 − λB·Σ 超时休止`，h 是这组行实际排出的字号。可读性 `r(h)` 在表列字号之间按 log₂ 插值、表外取端值：18 px 是能读的下限，到 24 px 每个声部都清楚，24 px 以上不再加分，所以不会为了更大的字拿掉正在演奏的声部，也不会为了放大而多动一次镜头。空白代价 λB 只计“画面杂乱”；空谱表挤小字号的机会成本已经由 `r(h)` 体现，不重复计。
- **休止宽限**：谱表在放音后 2.9 s、下次起音前 2.6 s 内休止不计罚；超出部分按 `0.7 + 1.4·max(0, 超出 − 6)/超出` 计；若 12 s 以上长休止后接突出的再进入，交接区间内罚分抬高到 `(峰值 − 36)/4`。
- **进入加分**：每次起音给 0.6 s 的 `36·readiness` 脉冲、4 s 线性衰减 `(2 − age/2)·对比度`、以及 `3·trail + 0.8` 的持续项。

**过渡代价**（`directorPlanner.ts`），相加：
- `τE·shift/(1 + shift)`：已显示的行被挪动（按最大位移计，约一个谱表高度饱和）；变化只按它扰动了什么计价，没有“为变而罚”的固定成本，原地替换因此几乎免费；
- `τC·Σ v_b`：淡出开始时仍在发声的谱表，按其显著度计价（拿走读者可能正在跟的线）；
- `τE·0.12·(早到 + 晚走)`：淡入/淡出跨进长休止的罚分；
- `τS·|ΔR|`；`τZ·|log₂ 缩放比| / log₂(32/18)`；`λM·(10/7)·Σd² / (Tg·vmax²)`。
- 过渡期间的收益精确积分：淡入淡出用 GL4，缩放用 GL3，在 24 px 交叉点切分。

**搜索**：
- **决策节点**：乐章首尾、曲式段起点、动机与突出音区间的起点和终点都是必选节点；显著到达前 2.45 s 与 1.3 s 的 J-cut 引导节点；再等分到每段 ≤ 4.0 s。
- **候选构型**：分支定界求必选核心；在约 11.5 / 32.7 / 60 s 的后向窗与 11.5 s 前向窗里取 Top-M 子集；承接前一构型及其去休止变体；活跃块 ≤ 8（或 B ≤ 10）时加入全员静态视图。束宽 7，搜索耗尽时依次放宽到 10/12/16/24。
- **半马尔可夫 DP**（`runSemiMarkovDagDp`）：构型就是一组行；字号不是搜索维度，而是这组行在这条边的时间跨度内放得下的最大整数像素（默认 18–32 px，`maxFitPx`；可见行的最小谱高可抬高实际缩放，求解器上限 44 px）。保持与原地替换沿用前一构型的字号。决策点收益按与字号无关的（音乐, 空白）两项缓存，边收益为 `r(h)·Σ音乐 − Σ空白`。束搜索每组行先保留 1 个位置，搜索耗尽时随束宽 12/16/24 放宽到 2/3/4 个。每条边最多跨 8 个节点、60 s；带排版感知的可容许剪枝。18/24/32 在生成候选时作为“能放几行”的高度预算。
- **之后**：Phase B 在精化图上重跑（±4 节点平移、≤ 14 s，48 节点回看）；**打磨**删掉边际收益为负的块并回填空间，每个缩减后的行组按它自己能放的最大字号比较（只接受原始收益更高且运动不增加的结果）；**到达延后**把过渡推迟到进入谱表的第一个起音。过渡总时长不设上限，镜头长度只由过渡代价与收益决定。

## ADR-4：参数（`directorEvidence.ts` · `DEFAULT_DIRECTOR_PARAMS` 等）

| 参数 | 值 | 位置 |
|---|---|---|
| 候选高度预算 / 下限 / 默认搜索上限 / 求解器上限 | 18, 24, 32 / 18 / 32 / 44 px | `DEFAULT_DIRECTOR_PARAMS.tiersPx`、`placementSolver.ts` |
| r(18 / 24) | 1.00 / 1.30，24 px 以上不再加分 | `DEFAULT_DIRECTOR_PARAMS` |
| η | 0.18 | 同上 |
| λB, λM | 0.15, 0.80 | 同上 |
| τE, τS, τZ, τC | 35, 1, 10, 20 | 同上 |
| musicWeight, entryWeight | 4, 3 | 同上 |
| d_max, L_max | 4.0 s, 60 s | 同上 |
| 束宽 B, 分支定界节点上限 | 7, 1500 | 同上 |
| 每边最多节点 | 8 | `directorPlanner.ts` |
| 休止宽限（放音后 / 起音前） | 2.9 s / 2.6 s | `directorEvidence.ts` |
| J-cut 引导节点 | 到达前 2.45 s、1.3 s | `directorEvidence.ts` |
| 淡入淡出 / 保留行限速 / 变焦速率 | 0.6 s / 180 px/s / 0.45 ln/s | `staffMotion.ts` |
| 微滑移 | ≤ 4 px 用 0.25 s | `staffMotion.ts` |
| 相机平滑 τ / 漂移上限 | 0.85 s / 9.5 px | `scrollCamera.ts` |

## ADR-5：排版、三阶段运动、Worker、相机

- **单调锁焦排版**（`placementSolver.ts`）：`placeFixed(R, s, W)` 按目标档位自己的视口判断，放不下返回 `null`，不静默降档；规则性系数只在锁焦后的 `expandSpareHeadroom` 美学余量阶段生效；刚性跨谱表依赖间距保证零碰撞和加块/扩窗双重单调。墨水几何用 16/128/1024 三级分块缓存（`staffInkProfiles.ts`）。
- **打击乐插行**（`directorPlanner.ts` · `insertPercussionRows`）：无音高打击乐不参与规划，所以有音高声部的取舍、字号和镜头与没有它时完全一样。规划完成后，镜头里正在发声的打击乐按同一字号插进去：打击乐行总在它的总谱位置（铜管之后、竖琴和弦乐之前），三种办法都只改它周围的间距：先试原地插（其余行不动），再试重排间距，最后让整个谱面用上只留给打击乐的空间（`percussionTopPadPx` / `percussionBottomPadPx`：小节号那一行、页眉压矮省下的 18 px、底部 12 px 边距）。插不下就不显示。插行后规划器已认证的过渡按原时刻复验，不通过就撤掉后一个镜头的插行。单线谱表按一个间距高的细行排（`staffGutter.ts` · `extractStaffLineSpan`），与相邻谱表的间距只由墨水决定，不加空谱表下限和乐器族间隔；它的符头是标准大小，所以不抬高字号下限。
- **锚定换人**：`placeFixedAnchored` 在同档换人时保持留下来的谱表 Y 不变。只用于行数不减少的换人；行数减少时其余行重新排布，否则走掉的行会在画面上留下空位。
- **三阶段运动**（`staffMotion.ts`）：① 淡出（源布局冻结）→ ② 滑移（只有保留行可见，五次插值；位移 ≤ 1e-9 px 才算原位换）→ ③ 淡入（目标布局冻结）。认证器与 60 fps 采样器逐帧等价。只有同档时才允许不相交换人；DP 要求保留集非空（回退路径除外）。人工/未预认证边界由编译器补一个在 T 结束的 J-cut。
- **Worker**：优先在 Worker 规划，不可用或失败时在主线程同步规划。导出等规划就绪再 ack。
- **取景框**（`placementSolver.ts` · `PLAN_VIEW_W`、`playheadOffsetPx`）：规划按 1788 px 宽的谱面区算（1920 舞台减去最窄 gutter 132），蓝线在其 30% 处（开头谱号调号放不下时最多推到 45%），蓝线前后这两段宽度加相机漂移余量决定墨水避让看哪些小节。渲染时取景框宽度为 `min(宿主宽 − gutter, 1788)`，蓝线按同一规则放，所以实际看到的总是规划取景框的子集；更宽的宿主右侧留白不画。
- **相机**：用规划给出的 `scale(t)` 构造固定蓝线时域相机，网格 20–30 ms，帧间漂移 ≤ 9.5 px。

## ADR-6：人工分镜 `guide/direction.json` 与诊断码

- **能力**：镜头有 `start`/`end` 锚点、可选 `pass`、`transition: 'cut'`，`intent` 为 `overview` 或聚焦（`primary`、`context`、`fill: 'auto'`、`allowSilent`、`note`）。规划时人工镜头先解，空隙再交给自动规划；按反复遍数投影；`context` 在 18 px 可容纳时加入；档位取放得下的最高档；与自动段的边界重新认证。
- **快速失败**：未知 `primary` 拒绝该镜头并回到自动规划（`DIRECTION_UNKNOWN_REF`）；`primary` 在 18 px 放不下时降级并报 `DIRECTION_PRIMARY_BELOW_MIN`；名单哈希不匹配整个文件作废（`DIRECTION_ROSTER_HASH_MISMATCH`）。其余诊断：`INFEASIBLE_REQUIREMENTS`、`NO_FEASIBLE_TRANSITION`、`SEARCH_LIMIT_REACHED`、`DIRECTION_PASS_UNUSED`（`trajectorySampler.ts`）。
- **校验**：网页端只查 `schemaVersion: 2`、16 位哈希和非空镜头；完整校验在 `pipeline/xcheck_cards.py`（`schemas/guide.schema.json` · `DirectionFile`，`pipeline/score_roster.py`）。
- **现状**：作品目录里没有任何乐章使用 `direction.json`。

## ADR-7：验证现状

- **基线**由 `web/scripts/director-baseline.mjs` 在真实导出捕获面上（concert-score、1920×1080、en、作品自带对齐、静音时钟）逐乐章读出 Worker 提交的规划：整份规划 + 相机节点的精确指纹、输入哈希，以及镜头/运动/硬切数、占空比、字号档占比、平均可见谱表、发声谱表显示率（按镜头粒度）、诊断码、Worker 耗时。基线依赖本机作品目录和 Chrome 版本，属于本地运行态，不进 git：改动前在旧 commit 上 `--out recordings/local/director-baseline-<commit>.json`，改动后 `--compare` 同一文件；只重构不该改变决策时，指纹必须全部一致。
- **仓库里最新的实测**是 [director-validation-14mvt-prod.csv](director-validation-14mvt-prod.csv)，在 `64e4dcb` 前后生成，**早于** `0065387`（相机漂移）和 `cf82ce9`（R4 声学先验与参数重调），所以**不代表现行代码**。当时汇总：669,483 帧，空行 1,015 块·秒，独立覆盖 91.8%，占空比 4.7%，字号 18/24/32 占 9.3/76.8/13.9%，唯一发声漏显 0，碰撞/裁切/硬切 0，Worker 耗时每乐章 0.9–3.0 s。
- **R4 的验收**只记在 `cf82ce9` 的提交说明里（马九 I m.44 小号 7/7 高度全露出、8 项总体护栏、158/158 安全检查与哈希一致、5 路 Chrome 批量最长 13.56 s），仓库里没有对应数据或脚本。
- **测试**（全是合成谱）锁定：证据细分下规划哈希逐位不变（`directorR4.test.ts`）、改名/翻译不变（`directorAdversarial.test.ts`）、硬高度单调。
- 没有 1080p 实片目视签收的记录。

---

## 已知权衡与弱点

- 大量手调常数只有提交说明作依据：先验权重、0.62/0.6 混合比、readiness 常数、宽限时间、引导节点、打断代价 τC = 20（按旧固定换镜成本标定）、λB = 0.15；可读性曲线 18/24 的取值来自 2026-12-27 的人工视频对比；24 px 以上不加分来自 2026-12-28 的人工复核（马勒 6/II m.80 一带 26 px 已完全看清），15 个乐章上换镜 −6%、换字号 −27%、重要声部被藏 110 → 87 s（三次 ±2 px 复跑均值）。
- `SEARCH_LIMIT_REACHED` 的安全布局可能低于 18 px；无可行过渡时提升为硬切（`NO_FEASIBLE_TRANSITION`）。
