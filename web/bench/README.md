# 导播基准

基准只读当前工作树和本地作品。不要把录音、乐谱或完整运行目录提交到仓库。先看[多行瞬换评估](../../docs/director-row-changes.md)和[早期架构评估](../../docs/director-benchmark.md)。

## 复现

在 `web/` 使用已安装依赖、包含 `playwright-core` 的环境和 Chrome。可用 `FERMATA_BROWSER_PATH` 指定浏览器。先用 `npm run dev` 启动本仓库的 Vite，端口为 5173。下列命令在第二个终端的 `web/` 执行。每批使用新目录，避免把上次执行的文件计入本次。

```sh
npm run typecheck
npx --no-install tsc -p bench/tsconfig.json
npm test
node bench/run.mjs --out /tmp/director/core --replay \
  brahms-sym3/m2 brahms-sym3/m3 brahms-sym3/m4 \
  mahler-sym9/m1 mahler-sym9/m2 mahler-sym9/m3 mahler-sym9/m4
```

工作台模式使用 `FERMATA_WORKS_DIR` 下的现有完整作品包、默认本地录音和已生成的对齐文件。请事先备好对齐，避免工作台自动触发重算。结果中的 `recording`、`scoreHash`、`host` 可核对实际输入。存在分镜时另输出 `automatic` 作为在同一组导赏和动机下移除分镜的对照。

需要验证无分镜冷启动时，在另一个输出目录运行下列命令。它只在本次浏览器会话拦截分镜文件请求，不改作品包。默认的 `automatic` 对照则只在规划阶段忽略分镜，复用现有谱面模型。

```sh
node bench/run.mjs --out /tmp/director/guide --no-direction brahms-sym3/m3 mahler-sym9/m4
```

对有动机的完整总谱，先看 `guide.verified`。若为 false，检查版本和实际 XML 指纹，不据此判断精确席位。`targets` 按每次演奏的动机实例和物理谱表计数，`bound` 检查该次精确起止区间是否包含独立的目标块要求。`sounding` 只计区间内有声的谱表。`shown` 在各谱表首个有声 tick（含从前一拍延入的音）检查采样不透明度是否至少 0.99。逐条看 `guide.entries` 区分一次都未入画与省略了部分加倍。该指标不验证每个音符的颜色、谱内 voice 或持续可读性，仍需复看关键片段。

独立总谱可直接传本地 `.mxl` 或 `.musicxml` 路径。使用 [sources.json](sources.json) 中的文件名和 SHA-256 复现，公开文件附固定版本链接。马八只有本地节选，如无该文件须单列缺失，勿用钢琴缩谱补齐。以下是 zsh/bash 示例，`S` 指向本地样本目录。除指定的标注对照外，请保持原文件不变。

```sh
scores=("$S"/{Bach*,bach*,Beethoven*,Bruckner*,Schubert*,Haydn*,Beach*,brahms*}.mxl)
if [[ -f "$S/mahler8_finale_78parts.mxl" ]]; then scores+=("$S/mahler8_finale_78parts.mxl"); fi
node bench/run.mjs --out /tmp/director/external --viewport 1240x656 --replay "${scores[@]}"
node bench/run.mjs --out /tmp/director/small --viewport 960x414 --replay "${scores[@]}"
node bench/run.mjs --out /tmp/director/fast --viewport 1240x656 --bpm 132 --replay "${scores[@]}"
node bench/run.mjs --out /tmp/director/blinded --viewport 1240x656 --blinded \
  "$S"/{Bach*,Beethoven_Op.21*,Bruckner*,Schubert*,Haydn*,Beach*}.mxl
node bench/annotations.mjs "$S" /tmp/director/blinded --blinded
node bench/annotations.mjs "$S" /tmp/director/external
```

独立模式挂载实际 ContinuousScoreView、Verovio 和墨迹测量。视口包含标尺，实际谱面高度以 `host` 为准。按书面次序和首声部的拍号网格走谱，不展开反复。默认每分钟 96 个四分音符，不加载录音、导赏、动机或分镜。标注核查限清单中的六份单声部对应单谱表的器乐总谱。先在内存中移除红色歌词，规划后才读取原文件核对主题起点。比对目标编制是否包含该确切声部，不为同度加倍计分。可加 `--details` 看每个标注。原谱对照会受歌词占位影响。

