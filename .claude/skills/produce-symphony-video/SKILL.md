---
name: produce-symphony-video
description: End-to-end production workflow for turning a complete symphony (or multi-movement classical work) into synchronized score-following commentary videos in fermata — from repertoire selection, score/audio acquisition, condensed-score reduction, audio-score alignment, and score-grounded guide authoring to 15s preview verification, background MP4 export, and optional multi-movement concatenation. Use when the user asks to produce a full symphony/work video from scratch, onboard a new work bundle into FERMATA_WORKS_DIR, or run the complete workflow from picking a piece to exporting MP4s (制作交响曲视频、新开一部作品、从选曲到导出视频、全流程出片).
---

# Produce Symphony Video (`produce-symphony-video`)

端到端编排一部完整交响曲（或多乐章古典作品）在 `fermata` 中的生产闭环：**选曲立项 → 找谱与标准化 → 找无损录音与分轨 → 搭建作品包 → 生成缩编谱 → 音谱对齐与校核 → 编写总谱驱动导赏 → 15 秒预览定妆 → 后台全乐章导出与成片合成**。

本 skill 作为总控工作流，各专项环节直接复用项目内既有 skill，不重复造轮子：
- 找谱：调用 `find-classical-score`
- 找无损音频：调用 `find-classical-audio`
- 整轨按乐章分轨：调用 `split-symphony-audio`（`pipeline/split_movements.py`）
- 音谱对齐与 QA 精修：调用 `align-symphony-audio`（`pipeline/align_audio.py`）
- 写曲式/动机/导赏：调用 `author-movement-guide`

---

## Stage 0：选曲立项与规格锁定

开始前与用户确认 4 项基本约束（能从上下文推断的直接给出默认建议）：
1. **曲目与范围**：作曲家、作品号、覆盖全部乐章还是先做试点乐章（整部交响曲建议**先完整跑通 1 个代表乐章出 15s 预览**，验证无误再批量铺开其余乐章）。
2. **呈现形态**：连续卷轴（`scroll`）还是翻页（`paged`）、默认展示完整总谱还是 4–6 行缩编谱、是否包含双语导赏（`en` + `zh-CN`）及声乐歌词（`vocal-lyrics`）。
3. **发布目标与版权边界**：本地研究对比，还是公开视频平台发布（影响录音授权选择与成片规格，如 `1080p`/`4K`、`60 fps`）。
4. **作品存储根目录**：确认 `FERMATA_WORKS_DIR`（shell 环境或 `web/.env.local`）及目标 `<work-id>`（kebab-case，如 `mahler-symphony-2`）。

---

## Stage 1：获取、审定与离线规范化权威总谱（按乐章）

按乐章调用 **`find-classical-score`** 获取最高可信度的机器可读总谱（严选学术校勘谱或经核验的 OpenScore 语料；仅在无开源校勘谱时例外准入社区总谱，拒收 MIDI 反导谱），将原始下载件留存于 `<work-id>/sources/`，并锁定 IMSLP 权威 PDF 参照版。

**入库前硬核对与一次性转正（每个乐章必做，绝不留给渲染器兜底）：**
1. 若来源为 `.mscz`，通过 MuseScore CLI 导出原始 `.mxl` 存入 `sources/`：
   ```bash
   mscore -o <work_dir>/sources/<mvt>_raw.mxl <input>.mscz
   ```
2. **对照 IMSLP 权威 PDF 核对并修正 `<part-list>` / 移调 / 反复 / 弱起**：确认是否存在弱起小节（`m = 0`）、全休止引导小节、拍号/调号变化、不规则小节（`irregularBars`）及反复记号。
3. **运行 `prepare_score.py` 生成唯一权威正本 `score/full.mxl`**：原始下载留在 `sources/` 不动；选定（必要时按审计校正，校正清单记入 `sources/corrections.json`）的源版本放到 `<mvt_dir>/score/source.mxl`，再：
   ```bash
   uv --directory pipeline run --frozen python prepare_score.py \
     --input <mvt_dir>/score/source.mxl \
     --output <mvt_dir>/score/full.mxl \
     --work <work_dir> --movement-id <mvt> \
     --json
   ```
   同目录会写出 `full.prepare.json`（源哈希、参数、产物哈希），用来复现。
   根据 `--json` 输出的 `candidates` 对照 IMSLP 总谱确认全团级速度/表情词，在 decisions 文件中逐条批准原文（`{"<小节>": ["<原文>"]}`，演奏法如 `pizz.` 不得批准），再以 `--decisions <decisions.json>` 将其唯一落位到首行 `<tempo>`，确保 `prepare_score.py --check --input <mvt_dir>/score/full.mxl --json` 零错误通过（退出码 `0`）。

