# 用户偏好模块：压缩后交接

更新时间：2026-11-25。
工作目录：`/home/0rb1t/.codex/worktrees/c9c7/codex`。

## 先读什么、当前做到哪

完整设计：`docs/user-preferences-design.md`。本文件是实现入口和会话交接，不代表功能已经实现。

用户希望设计一个持久化的用户偏好模块。已检查现有源码并完成设计文档；尚未创建偏好数据库、提取器、后端接口或 TUI/Web 偏好管理页面。不要把之前完成的数学显示设置误认为本模块。

当前用户只要求写交接文件，准备压缩上下文；不应在这一轮擅自开始大规模实现。

## 用户的核心要求

1. 压缩时，或者长时间停止工作后由用户新输入开启工作时，从对话中提取用户偏好。
2. 覆盖直接输入与运行中插入的输入。
3. 必须结合助手公开回复理解“是的”“可以的”“第二种”等答复，不能只读孤立的用户句子。
4. 按开发、数学解释、沟通、环境、界面、协作等类别组织。
5. 持久保存，不依赖压缩摘要；agent 启动时有固定的偏好载入机制，随当前任务选择相关内容。
6. 平衡只注入一次与动态调整，不要频繁膨胀上下文或干扰主 agent。
7. 提供指令及 TUI/Web 查看、修改入口，明确会话偏好与全局偏好的区别。

用户一贯重视简洁：少让 agent 额外读写、少增加模型必填参数、避免过度设计和多余后台进程。

## 建议设计，尚非全部经用户逐项确认

采用“持久化偏好库 + 每个会话的生效快照”。

- 类别和作用域独立：类别描述内容，作用域是 global/project/session。
- 库中存在不代表模型已载入；UI 必须能查看本会话实际载入的 ID、版本、条件、未载入原因。
- 明确长期通用要求才自动全局化；范围不明放会话或候选，不把一次性任务要求推广为永久偏好。
- 用户手工编辑/确认的条目不能被自动提取覆盖；删除后防止同一旧证据反复生成回来。
- 单条偏好单一语义，保留来源 message ID、必要问题引用、类别、条件、作用域、状态和修改历史。
- 用户输入是偏好证据，助手问题只是解释语境；助手提议未被接受时不是用户偏好。
- 排除 harness 的 user-role 注入、图数据、环境上下文、工具输出、父子 agent 委派消息。
- 使用后端 canonical 用户输入，去重 response/event 的重复记录；未发送、发送失败、仍在前端队列中的内容不作为已接收输入。
- 避免保存秘密；不依赖不可读取的加密内容或私有推理。

### 提取与载入时序

- 启动：载入通用、项目、会话要求；首条真实输入到达后补选任务相关类别。
- 压缩前：捕获并持久保存尚未处理的原始证据及必要上下文，然后可异步提取，不阻塞压缩。
- 真正压缩安装成功后：重建有界快照。后台压缩候选可能被丢弃，不能每次候选启动都注入。
- 长时间空闲后：下次真实用户输入触发增量提取/相关性重选；不能因工具长时间运行、轮询或打开网页触发。
- 空闲时间从后端最后实际停止工作记录计算并持久化，CLI/daemon 重启后仍能判断。
- 明确“记住/忘记”及手工操作及时处理，不等压缩。
- 正常工具步骤不反复读取偏好库；任务类别明显切换、用户编辑或相关偏好 revision 变化时，在下一安全请求边界更新。
- 不修改旧请求历史去追求缓存；旧快照随正常压缩退出，必要修正追加明确说明旧值失效。
- 有界注入，建议初值快照 1,500 tokens、增量 300 tokens；空闲阈值建议 60 分钟。以上均是草案初值，不是现行代码配置。
- 提取超时、断网、限流不能阻止用户正常工作；未完成结果稍后生效，状态要可见。
- 不把空闲阈值当作 prompt cache 的有效期。

### 冲突、回溯、多 agent

- 当前用户明确输入优先于保存的偏好；同一语义、同时适用时 session 覆盖 project，project 覆盖 global。
- 偏好不能提升 sandbox/工具权限，也不能因为后端注入就高于系统/开发者要求。
- 数据库事务与内部版本检查负责并发；不要求模型手填版本号。
- rewind 不能被偏好模块阻止；会话自动偏好按有效分支重建，提取 job 带历史代次，旧结果不能晚到恢复撤销内容。
- 手工/已确认 global/project 偏好默认保留，不因当前会话回溯撤销其他会话的配置。
- fork 继承分叉点的 session 偏好，不带入源会话后续偏好，也不重复提取复制的历史证据。
- 子 agent 启动获得与委派任务相关的快照并继承会话覆盖，默认只读共享偏好，不从父 agent 提示推断真实用户偏好。
- 相关全局修改在各运行 agent 的下一次模型请求边界生效，不中断当前工具。

## 已检查的源码入口

现有记忆读写：

- `codex-rs/memories/write/src/start.rs`：根会话启动时的异步记忆提取/整合管线；有 feature、ephemeral、subagent 等 gating。
- `codex-rs/memories/write/src/rollout_input.rs`：按 provenance 整理历史证据，已有保留用户短答关联问题的处理、去敏感信息及体积限制。
- `codex-rs/memories/write/src/phase1.rs`、`phase1_output.rs`、`phase2.rs`：分阶段模型提取与整合。
- `codex-rs/ext/memories/src/extension.rs`、`prompts.rs`：记忆读路径，通过 context contributor 注入摘要及检索工具。
- `codex-rs/core/src/context/memory.rs`：带 content kind 的记忆片段。

