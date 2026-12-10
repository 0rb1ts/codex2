# ohagent-bench 设计档案

更新日期：2026-12-08  
对应实现：`codex-design/examples/ohagent-bench/`

## 1. 目标与非目标

### 目标

- 在历史 OpenHarmony 快照上定位已知漏洞的：
  - L1：缺陷行号；
  - L2：引入提交；
  - L3：CWE。
- 支持可重复、可断点、可观测的 case benchmark。
- 支持不带 case 的仓库扫描，按区域分配调查预算并汇总候选。
- 支持三种 KB 证据：
  - 祖先历史修复模式；
  - 真实修复 diff 反推；
  - 显式 oracle 标签。
- 保持“模型判断”和“确定性校验/评分”分离。

### 非目标

- 不是完整的跨文件污点分析器。
- 不是全仓库穷举扫描器；repo scan 当前只选 top N 区域。
- 不是漏洞利用生成器。
- 不是官方比赛适配器；不提交到真实平台。
- `oracle` / `fix` 不是盲测模式，不能与盲测分数直接比较。

## 2. 总体架构

```text
┌─────────────────────────────────────────────────────────────┐
│ Web UI / CLI / Codex Design Host                            │
│  - 输入表单、run 历史、动态图、findings/scores 表            │
└─────────────────────────────┬───────────────────────────────┘
                              │ ctx
┌─────────────────────────────▼───────────────────────────────┐
│ workflow.ts                                                 │
│  - case / repo 分支                                          │
│  - ctx.step 断点                                             │
│  - ctx.parallel 并发                                         │
│  - ctx.graph 动态节点                                        │
│  - ctx.publish 结果/进度                                     │
└───────────────┬───────────────────────────────┬─────────────┘
                │                               │
┌───────────────▼──────────────┐   ┌────────────▼─────────────┐
│ helpers/bench.mjs            │   │ helpers/regions.py       │
│  - nativeStage               │   │  - 文件筛选/区域划分      │
│  - validateGuesses           │   │  - 区域预算              │
│  - grade / reportText        │   └────────────┬─────────────┘
└───────────────┬──────────────┘                │
                │ spawn Python                  │
┌───────────────▼───────────────────────────────▼─────────────┐
│ helpers/native.py                                           │
│  - 打开 GitRepo                                             │
│  - 版本/祖先校验                                            │
│  - 分发 rank / kb / investigate / verify / trace / scan     │
└───────────────┬───────────────────────────────┬─────────────┘
                │                               │
┌───────────────▼──────────────┐   ┌────────────▼─────────────┐
│ helpers/saturn.py            │   │ helpers/kb.py            │
│  - surface rank              │   │  - history KB            │
│  - investigator prompt       │   │  - fix-diff KB           │
│  - verifier                  │   │  - oracle KB             │
│  - static heuristics         │   └──────────────────────────┘
└───────────────┬──────────────┘
                │
┌───────────────▼─────────────────────────────────────────────┐
│ ohagent                                                      │
│  - GitRepo / blame / log -L                                  │
│  - read-only Toolbox                                         │
│  - LLMClient / Responses API                                 │
│  - discover.investigate / trace_introducer                   │
│  - bench scorer                                              │
└─────────────────────────────────────────────────────────────┘
```

核心原则：

- **编排确定性**：流程、并发、断点、校验、评分由程序控制。
- **模型有界**：模型只在 investigator / verifier / trace 的局部判断里出现。
- **证据可锚定**：行号必须由源码原文锚定；提交必须是目标版本祖先。
- **模式显式**：盲测、assisted、oracle、repo scan 不混用分数语义。

## 3. 运行时分层

### 3.1 编排层：`workflow.ts`

职责：

- 解析输入；
- 选择 case 或 repo 分支；
- 生成/读取 tasks；
- 每个 case/region 调用 `nativeStage`；
- 通过 `ctx.step` 做 checkpoint；
- 通过 `ctx.parallel` 控制并发；
- 通过 `ctx.graph` 发布动态节点；
- 通过 `ctx.publish` 发布进度、scores、findings、artifacts；
- 最后调用 scorer 或 scan report。