---

## Stage 2：获取无损音频与乐章分轨

调用 **`find-classical-audio`** 准备合法、无 DRM 的 **16-bit / 44.1 kHz FLAC 或 WAV**（商业无损或公版录音，绝不提交进仓库）：
- 未切分的整轨母带/原始下载文件可统一放在 `FERMATA_WORKS_DIR/<work-id>/sources/`；
- 分轨后的逐乐章音频直接放入对应乐章的 `FERMATA_WORKS_DIR/<work-id>/movements/<mvt>/audio/<recording-id>.<ext>`，与 `alignments/<recording-id>.json` **同名即自动绑定**（工作台打开或切换乐章时自动挂载播放、无需手动导入，导出时本地服务端直读零上传）。

**入库前硬核对：**
1. **一乐章一轨**：若获取的是整部交响曲单文件（或 FLAC+CUE），调用 **`split-symphony-audio`**（`pipeline/split_movements.py`）先 `--inspect` 审看乐章间歇再无损切分，并将各乐章成品放入 `movements/<mvt>/audio/<recording-id>.<ext>`，确认零 `WARN`；
2. **核对反复一致性**：确认目标录音在呈示部、谐谑曲等处的反复处理与 Stage 1 总谱一致；若不一致，明确记录需要在对齐阶段启用 `--expand-repeats` 或调整总谱反复；
3. 如做多版本对比，可在同一乐章的 `audio/` 下并列放入多版录音（不同 `<recording-id>`），建议至少配 1 版音质干净、节奏稳健的现代参考录音作为主对齐基准。

---

## Stage 3：搭建作品包骨架（`FERMATA_WORKS_DIR/<work-id>/`）

在 `FERMATA_WORKS_DIR` 下建立标准目录结构（谱子、导赏、对齐与本地录音统一收拢在同一作品目录下，通过独立子目录保持版权隔离）：

```text
<work-id>/
  work.json                        # 作品清单、locales、各乐章元数据与相对路径
  i18n/zh-CN.json                  # 可选：作品级中文标题/作曲家覆盖（纯文本）
  sources/                         # 可选（私有）：未切分的整轨母带/原始下载文件
  movements/
    mvt1/
      score/
        source.mxl                 # Stage 1 选定的源版本（如有校正，见 sources/corrections.json）
        full.mxl                   # Stage 1 prepare_score.py 产出的规范总谱（一人一行）：小节网格、对齐钉住的哈希、展开总谱视图
        full.prepare.json          # prepare_score.py 回执：源哈希、参数、产物哈希
        condensed.musicxml         # Stage 4 生成的 4–6 行缩编谱（一个乐器族一行，仅供显示）
        full.musicxml              # Stage 4 生成的总谱（一种乐器一行，仅供显示）
      guide/
        form.json                  # Stage 6 曲式分段
        motifs.json                # Stage 6 音符级动机标注（Schema v3，绑定 staffRosterHash）
        commentary.json            # Stage 6 分级导赏
        direction.json             # 可选：Stage 6/7 精确导播分镜覆盖（Schema v2，绑定 staffRosterHash）
        lyrics.json                # 可选：声乐/合唱乐章歌词
      i18n/zh-CN.json              # 可选：乐章级中文纯文本覆盖
      alignments/
        demo.alignment.json        # 内置无声演示时钟
        <recording-id>.json        # Stage 5 生成的不可变 480 TPQ 对齐底稿（与下方音频同名自动绑定）
        <recording-id>.override.json # 可选：工作台校准抽屉生成的微调覆盖层（一键恢复即删除此文件）
      audio/                       # 本地私有录音（自动发现、仅限回环 Range 播放、绝不提交）
        <recording-id>.flac        # 支持 .flac / .wav / .m4a / .mp3 / .ogg / .opus / .aac（同乐章 stem 需唯一）
    mvt2/ ...
```

在 `work.json` 中为每个乐章填齐 `id`、`index`、`title`、`tempoMarking`、`keySignature`、`timeSignature`、`meter`（拍号、`totalMeasures`、按需填写的 `changes` 和 `irregularBars`，弱起用 `m = 0` 的实际 tick 数）、`enabledPlugins`（常用顺序：`score-verovio`、`motifs`、`multi-level-commentary`、`form-timeline`，声乐乐章加 `vocal-lyrics`）以及 `paths`（`score` = `score/full.mxl`、`condensedScore` = `score/condensed.musicxml`、`fullScore` = `score/full.musicxml`、`form`、`motifs`、`commentary`、`alignment`，可选 `lyrics`）。

