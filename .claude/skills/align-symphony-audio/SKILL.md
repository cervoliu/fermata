---
name: align-symphony-audio
description: Agent-in-the-loop audio-to-score alignment, acoustic QA triage, and local-refinement anchoring for fermata using pipeline/align_audio.py (SyncToolbox 50 Hz MrMsDTW). Use when aligning a classical recording to a MusicXML score, diagnosing alignment drift or stalled bars in ppp/rubato/leading-rest passages, deriving --anchors via RMS landmarks or gain-normalized sub-window DTW, or running dual-recording --cross-check verification (音谱对齐、对齐音频、精修对齐、修复对齐漂移、核验同步).
---

# Align Symphony Audio (`align-symphony-audio`)

为 `fermata` 的单个乐章建立**经声学事实核验的 480 TPQ 音谱对齐底稿**（`alignments/<recording-id>.json`），执行强制的 **Agent-in-the-loop 体检 → 初跑 → 声学 QA 排查 → 局部精修 → 终审门禁**闭环，杜绝“表面 `highConfidenceRatio > 95%` 但开头休止滞后或 *ppp* 尾声卡死”的隐蔽对齐缺陷。

> **Unix 职责边界**：本 skill **只负责 Stage 5 本地音谱对齐、声学核验与 `--anchors` 精修**；不负责找谱（`find-classical-score`）、找录音（`find-classical-audio`）、整轨分轨（`split-symphony-audio`）或写导赏（`author-movement-guide`）。

---

## Step 1：对齐前体检（Preflight Check）

动手跑 `align_audio.py` 前，先摸清乐谱与音频的 4 项硬约束：

1. **开头全声部休止（`firstSoundingTick`）与弱起小节（`m = 0`）**：
   - 检查乐谱首个发声音符是否晚于 `tick = 0`（如马勒第九第四乐章 `m.1` 第一拍四分休止、`firstSoundingTick = 480`；贝多芬第五第一乐章 `m.1` 八分休止、`firstSoundingTick = 240`）。
   - `align_audio.py` 会自动检测 `firstSoundingQl > 0`，将 `startSec` 锚定到首个发声音符起音并按局部开头速度向后外推 `m.1 beat 1`（若被截断至 `0.0s`，会自动在 `firstSoundingTick` 处插入显式子拍起音点以保证零滞后）。
   - 核对 `study.musicxml`、`full.mxl` 与 `study.reduction-map.json` 的总小节数及弱起 `m = 0` 完全一致。
2. **反复结构与录音时长匹配**：
   - 若总谱含反复记号，预估 `take` / `skip` 两种演奏总拍数与录音实际时长；默认 `--repeats auto` 自动比对余弦得分，若已知版本反复选择（或存在非常规跳段），直接显式传 `--repeats take|skip` 或 `--segments '1-72,1-70,73-226'`。
3. **动态范围与速度弹性画像**：
   - 预先标记高风险段落：**极弱长段（*ppp* / *pppp* / *morendo* / *ersterbend*，常低于全曲峰值 50–65 dB）**、大幅度 rubato / 自由延长记号（fermata）、全休止（General Pause）后重进、以及跨小节静态持续音/震音双音。
4. **音频头尾静音与现场底噪**：
   - 开头有咳嗽/翻谱/掌声毛刺时，检查 RMS 剖面并记录首个真实发声时间（必要时传入 `--start-sec`）；
   - 现场录音乐章结束后常带 **20–60 秒无声静场或 < 120 Hz 空调/音乐厅次声低频轰鸣**，可能诱使全频带尾音检测把 `endSec` 拉进曲后静场——遇到慢乐章渐逝尾声，务必用高频音乐频段（`>= 120 Hz` 高通 RMS + 终和弦基频衰减）确定真实离弦点（`--end-sec`）。

---

## Step 2：初版 SyncToolbox 对齐与强制 QA 排查

优先同时传入 Study Score（规范小节网格）与完整总谱（更丰富的和声/织体声学特征）：

```bash
uv --directory pipeline run --frozen python align_audio.py \
  -s <mvt_dir>/score/study.musicxml \
  --feature-score <mvt_dir>/score/full.mxl \
  --reduction-map <mvt_dir>/score/study.reduction-map.json \
  -a <mvt_dir>/audio/<recording-id>.<ext> \
  -o <mvt_dir>/alignments/<recording-id>.json \
  --recording-id <recording-id> \
  --label "<Conductor / Orchestra (Year)>"
```

