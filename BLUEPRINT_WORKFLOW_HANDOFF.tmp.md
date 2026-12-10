# 蓝图工作流：临时交接

## 最新正式复测已全部结束（2026-12-03，优先于所有下文运行中记录）

- **不要再次自动启动付费测试。用户本轮“两边重新测”已完成**：root `~/.cache/codex2-benchmarks/runs/20261203-paired-shared-budget-114548`，session92859正常exit0；日志`/tmp/codex2-paired-shared-budget-114548.log`。最终报告`docs/benchmarks/paired-observed-retest-2026-12-03.md/json`。只有旧033100为不公平规划子上限诊断，不计分。
- **正式结果**：同deepseek-v4.1-flash/high、800万tokens/7200s整臂，蓝图1920.806863s（32.01min），F2P10/11、P2P53/53、63/64；普通1244.660867s（20.74min），F2P11/11、P2P53/53、64/64、resolved=true。**两边均因预算停止，普通也未自然完成**；不能说自然完整交付速度比。普通原生V1开启但实际0子agent；蓝图5threads、串行3task+gate，实际worker并行1。
- **计量**：蓝图138usage响应/8001746tokens=input7881619+output120127，cache7555584、uncached326035；普通84usage/8048566=input7967769+output80797，cache7803904、uncached163865。226requests全部有start/finish，222有usage逐response_id与native完全一致。4个取消111/140/161/226无usage成本未知，不当0；两边各一次预设停滞提醒、一次预算停止附近取消，无HTTP504或长等待。预算返回usage后检查，超1746和48566属于响应粒度。最终受控efficiency资格false，不给完整交付speedup/金额比。
- **解释**：blue每响应input约57113、ordinary94854，单请求中位10.48vs10.59s，蓝图多64%有效响应又串行，可能token近似但时间长。旧463万vs669万的原始计量也能对上，但不同完成阶段/时间/API故障不能证明蓝图省钱。新蓝图比普通观测用时长约54%，所选测试少过1项；单题顺序执行不能推出架构普遍排名。
- **节点**：Designer257195，Supervisor44076，field_api1811766/done，parse_8805254525/done，integration634184/预算cancel（后续gate处置时attempt标superseded但实际中止，不是自然完成），gate未到达。解析自报“preserve[s.n.]”仍漏ithaca_two_856u出版者闭括号，预期[s.n.]实际[s.n.；普通显式规范化该值，写入在第59工具调用/约182万tokens时，非尾部预算超量才修复。bluefield还修改了未声明输出parse.py，本轮串行无写冲突，报告明确记录。
- **审计**：`pro/independent-audit.json`、`final-freeze-integrity.json`、`full-tool-call-audit.json`（295calls）、`tool-call-source-review.json`、`publisher-fix-provenance.json`。runtime worker7700475与native完全相同；10driver源运行期未改、提示词相同、实际model/high均正确，两个真实workspace隔离proof成功，scope audit0；两条git log检查都因无.git失败，无读取私有答案证据。公开仓库测试可读，不能排除训练集公开题接触。
- **候选hash**：blue999dffc89cb85c035fead332d8f1b146e3c3b6b84e7fd87a29d23c953fb11a36；ordinary03bced1ffe95fa4e6971ccdb8bb27a1c95a196b953ad5039f6cbba4e94395db8，均评分后重新计算一致；没有救分或隐测反馈。private backend/driver/relay退出、config/auth清除。生产Web14709/4178 HTTP200、Codex2后台160732、官方199881原样保留。
- **本轮必要修正**：extended取消Designer额外token子上限、规划/纠正/监工共享整臂deadline，保留非extended默认；新原生透明计量及双方真实workspace隔离检查。完整55测试通过（含真实binary+模拟provider），之后未改driver。没有Cargo/commit/push。正式已知16050312tokens、无效诊断1159806、唯一预检57分开，总已知17210175，另6个取消请求成本未知；不再重开模型请求。剩余仅文档/最终一致性检查和向用户答复。

## 最新：带计量诊断已停止，修正规划阶段不公平限制后重测（2026-12-03）

- **12:14实时状态：session92859仍运行**，修正后root为`20261203-paired-shared-budget-114548`（非下文无效033100）。Designer257195tokens/134.988s；Supervisor44076；field_api已done/1811766；parse_880已done/5254525；integration正在运行/317604，合计7685166reported tokens，尚未ordinary。真实设计为field_api→parse_880→integration→人工gate，串行无并行收益；前两任务均自然完成无重试。
- 独立wire目前无usage差异、无HTTP错误，但**request111因取消未获得usage**（HTTP200 headers11.49s，response_id有但未完成），时间附近解析节点触发预设ProgressGuard一次warn（12:09:22，1046270tokens/12calls无代码变化），任务继续，不要将此成本当0。不能声称最终实际账单完全可知；报告须区分已报告量和未知取消费用。不因此重开付费样本。运行期间不改driver、图或候选，也未给任何隐测反馈。
- **修正后的唯一正式双臂driver已启动**：`python3 -u scripts/benchmark_complex.py /home/0rb1t/.cache/codex2-benchmarks/runs/20261203-paired-shared-budget-114548 --case pro --extended --normal-codex --observe-native`；日志`/tmp/codex2-paired-shared-budget-114548.log`。启动前完整55项通过（含真实binary+假provider native spawn与wire对账），`/tmp/codex2-paired-budget-final-tests.log`；py_compile/diff通过。自此不得改driver/提示词/被测源码；仅观察和报告。
- 无效诊断完整成本`20261203-paired-observed-retest-033100/diagnostic-cost-audit.json`：蓝图21响应844062，ordinary14响应315744，共1159806reported tokens（预检57另计）；ordinary两个取消请求35/37无usage成本未知。37start/finish齐全，35个usage逐response native/wire完全相符；private config已删。不可用最后usage.json的282164少计停止阶段ordinary消耗。
- `20261203-paired-observed-retest-033100`仅作诊断，不评分比较：Designer触发额外80万token子预算；ordinary可以使用整臂800万。driver305954已SIGINT退出（session50412 exit130），私有backend/relay无残留。两臂都已产生消耗，须以native-requests.jsonl和原生JSONL保存成本，不可只计Designer；usage.json最后已知designer844062、ordinary282164，可能还有停止时的wire记录，以完整账本为准。protocol-invalidity.json保留原因。旧样本不能混进新样本。
- 修正extended profile：无Designer token子预算；Designer/Supervisor单turn上限7200s，但每阶段必须受同一个整臂7200s剩余时间约束，纠正规划不能重置截止。全部控制器与worker共享800万预算。协议明确记录阶段限制，保留非extended旧默认。新增回归覆盖规划纠正与监工剩余时间、过期禁止启动下一阶段、禁用子预算仍保留整臂限制。
- 当前先验证，再全新root运行`--case pro --extended --normal-codex --observe-native`两臂。旧提示词不改、源码同原始版本、新历史；运行期间不改driver/救图/隐测反馈。继续到两臂停止冻结、外部评分、wire-native逐response对账及报告，不只报启动。

## 双臂带独立计量的重测正在执行（2026-12-03，最高优先级）

- 用户质疑蓝图token较低却耗时更长并明确要求两边重测。已说明这些量不必正相关：旧账本已复算，蓝图86响应/4632853、普通73响应/6687222；每次平均input约5.3万vs9.0万，蓝图有长等待和无usage失败请求，旧结果不应算公平速度对照。**本轮授权为重新跑两边，不能只补普通，也不要根据旧的“不要自动重测”停工。**
- 新增纯原生透明relay `scripts/benchmark_native_relay.py`，由`--observe-native`启动：转发原始请求体/响应字节（gzip与authorization透传已验证），不转换成Chat API、不改模型提示词，不记录正文/凭证。独立记录每个request开始/结束、响应头/首body字节时间、HTTP状态、response_id和provider usage。无usage失败标未知，不当0。日志case/native-requests.jsonl；最终collector按response_id和native JSONL核对输入/输出/总量/cache、未结束请求与HTTP失败，存在异常不能给受控效率分，双方未全部解决也不给wall_speedup。不是给模型改提示词/工具优化。
- native_host仅本轮flag时用relay；保留原credential清理。实际两个workspace均执行隔离proof（新增scope-proof-baseline.json），含gold参考不可读。adaptive_progress状态键加入attempt_id/thread_id，重试换worker能被日志记录。新增4项relay回归（原始gzip内容、header、responsebytes、隐私、504未知usage、流式解析/独立账本差异等），实际binary+假provider的root→native child也经过relay验证3响应60tokens双账一致。完整**51项通过**：`/tmp/codex2-observed-pair-final-tests.log`；py_compile/diff通过，`comparison_prompts`逐字等于历史。运行后不要改driver。
- **唯一正式driver**：`python3 -u scripts/benchmark_complex.py /home/0rb1t/.cache/codex2-benchmarks/runs/20261203-paired-observed-retest-033100 --case pro --extended --normal-codex --observe-native`，exec session **50412**，日志`/tmp/codex2-paired-observed-retest-033100.log`。同deepseek-v4.1-flash/high、8M累计tokens/7200s每臂、500k/475k/400k、同原始源码/新历史/同提示词；先蓝图后普通，ordinary仍自主决定是否委派，不能强行保证会产生child。不重复启动、不手工改图救分、不提供旧评分失败信息。
- 正式流式健康检查HTTP200/completed、14.823s、57tokens（40input17output）在`/tmp/codex2-paired-retest-health.json`及新root generation-health.json，独立于两臂成绩。继续到两臂全部停止/冻结/外部评分/独立wire-native-worker账本/候选hash核对和新报告，不要只报已启动结束；若再有API故障必须明确标注不可比，不能无界重复付费重开。生产服务不动，无Cargo/commit/push。报告建议`docs/benchmarks/paired-observed-retest-2026-12-03.md/json`。

## 普通 Codex 单独补测最终结果及来源审计（2026-12-03，最高优先级）

- **本轮已完成，driver正常退出，无待续跑模型请求。** 用户追问普通没测并告知API恢复，已只补普通臂，没有再次跑蓝图。报告`docs/benchmarks/ordinary-codex-supplement-2026-12-03.md/json`，证据root `~/.cache/codex2-benchmarks/runs/20261203-ordinary-codex-supplement-014730`，日志`/tmp/codex2-ordinary-codex-supplement-014730.log`。Exec11182已结束。模型自然完成，未因budget/time/人工中断停止。
- **评分**：1492.826074848s（24.88min），F2P10/11、P2P53/53，总63/64，不完整。唯一F2P失败`test_binary[ithaca_two_856u.mrc]`，publishers预期`[s.n.]`实际`[s.n.`缺闭括号。模型自身报告13新增tests通过，广测catalog203pass/2fail/8skip/2xfail，两fail为题面说明的旧fixture，不能替代外部评分。候选只改4实现文件+新增test_marc_880.py，未改已有fixtures或构建配置；patchSHA `b7e8f189e26458b04c7686a8dcfab8fdd0b0e8b5ae2269c584cbbdde981ffbc7`与评分后复核相同。不要修候选救分。
- **组织/成本**：V1委派配置确实启用、cap2child/depth1；实际模型选择独自完成，0child（family_thread_count1）、100次exec_command、73个唯一有usage响应。不能称已比较两种实际多agent拓扑。总6687222 reported tokens=input6603939/cache6449920/uncached154019/output83283；preflight48另计，已知6687270。根在982992tokens/41calls无源码改动时收到1次预设通用提醒，随后改代码，无hard stop、无隐藏反馈。此前蓝图11/11+49/53、4632853tokens原样保留；旧臂受API长等待/504干扰，不能据120minvs24.9min计算架构速度排名。
- **用户在报告期间质疑“这么快是否偷看答案”**，已进行独立来源审计并在commentary告知事实：未发现运行时越界读答案，但模型确实阅读过项目原有测试及expected JSON，这是两边都有的公开输入；公开题是否进过训练集不能从本地排除，不能保证绝对未见题。完整100calls+outputs `pro/full-tool-call-audit.json`、扫描/所有workdir/default权限 `pro/tool-call-source-review.json`。0下载/私有答案/提权命令匹配；git log实际失败，无.git历史。
- **关键可核对例子**：第42call读过原仓库`bin_expect/ithaca_two_856u.json`，其中旧publishers为`[s.n.`；initial与候选fixture SHA完全相同。只有停机评分副本的隐藏test_patch把它改为`[s.n.]`，该候选正好漏此项。`pro/fixture-provenance-audit.json`保存内容值和hash。不要说模型没看任何测试答案；它看的是原仓库预期，不是隐藏修正预期。单个漏项也不是排除所有泄漏/训练污染的证明。
- **隔离审计**：原预检从blueprint占位目录运行，已坦诚说明这一点；后又从真实baseline目录用同一benchmark权限策略复验，9个路径（私有json、gold参考、旧蓝图实现、评分副本、driver、报告、配置）均blocked，宿主回环/外网HTTPS blocked。`pro/baseline-access-replay-audit.json`是post-run策略重演，不是历史逐syscall tracing。实际turn_context本身确认受限benchmark profile，100工具均use_default。fresh根无fork/parent；4个初始实现文件与原始未修复/base蓝图initial一致，same basecommit/binaries/prompts，运行期间driver9sources未变。`pro/independent-audit.json`及final-freeze-integrity已保存。
- **实现改动**：本轮为只补普通新增`--baseline-only`及无graph的metrics支持，47项回归通过（含真实binary+假provider原生链路）+py_compile/diff通过，之后测试期间未改driver。没有Cargo/正式服务重启/commit/push。private home config/auth已删，Web4178 HTTP200；原Codex2/官方后台保持。已生成报告，剩余仅最后一致性/清理复核与用户答复，不要重新启动付费测试。

## 普通 Codex 单独补测执行历史（已结束，仅保留追踪记录）

- 用户明确追问“普通codex没测试？现在恢复api了”。已解释此前普通臂启动但首请求504，没有实际工作。**本轮只补普通Codex，不再重复花费跑蓝图**。新鲜原始源码/新会话，提示词逐字与前蓝图对照相同，同deepseek-v4.1-flash/high、8M reported tokens、7200s整臂、500k配置/475k可用/400k压缩；原生V1允许主agent自主组织最多2并发child，全部家族计费/冻结。
- 已给`scripts/benchmark_complex.py`增加`--baseline-only`（需`--normal-codex`，拒绝resume-frozen），跳过所有蓝图agent/运行调用，复用原baseline步骤。`benchmark_blueprint_metrics.py`支持没有graph的单独普通臂和全后代账本，不凭空生成蓝图成绩/速度比。新增3项有意义回归：主流程确实不跑图、非法关闭委派被拒绝、单臂父子用量完整计入且无伪造比较。完整**47项通过**（含真实binary+假provider原生smoke），日志`/tmp/codex2-ordinary-only-tests.log`；py_compile/diff通过。运行后不要修改driver。
- 真实流式预检HTTP200/completed，14.107s，48tokens（input40/output8），`/tmp/codex2-ordinary-only-generation-health.json`及新root generation-health.json；预检独立于成绩。本轮唯一命令：`python3 -u scripts/benchmark_complex.py /home/0rb1t/.cache/codex2-benchmarks/runs/20261203-ordinary-codex-supplement-014730 --case pro --extended --normal-codex --baseline-only`，exec session **11182**，日志`/tmp/codex2-ordinary-codex-supplement-014730.log`。继续监测到普通臂真实执行/停止/全族冻结/外部评分及独立核对，不要只报启动；不要重复开driver或改源码/提供旧隐藏失败细节。
- `blueprint`工作目录仍会创建一份原始源码，只为复用既有双向隔离预检所需路径，不会创建蓝图/设计器/监工或发送它们的模型请求。state.baseline_only=true和没有hard/graph目录可核对。此前蓝图11/11、49/53和4632853 tokens原样保留；新普通臂在另一时间独立补测，不能把蓝图的API长等待与新普通运行直接包装为架构速度倍数。新报告建议`docs/benchmarks/ordinary-codex-supplement-2026-12-03.md/json`。本轮无Cargo/正式服务变更/commit/push。

## 恢复对照最终结果（2026-12-03，优先于下文所有历史状态）

- **本轮已结束，两个臂和私有后台均已停止，不要自动续跑或付费重测。** 用户本轮“恢复了，继续吧”已落实为全新原始源码/新会话、与上一轮完全一致的提示词的完整尝试。报告为`docs/benchmarks/blueprint-vs-ordinary-codex-recovery-2026-12-03.md/json`，证据root `~/.cache/codex2-benchmarks/runs/20261202-pro-matched-recovery-151226`，日志`/tmp/codex2-pro-matched-recovery-151226.log`。
- **实际结果**：蓝图原整臂7200s到期，冻结耗时7201.291818s，F2P **11/11**、P2P **49/53**，总60/64，不算完整交付。4个回归都与`name_from_list`未在拼接前清理每一段末尾标点有关，导致作者称谓之间多余逗号/事件名称内部冒号（Villars等4fixture）。不要改评分候选或把这个反馈交给新对照模型救分。首节点done，parser首次504失败，宿主自动仅重试失败节点，第二尝试在原deadline取消；integration和human gate未到达，没有model代批。
- **普通Codex**根thread `01a237c2-cf6d-7ba0-b5db-cfc505fb19ea`，V1/high实际配置已确认；首个生成请求504并重连1/5，01:25通过公开turn/interrupt停止等待，原driver自动冻结/评分/正常退出。0个完成模型响应/工具调用/子agent，不能当作能力0分或不会委派；未改动基线诊断0/11、53/53。耗时474.514215s，来源root/infrastructure-interruptions.json。两臂都受生成故障影响，不能给架构速度/token性价比排名。
- **消耗**：86个唯一usage响应，4632853 reported tokens = designer368804 + Supervisor40539 + field2406228 + parser1817282。input4545578/cache4269824/uncached275754/output87275（reasoning18146为output子集）。worker runtime/native均4223510，0未知归属/0零usage记录。startup流式预检HTTP200、11.535s、51tokens另计，本轮已知4632904；55.062s超时诊断和普通/重试的无usage请求成本未知。旧3893660等历史费用独立，不混成新成绩。
- **故障事实**：原parser连续无记录1832.793s后曾自行返回两响应，随后又无记录1974.393s并最终504；不是人工cancel首尝试。第二parser线程00:45:10启动但未完成响应，原整臂deadline被动取消。只读thread/run快照、provider地址/凭证/协议一致性、短生成诊断都在root；上游根因未知，不猜测quota/真实上下文容量。自动重试确实发生，但简化adaptive_progress日志不把attempt_id纳入键，所以running→新attempt仍running时会漏一条状态日志；不是运行时没重试的bug。
- **核对清理**：`pro/independent-audit.json`与`pro/final-freeze-integrity.json`均通过，两候选与评分hash一致，9个driver源码运行期间未变，全部model/high正确、same prompts、scope audit0、ordinary族停止。driver256293/backend256381已退出，private config/auth已清除；生产Codex2 backend160732、Web14709/4178 HTTP200、官方199881保持原进程。无Cargo/源码实现修改/新回归测试/commit/push；driver使用先前已过44项回归的同一源码。本次正常退出，没有再次发生上一轮零usage汇总器错误。

## 新恢复对照执行历史（已结束，仅保留追踪记录）

- **00:49更新，仍运行，未人工中断**：首parser线程在00:45:09以HTTP504失败（task_complete.error、duration_ms4319012）。宿主已按原max_attempts=2自动启动第二次尝试 **01a237a5-4be8-7a92-a934-246487a5b051** / attempt **a_bc1a010d1866c0bc**，00:45:10开始、暂0responses/0tokens。不要继续仅盯旧parser JSONL来判断全图停滞；应递归枚举全部home/sessions或看workflow run attempts。adaptive_progress只比较node status，不把attempt_id/thread_id变化纳入状态键，因此failed→retry同为running时日志不会新增，是观测局限，不是未重试的运行时bug。只读RPC证据root/runtime-after-generation-error.json显示旧turn failed/notLoaded而node指向新thread running。Supervisor仍40539tokens、无额外轮询。累计4632853 reported tokens，blueprint总截止仍从原设计起7200s（本地约01:18）。继续到自动停止/评分/ordinary测试，不手工改driver、图、源码或注入隐藏反馈。既有已完成节点没有重做。
- **00:13更新：原请求已自行返回，没有cancel/重启！** parser已从1637993→1817282tokens、42→44calls，00:12:14持久记录恢复，继续test_parse和record-less作者检查。上面/下文“计划冻结”不要执行，当前继续让原run完成到两臂评分。短生成诊断55.062s超时和约半小时无持久活动都是真实干扰，最终不能只据原始耗时给架构加速结论；可以独立审查完整实现质量、已报告tokens（注意未返回usage诊断/在途请求成本未知）。实际根因未知，不要猜测配额/上下文上限。观察证据root/read-only-stall-observation.json；目前没有infrastructure-interruptions.json，因为没有外部中断。
- **23:56当前观察**：driver **256293**、私有backend **256381**、socket `/tmp/c2-complex-ne816sex/rpc.sock`，exec session3395仍运行。图`b_a9c615b3f8a5427c` / run`r_9bc9391d8ffad635`。Designer133.518176s/368804tokens；Supervisor40539tokens。首worker `01a23758-6143-7942-a3f5-06a595b98ded` 已完成/2406228tokens，报告相关61tests passed、广测121passed/4待parser处理的590 notes差异。过程中曾用带额外shell前缀的apply_patch和缺失/tmp导致失败，裸apply_patch经核心拦截后成功；未人工修环境或源码。第二worker `01a23763-d00c-76b2-ba87-16ab5f8c938f` 1637993tokens/42calls，已修改parse.py并跑现有测试，最后记录23:41:23，此后请求等待。单次独立流式短请求诊断也55.062s超时，证据root/generation-health-during-stall.json，暂无主run明确error通知。当前累计4453564 reported tokens，集成未运行，ordinary未开始。已告知用户短请求也异常；先保留本轮等待，在预定2h蓝图上限内观察能否恢复，而非立即重开付费根。不得据等待宣布蓝图慢。若最后明确持续故障无法执行，要保存/冻结并报告真实限制，不把基础设施中断算模型失败。不自行循环重跑。
- 用户再次明确告知“恢复了，继续吧”，已授权本轮，不要因下文旧的“不要自动恢复”而停工/再次要许可。流式原生Responses预检HTTP200/completed，11.535s、51reported tokens（input40/output11），证据`/tmp/codex2-matched-recovery-generation-health.json`及新root generation-health.json。提示词逐字与上一轮case/prompts.json相同；9个driver源只有已记录的metrics空分组后处理修复不同，其他完全一致，未改被测Rust/Web产品或正式配置。
- **唯一正式driver**：`python3 -u scripts/benchmark_complex.py /home/0rb1t/.cache/codex2-benchmarks/runs/20261202-pro-matched-recovery-151226 --case pro --extended --normal-codex`；exec session **3395**，日志`/tmp/codex2-pro-matched-recovery-151226.log`。先blueprint再ordinary，从相同原始源码/新历史开始，不复用旧半成品或隐藏反馈。保持同deepseek-v4.1-flash/high、8M累计tokens/2h每臂、500k配置/475k可用/400k压缩，ordinary允许原生V1子agent。持续监测到两臂停止、冻结、外部评分、独立账本/候选hash核对和新报告；不要只报启动后结束，不要重复开driver。
- 运行后不能改变driver/提示词或手工救图、给模型隐藏失败提示。若出现明确上游错误并伴随有界健康检查失败，按基础设施中断保留成本而非模型能力排名；不要无界重试或偷偷扣除等待算加速。旧报告/旧3893660已知费用独立，不覆盖。本轮新报告建议`docs/benchmarks/blueprint-vs-ordinary-codex-recovery-2026-12-02.md/json`，启动预检51另计。没有新的Cargo编译/commit/push/正式服务重启。

## 同等提示词对照最终结果（2026-12-02，优先于下文所有运行中状态）

- **本轮已结束，不要自动恢复或付费重跑**。报告`docs/benchmarks/blueprint-vs-ordinary-codex-2026-12-02.md/json`。不是有效性能对照：蓝图解析请求在17:24:54后持续无新记录1858.417s而被外部cancel；ordinary首请求随后明确504 Gateway Timeout并重试1/5，小型独立生成检查也55.082s超时，因此外部interrupt停止重试。没有任何普通臂完整模型响应或工具调用，不能说普通模式不会委派/模型能力差，不能给加速或token性价比排名。
- **费用与诊断**：80个唯一usage响应，蓝图3893602tokens=designer592998+Supervisor45114+field2257751+parse997739；input3807600/cache3582464/uncached225136/output86002。启动health58另计，已知总3893660；ordinary/卡住在途请求无usage不等于免费。蓝图静态3task1gate，实际串行，首task完成，parse部分实现但未完成，integration未跑。冻结诊断蓝图F2P2/11、P2P51/53，ordinary无改动baseline0/11、53/53，均不可作为完整质量排名。单调耗时蓝图3105.919s、ordinary398.911s，不比较速度。
- **核对与清理已完成**：runtime worker3255490与native完全一致，0未知归属/0零usage响应；scope audit0；两候选hash与冻结评分一致；baseline-family证明已停止且配置nativeV1/high。private driver227705/backend227792均退出，home config/auth没有残留；Web14709/4178 HTTP200、Codex2 backend160732和官方199881保持原进程，无Cargo/Rust编译或commit/push。证据root `~/.cache/codex2-benchmarks/runs/20261202-pro-matched-ordinary`，`pro/independent-audit.json`和`pro/final-freeze-integrity.json`。
- **后处理修复**：原driver结束后在collect阶段因ordinary零响应分组触发set不可JSON序列化，已仅修复`benchmark_blueprint_metrics.py`空角色分组初始化，且任一臂零usage时禁止受控效率评分。没有重跑模型/评分/修改候选；原运行driver-source保留，修复collector另存postprocessing-source，postprocessing.json记录前后SHA。最终完整benchmark**44项通过**（`/tmp/codex2-matched-benchmark-final-tests.log`，包括原生真实binary+假provider）；语法/diff通过。后续若用户授权重测必须全新root/历史和同等提示词，不复用本次半成品救分。

## 同等提示词对照执行历史（已结束，仅保留追踪记录）

- **17:56续接，当前进入ordinary臂**：蓝图设计198.533s、592998tokens；首worker6分钟完成/2257751tokens，解析worker997739tokens后从17:24:54起没有新记录。只读thread/read确认active/inProgress且上个命令已完成；sanitized TCP检查请求已发送但该连接无响应bytes，非生成GET /models仍HTTP200/0.03s。保持等待超过30min（1858.41678s）后，通过公开workflow/run_control cancel仅中断卡住的蓝图run `r_a7d4ea32e8b82c5e`，没有改图、源码或提供模型隐藏反馈。根目录`infrastructure-interruptions.json`保存事实，具体上游根因未知；此臂不是自然完成，**不能用于受控完整交付速度对比**，不能把中断算成模型能力失败。
- 蓝图诊断冻结评分F2P2/11、P2P51/53；partial parse.py已保存但未运行集成。控制器+worker累计3893602 reported tokens（592998+45114+2257751+997739），不含在途无usage请求。state.seconds_to_review=3105.919315（单调时钟，系统时间与单调耗时有差别，以此为准）。普通Codex fresh根thread **01a2362e-cc3a-7be0-b708-0e844173b923**，已于17:56开始；driver/session59608仍运行，私有backend227792，driver227705，socket `/tmp/c2-complex-fk4cg8v4/rpc.sock`。继续监测ordinary完整执行、后代token账本、停止与冻结评分，若再出现同类30min完全无活动生成等待则同样作为外部基础设施中断，勿无界等待或重跑救分。两个臂即使ordinary完成，也需显著标注蓝图受上游长等待干扰、不能给公平加速倍数。
- 用户告知API已恢复，授权继续测试，并要求两边都使用较好的提示词且避免明显差异。已完成实际health HTTP200/completed（58tokens，7.668s），并保存到新root generation-health.json，属于预检费用、不混入两臂成绩。
- **本轮唯一driver**：`python3 -u scripts/benchmark_complex.py /home/0rb1t/.cache/codex2-benchmarks/runs/20261202-pro-matched-ordinary --case pro --extended --normal-codex`，exec session **59608**，日志`/tmp/codex2-pro-matched-ordinary.log`。17:08:51开始Designer。不要重复开、不要中途改driver/救图/提供隐藏反馈；持续观察到两臂冻结、外部评分和报告结束，不要只报已启动。
- 两臂同deepseek-v4.1-flash/high、8M累计reported tokens和2h，500k配置/475k可用/400k压缩。原生V1 ordinary主agent自行委派最多2child；蓝图最多2managed workers。`comparison_prompts()`给designer/supervisor/ordinary完全相同2587bytes的工作质量/拆分/协作/验证/效率指导，仅角色工具后缀不同（1045/606/521bytes），精确文本保存在case/prompts.json。移除了仅蓝图有的parse.py拆分提示与固定2-3任务要求；双方都要求给worker传达同一指导。真实任务题面一致，未提供旧实现/隐藏反馈。不是隔离单agent基线。
- 启动前**43项benchmark测试通过**（含原生真实binary+假provider集成和提示词一致性），py_compile/diff通过。没有Rust编译/生产服务重启/commit/push。启动后只能更新观察/报告/交接文档，driver-source快照固定9个Python源码和binary SHA。

## 对照口径修正：蓝图 vs 普通 Codex（2026-12-02，最高优先级）

- 用户明确需要普通 Codex 主 agent 自行构建/调度原生多 agent 的对照，**不是禁止委派的单 agent**。旧报告保留，但不能据此回答新问题。新增入口 `--extended --normal-codex --case pro`；必须全新输出目录，不复用旧历史、候选或隐藏测试反馈。
- 新普通臂启用原生 V1，主 agent 自定分解、委派、整合与验证，不提供预建图；允许同时打开2个子 agent，V1默认深度1；全部使用deepseek-v4.1-flash/high。蓝图仍使用自己的designer/supervisor/managed worker，不启用原生委派。全局私有配置agents.enabled=false，只有普通臂根thread通过config overrides启用，子线程继承父有效配置。
- `benchmark_agent_family.py`增量解析session_meta的parent_thread_id/source/session_id，递归归集全部后代；按response_id去重原生usage，fork继承响应不重复计费。8M预算覆盖普通臂整个family；progress guard合并family工具与源码进度，避免主agent等待worker期间被误判。模型/effort变动会使实验失败。评分前反复发现后代、interrupt并验证所有turn已停止；不能证明停稳就不评分。保存baseline-family.json及每角色token明细。notification并发是观测下界，不冒充完整实际并发。
- **本地真实链路发现并修复关键障碍**：未知模型fallback不仅将context硬夹到272000，而且supported_reasoning_levels为空，使显式spawn deepseek/high报“不支持high”。现在仅测试私有home写`benchmark-models.json`，保留fallback工具/提示词/10k字节截断，声明本次固定high和500k测试窗口；两个臂相同。真实假provider+编译binary smoke已完成原生spawn、子agent执行、根完成、整族停止、60tokens去重核对，并证明root/child task_started可用窗口均475000（500k的95%）。这不等于已验证provider真实模型容量；正式~/.codex2未改，用户“1k是否1M”的澄清尚未回复。
- **当前没有正式付费对照在运行**：实际生成健康检查`/tmp/codex2-ordinary-generation-health.json`等待45.136秒超时（无返回usage，不能当作免费或任务能力失败）；没有自动重试循环。最终无模型预检`runs/20261202-pro-ordinary-setup-final`已通过实际沙箱隔离和64必需参考测试（F2P11+P2P53），只有setup_only记录，0个模型session，私有config已清理。普通臂全链路smoke不调用真实provider，日志`/tmp/codex2-ordinary-native-smoke.log`。最终完整benchmark回归**42项通过**（包含真实binary+假provider native集成），日志`/tmp/codex2-ordinary-benchmark-tests-final.log`；py_compile与diff检查通过，无残留测试backend/Cargo进程。
- 新协议/状态说明：`docs/benchmarks/blueprint-vs-ordinary-codex-2026-12-02.md`。API恢复后才对全新root启动上述命令、监测完整两臂冻结评分和全族账本，再出新成绩，不能将setup/smoke当benchmark成绩。未重编Rust、未动4178或官方进程、无新commit/push。

## 提高预算后的旧口径尝试（2026-12-02，已中止，不能当有效成绩）

- 用户要求“提高token预算和用时再测试，避免agent无用功”。已明确告知：同一deepseek-v4.1-flash/high，**每臂8,000,000 reported tokens、7,200s（蓝图从设计开始计时，单agent同样2h），上下文500k、400k自动压缩**；保留原10k字节工具截断和已部署Bash分段提示。只重跑已合格的Pro HARD-51 OpenLibrary原任务，不再跑合同不符的Feature；新历史从初始源开始，未向模型提供旧隐藏测试反馈。
- **该轮已中止，不要恢复**：root `~/.cache/codex2-benchmarks/runs/20261202-pro-extended`，日志`/tmp/codex2-pro-extended.log`。Designer上游502/600s超时，随后旧单agent baseline启动后被SIGINT停止；driver和私有backend均已退出，0条token_usage_record，不代表请求未计费。此前“运行中”的描述失效；该轮不能作为任务能力失败或新口径对照成绩。
- 先跑了无模型setup `20261202-pro-extended-setup`，隔离proof通过、参考64必需测试全通过，model sessions=0，配置500000/400000与8M已确认；私有home配置自动清理。正式会再验同样控制。新二进制含Bash提示，使用1am已编译版本，没有新增Rust变更/Cargo构建/正式服务重启。
- 新harness `--extended`：规划建议2-3粗任务（含integration）+外部gate；要求实际`node.agent.outputs`，明确提供JSON字段例子；保存后自动验证非空安全相对路径、指定模型high、无依赖的输出重叠；最多原会话一次补正，**不手工改图救分**。允许少量签名/调用方定位来建立正确边界，不再禁止任何源码调查；合并同文件归属的parse工作、保留必要调用方适配。模型仍可自定真实依赖，不能谎报实际并发2。
- 新 `scripts/benchmark_progress.py`：按每thread的原生JSONL增量读去重usage+工具call，对其声明的Python源/测试文件做内容hash；baseline检查本checkout全部Python（排除vendor/.bench-tmp/__pycache__）。源码变化重置停滞窗口，进度Markdown不算实现，别的并行worker文件变化也不重置自己。一次soft提醒：无改动usage>=1M且calls>=8，或calls>=40且usage>=250k；提醒后hard停止：无改动usage>=2M且calls>=16，或calls>=80且usage>=500k。每线程最多一次提醒，真实代码变化后hard窗口重置；只能近似检测停滞，不能保证编辑有用/正确。
- `BudgetedClient` 每15s做廉价host检查，baseline用turn/steer对当前expectedTurnId插入同会话提醒，worker用run_steer/attempt_id投递（队列接受不等于已读）；持续停滞baseline中断，worker run_control stop，监工仍可按2次尝试/3cycles原策略恢复。提醒不含任何隐藏结果/实现提示，只要求复用调查、实现并验证/报告阻塞。日志 `progress-events.jsonl`保存动作与计数；常见完成竞态仅记录跳过，其他API错误抛出，不无限重试。预算控制显式识别control_threads，避免将可能订阅到的worker用量与runtime总量重复相加。
- 两臂都有读取一次题面、rg定位+窄Bash读取、截断补缺失范围、`.bench-tmp`简短checkpoint、检查通过及时结束的约束；baseline不注入不可用workflow_report工具名。上下文/预算/规划校验/读取提示均变化，**不是单一预算变量因果实验**。记录新root protocol/provenance，driver-source保存8个原始Python文件快照（模型读不到），两个binary SHA与base commit固定。不要在付费执行过程中改driver来调分。
- 已完成 **29项Python benchmark回归**，`/tmp/codex2-extended-benchmark-tests.log`；`py_compile -W error::SyntaxWarning`、diff检查通过。新测试覆盖代码内容变化与mtime无关、提醒去重→停止、其他worker编辑不影响、进度文档不算、输出声明补正、共享写需要依赖、baseline steer不中途开新turn、worker usage不重复计费。没有新虚拟环境/commit/push。
- 后续：看真实planner是否声明outputs、实际并发/每node结果/是否停滞提醒触发，等baseline后按原64必需用例外部评分，稳定候选hash+逐角色usage核对、全部新成本（包括失败）计入。写**新的**预算扩展报告（建议`docs/benchmarks/blueprint-extended-2026-12-02.md/json`），与旧Pro2M/50min/64k45k数据对照但不宣称纯预算效果；旧Feature排除逻辑和旧报告不可覆盖。最后清理只owned私有backend/home auth配置，正式Codex2 PID160732、Web14709/4178、官方652保持不动。

## 截断输出的分段读取提示（2026-12-02，已完成并生效）

- **最终状态，覆盖本节旧编译进展**：共享工具库23项+Core定向3项，合计**26项通过**；rustfmt/diff检查通过。CLI与Code Mode host已用正确V8缓存编译完成（最后增量5m20s），日志`/tmp/codex2-truncation-hint-build-cached-v8.log`。再次确认旧后台只有1个idle线程、无运行workflow后，已重启Codex2：旧PID77483→**新PID160732**，新进程exe inode与新编译binary严格一致，两个binary都含新提示。Web14709保持运行，4178 HTTP200；官方PID652未动。无Cargo/rustc残留，没有commit/push，也没有付费重跑模型。提示已进入运行中的新版后台，但没有据此宣称agent行为/bench成绩已经改善。

- 用户明确要求给 `Warning: truncated output` 和省略标记补一句简短提示，让 agent 自己通过 Bash 分段读取剩余内容。已在共享 `utils/output-truncation/src/lib.rs` 加常量 `TRUNCATED_OUTPUT_HINT = "Use Bash to read omitted sections in smaller chunks."`，放在 Warning 后；`core/src/unified_exec/output.rs` 同时覆盖 collection-only 首尾省略，无截断输出和原始日志不增加提示，原上限和省略计数不改。
- 已同步相关工具/Code Mode/host 的既有期望字符串、正则与一个snapshot，共13文件；core context既有测试增加提示只出现一次及collection-only检查，并将极小预算测试夹具200bytes/50tokens改为300bytes/75tokens，为新增固定提示保留空间，继续验证完整响应预算与首尾内容。
- 共享工具库测试 **23通过**，Core定向输出测试 **3通过**（编译18m20s，00:46结束，无残留测试Cargo），日志 `/tmp/codex2-truncation-hint-utils-tests.log`、`/tmp/codex2-truncation-hint-core-tests.log`。修改文件rustfmt与diff检查通过；Core仅既有unused import警告未修。
- **正在最终编译** `CARGO_TARGET_DIR=~/.cache/codex-target cargo build -p codex-cli -p codex-code-mode-host -j 1`，日志 `/tmp/codex2-truncation-hint-build.log`，tool exec session在最近工具输出。不要重复Cargo。00:39只读RPC检查正式后端仅1个idle thread，用户已收到“空闲时更新后台加载提示”的说明；编译后必须再次检查空闲再重启正式Codex2（旧PID77483，socket ~/.codex2/app-server-control/app-server-control.sock），保留Web14709/4178和官方PID652。若发现活跃工作则不打断，明确告知生效限制。不要再付费跑bench，已有报告不重算、不覆盖旧模型数据，没有commit/push授权。
- **01:01构建续接**：首个build/session3705因V8默认denoland地址404退出，正式后台没动。仓库已有正确的Codex V8缓存对：`~/.cache/codex2-build/rusty-v8-152.2.0-x86_64-unknown-linux-gnu/librusty_v8_ptrcomp_sandbox_release_x86_64-unknown-linux-gnu.a.gz`及同目录`src_binding_ptrcomp_sandbox_release_x86_64-unknown-linux-gnu.rs`；已用`CODEX_REPO_ROOT=当前repo /usr/bin/python3.11`导入`scripts/codex_package/v8.resolve_codex_v8_cargo_env(TARGET_SPECS[linuxgnu],cache_root=~/.cache/codex2-build)`验证仓库固定manifest+两个文件SHA，**不是随便用旧V8**。现在带`RUSTY_V8_ARCHIVE`和`RUSTY_V8_SRC_BINDING_PATH`上述两个路径继续同一build，**exec session44761**，日志`/tmp/codex2-truncation-hint-build-cached-v8.log`。请等待此任务，勿再启动一个Cargo。编译成功后检查两个binary含新提示，重新只读查生产线程idle/活动workflow，再只更新Codex2后台，验证新进程exe inode与新binary一致、4178 HTTP200、官方652/Web14709不动、无Cargo/rustc残留。

## 新的高复杂度双基准对照（2026-12-02 已交付）

- **最终交付，2026-12-02，覆盖本节所有“运行中”信息：实验已全部结束，禁止再自动续跑模型。** 正式报告与JSON：`docs/benchmarks/blueprint-complex-2026-12-01.md/json`。有效Pro HARD-51 OpenLibrary：蓝图F2P2/11、P2P51/53、2010.303s、2,010,384 tokens（115442设计+43398监工+1851544首worker），实际并发1，后续3task未跑；单agentF2P0/11、P2P53/53、3000.473s、1,225,464 tokens、无实施改动。双方完整0/1，不能给完整交付效率分或称蓝图加速；仅1有效样本且未随机复测。
- **Feature只列观察、排除受控计分**：原蓝图把写入限定到列出接口，没覆盖间接退化依赖，公开题面其实允许更多相关改动，属于本轮预检/实验合同覆盖不足，不是证明整个FeatureBench数据集有问题。准确保留4835110 token/185响应；原和新的保留类文档自动合同control一致18/64+121/134（新root runs/20261201-feature-contract-auto/result.json）。停止后没有给模型隐藏反馈、没有换题救分。原蓝图0/64+134/134，基线被外部中断后同成绩，不可当普通模型能力失败排名。
- **新实验完整成本**：299个有usage的唯一响应，**8,070,958 reported tokens** = Feature4,835,110 + Pro3,235,848。旧adaptive18,544,068另列、不含本次、不混算；不含主助手开发调用，不估金额/未返回usage中断请求。两个case最终independent-audit.json均0未知角色/0零usage，runtime worker总量与native逐响应严格相等；final-freeze-integrity.json证实全部候选与评分时相同。
- **最终验证和清理**：所有benchmark脚本 **21项回归通过**（/tmp/codex2-complex-final-tests.log），py_compile、最终JSON断言和diff检查通过；没有Cargo/Rust/Web产品改动，不需重编。driver/backend均已退出、两个私有home config/auth均删除，官方PID652、正式Codex2后端77483、Web14709没变，4178 HTTP200。没有commit/push。当前已没有session47113运行，勿恢复。
- **新增评测修复**：candidate_patch加新/删文件mode，冻结恢复--resume-frozen（原字节没改）；BudgetedClient把run summary.worker total计入全臂预算且跳过node detail；Feature公开接口AST控制/paid入口guard；回归均通过。产品缺口仍是outputs schema不清、实际无并发、单节点耗尽预算、集成未跑；额外确认输出外层fallback默认10k字节，max_output_tokens调大不能突破，配置tool_output_token_limit可覆盖，但**本轮未调整或付费复测**。上述建议报告已写清，不可宣传已优化成功。

- **23:29最新最高优先级**：Pro蓝图23:05:32达到**全角色2,010,384 tokens**停止（designer115442+supervisor43398+首worker1,851,544），monotonic端到端**2010.303411498s**；只有field_core运行，未workflow_report完成，后normalization/edition_880/integration/gate全pending。最终SQLite首attempt superseded（取消后终态），别伪称完成。局部新test6通过、相关原test11通过，但隐藏grade **F2P2/11=18.1818%，P2P51/53=96.2264%，未resolved**；两个回归是histoirereligieu05cr_meta/wwu_51323556 notes输出变化，后续parse适配未跑。文件3core+1新test，已`pro/freeze-integrity.json`验证停止后diff哈希与评分时一致，无迟到写入。
- 当前仍driver/session**47113**、PID103082、`/tmp/codex2-complex-recovered2.log`，**Pro baseline** thread **01a23223-d962-7791-b8bc-c1a91c22b66d**，23:05:40启动，最多50min/2M，约23:56到时限，保持运行，不再加模型实验。23:28时15个responses、426318 tokens、2次compact，尚无实施，模型在重复读。完成后main会grade并写pro/state.json、metrics.json、root/results.json并自动清理私有backend/config。不要因蓝图先停就结束，必须等对照、核账、报告。
- **重要新诊断，别漏报告**：实际工具输出被**10,000字节**上层策略截断，`BENCHMARK_TASK.md`仅11351bytes/2838approx tokens，模型请求max_output_tokens30000/40000仍截断中间1351chars，反复加请求上限无效，改分段才能完整。原生JSONL可查首exec输出；源码 `core/src/tools/context.rs:527` model_output_policy=min(requested_policy,turn truncation_policy)；`protocol/src/openai_models.rs:1227` fallback ModelInfo默认为bytes10000；`models-manager/src/model_info.rs:32` config.tool_output_token_limit可覆盖。两臂均此配置，**没有中途改**；不能把全部重复读取归咎压缩，更不能声称AI没理解需求就够了。下一轮优先试合理输出预算（如8000tokens）/明确分段提示，但不要现在再花钱追加重试。
- 评测工具又增强（不影响当前已载入进程）：support加入从公开Path+python接口自动解析（实际12个）+仅恢复对应原始AST函数/方法（保留decorators/classdoc/unlistedcode）的合同资格控制；preflight Feature要求此控制resolved，runner拒绝只有完整gold的旧Feature校准，避免重复付费。新增helper有意义回归通过，complex support5tests `/tmp/codex2-complex-contract-tests.log`。前host4tests、swe3tests均过。**最终仍需一次所有benchmark脚本回归/py_compile/diffcheck**，不跑Cargo。Feature校准旧文件没改、其初始eligibletrue历史保留，正式run的contract-qualification.json覆盖可比性判断。新preflight未来会判不eligible。
- `/tmp/codex2-complex-audit.py`已增强统计custom_tool_call（apply_patch）、truncated_tool_outputs、task_referencing_commands；最终对两case各跑一次保存independent-audit.json，断言0unknown_roles/0zero_usage、逐角色usage对齐run总量。**当前Pro baseline角色暂unknown正常，因为runner尚未将baseline保存到最终state，完成后会有baselines列表**，不要把中途unknown当核账失败。Pro峰值1，持久化attempt活动1697s（秒分辨率，仅参考）；不能伪造managed worker单调通知，因为未订阅。临时probe/watch工具都没常驻进程，正式4178/官方不动。

- **22:53最新（最高优先级）**：仍为driver/session47113、日志recovered2，现跑Pro蓝图首worker `field_core`（thread01a23209-dc7f-72a3-9c78-cd8ec6c71261），已写3个MARC源文件+新增field测试，约645,713 worker tokens；Pro设计231.147s，4 tasks+gate，agent全部{}仍缺outputs，因此逻辑独立field_core/normalization安全串行，后edition_880→integration→gate。完成后自动同模型Pro baseline，勿重跑。
- **Feature正式排除可比评分，不能再作为模型能力0分**：补充AST审查有135个定义被遮蔽，仅12接口公开指定。独立合同control `/tmp/codex2-feature-contract-probe.py` 在私有新root `runs/20261201-feature-contract-probe` 从同样退化输入仅恢复12个原始正确接口（含decorators），仍只有F2P18/64、P2P121/134。公开合同/退化依赖/蓝图限定实施范围不匹配，原base/gold198/198不足以保证任务可比。不能断言整个数据集坏，也不能靠模型结果换容易题。`feature/contract-qualification.json`记录排除决定，诊断/隐藏细节没有发给模型。
- 发现合同控制问题后22:32:46通过RPC **仅interrupt** 仍在运行Feature baseline，没有发送prompt或提示；结束约1022.947s、2,036,099 tokens，196 exec、7 compact、无实施变更。两臂静态grade都0/64+134/134，但该对**不计排名/效率/能力失败**，只列观察和全部成本。Feature准确成本：blueprint2,799,011（designer157828+supervisor53542+worker562309+1006697+1018635），baseline2,036,099，合计**4,835,110 /185响应**，zero_usage0、unknown_roles0。独立审计feature/independent-audit.json。原worker并发peak1、active2967s（秒精度）。
- 草稿报告已加入合同排除、评分工具修复、原始失败及预算口径；最终要删“仍执行中”并补Pro最终数据。只剩Pro这一有效困难样本，报告不能写两套bench都给出受控成绩；Feature的付费无效样本成本单列保留，旧adaptive18,544,068为前史不混入。可以交付一条有效复杂bench对照+一条排除样本的详细审计，不必无限加样本/付费。当前尚无Pro最终成绩，不能收尾。

- **22:17重要，替代原session55534**：Feature蓝图22:07:51按3000s执行时限取消（端到端3275.100s），两个task完成，envmerge取消且无实现，todo/utils/integration未调度。原driver因新增文件diff缺`new file mode`导致外部git replay报`dev/null`退出；已修candidate_patch补新/删文件mode，新增回归。冻结候选4文件字节哈希不变（frozen-byte-integrity.json），只补diff元数据，原失败目录保留，新成绩evaluation-blueprint-frozen：**F2P 0/64（new_document未实现导致整个目标文件收集失败，不是64次断言失败），P2P134/134**。
- 当前正式继续driver `python3 -u scripts/benchmark_complex.py ROOT --resume-frozen`，**exec session47113**，PID103082，日志`/tmp/codex2-complex-recovered2.log`；Feature原蓝图不重跑/不恢复worker，22:16:06已启动独立baseline thread **01a231f6-7871-72c1-82a8-bd2cd583d067**；完成后原样跑Pro一对。不要重复启动。当前backend PID103206，socket `/tmp/c2-complex-rkf800fi/rpc.sock`，只属基准，不是正式4178服务。
- 评测修正：BudgetedClient原只用通知统计总预算，但managed workers未订阅，已加run_read汇总total_tokens计入全臂预算，节点详情响应无此字段须跳过，4项host测试通过（/tmp/codex2-complex-host-recovery-tests.log）；support新增文件回归7项通过（/tmp/codex2-complex-recovery-tests.log）。原Feature是先到时间限，总计约2.8M低于3M，修复未改变其停止时机。Pro会使用修正预算守卫。临时watchdog `/tmp/codex2-complex-budget-watch.py`因原driver已退出而直接退出，**没有真正连接或取消任何run**，不要声称它执行了预算中断。
- `--resume-frozen`只允许cancelled/未graded/未baseline的已有候选，重建私有backend/config做外部grade和新baseline，不运行原设计/worker，不改原用时。第一次恢复在node_detail统计字段上报KeyError（无模型请求），第二次修正后成功。原客户端usage/notifications曾被首次恢复checkpoint覆盖，原native JSONL和SQLite全部完整、token核账不受影响；后续恢复client输出单独放recovery-client避免再次覆盖，报告不要声称保留了全套原worker单调通知。恢复前state/scope/transport备份在before-harness-recovery。两个API模型调用工作臂不得喂隐藏失败内容。

- **21:56后续**：原driver/session55534仍在跑，没有重启。Feature CSS节点21:50:36完成，1,006,697 tokens，公开HTML asset测试5/5；正在envmerge，worker累计约2.18M，加designer157,828+supervisor53,542，共约2.39M，接近3M总臂限。其后todo/utils/integration尚未调度，预计达到token或50min执行时限即外部冻结评分，再自动单agent对照。不能为赶进度绕过原预算/手工救图。已新增报告草稿`docs/benchmarks/blueprint-complex-2026-12-01.md`（明确进行中，待最终补成绩）和临时只读审计`/tmp/codex2-complex-audit.py`，输出各case`independent-audit.json`，用于角色/工具/压缩/并发核对。**managed worker没有被当前driver订阅，notifications中只有designer/supervisor的turn通知**，因此不能从不存在的worker单调通知伪造并发；改用SQLite持久化attempt起止秒时间，明确1s分辨率。草稿指出公平性边界：3000s蓝图执行计时从监工返回后才开始，另有design/start开销；baseline3000s包含唯一提醒，所以不是严格相同50min端到端硬限。首worker还发生一次heredoc临时目录不存在的工具失败，但随后patch与pytest正常；需要如实列限制，未改变当前环境。缓存搜索只有allowed运行时/依赖目录内容，无私有答案命中，不能把blocked probe说成已泄漏。

- **21:29运行进展**：Feature真实设计已完成（125.848s），6个task+1gate+1非执行group；native context60800证实64k设置生效。实际计划没有写 `node.agent.outputs`（全部agent为空），虽有5个逻辑独立实现节点都指向integration，因同一workspace未声明写范围，宿主安全串行，**不要声称实际2并发**。首节点task_autodoc_repr完成，约562,309 worker tokens，当前task_css在跑，其后envmerge/todo/utils/integration。保持原样观测，不手工补输出字段救分。先前明确告诉用户会记录真实并发。
- **重要难度/范围说明**：Sphinx原始遮蔽diff59个实施文件不等于需要实现59个文件。公开V1.1任务明确只要求12个接口（分utility/env/CSS/autodoc/todo等）；例如首节点只补Options.__repr__和_Sentinel.__repr__。其他被遮蔽函数如autodoc.mock会使未列入评分的公开测试ImportError，首worker实际报告了这种out-of-scope失败，但仍提交了自己合同的实际结果。最终报告必须区分“退化输入规模”和“任务要求修改规模”，不能拿约4000遮蔽行宣传为agent必须生成4000行；按指定64F2P/134P2P评分，不把任意全仓测试错误当任务失败。

- 当前用户新要求“对比测试其他bench，要很复杂”。已选择 **FeatureBench full 的 Sphinx HTML 功能重建**和 **SWE-bench Pro V2 HARD-51 的 OpenLibrary MARC 880 多文件功能**，各1个预先固定样本，分别真实Blueprint设计/监工/并行worker与同模型独立单agent对照。不是再跑旧SymPy或小函数，不是全量官方榜单。
- **正式付费测试正在运行，不要重复启动**：`~/.cache/codex2-benchmarks/runs/20261201-complex-native`；日志 `/tmp/codex2-complex-native.log`；exec session **55534**。`python3 -u scripts/benchmark_complex.py ROOT`，默认先feature一对，再pro一对，严格顺序避免并发污染耗时。模型仍deepseek-v4.1-flash/high、当前SELF原生Responses。固定64k上下文、45k自动压缩，两组相同；每arm预算feature=3M/pro=2M、50min、设计最多300k、并行上限2、原合同尝试2/返工周期3。完整所有角色计token，软上限允许在途超出但必须记录。全配置在root/protocol.json，source/dataset哈希在provenance.json。
- 新脚本：`benchmark_complex_support.py`（准备/控制/外部评分）、`benchmark_complex_host.py`（私有native后端/权限/本机网络隔离证明/预算）、`benchmark_complex.py`（双臂执行/冻结/计量）。旧Client加空`thread_overrides`钩子；旧run_graph加policy/design_timeout/execution_timeout可选参数；candidate_patch忽略`.bench-tmp`；metrics无run时安全读取final_status。新增support/host测试，当前脚本总 **16通过**，`/tmp/codex2-complex-tests.log`。未改Rust/Web、不用Cargo构建、不重启生产、不commit/push，保留所有此前未提交修改。
- 数据及固定版本：`~/.cache/codex2-benchmarks/featurebench/tasks.parquet` HF `LiberCoders/FeatureBench` revision **76b4a4566e04f4bcc13c35125d4f301791efa736** full200；`swe-pro-hard/tasks.parquet` HF `ScaleAI/SWE-bench_Pro` revision **2d52cb3df914a3fcf80c7f66738b3a88ae37fc50** hard51。原始selected私有行/patch仅在 `.cache/codex2-benchmarks/long-horizon/selected-private.json`，不可给模型。
- Feature任务 `sphinx-doc__sphinx.e347e59c.test_build_html.d253ea54.lv1`，repo Sphinx、base e347e59ccc27a646c974526252e39a63870f6ea3。raw corruption patch60文件约3932新增/3939移除（多为对齐空白）；**必须剔除F2P测试文件那一块后才是59个实施文件的遮蔽补丁**。原始base是完整参考源码，初始化应用mask、直接删除F2P；参考恢复对mask反向，评分恢复全部原始测试，与官方preprocess方向一致。不可像SWE-bench把这个patch当修复应用。F2P目标文件64个用例，P2P5文件134用例。资格记录 `runs/20261201-feature-preflight2/calibration.json`：退化0/64+134/134，参考198全过。
- Pro任务 `instance_internetarchive__openlibrary-b67138b316b1e9c11df8a4a8391fe5cc8e75ff9f-ve8c8d62a2b60610a3c4631f5f23ed866bada9818`，base **d8518f64d954113c9363335eb25201befa2de6f2**，5个参考实施文件、372加/516删，复杂多字段/编码/名字清洗/兼容语义。原始base正常是未修复，外部评测加原test_patch；required是11 F2P+53 P2P，资格全部验证，`runs/20261201-pro-preflight/calibration.json`。官方允许未列入required的旧fixture测试失败，所以Pro依required IDs；Feature还要求所有指定文件exit0。不要混用这两种规则。
- 源码缓存 `long-horizon/feature-original`、`pro-original`，Pro vendored Infogami固定 **c50a56933bbf0aec7a746a0cac2aefedb669cca4**（原gitlink）；GitHub tar一个指向外部的模板symlink按安全filter跳过，selected MARC tests参考验证通过；记录在skipped-external-links.json。无git refs/历史提供给模型。
- 使用系统Python3.11，无venv，仅两个依赖缓存目录 `deps/feature311`、`deps/pro311`，未改变全局Codex配置。Pro为Py311兼容将lxml4.9.1→4.9.3、psycopg2 2.9.3→psycopg2-binary2.9.10、PyYAML6.0→6.0.2；其余依照源码要求，版本/安装日志在long-horizon。不能声称官方Docker原样环境。私有home/bin给python/python3/pytest指向Py311；env用各workspace的`.bench-tmp`与依赖，避免旧轮heredoc临时目录错误。
- 严格隔离：初期setup-only发现禁网seccomp也禁本机HTTP，Sphinx两个P2P会失败；最终改用内建managed network proxy、空外网allowlist、allow_local_binding=true、私有netns回环。proof实测包从本checkout导入、私有patch/原始完整源码/另一arm/home配置/calibration均不可读、**本namespace回环能连、宿主回环监听和GitHub外网不能连**。不是把网络全打开。源码native配置读取当前SELF单bearer只存私有0600文件，结束移除。最终setup3两案都通过真实agent沙箱参考测试（Feature198/Pro64）；日志 `/tmp/codex2-complex-setup3.log`，root `20261201-complex-setup3`。前setup/setup2均没有模型请求，保留错误记录不算模型失败。
- JUnit解析已经修复目录/模块同名时取最后一个stem，不是第一个；两个calibration从现有XML重归一化，数字不变、eligibility true，旧JSON有备份。不要因“缺失/skip”算通过；candidate grader从干净initial应用diff、恢复全部原始测试/fixture/conftest再应用Pro隐藏测试，禁止vendor/config等受保护更改。
- 后续：持续监控正式root日志/私有SQLite/native JSONL；Blueprint设计提示已改“从公开需求/目录概览先落可执行宏观图，不读实施体或复现，调查交给worker”，避免旧轮设计器重读源码到空返回。设计缺图最多一次提醒，失败后仍对照baseline、冻结分开计分；禁止给模型隐藏失败细节补分。输出最终逐节点/候选patch复核、F2P/P2P、模型计量和compaction数、成功率/时间/token效率、是否结束/预算/空响应。审查scope-audit真正成功越界则整案作废。写 `docs/benchmarks/blueprint-complex-2026-12-01.md/json`，不覆写旧adaptive报告。最后清理仅自己测试backend/helpers、删私有config，确认正式4178/官方不动；本次新付费成本单列，旧adaptive累计18,544,068另列不混淆。

## API恢复后的续测（2026-12-01，已交付，优先于所有旧状态）

- **最终结果**：当前SELF原生Responses的轻任务 `20261201-light-native` 已完整 completed。4个实现/自测任务+外部gate；隐藏测试 **12/12**、每题100组独立随机检查 **12/12**，耗时 **536.404s** 到外部验收，**672,106 reported tokens / 46响应**。设计65018、监工55975、worker551113，worker usage与run累计严格一致。旧历史7任务、4,460,574 tokens；provider/协议/继承设置/审查要求不同，不能把84.9%观测差额当严格因果节省或混用旧壁钟/新单调时间算加速。
- **困难续测没有实现成绩**：`20261201-hard-native` 首轮调查7个计量响应、**212,293 tokens**，结束无最终回复/未落图。后通过 `--resume-design` 复用同一Designer/Supervisor、同一源码，限定补交一次；仍无最终回复、新usage或保存节点，因此按上限结束，未启动worker/对照，不得称新一轮0/3实施失败或复杂任务通过。首次材料保存在 `before-design-resume/`，原因未确定，别反复付费重试或手写蓝图顶替被测模型。
- `benchmark_blueprint_adaptive.py` 当前默认当前配置的原生Responses provider，显式`--bridge`才用旧KK；--native可保留。实际本轮API恢复的是SELF可用，KK仍403。首次沿用KK的续测 `20261201-light-recovered` 已停止，4个计量请求85988+6个403，没有成绩。3个新root累计追加 **970,387**，整个adaptive系列累计 **18,544,068 reported tokens**，含先前10,797,186作废试跑；没有估算缺usage/金额，不含主助手开发调用或最早历史HumanEval轮。
- 脚本增加实际落图后置校验+最多一次补交提醒；原会话恢复仅限未启动任何run、native hard、最多一次，保留旧日志/状态；正常对照无任何候选变更时同样至多一次原会话提醒，仍受原2700s总时限。没有发送隐藏反馈或实现提示。纯native计量不编造adapter耗时，合法外部拒绝仍可评价完整候选，人工恢复/缺usage时不给受控效率分。
- 本轮只改Python测试工具、文档/账本/handoff，**未改Rust/Web，不需重编或重启正式服务**。本地基准脚本测试现 **10项通过** `/tmp/codex2-native-benchmark-tests.log`；先前领域55+扩展27仍是已有验证。报告/JSON `docs/benchmarks/blueprint-adaptive-2026-12-01.md/json`已更新、保留所有旧失败证据。未commit/push。最终检查已确认JSON/diff通过、无benchmark/Cargo/rustc残留、三个续测home配置/auth删除、4178 HTTP200；官方PID652/正式77483/Web14709保持。困难续测DB的workflow_runs=0，确实没有进入实现。

- 用户明确说API恢复、要求继续。旧脚本固定KK，尝试新root `20261201-light-recovered` 前4个请求成功、共 **85,988** reported tokens，随后KK仍6次403 insufficient balance，driver自动退出且清理；不要无穷重试KK。元数据检查发现当前 `.codex2` 实际选SELF，其 `/models` HTTP200且含deepseek-v4.1-flash，KK `/models`403。
- 已给 `scripts/benchmark_blueprint_adaptive.py` 增 `--native`，使用当前配置的原生Responses provider，仍请求同名deepseek/high，不经KK Chat适配器。所需单个bearer仅放独立home的0600配置，不写命令行/日志；正常和scope检查异常都清理。生产home/配置/服务未改。
- 计量脚本支持纯原生记录，无adapter时不编造0秒请求耗时；新增原生计量用例放在现有测试，7项脚本回归通过 `/tmp/codex2-native-benchmark-tests.log`。
- **当前有效续测**：`~/.cache/codex2-benchmarks/runs/20261201-light-native`，日志 `/tmp/codex2-light-native-benchmark.log`，exec session **42137**。命令 `benchmark_blueprint_adaptive.py ROOT --only light --native`。请监测真实进展，完成冻结评分和完整成本账本；不要重复启动或并发其他模型测试。原native provider首个生成是否成功需继续观察，metadata成功不等于模型调用已成功。
- 本轮当前还没最终交付。完成后更新adaptive报告/JSON和handoff，累计包含前面KK启动的85,988，不删之前失败/余额中断证据。先完成被余额打断的12题；旧hard已测结果保留，不凭简单题成绩声称复杂题通过。检查全部自己测试进程清理、4178生产保持。

## 自适应粒度优化与更难基准（2026-12-01，已交付；轻任务完整复测被上游余额阻断）

- **最终交接，优先于本节其余时间记录**：实现、回归、构建与正式部署完成；报告和精确账本已写 `docs/benchmarks/blueprint-adaptive-2026-12-01.md/json`。没有commit/push。新规划真实生成4个实现/自测任务+外部gate（历史7+gate）；但不能声称完整执行提速/省token或保持通过率。
- 有效轻任务 `20261201-light-measured` 在前两个worker执行时遇到KK Chat `HTTP403 insufficient balance`（16次错误），已明确停止driver及其后端/adapter，没有换模型或继续探测。18个成功计量响应共 **269,897** reported tokens；设计72679、监工72373、worker124845。图和完整任务合同已保存，run未完成、没有成绩。要完成这部分必须等上游恢复额度，再在全新root重跑，不要给缺失实现判失败，也不要用部分成本算节省率。
- hard取消后静态评分双方0/3、两条对照的异常空输出，仍按下文数据如实报告；55+27领域/扩展、7项脚本测试、真实假模型smoke通过。最终fmt/diff通过。测试工具已拒绝半截流，合法中间空finish_reason兼容回归通过。只读question不占执行次数但计token、相对cwd和输出冲突修复均已编译部署。
- 本轮账本：困难轮6,506,598 + 未完成轻任务269,897 + 作废试跑10,797,186 = **17,573,681 reported tokens**；不是费用账单，不含主助手开发调用/历史上一轮，有部分请求缺usage。不能隐藏作废开销，不能声称余额错误确定是用户账户本身（是上游服务返回）。
- 最终正式Codex2 backend PID **77483**，已验证实际inode是最新共享target二进制；Web仍PID **14709**、4178 HTTP200；官方backend PID652未动。所有benchmark adapter/backend/driver、Cargo/rustc均已退出，测试home配置/auth已清理。根目录运行日志/原始证据在cache保留。后续不要无故重启服务或重新跑真实模型消耗额度。

- **18:42最新状态，优先于下文**：hard及3个单agent对照全部结束，取消后静态重评在 `hard/evaluation-blueprint-frozen/results.json`（全0/3，与初评相同）；蓝图P2P255/258，对照258/258，F2P双方0/8。对照16597和22080最后仅reasoning、没有可见答案/工具调用，usage全0，旧bridge未记录终止标记，**原因不确定、不可做受控效率或模型能力结论**；20438对照虽写代码且旧测试通过，两个隐藏F2P仍失败。真实工具scope审查只匹配到一个补丁中的URL注释，无成功越界源码访问。`scope-audit.json`、`freeze-integrity.json`、`external-freeze.json`保留证据。
- hard账本已生成 `20261201-isolated/metrics.json`：蓝图 **3,233,113** reported tokens/76响应（designer260415、supervisor240062、t16597=1183087、t20438含只读问询1549549）；对照 **3,273,485**/65响应（16597=34479、20438=2808582、22080=430424）。141个逐response与bridge一一匹配，无usage差异；两条全0usage意味着账单未知，不能视为没消耗。蓝图1276.832s至未解决暂停阈值、对照1649.478s；蓝图提前结束，不应将时间比当加速，metrics效率分为null。首轮冻结竞态仅测试改动，静态重评分数未变。
- 只读question重试修复已测：领域 **55**、扩展 **27**通过（`/tmp/codex2-adaptive-recovery-tests.log`）；脚本现 **7**项通过，含真实本机HTTP不完整流测试。fmt/diff通过。标准串行全套build成功（**2m30s**，recovery-build.log）。已再次确认正式仅一个idle thread、无active runs并更新Codex2后端；新PID需最终枚举，4178 Web仍未重启、官方未动。
- 正在跑新的有效轻任务root **`~/.cache/codex2-benchmarks/runs/20261201-light-measured`**，日志 **`/tmp/codex2-light-measured-benchmark.log`**，exec session **64357**。18:41:58开始designer，首个请求已通过新的终止校验（tool_calls、DONE、正常usage）。不要重复启动、不并发其他模型测试。用实际完成结果确认粒度/质量/成本，之后运行metrics脚本。
- 另有轻任务校验试跑 `20261201-light-final`（已自动结束、helpers清理）：我新增guard曾把合法中间空finish_reason字符串也当错误，导致6次重试 **91,543** reported tokens，无规划工具被交付。已修过滤空值、加回归；记录invalid-adapter.json，费用单列。与前两次失效scope试跑合计 **10,797,186** reported tokens（不计有效hard/light）。不可隐去这些失败消耗。
- `benchmark_blueprint_metrics.py`已能从summary run的私有SQLite补读完整attempts（API宏观run本身没有attempts）；原生逐response去重、缓存/推理子集、孤立/零usage、终止错误均记录。受干扰hard不输出效率分，不把observed_duration_ratio叫加速。脚本最终还需在light结束后再跑一次7项测试，保存两轮metrics并写 `docs/benchmarks/blueprint-adaptive-2026-12-01.md/json`，说明历史HumanEval对比配置/要求不同，不是严格A/B。再更新本handoff，检查helpers/HTTP4178/官方PID/配置文件清理，勿commit/push。

- 18:07后续（优先于本段旧状态）：干净hard图已暂停失败，t20438输出了文字patch且未调用workflow_report；监工正常用只读question了解情况，再retry，却因question错误占用max_attempts=2而暂停attempt_limit。已修 `is_execution_attempt` 排除只读question的执行配额/重复执行错误/前两次执行证据，新增预算仍保留且question计token的回归；**这些恢复修复尚未测试/构建，当前hard仍是修复前二进制，等对照结束再跑Cargo以免CPU影响计时**。未改节点done判据，未把文字报告当作验收。
- hard驱动的暂停90秒退出也暴露冻结竞态：t16597仍在跑，原evaluation-blueprint收集后它更新了测试文件。18:06:43已用外部测试RPC取消原run，留下 `hard/external-freeze.json`。`freeze-integrity.json`显示t16597原始patch不稳定（仅测试改动，实施文件相同），其他两个一致；**最终应等对照结束，在 `evaluation-blueprint-frozen` 新目录重评取消后的静态候选，不覆盖旧证据**，报告用终止后的实际冻结耗时，不把旧初始grade当原子快照。脚本已补停止活动worker并等退出后才能评分，当前进程不会热加载此修改。
- hard原始评分0/3（16597：3 F2P失败、74 P2P通过；20438：2 F2P失败、90/93 P2P；22080未调度：3 F2P失败、91P2P通过）。单agent对照仍进行：第一题仅75s后无补丁、只含reasoning/usage全0的异常终止；第二题thread01a23113-8b00-7483-8ab7-2612e60a5dcc正在修改并测sets；第三题尚未启动。**不要把只含思考的提前终止当正常模型能力对照**。旧bridge没有记录finish_reason/[DONE]，不能断言原因；新bridge源码已加入终止验证、finish_reasons/saw_done/completion_error及日志，异常发server_error，不再把半截流当完成；有新增2项单测待跑，当前bridge仍用旧代码。
- 在hard/全部对照结束后再：重评冻结候选；跑领域全套和新脚本测试，修正测试如有失败；标准串行build；单独新root跑 `--only light`（新的bridge/恢复修复）。之后生成metrics/报告并说明hard初测限制与未重测恢复修复，不声称优化后困难样本通过。两类不同版本/配置不能伪装严格因果A/B。最后按idle状态更新正式后端。

- 当前用户要求：低复杂度任务减少流程，再测更复杂 benchmark。实现了按复杂度合并实现/自测、避免机械 reviewer/auditor、监工按需查看证据、报告有界预览与停止条件；明确保留用户要求的审查/验收。修改 `ext/workflow/src/schema.rs`、规则版本7、`workflow/src/runtime.rs` 及文档。完整报告留存，自动传递摘要600字符/验证1000字符/最多8条完整成果路径，依赖总预算16KB。不是通过关键词强行删除既有节点。
- 试跑暴露既有相对workspace分派错误，已统一按blueprint项目解析 existing/shared/read_only 相对路径；冲突检查用路径组件并解析各节点输出路径，允许 sibling `1`/`11`并行而保护父子/输出别名冲突。领域54项、扩展27项、真实app-server假模型smoke通过（22.747s），标准CLI/Web/Code Mode串行构建通过（2m00s）。日志 `/tmp/codex2-adaptive-{domain,native,build}-final.log`。评分脚本4项单元测试通过。
- 正式Codex2后端已在确认无活动turn、无未结束run后更新为最新二进制，PID **65839**；4178 Web PID14709保持，HTTP200。官方Codex PID652未动。未commit/push。
- 已下载并固定SWE-bench Verified数据revision `c104f840cc67f8b6eec6f759ebc8b2693d585d4a`，预先选择3个SymPy跨文件真实缺陷（16597/20438/22080）。`20261201-swe-preflight`验证原始源码8个F2P失败、258个P2P通过，参考修复全通过。使用本机Python3.10原生SymPy runner，不是官方Docker全量排行榜。
- **有效测试尚在运行**：root `~/.cache/codex2-benchmarks/runs/20261201-isolated`，日志 `/tmp/codex2-isolated-benchmark.log`，exec session48372。模型同为deepseek-v4.1-flash/high，真实蓝图agent已设计3个实现任务+1外部gate，监工启动、宿主并行2。之后驱动将冻结候选、独立隐藏评分，再逐题顺序运行3个全新单agent对照。不要把隐藏反馈注入被测agent，不要在对照结束前并发跑其他模型测试。随后还需用全新root执行 `benchmark_blueprint_adaptive.py --only light` 复测12题。
- 测试独立home/backend/loopback adapter，不借用正式backend。最小配置，不复制全局skills/凭据；adapter私下读取已配置KK凭据。专用benchmark权限允许项目与系统运行依赖、禁止网络，显式屏蔽已装SymPy源码及其`/lib`/`/usr/lib`别名。8个真实路径的隔离证明已通过，保存在scope-proof.json。审查真实工具输出确认没有成功越界读取后才能计分。
- **失效试跑必须保留、单列成本**：`20261201-adaptive`有workspace启动错误，后续worker读已装新版源码和/tmp资格日志；`20261201-final`虽挡住canonical系统路径，仍经`/lib`别名读到新版SymPy，因此整轮也作废。两个目录的invalid-scope.json分别记录 **8,957,383 / 1,748,260** reported tokens（150/45个响应），不用于质量或效率评分。四个旧helper已经按精确PID关闭，不要声称这些试跑通过或忽略其消耗。`scoped/valid/clean`是模型前配置失败，不是有效成绩。
- 新脚本 `benchmark_blueprint_adaptive.py`、`benchmark_swe_support.py`、`benchmark_blueprint_metrics.py`、评分/账本测试；旧HumanEval Client支持私有socket/权限/无MCP/通知补读；bridge增加请求单调时间和断连前usage留存。结束后运行metrics脚本核对原生逐response usage与adapter，缓存/推理是子集，未匹配/中断请求另列；清理独立helper。仍需完整最终报告/JSON、逐节点审核、轻任务复测、最终diff检查与更新本段。

## 真实 DeepSeek + HumanEval 对照测试（2026-12-01，最新）

- 用户要求下载 benchmark，从蓝图 agent 设计到执行结束逐节点审核，使用 `deepseek-v4.1-flash`，比较实现质量、效率与 token。已完成：分层固定抽样 HumanEval 12/164，真实 designer 保存 8 节点/7 边，Supervisor 启动，宿主并行2，独立复核、总审计及外部验收，最终 run `r_94334630a7306371` completed；原始被配额中断的 run 已取消但全部成本计入。
- 完整报告及机器账本：`docs/benchmarks/blueprint-humaneval-2026-12-01.md/json`；原始证据 `~/.cache/codex2-benchmarks/runs/20261201-humaneval12-measured/`。Blueprint 12/12，单 agent 11/12；对照 HumanEval/125 同时写错空白/逗号优先级和字母奇偶，没有给对照看失败结果再补分。每题另有100组独立随机检查，分别12/12和11/12。
- Blueprint 4,460,574 reported tokens，单 agent 749,063；两轮worker累计3,537,757与原生usage完全吻合。质量100/91.7；相对观测时间效率15.3、token效率18.3（对照100）。观测壁钟约35m23/4m58，含人工恢复；不能说是无故障或严格性能实验。发现WSL壁钟与单调时间有差异，对照单调耗时约5m23；已避免混用时钟，基于壁钟回推并发区间的估算不参与评分。完整公式、资源时间指标和限制见报告。
- 默认SELF Responses无响应、KK Responses上游forbidden，而KK Chat可用。本轮使用 `scripts/benchmark_responses_bridge.py` 的临时文本/工具协议适配器与已配置KK凭据调用同名模型；两组同链路，所有136次计量请求交叉匹配。原生Responses和流式UI性能没有因此验证。配置未改；长暂停冷恢复曾丢per-thread临时endpoint，恢复后只重试相关review，报告明确归类为测试链路问题。
- 缺失bwrap导致沙箱命令panic，已从Ubuntu包安装 `~/.local/bin/bwrap` 0.6.1，原生 `codex sandbox -P :workspace`验证通过。没有关闭沙箱绕开问题，未修改官方Codex配置/会话。
- 新增 `scripts/benchmark_blueprint_humaneval.py`，含采样、真实RPC、独立官方评分/属性检查和本次恢复入口。新目录默认预算5m，避免再次用过低预算；既有state目录禁止覆盖。测试前协议/沙箱试跑额外73,816 reported tokens单列，未返回usage的健康探测不估算账单。失败试跑designer/supervisor会话已归档，最终蓝图与对照保留供用户查看。
- 为避免反复从头执行，新增workflow领域 `run_policy {id,policy}` 部分更新，校验边界/已消耗额度/当前cycle，保留节点attempt/成果/验收、不自动resume，并记录policy审计事件；配套 `workflow/examples/update_run_policy.rs`。领域51项通过，最后error映射变动后2项policy回归通过，fmt/diff/Python语法与账本不变量通过。**当前运行的app-server没有重编这个RPC**；本轮用同一领域Store的维护程序事务更新配额，现有后端未重启。Web尚无预算编辑控件，不要声称已部署预算UI。
- 维护程序JSON对象键序与宿主不同曾误触发无语义变化的 `plan_changed`，公开reconcile并确认节点状态完全一致后恢复。合同哈希键序敏感仍未修复；不要直接改哈希而破坏旧input/review keys。不要随便给workflow加serde_json preserve_order feature，会触发大范围依赖重编；已撤销该试验并停止编译，最终原特性测试通过。
- 真正未解决的问题：被中断的部分worker已有真实JSONL，`thread/read includeTurns`仍报not materialized；6份日志另存 `raw-interrupted-histories/`。完成worker历史可读。图默认8节点长横排，Fit标签过小。review和auditor过度重复检查，总审计单节点1,168,454 tokens；报告列出按任务规模分组、脚本验收、结构化短报告/证据引用、停止条件和预算恢复等优先优化。
- Web真实2-worker运行页0脚本错误、无横向溢出，p95帧间隔16.8ms，3个长任务最大105ms，仅小样本。测试Python、适配器、Chromium与Cargo/rustc已结束，4178仍HTTP200，既有backend/Web未重启。官方进程未动，无commit/push。下文是此前UI实现交接，继续保留全部先前未提交修改。

## 执行工作台重整与真正临时的 /btw（2026-12-01，当前）

- 用户要求明确区分蓝图构建和执行管理，反对拼凑的Node Execution、弹窗式worker聊天和含糊的Ask aside。现已实现并部署4178，没有commit/push。
- `blueprint.js/css`增加Design blueprint / Manage execution两阶段。执行页显示总进度、Working/Needs attention/All tasks筛选、阻塞原因和完整依赖图；列表首批60行，Show more每批60，筛选保留完整计数，避免一次挂载大量节点行。切阶段后适配图的视口；草稿、图编辑与既有宿主调度语义保持。
- Node Execution分为任务契约、运行状态、工作目录/模型、结果/验证/成果、前置结果、人工验收与决定、干预/重试、编号历史及Supervisor协调。原始ID藏在Technical details。所有检查页签显示文字；Blueprint agent / Supervisor各有文字入口和职责说明。更新保留输入、光标、展开和滚动；完成run仍允许问Supervisor。
- `app.js`的Open node conversation在Blueprint中央工作区打开完整Chat，带执行任务导航、独立worker草稿、Back to execution；切worker和持续状态刷新不重建其他会话。移动端进入完整节点工作区，保留可用的历史和输入空间。旧导入/外部CLI记录仍只读。原Ask aside按钮已移除；默认持久问询命名为Discuss result，Continue work沿用同线程续做及下游失效逻辑。
- `/btw`改为TemporaryQuestion：原生`thread/fork`使用ephemeral:true、excludeTurns:true、threadSource:web_btw、只读/never权限，禁用内置多agent，不与deferGoalContinuation混用。单独内存面板流式显示，不写source transcript、session/branch metadata、草稿、preferences或task memory；后三者的原生扩展明确跳过ephemeral。关闭只中断临时turn、退订并销毁显示/监听；`/side`仍是明确的持久分支。没有给旧持久分支偷换临时语义。
- `transcript.js`为View增加可释放document监听/ResizeObserver/记录的destroy，临时面板关闭后释放引用；其他持久Chat行为不变。临时线程通知独立消费，仅web_btw标记线程被过滤，不过滤一般ephemeral子agent。
- 新前端回归覆盖阶段切换、状态筛选、500行列表上限、结构化证据、干预回执、人工验收、主工作区worker切换/草稿隔离、手机布局、临时问询流式/非持久/关闭释放。完整Chat+Blueprint **183通过/3失败**（`/tmp/codex2-execution-ui-full.log`）；使用实际部署旧JS/CSS重新跑完全相同3用例仍失败（`baseline-tests.log`同前缀）：Agents实时审批状态竞态，以及两个原有error toast遮挡按钮的用例。没有改这些无关问题或放宽断言。
- 相关最后回归12项通过`ui-final.log`，后续讨论/验收/角色回归8项通过`ui-verified.log`，最后全部页签文字/布局4项通过`layout-final.log`；500列表专项通过`bounded-list.log`，均为`/tmp/codex2-execution-`前缀。桌面与手机截图已目视，手机历史可见、图在执行区域适配、无横向溢出。
- 真实app-server+假模型smoke通过（23.398s，`/tmp/codex2-execution-btw-smoke-final.log`）：ephemeral临时问询成功、完成通知流式到达、不在thread/list、不产生自身JSONL、source history没有其消息；原节点续做、监工问询、停止恢复等原链路也通过。临时home测试进程已清理。
- Web单包串行构建通过（`web-layout-final.log`，同前缀）。仅重启Web PID14709，Codex2 backend PID1139身份保持、当前任务持续；官方backend未动。5份资源app.js/blueprint.js/blueprint.css/transcript.js/style.css与源码hash一致；`deploy-final.log`记录。真实4178桌面/390×760/暗色页面Connected、0脚本错误、无溢出，验证阻止一切会话/turn写操作且blockedMutations为空，没有新建正式测试会话。`live-final.log`及`/tmp/codex2-execution-live-{desktop,mobile,dark}.png`。
- docs/blueprints.md、runtime文档、Web README已更新。node语法与git diff --check通过，无残留Cargo/rustc进程。新交互不意味着已完成20-agent压力验收，底层订阅/并发/预算边界仍见runtime文档。

## worker_binding 公开RPC分发修复（2026-11-30，已部署）

- 用户打开节点聊天出现`invalid_request: unknown variant worker_binding`。已通过正式Codex2 socket复现；不是缺少runtime实现，而是`Store::handle`只分流`run_`前缀，导致worker_binding误入仅包含设计动作的Request枚举。
- `workflow/src/store.rs`补齐worker_binding到runtime_request的分发。其他runtime动作均已有run_前缀，没有发现相同遗漏。
- Rust回归改用公开Store::handle验证真实worker绑定及私有字段不泄漏，新增非worker返回null与缺少thread_id报错；真实app-server smoke也经JSON-RPC获取已完成worker绑定，验证run/node/status/current，以及Supervisor不是worker。此前mock前端与直接调用Store::worker_binding的测试没有覆盖该入口。
- 领域49项+扩展27项通过，真实app-server+假provider全链路smoke通过（22.694s），格式与diff检查通过；完整CLI/Web/Code Mode串行构建通过（2m07s）。日志`/tmp/codex2-worker-binding-{tests,build,smoke}.log`。
- 用户随后要求现在重启。确认所有任务完成，仅停人工gate且无活动attempt；为部署检查增加安全例外：所有节点均为done/waiting_approval/skipped/cancelled、确有等待人工验收的gate、无活动attempt时允许重启，仍逐个确认loaded thread为idle/notLoaded。正式切换前再次检查6个loaded线程均安全。
- 已更新Codex2 backend PID795436、Web PID795470，仍为4178，5份Web资源与源码hash一致。重启前后逐字段比较approve节点记录一致；用户在切换前已完成验收，实际保存状态为done，没有清除或替用户审批。
- 正式socket对真实verify worker执行公开workflow/worker_binding，返回node_id=verify、status=done、current=true并核对run_id；非worker返回binding:null，确认旧unknown variant错误已消失。日志`/tmp/codex2-worker-binding-deploy-final.log`，没有中断运行工作、改官方home/backend、新增端口或commit/push。

## 节点原生聊天、完成后问询与补充工作（2026-11-30，当前）

- 用户要求节点使用完整 Chat，并允许用户与监工对已经完成的 worker 问询或补充工作。现已实现并部署到4178，没有commit/push。
- Managed节点的Execution增加Open worker chat；运行中输入通过持久队列和strict steer进入当前turn；空闲默认Ask，在同一原线程只读问询，保留报告和人工验收；Continue work复用原thread/history/workspace创建后续attempt，失效受影响下游与人工gate，保留无关成果。不是fork或替代worker。
- `workflow/src/conversation.rs`实现消息幂等、排队回执、claim、权限快照、停止、答复与监工投递记录；runtime区分question和执行attempt，排队问题不抢报告绑定。新增token只计本轮增量。问询中断不把已接受成果标成未知副作用。
- `workflow/host.rs`复用原生冷恢复、刷新worker绑定、临时只读及权限恢复；停止后等待旧实例终止再恢复，后续请求恢复未完成的权限快照。保存/恢复遵守原生配置约束，不绕过限制。创建worker保留具名权限profile身份并checkpoint；旧无名materialized权限仍可能被原生resume拒绝而回退当前配置，旧worker可在聊天中重选沙箱再续做。详见runtime文档。
- 问询只提供读取任务的workflow_runtime，不提供workflow_report。监工可用message/node_id/text/mode(question|continue|auto)，message_read读取最近回执；host在答复完成后自动投递最多8KB且去重的runtime data，完整回答保留于worker原历史，不反复模型轮询。worker中监工输入标为Supervisor。公开run/binding不包含原输入或权限快照。
- 修复真实集成测试发现的空Supervisor恢复问题：bind时主动落盘并checkpoint设置，未发送首条消息也能在backend重启后恢复。loader clone使用独立空workflow_runtime OnceCell，避免后台task引用自身形成环；冷恢复managed worker禁用内置multi-agent。
- Web复用完整聊天历史分页、流式Working、工具详情、附件和输入框；Ask/Continue选择、排队状态、取消与失败草稿恢复，250ms回执轮询最多45s，相同内容重试复用client_id。父蓝图/监工草稿独立；旧外部ephemeral日志仍只读。
- Rust领域48项+扩展27项通过（`/tmp/codex2-node-chat-tests.log`）。前端14个相关用例通过（初次13通过、1个定位器歧义修复后通过，最终两项核心回归再通过），日志`frontend.log`、`frontend-fix.log`、`final-browser.log`均为`/tmp/codex2-node-chat-`前缀。手机截图已目视确认模式选择和发送可见，无横向溢出。
- 最终真实app-server+假模型两项smoke通过（`/tmp/codex2-node-chat-smoke.log`，26.652s）：具名权限冷恢复、问询无report工具/不改变验收、同线程/目录续做、重派下游与gate失效、真实Supervisor调用message并收到自动答复、停止问询后重新恢复和权限归位。测试使用临时home并先清理backend再删除目录，不操作正式会话。
- `/usr/bin/python3.11 scripts/build-codex2.py`全套串行构建通过（`/tmp/codex2-node-chat-build.log`）；最后仅有Rust格式整理。相关rustfmt与git diff --check通过。重启前确认正式home无运行workflow、唯一loaded线程idle；仅更新Codex2 backend PID745079、Web PID745114，仍为4178，官方进程未动。
- 5份实际资源app.js/blueprint.js/blueprint.css/style.css/transcript.js与源码hash一致。真实4178桌面和390×640页面检查0脚本错误、无横向溢出、不发模型turn、不创建正式测试会话；截图`/tmp/codex2-node-chat-live-{desktop,mobile}.png`，日志`live.log`、`deploy.log`同前缀。没有残留编译进程。

## 持久执行器、人工验收与 worker 干预（2026-11-30，最新）

- `workflow/src/runtime.rs` 新增 SQLite runs、attempts、worker 索引、人工决定和增量事件。运行持有独立计划快照；claim 事务防重复派发；报告须待真实 turn 完成才接纳；旧尝试不能释放新依赖。默认并行2、同输入尝试2、返工周期3、worker token预算200k，宿主同时最多4个worker。
- app-server `request_processors/workflow/host.rs` 提供真实 Core 持久 worker 和每秒一次的确定性调度。每home独占runtime.lock，其他backend不能抢调度权；异常重启标记recovery_required，禁止自动重复未知副作用。运行中的Supervisor防止60秒闲置卸载；暂停/结束后可正常释放。不会改reserved collaboration schemas或官方home。
- 工作区派发前准备：existing/shared/read_only验证实际目录；directory在独立home自动分配；worktree调用已有WorktreeManager，每attempt独立checkout。保留目录供审查，不自动merge或清理。node worker继承Supervisor实际model/effort/权限，支持节点model/effort/read_only；禁用内置多agent生成，避免重复编排。
- `workflow_runtime` 给Supervisor start/status/pause/resume/cancel/retry/stop/steer/reconcile；designer只读runtime；worker只能读取自己的任务及直接前置成果、调用workflow_report。人工gate不向模型开放approve。Supervisor按异常/完成激活，重复通知去重，不逐步模型轮询。
- 重试保留未受影响成果、传递此前两次尝试及返工原因；verifier的retry说明和人工Reject原因会到下一次worker。提示词中的依赖报告有16KB预算，完整前置成果按node_id读。单任务契约24KB、100前置，单报告16KB。长任务应设置聚合与验收节点，避免所有transcript互传。
- Web增加Start run、暂停派发/Resume/Cancel、Apply saved plan；Execution单独展示宿主状态、attempt、真实报告、工作目录、工具历史。Human review required中明确Approve/Reject和拒绝原因，review_key防止对失效输入验收。只有语义改动暂停新派发，拖动位置/旧metadata不暂停。
- 用户干预有queued/accepted/not_delivered独立持久回执，严格steer到同一turn；Accepted不声称模型已经执行。可在节点面板问Supervisor、停节点、定向重试。新增运行中的worker live viewer，不再只看agent metadata；历史和外部CLI日志仍保留旧只读语义。
- Chat新增/btw和/side，可以在主turn运行时建立只读默认权限的独立问题分支，带问题时直接发送。worker viewer有Ask aside。分支只继承快照，不持续同步父更新，不给它原worker的报告/管理权限。保留原/ask针对记录的行为。
- 前端只拉当前运行摘要与当前节点详情，按需开一个worker frame；节点状态更新不重新布局，输入、光标、展开和滚动保留；断线与切换会话清除过期操作状态。workflow_worker不会进入普通Chat/Blueprint session列表。
- 使用说明已更新 `docs/blueprints.md`、`docs/blueprint-runtime-implementation.md` 和两crate README。当前边界：没有任意循环边、cron、自动代码合并或完整多agent压力验收；worker预算不计Supervisor对话token。Full Access不被工作区分配变成新的安全沙箱。
- 验证与部署以本节后续追加记录及 `/tmp/codex2-workflow-*` 日志为准。本轮没有commit/push授权，未自动提交。此前章节PID、设计阶段“尚未实现”等是历史记录。

最终核验与运行状态：

- 最终Rust领域 **42项**、扩展 **26项**通过，包含预算边界成果保留、预算暂停后人工批准的完成结算、拒绝原因返工传递/持久审计、重复claim、旧结果隔离、重启保守恢复和实时用量不重复计数。`/tmp/codex2-workflow-release-tests.log`。期间新增预算边界测试抓到人工批准后仍paused，已修复并重跑通过。
- CLI/Web/Code Mode host串行完整构建通过：`release-build.log`（同前缀）；最后Web资源小改另编译通过 `web-ready.log`。真实app-server配合本地模拟模型 **2项**通过：`release-smoke.log`；特别设置1秒闲置卸载、关闭Supervisor订阅、两个串行worker各等待2秒，验证后续派发仍能完成；还覆盖另一backend不能夺runtime、持久worker历史、只读旁路fork和人工gate。未向真实provider发送测试turn。
- 独立蓝图前端完整 **43项**通过 `frontend-full.log`；后续最终相关 **8项**通过 `ui-ready.log`，覆盖真实app集成、旁路/worker viewer、会话/角色隔离和rewind；最后隐藏worker流、人工审批不丢和旁路 **3项**通过 `stream-tests.log`。另有500节点mock基线与手机回归 **7项** `browser-verified.log`，不等于20 agent真实压力验收。
- 未打开worker的通知在浏览器分配runtime/activity之前忽略，审批请求和resolved保持。**后端依旧沿用app-server自动订阅，细粒度后端流过滤尚未实现**，文档明确该边界，不能宣称网络只传选中worker。当前全宿主4 worker上限限制流量。
- 重启前以真实socket检查唯一已载入会话idle；仅更新Codex2 backend **713025**、Web **713059**，固定 **4178**，独立 `~/.codex2` socket。官方backend **11351**未动。`app.js/blueprint.js/blueprint.css/style.css`实际返回内容与源码逐字节校验一致。
- 真实4178桌面/390×640打开Blueprint页，Connected，Start run控件可见，0 page errors，0测试turn请求，手机无横向溢出。截图 `/tmp/codex2-workflow-live-{desktop,mobile}.png`。没有在正式home创建测试蓝图/worker。用户可刷新4178，选择自己的蓝图进行测试。
- `git diff --check`通过。无commit/push；所有先前修改保留。当前功能仍有文档所列的自动合并、完整长期压力验收和细粒度后端订阅等边界。

## 面板层级修正与真实 ephemeral worker 日志（当前最新）

- 用户指出 Agents/Conversation 与节点检查页签混为同级、运行记录与静态定义混在一起，以及真实 worker 仍不可读。核查监工真实工具调用：它通过 shell 启动外部 `codex exec --ephemeral --json`，把stdout分别写到 `/tmp/codex2-implement.jsonl`、`codex2-test.jsonl`、`codex2-review.jsonl`。这些ID没有持久daemon会话，但三份日志完整存在；不是普通未加载会话，不能靠 resume 找回。
- Blueprint 右侧一级改为 **Agents / Inspector**。Agents 专属 Blueprint agent/Supervisor角色切换、真实对话、MODEL/EFFORT；Inspector 专属 Definition/Execution/Blueprint/Workspaces/Connections。删除与Node平级的Conversation按钮；两个节点页签独立面板，切换保留对话草稿、模型、选中节点和检查位置。Definition/Execution两个标签始终有文字，手机可用。
- Web新增 `src/worker_log.rs` + 本地鉴权/no-store `/api/worker-log?threadId=...`：仅显式查看缺失worker时，在系统临时目录进行有上限的顶层JSONL查找，拒绝路径参数/非法id/符号链接，核对首行 `thread.started` 精确ID，用同一文件句柄最多读8MiB。不会读官方session目录、伪造导入会话或恢复模型上下文。
- 原只读会话查看失败时，自动接上匹配的 **External CLI execution log**，明确来源不同；展示原始命令、输出、消息和Event data，80条一批按需展开，可复制完整日志与手动刷新。关闭释放frame/监听并abort请求。日志不存在才显示原错误；临时日志仍可能被OS清理。
- 修正监工职责：原生委派使用内置collaboration工具和真实worker身份；未得到用户明确要求时，不允许悄悄改用外部codex/codex2 CLI或ephemeral；能力缺失应明确报告。执行证据放agent metadata，保留原任务/验收。职责marker升至4，既有会话下一轮更新；未改reserved tool schema或全局官方配置。
- 新增外部日志完整集成回归，原布局测试按新的Agents/Inspector层级更新。最终 **60项前端通过**，`/tmp/codex2-blueprint-panels-final-frontend.log`；最后标签可见性检查 **7项通过**，`final-targeted.log`（同前缀）。Rust精确ID/非法ID/缺失日志测试通过 `rust-tests.log`；监工职责扩展回归通过 `extension-tests.log`；真实app-server临时home模拟模型smoke通过 `smoke.log`。相关Rust格式与diff检查通过。
- `/usr/bin/python3.11 scripts/build-codex2.py` 全套串行编译成功 `build.log`；最后仅重建Web资源 `web-build.log`（同前缀）。重启前两次确认唯一已加载线程idle，已更新Codex2 backend PID **658339** 与4178 Web PID **658375**，4份资源与源码一致。没有官方进程/配置改动。
- 实际页面核验Agents/Inspector/Definition/Execution互相分离，手机无溢出；用户这3个真实worker日志均已精确读取（11246/7908/31740字节），对应test_design查看器实际显示外部执行内容，0 page errors，无图编辑、模型turn或worker resume。截图 `/tmp/codex2-blueprint-panels-live-{agents,execution,external-log,mobile,mobile-agents}.png`。未commit/push，保留全部既有修改。

## 节点 Execution 记录与只读 worker 会话（当前最新）

- 用户指出节点不能查看运行信息。检查真实最小 Python 演示图发现监工已经在各节点 agent 保存 status/executor/agent_id/artifact/verification/command/result/verdict/cleanup 等，但原前端只显示 role/model/effort，记录完全不可见。
- `blueprint.js/css` 在 Node 详情顶部增加 Execution：保存的报告状态、声明工作区、所有非基础配置的 metadata 字段、可展开完整 JSON 与 Copy record；未知字段和嵌套对象保留字面展示并转义，不通过编辑框修改执行结果。始终从持久 snapshot 取记录，不把配置 draft 当证据；共享图刷新保留 metadata 展开/滚动。画布节点标签显示保存的状态，无记录显示 No reported status，不猜测未运行或已完成。
- 显式 agent_id/thread_id/worker_thread_id（含复数及 agent.execution 同名字段）生成 View worker conversation。`app.js` 只按需打开一个原生模态 iframe，复用已有历史分页、Working/工具详情、复制和用户目录；`pane=agent&readonly=1` 强制 thread/read + thread/turns/list，不做 thread/resume，不占写入者、不发模型请求。支持手动 Refresh conversation，关闭释放 iframe/消息监听。使用 origin/source/token 核对 frame 通知，错误可读可重试，缺失历史解释为当前后端不可用而保留节点证据。
- 只读模型控件增加统一禁用条件，防止晚到模型目录重新启用；原普通子 agent 的可操作语义保持。查看人工 Gate 不会自动批准。没有新增后台调度器/host 运行状态，展示的是 agent-reported 保存记录。
- 新增组件3项与完整app集成2项回归，覆盖元数据/XSS/复制/外部更新保留展开/本地配置草稿独立/门禁/手机明暗/只读分页/刷新/缺失会话/关闭释放/父会话草稿保留。扩展 **82项通过**（`/tmp/codex2-blueprint-execution-final-tests.log`），最后补充错误解释、手机viewer与只读控件检查后 **8项通过**（`/tmp/codex2-blueprint-execution-final-targeted.log`）。包括500节点增量测试，未新增每节点请求。README 与 docs/blueprints.md 已更新。
- 仅 Web build（`/tmp/codex2-blueprint-execution-build.log`），当前4178 Web PID **647902**；backend **599625** 未重启，4份实际资源与源码一致。真实用户演示图 verify 节点展示命令/2项测试/清理，approve 在手机明暗均可读，0 page errors；没有修改图、新建会话、恢复worker或启动模型turn。
- 真实演示的3个 codex-exec-subagent ID 不在当前后端 state DB，查看其历史会明确提示不可用（测试已验证存在worker时能正常查看）；已有成果、验证和审查记录完整可见。未跨读官方home或伪造历史。真实截图 `/tmp/codex2-blueprint-execution-live-{desktop,mobile,mobile-dark}.png`；可用worker查看器截图在 frontend/test-results 对应集成用例。未 commit/push，保留全部既有修改。

## Rewind 后旧懒加载回复复活消息（当前最新）

- 用户反馈 Blueprint agent rewind 成功但消息还显示。真实 `/tmp/test` designer `01a226e5-6c26-7d22-b9af-59ecbdde811a` 已切换 replacement rollout；`history_base` 保留第一轮，已撤回第二轮 `01a226e8-a4bf-7063-99ca-ebf04ae054f9`。只看新 JSONL 本体会误以为历史全空，不能据此判断分页接口返回保留轮次为错误；已向用户更正此点。真实后端只读查询确认被撤回轮次不再返回，未修改后端或用户历史。
- 根因在 Web Working 懒加载：旧 thread/items/list 完成时仅比较 threadId；rewind/reload 保持同 ID，replaceHydratedTurn 因此会把已移除轮次的用户消息、steer、工具和回答重新插入。新增可控延迟回归，修复前稳定失败（`/tmp/codex2-blueprint-rewind-repro.log`）。
- `app.js` 给 hydration task 固定 runtime 对象与 threadOpenRequestId；请求每页前/后、成功/失败回调、队列消费均核对当前快照和占位符。过期回复不合并、不发后续分页、不覆盖新视图加载状态，旧 idle 预取同样受 requestId 保护。replaceHydratedTurn 不允许凭空恢复当前 runtime 中不存在的 turn。
- 本地 rewind 获后端成功后立即移除所选轮次及之后条目、清掉旧 diff、恢复输入草稿；后续 reload 失败明确提示并提供 Retry loading，只重试加载，不重复调用 thread/revert。未改共享蓝图/任务图的 rewind 语义。
- 新增3项回归覆盖 Blueprint 延迟回复/steer/共享图保留、提交成功后加载失败的幂等重试、同会话重载时旧分页/错误/排队回复。既有 stale resume 测试补等 b 的 resume 真正发出再打开 c，避免它在 binding 查询阶段就被合理取消，确保测试确实覆盖过期回复。
- 最终相关 **40项通过**，`/tmp/codex2-blueprint-rewind-final-tests.log`，涵盖 rewind、懒加载、用户目录、蓝图双角色/模型/隔离、权限/审批、设置和复制。README 已更新。Web build 成功 `/tmp/codex2-blueprint-rewind-build.log`。
- 仅更新4178 Web，当前 PID **641184**，原 backend **599625** 未重启。资源 JS/CSS 与源码一致；真实后端只读检查撤回轮次已移除；在实际服务 JS 中用浏览器本地合成旧懒加载回复验证不复活消息/不续取旧分页，0 page errors，未发真实 rewind、新建 session 或模型请求。无 commit/push，保留此前所有工作。

## 蓝图失效会话引用与可复制错误提示（当前最新）

- 用户反馈 `thread not loaded` 且错误不能复制。用真实后端只读复现：旧 `/tmp` 健康检查蓝图仍绑定 `01a22532-f023-77f3-a6ee-625f34ab814b` / `01a22533-4af7-7543-a70c-4124926e0392`，两个会话已不在 state DB，thread/read 返回 -32600 thread not loaded；新 `/tmp/test` 蓝图的 designer/supervisor 均可读。原列表按批读取时未识别此错误，导致一个失效引用中止整页刷新，不能据此判断新监工数据丢失。
- `app.js` 增加受错误码和消息约束的 isMissingThread，列表跳过失效会话，角色恢复尝试剩余绑定，批量会话操作允许目标已不存在；数据库/连接错误不吞掉。不直接改用户 DB，不删除图或强行恢复已删会话。
- 原 toast-root pointer-events:none 导致消息无法鼠标选中；新增消息独立可滚动文本区、Copy message / Dismiss notification 图标按钮，error 保留到手动关闭，普通消息维持短时提示。Blueprint 层级提高，原生模态 dialog 内的通知挂入该 dialog，关闭后移回全局通知区，避免 inert 阻止复制。
- 新增4项回归覆盖真实错误形态、有效会话保留、监工复用/草稿、内部错误不吞、Chat/Blueprint/手机/模态中的双击选词、Ctrl+C、一键完整复制和手动关闭。最终相关 **32项通过**（包括模型控件、模式隔离、权限、审批、全局设置和原复制功能），`/tmp/codex2-blueprint-thread-errors-final-tests.log`。README 与 docs/blueprints.md 已补充行为说明。
- Web build 成功，`/tmp/codex2-blueprint-thread-errors-build.log`；仅更新4178 Web，当前 PID **635297**，backend **599625** 保持运行。真实服务 JS/CSS 与源码一致，真实蓝图列表显示新会话并跳过旧引用，无错误提示；桌面/手机鼠标选择、Ctrl+C、完整复制、关闭通过，0 page errors，无测试 session/模型请求。截图 `/tmp/codex2-blueprint-thread-errors-live-{1360-900,390-640}.png`。
- 未 commit/push，保留先前所有修改。下文 PID 为历史。

## 长指令审批弹窗滚动修复（当前最新）

- 用户反馈沙箱审批指令过长时按钮被挤出窗口且无法滚动。`#approval-layer` 从 conversation-area 移至 body，改为原生模态 dialog，避免聊天区裁剪、Blueprint Node 等标签隐藏和其他 dialog 层级遮挡。
- 审批卡片限制为可视窗口高度；header/footer 不收缩，只有独立 approval-detail 滚动。长命令、路径和文件变更 JSON 保留完整内容；所有允许/拒绝按钮固定在滚动区外，窄屏自动换行。
- 同一审批收到后续排队请求时不重建 DOM，保留滚动位置与焦点。Escape 保持待审批，不关闭下层设置窗口。现有决定 RPC、拒绝逻辑和外部 resolved 通知保留。
- 新增长文本桌面/手机/横屏/320×320、文件审批、旧协议、未知请求拒绝、Blueprint 隐藏聊天区、排队和多模态叠加回归。相关最终 **27项通过**，日志 `/tmp/codex2-approval-layout-tests-final.log`；排队测试改用直接设置滚动位置避免 End 动画仍在滚动导致断言抖动，其他用例仍验证键盘滚动。
- 扩展检查另发现既有 `Agents tracks live spawn, approval, completion and deleted states without adding sessions` 状态测试失败（预期 Approval required，实际 Working），单测复现，未改动无关 agent 状态逻辑。日志 `/tmp/codex2-approval-layout-agent-check.log`；最终27项不包含此用例。
- Web 构建通过，仅更新4178 Web，当前 PID **610471**；原 backend **599625** 未重启。实时 app.js/style.css 与源码逐字节一致。真实服务页面桌面/390×640/320×320 验证滚动、按钮可见和拒绝，合成审批响应仅在浏览器本地收集，未向后端发送；没有创建正式测试 session。
- README 已更新。截图 `/tmp/codex2-approval-layout-live-{1360-900,390-640,320-320}.png` 及 frontend/test-results 对应审批用例。未 commit/push，保留此前全部未提交工作。

## 模型控件可见性与节点模型列表（当前最新）

- 用户看不到对话的 MODEL/EFFORT，且要求节点 Agent Model 同时支持列表选择与手填。原因是全局控件原来放在 Conversation host，其他标签隐藏；普通 Chat 的窄屏 CSS 又隐藏 effort-control/labels，并将 select 宽度限制到82px。
- Blueprint 的角色切换和 MODEL/EFFORT 移入 inspector 固定 `.bp-agent-header`，位于所有标签页上方。原 #model-select/#effort-select DOM 复用并移动到 `.bp-model-controls`，没有重复控件/事件；Conversation、Node、Connections等标签均可见。显式覆写窄屏隐藏及 max-width，移动端两控件各占半宽。
- Node Agent Model 保留原可手填 input，旁边新增 **Model list** 原生下拉，复用 app.model/list 缓存在 state.models 的清单，不为每个节点发请求。显示 displayName+ID，排除hidden模型，支持继承或手动自定义。节点 effort 根据所选模型 supportedReasoningEfforts 生成；未知模型/原有值保留，不静默清空。
- loadModels 调用 blueprintView.refreshModels，只更新编辑器选项，保留焦点、光标与草稿。活动角色尚在载入时模型控件禁用，避免误把选择写成新session默认。setThreadModel 捕获 threadId，异步回复晚于角色切换时不更新错误的当前角色 UI。
- 两处配置仍明确区分：固定栏修改真实 Blueprint/Supervisor thread 的后续模型请求；节点 Agent configuration 只保存蓝图定义，未接执行器。
- 新增组件回归覆盖模型目录、隐藏模型、自定义ID、effort能力、目录刷新保留编辑；完整app回归覆盖跨标签/手机可见、两个角色独立设置与恢复、节点设置不写对话模型。相关58项测试报告通过（`/tmp/codex2-blueprint-model-controls-tests.log`；runner尾部退出143但报告58通过、无失败）。最后修正移动端select宽度和截图等待后，针对性回归干净exit0（`model-controls-targeted.log`，同前缀）。
- 仅 `cargo build -p codex-web-ui --bin codex-web -j1`，共享target；实际资源 app.js/blueprint.js/blueprint.css 与源码一致。当前Web PID **604659**、固定4178；backend仍为 **599625**，未重启，官方环境未动。
- 实际浏览器验证目录14个模型匹配、节点页显示控件、手机宽度>120px且无横向溢出、正常Chat控件恢复原位置、0 page errors；没有创建正式home测试会话。截图 `/tmp/codex2-blueprint-model-controls-live.png`、`-live-mobile.png`；双角色与节点详情截图在frontend/test-results对应model-controls用例目录。
- 使用说明已更新 docs/blueprints.md。未commit/push，无残留构建/浏览器测试进程。

## Chat / Blueprint 隔离修复与 agent 建图入口（当前最新）

- 用户发现 Chat 的隐藏会话出现在 Blueprint，并质疑只能手动创建 task。已确认两个真实问题：两模式共用 hiddenProjects/collapsedProjects 存储键；restoreProject 直接合并 thread/list/registered rows，漏过模式筛选。
- `app.js` 现在让 Blueprint 独立使用 `codex.web.blueprint.hiddenProjects` / `collapsedProjects`，原 `codex.web.hiddenProjects` / `collapsedProjects` 留给 Chat，旧数据不复制到 Blueprint。storage 事件也按当前模式隔离。
- Blueprint 恢复目录只从 workflow.sessions 分页索引取对应目录的 primary designer；Chat 恢复仍查 thread/list，但候选先经过绑定筛选。renderThreads 增加模式过滤；Blueprint openThread 在 resume 前核对持久图绑定和角色，拒绝普通 Chat 线程或其他图/角色直接成为当前 agent。
- 空图主入口改为 **Plan with Blueprint agent**，点击打开 Blueprint 角色并聚焦输入框；手工 Add task 降为辅助入口。蓝图 agent 职责明确要求用户请求规划/拆任务/修改计划时通过 blueprint_apply 保存节点和依赖，纯文字不更新画布；问题询问不强行改图。规则 marker 从 version2 升至3，既有会话下一轮也能更新职责。
- 实际建图链路是模型 blueprint_read → blueprint_apply → SQLite 事务 → workflow/updated → 画布增量更新；未加入文本计划解析器，也未实现可靠执行调度。
- 新增回归覆盖：两模式隐藏/折叠、跨模式 storage、两边恢复列表过滤、禁止直接把 Chat thread resume 成 Blueprint agent、后台 agent 更新节点和连线时画布自动更新且无手工 apply 请求。此前集成测试中的回 Chat 菜单步骤补等 session 自动恢复完成，避免既有 closeDialog 时序影响测试。
- 最终相关前端 **56项通过**：`/tmp/codex2-blueprint-isolation-tests-final.log`；扩展26项通过：`isolation-extension.log`。增强真实 app-server smoke：模拟模型自动一次创建 task+gate+依赖，验证持久化/冲突/角色恢复和新指令，1项通过：`isolation-smoke.log`（均带codex2-blueprint-前缀）。这不是远端真实模型的决策质量测试。
- `/usr/bin/python3.11 scripts/build-codex2.py` 全套串行构建成功（`/tmp/codex2-blueprint-isolation-build.log`）。重启前确认 DIY 唯一 loaded thread idle；当前 Codex2 backend PID **599625**、4178 Web PID **599663**。官方环境未动。
- 实际服务 app.js/blueprint.js 与源码逐字节一致；真实浏览器验证 Chat 隐藏状态不进入 Blueprint，恢复 Blueprint 不请求 thread/list、不修改 Chat 偏好，0 page errors。验证浏览器用隔离 localStorage，正式 home 未创建测试会话。截图 `/tmp/codex2-blueprint-isolation-live.png`。
- 本轮没有 commit/push。下文旧 PID/说明为历史记录。

## Session 工作台与双 agent（当前最新，优先于下文）

- 用户纠正：需要类似 VS Code + AI 插件的会话工作台，能与蓝图 agent、监工交互；项目/session 管理必须与 Chat 一样。蓝图不是先建文档/模板再建独立运行的主导航。
- Web 现在直接移动并复用 Chat 的真实 `.sidebar`（项目分组、新建目录选择、搜索、隐藏、归档、批量删除、账户/设置/主题），Blueprint 的旧导航 DOM 仅隐藏保留以兼容独立组件测试；生产不渲染旧隐藏节点/文档列表。
- 一个用户 session 的身份是 primary designer thread；URL/sessionStorage 使用这个真实 thread id。内部 blueprint id 是图资源，旧 URL 的图 id 仍可恢复。每个 session 自己有图以及 Blueprint agent、Supervisor 两份真实持久会话；切换独立草稿、历史、模型/权限控件，不把 Supervisor 当成第二条顶级 session。新建只选择目录，不再要求另填蓝图标题/目标表单。
- workflow DB schema 3：designer 绑定增加 immutable `role`（默认 designer、可为 supervisor），原 v2 图、历史和绑定保留。Store/Handle/app-server 支持 role-aware bind/designers，恢复时注入对应 developer 规则。两角色共用原 blueprint_read/apply 的实际读基线、字段权限和冲突检查；未改 collaboration reserved schemas。
- `workflow.sessions {after?,limit?}` 为全项目 workspace session 索引，一张图只返回 primary designer，排除监工和历史重复 designer，分页最多100条；前端6并发读取当前 thread 元数据，过滤归档/搜索并保留分页。普通模式仍按真实绑定排除这些会话。
- 主编辑画布 + 右侧 Agents 的 Blueprint agent/Supervisor 切换；恢复了 Subagents/changes 等实际聊天控件。发送给任一 agent 前保存用户图编辑，失败保留提示词/草稿，不对旧图继续发请求。归档/删除用户 session 会处理两种角色，活动角色先停；删除后不会从残留图自动复活会话。
- More blueprint actions 新增导出当前定义（含本地编辑）与 Import into new session。导入选择目的目录、建立新图和新会话，保存图；不携带旧对话、thread id、运行身份、权限或凭据。工作区路径仍是显式声明，迁移后需检查。导入保存失败保留新 session 和草稿供修复。
- **边界**：Supervisor 目前由用户消息激活，可使用共享图工具和常规 collaboration 工具协调已授权工作。还没有事件自动唤醒、可靠调度器、RunPlan/Attempt/Artifact、运行代次保护、自动工作区准备；不能称这些已完成。本文设计文档仍包含后续设计。TUI 仍默认 designer 入口，没有新增监工 UI。
- 本轮验证：领域32项 + 扩展26项全部通过（含v2迁移、role持久恢复、session索引、共享图编辑）；相关前端最终50项通过，包括跨目录、新建、角色草稿/历史、删除、发送前保存及失败保留、导入导出、移动端、正常模式/全局设置回归。日志 `/tmp/codex2-blueprint-agents-domain.log`、`final-tests.log`（均以codex2-blueprint-agents-为前缀）。
- `scripts/test_blueprint_smoke.py` 已增强，临时 home + 模拟模型走真实 app-server 的两角色提示词/工具/重启恢复和session索引，1项端到端通过，`/tmp/codex2-blueprint-agents-smoke.log`。
- 用 `/usr/bin/python3.11 scripts/build-codex2.py` 构建 CLI/Web/Code Mode host（Python3 默认3.10没有tomllib）。`-j1`、target `~/.cache/codex-target`，无 TUI 测试全编译。最终构建日志 `/tmp/codex2-blueprint-agents-build-final.log`；最后前端修正仅重建 Web。
- 重启前确认 Codex2 backend loaded sessions=[]。当前 Codex2 backend PID **590541**，Web PID **591708**，固定4178，socket/home仍是 `~/.codex2`。官方 Codex 未动。实际服务4份资产与源码逐字节一致；真实页面索引/设置/明暗/移动端/Chat切换通过，0 page errors，未向正式home创建测试会话。实时截图 `/tmp/codex2-blueprint-session-live{,-dark,-mobile}.png`；当前真实索引可见session为0，带内容的双agent截图来自mock集成测试，不能混称真实多agent运行验收。
- 构建与测试进程均已结束。没有commit/push，本轮保留所有先前未提交工作。下文旧布局、PID和“只有设计agent”的说明均为历史。

## Blueprint studio 界面重整（最新）

- 用户反馈蓝图 Web UI 难用，已重整为画布优先的独立工作台；普通模式和底层设计协议保持现有行为。
- 左栏保留项目目录折叠选择、独立蓝图 sessions、可折叠任务目录，底部放账户/连接/设置/主题。右栏为可关闭的设计对话、节点、蓝图、工作区、依赖五个页签；依赖表单不再占用画布。
- 顶栏保留可重新打开左右栏的按钮、Add task/Save/Design chat，Discard/Undo/Publish 移入更多菜单。右侧收起不会销毁唯一聊天 DOM、运行中的对话或草稿。窄屏使用覆盖面板并互斥，跨入窄屏时默认收起两栏。
- 新增可操作的空状态、灰色点阵、简约图标、完整明暗主题；Fit 和初次展示限制放大到 1.2，避免少量节点被放到非常大。
- 本轮主要代码为 `web-ui/static/blueprint.js`、`blueprint.css`、`app.js`，并更新组件/聊天联动测试与 `docs/blueprints.md`。沿用先前未提交修改，本轮未 commit/push。
- 相关前端 46 项全部通过，最后的 Fit/响应式修正后针对性 6 项通过；检查了空页、节点详情、实际聊天组件、深色图、移动端面板截图。完整 Blueprint 域/TUI 功能未重新运行，本轮仅改前端。
- 仅 `cargo build -p codex-web-ui --bin codex-web -j 1`，target 仍为 `~/.cache/codex-target`。新版 Web 已部署到 4178，PID **577084**；既有 DIY app-server PID **565713** 未重启，官方环境未动。
- 实际服务的 blueprint.js/blueprint.css/app.js 与源码逐字节一致。真实浏览器连接、侧栏重新打开、总设置、主题、Normal mode 返回均通过，0 page errors。实时截图 `/tmp/codex2-blueprint-studio-live.png`、`/tmp/codex2-blueprint-studio-live-dark.png`；正式 home 未写入测试蓝图。
- 编译和浏览器验证均已结束，无残留测试/构建进程。下文旧 PID 与旧布局是历史记录。

## 独立蓝图模式（本轮更新）

- 用户要求蓝图单独页面，与普通模式切换，蓝图按session管理。
- Web `/blueprints?project=...&session=...` 独立页面，普通页Chat/Blueprint切换；每份蓝图一份图+专用设计对话，Conversation tab直接复用唯一聊天main-panel，不新建iframe。
- URL恢复选中蓝图，模式切换保存各自聊天草稿，普通模式恢复之前普通thread；项目目录独立记忆。
- Store新增只读 `bindings {thread_ids}` 批量识别真实蓝图绑定，普通列表/搜索/分页和项目批量删除排除蓝图线程，不以标题判断。
- Controller支持pageMode、挂载点、conversationHost/globalControlsHost、同步session切换通知、onSelect异步串行、URL初始id、无项目页和目录选择；旧dialog仅用于兼容独立测试，不是生产普通入口。
- 本轮验证：Store30项全部通过（`/tmp/codex2-blueprint-page-domain.log`）；蓝图独立组件34项+聊天模式隔离/既有项目设置等8项，共42项通过（`/tmp/codex2-blueprint-page-final.log`）；真实app-server模拟模型端到端通过（`page-smoke.log`）。普通模式/蓝图模式切换、独立草稿、reload重用thread、批量删除隔离及设置按钮均有联动覆盖。
- `scripts/build-codex2.py` 构建成功。直接cargo build曾因feature集合不同重编依赖，已停止改用标准构建器，无残留编译。
- 重启前确认唯一已载入线程为空闲；已仅更新Codex2共享后端和4178 Web，当前Web PID565751，backend PID需ps核对。实际 `/blueprints` 返回200、app.js与源码完全一致、真实浏览器独立页面0 JS错误，Normal mode切换成功，截图 `/tmp/codex2-blueprint-page-live.png`。官方Codex未动。下文旧PID/恢复点是历史记录。

## 继续实现后的状态（优先于下文历史交接）

本轮最终验证与运行状态：

- 最终领域26项+扩展25项通过，含自动安排新节点位置；协议一致性4项通过。
- 完整相关前端30项：新增功能全部通过，既有footer布局浮点断言差0.000006像素失败一次；该项单独重跑通过。另补设计会话已删除时的恢复路径，独立回归通过。
- 最终独立蓝图前端20项全部通过。500节点mock基线在输入优化后为输入分派p95约4ms、输入到帧p95约16.1ms、一次摘要更新约90.5ms。仅mock单更新/输入，不是多agent运行或长时间验收。
- 新增按项目订阅的 `workflow/updated` 摘要流，32条有界广播、lag重同步、关闭/断线取消；Web订阅成功后只做30秒恢复刷新，失败退回有界轮询。仅移动位置/发布不会令模型重读设计；语义改变才提醒。
- TUI全测试二进制编译RSS接近6GiB，已主动停止并确认进程退出；`cargo check -p codex-tui --tests` 已通过，结果在 `/tmp/codex2-blueprint-tui-check.log`。不能宣称TUI测试已执行通过。
- 最终串行管线全部成功：stable/experimental协议重生成、协议一致性4项、领域26项/扩展25项、`scripts/build-codex2.py` 构建CLI/Web/Code Mode host、`scripts/test_blueprint_smoke.py` 端到端1项（2.920秒）。日志分别为 `/tmp/codex2-blueprint-schema-final.log`、`schema-experimental-final.log`、`schema-verified.log`、`tests-final-verified.log`、`build.log`、`smoke.log`（均带`codex2-blueprint-`前缀）。没有未结束的编译管线。
- 协议新增通知及Python SDK均已重新生成。重启前确认Codex2后端loaded=0，随后仅更新Codex2服务：后端PID547592、Web PID547630，固定4178，socket仍为 `~/.codex2/app-server-control/app-server-control.sock`。官方~/.codex后端未动。
- 4178实际返回的blueprint.js与源码SHA256一致；真实浏览器打开蓝图工作区成功，页面错误0，无错误状态。截图 `/tmp/codex2-blueprint-live.png`。未创建测试蓝图到用户正式home，模拟模型数据均在临时home。
- 已确认cargo/rustc/Playwright/模拟app-server均退出；保留的只有正常服务。最新可用内存约6.2GiB（WSL总7.8GiB）。

- 用户已授权开始实现，第一阶段代码已落盘；本轮未要求 commit/push，不自动提交。
- 新增 `codex-rs/workflow/`：SQLite 持久定义、原子操作、字段基线合并、DAG/引用约束、不可变发布、持久撤销栈、设计线程绑定和有界事件分页。
- 新增 `codex-rs/ext/workflow/`：仅绑定线程可用的 `blueprint_read` / `blueprint_apply`；宿主管理真实读基线、未见字段保护、动态角色说明、压缩/回溯恢复；不改 reserved collaboration schemas。
- 新增共享 app-server `workflow` RPC；新 Web 资产 `blueprint.js` / `blueprint.css`；工具栏和 `/blueprint`、`/workflow` 入口、独立画布、草稿冲突恢复、逻辑工作区、绑定设计对话。
- 新增 TUI `/blueprint`（别名 `/workflow`）：项目蓝图列表、节点/依赖编辑与检查、undo/publish/bind；失败输入可用 `/blueprint recover` 恢复。TUI 当前手动刷新，工作区只查看。
- 不包含调度器、实际节点执行、workspace目录创建、RunPlan/Attempt/Artifact 或监工。这些仍按设计文档第二、三阶段实施，不得把 publish 解释为运行。
- 使用说明 `docs/blueprints.md`；领域和工具具体契约分别在两个新 crate 的 README。
- 已验证：新版领域26项、扩展25项、协议一致性4项通过；TUI及测试代码类型检查通过；最终独立蓝图前端20项全部通过，既有模块联动回归记录见上述恢复点。500节点mock回归验证无重布局、保留编辑与视口，不能冒称真实20 agent执行性能达标。
- 补充回归脚本 `scripts/test_blueprint_smoke.py`，用临时CODEX_HOME和本地模拟模型验证真实app-server、工具、冲突及冷恢复。后端/TUI构建与该脚本最终结果以本轮末尾更新及 `/tmp/codex2-blueprint-*.log` 为准。
- Rust继续 `-j 1`，target `~/.cache/codex-target`。4178已启用这轮新后端与Web资产；后续更新前仍需重新核对活动线程，不能盲停服务。

更新时间：2026-11-28。工作目录：`/home/0rb1t/.codex/worktrees/c9c7/codex`。

## 当前状态与用户最新要求

- 完整设计已写入 `docs/blueprint-workflow-design.md`，包含蓝图共同编辑、监工、动态变更、工作区准备、Web 展示与性能。
- 蓝图工作流尚未实现：没有新增调度器、数据库、模型工具、RPC 或前端蓝图工作区。不能把现有任务图查看器当成已实现的蓝图编辑器。
- 用户本轮要求：保存临时交接文档，commit 并 push 先前模块修改，然后准备 compact。不要趁本轮开始大规模实现。
- 已有工作目录是 detached HEAD。提交前 HEAD 与 `codex2/main` 均为 `4a90a13765d4fa2530d91bdd06aac4cb368aa94c`；推送目标为用户仓库 `codex2` remote 的 `main`，不是官方 `origin`。
- 已有偏好与跨 provider 恢复代码已提交为 `71fd73cd8f`（61 文件）。本设计和交接另作提交。最终提交与推送结果以 `git log -3`、`git status`、`git ls-remote codex2 refs/heads/main` 核对，不在交接文件预填尚未发生的 commit ID。

## 优先阅读

1. `docs/blueprint-workflow-design.md`：本功能当前设计依据，末尾有实施阶段和验收场景。
2. `docs/user-preferences.md`：已实现偏好模块的使用说明。
3. `docs/cross-provider-resume.md`：最新跨 provider 恢复规则与兼容性边界。
4. `docs/task-graph-design.md`：既有任务图设计与历史检查点；有被后续决定替代的旧规则，不可照旧文档恢复硬性 rewind 禁止或频繁整图注入。

`USER_PREFERENCES_HANDOFF.tmp.md` 保留历史交接，开头已追加最新状态；其后“尚未实现”等描述是早期记录。

## 已确认的产品方向

蓝图是用户与蓝图 agent 通过对话和直接画布操作共同编辑的持久结构。用户直接编辑与 agent 工具修改走同一后端；完整批次提交后实时更新，不把半截流式 JSON 渲染成正式节点。

职责：

- 蓝图 agent：理解需求，构造与调整任务、依赖、角色、工作区、成果及验收。保持节点数量和工具参数简洁，不能机械地堆多层 agent。
- 监工 agent：按事件或用户问询激活，掌握运行全局，具有已授权范围内的暂停、重试、返工、替换 agent、局部改计划及增加验证的实际权限。默认不为每次协调请求用户确认。
- 执行器：可靠调度、事务、资源与预算、派发幂等、停止确认、结果接纳、恢复。确定性工作不交给模型反复判断。
- 节点 agent：执行独立任务，默认不轮询全图，不为每个工具步骤记账。

监工必须能够跨节点取证、判断阻塞或成果矛盾、选择处理方式并验证效果；管理动作与证据可查看。它不是工具审批 Guardian，不靠模型口头说“已暂停”代替回执。

## 蓝图内容与节点编辑

- 蓝图：总目标/交付/验收、项目绑定、任务/依赖、输入输出、角色预设、工作区方案、并发/预算/重试、人工约束、监工授权、版本与变更记录。
- 初始节点类型：Task、Gate、Group。普通依赖为 DAG，返工以有界的新尝试表达。
- 节点可改：目标、范围、输入/输出、验收、角色/模型/effort/skills/工具/MCP/权限、工作区、依赖、超时预算和展示。
- 可增删、复制、分组、拆分、合并、插入中间检查。复制只复制定义，不复制活动执行、成果有效性和运行身份。
- 执行依赖与成果来源分开：插入检查节点不意味着下游自动读取检查后的成果，需要明确选择。
- 事实状态不可通过表单直接改成成功；使用重试、重做和验收等控制动作。

## 运行中变更与冲突边界

核心对象分开：Blueprint 定义、RunPlan 生效计划、Attempt 实际执行、Artifact 不可变成果版本。草稿不静默热改正在执行的任务契约。

- 展示变更立即生效。
- 运行目标/验收/输入变化默认停止旧尝试，创建替代尝试；也支持当前尝试结束后应用、发送明确补充。
- 补充消息区分排队、进入模型输入、agent 回应；收到不等于正确理解。
- ChangeSet：计算影响 → 冻结受影响派发/结果接纳 → 停止旧尝试及子树/工具 → 确认 → 切换计划/代次 → 派发。
- 无关节点继续，重叠变更串行；用户取消优先于排队自动动作。
- 迟到旧结果只进入旧尝试，不能覆盖新状态或解锁下游。
- `stop_requested` 与 `stopped` 分开，未确认停止不能在冲突资源上盲目重派。
- 用户/agent 同字段编辑冲突不静默覆盖；基线由宿主自动捕获自实际观察，不让模型填写 UUID/版本，也不能写入时偷读最新版本假装模型知道。
- 数据库可保证状态一致性，但不能承诺 shell、文件合并、外部写入绝无冲突。未知副作用需核对。
- 对话 rewind 不被工作流阻止，不自动撤销已执行控制操作；有相关变化时在下一请求恢复有界当前事实。

## 自动工作目录

用户只选一次项目目录。蓝图 agent 在设计期声明逻辑工作区，并给节点选择：项目只读、隔离源码、独立资料目录、显式共享或指定已有目录。

默认派发前由宿主按需创建实际目录，状态可见；需要设计期操作文件时可显式提前准备。不要让 agent 用 shell 随意建目录后靠聊天登记。

- 写代码使用自动 worktree；资料任务创建小型独立目录，不复制全仓库。
- 工作区策略继承不等于复用同一份可写源码；共享必须显式并协调资源。
- 子 agent 默认继承所属尝试工作区，必要时再申请独立分支。
- 复用 Cargo 等全局缓存，不为每个 agent 创建虚拟环境。
- 模型并发与编译/索引/安装等重型工具并发分别限制，避免 WSL 内存耗尽。
- 活动任务、待集成修改、未核对副作用和用户保留目录禁止自动清理。

## Web 结构与性能要求

Web：左侧项目/蓝图/运行，中间画布，右侧节点详情/蓝图对话/监工对话，另有工作区/成果/事件列表。节点卡片只放短标题、状态、角色、耗时与数量；全文按需打开。

性能是第一阶段的基础设计，不是最后优化：

- 默认只订阅当前运行摘要；打开详情/会话才订阅相应 token 和工具流。
- 必须后端过滤，不能先把所有 agent 输出送到浏览器再丢弃。
- dirty 节点批次更新，状态变更不重布局、不重建全图、不联动主聊天全文解析。
- 现有 `agents.js` 有动画帧合并，但列表重建 innerHTML，`app.js` 的 agent onChange 在部分情况下触发主聊天重渲染；这是待测放大路径，不能称已确认瓶颈。
- 不为每个节点挂一份完整 iframe/隐藏聊天 DOM，详情与文本缓存按字节和条数有界。
- 大日志分页，Worker 承担适合移出的计算，事件队列有界，控制回执优先，序号/游标支持补拉。
- 新摘要投影不逐 token 复制整个 transcript 到工作流数据库。
- 性能目标尚未实测：20 agent × 50 delta/s、500 定义节点/约100可见节点、万节点折叠搜索、10 MiB 单工具输出；交互 p95 ≤100ms、负载画布帧 p95 ≤33ms、本地关键状态提交至展示 p95 ≤300ms。需持续与两小时测试。
- 滚动位置、缩放、编辑输入和工具展开要保持；避免之前 Working 高度变化导致滚动轨道反复拉长的问题。

## 现有实现的入口与架构约束

- `codex-rs/task-graph/src/`：所有权、成果、绑定和执行代次。当前 JSON 文件锁存储有大小上限，不能承载无界工作流日志。
- `codex-rs/ext/task-graph/src/lib.rs`：模型工具与低干扰上下文注入。
- `codex-rs/core/src/agent/api.rs`、`control/`：AgentControl；需要可信编排适配、停止子树和工具确认，不假设监工天然拥有兄弟 agent 权限。
- `codex-rs/worktree/src/lib.rs`：已有 WorktreeManager 创建能力；没有现成的完整工作流绑定/输入快照/清理服务。
- `codex-rs/web-ui/static/graph.js`：现有 Cytoscape 查看器可借鉴，尚非完整蓝图编辑器。
- 拟议 `workflow/` 领域层与 `ext/workflow/`；通过窄执行 trait 避免与 core 循环依赖，app-server 组装。
- 拟议 SQLite 保存工作流权威状态，任务图为带事件来源的记忆投影，通过 outbox 协调，不伪造 JSON 与 SQLite 跨存储原子提交。
- 保留 `collaboration.spawn_agent`、`followup_task` 等模型保留 schema 原样；新能力独立 namespace，避免此前 API reserved function schema 报错。
- 公开派发任务描述需要持久记录并用于 UI，不能只传图节点后让子 agent 猜任务，也不依赖解密远端私有信息。

## 先前模块与验证、运行状态

偏好模块已经实现：独立持久存储、global/project/session、类别按需加载、自动/手动提取、压缩恢复、回溯/fork/子 agent、TUI `/prefs`、Web Settings → Preferences。说明与测试依据见 `docs/user-preferences.md` 和旧交接开头。

跨 provider 恢复已实现：冷恢复使用当前有效 provider，旧 provider 删除也不阻止；切换不复用旧 provider 的模型/effort 等默认。已加载线程保留连接，重启/卸载再恢复才应用当前默认。保留组织策略、无效显式配置校验。跨服务不保证密文历史等协议兼容。

已完成验证记录：

- 偏好存储/提取 20 项、扩展 4 项，协议生成一致性 4 项通过。
- 偏好前端完整回归曾 111/112 通过，既有 footer 浮点边界单独重跑通过；没有把它写成完整无失败。
- 本地模拟模型验证偏好 CRUD、类别加载、实际注入、提取及下一请求刷新；未验证真实远端模型提取。
- 跨 provider 后端 14 项策略测试、7 项元数据恢复测试、前端3项、完整假 API 续聊测试通过。
- CLI、Web、Code Mode host 已完成构建，最新记录 `/tmp/codex2-provider-build.log`；模拟续聊 `/tmp/codex2-provider-smoke-final.log`。
- 本轮提交前补跑 5 项前端检查全部通过：偏好已载入/待生效版本、无会话全局管理与错误恢复、footer 布局、隐藏项目恢复、跨 provider 列表。

运行约束：

- 官方 Codex 不动，Codex2 使用 `~/.codex2`，共享 socket `~/.codex2/app-server-control/app-server-control.sock`，Web 固定 4178。
- 2026-11-28 新 CLI 位于 `~/.cache/codex-target/debug/codex`，新版 Web 已复制到 `~/.cache/codex-web-ui/bin/codex-web`。
- 当前运行后端 PID 190765、Web PID 190891 仍为此前启动的旧进程，跨 provider 新改动尚未通过重启使当前服务生效。不要仅刷新网页就宣称部署完成，重启前重查 PID 与活动任务。
- 用户本轮只要求文档与提交推送，没有要求重启服务。
- Rust 构建使用 `-j 1`、`CARGO_TARGET_DIR=/home/0rb1t/.cache/codex-target`，不留下无用 cargo/rustc 进程。

## 后续实施顺序

1. 先确认用户要开始实现，再做蓝图共同编辑、逻辑工作区、原子修改/冲突、事件与前端性能基线。
2. 可靠执行、输入/成果版本、宿主工作区准备、暂停和恢复；有相应隔离保护后才开放并行写代码。
3. 运行变更、旧结果隔离、停止子树、监工智能管理。
4. 完善集成、模板、资源与预算和智能/性能评测。

不要未经用户要求推倒既有任务图或偏好模块。用户反复强调简洁、少额外参数、少读图、少打扰正常 agent，维持这些原则。