---

## Stage 4：生成缩编谱和总谱（逐乐章）

对每个乐章的规范总谱 `score/full.mxl` 运行两次缩编脚本：`--by family` 生成 4–6 行实音缩编谱（一个乐器族一行），`--by instrument` 生成总谱（一种乐器一行，同种乐器的几个声部共用一行；短笛、低音大管、低音提琴写在记谱八度）。两者都只用于显示，不影响对齐：

```bash
uv --directory pipeline run --frozen python condense_score.py --by family \
  -i <mvt_dir>/score/full.mxl \
  -o <mvt_dir>/score/condensed.musicxml
uv --directory pipeline run --frozen python condense_score.py --by instrument \
  -i <mvt_dir>/score/full.mxl \
  -o <mvt_dir>/score/full.musicxml
```

按需配合常用参数（两次运行要用同一组调号参数）：
- `--max-staves 5`：控制缩编谱行数（仅 `--by family`，默认 5 行）；
- `--key-fifths` / `--key-timeline 'm:fifths,...'`：MIDI/社区谱调号丢失时注入权威实音调号时间线。

`--by instrument` 遇到认不出乐器的有音高声部会直接报错并列出声部名；只有无音高打击乐的声部会被跳过。

前奏空小节、弱起裁切都已在 Stage 1 的 `prepare_score.py` 完成，这里不再处理。

**核验点**：`condensed.musicxml` 和 `full.musicxml` 的总小节数和弱起 `m = 0` 与 `work.json` 的 `meter` 完全一致，两者的调号时间线一致。

---

## Stage 5：音谱对齐与同步质量核验（逐乐章）

对每个乐章调用 **`align-symphony-audio`** 执行 **Preflight 体检 → SyncToolbox 50 Hz `MrMsDTW` 初跑 → 强制 QA 排查（绝不单凭 `highConfidenceRatio > 95%` 放行）→ 局部精修与终审门禁**闭环：

```bash
uv --directory pipeline run --frozen python align_audio.py \
  -s <mvt_dir>/score/full.mxl \
  -a <mvt_dir>/audio/<recording-id>.flac \
  -o <mvt_dir>/alignments/<recording-id>.json \
  --recording-id <recording-id> \
  --label "<Conductor / Orchestra (Year)>"
```

> 提示：工作台不会自动对齐，对齐底稿只来自 `align_audio.py`。在工作台校准抽屉微调延迟或手动锚点时，会以 `<recording-id>.override.json` 独立保存覆盖层（绝不破坏底稿，随时可一键恢复），工作台预览与 CLI 导出读取同一份合并结果。

**质量门禁与精修（详见 `align-symphony-audio`）：**
1. **强制 QA 与地标核对**：审看 `anomalies`、`longWaitBars`、`silenceBars`、最低 `confidence` 与 `leadTrimEvidence`（开头全声部休止 `firstSoundingTick` 与尾音 `endSec`），并抽核 5–8 个强弱突变总谱地标与音频 RMS 曲线误差（目标 `< 0.7 s`）。
2. **局部精修闭环**：对 *ppp* / *pppp* 尾声失信噪比、长休止重进、大幅度 rubato 或曲后长静场，按 `align-symphony-audio` 做局部高通 + AGC 子段 DTW / CQT 锚点提取，通过 `--start-sec` / `--end-sec` 与 `--anchors <anchors.json>`（`[[tick, absSec], ...]`）重跑直至零卡死小节。
3. **双录音闭环交叉验证**（有 2 版及以上同反复录音时必跑）：
   ```bash
   uv --directory pipeline run --frozen python align_audio.py \
     --cross-check <audio_a> <align_a.json> <audio_b> <align_b.json> --strict-qa
   ```
   关注 `medianLoopErrMs`、`within100msPct` 与 `worstBars`，定位漂移小节。
4. **人耳抽检**：在工作台打开该录音，重点听 **开头弱起/休止、全休止重进、速度突变、高潮全奏与尾声渐慢**；若有主观弹性或整体偏移，在 **Calibrator 抽屉**微调 `globalDelayMs`/锚点（落盘至 `.override.json`）并确认同步状态。

---

## Stage 6：编写总谱驱动的导赏包与可选分镜（逐乐章）

逐乐章调用 [author-movement-guide](../author-movement-guide/SKILL.md)。以下命令从仓库根目录运行，先将 `mvt_dir` 设为乐章目录的绝对路径。

