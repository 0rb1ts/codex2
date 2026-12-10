# ohagent-bench 交接档案

更新日期：2026-12-08  
工作目录：`/home/0rb1t/.codex/worktrees/c9c7/codex`  
核心目录：`codex-design/examples/ohagent-bench/`

## 0. 一句话概括

这是一套基于 Codex Design 的 OpenHarmony 历史漏洞定位工作流：

- **case 模式**：给定历史版本 + 目标文件，定位一处已知漏洞的 L1/L2/L3，并可用官方 scorer 计分。
- **repo scan 模式**：不给 case，直接给完整仓库，按文件/函数划分区域，分预算并行调查，输出候选 findings。
- **KB 模式**：`history` 用祖先修复模式；`fix` 用真实修复 diff 反推 L1/L2/L3；`oracle` 直接读标签，仅诊断不计分。

## 1. 当前状态

已实现：

- 单 case 的 `rank → investigate × 2 → verify → trace → validate → grade` 流水线。
- 文件级 saturn 调查、双调查投票、对抗 verifier、祖先链 trace。
- `kb=off/history/fix/oracle`。
- `runMode=case|repo` 显式分支；`scanRepo` 仍可作为 repo 模式的推断入口。
- `scanRepo` 仓库扫描模式，文件 → 函数/代码块区域划分、区域预算、区域 findings。
- 超大函数按空行/语句/右花括号切分；大间隙单独成块；同文件区域数受限，避免单文件霸榜。
- 每个选中区域生成 bounded caller/reference context pack（`git grep` 零 token）。
- findings 按 `file:line` 跨区域去重，CWE 映射严重性，输出 `scan-findings.sarif`。
- Web 表单、动态图节点、findings/report/artifacts 发布。
- 安装版同步到 `~/.codex2/design/workflows/ohagent-bench/`。

验证状态：

- JS 测试：`74` 个通过。
- Python 测试：`11` 个通过。
- `node codex-design/bin/codex-design.mjs check ohagent-bench` 通过。
- KB history / fix / oracle 和 repo region 划分做过零 token 实测。

**重要：KB/fix/scan 新功能之后还没有跑全量模型 benchmark。**  
下面列出的 benchmark 分数是加这些功能之前的 saturn 基线，不能当成最终成绩。

## 2. 关键路径

| 用途 | 路径 |
|---|---|
| 源码工作流 | `codex-design/examples/ohagent-bench/` |
| 安装版工作流 | `~/.codex2/design/workflows/ohagent-bench/` |
| benchmark workspace | `/home/0rb1t/project/ohagent-bench/workspace` |
| 私有 mapping / labels | `/home/0rb1t/project/ohagent-bench/control/` |
| 运行结果 | `/home/0rb1t/project/ohagent-bench/results/<run-id>/` |
| 运行状态 | `~/.codex2/design/runs/<run-id>/state.json` |
| ohagent 源码 | `/home/0rb1t/project/ohagent` |
| Python venv | `/home/0rb1t/.cache/codex2/ohagent-bench-python/bin/python` |
| Codex2 配置 | `~/.codex2/config.toml` |
| 模型 | `deepseek-v4.1-flash` |
| Provider | `SELF`，Responses API |

工作台端口历史上用过 `4178` / `4180`，以实际启动日志为准。

## 3. 快速开始

### 3.1 准备 benchmark workspace

```sh
cd codex-design/examples/ohagent-bench
node prepare.mjs \
  /home/0rb1t/project/ohagent \
  /home/0rb1t/project/ohagent-bench/workspace \
  standard holdout
```

`prepare.mjs` 会：

- 按题目版本克隆完整祖先历史；
- 删除 remote；
- 检查未来 fix 对象不可见；
- 写 `workspace/tasks.json`；
- 把 label/mapping 放在 sibling `control/`，不放进 worker workspace。

### 3.2 启动工作台

用现有的 `codex2-web` / Codex Design 工作台启动，确认端口后打开 App。  
如果要手动调 API：

```sh
HOST=http://127.0.0.1:4180   # 以实际端口为准
TOKEN=$(curl -s "$HOST/api/bootstrap" | python3 -c \
  "import json,sys;print(json.load(sys.stdin)['token'])")
```

### 3.3 启动 case run

```sh
curl -s -X POST "$HOST/api/workflows/ohagent-bench/runs" \
  -H 'Content-Type: application/json' \
  -H "Origin: $HOST" \
  -H "x-design-token: $TOKEN" \
  -d '{
    "project": "/home/0rb1t/project/ohagent-bench/workspace",
    "input": {
      "suite": "standard",
      "caseKeys": "c008,c009",
      "maxCases": 2,
      "mode": "saturn",
      "concurrency": 1,
      "model": "deepseek-v4.1-flash"
    }
  }'
```