重要：现有 rollout reader 为“最近证据”设计，可能丢掉限额之外的早期记录；不能直接拿它的截断结果推进偏好增量游标，否则证据永久遗漏。

生命周期、注入、压缩：

- `codex-rs/ext/extension-api/src/contributors/thread_lifecycle.rs`、`turn_lifecycle.rs`、`world_state.rs`、`context.rs`。
- `codex-rs/ext/extension-api/src/capabilities/conversation_history.rs`。
- `codex-rs/core/src/session/session.rs`、`tasks/regular.rs`。
- `codex-rs/core/src/compact.rs`：本地压缩及初始上下文重建。
- `codex-rs/core/src/compact_remote_v2_installation.rs`：远端压缩的实际安装路径。
- `codex-rs/core/src/session/async_compaction.rs`：异步候选、history_version、取消与候选丢弃，需要处理捕获/提交差异。
- `codex-rs/ext/task-graph/src/lib.rs`：可参考持久运行时、生命周期扩展、world-state 注入与 rewind 协调；不要改变既有图注入策略。

UI 与协议参考：

- `codex-rs/tui/src/slash_command.rs`：已有 `/memories`，不要混淆；新模块建议 `/preferences`、别名 `/prefs`。
- `codex-rs/tui/src/app/task_graph.rs`：列表/详情异步 app-server 请求及过期响应处理参考。
- `codex-rs/app-server/src/request_processors/task_graph.rs`：共用服务接口参考。
- `codex-rs/app-server-protocol/src/protocol/common.rs` 及 `v2/`：协议源，schema/TypeScript 必须按仓库方式生成。
- `codex-rs/web-ui/static/app.js`：现有全局设置 `openGlobalSettings()`；加入 Preferences 分类，不另做零散入口。

## 实施顺序

1. 独立偏好服务/数据库、global/project/session 与 session override、冲突和来源模型。
2. app-server CRUD/生效快照接口、TUI/Web 管理、`/preferences` 指令。没有模型连接也要能手工管理。
3. 稳定快照与任务相关选择，初始化及压缩后恢复，revision 通知。
4. 增量提取、短答关联、插入输入、空闲恢复、job/cursor 去重与重试。
5. rewind/fork/subagent、并发与完整回归；最后开放自动推广策略。

建议独立 SQLite WAL 库放实际 `CODEX_HOME/preferences/`，当前 DIY 是 `~/.codex2/preferences/`。偏好库是权威源，现有 memories 不维护第二套可冲突的活动偏好。复用已有任务/限额机制，不增加独立常驻 daemon。

建议协议包括 list/read/upsert/disable/forget/extract 与 thread/preferences/read/update/refresh，具体命名在实现时确定。`/preferences refresh` 表示更新下一请求快照，不启动模型工作。

关键测试：短答语境、输入 provenance/去重、steer、长历史分批与游标、断网重试、压缩候选丢弃、重启、领域切换、跨会话覆盖、人工编辑保护、删除防重建、rewind 后晚到提取、fork 证据去重、子 agent 来源、token 预算及 UI 实际载入状态。

## 本工作区与运行环境约束

- 大量已有未提交修改来自之前功能，不可整体 reset/revert；不要提交、push 或新建 branch，除非用户另行要求。
- 修改文件用 `apply_patch`；检查适用的 AGENTS.md。
- 官方 Codex 与 DIY 隔离：不写 `~/.codex`，不覆盖官方 `codex`。DIY 使用 `~/.codex2`，全局 Cargo 可复用。
- Web 固定 `4178`，不要启动 `4179`。
- Web 与 CLI 共用现有 app-server；只有前端改动时不重启后端。
- WSL 内存有限，Rust 用 `-j 1`，共享 `CARGO_TARGET_DIR=/home/0rb1t/.cache/codex-target`。
- Web 静态文件嵌入 Rust，部署需 build `codex-web-ui` 后更新 `/home/0rb1t/.cache/codex-web-ui/bin/codex-web`，再只重启 Web。
- 当前 Web 最近已部署“严格 LaTeX + 手动 Formula preview/Source + 实验自动识别 + 新会话数学格式要求”，110 项前端、7 项 Rust Web 测试通过。运行 PID 随重启变化，任何 kill 前重新检查。
- 全局设置是登录下方连接栏的纯图标按钮，与主题按钮并排；保持这个布局。
- 数学输出格式偏好目前只在新 Web `thread/start` 时，通过先读项目 `config/read` 合并已有 `developer_instructions`，附加短格式要求。以后统一偏好模块需要考虑迁移/去重，不能再注入两份相同规则；这还未实现。
- 用户喜好简约黑白色、保留代码原文及可靠复制、滚动不抖动；不要顺便改动这些已有行为。

## 压缩后的第一步

先读本文件及 `docs/user-preferences-design.md`，明确当前只是设计稿。根据用户下一条指令决定细化设计还是开始第 1 阶段。若开始实现，先查看工作区状态与真实生命周期 API，再做可验证的持久化/手动管理闭环，不一次性塞入不可观测的自动提取逻辑。
