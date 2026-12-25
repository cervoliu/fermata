# 总谱自动导播算法第一性原理调研

> **历史调研**：针对旧基线 `d77613a`。§1 的缺陷已在现行实现中全部移除，§3.2 的目标函数和参数也已被实现取代；现行设计见 [director-architecture-decisions.md](director-architecture-decisions.md)。§2 文献与 §4 消融仍是设计依据。文中代码行号指向旧版本。
>
> 本文替代已删除的历史试点基准（`director-benchmark`、`director-row-changes`、`director-reference`、`guide-handoff-verification`、`agent-guided-listening`）。所有结论来自四路独立调研：音乐学与 MIR 文献、视觉人体工学与控制数学、本库 14 个完整交响乐章实证消融（183.5 分钟实录音频），以及对 `main`（`d77613a`）源码的逐行结构审计。架构决策见 [director-architecture-decisions.md](director-architecture-decisions.md)。

---

## 1. 核心诊断：现行导播（`d77613a`）的四个结构性缺陷

现行管线的排版墨水防碰撞（`placementSolver.ts`）、五次平滑采样（`staffMotion.ts`）与固定蓝线时间域平滑相机（`scrollCamera.ts`）基础扎实，但**声部显著度评分与镜头规划层**存在四个无法靠微调权重修复的数学结构缺陷：