## 如何读每个 JSON

- `revision` 是四个工作树源文件的 SHA-256。基准只在隔离页拦截模块。另用 esbuild 将只读探针注入原始 TypeScript。对每个基线逐字段比较两个规划器的 shots，结果有差异即报错。源代码结构改变时需更新 `cutAudit.ts` 的注入点。运行期间不要编辑产品源码。
- `shots` 中的区间以演奏 tick 表示，左闭右开。编制中的数字是从零开始的刚性块 ID。`summary.coverage` 按发声谱表秒数计，分母是总谱各谱表的发声时间之和，同谱表同时发声的音只算一次。分子是对应静止编制选中的部分。它和 DP 使用的音乐覆盖评分不是同一个量。
- `boundaries` 按演奏顺序排列。10 CSS px 是复用先前回归判断的报告阈值。对有共同锚点的交接，解析回摆是锚点超出两个静止位置闭区间的最大距离。另按 60 Hz 加关键时刻调用无状态采样器，以半个超额路程交叉检查。硬切单列。每条边的 `early/late/clip` 只检查当前镜头选定且按总谱和时间映射正在发声的谱表。阈值为不透明度 0.99 和谱线越出宿主区域。它们测不到整条未选声部的消失，也不是听辨结果或显示器帧率。
- `geometry` 只对超阈值交接求解。固定比例、编制、墨迹窗口和交接栈，依次固定静止位置、放开两侧位置、加上邻接保护。后两种用差分约束、方向分支和二分，精度 0.001 px。未求解或不可行返回 null，不能当作零。结果没有穷举其他时间、乐器、比例或全部邻接位置。
- `decisions` 对每次硬切及明显回摆检查原始候选图。两段都活动不保证交接拍有声音。`bestAlt` 在同一自动段落内重解动态规划，排除当前候选对并要求共用块且能移动或保持不变。`missingCandidate` 只在原图没有共享组合时，逐个锁定两段都活动的一个声部并用原生成器造候选，比较整段路径成本。负差值说明原候选图漏掉了按自身目标更优的解。没有找到见证不证明不存在。
- `--replay` 为每个可替换的边界独立重跑合并、重排、窗口校验和转场，保存 `alternatives`。如果边界被合并，`boundary` 是 null。不能把各次改善求和作为同一条路径。`ablations` 分别删除 DP 交接代价整体、缩小分量或回摆分量，保留原来全部候选、基础边成本与最终排版。控制试验报告解析指标，未执行 60 Hz 检查。

汇总时把同一版本的结果分组放在独立目录。对照清单校验曲目指纹，避免混合版本。未找到非硬切见证的边记为 unresolved，不据此推断物理上无解。

```sh
node bench/summary.mjs /tmp/director/{core,external,small,fast,blinded} > /tmp/director/results.csv
```

## 多行瞬换

[全谱交接评估](../../docs/director-row-changes.md)包含原始问题、独立留出、候选重放和取舍。基准按实际采样结果衡量可见行的变化。早已淡出的行不会因为属于旧镜头就被算作瞬退。