### 硬禁令：绝不可仅凭 `highConfidenceRatio > 95%` 放行！

SyncToolbox `audio_to_pitch_features` → `quantize_chroma` 按**全曲全局最大值**量化特征。当慢乐章 *ppp* 段落（`-55..-70 dB`）落入全局量化底噪之下时，局部代价矩阵变平，MrMsDTW 会沿主对角线按全局平均速度（`sec_per_ql`）死板匀速平推，使周围所有小节看似 `confidence = 1.0`，同时把累积的时间差全部倾倒在 1–2 个灾难性卡死小节上（如 35 s / 104 s 的单小节停滞）。

**每版初跑后必须完成 4 项 QA 排查：**

1. **指标与陷阱体检**：
   - 检查 `qa.anomalies`、`qa.longWaitBarCount` / `longWaitBars`、`qa.silenceBarCount` / `silenceBars`；
   - 扫描全部 `points` 的最低 `confidence`，排查任何 `confidence == 0` 卡死小节，以及大段连续小节时长高度雷同（贴近全局平均 `bar_ql * sec_per_ql`）的假性匀速区；
   - 检查 `qa.tuningWarning`（`|tuningOffsetCents| > 45`）与 `qa.repeatWarning`（`margin < 0.03`）。
2. **头尾绑定证据体检**：
   - 检查 `inputBinding.leadTrimEvidence`：`startSec`、`endSec`、`firstSoundingTick`、`leadRestClampedToZero`、`openingTempoBpm`；
   - 对照前 4 小节音频的局部 CQT Chroma，确认 `m.1` 首个发声音符及 `m.2–m.4` 每次明显和声切换误差 `< 0.5 s`。
3. **非循环 RMS 地标交叉核对（必做）**：
   - 从总谱挑选 **5–8 个强弱突变无可争议的地标小节**（如 *ff* 高潮爆发、*subito pp* 骤降、长休止后全奏重进），提取对齐时间点前后 ±2 s 的真实音频 RMS 曲线跳变边缘，核对对齐误差（目标 **`< 0.7 s`**）。
4. **分诊决策**：
   - 若以上全部清零且地标误差 `< 0.7 s`，直接进入 Step 4；
   - 只要存在任意卡死小节、静音小节、开头/尾声漂移或地标误差 `>= 0.7 s`，必须进入 Step 3 局部精修循环。

---

## Step 3：局部精修闭环（Local-Refinement Loop）

针对不同失效根因，以确定性信号分析提取精确小节锚点 `[[tick, absSec], ...]`，通过 `--anchors <anchors.json>`（配合 `--start-sec` / `--end-sec`）重跑 `align_audio.py`，直至所有缺陷清零：

### A. 极弱 *ppp* / *pppp* 段落与尾声：局部高通 + 滑动窗 AGC 子段 DTW

当弱奏段在全局特征中失信噪比时，不要手猜时间戳——直接截取该段落（从前方已验证的高置信度锚点小节起到真实音乐结束点），做局部动态归一化后再跑子段 `MrMsDTW`：

1. **高通去次声**：对子段音频做 ~`55 Hz` 4 阶零相位高通滤波（`scipy.signal.butter` + `sosfiltfilt`），剥离音乐厅 HVAC / 地板低频轰鸣，避免底噪主导增益包络；
2. **滑动窗 RMS 自动增益（AGC）**：用 ~`6 s` 平滑窗计算局部 RMS 包络，将 `-60 dB` 弱奏弦乐平滑抬升至满幅附近（最大增益设上限如 `<= 40x` / `+32 dB`，避免纯静音底噪被无限放大）；
3. **子段 SyncToolbox `MrMsDTW`**：沿用主对齐测得的 `tuning_offset`，对归一化后的子段音频与对应小节区间的符号音符跑 `compute_audio_sync_features` + `run_mrmsdtw`；
4. **逐小节 Chroma 余弦复核**：打印子段内每小节的对齐时间、小节时长、局部 BPM 与均值 Chroma 余弦相似度（健康区通常 `cos >= 0.80–0.98`）；对极稀疏单音/半小节休止处，辅以 `0.5–1.0 s` 局部 CQT Chroma 核实精确换音时刻。

### B. 慢乐章渐逝尾声（*ersterbend* / *morendo*）与曲后静场

- 用 `>= 120 Hz` 高通 RMS 叠加终和弦基频能量逐秒追踪衰减曲线，找出弓子离弦的真实物理时刻（如 RMS 骤降并跌入高通底噪平台处），显式传入 `--end-sec`；
- 切勿让末小节被拖入 30–60 s 的曲后静场，否则不仅产生虚假超长小节，还会触发 `silenceBars` 告警。

