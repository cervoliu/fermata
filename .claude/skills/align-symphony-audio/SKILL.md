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
   - 确认 `score/full.mxl` 已由 `prepare_score.py` 生成，且 `prepare_score.py --check --input <mvt_dir>/score/full.mxl --work <work_dir> --movement-id <mvt>` 退出 `0`（总小节数与弱起 `m = 0` 和 `work.json` 完全一致）。
2. **反复结构与录音时长匹配**：
   - 若总谱含反复记号，预估 `take` / `skip` 两种演奏总拍数与录音实际时长；默认 `--repeats auto` 自动比对余弦得分，若已知版本反复选择（或存在非常规跳段），直接显式传 `--repeats take|skip` 或 `--segments '1-72,1-70,73-226'`。
3. **动态范围与速度弹性画像**：
   - 预先标记高风险段落：**极弱长段（*ppp* / *pppp* / *morendo* / *ersterbend*，常低于全曲峰值 50–72 dB）**、大幅度 rubato / 自由延长记号（fermata）、全休止（General Pause）后重进、以及跨小节静态持续音/震音双音。
   - `align_audio.py`（v2.3.0+）已在特征提取前内置 **55 Hz 四阶零相位高通滤波（`sosfiltfilt`）+ 2.5 s 滑动窗限幅 RMS 自动增益（AGC，上限 `+36 dB`）** 及 **自适应小节内曲率采样（`--subbar-epsilon-ms`，默认 `100 ms`，基于符号起音 tick 的垂直时间误差 Douglas-Peucker + 全局 PCHIP 校验）**，可自动保持 *ppp* 尾声 Chroma 信噪比并保留慢板 rubato 小节内弯曲。
4. **音频头尾静音与现场底噪**：
   - 开头有咳嗽/翻谱/掌声毛刺时，检查 RMS 剖面并记录首个真实发声时间（必要时传入 `--start-sec`）；
   - 现场录音乐章结束后常带 **20–60 秒无声静场或 < 55 Hz 空调/音乐厅次声低频轰鸣**。`detect_musical_window` 默认已在 55 Hz 高通音频上执行 0.5 s 持续活跃尾音检测以剥离低频轰鸣；若遇到极长渐逝尾声或曲后掌声干扰，再用高频音乐频段（`>= 120 Hz` 高通 RMS + 终和弦基频衰减）复核真实离弦点并按需显式传入 `--end-sec`。

---

## Step 2：初版 SyncToolbox 对齐与强制 QA 排查

只传规范总谱 `score/full.mxl`：小节网格与声学特征都来自它，对齐文件钉住它的 `scoreSha256`。

```bash
uv --directory pipeline run --frozen python align_audio.py \
  -s <mvt_dir>/score/full.mxl \
  -a <mvt_dir>/audio/<recording-id>.<ext> \
  -o <mvt_dir>/alignments/<recording-id>.json \
  --recording-id <recording-id> \
  --label "<Conductor / Orchestra (Year)>"
```

### 硬禁令：绝不可仅凭 `highConfidenceRatio > 95%` 放行！

虽然 `align_audio.py` 已内置 55 Hz HPF + 限幅 AGC（可将 `-60..-72 dB` 弱奏抬升回 SyncToolbox `quantize_chroma(norm_thresh=0.001)` 有效区），但在极端 >2.0x 局部延长音（超出 SyncToolbox `(1,2)/(2,1)` 步长斜率上限）、超长全休止或极低信噪比房间底噪段，DTW 仍可能把累积时间差倾倒到个别小节或把小节内急剧 ritardando 压平。

**每版初跑后必须完成 5 项 QA 排查：**

1. **指标与特征存活体检**：
   - 检查 `qa.anomalies`、`qa.longWaitBarCount` / `longWaitBars`、`qa.silenceBarCount` / `silenceBars`、`qa.subbarPointCount`；
   - 检查 `inputBinding.leadTrimEvidence.audioPreprocess` 中的 `nonzeroChromaRatio`（健康应接近 `>= 95%`）与 `gainCapFraction`；
   - 扫描全部 `points` 的最低 `confidence`，排查任何 `confidence == 0` 卡死小节，以及大段连续小节时长高度雷同的假性匀速区；
   - 检查 `qa.tuningWarning`（`|tuningOffsetCents| > 45`）与 `qa.repeatWarning`（`margin < 0.03`）。
2. **头尾绑定与小节内 Rubato 精度体检**：
   - 检查 `inputBinding.leadTrimEvidence`：`startSec`、`endSec`、`firstSoundingTick`、`leadRestClampedToZero`、`openingTempoBpm`、`subbarPointCount`；
   - 对慢速（`> 4 s/bar`）开头/独奏/齐奏 rubato 乐段（如马勒第九第四乐章 `m.1–2` 弦乐齐奏回音装饰音），**优先用 `librosa.pyin`（单音基频 `f0`，±2 音分，~23 ms 帧精度）** 替代粗糙的 12-bin CQT 核验小节内逐音起音时刻与 `tickToTime` 曲线，确认小节线及关键装饰音/和声切换误差 `< 0.3–0.5 s`（多声部织体仍用局部 CQT Chroma）。
