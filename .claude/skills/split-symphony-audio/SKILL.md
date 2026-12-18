---
name: split-symphony-audio
description: Split a local continuous multi-movement classical audio recording into verified, zero-reencode per-movement tracks using pipeline/split_movements.py (adaptive RMS silence-gap detection, CUE sheet parsing, or explicit timestamps) with automatic ffprobe and boundary-RMS verification. Use when the user asks to split a symphony/concerto recording by movement, cut a full-work audio file or FLAC+CUE into tracks, or inspect inter-movement pauses (切分乐章、拆乐章、分轨、整轨拆分、CUE 分轨).
---

# Split Symphony Audio (`split-symphony-audio`)

将一个本地连续多乐章古典录音（整轨 FLAC / WAV / M4A / 视频音轨等）**无损切分**为逐乐章独立音频文件，满足 `fermata` 对齐与导出所需的硬标准：`start_time == 0`、零重编码、保留乐章尾音混响与合理前导静音。

> **Unix 职责边界**：本 skill **只负责本地音频分轨与边界核验**；不负责音源检索（交给 `find-classical-audio`）或音谱对齐（交给 `produce-symphony-video` / `align_audio.py`）。

---

## 1. 确认输入

从上下文推断或向用户简要确认：
- **输入文件路径**：本地连续整轨文件（建议存放于 `FERMATA_WORKS_DIR/<work-id>/sources/`，或 gitignored 的 `recordings/local/`）
- **切分依据（三选一）**：
  1. **自动检测**（默认）：乐章数量 `--count N`，可选参考时长 `--approx-durations "13:45,8:29,6:32,9:03"`（面对含长休止/强弱反差极大的慢乐章时极有效）
  2. **CUE 索引**：标准 CDDA `.cue` 文件（`--cue album.cue`）
  3. **显式时间点**：已知切点 `--splits "819.50,1327.75,1716.00"`（支持秒数或 `MM:SS.ss`）
- **输出目录与命名**：切分后建议将各乐章文件直接归入 `FERMATA_WORKS_DIR/<work-id>/movements/<mvt>/audio/<recording-id>.<ext>`（便于工作台自动发现并绑定同名 `alignments/<recording-id>.json`），也可先输出到临时/来源目录（如 `sources/split/` 或 `recordings/local/<work>_<conductor>/`）再按乐章分发

---

## 2. 第一步：先 `--inspect` 审看边界（强制先看后切）

除非使用确定性的 `--cue` 或已核实过的 `--splits`，动手切分前先跑干跑分析，确认自适应静音阈值（自动采样室内底噪 `p0.3 + 8 dB`，并自动合并 ≤0.5s 的咳嗽/翻谱短杂音）准确命中全部乐章间歇：

```bash
uv --directory pipeline run --frozen python split_movements.py \
  -i <input_audio> \
  --inspect --count <N> \
  --inspect-window 5
```

**判定标准**：
- 选中的 `N-1` 个间歇（带 `*` 标记）时间点与各乐章预期时长吻合；
- RMS 波形剖面显示前一乐章尾音已衰减到底噪，且切点后给下一乐章留有约 `1.0–1.5s` 缓冲（默认 `--lead-in 1.25`）。
- 若作品包含极长乐章内休止（General Pause）或现场噪声较大，加传 `--approx-durations`、调整 `--threshold-db` / `--min-gap`，或直接从剖面读数改用 `--splits`。

---

## 3. 第二步：无损切分与写入元数据

确认切点无误后执行流拷贝切分（默认 `--format copy`，不重编码；输出 `.m4a` 时自动加 `-movflags +faststart`，所有输出均加 `-avoid_negative_ts make_zero`）：

```bash
uv --directory pipeline run --frozen python split_movements.py \
  -i <input_audio> \
  -o <output_dir> \
  --splits "<t1>,<t2>,..." \
  --names "mvt1_<slug>,mvt2_<slug>,..." \
  --titles "I. ...,II. ...,..." \
  --artist "<Conductor>; <Orchestra>" \
  --album "<Work / Recording>"
```

- 如使用 CUE：`--cue <file.cue>`（自动解析 `TRACK` / `TITLE` / `INDEX 01`）；
- 如需要把视频音轨或无损母带统一转为 FLAC/WAV：加传 `--format flac` 或 `--format wav`。

---

## 4. 第三步：强制边界核验（脚本自动执行）

`split_movements.py` 切完后会对每个输出文件自动执行 `ffprobe` 与三段 RMS 采样（`lead [0..0.5s]`、`onset`、`tail [last 1.0s]`），输出必须全部通过以下检查才算完成：
1. **时间戳归零**：每个文件 `start=0.000s`（无 `non-zero start_time` 警告）；
2. **开头未截断**：`lead` 为静音或环境底噪（`< -35 dB`），`onset` 明显抬升，无 `loud opening` 警告；
3. **尾音未截断**：`tail` 已衰减到底噪，无 `loud ending` 警告；
4. **时长合理**：与对应版本官方曲目时长误差仅在静音留白范围内（通常数秒内）。

> **特殊情况（Attacca 无缝衔接乐章）**：若两个乐章之间没有静音间隔（如贝多芬第五交响曲第三→第四乐章），不要依赖静音检测——请与用户确认是否按统一总谱合并为一个对齐单元，或在精确听辨后用 `--splits` 指定切点并配合极短淡入淡出。