关键点：

- 每个 stage 是独立 checkpoint，恢复时不会重跑已完成 stage。
- 每个 case 有独立 native-data/cache 目录，避免 SQLite 并发锁。
- provider 余额/配额错误会停止新 case，已启动 case 收尾，输出 partial diagnostic。

### 3.2 原生桥接层：`bench.mjs` + `native.py`

`bench.mjs`：

- `nativeStage(ctx, task, stage, options)`：把 JSON payload 通过 stdin 传给 Python；
- 支持 `directory/head/path/scan` 覆盖，便于 repo scan 使用绝对仓库路径；
- `validateGuesses`：校验行号、原文引用、提交祖先、CWE 格式；
- `grade`：调用 ohagent 原始 scorer；
- `reportText` / `scanReportText`：生成 Markdown 报告。

`native.py`：

- 打开 `GitRepo`；
- 校验版本：
  - case 模式要求 `HEAD == task.head`；
  - scan 模式允许任意 `scanRevision`，使用 resolved commit；
- 校验仓库不是 shallow；
- 分发 stage：
  - `rank`
  - `kb`
  - `investigate`
  - `verify`
  - `trace`
  - `scan-regions`

### 3.3 调查层：`saturn.py`

包含：

- `rank_surface`：零 token 静态排序；
- `investigate_with_hints`：复用 ohagent 的只读 investigator，注入 rank/KB/region；
- `verify_suspects`：对抗 verifier；
- `audit_functions` / `survey_*`：历史遗留的 lens/audit 辅助，当前 saturn 主路径只部分使用；
- 静态 heuristics：空指针、容器越界、敏感模式等。

### 3.4 KB 层：`kb.py`

纯数据/启发式层，不调用模型：

- `build_history_kb`；
- `build_fix_kb`；
- `build_oracle_kb`；
- `infer_cwes`。

### 3.5 区域层：`regions.py`

- 文件筛选；
- 文件排序；
- 函数 outline；
- 非重叠区域划分；
- 区域预算。

### 3.6 评分层：ohagent bench scorer

- 位置 5 分；
- 引入提交 4 分；
- CWE 1 分；
- 位置未中，后两项不计；
- 最多 2 位置 / 3 提交 / 2 CWE；
- 评分只在所有 case 结束后执行；
- label 不回灌给 worker。

## 4. 数据模型

### 4.1 case task

```json
{
  "key": "c008",
  "suite": "standard",
  "directory": "repos/r02",
  "path": "services/bundlemgr/src/...cpp",
  "head": "<40-hex>",
  "region": null,
  "steps": 20,
  "runs": 2
}
```

`tasks.json` 在 workspace 内，只有 opaque key/path/head，没有 label。

### 4.2 region task（repo scan）

```json
{
  "key": "r001",
  "suite": "scan",
  "scan": true,
  "directory": "/abs/repo",
  "path": "libr/util/json_parser.c",
  "head": "<resolved commit>",
  "region": { "start": 209, "end": 441 },
  "steps": 30,
  "runs": 2,
  "priority": 19.93
}
```

### 4.3 suspect

```json
{
  "path": "src/file.c",
  "line": 123,
  "text": "exact source line",
  "function": "Foo",
  "cwes": ["CWE-476"],
  "confidence": 0.8,
  "reason": "concrete reachable failure",
  "votes": 2,
  "sourceRead": true
}
```

### 4.4 guess / finding

```json
{
  "path": "src/file.c",
  "line": 123,
  "commits": ["<introducing commit>"],
  "cwes": ["CWE-476"]
}
```

repo scan 的 finding 额外带：

- `Region`；
- `Confidence`；
- `Reason`；
- `Status`。

## 5. case 流水线

```text
preflight
  → rank
  → optional KB
  → investigate × runs
  → merge/vote
  → verify
  → trace
  → validate
  → grade
```

### 5.1 preflight