### 3.4 启动 repo scan

```sh
curl -s -X POST "$HOST/api/workflows/ohagent-bench/runs" \
  -H 'Content-Type: application/json' \
  -H "Origin: $HOST" \
  -H "x-design-token: $TOKEN" \
  -d '{
    "project": "/home/0rb1t/project/ohagent-bench/workspace",
    "input": {
      "scanRepo": "/home/0rb1t/project/C/radare2",
      "scanRevision": "HEAD",
      "scanMaxRegions": 12,
      "scanMaxFiles": 80,
      "scanMaxInvestigators": 2,
      "model": "deepseek-v4.1-flash"
    }
  }'
```

`scanRepo` 存在时不会再读 `tasks.json`。  
当前如果同时传 `scanRepo` 和 `caseKeys`，会走 repo scan，case 字段被忽略。

## 4. 模式矩阵

| 模式 | 入口 | 是否计分 | 用途 |
|---|---|---|---|
| case + `kb=off` | 无 `scanRepo`，`kb` 默认 | 是 | 盲测 baseline |
| case + `kb=history` | `kb: "history"` | 是 | 祖先历史修复模式辅助 |
| case + `kb=fix` | `kb: "fix"` + `fixRepo/fixCommit` | 是，标记 assisted | 修复 diff 反推 L1/L2/L3 |
| case + `kb=oracle` | `kb: "oracle"` | 否 | 直接看 label，调试链路 |
| repo scan | `scanRepo` | 否 | 全仓候选发现 |

repo 模式建议显式传 `runMode: "repo"`；case 模式传 `runMode: "case"`。
repo 模式会拒绝 `caseKey/caseKeys`（`maxCases` 被忽略），case 模式会拒绝 `scanRepo`，避免静默忽略字段。

## 5. 代码地图

| 文件 | 职责 |
|---|---|
| `workflow.ts` | 编排、case/repo 分支、checkpoint、并发、动态图、报告 |
| `helpers/bench.mjs` | 调 Python stage、验证 guess、评分、报告文本 |
| `helpers/native.py` | 打开 GitRepo、校验版本、分发 rank/kb/investigate/verify/trace/scan-regions |
| `helpers/saturn.py` | 零 token surface rank、investigator 提示、verifier、静态 heuristics |
| `helpers/kb.py` | `history` / `fix` / `oracle` 三种 KB 数据生成 |
| `helpers/regions.py` | repo scan 的文件筛选、函数区域划分、区域预算 |
| `helpers/responses.py` | Responses API transport |
| `prepare.mjs` | 克隆历史版本、隔离未来 fix、生成 tasks/mapping |
| `ui.json` | Web 表单、scores/findings/cases 表 |
| `README.md` | 面向使用者的说明 |
| `HANDOFF.md` | 本交接档案 |
| `DESIGN.md` | 架构与设计档案 |

## 6. case 模式流程

```text
tasks.json
  → preflight
  → rank (0 token)
  → optional KB
  → investigate × 2 (saturn, 默认 20 步/次)
  → vote/merge
  → adversarial verify
  → trace introducing commit
  → validate exact quote + ancestor
  → grade
```

关键事实：

- 每个 case 只锚定一个目标文件。
- 两次 investigator 是**同一个文件独立调查两次**，不是单候选查两次。
- 每次默认最多 20 步；两次合计最多 40 次工具动作。
- 历史类工具每次调查最多 2 次。
- `read_file` 一次最多 200 行；工具输出最多 9000 字符。
- 上下文超过 300k 字符会压缩，保留最近 8 条完整观察。
- verifier 对候选逐个验证一次；trace 最多对 2 个最终候选追提交。

## 7. KB 模式

### `history`

- 只扫描目标版本可达的祖先提交。
- 按提交说明和 diff 找疑似安全修复。
- 用 SZZ 提取修复位置，再匹配目标快照里仍存在的漏洞代码。
- 目标题的 fix 是未来提交，不在祖先历史里，不能进入这个 KB。
- 正常计分。

### `fix`

- 给定完整仓库 + 可见的修复提交。
- 解析 fix diff，区分 `modified` / `guard_added`。
- 映射回 `fixSnapshot`，生成 L1/L2/L3。
- L3 由 commit message + diff 行推断，例如 `if (!p)` → `CWE-476`。
- 需要 `fixRepo`；它可以是单个完整仓库，也可以是包含 `repos/rXX` 的根目录，后者按 task 目录选择完整 clone，从而支持一次多 case fix run。
- `fixCommit` 目前要求单 case；多 case 时省略它，用 control/mapping 里每个 case 的 fix。
- 会计分，但报告标记 `ASSISTED — NOT BLIND`。

