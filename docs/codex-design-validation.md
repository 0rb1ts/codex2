# Codex Design 验证记录

## 0.8 App 模板入口：2026-12-10

- `/apps/ID` 在没有 `run` 参数时选择当前模板；实例栏上方固定显示 Template 入口，点击后展示最新 `flow.json`、移除运行 ID，并以 `?view=workflow` 保留刷新后的图视图。实例仍显示各自固定的运行快照。
- 模板图可跳转 Design 工作台编辑；模板更新会刷新图和侧栏版本，但不会改变旧实例图。手机端图工具栏缩为三行，画布可视高度不少于 320px，无横向溢出。
- Node 全量 **106/106**、Design Playwright 全量 **46/46** 通过；真实 4180 页面检查了桌面和手机的模板图、实例入口及零脚本错误。没有发起模型请求。

## 0.7 `/status` 用量展示：2026-12-10

- Design `/status` 现在查询当前会话保存或实时上报的 token 用量，展示总量、输入、输出、上下文窗口、最近请求用量及上下文占比；缺失字段明确显示 `Unavailable`。
- 本地 `GET /api/agents/THREAD/usage` 不启动模型请求。Lead、Benchmark、Regression 会话在 host 重启后仍可从绑定和 `.usage.json` 恢复用量；弹窗打开时的用量更新会刷新数值，不关闭弹窗。
- 后端全量测试 **106/106**、Design Playwright 全量 **45/45** 通过；浏览器回归覆盖无会话、实时更新和页面重载后的恢复。此项补齐的是状态用量，不代表 Design 聊天已与 Codex Web 完全等价。

## 0.6 团队协作与回归闭环：2026-12-10

- 后端/运行时/SDK/几何检查 **105/105** 通过；Design 浏览器全量检查 **44/44** 通过。
- 设计团队从 `architect + builder` 扩展为 `Lead/architect + builder + benchmark + regression`。
  用户默认只与 Lead 对话；Lead 负责优先级、委派和最终验收，简单任务可自己完成。
- 新增宿主维护的 `team-state.json`：目标、任务、角色、状态、变更文件、benchmark 报告和
  Lead 决策共用一张任务板。每次 Lead turn 和 specialist handoff 都带上有界摘要；
  specialist 只能通过 `design_team_state` 读取，不能直接改写。
- 文件所有权分离：Builder 只写源码/UI，Benchmark 只写 `benchmarks/`，Regression 只写
  `benchmarks/results/` 与 `tuning/`。Regression 可用 `design_regression_run` 运行
  最多 20 个 case，并按 `expect.status` / `expect.contains` / `expect.equals` 判定通过；
  宿主写报告并登记 artifact，不自动批准人工审核门。
- 真实模型 `deepseek-v4.1-flash`、`low` effort smoke：Lead 实际委派 Benchmark 生成
  `normal` 与 `empty` 两个 case，再委派 Regression 执行；2/2 通过，0 失败，0 等待审核。
  `team-state.json` 保留 2 条任务、3 个 artifact 和 1 条 Lead 决策。
- 本次 smoke 暴露并修复：Lead 外层 turn 的 host 文件恢复快照会覆盖 delegation 期间写入的
  `team-state.json`，导致任务板最后变空。现在 Lead turn 不再恢复该宿主状态，新增回归测试
  `the lead turn does not restore over team state written during delegation`。
- 本轮真实模型 token：Lead **167,023**，Benchmark **83,847**，Regression **132,396**，
  合计 **383,266**。加上前两次真实 smoke（约 247.5k 与 223.2k），累计约 **854k**，
  仍低于 500 万–1000 万 token 的补测预算。
- 临时 workflow、run、agent 日志和 canvas 同步项已清理；没有改动官方 Codex 或
  `~/.codex`。测试不宣称任意 benchmark 覆盖度或模型质量；它验证的是角色隔离、
  单入口委派、任务板对齐和真实运行报告链路。

## 0.5 真实 team 一条龙补测：2026-12-10

- 后端/运行时/SDK/几何检查 **99/99** 通过；Design 浏览器全量检查 **44/44** 通过。
- 真实模型使用 `deepseek-v4.1-flash`、`low` effort，完成从 team 对话到应用验收的完整链路：
  architect 生成 6 个需求块和 5 条关系，写入 `workflow.ts` 与 9 节点/9 连线 `flow.json`，
  然后调用 `design_run`。workflow 包含 `dedupe`、两条并行确定性分支、`merge`、发布
  `summary`、人工审核 `accept` 和发布 `result`。