- 读 `tasks.json`；
- 按 suite / caseKeys / maxCases 过滤；
- 校验 key、directory、head、path；
- 不允许绝对路径或 `..`。

### 5.2 rank

- 零 token；
- 按路径、函数名、代码模式打分；
- 产出 functions / regions / hotLines / pathReasons；
- 只是提示，可能错。

### 5.3 investigate

- saturn 主路径默认：
  - `max_steps = task.steps || 20`
  - `runs = task.runs || 2`
  - `thinking = true`
  - `history_limit = 2`
- 两次是**同一文件独立调查**，不是单候选重复调查。
- 每次最多输出 2 个 findings。
- 工具只读：
  - `read_file`（200 行/次）
  - `search_code`（60 条）
  - `list_dir`
  - `file_history`
  - `search_history`
  - `show_commit`
  - `blame`
- 工具输出最多 9000 字符。
- 历史工具每次调查最多 2 次。
- 上下文超过 300k 字符会压缩，最近 8 条保留全文。

### 5.4 merge/vote

- 同一 `(path, line)` 合并；
- `votes` = 被几次调查选中；
- 票数优先，其次 confidence；
- 最多保留 `runs × max_findings` 条。

### 5.5 verify

- 默认假设候选是 false positive；
- 检查：
  - 可达性；
  - 上游 guard；
  - API 语义；
  - 精确根因行；
  - caller/permission 检查（bounded grep）。
- 返回 `confirmed / false_positive / needs_context`；
- 只有 `confirmed` 才允许 corrected_line 覆盖原候选；
- 2 票候选即使被 false_positive，也有保留策略（避免误杀）。

### 5.6 trace

- 对最终候选行做 `git blame` + `git log -L`；
- 只接受目标版本祖先；
- 输出最多 3 个引入提交候选；
- 不编造 hash。

### 5.7 validate

- 行号在文件范围内；
- 原文引用匹配；
- 提交是目标版本祖先；
- CWE 格式 `CWE-\d+`；
- 最多 2 个位置 / 3 个提交 / 2 个 CWE。

### 5.8 grade

- 所有 case 完成后调用 ohagent scorer；
- 生成 predictions、score snapshot、report.md、summary.json；
- partial run 只给 partial diagnostic，不伪装全量。

## 6. repo scan 流水线

```text
runMode=repo + scanRepo
  → scan-regions
      → source file filter
      → file ranking
      → function outline
      → non-overlapping function/block regions
      → oversized-function splitting
      → per-file diversity cap
      → caller/reference context pack
      → region budget
  → per-region pipeline
      → rank
      → investigate × runs
      → verify
      → trace
      → validate
  → findings dedup/severity
  → report + SARIF
```

### 6.1 文件筛选

- 只取 `.c/.cc/.cpp/.cxx/.h/.hh/.hpp`；
- 排除 `test/tests/vendor/third_party/build/docs` 等目录；
- 按路径 hint 排序；
- 默认最多 200 个候选文件。

### 6.2 区域划分

- 用 ohagent `outline` 找函数；
- 按函数顺序贪心分组；
- 默认单区域最多 500 行 / 8 个函数；
- 超过 500 行的函数按空行、`;`、`}` 边界切成多个 `function-part`；
- 函数之间的小间隙并入相邻区域，大间隙单独成为 `gap`；
- 文件头/尾的大块代码成为 `preamble`/`tail`；
- 无函数文件按行数分块；
- 区域行范围不重叠；
- 同一文件默认最多选 3 个区域，候选不足时才从 overflow 回填；
- 每个区域抓取最多 3 个外部调用点，每个点 10 行上下文，总预算 8k 字符。

### 6.3 区域预算

```text
priority = path_score + sensitive_hits*1.2 + function_count*1.5 + min(lines/100, 5) + kind_bonus
steps = clamp(12 + sensitive_hits*2 + function_count*2, 12, 40)
runs = 1 或 2（高复杂度 2，受 scanMaxInvestigators 限制）
```

区域级 rank 会把函数和热点行限制在区域范围内，避免区域外的高分函数把 investigator 带偏。