1. **静态乐器权重表违背声学事实且被语料证伪**：[occurrencePassageModel.ts:191-263](../web/src/plugins/score-verovio/occurrencePassageModel.ts#L191) 的静态席位表（如 `圆号 1.12 > 小号 1.02 > 长号 0.99`、`短笛 0.86`）与里姆斯基-科萨科夫声学平衡律相反，无数据来源；且正则 `hasFirstChair` 将马九 44 个 `(2)/(3)/(4)` 分部谱表标签命中首席分支、`celli?` 漏匹配 `"Cello"`。
2. **现行 `baseQ` 去掉静态表后低于随机基线**：`baseQ = 0.15 + 0.30*M_eff + 0.25*V + 0.20*D + 0.10*E`（常规有音高分支）在 14 乐章动机出现级 Top-1 命中率仅 **17.4%**（随机 **19.0%**，乘静态表后为 **24.0%**），其中 `d_fermata`（占 20%）呈反向相关（AUROC **0.426**），`E`（占 10%）在小节粒度为负信号（AUROC **0.476**）；且完全丢弃总谱中的力度、渐强弱、`Solo`/`hervortretend`/`espress.`、连线、`pizz`/`tremolo` 与装饰音。
3. **目标函数缺乏时长量纲与无衰减峰值项**：
   - `evaluateMusicalCoverage` 的 `0.3 * fPeak` 取整段最大单小节分而不乘持续时间；直接调用现行 `planAutoGap` 的合成反例复现：120 秒内仅吹 0.5 秒的圆号凭 `fPeak` 获得 94.1% 边际效用并霸屏整段 120 秒。
   - `tryAddHoldCandidate` 的 `idlePenalty = silentFrac * 1.2 < 0.6` **不乘镜头时长**，而切镜固定成本 `FIXED_SWITCH_COST = 1.8`；在其余成本相近时，任意时长内保持 `<50%` 空行的显式代价恒小于切换成本，是长休止行滞留的主要数学诱因。
   - `segmentGapIntoSpans` 的 `Jaccard >= 0.58` 阈值在 12–20 个伴奏声部中换 1–2 个独奏时仅产生 `0.08–0.20` 距离，在连续动机换声部代理测试中漏掉 **73.9%**（勃拉姆斯 **89.0%**；注：现行生产另通过显式曲式/动机边界补切，非最终漏检率）。
4. **缩放与名单强耦合、排版非单调及上游语义漏洞**：
   - `Placement` 将 `blocks` 与 `scale` 绑定，[placementSolver.ts:881-910](../web/src/plugins/score-verovio/placementSolver.ts#L881) 的 `fit()` 始终从 18 px 起算水平窗口且放不下时静默降档；[placementSolver.ts:744-764](../web/src/plugins/score-verovio/placementSolver.ts#L744) 将 `REGULARITY_MEDIAN_FACTOR` 放入硬高度检查会破坏单调性（Codex 已在马九 m3 seq 524 真实墨水几何中抓出可行性反转实锤：增加第 52 块反而使所需高度从 **822.09 px 不可行降至 819.91 px 可行**）。
   - `staffMotion.ts` 按 34 px 重算规划器选定的缩放，且 `directSwap` 会使进出声部之间出现 **2.4 秒同时不可见的过渡空窗**（保留声部仍可见）。
   - [occurrencePassageModel.ts:1293](../web/src/plugins/score-verovio/occurrencePassageModel.ts#L1293) 将齐奏/合奏动机里的每个 `occ.staves` 拆成独立硬约束 `AND`（勃三 m1 第 3 小节 `6.758–7.191 s` 在精确 tick 下出现 19 块同时必需、`931.4 px > 820 px` 的真实物理无解，其 17 块极小冲突核心已由穷举 128 个超集独立证实）；[occurrencePassageModel.ts:360](../web/src/plugins/score-verovio/occurrencePassageModel.ts#L360) 在大谱表拓扑判定中仍匹配显示名称正则，上游即破坏严格标签不变性。

---

## 2. 音乐学、听觉感知与 MIR 文献共识

### 2.1 听觉场景分析与配器分层法则

- **并发声部追踪上限**：同音色下人耳可准确计数的独立声部上限约为 3–4 条（Huron, 1989, `doi:10.2307/40285438`）。视觉上聚焦 8–12 行可读谱表并覆盖 2–4 个清晰配器层，远优于把 28 行压到不可读。
- **双外声部优势分工**：
  - **高声部旋律优势**：脑电 MMN 与外周听觉模型证实，最高同时音高主导旋律与音高偏差知觉（Trainor et al., 2014, *Hearing Research*, `doi:10.1016/j.heares.2013.07.014`）；
  - **低声部节奏/和声优势**：最低同时音高主导节拍与律动知觉（Hove et al., 2014, *PNAS*, `doi:10.1073/pnas.1402039111`）；
  - **外声部进场优势**：巴赫赋格与听觉实验均证实外声部进场远比内声部易被察觉（Huron & Fantini, 1989, `doi:10.2307/40285447`）。
- **“旧加新”与起音异步**：30 ms 内同步起音且同向进行的声部融合为单一听觉群（Bregman, 1990；Huron, 2001/2016）；新进场或异步运动声部从持续和声垫中自动剥离为前景。
- **前景显著度的直接实验证据**：Fischer & McAdams（2025, *Music Perception*, `doi:10.1525/mp.2025.2325705`）对 23 段管弦乐实测证明，相对前景度由**跨乐器组异质性**、**频谱对比度**（Sandell, 1995）与**相对力度/能量差**决定；里姆斯基-科萨科夫（1913）声学平衡律更指出力度改变时乐器组平衡比例发生质变（强奏下 1 小号 = 1 长号 = 2 圆号 = 4 木管），**全局静态乐器权重表在音乐学上不成立**。

### 2.2 符号旋律提取、交响缩编与重复声部聚类

- **信息熵与跨声部相对归一化**：Rizo et al.（*ISMIR* 2006）证明对并发声部做**曲内/窗内归一化**显著优于绝对阈值；Madsen & Widmer（2007）与 Li, Wilk, Hori & Sagayama（*IEEE CISS* 2019，直接验证于贝多芬交响曲）证明**滑动窗音程/节奏香农熵**有效追踪跨组迁移的主旋律；LStoM（*ISMIR* 2022）证明非最高音内声部主旋律依赖与上下邻声部的音高隔离度。
- **感知驱动的齐奏/融合聚类**：Antoine et al.（2021）与 Maccarini et al.（*SMC* 2025）在 OrchARD 语料上验证了「起音同步 + 音高谐和（齐奏/八度） + 力度平行」的融合聚类；开源总谱标注集 Algomus（Le et al., *DLfM* 2022）、S3（Lin et al., *ISMIR* 2024）与 `MarkGotham/Hauptstimme` 为外部无过拟合验证提供基准。
- **制谱与总谱视频工程惯例**：Elaine Gould（*Behind Bars*, 2011, p. 482）规定总谱最小可读谱高 Rastral 8 为 3.7 mm（按 CSS 绝对换算约 13.98 CSS px；Fermata 现行 **18 px** 属于 1080p 视频产品经验阈值，需结合实屏检验）；Dorico 缩编按共享休止界定的乐句决策（但在换页/换行等边界允许例外调整）；`tofucurd/score-sync-video` 验证了逐行预留空间 + 墨水包络 + $C^2$ 五次缓动（但其无可读性下限、不做超容筛选，故无法直接用于 24–54 行浪漫派大编制 1080p）。

---

## 3. 视觉人体工学与动态取景控制数学

### 3.1 视读眼动与动态布局稳定法则

- **视读前瞻跨度（Eye–Hand / Eye–Time Span）**：Furneaux & Land（1999, *Proc. R. Soc. B*）针对钢琴视奏测得前瞻时间跨度约 **1.0 秒**（快板 0.7 s，慢板 1.3 s）；Truitt et al.（1997）测得视线 68% 落在拍点前 0–2 拍。参考该视读规律与影视 **J-cut**（Leake et al., *SIGGRAPH* 2017），若提前 1.8 s 启动 0.6 s 淡入，则声部在撞线前 1.2 s 已完全显现（仍需在视频跟谱场景做盲测验证）。
- **心智图保持与缩放代价不对称**：Misue et al.（1995）与 Archambault & Purchase（2012）证明保持**上下正交序**与**邻近位置**大幅降低再定位耗时；Heer & Robertson（*IEEE TVCG* 2007）实证**坐标/缩放变更对感知的干扰高于同缩放条目进出**；van Wijk & Nuij（*IEEE TVCG* 2004）给出感知运动度量 $ds^2 = \rho^2 z^2 du^2 + \rho^{-2}(d\ln z)^2$；Dragicevic et al.（*CHI* 2011）证实慢入慢出（其实验采用分段二次缓动，非五次曲线本身）显著优于匀速插值。

### 3.2 统一量纲优化框架与控制建模

参考虚拟摄影与最优切换文献（Grundmann et al., *CVPR* 2011；Arev et al., *SIGGRAPH* 2014；Galvane et al., *AAAI* 2015；PELT, Killick et al., *JASA* 2012；SOCO, Lin et al., *INFOCOM* 2011），拟将目标函数各项统一为**「有效声部·秒（`voice·s`）」**：

$$\max_{S(\cdot),\, z(\cdot)} \; J[S, z] = \int_0^T \Bigl[ U_{\text{music}}\bigl(S(t), t\bigr) + U_{\text{legib}}\bigl(z(t)\bigr) - \lambda_{\text{blank}}\,|S_{\text{silent}}(t)| \Bigr]\,dt - \sum_{k} \Bigl( \tau_{\text{zoom}} \frac{|\ln(z_k / z_{k-1})|}{\ln(h_{\text{sat}}/h_{\min})} + \tau_{\text{swap}}\,|S_k \triangle S_{k-1}| \Bigr)$$

在**无容量耦合的孤立区间近似**下，该目标可导出清晰的解析参考尺度（实际受容量与多声部耦合影响，需以数值实测为准）：
- **有竞争时单向 1 换 1 临界时长**：$T^*_{\text{evict}} \approx \frac{2\tau_{\text{swap}}}{v_{\text{in}} + \lambda_{\text{blank}}}$（来回换回约需 $4\tau_{\text{swap}}$）；
- **稀疏段孤立全空白桥接尺度**：$R^*_{\text{bridge}} \approx \frac{2\tau_{\text{swap}}}{\lambda_{\text{blank}}}$（例如 $\tau_{\text{swap}}=5,\lambda_{\text{blank}}=0.30$ 时约 33 s；视口空白时长短于纯发声休止时长）；
- **全局变焦临界尺度**：整档放大再缩回约需 $T_{\text{solo}} > \frac{2\tau_{\text{zoom}}}{\gamma_{\text{legib}}}$（未计入两端音乐效用变化）。

---

## 4. 本库 14 乐章实证消融结果（4,820 小节 / 183.5 分钟评估小节时长，录音总长 186.0 分钟）

覆盖贝二 m1、勃三 m1–m4、勃四 m1–m4、马二 m2、马九 m1–m4 共 14 个完整总谱（含精确 480-TPQ 对齐、337 次动机出现与 333 次竞争性 GT-1 排序事件、4,428 个导赏小节 `GT-2`）。*注：马二 m2 为 MIDI 派生谱，无力度/连线/表情词，所有特征必须在小节内标准化使缺失层退化为 0。*

### 4.1 真实独立声部维度（Study A）

| 作曲家 / 窗口 | 发声谱表 $S_{\text{active}}$（中位 / P90） | 独立声部 $S_{\text{indep}}$（中位 / P75 / P90 / P95 / 最大） | $\le 8$ 行占比 | $\le 10$ 行占比 | $\le 12$ 行占比 |
|---|---|---|---:|---:|---:|
| 贝多芬（单小节） | 13 / 18 | 5 / 6 / 7 / 8 / 13 | 95.4% | **99.8%** | 99.8% |
| 勃拉姆斯（单小节） | 13 / 20 | 6 / 8 / 9 / 10 / 14 | 86.3% | **98.0%** | 99.8% |
| 马勒（单小节） | 7 / 16 | 4 / 6 / 7 / 8 / 16 | 95.0% | **99.0%** | 99.8% |
| **全语料单小节** | **10 / 18** | **5 / 7 / 8 / 9 / 16** | **91.3%** | **98.6%** | **99.8%** |
| 全语料 8 s 固定窗 | 14 / 22 | 8 / 10 / 12 / 13 / 20 | 55.9% | 77.7% | 91.7% |
| 全语料 20 s 固定窗 | 17 / 24 | 10 / 13 / 15 / 17 / 24 | 31.3% | **50.3%** | 68.8% |

- 仅以小节起音集合聚类（跳过 `isTieStopOnly` 跨小节延音）与包含延音回退的聚类口径在 **8.3% 评估时长**（912 s）上结果存在差异；窗口覆盖数为按中心窗贪心集合覆盖估测，非严格下界。

### 4.2 声部发声与休止节律（Study B，按整小节发声段统计）

- **弦乐**占空比 52.5%（贝多芬 95%、勃拉姆斯 88.2%），乐句中位 11.6 s（桥接 $\le 2$ s 后 17.9 s），休止中位 3.8 s；
- **圆号**在马勒中占空比仅 **18.6%**，乐句中位 **5.7 s**，内部休止 P90 高达 **73.3 s**（最长 1,259 s）；非圆号铜管占空比 **10.2%**，休止 P90 **96.9 s**；打击乐占空比 **3.8%**，休止 P90 **175.0 s**；
- 在模拟 60 s 窗口中，按 `fPeak + buggy_chair` 选入 Top-8 的圆号有 **中位 43.5% / P75 69.3% / P90 79.9%** 时间完全休止。

### 4.3 特征预测力与静态权重表消融（Study C，5 部作品留一交叉验证）

| 模型 / 特征（GT-1 动机出现级 `n=333`） | AUROC | Hit@1 | 相对随机提升 | Hit@3 | Rec@3 | Rec@6 |
|---|---:|---:|---:|---:|---:|---:|
| 随机发声谱表 | 0.500 | 19.0% | 1.00x | 46.5% | 26.0% | 49.5% |
| `d_fermata`（现行 20% 权重） | **0.426** | **10.7%** | **0.56x** | 29.1% | 18.9% | 40.6% |
| `fresh_entrance_E`（现行 10% 权重） | 0.503（小节 0.476） | 20.1% | 1.06x | 43.9% | 28.3% | 49.8% |
| `baseQ_only`（现行常规公式去静态表） | **0.577** | **17.4%** | **0.92x** | 44.4% | 30.4% | 56.2% |
| **`baseQ_x_chair_buggy`（现行生产代理）** | **0.651** | **24.0%** | **1.27x** | **58.0%** | **39.6%** | **66.1%** |
| 单特征：`interval_entropy` | 0.711 | 32.1% | 1.69x | 60.9% | 46.3% | 70.0% |
| 单特征：`pitch_variety` | 0.708 | 29.5% | 1.55x | 58.4% | 44.0% | 72.7% |
| 单特征：`continuity_4s` | 0.701 | 32.0% | 1.69x | 61.0% | 45.5% | 72.5% |
| 单特征：`upper_contour` | 0.673 | **41.4%** | **2.18x** | **71.7%** | **49.4%** | 69.0% |
| **`LOWO_PureObjective`（无静态表）** | **0.759** | **46.4%** | **2.44x** | **72.7%** | **54.9%** | **74.9%** |
| `LOWO_Obj + ChairFixed` | 0.760（+0.001） | 46.8%（+0.4%） | 2.47x | 73.0% | 55.1% | 75.0% |
| `Simple_ZeroTable_FP`（9 项已知动机窗标准化，非原型逐小节公式） | **0.786** | **51.2%** | **2.70x** | **77.6%** | **60.2%** | **78.9%** |

- **压力子集（第一小提琴在奏但非动机目标，`n=199/333`）**：静态表 `chair_fixed_only` 跌至 **1.0% Hit@1（AUROC 0.547）**，现行生产代理 `21.9%`，`Simple_ZeroTable_FP` 达 **39.4%（AUROC 0.752）**。
- **条件精度（小节级）**：`hervortretend`/`Hauptstimme` **2.16x**（仅 17 次触发中命中 9 次，小样本）、`upper_contour >= 0.8` **1.88x**、`rel_dyn >= +1.5` 与 `espress.`/`dolce` 各 **1.36x**；负向伴奏特征：`pizz` **0.24x**、`tremolo` **0.65x**。
- **反面证据须如实记录**：在纯显式表情标记子集（`GT-4`, `n=1,822`）上，无标记客观特征 LOWO AUROC 为 **0.609**，低于单独使用 `chair_fixed`（**0.678**，因作曲家大量在巴松/一提/单簧管/圆号上写 `espress.`/`dolce`）。

### 4.4 重复声部选代表（Study D）

89.8% 评估时长存在同度/八度重复集群，13,425 个集群小节中 78.3% 存在持续时长差 $\ge 5$ s 的主承载体。在 935 个部分命中动机集群上：
- **客观加权组合（显式标记 + 标准化乐句时长 + 音高，不含画内滞回）**：总体 **AUROC 0.658 / Hit@1 64.3%**（对比 `chair_fixed` **0.645 / 64.8%**、`chair_buggy` **0.658 / 67.1%**）；
- **低音区集群（`n=181`）**：单独按**最高演奏八度**选代表达 **AUROC 0.653 / Hit@1 61.5%**，客观加权组合为 **0.573 / 50.0%**，而静态表 `chair_fixed` 退化至 **0.501 / 48.1%**（接近随机 0.500）。

---

## 5. 主要参考文献

- Bregman, A. S. (1990). *Auditory Scene Analysis*. MIT Press.
- Huron, D. (1989, 2001, 2016). *Voice Leading: The Science behind a Musical Art*. MIT Press; `doi:10.1525/mp.2001.19.1.1`.
- Trainor, L. J. et al. (2014). High voice superiority. *Hearing Research*, `doi:10.1016/j.heares.2013.07.014`; Hove, M. J. et al. (2014). Low voice timing superiority. *PNAS*, `doi:10.1073/pnas.1402039111`.
- Fischer, M., & McAdams, S. (2025). Orchestral layer prominence. *Music Perception*, `doi:10.1525/mp.2025.2325705`; McAdams, Goodchild & Soden (2022), *MTO*, `doi:10.30535/mto.28.3.6`; Sandell (1995), `doi:10.2307/40285694`.
- Rimsky-Korsakov, N. (1913). *Principles of Orchestration*; Piston, W. (1955). *Orchestration*; Gould, E. (2011). *Behind Bars*.
- Rizo et al. (*ISMIR* 2006); Madsen & Widmer (2007); Li, Wilk, Hori & Sagayama (*IEEE CISS* 2019); Antoine et al. (2021) & Maccarini et al. (*SMC* 2025); Le et al. (*DLfM* 2022); Lin et al. (*ISMIR* 2024, S3).
- Furneaux & Land (1999, `doi:10.1098/rspb.1999.0943`); Truitt et al. (1997); Misue et al. (1995); Archambault & Purchase (2012); Heer & Robertson (*IEEE TVCG* 2007); van Wijk & Nuij (*IEEE TVCG* 2004); Dragicevic et al. (*CHI* 2011).
- Grundmann et al. (*CVPR* 2011); Gandhi et al. (*CVMP* 2014); Arev et al. (*SIGGRAPH* 2014); Galvane et al. (*AAAI* 2015); Leake et al. (*SIGGRAPH* 2017); Killick et al. (*JASA* 2012, PELT); Lin et al. (*INFOCOM* 2011, SOCO); `tofucurd/score-sync-video`.