- run 首先停在 `waiting_review`，4/4 checkpoints 完成；Supervisor 通过原生工具读取到
  4/4 完成、两个并行分支均成功、待审核键为 `accept`。人工批准后 run 进入 `completed`，
  `result` 正确发布，事件流包含 `run.completed`。
- 真实前端打开同一 run：状态为 `completed`，无页面错误；Workflow 图显示 9 个节点、
  13 条连接、8 个完成节点，点击 `Merge branch results` 能读取保存的合并结果。
- 同一真实宿主补测失败/重试：故意抛错的 workflow 返回 `failed` 和完整可读错误，
  `rerun` 生成独立实例并再次按预期失败；没有伪造成功状态。
- 本轮真实模型 token：architect **200,218**，Supervisor **23,018**，合计 **223,236**。
  前一轮真实 builder/Supervisor smoke 约 **247.5k**；两次合计约 **470.7k**，低于
  500 万–1000 万 token 的补测预算。
- 真实 smoke 同时发现并修复了两个框架问题：WebSocket transport 下动态工具失败不回包，
  以及 architect 无法读取 host 提供的 `interfaces/index.md`。对应回归已加入 Node 测试。
- 本轮临时 workflow、run、agent 日志和 canvas 同步项已清理，`~/.codex2/design` 未保留
  测试数据。该结果验证了确定性 workflow 的完整链路，不等同于对任意模型 worker 代码
  质量的无限定保证。

## 0.3 模型选择补充：2026-12-05

- 后端测试 40/40，Design 浏览器全量检查 26/26。
- 模型控件改为明确的可搜索下拉框，同时保留自定义输入、键盘操作和刷新；展示真实模型及 effort，按模型更新可用推理档位。
- 默认值读取原生 config/read 与 model/list；已加载会话使用 thread/start/resume 返回的实际设置，不把列表首项当作默认值。
- 验证作用域目录、会话优先级、列表分页/部分失败、非目录模型、自定义输入、慢响应防覆盖、元数据不可用时可继续手动输入；响应不暴露其他配置字段。
- 浏览器及协议测试使用确定性假后端，不启动付费模型推理。普通 Chat 全量回归未重跑。
- 真实 Unix WebSocket 握手/分片/保活/断线重连有独立集成测试；修复了旧适配器向 WebSocket socket 直接发送 JSON 行的问题，并兼容本地裸编译版 Codex2 的共享后端启动器。
- 本机实际原生元数据读取通过：默认 deepseek-v4.1-flash / high，返回 14 个模型；没有启动推理 turn。官方 Codex 的程序、配置和后端未改动。

## 0.3 实现图与动态运行图：2026-12-05

- 后端/SDK/几何检查 35/35，Design 浏览器全量检查 24/24。
- `flow.json` 声明随代码导入、导出和运行快照保存，静态预览不执行代码；旧工作流/旧运行继续可读。
- 覆盖动态任务链、并行作用域隔离、循环迭代、成果引用、人工审核、固定版本恢复、完成步骤复用和节点去重；监工可读取有界图摘要或指定节点。
- 覆盖 App preview/独立 App 的图、分类/状态、组折叠、搜索展开、成果查看、真实 Worker 对话入口、审核草稿保留、刷新恢复所选运行。
- 700 节点浏览器场景验证只挂载附近节点，同时可搜索定位完整图中未挂载节点，后台增量更新不重置视野。
- 文档/类型同步保留业务代码、SDK helper、AGENTS.md、会话和绑定，并拒绝跟随接口文件符号链接。
- 原生协议与图链路使用确定性假后端，无付费模型请求；没有宣称真实模型自动编写工作流的质量验收。普通 Chat 全量回归未重跑。

## 0.2 连线绕障补充：2026-12-05

- Design 浏览器全量检查 21/21；后端及几何单元/集成测试 28/28。
- 新增 8 项几何测试，覆盖中间节点绕行、反向/双向/垂直/自连、窄间距、多次转弯的通道、节点移入/移开后的重新规划、标签避障与截断、物理重叠提示。
- 浏览器按 SVG 曲线实际采样，验证不同高度节点、拖动中、缩放后以及连线预览均不穿过节点；同时检查标签实际边界、右键编辑/删除以及重叠提示恢复。
- 路线缓存按附近障碍变化失效，拖动更新合并至动画帧；未增加模型请求或运行时依赖。

## 0.2 画布交互补充：2026-12-05