### 6.4 区域提示

investigator 会收到：

```text
本次调查区域：path:start-end
优先分析这个区域；
允许读取区域外调用方、被调方和共享基础代码，
但不要把其他区域当成你的目标。

跨文件调用点（零成本预调查，只用于理解调用关系；不是本次目标）：
- caller.c:42 · target · target();
     40| void caller(void) {
     41|   ...
     42|   target();
```

这保证：

- 区域是目标，不是硬边界；
- 跨文件关联仍可查；
- 其他区域不会被重复当成主目标。
- caller context 只提供调用关系，不替代 investigator 自己核实 guard/数据流。

### 6.5 输出

- `findings` 表；
- `scan-findings.json`；
- `scan-findings.sarif`；
- `report.md`；
- `summary.json`；
- 不评分，无 ground truth。

findings 合并规则：

- 以 `file:line` 为键跨区域去重；
- 合并 `Regions`、`Commits`、`CWEs`；
- 取最高 confidence 和最高 CWE 严重性；
- 按严重性、confidence、文件、行号排序；
- SARIF 的 `level` 只是严重性映射，不代表人工确认。

## 7. KB 设计

### 7.1 `history`

数据流：

```text
repo.log(head, paths=[target])
  → score_message
  → repo.diff
  → extract_sites
  → TreeMatcher(snapshot)
  → hints + entries
```

安全边界：

- 只扫描目标版本可达的祖先；
- 目标 fix 是未来提交，不在历史里；
- 可以正常计分。

局限：

- 只扫目标文件相关提交；
- 不是 repo-wide SQLite KB；
- 没有 release branch backport 证据。

### 7.2 `fix`

数据流：

```text
fix commit
  → repo.commit
  → repo.diff
  → extract_sites
  → TreeMatcher(snapshot)
  → infer_cwes
  → L1/L2/L3 hints
```

特点：

- 不直接读答案 label；
- 从 patch 结构推导；
- 支持 commit message 没有明显漏洞名的情况；
- 用 diff 里的 `if (!p)`、`memcpy`、lock、bounds 等推断 CWE；
- 会计分但标记 `ASSISTED — NOT BLIND`。

局限：

- 需要完整仓库和可见 fix；
- prepared 仓库没有 fix 对象；
- `fixCommit` 目前单 case；
- 如果 fix 是多文件大改，候选会很多，需要排序。

### 7.3 `oracle`

数据流：

```text
control/mapping.json
  → cases.json
  → fix sha / lines / cwes / note / introducing commit
  → hints
```

特点：

- 直接看标签；
- 强制不计分；
- 只用于调试链路、确认 scorer、对照分析。

## 8. 隔离与评分边界

### 8.1 workspace 隔离

`prepare.mjs`：

- clone 题目版本；
- 保留完整祖先；
- 删除 remote；
- 验证未来 fix 对象不可见；
- 禁用 git transport；
- 写 sanitized `tasks.json`；
- label/mapping 放在 sibling `control/`。

### 8.2 case 模式

- worker 只拿到 path/head；
- 不拿 label；
- scorer 在推理结束后运行；
- label 不回灌。

### 8.3 repo scan

- 不需要 label；
- 不评分；
- findings 是候选，不是 ground truth。

### 8.4 oracle / fix

- 显式 assisted/leaky；
- oracle 不计分；
- fix 计分但标记 assisted；
- 不与盲测直接比较。

## 9. Prompt 与工具边界

### 9.1 investigator

- 只读；
- 目标版本历史截止；
- 行号由原文锚定；
- 不要求追引入提交（交给 trace）；
- 历史工具有限；
- 先信任边界，再追 source→sink；
- 缺检查类缺陷答在“使用未校验值/调用未保护接口/遍历删除/返回未释放/解引用未判空”的那一行。

### 9.2 verifier

- 默认 SAFE；
- 只基于提供的源码证据；
- 检查可达性、guard、API 语义、精确根因；
- 允许 `needs_context`，不因证据不足直接 false_positive。