- `boundaries[].snap` 给出本次转场内变化最大的相邻帧。按从录音起点开始的 60 Hz 网格，比较第 `frame - 1` 帧与第 `frame` 帧，帧号从零开始。同时核对跨交接拍的帧对。采样器返回的谱表不透明度从至少 0.99 降到至多 0.01 算退出，反向算进入。没有这种变化或已单列为硬切时，记录为 null。一个交接最多计一次。同一帧已计作相邻硬切时不能重复计数。
- `rows` 为进出谱表数之和。换一行进、一行出计 2，双谱表按 2 行计，`blocks` 另计刚性块。用 `out`、`in` 核对准确席位。`fraction` 的分母是两帧中至少一帧完全可见的谱表并集。每次交接保留峰值，`instantRows` 为各次峰值之和，含单行。`multiRow` 统计至少两行的交接，`mixed` 要求有进也有出。另列四行、六行和半数以上。它们都是排查线索，不是质量门槛。
- `atBeat` 为真时才检查交接 tick T 两侧的发声区间 `[T-1,T)`、`[T,T+1)`。两侧均有声且瞬退或瞬入的谱表列入 `soundingOut` 或 `soundingIn`。不保证为同一音。退出前已静默、进入时尚无声分别见 `silentOut`、`silentIn`。离拍时这些列表和试排均为 null。原有 `early/late` 只查各镜头自己选中的声部。
- `unionPx` 用原求解器在左镜头末小节和右镜头首小节之间试排两帧并集。`activeUnionPx` 始终保留共享行，另选交接前有声的退出行、交接后有声的进入行。均恢复刚性约束，允许低于 24 px。不改变播放编制。试排只反映局部容量。读谱时长、邻接转场和全程可行性还需另验。
- `handoffRows` 由最终交接两侧的实际堆栈差集计算，与采样独立核对。CSV 中 `stackMismatches` 记录不一致数。`decisions[].instant` 对多行瞬换检查合并、重排前的自动候选。仅比较有共享块且预览为 `move` 或 `none` 的组合。`selectedRows` 是原图选中边的预览值，`minRows` 是候选内最小值，`lowerPairs` 以最终采样行数为对照。无符合条件的组合时最小值为 null，分镜等不在自动段内部的交接记录为 `instant: null`。
- `--replay` 为单纯瞬换选择另一对预览瞬换行数更少的候选，按原成本重解整段并检查最终全章。兼有明显回摆时沿用原回摆实验，避免重复归因。CSV 中 `trials` 为前一种重放数，`improved`、`cleared` 分别要求该处未变为硬切且实际瞬换减少、降至两行以下。原交接被合并时该处计零。`noNetReduction`、`lostCoverage`、`lostGuide` 等只在局部改善的试验中比较整章变化。未重放的数值留空。

### 复现实验

在 `web/` 下执行。将 [sources.json](sources.json) 中旧的 12 份总谱放在 `$S`。新增的 8 份 Hauptstimme 总谱放在 `$H`，从 `Bach_BWV.1048_1.mxl` 到 `Brahms_Op.98_4.mxl`。另将末尾三份 S3 原谱按清单命名后放在 `$D`。三个目录相互独立。校验原始字节指纹。按需设置新的空输出目录 `$R`。

```bash
works=(beethoven-sym2/m1 brahms-sym3/m{1,2,3,4} mahler-sym2/m2 mahler-sym9/m{1,2,3,4})
node bench/run.mjs --out "$R/core" --replay "${works[@]}"
node bench/run.mjs --out "$R/external" --viewport 1240x656 --replay "$S"/*.mxl
node bench/run.mjs --out "$R/new" --viewport 1240x656 --replay --blinded "$H"/*.mxl
node bench/run.mjs --out "$R/independent" --viewport 1240x656 --replay "$D"/*.musicxml
node bench/run.mjs --out "$R/compact" --viewport 1320x748 "${works[@]}"
node bench/run.mjs --out "$R/hd" --viewport 1900x1045 "${works[@]}"
for entry in narrow:960x504:96 wide:1540x801:96 fast:1240x656:132; do
  variant=${entry%%:*}
  spec=${entry#*:}
  node bench/run.mjs --out "$R/blind-$variant" --viewport "${spec%:*}" --bpm "${spec#*:}" --blinded "$H"/*.mxl
  node bench/run.mjs --out "$R/ind-$variant" --viewport "${spec%:*}" --bpm "${spec#*:}" "$D"/*.musicxml
done
node bench/summary.mjs "$R"/{core,external,new,independent,compact,hd,blind-narrow,ind-narrow,blind-wide,ind-wide,blind-fast,ind-fast} > "$R/results.csv"
```

主比较只取前四组中的 `mode=auto`。若本机缺少作品包，仍可单独跑独立谱。报告缺少的文件和实际分母。核对 `host`，相同浏览器视口的谱区高度可能受文字换行影响。