- Design 浏览器全量检查 20/20；后端单元/集成测试 20/20。
- 覆盖鼠标捕获丢失、悬停不移动、正常拖动、多选与批量移动、复制内部联系、剪切恢复身份与外部连线、重复粘贴错位、跨工作流复制、系统剪贴板拒绝时的本页备用处理、表单/聊天快捷键隔离。
- 覆盖节点/空白/连线右键菜单、键盘菜单导航、直接连线预览与取消、重复连线去重、关系编辑/删除、缩放后的放置坐标、撤销/重做、未保存草稿保护、保存冲突和外部修改清空撤销历史。
- 延迟返回的旧画布刷新不能覆盖较新的本地保存或清空其撤销历史。
- 浏览器测试使用确定性假后端，不产生付费模型请求；本次没有重跑普通 Chat 全量测试。

## 0.2：2026-12-05

- Node 单元/集成测试 20/20：新增原生动态工具回调、监工权限边界、自动唤醒合并与去重、次数与并发上限、调度暂停/继续、usage 增量与缺失值、停止后的迟到结果、冷线程继续/中断。
- 浏览器专项检查 15/15，其中 Design 12 项、普通 Chat 入口与来源隔离 3 项。覆盖桌面/移动端、明暗主题、面板调整、图布局与缩放、分角色草稿、人工审核备注、监工问询/控制、可选自动监工、Markdown 安全渲染与代码复制、后台不可用时的本地历史读取。
- `codex-web` 已重新编译，补充过滤 `codex_design_supervisor` 来源；官方 Codex 未修改。
- 模型链路使用确定性的假 app-server 子进程验证，未调用付费 provider。没有声称通过真实模型的端到端工作流质量验收。

本次没有重跑普通 Chat 的完整集合，下面 0.1 记录中的三项完整回归失败没有被声明已修复。
运行管理接口与边界见 [Supervisor 手册](../codex-design/docs/supervisor.md)。

## 0.1：2026-12-04

日期：2026-12-04。

## 已验证

| 检查 | 结果 | 覆盖范围 |
| --- | --- | --- |
| `node --test codex-design/test/*.test.mjs` | 12/12 | 导入导出、路径边界、保存冲突、事件分页、真实子进程运行、并行、人工检查、固定版本恢复、原生协议适配、CLI |
| Playwright `tests/design.spec.js` | 7/7 | 需求块/连线/拖动、实时预览、设计对话、审批、工具展开、独立应用、移动端、长历史分页 |
| Chat 入口退役/新来源隔离/旧绑定过滤 | 3/3 | 无旧入口和旧资源加载，新设计线程不进入普通 Chat 列表或分配未打开的 transcript |
| `cargo test -p codex-web-ui --bin codex-web -j 2` | 8/8 | Web 宿主、嵌入资源、原有目录/历史辅助行为 |
| 编译后 HTTP 检查 | 通过 | `/` 为 200；`/blueprints`、`/blueprint.js`、`/blueprint.css` 为 404 |
| 独立命令 | 通过 | `codex-design --version`、`list --json`；无需启动模型 |

原生协议测试使用真正的 stdio 子进程和确定性的假 app-server，覆盖通知早于 RPC
响应、审批、中断以及两个同时运行的 agent。它验证本地链路，不代表真实模型的设计能力。
浏览器测试同样不调用付费 provider。当前没有进行真实模型生成工作流的端到端验收。

普通 Chat 的一次完整回归集合为 121 项，118 项通过，以下 3 项未通过：

- `Agents tracks live spawn, approval, completion and deleted states without adding sessions`：审批状态显示不符合断言。
- `commands support navigation, arguments, errors and explicit slash text`：持久错误提示遮挡发送按钮。
- `steer, interrupt, retry and disconnected states follow server lifecycle`：持久错误提示遮挡停止按钮。

它们没有被本次修改隐藏或标记跳过。旧缓存二进制无法通过当前测试夹具的初始化，
因此不能用该对比证明这三项是旧故障或新回归。修复与归因仍需单独处理。
退役页面的专用集成测试已移除；普通 Chat、任务记忆、审批、子 agent 等覆盖保留。

## 安装与运行

`~/.local/bin/codex-design` 指向当前 worktree 的独立 Node 包，工作台启动在
http://127.0.0.1:4180。默认存储为 `~/.codex2/design`；模型使用独立 Codex2 配置。
本机 Codex2 Web 缓存程序已更新为当前编译产物。官方 Codex 程序和会话没有修改。

旧 Blueprint 源码、原生后端接口和历史记录保留，Web 入口退役。新工作台不自动导入旧运行。
产品能力与未实现部分见 [README](../codex-design/README.md)，设计见
[架构文档](codex-design-architecture.md)。