1. 先用 `roster` 核对完整总谱、弱起与谱表指纹。按专项技能用 `transcribe` 复核独奏、延音和接力拍位，用 `match` 检索动机再现。
   ```bash
   uv --directory pipeline run --frozen python inspect_score_facts.py roster --movement "$mvt_dir" --json
   ```
2. 编写英文 `guide/form.json`、`guide/motifs.json`（v3，精确到谱表和拍位）、`guide/commentary.json`（入门、进阶）及可选歌词。常规段落交给自动导播。只有明确的导演决定才用可选的 `guide/direction.json`（v2）指定席位或反复遍次。
3. 若 `work.json` 声明了 `"zh-CN"`，同步补齐 `<work_dir>/i18n/zh-CN.json` 与 `<mvt_dir>/i18n/zh-CN.json`（严格纯文本白名单，无结构字段、无孤立键）。
4. 独立审读时先记下文案对入口、交接和持续发声的具体承诺。按[短窗口取证](../author-movement-guide/SKILL.md#审读时先按听点取证)用 `inspect_score_facts.py evidence` 一次查询多组拍位，核对同组所有席位。各语言和层级分别对谱，不能只看译文是否一致。修正后重验，保留需要在目标录音上复听的问题。
5. **硬门禁校验（必过，退出码为 0）**：
   ```bash
   uv --directory pipeline run --frozen python xcheck_cards.py "$mvt_dir" --json
   ```

---

## Stage 7：选定成片版式与 15 秒样片验证

启动本地工作台（严格端口 `5173`）：

```bash
cd web && npm run dev
```

1. **锁定录音和成片版式**。导出只走 CLI，版式由 `--preset` 决定，工作台只用来按同样的设置预览：
   - `concert-score`（默认）：总谱（需先生成 `full.musicxml`）+ 连续卷轴 + 导播取景，导赏侧栏关闭；
   - `condensed-commentary`：缩编谱 + 连续卷轴 + 导播取景 + 导赏侧栏；
   - `clean-paged`：缩编谱 + 翻页 + 全景，无动机着色；
   - 需要时用 `--edition condensed|full|expanded`（缩编谱 / 总谱 / 展开总谱）、`--mode scroll|paged`、`--framing overview|directed` 覆盖预设，用 `--locale` 选界面语言。
2. **选定滚动取景方式（`--framing`，仅连续卷轴模式生效，翻页模式固定全景）**：

   | 曲目 / 谱面特征 | 推荐模式 | 核心说明 |
   | --- | --- | --- |
   | 完整总谱，尤其需跟随主声部和动机接力时 | **`directed`（导播聚焦，默认）** | 动机参与选行，导赏 `focus` 提供偏好。24 px 是聚焦可读性目标，空间受限时可能缩小或省略部分谱表。有效分镜优先保留 `primary`，空白段自动规划。 |
   | 缩编谱（4–6 行）、室内乐、古典小编制，或明确需要纵览整编制原生 Verovio 排版 | **`overview`（全景总谱）** | 保留 Verovio 原生 identity 排版，导出时适应全屏 |

3. **在目标录音上复核导赏听点**。
   - 无分镜时直接打开完整总谱卷轴，开启动机着色。检查同名乐器中的指定席位、同谱内的指定声部。无需创建空分镜。缩编谱按 `target` 检查乐器或乐组的对应关系，不要求复原总谱席位。
   - 按录音的实际反复逐遍查看弱起、同小节应答和跨小节延音。按各次出现的起止拍核对，确保在新主线起音时能找到它，原主线能跟到收音。两者可共用一个镜头，无需逢起音就切换。
   - 交接前后逐帧检查还在演奏的声部。即使报告为零硬切，同一帧里多行换位仍可能打断跟谱。需要保留接力双方时，先试覆盖整句的同一镜头。再检查相邻边界和全章，避免只把跳变移到别处。
   - 可选的批量检查见[导播基准](../../../web/bench/README.md)。在 `web/` 中运行 `node bench/run.mjs --no-direction --out <新目录> <work-id>/<movement-id>`，即使作品已有分镜，也能在隔离会话中验证自动导播。先看 `guide.verified` 与 `bound`，再查看 `guide.entries` 中各目标谱表的 `shown`。核对默认录音与目标录音一致，验收成片时保留有效分镜。
4. **导出 15 秒样片验收**
   - 选择独奏进入或稀疏段落切入全奏的交界，预留交接前后的时间。用 `node web/dist-cli/fermata-export.mjs render --work <work-id> --movement <mvt> --preset <preset> --scope preview:60 --json` 从第 60 秒开始导出样片。按实际录音替换起始秒数。
   - 实看生成的 MP4，确认：
     - **取景构图与转场**（`move` / `fade-cut` / `cut`）自然顺滑、无文字或音符碰撞、无关键独奏或低音丢失。若听点缺失，先查导赏事实、谱表指纹、拍位和所选录音。确需固定构图时再补稀疏分镜，重跑 `xcheck_cards.py` 并复看前后交接。
     - 导赏排版、字号、高亮配色与乐谱清晰度满足目标屏幕（桌面/手机）；
     - 音画同步严丝合缝，且成片时长与预览时长一致。

---

## Stage 8：整曲单视频章节化后台导出（默认）与按需分 P

确认 15 秒预览满意后，正式导出整部作品（默认**整部作品输出为单个带章节 MP4**，适配 YouTube / B 站单视频分段看点，天然保留乐章间的连贯 *attacca* 演奏，且**仅在整部作品首尾生成一次整曲级片头 / 片尾**，乐章之间不插入独立片头片尾）：

1. **整曲单视频章节化导出（默认，agent-facing CLI）**：
   - 先 `inspect` 检查各乐章音频与对齐就绪度，再一键导出单视频全曲章节成片（推荐 `--resolution 1080p`，精修用 `4k`；连续卷轴 `--fps 60`，翻页 `--fps 30`）：
     ```bash
     node web/dist-cli/fermata-export.mjs inspect --work <work-id>
     node web/dist-cli/fermata-export.mjs batch --work <work-id> --movements all --json
     ```
     - 默认直接合成**单个**内嵌 `FFMETADATA1` 章节与连续 48 kHz 无缝音频的完整 MP4，并伴生 `<成片名>.chapters.txt`（可直接粘贴至 YouTube 简介 / B 站章节分段；零散乐章 MP4 不会污染输出目录）；可用 `--output <full.mp4>` 指定输出文件名，用 `--no-cards` / `--no-title-card` / `--no-outro-card` 关闭默认整曲片头/片尾；
     - 不传音频参数时默认等价 `--recording auto`（仅当乐章内恰有 1 版已对齐且无冲突的录音时自动选中；多版本时需显式指定 `--recording <stem>`，0 版或未对齐直接快速报错；确实需要无声演示时钟导出时必须显式传 `--silent`）；
     - 长作品按 ~10s 分片并行渲染并落盘每乐章检查点，支持中断后**断点续传**（`resume --run <runId>`）；成片默认输出到 `recordings/exports/`（或 `FERMATA_EXPORTS_DIR`）。
     - 整曲和完整乐章默认在 MP4 旁生成同分辨率的 `*.cover.png`，独立于 `--no-cards`。用 `--no-cover` 关闭，样片或小节片段用 `--cover` 开启。封面失败时保留成片，检查 `artifact.coverWarning`，用 `resume --run <runId>` 补齐缺失的封面。
     - 单独出封面只需作品元数据、已构建的前端与 Chromium。省略 `--movement` 出整曲封面。用 `--recording-credit` 指定署名（斜线分隔，空字符串隐藏），省略时核对默认对齐文件的署名。可用 `--output <file.png>` 指定文件。
       ```bash
       node web/dist-cli/fermata-export.mjs cover --work <work-id> --movement <mvt> --locale zh-CN --resolution 4k --out-dir recordings/exports --json
       ```
2. **按需逐乐章分 P 导出（显式 opt-in）**：
   - 如确需为每个乐章输出独立 MP4（且各自附带乐章级片头/片尾），在 CLI 传入 `--split-movements`：
     ```bash
     node web/dist-cli/fermata-export.mjs batch --work <work-id> --movements all --split-movements --json
     ```

---

## 执行建议与防坑清单

- **整部交响曲采用“单乐章端到端打样 → 全乐章批量铺开”**：先走完 1 个乐章的 Stage 1–7 并验收 15 秒预览，再复用相同视觉预设批量跑完其余乐章，避免返工。
- **不要跳过 `inspect_score_facts.py` 与 `xcheck_cards.py`**：乐章一多最容易在小节号、弱起 `m = 0` 和 i18n 键名上出隐蔽错位。
- **严禁提交商业音频、导出的视频或本地缓存**：`recordings/local/`、`recordings/exports/`、`.fermata-export-state/`、`pipeline/cache/`、`pipeline/workspace/` 均为本地运行态数据；若将 `FERMATA_WORKS_DIR` 单独纳入版本管理，请务必在其 `.gitignore` 中忽略 `**/audio/` 与 `**/sources/`。