3. **非循环 RMS 地标交叉核对（必做）**：
   - 从总谱挑选 **5–8 个强弱突变无可争议的地标小节**（如 *ff* 高潮爆发、*subito pp* 骤降、长休止后全奏重进），提取对齐时间点前后 ±2 s 的真实音频 RMS 曲线跳变边缘，核对对齐误差（目标 **`< 0.7 s`**）。
4. **连续滚屏播放头—音符视觉同步抽检**：
   - 对含**长持续音紧邻密集短音装饰音/回音（如 32 分音符群 + 重降/还原记号）**的慢板小节，确认 `ContinuousScoreView` 的约束平滑相机将蓝色竖直播放头紧贴当前高亮音符符头（不再超前或滞后 1–2 个符头），且无小节内明显拖滞。
5. **分诊决策**：
   - 若以上全部清零且地标误差 `< 0.7 s`，直接进入 Step 4；
   - 只要存在任意卡死小节、静音小节、开头/尾声漂移、超 2.0x fermata 压缩或地标误差 `>= 0.7 s`，必须进入 Step 3 局部精修循环。

---

## Step 3：局部精修闭环（Local-Refinement Loop）

针对不同失效根因，以确定性信号分析提取精确小节锚点 `[[tick, absSec], ...]`，通过 `--anchors <anchors.json>`（配合 `--start-sec` / `--end-sec`）重跑 `align_audio.py`，直至所有缺陷清零：

### A. 极弱 *ppp* / *pppp* 段落与尾声：复查内置 HPF+AGC，必要时做子段 DTW

`align_audio.py` 已对全曲自动应用 55 Hz HPF + 2.5 s 限幅 AGC（`+36 dB`），绝大多数 `-55..-72 dB` 尾声（如马勒第九第四乐章 `m.159–185`）无需手写子段脚本即可一次通过。仅当 `gainCapFraction` 偏高、房间底噪淹没极稀疏单音，或存在超过 `2.0x` 的局部延长音导致尾声某段漂移时，才截取该子段跑局部 `MrMsDTW` 提取锚点：

1. **高通去次声**：沿用 55 Hz（或针对极强厅堂低频时用 80–120 Hz）4 阶零相位高通滤波（`scipy.signal.butter` + `sosfiltfilt`）；
2. **滑动窗 RMS 自动增益（AGC）**：用 `2.5–6 s` 平滑窗计算局部 RMS 包络，将弱奏弦乐平滑抬升至目标 RMS（增益上限 `<= 63x` / `+36 dB`）；
3. **子段 SyncToolbox `MrMsDTW`**：沿用主对齐测得的 `tuning_offset`，对子段音频与对应小节区间的符号音符跑 `compute_audio_sync_features` + `run_mrmsdtw`；
4. **逐小节余弦与基频复核**：打印子段内每小节的对齐时间、小节时长、局部 BPM 与均值 Chroma 余弦相似度（健康区通常 `cos >= 0.80–0.98`）；对极稀疏单音/齐奏换音，用 `librosa.pyin` 精确定位起音时刻，多声部和声则辅以局部 CQT Chroma。

### B. 慢乐章渐逝尾声（*ersterbend* / *morendo*）与曲后静场

- 若内置 55 Hz HPF 持续尾音检测仍将 `endSec` 拉进曲后静场或被远处噪声触发，用 `>= 120 Hz` 高通 RMS 叠加终和弦基频能量逐秒追踪衰减曲线，找出弓子离弦的真实物理时刻并显式传入 `--end-sec`；
- 切勿让末小节被拖入 30–60 s 的曲后静场，否则不仅产生虚假超长小节，还会触发 `silenceBars` 告警。

### C. 开头 Rubato、独奏/齐奏装饰音、静默重进与跨小节静态和声

- **独奏或齐奏（unison/octave）rubato / 装饰音段（首选 `librosa.pyin`）**：粗粒度 12-bin CQT 在慢速揉弦、半音回音（如 `B𝄫4–A♭4–G♮4–A♭4`）与厅堂混响下易发生邻音串扰；请使用 `librosa.pyin(y_seg, fmin=..., fmax=..., sr=sr, frame_length=2048, hop_length=512)` 提取单音基频 `f0`（±2 音分、~23 ms 分辨率），直接以半音/音分阶跃边沿定位精确换音时刻。
- **多声部和声/静默重进**：打印目标区 `0.5–1.0 s` 局部 CQT Chroma + RMS 剖面，定位确切和声/织体切换时刻并写入锚点。
- **小节内曲率采样粒度**：`align_audio.py` 默认 `--subbar-epsilon-ms 100` 自动保留偏差 > 100 ms 的小节内符号起音点；对含极端 >2.0x fermata 的小节，可将 `pyin` 测得的精确小节内锚点写入 `--anchors`（或在需要更紧凑/更密输出时显式调节 `--subbar-epsilon-ms`）。