### `oracle`

- 直接读 `control/mapping.json` 和题集。
- 暴露目标 fix 哈希、行号、CWE、note、引入提交。
- 强制不计分，报告标记 `ORACLE MODE — NOT SCORED`。
- prepared 仓库里 fix 对象被剔除了，所以 oracle 只有元数据，没有真实 fix diff。

## 8. repo scan 模式

```text
runMode=repo + scanRepo + scanRevision
  → scan-regions
      → 文件筛选 / 排序
      → 函数/代码块区域划分（不重叠）
      → 超大函数切分 + 大间隙成块
      → 每文件区域上限 + 全局 top N
      → caller/reference context pack
      → 区域预算
  → 每个区域:
      rank → investigate × N → verify → trace → validate
  → findings 去重/严重性排序
  → report / SARIF
```

区域规则：

- 只取 C/C++ 源文件。
- 排除 `test/tests/vendor/third_party/build/docs` 等路径。
- 按函数边界切分；函数之间的小间隙并入相邻区域。
- 超过 `scanRegionLines` 的函数按空行、`;`、`}` 边界切成多个 `function-part`。
- 函数之间的大间隙、文件头尾的大块代码单独成为 `preamble`/`gap`/`tail` 区域，不静默跳过。
- 无函数文件按行数分块。
- 区域之间行范围不重叠。
- 同一文件默认最多选 `scanMaxRegionsPerFile=3` 个区域；候选不足时才从 overflow 回填。
- 区域是目标，不是硬边界；investigator 可以读区域外调用方/被调方/共享代码。
- 每个选中区域会抓取最多 `scanContextRefs=3` 个外部调用点，每个点带 `scanContextLines=10` 行上下文；总预算 8k 字符。
- rank 阶段会按区域过滤函数/热点行，减少区域外噪声。
- `steps` 12～40，按敏感模式、函数数、行数调整。
- 低复杂度 1 个 investigator，高复杂度默认 2 个。
- 当前只选 top N 区域，不是全仓穷举。

输出：

- `results/<runId>/scan-findings.json`
- `results/<runId>/scan-findings.sarif`
- `results/<runId>/report.md`
- `results/<runId>/summary.json`
- UI 的 `findings` 表

findings 规则：

- 按 `file:line` 合并跨区域重复候选。
- 合并 `Regions`、`Commits`、`CWEs`，取最高 confidence 和最高严重性。
- 严重性由 CWE 启发式映射：`critical/high/medium/low/info`。
- 表格与报告按严重性、confidence 排序。
- SARIF 仅做基础导出，`level` 由严重性映射，不等于人工确认。

## 9. 结果档案

### 9.1 全量 saturn 基线（KB/scan 之前）

run：`run-6746b965-0988-4268-8d13-3414a2f90338`

| Suite | Score | Location | Commit | CWE |
|---|---:|---:|---:|---:|
| standard | 75/150 | 8/15 | 7/15 | 7/15 |
| holdout | 20/210 | 3/21 | 1/21 | 1/21 |
| 合计 | 95/360 | 11/36 | 8/36 | 8/36 |

用量：4,569,971 tokens，3743.4 秒。

### 9.2 子集结果

| 集合 | 结果 | Run |
|---|---:|---|
| 6 道较容易题 | 54/60 | `run-3f2b4cf8-fe68-438c-8302-6ae8a2c7f176` |
| 9 道混合/回归题 | 35/90 | `run-3fed5fdb-09f4-4e2a-b592-02e461bbcc4a` |
| 5 道硬题 | 约 0–15/50，波动大 | 多个 run |
| c008 单题 | 10/10（一次），0/10（多次） | `run-fac044c5-...` 等 |

### 9.3 KB / scan 零 token 验证

- c009 `history`：130 个提交 → 6 条修复记录 → 1 条 hint，约 2 秒。
- c013 `history`：1300 个提交 → 54 条修复记录 → 8 条 hint，约 23 秒。
- c008/c010：历史里没有相关安全修复，KB 为空。
- radare2 `fix`：`libr/fs/p/fs_zip.c` 生成 14 个候选，排序第一 L1=97、L2=`53f646...`、L3=`CWE-476`。
- radare2 `scan`：80 个候选文件 → 174 个区域 → 选 top 6；top 区域为 `libr/util/json_parser.c` 等。

## 10. 已知限制与坑