### C. 开头 Rubato、静默重进与跨小节静态和声

- 对大幅 rubato / fermata 过渡（如进入主和弦前的延留音）或两小节同和弦静态持续音导致的单条小节线偏移，打印目标区 `0.5–1.0 s` 局部 CQT Chroma + RMS 剖面，定位确切和声/织体切换时刻并写入锚点。

### D. `--anchors` 编写与 SyncToolbox 斜率硬约束

将核实后的小节锚点写入临时 JSON（`[[tick, absSec], ...]`，严格按 `tick` 与 `absSec` 递增），注意两条 SyncToolbox 底层物理约束：
1. **窗口内边界**：所有锚点必须严格落在对齐窗口内部（`0.2 < s_sec < win_dur - 0.2` 且 `0.2 < r_sec < win_dur - 0.2`）；
2. **`(1,2)/(2,1)` 步长斜率上限**：SyncToolbox `sync_via_mrmsdtw_with_anchors` 允许的最大局部拉伸倍率为 **`2.0x`**（最小 **`0.5x`**）。对任意相邻锚点段（含末锚点到 `endSec`），务必校验 `0.5 < (r2 - r1) / (s2 - s1) < 2.0`（其中 `s` 按全局 `sec_per_ql` 换算）；若某延长音小节超出 `2.0x`，调整 `--end-sec` 或邻近锚点分布以防 SyncToolbox 丢弃锚点并把误差挤压到相邻小节；
3. **全局盲区密集锚定**：在全局特征已失信噪比的 `-55 dB` 尾声区，应**逐小节锚定** AGC 子段结果（而非每隔 2–3 小节抽样），否则未锚定的 2 小节空隙内全局 DTW 仍会退化为对角线匀速步进。

重跑对齐：

```bash
uv --directory pipeline run --frozen python align_audio.py \
  -s <mvt_dir>/score/study.musicxml \
  --feature-score <mvt_dir>/score/full.mxl \
  --reduction-map <mvt_dir>/score/study.reduction-map.json \
  -a <mvt_dir>/audio/<recording-id>.<ext> \
  -o <mvt_dir>/alignments/<recording-id>.json \
  --recording-id <recording-id> \
  --label "<Conductor / Orchestra (Year)>" \
  --end-sec <verified_end_sec> \
  --anchors /tmp/<recording-id>_anchors.json
```

循环精修直至：`longWaitBarCount == 0`、`silenceBarCount == 0`（对全部发声小节）、零 `confidence == 0` 卡死点、中段 RMS 地标全部 `< 0.7 s`。清理临时 `/tmp/*_anchors.json`。

---

## Step 4：终审门禁与人耳复核交接（Verification Gate）

完成精修后，必须全部通过以下门禁才算 Stage 5 交付完成：

1. **双录音闭环交叉验证**（同乐章且同反复结构下存在 `>= 2` 版录音时必跑）：
   ```bash
   uv --directory pipeline run --frozen python align_audio.py \
     --cross-check <audio_a> <align_a.json> <audio_b> <align_b.json> --strict-qa
   ```
   要求 `medianLoopErrMs <= 250ms`、`coveragePct >= 98%`，并对 `worstBars` 逐条复查。
2. **中段零回归核验**：确认施加 `--anchors` 后，原本准确的中段 RMS 地标漂移 `< 0.2 s`（总误差仍 `< 0.7 s`）。
3. **契约与全包校验**：
   ```bash
   uv --directory pipeline run --frozen python xcheck_cards.py <mvt_dir>
   ```
   确保 `alignment.schema.json`、严格单调 tick/时间戳及 `movementEndTick` 全部通过（退出码 0）。
4. **交接主观抽检清单给用户**：
   - 在回复中明确列出已通过的客观指标（`highConfidenceRatio`、`anomalyCount`、`longWaitBarCount`、开头/中段 RMS 地标误差、尾声处理），并点名 **2–4 处仍带强指挥主观弹性（如极长 fermata、呼吸气口、*ersterbend* 尾音）的小节**，提示用户可在工作台 **Calibrator 抽屉**中人耳抽听微调——微调会自动独立落盘为 `alignments/<recording-id>.override.json`，不破坏不可变对齐底稿。
   - **数据边界**：`FERMATA_WORKS_DIR` 内的商业音频与对齐成品属于外部工作目录，绝不提交进 `fermata` 代码仓库。