### D. `--anchors` 编写与 SyncToolbox 斜率硬约束

将核实后的小节锚点写入临时 JSON（`[[tick, absSec], ...]`，严格按 `tick` 与 `absSec` 递增），注意两条 SyncToolbox 底层物理约束：
1. **窗口内边界**：所有锚点必须严格落在对齐窗口内部（`0.2 < s_sec < win_dur - 0.2` 且 `0.2 < r_sec < win_dur - 0.2`）；
2. **`(1,2)/(2,1)` 步长斜率上限**：SyncToolbox `sync_via_mrmsdtw_with_anchors` 允许的最大局部拉伸倍率为 **`2.0x`**（最小 **`0.5x`**）。对任意相邻锚点段（含末锚点到 `endSec`），务必校验 `0.5 < (r2 - r1) / (s2 - s1) < 2.0`（其中 `s` 按全局 `sec_per_ql` 换算）；若某延长音小节超出 `2.0x`，调整 `--end-sec` 或邻近锚点分布以防 SyncToolbox 丢弃锚点并把误差挤压到相邻小节；
3. **全局盲区密集锚定**：在全局特征已失信噪比的 `-55 dB` 尾声区，应**逐小节锚定** AGC 子段结果（而非每隔 2–3 小节抽样），否则未锚定的 2 小节空隙内全局 DTW 仍会退化为对角线匀速步进。

重跑对齐：

```bash
uv --directory pipeline run --frozen python align_audio.py \
  -s <mvt_dir>/score/full.mxl \
  -a <mvt_dir>/audio/<recording-id>.<ext> \
  -o <mvt_dir>/alignments/<recording-id>.json \
  --recording-id <recording-id> \
  --label "<Conductor / Orchestra (Year)>" \
  --end-sec <verified_end_sec> \
  --anchors <work_dir>/sources/<recording-id>-anchors.json
```

循环精修直至：`longWaitBarCount == 0`、`silenceBarCount == 0`（对全部发声小节）、零 `confidence == 0` 卡死点、中段 RMS 地标全部 `< 0.7 s`。最终锚点文件留在 `<work_dir>/sources/`，保证用同样参数重跑能逐点复现对齐；任何手工改点只写进 `<recording-id>.override.json`，绝不直接改 `alignments/<recording-id>.json`。

**复现已有对齐**（修谱后重对齐等）：对齐文件的 `inputBinding.request` 记录了全部影响结果的参数（窗口、锚点内容、反复、DTW 阈值），用 `--replay` 原样重跑，不要从文件反推参数：

```bash
uv --directory pipeline run --frozen python align_audio.py \
  -s <mvt_dir>/score/full.mxl -a <mvt_dir>/audio/<recording-id>.<ext> \
  -o <new.json> --replay <mvt_dir>/alignments/<recording-id>.json
```

- 旧文件没有 `request` 时 `--replay` 直接报错：去转录或 `sources/` 找回原始 `--start-sec/--end-sec/--anchors` 显式传入。
- 音频与对齐时的 `audioSha256` 不同时 `--replay` 也会拒绝：窗口和锚点是那份音频的秒数。**重新编码或改动音频（含增益调整）后必须重新对齐，绝不手改 `audioSha256`。**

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
3. **小节内与视觉播放头同步复核**：
   - 检查 `qa.subbarPointCount` 合理（线性段落紧凑，慢板 rubato 段落自动保留关键子拍点），并抽查 1–2 处慢板装饰音/回音小节在工作台连续滚屏下**高亮音符符头与蓝色竖直播放头是否重合**；
4. **契约与全包校验**：
   ```bash
   uv --directory pipeline run --frozen python xcheck_cards.py <mvt_dir>
   ```
   确保 `alignment.schema.json`、严格单调 tick/时间戳及 `movementEndTick` 全部通过（退出码 0）。
5. **交接主观抽检清单给用户**：
   - 在回复中明确列出已通过的客观指标（`highConfidenceRatio`、`anomalyCount`、`longWaitBarCount`、`subbarPointCount`、`nonzeroChromaRatio`、开头 `pyin`/小节内误差、中段 RMS 地标误差、尾声处理），并点名 **2–4 处仍带强指挥主观弹性（如极长 fermata、呼吸气口、*ersterbend* 尾音）的小节**，提示用户可在工作台 **Calibrator 抽屉**中人耳抽听微调——微调会自动独立落盘为 `alignments/<recording-id>.override.json`，不破坏不可变对齐底稿。
   - **数据边界**：`FERMATA_WORKS_DIR` 内的商业音频与对齐成品属于外部工作目录，绝不提交进 `fermata` 代码仓库。
