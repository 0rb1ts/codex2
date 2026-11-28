# 用户偏好

偏好由共用 app-server 管理，存放在实际 `$CODEX_HOME/preferences/preferences.sqlite`。Codex2 使用 `~/.codex2`，不会写入官方 Codex 的会话目录。数据库使用仓库的 SQLite 初始化设施，本地文件系统默认 WAL；没有额外常驻的提取进程。

## 查看和修改

Web：Settings → Preferences，或者 `/preferences`、`/prefs`。可以新增、编辑、接受候选、启停、删除，或者仅在当前会话停用。编辑器的 Scope 可把会话偏好提升到项目或全局。View source 按需读取提取依据。

TUI：`/preferences`，简写 `/prefs`。列表可搜索，选中条目可编辑文本；其他操作使用命令：

```text
/prefs add global communication 默认使用中文交流
/prefs add project development 修改代码时避免无关重构
/prefs add session math 这次解释时逐一说明符号
/prefs edit p1 默认中文，代码标识符保留原文
/prefs source p1
/prefs current
/prefs next
/prefs disable p1
/prefs enable p1
/prefs mute p1
/prefs unmute p1
/prefs promote p1 global
/prefs delete p1
/prefs load development,math
/prefs extract
/prefs refresh
```

`disable` 修改源记录；`mute` 只影响当前会话。删除保留审计记录及旧证据抑制信息，避免同一段对话反复生成已经删除的偏好。

无选中会话时，仍可管理全局和当前工作目录的项目偏好。项目使用规范化目录；Git 仓库使用 common Git directory 标识，使多个 worktree 能共享项目偏好。工作目录变化后重新解析范围。

类别是 communication、development、environment、math、research、interface、collaboration。类别与 global/project/session 作用范围独立。同一语义 key 的活动记录按 session → project → global 覆盖；当前用户明确指令优先于保存的默认偏好。

## 什么时候加载

初始模型请求加载 communication、environment、用户选择的 Always load 条目，并提供其他可用类别的小目录。其他类别由 agent 理解当前任务后，通过一个 `preferences` 工具按需加载，不单独调用模型判断任务是否改变。

```javascript
await tools.preferences({action: "load", categories: ["math"]});
```

已选择的类别持久保存在会话中，压缩后恢复。不会每次工具调用都追加相同偏好；下一次模型请求前，仅在实际快照改变或压缩移除了片段时追加新快照。旧历史不被重写。快照上限为 6,000 字节，工具列表也有输出预算。

界面分别显示保存的条目、已写入模型上下文的版本，以及下一次请求待生效的版本。“已载入”表示片段已进入本地模型上下文，不代表一次失败的网络请求已经被模型处理。

保存的偏好以用户偏好数据注入，不能覆盖系统/开发者规则，也不能改变沙箱或工具权限。

## 自动提取

真实用户消息和助手公开文本会增量保存为脱敏证据。包括已接收的运行中插入消息；尚在浏览器队列中、发送失败的消息不计入。Harness 注入、图快照、工具输出和私有推理不作为用户偏好。只有明确标记为真实用户来源的内容可以成为用户依据。

触发时机：

- 压缩前，包括后台压缩候选启动时；实际偏好快照由普通上下文装配处理，不因候选重复注入。
- 实际停止工作超过默认 60 分钟后，收到并持久化新的真实用户输入。
- 手动 Extract now 或 `/prefs extract`。

打开、恢复或刷新一个空闲会话不会重置停止工作时间。间隔和自动提取开关可在 Web 设置中修改；也可通过 `/prefs` 的 JSON 请求管理：

```text
/prefs {"op":"settings","settings":{"enabled":true,"auto_extract":true,"idle_seconds":3600}}
```

提取使用当前会话的模型和连接配置，优先使用模型支持的 low effort。它是独立、无工具的结构化请求，不创建可操作文件的子 agent。每批最多约 24,000 字节原始证据，并可带前一段助手语境；已有偏好摘要另有 6,000 字节预算。长消息分片，按顺序分批处理到本次触发边界，后来收到的消息留给后续触发。

模型需要同时理解用户短答与对应助手问题，为每条建议返回真实用户证据 ID。后端校验依据、范围、分类、重复和人工编辑保护后，才原子提交条目及处理位置。范围不明确时落入 session；语义不确定时进入候选区。手动修改、接受的记录不被自动提取覆盖。

每批超时为 90 秒，失败保留证据、不推进用户消息游标，可在下次触发或手动提取时重试。正常对话不等待提取完成；结果在后续请求边界生效。界面显示最近批次的提取状态，使用 Refresh 查看后台完成情况。

首次恢复旧会话时，只导入本次后端实际恢复且仍带来源信息的有效上下文，不扫描其他会话，也不能恢复安装本功能以前已经丢失的原始对话。Fork 复制的上下文不被当成新的提取证据。

## 回溯与多 agent

偏好不能阻止回溯。撤回区间中的证据失效，后台提取携带分支代次，旧结果不能晚到恢复已撤回内容。自动提取条目按修订日志恢复先前仍有有效依据的值；人工确认或修改的记录保留。

Fork 从分叉历史中的偏好快照继承会话条目，生成独立记录，后续源会话编辑不影响它。普通非 fork 子 agent 从父会话取得当前相关会话偏好。全局和项目偏好仍是共享源；子 agent 默认只能查看、加载类别，不能编辑共享偏好或自动提取父 agent 的任务描述。

当前 Web 的数学输出格式开关仍只影响新 Web 会话的格式指令，未自动迁移为跨客户端偏好，避免改变既有设置的作用范围。