### 9.3 trace

- 只做祖先链；
- 不做跨文件污点；
- 提交必须祖先。

## 10. 失败处理与可恢复性

- 每个 stage 是 `ctx.step` checkpoint；
- 每个 case/region 独立 native-data/cache；
- 单 case 失败不拖垮其他 case；
- provider 余额/配额错误：
  - 停止新 case；
  - 已启动 case 收尾；
  - 输出 partial diagnostic；
  - 不把 partial 当全量。
- resume 复用已完成 checkpoint；
- 新 run 使用新 cache，避免历史污染。

## 11. 设计取舍

### 11.1 单文件 vs 跨文件

- 当前以单文件为主，跨文件靠 investigator 主动 grep/read + verifier caller 检查。
- 优点：便宜、稳定、可锚定。
- 缺点：source 在 A、sink 在 B 的真实漏洞容易漏。

### 11.2 20 步 vs 更长

- 20 步 × 2 次 = 40 次工具动作。
- 控制 token/时间，减少乱翻。
- 跨文件复杂题可能不够；可配置化是下一步。

### 11.3 top N 区域 vs 全仓穷举

- 当前 repo scan 选 top N，控制成本。
- 不是完整召回；需要人工评估。

### 11.4 KB 模式

- `history` 安全、可计分；
- `fix` 强但 assisted；
- `oracle` 只调试；
- 三者语义必须严格区分。

### 11.5 有界 caller context，但没有共享缓存

- 每个选中区域会生成一个 bounded caller/reference context pack；
- 只抓区域前两个函数/符号的外部调用点，最多 3 个点、每点 10 行；
- 优点：零 token、跨文件 source→sink 线索更早出现；
- 缺点：不是完整调用图，也没有区域间共享缓存；
- 后续可加 callees/definitions 和按文件/函数复用的 context cache。

## 12. 扩展点

1. **callees/definitions 扩展**：在现有 caller context 上补被调方定义，仍保持 bounded。
2. **共享上下文缓存**：按文件/函数缓存 read_file 结果，区域间复用。
3. **多层区域**：函数 → 控制流块；复杂区域递归细分。
4. **模型窗口自适应压缩**：根据 provider context window 调整 300k 字符阈值。
5. **可配置 investigateSteps/historyLimit**：Web 表单暴露。
6. **repo-wide KB**：从 `baseline..target` 构建 SQLite，带 release branch 证据。
7. **新 sealed set**：避免 standard/holdout 已被工程看过。

已完成：

- 显式 `runMode=case|repo`；
- caller/reference context pack；
- 超大函数切分、间隙成块、同文件区域上限；
- findings 去重/严重性排序；
- SARIF 导出。

## 13. 测试策略

### JS

- `codex-design/test/ohagent-bench.test.mjs`
  - provider failure；
  - partial report；
  - balanced retry；
  - synthesis；
  - history/oracle/fix KB；
  - repo scan 分支。

### Python

- `ohagent_kb_test.py`
  - history 只含祖先；
  - oracle 元数据；
  - fix 从无漏洞名的 diff 推导 L1/L2/L3。
- `ohagent_regions_test.py`
  - 源文件过滤；
  - 区域不重叠；
  - 预算范围；
  - investigator 数量上限。
- `ohagent_responses_test.py`
  - Responses API transport；
  - JSON anchoring；
  - usage。

### 手工验证

- radare2 fix diff → L1/L2/L3；
- radare2 repo scan → 区域划分；
- c009/c013 history KB 构建；
- c008/c010 空 KB。

## 14. 结论

这套系统的核心不是“让一个 agent 自己扫全仓”，而是：

```text
确定性编排
  + 有界只读调查
  + 多调查投票
  + 对抗验证
  + 确定性锚定/追溯
  + 独立评分
```

它已经能稳定做“指定文件的历史漏洞定位”，并具备“仓库区域扫描”的第一版能力。  
下一步的重点不是继续加提示词，而是补跨文件上下文、共享缓存、区域递归和 findings 去重。