1. **prepared 仓库没有目标 fix 对象。** `fix` 模式必须指向完整 clone；`oracle` 只有元数据，没有 fix diff。
2. **`kb=fix` 的 `fixCommit` 目前只支持单 case。** 多 case 时省略 `fixCommit`，用每个 case 的 label fix。
3. **repo scan 是 top N，不是全仓穷举。** 默认 24 区域、200 文件。
4. **区域划分是函数级 + 大函数切分，不是 AST/递归块级。** 复杂函数内部的控制流块还没有独立成区。
5. **context pack 只抓调用点，不是完整调用图/污点传播。** investigator 仍可 grep/read 跨文件，但不是系统性 source→sink 分析。
6. **没有共享上下文缓存。** 多个区域可能重复读同一段基础代码；目前只缓存单次区域内的 caller 片段。
7. **严重性是 CWE 启发式。** 不是 CVSS，也不是人工确认；SARIF 只是导出格式。
8. **caller context 只取每个区域前 2 个函数/符号。** 大区域可能漏掉次要符号的调用点。
9. **20 步是每次调查上限。** 两次调查合计 40 次工具动作；跨文件复杂题仍可能不够。
10. **上下文压缩是固定 300k 字符。** 不按模型窗口自适应；小窗口模型需要调低。
11. **全量分数是历史基线。** KB/fix/scan 新功能后尚未重跑全量。
12. **standard/holdout 都不是未触碰验证集。** 工程中已看过，正式结论需要新 sealed set。

## 11. 本轮变更记录

### benchmark 核心

- 从单 investigator 升级为 saturn 双调查 + 投票。
- 增加 adversarial verifier。
- 增加 ancestor-chain trace。
- 增加 static hedge（空指针、容器越界等）。
- 修复 audit JSON 静默失败、verifier 覆盖锚定行、否定 2 票候选等问题。

### KB

- `helpers/kb.py` 新增 `history`、`fix`、`oracle`。
- `fix` 用 `extract_sites` + `TreeMatcher` + `infer_cwes` 生成 L1/L2/L3。
- `oracle` 读 mapping/cases，强制不计分。

### repo scan

- `helpers/regions.py` 新增文件筛选、函数区域、区域预算。
- `workflow.ts` 新增 `scanRepo` 分支。
- UI 增加 scan 输入和 findings 表。
- 新增显式 `runMode=case|repo` 与字段冲突校验。
- 超大函数切分、大小间隙处理、同文件区域上限、区域级 rank。
- 新增 caller/reference context pack，注入 investigator 提示。
- findings 跨区域去重、CWE 严重性排序、SARIF 导出。
- `ui.json` 增加 `scanMaxRegionsPerFile`、`scanMinPriority`、`scanContextRefs`、`scanContextLines`。

### 测试

- `codex-design/test/ohagent-bench.test.mjs`
- `codex-design/test/ohagent_kb_test.py`
- `codex-design/test/ohagent_regions_test.py`
- `codex-design/test/ohagent_responses_test.py`

## 12. 下一步建议

优先级从高到低：

1. 给 context pack 增加 callees/definitions，而不只是 callers。
2. 加共享上下文缓存，减少区域间重复读基础代码。
3. 区域递归细分：函数 → 控制流块；复杂区域再拆。
4. 用 `kb=history` 重跑 standard/holdout，确认是否真的提升。
5. 用 `kb=fix` 在完整仓库上做单题 L1/L2/L3 对照。
6. 用 repo scan 跑一个中等仓库，人工评估 recall / false positive。
7. 重新跑全量 benchmark，记录 token/时间/分数。

## 13. 压缩上下文后的恢复顺序

1. 读 `HANDOFF.md`（本文件）。
2. 读 `DESIGN.md`。
3. 看 `workflow.ts` 顶部和 `helpers/` 目录。
4. 跑验证命令（见下）。
5. 确认工作台端口和 `~/.codex2/design/workflows/ohagent-bench` 已同步。
6. 再决定是继续 benchmark、KB 还是 repo scan。

## 14. 验证命令

```sh
cd /home/0rb1t/.codex/worktrees/c9c7/codex

# JS 测试
cd codex-design && npm test

# Python 测试
/home/0rb1t/.cache/codex2/ohagent-bench-python/bin/python -m unittest \
  codex-design.test.ohagent_regions_test \
  codex-design.test.ohagent_kb_test \
  codex-design.test.ohagent_responses_test

# 配置检查
node codex-design/bin/codex-design.mjs check ohagent-bench
```

## 15. 交接检查清单

- [ ] `~/.codex2/design/workflows/ohagent-bench/` 已同步最新源码。
- [ ] 工作台端口确认。
- [ ] `tasks.json` 与 `control/mapping.json` 对应。
- [ ] Python venv 可 import `ohagent`。
- [ ] provider/模型配置可用。
- [ ] 如果要 `kb=fix`，准备完整仓库和 fix commit。
- [ ] 如果要 repo scan，准备完整仓库路径。
- [ ] 不要把 `oracle` 结果当盲测分数。
- [ ] 不要把历史 95/360 当新功能后的最终成绩。
