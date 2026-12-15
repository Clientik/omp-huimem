<p align="center">
  <img src="../assets/huimem.png" alt="huimem" width="392">
</p>
<h1 align="center">omp-huimem</h1>
<p align="center">为 oh-my-pi 保存项目决策、原因与下一步工作。</p>
<p align="center">
  <a href="../../README.md">English</a> · <a href="README.ru.md">Русский</a> · <strong>简体中文</strong>
</p>

在不同会话之间保留项目知识，无需运行第二个模型。当前事实保存在可读文件中，证据和版本历史保存在本地 SQLite 中。只需一个 OMP 扩展，无需独立的记忆服务器、向量嵌入服务或单独的记忆模型；可选的整理器只是当前会话模型的一次旁路请求。

> **v0.11.1。** 验证及其限制见 [VALIDATION.md](../VALIDATION.md#release-0111)。暂不支持原版 Pi。这个插件帮助恢复和检查上下文，但不能消除模型幻觉。

## 适合谁？

适合使用 AI 开发项目、不想在每次会话中重新解释架构的开发者。尤其适合主要本地模型已经占用可用算力的环境。

- **知识与代码放在一起。** 事实、决策和任务可以人工阅读、修改，并通过 Git 管理。
- **可检查的证据。** 记录必须引用消息或文件中的真实文本；消息 ID 和文件哈希由代码提供。
- **保留修订历史。** 修改会创建同一记录的新版本，不会悄悄覆盖旧版本。
- **明确标记过期信息。** 来源或核心文档变化后，旧记录标记为 `STALE`，需要重新检查。
- **有上限的上下文。** 自动注入的记忆块最多为 9,000 个字符：规则、规范文件清单，以及与问题相关的记录；需要时由代理读取完整来源。

## 安装

**v0.11.1 新增紧凑学习视图。** 终端状态行显示已整理消息数与初始队列总数、已保存的版本数、当前操作和剩余消息数。
整理成功的工具调用不占用聊天区，按 `Ctrl+O` 可展开详情；错误仍然可见。`/huimem auto status off` 关闭状态行，不改变学习设置。

**v0.11.0 新增记忆质量检查。** `/huimem quality [id]` 在本地查找待确认的建议、相似记录和潜在冲突。`/huimem quality review <id>` 请当前会话的模型对照原始证据检查记录的含义。两条命令都不会修改记录。每轮学习结束后会显示结果和剩余队列；自动学习跟不上新增消息或其他插件版本更改了已打开数据库的版本标记时，插件会发出提醒。下一轮不再重复发送以前的学习包。

**v0.10.1：** `/huimem on` 和 `/huimem init` 直接在确认消息中提示如何启用自动学习，避免命令结果覆盖单独的通知。

**v0.10.0：批量整理积压消息与自动学习。**

- `/huimem learn all` 按启动时的队列逐包整理，每包占用主模型一轮，大队列可能消耗较多令牌。
  没有确认就不会进入下一包。`/huimem learn stop` 在当前包后停止，Esc 中断当前轮；再次运行可续接。
- `/huimem learn preview` 统计包数和字符数，而非令牌。`/huimem learn all 10` 最多处理十包。
  `/huimem learn report` 汇总已确认的整理结果。`/huimem usage` 根据保留的日志统计已提供、再次读取和过时的项目记录，不代表模型实际采纳。
- `/huimem auto learn on 5` 每完成五次交互式用户请求整理一包（1–1000，省略数字时为 5）。
  默认关闭，独立于整理器；`auto all on` 不会启用。用 `/huimem auto learn off` 关闭，
  `/huimem learn status` 查看进度，不调用模型。
- `/huimem auto learn smart 5` 不把简短确认计入请求阈值，但仍保留原文。修改三个不同文件、完成一个阶段、修改后重新通过失败的检查或对话达到 6000 字符时，可提前整理一包。
- 自动学习关闭时，终端会提示如何启用，每个进程中每个项目仅提示一次。提示不会调用模型或更改设置。`/huimem auto reminders off` 同时关闭此提示和其他保存提醒。
- `decision/rejected` 保留用户明确否决的原话。更正使用原 ID；例外需指定 `exceptionTo` 和更窄的 `when.paths`。访问相关文件时会提示否决记录和过去先失败、修改后通过的检查，不推断故障原因。
- 兼容严格工具模式中的空字段及 Wiki 和文件引文中的 Windows 换行，仍验证来源和哈希。

**v0.9.4：保留原始表单及回答之间的 `source.answers` 关联。**
用户可通过 `/huimem sync --recover` 先备份冲突的 `RECORDS.md`，再发布本地数据库的快照；
普通 sync 不会覆盖外部修改，也不会把 Markdown 导入为证据。重复 learn 不会启动第二次整理，
同一整理批次内的完全相同记录会被跳过。数据库 schema 2、历史、来源权限及检索规则保持不变。

**v0.9.3：恢复与隐私修复，架构保持不变。**

- **长文件列表不再隐藏失败检查。** 工作日志仍使用原有上限，优先保留当前任务和最新失败，
  不截断单条记录，并明确标记省略。
- **准确记录工具结果。** 虚拟工具设备不算项目文件；显式退出码 `0` 的成功检查也会替换先前失败。
- **修复过期的压缩提醒。** 只有当前使用量超过估算阈值才提醒；跳过压缩后的第一次上下文，
  因为宿主此时可能仍报告旧使用量。
- **有界的升级提示。** 只注入最近三个版本的说明，明确标记更早的省略；完整历史保留，
  不再挤出当前规则和相关来源记录。
- **Telegram 机器人凭据。** 新捕获会遮盖令牌，包括 API URL 中的令牌；新记录不能复制这些值。
  不重写旧历史；过滤仍是启发式。
- 既有日志、检查点、文件新鲜度、整理器和 STALE 机制保留；存储模式 2、限制和模型调用数量不变。

**v0.9.2：可见、可配置的自动化，注册表更少杂项。**

- **自动化设置。** 整理器、工作日志、文件提示、保存提醒和状态栏默认全部开启，可在 `/huimem` →
  *Automation* 中或用 `/huimem auto <名称>|all on|off` 逐项关闭；`/huimem auto` 列出每一项的作用和代价。
- **状态栏。** OMP 底栏显示 `huimem 12 rec · 2 proposed · curator`：通知消失后仍能看到等待你确认的提议。
- **检查点会列出其后被修改的文件：** `[changed since this checkpoint: …; recheck claims about them]`，
  其中的“测试通过”不再被当作当前状态。
- **注册表更少杂项。** 创建时即为已完成的任务是本次运行的工作报告：其文本写入检查点摘要，而不是注册表。
  没有摘要的记录会保存但不写检查点，不再被拒绝；重复提交相同内容不算版本冲突。在六个没有新知识的任务上，
  保存的记录从 9 条降到 2 条。

**v0.9.1：检查过什么、检查是否仍然有效，以及如何修复。**

- **通过的检查。** 编辑之后成功的 `bash` 检查（`bun test`、`npm run typecheck`、`cargo clippy`、
  `make check`…）会连同本次运行到那时修改过的文件哈希一起记录。日志显示 `files unchanged since`
  或 `changed since: <文件>; rerun before relying on it`。同一命令之后的成功会移除先前的失败，
  之后的失败会移除先前的成功。读取、git、超时和转入后台的命令不算检查。思路来自
  [MemTrace](https://arxiv.org/abs/2610.04838)；仅用于导航，不是证据，也不是注册表记录。
- **压缩之后**，即使已保存检查点，记忆块也会显示被压缩运行的日志：摘要可能早于最后一次观察到的检查。
- **来自已观察修复的流程。** 若同一检查先失败后通过，且被检查的文件未再改动，整理器即使在检查点
  之后也会运行，并可提出一条 `procedure`（症状、原因、修复、适用条件）。其引文必须出自代理本次请求
  中自己的回复，因此只能是 `proposed`。代码追加观察到的验证结果，并将记录固定在被检查文件的哈希上：
  这些文件变化后记录变为 STALE。思路来自 [REM](https://arxiv.org/abs/2610.27377)。
- **整理器等待时间符合 OMP 处理器 30 秒预算：** `-p`/RPC 和压缩前均为 25 秒（压缩前原为 45 秒）。
  更慢的回答会被报告，不会保存。
- **STALE 匹配会带出新的依据。** 若匹配记录因其依赖的记录发生变化而成为 STALE，记忆块会加入该依据的
  当前版本，并标注 `relation: "changed basis of STALE <id>: version a -> b"`；其他关联行标注
  `basis of <id>` 或 `linked from <id>`。在同一项目上，0.9.0 根据过期决策回答“CSV，客户要求”，
  本改动后模型依据新的依据回答 JSON。思路来自 [MemDerive](https://arxiv.org/abs/2610.25373) 和
  [QEMem](https://arxiv.org/abs/2610.22668v1)。
- **“触及文件时执行”的任务。** 任务可带 `when={paths:["src/db/*.ts"]}`（1–5 个项目内路径通配）。
  任务未完成时，一次请求中首次读取或编辑匹配文件会以 `MEMORY_INTENTION_DUE` 开头：时机由代码判断，
  做什么由模型决定。一次性任务随后保存为 `done`，长期规则保持打开。思路来自
  [Prospective Intention Store](https://arxiv.org/abs/2609.01272)；不支持按时间提醒。
- **问题类型决定同分匹配的先后。** 在所有既有信号都相同的匹配中，“如何/步骤”优先流程，“为什么”优先决策，
  “下一步/状态”优先任务和未决问题（同时识别俄语和英语提示词）。此前由 ID 字母序决定：在 24 条同等匹配的
  决策和事实中，0.9.0 没有显示部署步骤，新版本把流程排在第一。思路来自
  [MemoType](https://arxiv.org/abs/2610.11573)，但没有其训练的路由器。

**v0.9.0：记忆不再取决于模型是否记得保存。**

- **修复：代理忽略任务。** 此前所有版本都把记忆块放在用户请求之后。在 OMP 18.12.6 上用 Opus
  以 `-p` 运行时，模型回应的是记忆块（"I'm ready. What would you like to work on?"），什么也没做；
  不加载插件时同一请求正常完成。现在记忆块放在最新用户请求之前，请求始终是最后一条。
- **自动工作日志。** 代码从工具调用中记录 todo 进度、修改的文件和失败的命令。若一次运行结束时
  没有保存检查点，下一次运行会看到 `AUTOMATIC WORK JOURNAL`；代理自己保存的检查点会取代它。仅用于导航。
- **整理器，默认开启。** 在“有改动但未保存”的回合之后以及压缩之前，对会话模型发一次旁路请求
  （`runEphemeralTurn`，在保留提示缓存前提下的最低推理强度），列出你自己消息中的持久事实和决策。
  代码逐字查找包含该引文的用户消息，编造的引文会被丢弃。记录以 `auto:<slug>` 保存，状态只能是
  `proposed`，从不标为已接受，也不写检查点。代价是每个这样的回合多一次针对已缓存对话的模型请求；
  `/huimem curator off` 可关闭。
- **在压缩之前提醒。** 接近估算的压缩点时，记忆块在每个压缩周期内提示一次 `CONTEXT_NEARLY_FULL`，直到代理保存。
- **待整理提示。** 旧版在积累 30 条未整理消息后才提示；从 v0.10.0 开始，启动时即可看到启用自动学习的命令。
- **每个项目只有一套记忆。** `/huimem init` 在项目 `.omp/config.yml` 中设置 `memory.backend: 'off'`，
  已有文件也会处理：只改一行，注释和其他键保持不变。OMP 自带的 `local` 并不等于关闭：它会注入最多
  5,000 token 的摘要并在后台调用模型。全局配置由你决定。

**v0.8.7：开箱即用。**

- `/huimem init` 在新项目的 `.omp/config.yml` 中写入 `plan.defaultOnStartup: false`。
  若启动即进入计划模式，OMP 18.12.6 会在插件加载前记下工具集，批准计划后恢复的工具集中没有
  `project_memory`。请用 `/plan` 或 Shift+Tab 进入计划模式。已有项目不会被改写，见[修复方法](../GUIDE.md#tool-availability)。
- 若 OMP 仍隐藏该工具，记忆块会显示 `PROJECT_MEMORY_TOOL_UNAVAILABLE` 而不是邀请 commit，
  `/huimem` 也会给出警告；模型不再反复寻找工具。
- `/huimem` 主界面精简为：开关、检查、整理 Wiki。限额、必需记录、架构与诊断移至
  *Advanced settings* 和 *Diagnostics*，功能均未删除。
- 未配置架构的提示不再出现在回答之后，`/huimem` 中仍可查看。

**v0.8.6：修正 OMP 配置，不改变记忆架构。**

- 模板保留 `defaultThinkingLevel: auto`，将上限修正为
  `providers.autoThinkingMaxEffort: xhigh`。OMP 18.12.6 会忽略 `high` 并使用 `xhigh`。
  更新插件不会改写现有项目配置。
- 若钩子正常但 `project_memory` 不可用，请在新的 OMP 进程中恢复对话并检查原生工具。
  问题对话的副本恢复了全部 400 条消息及工具可用性；未增加强制激活或权限绕过。
  参见[诊断与恢复](../GUIDE.md#tool-availability)。

**v0.8.5：提示记忆中关于当前文件的记录。**

- 若现行记录把某个代码文件作为来源或 `dependsOn` 路径，本次请求中首次读取或编辑该文件时，
  结果开头会出现 `MEMORY_FILE_RECORDS`：ID、版本、类型/状态和 STALE。最多五条，每个文件每种访问方式每次请求一次；
  `.memory/` 文件仍由记忆块负责。思路来自 [@vshulcz/pi-deja](https://www.npmjs.com/package/@vshulcz/pi-deja)；
  仅作导航，不注入记录正文。在真实项目副本上实测：无记录文件 0.04 ms，有记录文件首次 6 ms。
- [pi.dev 上全部 39 个记忆插件的对比](../RETRIEVAL-RESEARCH.md#catalog-085)。

**v0.8.4：在本地模型上实测后补充的 commit 提示。**

- commit 结果列出 `wikiStale`：引用本次刚修改的记录并因此变为 STALE 的页面，附 hash 和读取地址。
  在 `ai1/qwen38-flash-next` 上，一次 `/huimem learn` 在自己的 commit 之前查看了 Wiki 计划，结束时没有刷新页面。
- 若另一条同类现行记录的规范化文本相同，commit 结果列出 `sameText`（思路来自 pi-hermes-memory `bb58c12e`）。
  不合并也不拒绝：huimem 的记录各有独立依据。
- 在 `/huimem learn` 中，`op=learn` 的 status 在 `action=complete` 成功前显示 `suppliedPacket.acknowledged:false`。
  本地模型的一次运行把 status 当成了完成。
- Schema 2 与记录格式保持不变。

**v0.8.3：如实记录提示来源，减少分页读取。**

- 由运行环境生成的提示（OMP 计划批准的 `developer` 角色、synthetic 或 agent 归属消息）
  保存为助手文本，不能作为 `origin=user` 或已接受决策的依据。OMP 18.11 在 `before_agent_start`
  之后才追加提示消息，因此角色在构建第一次模型请求时确定；看不到该消息时仍按用户处理。
  旧版本已保存的消息不会被重新标记。
- `episodes id=<id>` 支持 `limit=<UTF-16 单位>`：每页 200 到 12,000 单位，不再固定 2400。
  搜索支持 `limit` 为 1–10 条命中。该字段此前已在 schema 中声明但被忽略。
- Wiki 发布不再创建 `.memory/wiki/.<id>.lock`；崩溃后残留的该文件曾导致永久 `WIKI_CONFLICT`。
  发布由作用域数据库的 immediate 写事务串行化；0.7.0–0.8.2 残留的锁文件会被忽略，可以删除。
- Schema 2 与记录格式保持不变。

**v0.8.2：正确等待会话结束，减少重复工作。**

- `/huimem learn` 在原生 OMP recovery 完成前保留来源包绑定；用户中断仍可释放命令，
  未完成的审阅不会被自动确认。
- 参数错误不会因 ID 包含 `database` 等词而把存储标为故障；真实 SQLite/文件系统错误仍影响健康状态。
- Wiki read/list/lint 仅在单次同步 SQLite 读取中复用来源检查；下一次操作重新检查文件和版本，
  发布时的独立校验保留。不使用 TTL，也不冻结事实。
- 角色/时间索引加速现有去重窗口；schema 2、十一张表、原始消息和 `WAL/FULL` 保持不变。
- 新捕获会遮盖可识别的 GitHub/Slack token、AWS access-key ID、私钥块和凭据 URL 密码。
  新记录不能从旧消息复制含密钥的引文，应引用不含密钥的精确片段。
  升级不重写旧历史；模式过滤不是密钥保险库。

**统一的「来源 → 版本化记录 → Wiki」学习循环：v0.8.0 引入，v0.8.1 改进。**

- `project_memory op=learn action=next` 只读地提供最早的未审阅来源包：
  最多 12000 个 UTF-16 单位、八个来源，保留角色、原文和地址。
  只有经过验证的 `complete` 才推进覆盖；中断后仍待处理，相同确认不会重复写入。
- `/huimem learn` 在启动主代理前读取有界来源包，直接提供精确 ID、角色和原文，
  不再要求模型先查找这些地址或重抄不透明的确认 token；token 由运行时保管。
  审阅状态损坏时，在模型回合开始前停止。主代理用原 ID 修正知识、保留流程，
  先整理有用的 Wiki，再确认一次。`/huimem learn status` 无需模型回合。
  用户控制必需规则，助手推测或「已审阅」不等于已确认事实。
- `op=wiki action=plan` 列出未被当前页面覆盖的受支持记录、过期页面、待核查提议和
  同文重复候选。`action=discover id=<page>` 从现有记录图中导航共享来源、出站关系和反向链接，
  不从生成的正文中臆造实体。
- 观察仍是现有版本化记录，综合仍是派生 Wiki。游标与 receipt 使用 schema-2 的
  namespaced meta，无新表或第二份对话。真实 0.6.10、0.7.0 bundle 的升级/回滚读写已验证，
  旧 Wiki 格式保留。

[固定 commit 的源码审计](../RETRIEVAL-RESEARCH.md#unified-cycle-080) 说明 Hermes、
Observational Memory 与 LLM Wiki 的取舍。不添加后台 observer/reflector/dropper、
自动删除、MCP 或独立记忆模型配置；普通上下文预算不变，来源包仅在主动整理回合中提供。

**v0.7.0 新增：基于来源的检索、更少的重复写入、明确的记忆作用域。**

- 检索覆盖记录、理由、原始引文与来源/依赖路径；`Go`、`БД`、数字、`C#`、`C++`
  按完整 token 匹配。稀疏 IDF 排序保留不同信息，不用重复引文提高权重。
  最多三个新鲜命中可沿 `dependsOn`/`links` 带入六个一跳依据，不改变证据权威。
- 原始消息可用 `episodes id=<id> offset=<offset>` 分页；按 `nextOffset` 继续到 `null`。
  UTF-16 地址不能拆开代理对；默认 2400 单位，`limit=<单位>` 可设每页 200–12,000，保留原文与角色。
- **可重建的历史索引。** `.memory/runtime/search.sqlite` 用 FTS5 保存 token，
  不复制第二份对话；原始消息仍在 `state.sqlite`。旧 writer 会触发核对，
  索引失败明确显示 degraded，并完整扫描原始历史。`/huimem index [rebuild]` 用于检查或重建。
- **减少自动噪声。** 不再只因 accepted 状态而每轮注入无关决策。必需规则、
  有意义的匹配和进行中的工作仍有优先级；显式 recall、按 ID 读取和来源更新保持可用。
- **人工发起的 Wiki/ADR。** `/huimem learn` 启动主代理的普通整理回合。
  `project_memory op=wiki` 可列出、读取、发布、检查带精确来源版本的派生页面。
  来源变化会使页面 STALE；页面不能成为独立证据，也不能把 proposed 变为 accepted。
  `action=history path=<路径>` 只查询本地 Git 历史，不证明决策理由。
- **Project/session/personal。** 旧调用仍默认 project。Session 跟随原生会话 ID，
  与项目记录分开。Personal 默认关闭，只有用户执行 `/huimem personal on` 才能在当前
  OMP profile 启用；显式 `scope=personal` 保存只复制选定的原始证据，不镜像整个项目对话。
- **仅在变化时写入。** 相同 retrieval receipt、已确认的文件投影和未变 checkpoint
  不再重复触发 SQL 修改；真实变化仍持久化且可检查。

主数据库保持 schema 2，默认**总**上下文预算仍为 9000 UTF-16 单位，包含明确标注的 scoped 记录。
不添加 MCP、服务器、embeddings 或后台模型。[二十个插件的源码审计](../RETRIEVAL-RESEARCH.md)
说明取舍；[验证记录](../VALIDATION.md)区分检索、延迟、兼容性和实际模型回答，不保证覆盖所有任务。


**v0.6.10 新增**，来自同一次测试会话：

- **改动记忆文档，不再让引用消息的记录变成 STALE。** 日常工作就会改 `.memory`，于是每条没有
  `dependsOn` 的记录都变成 STALE，而唯一的应对是用同样的文本再保存一遍——被测项目十条，测试项目四条，
  占了六分钟一轮中的一分四十四秒。只能靠仪式清除的信号，就不再是信号。用户说过的话不会随文档改变，
  因此这类记录不再被触动；文件来源保持原规则，显式 `dependsOn` 仍自行决定，而对消息本身的篡改依旧由
  doctor 和 `op=evidence` 捕获。在测试项目自己的记录上：一次普通的 `MEMORY.md` 改动，此前会让 7 条中的
  7 条变 STALE，现在是 0 条。
- **拒绝信息会说出第三种来源形式。** 引用上一轮的回答时，模型只被告知"从当前用户消息中复制原文"，
  而找到那条消息并用 `origin="episode"` 引用的办法没有被提到，它自己花了一分钟才找到。

**v0.6.9 新增**，基于一个测试项目的实测——驱动它的是用户自己推理服务器上的模型
（`ai1/qwen38-flash-next`，131K 上下文），而不是前沿模型：

- **现在提出的问题，依据是留下空白的那条请求。** 保存三个问题时，模型传了
  `source.origin="episode"` 却没有 `episode`：对问题，说明里写的是"来源是你自己的消息"，而正在提出的
  问题还没有已保存的消息。而当时的拒绝只提供 `user` 和 `file` 两种，对问题都不合适。现在常规形式是
  `origin="user"` 加上你无法据以行动的原话；`origin="episode"` 留给上一轮已经问过的问题；拒绝信息
  会列出全部三种形式。
- **启动集创建的设计文档归入规范集合。** `/huimem init` 会写出 `.memory/DESIGN.md`，而规范集合从不
  包含它，记忆块却仍称自己的清单是完整的——这正是被测项目里需要手动 `/huimem include` 的那处不一致，
  而它被带进了每个新项目。现在 init 会在本次 init 创建该文件时登记它；已有记录的项目不受影响，因为
  加入文档会让没有 `dependsOn` 的记录一次性变为 STALE。

这次会话也是第一份证据，说明 0.6.8 的操作不依赖前沿模型：被要求核对引文并做诊断时，该模型第一次尝试
就调用了 `op=evidence` 与 `op=doctor`，没有自己写任何 SQL。

**v0.6.8 新增**，以下全部基于同一个真实项目的实测（见[验证记录](../VALIDATION.md)）：

- **核对引文不再需要自己写 SQL。** `op=evidence` 此前只认文件，于是为了把记录库里的引文与已保存的消息
  逐条核对，模型自己打开 `state.sqlite` 17 次、写自己的 SQL：整套证据模型中最关键的检查发生在插件之外，
  日志里什么也没留下。现在 `evidence id=<记录>` 重新核对该记录与其来源，`evidence id=<片段> quote=<文本>`
  回答那条消息是否真的包含这句引文，而不带这两者的 `evidence` 会核对全部记录并列出未通过的。每次核对都写入日志。
- **记忆块会说出它没能放进去的记录。** 在保存 20 条记录时，进入记忆块的只有 7 条，另外 13 条在全部 43 轮中
  每一轮都因预算被丢弃，而那行提示只说"有记录被省略"；唯一完整的 ID 清单在生成的 `RECORDS.md` 里。现在提示
  会连同状态列出被省略的记录，`recall id=` 也接受以逗号分隔的最多十个 ID——`expectedVersion` 正需要这个。
- **proposed 的决策只是提议。** "proposed 需要核查"这件事决策无法做到：只有用户才能接受它。在被测会话中，
  两条 proposed 决策支撑着 45 KB 的架构文档，而决定其内容的九个问题却留到最后才问。
- **等待用户回答的问题也是一条记录**：`kind=question`，`open | answered | dropped`。那九个问题在记忆中
  根本不存在——它们只以散文形式活在检查点摘要和文档里，而规则恰恰说散文不可作为依据。开放问题会固定留在
  记忆块中，直到被保存为 `answered` 并用 `links` 指向答案产生的记录；doctor 会列出开放的问题，并在答案
  什么也没改变时提醒。
- **按编号的回答会带上它回答的问题。** `source.answers=<你那条消息的 ID>`：引文"2. 就是那个仓库"本身
  什么也证明不了，此前模型只能在 `MEMORY.md` 和 ADR 里手工写明这种对应关系。
- **检查点保住了"下一步"。** 它到达模型时被截到 780 字符中的 218 个，丢掉的正是说明下一步该做什么的部分。
  现在检查点在记忆块中有保底空间，每一行都从两端截取，并在中间明确标出省略。
- **更少噪音与重复。** OMP 重复提交的同一轮只记一条片段，而不是同样的话留下两个 ID；子代理那行日志改为
  每次请求记一次，而不是每次调用模型都记——它此前占满了 169 条日志中的 157 条。

**自 v0.6.7：** 子代理的任务说明记作助手消息而非用户原话（被测项目二十一条片段中有九条是任务说明），
并且子代理会收到不含保存规则的精简记忆块（`subagentBlock: short | full | off`）。保存契约写在工具说明里——
此前模型曾 34 次读取已安装的插件源码来弄清它。`project_memory op=doctor` 让模型用上与 `/huimem doctor`
相同的只读诊断。片段搜索会打分排序、显示长消息中真正命中的部分、支持 `role=user|assistant`，并可按 id
分页读取原始片段：`episodes id=<id> offset=<hit.offset>`，随后按 `nextOffset` 继续，直到 `null`。
偏移量为不拆开代理对的非负安全 UTF-16 整数；默认一页 2400 单位，`limit=<单位>` 可设每页 200–12,000 单位，保留原文与角色。
规范部分是文件清单而不是文件正文；项目用 `/huimem include` 加入自己的文档。
`CHECKPOINT_MISSING` 是提醒而非错误，一次性提示写入事件日志，子代理的并发无法将其冲掉（`/huimem context`
会显示它）。

**自 v0.6.5：** 插件升级现在能够触达正在进行的会话。数据库会记录写入它的构建版本，升级后的下一个记忆块会
一次性说明记忆规则的变化，恢复的会话因此不再沿用它在先前轮次看到的旧规则。设置会保留本版本不认识的键，因此在
任一方向切换构建都不再擦除它们。空注册表会用一行明确说明，而不再像是搜索没有结果。`/huimem`
显示运行中的构建以及写入数据库的版本；`/huimem doctor` 将待完成的升级作为 info 报告。

**自 v0.6.4：** `/huimem off` 与 `/huimem on` 可关闭和重新开启项目记忆；保存规则现在明确指出，
长期事实属于记录库，而不是手写的 `.memory` 文档。**自 v0.6.3：** `/huimem doctor` 报告过期或丢失的证据、不可用的必需记录、缺少依据部分的 ADR，以及任务文件与记录库的差异。它以只读方式打开现有数据库，不执行修复。详见[诊断指南](../GUIDE.md#doctor)。检查结果及随后的修复见[验证记录](../VALIDATION.md)。

需要安装 [OMP](https://github.com/can1357/oh-my-pi) 并配置主模型，也支持本地模型。

**不需要 mnemopi。** huimem 通过 OMP 运行时使用自己的本地 SQLite。`/huimem init` 会为项目设置 `memory.backend: off`；无需额外的记忆服务或模型。

**可读记录库：** commit 会自动更新 `.memory/RECORDS.md`，作为记录库的可读快照。`/huimem` 显示同步状态，`/huimem sync` 无需调用模型即可重试写入。`/huimem context` 显示最近准备的记忆块大小、哈希及完整记录的 ID 和版本，但不能证明模型使用了这些事实。诊断日志最多保留 100 条，不复制事实正文。v0.3.x 及更早版本的数据库将迁移到 schema 2；升级前请停止 OMP 并备份 `.memory`，schema 1 的旧插件无法打开迁移后的数据库。

**规范文档（自 v0.6.7）：** 集合为 `MEMORY.md`、`PROJECT.md`、`todo.json`、`architecture.json`
和 `.memory/adr/**`。`/huimem include <路径>` 可把 `.memory` 内的其他文档加入集合，`/huimem exclude`
移除，最多十个。加入的文档会出现在记忆块清单中、计入集合哈希并参与过期判定。在被测项目里，一份 17 KB 的
`.memory/DESIGN.md` 是实际使用的记忆文档却不在集合内，而记忆块却告诉模型除集合之外没有别的项目记忆。
加入文档会改变集合哈希，可能使未声明 `dependsOn` 的文件来源记录过期；消息来源不受此影响。
派生 RECORDS.md、Wiki 页面和 runtime 文件不能加入规范集合。

**开放问题（自 v0.6.8）：** 等待用户回答的问题是一条 `kind=question`、`status=open` 的记录：正文是你提出
的那个问题，来源是你自己的消息。开放问题会固定留在记忆块中、与当前工作并列，因此"在等答复"这件事随记忆
一起传递，而不是留在对话里。把它再保存为 `answered`、并用 `links` 指向答案产生的记录，就会解除固定；
`dropped` 表示不再追问。`project_memory op=doctor` 会列出开放的问题，并在已回答却没有任何关联记录时提醒。
当用户按编号回答时，`source.answers=<你那条含问题的消息 ID>` 把问答成对保存："2. 就是那个仓库"这样的
引文单独存在时什么也证明不了。

**证据核对（自 v0.6.8）：** `op=evidence` 用来复核已经保存的内容。`id=<记录>` 把记录与它自己的来源
比对——引文是否还在、文件是否未变、对已接受的决策来说消息角色是否仍然成立。`id=<片段> quote=<文本>`
回答那条消息是否包含这句引文，并显示命中的那一段。两者都不给时，它会核对全部记录并列出未通过的。
每次核对都会在日志中留下凭据，而自己写脚本直接查 SQLite 做不到这一点。

**子代理（自 v0.6.7）：** 子代理的任务说明由模型撰写，因此记作助手消息，永远不能成为已接受决策所需的用户
依据。它的记忆块保留证据规则、文件清单和记录，去掉保存规则；`.memory/settings.json` 中的 `subagentBlock`
选择 `short`（默认）、`full` 或 `off`。

**旧 ADR：** `/huimem adr-audit` 列出缺少「依据」部分、可迁移到约定结构的 ADR，不写入任何内容。`/huimem adr-audit apply` 将记录库中用户的原话写入依据部分，并把全部原始行保留在「解释 [?]」标题下，写入前先逐字节备份到 `.memory/adr-backup/`。只有当恰好一条已接受决策按路径明确指向该文档、其理由逐字包含在引文中，并且迁移时会再次将引文与已保存的消息核对（该消息必须存在且属于用户）时才会迁移；否则显示 `UNVERIFIED`，不写入任何内容。v0.5.0 缺少最后这项核对：如果你曾在被修改、合并或恢复过的数据库上用它执行 `apply`，请将每个迁移后的依据与原始消息逐一核对。迁移后，相关的对话决策会显示 STALE。在预先登记的 20 对 20 测试中，迁移后的文档没有出现明确的错误归因，但相对未迁移文档的可靠性提升在统计上未得到证明。

```sh
omp plugin install github:Clientik/omp-huimem#v0.11.1
```

> [!IMPORTANT]
> **开始使用前，请在项目中执行一次。** 在项目根目录打开 `omp` 并输入：
>
> ```text
> /huimem init
> ```
>
> 在此之前记忆处于关闭状态。该命令会根据内置 starter 创建 `.memory/`、`.omp/config.yml`、
> `.omp/RULES.md`、`AGENTS.md`，并补充 `.gitignore` 条目。已有文件绝不会被覆盖，保留的文件会逐一列出。
> 记忆从下一条消息开始生效：无需重启，也无需复制文件。

插件按用户级安装。未执行 `/huimem init` 时，项目记忆关闭：不建项目数据库、不记录项目对话，默认 `project_memory` 返回 `PROJECT_MEMORY_NOT_ENABLED`。单独授权的 personal 记忆可以在这里工作，但不会创建项目 `.memory`。项目启用标志仍为 `.memory/MEMORY.md`。

执行 `init` 后，让代理使用 `initmem` skill，根据真实代码填写项目地图。架构规则需要针对项目设置（`/huimem arch`）；默认没有预设规则。

**安装状态：** 已在 Windows + OMP 18.1.5 与 18.11.0 上完整验证 GitHub 安装流程——插件安装、注册并在实际会话中运行。直接加载同样可用：

```sh
git clone --branch v0.11.1 https://github.com/Clientik/omp-huimem.git
# 在工作项目中运行，使用克隆仓库的绝对路径：
omp --extension /absolute/path/omp-huimem/dist/index.js
```

Windows 路径请加引号。直接加载时，如需使用配套 skills，请将 `skills/` 复制到工作项目的 `.omp/skills`。不要同时加载旧的 `project-memory.ts` 扩展。

OMP 的原生 GitHub 安装作用于用户级，不能通过 `--scope project` 改为项目级。Project/session 数据位于项目 `.memory`，可选 personal 数据属于当前 OMP profile。

**设置界面：** 在终端中，`/huimem` 会打开一个由 OMP 原生对话框构成的界面。每一行显示当前值；
按 Enter 修改该值或执行操作，按 Esc 关闭。在这里可以关闭或开启本项目的记忆、暂停保存、设置召回预算与注入上限、从记录库中
选择必需记录、重新发布 `RECORDS.md`、查看最近的记忆块与事件日志、迁移旧 ADR 以及重置上限。在未启用记忆的
项目中，同一界面会提供启用选项。取值按项目保存在 `.memory/settings.json`。

**开关（自 v0.6.4）：** `/huimem off` 关闭 project/session 的注入、对话记录和保存，
`/huimem on` 恢复；数据保留，状态存于 `.memory/settings.json`。
Personal 单独用 `/huimem personal off` 关闭。`/huimem pause` 在当前进程阻止
commit/checkpoint、审阅确认、Wiki 发布和索引 rebuild，仍可读取。在 RPC 和 `-p` 模式下，
`/huimem` 输出状态，所有操作可用子命令；`/huimem omp` 只展示 OMP 设置，不改写它。
`huimem` 无法在 `memory.backend` 中选择——该列表在 OMP 中是封闭枚举，也没有供扩展注册后端的
API。它与其中任意一个并行工作。

**必需记录：** `/huimem require <id>` 让该记录在每一轮都优先于问题匹配结果送达，即使问题与之无关；
`/huimem unrequire <id>` 取消（最多 10 条）。该列表只能由用户设置：插件会阻止文件工具修改
`.memory/settings.json`。必需记录合计最多占用召回预算的一半；更长的记录只显示其引文的原文开头，
标记为 `quoteClipped`；若连这样也放不下，该记录不会送达，并在 `REQUIRED records not shown in full`
提示中列出，改为按 ID 读取，腾出的空间留给与请求匹配的记录（如果放得下）。不存在或已停用的 ID 也会在其中列出。该提示
不会在 ID 中间截断：列表过长时改为数量，`project_memory status` 会返回全部必需 ID。
自动上下文之后选择有意义的匹配、当前工作和一跳依据，不再固定注入无关 accepted 决策。

**可解释的过期标记：** 记录可以列出其依据：`dependsOn: [{id}]` 或 `[{path}]`；代码会固定当前的
记录版本或文件哈希。只有当这些依据发生变化、被停用或丢失时，该记录才会变为 STALE，并显示原因
（`db changed: version 1 -> 2`），沿记录链同样适用。无关记录不受影响。
STALE 只有保存带当前依据的新版本才清除。没有 `dependsOn` 时，消息来源仍保持原始证据；
文件来源记录还受规范文档变化影响。

**并行任务：** 当 commit 恰好修改一条任务记录或传入 `task=<任务 ID>` 时，检查点摘要归属该任务。
记忆块随后以 `Task checkpoints` 列出，每条摘要位于其任务 ID 之下，与请求匹配的任务排在最前，
因此一个任务的下一步不会被当作另一个任务的下一步。没有任务的摘要会带时间单独显示；
按任务 ID 调用 `project_memory recall` 会返回其最近的检查点。git 分支仅记录用于诊断。
单独的 `git worktree` 拥有自己的 `.memory/runtime`，看不到主检出目录中的记录。

## 记忆分层

| 位置 | 用途 |
| --- | --- |
| `.memory/MEMORY.md` | 当前事实和约束 |
| `.memory/adr/` | 决策及其原因 |
| `.memory/todo.json` | 任务状态 |
| `.memory/PROJECT.md` | 代码地图和工作命令 |
| `.memory/architecture.json` | 明确、可检查的架构限制 |
| `.memory/DESIGN.md` | 界面设计约定 |
| `.memory/runtime/state.sqlite` | 对话片段、证据版本和检查点摘要 |
| `.memory/runtime/search.sqlite` | 可重建的历史索引，不是证据 |
| `.memory/wiki/` | 带来源引用的派生 Wiki/ADR 页面，不是规范证据 |
| `.memory/runtime/scopes/<session hash>/` | 单个原生会话的独立记录 |
| `.omp/RULES.md` | 简短硬性要求，会在当前回合附近重新附加 |
| `AGENTS.md` | 背景与约定，仅在会话开始时提供一次 |

模板使用 `.memory` 和 `.omp` 两个辅助目录，根目录保留 `AGENTS.md` 与 `.gitignore`。插件代码与项目数据分开存放。

## 工作示例

你说：“使用 PostgreSQL，因为订单和支付需要事务。”扩展保存消息，代理更新事实和决策，并可将证据写入注册表。新会话中，扩展提供简短记忆上下文，帮助代理恢复选择及原因。

决策变化时，代理更新文件并创建记录的新版本。旧引用不能证明旧决策仍然有效；遇到冲突必须检查原始来源。

**对话文本自动保存，但有用知识的提取和维护仍依赖主模型。** 没有第二个 LLM 进程，也不会在会话结束时强制循环保存。

## 取舍与限制

这是以项目为主、可选 personal 与 session 作用域的可检查记忆系统。它提供来源验证和本地持久化，不需要独立提取服务。目前没有对比基准能证明其效果优于其他记忆系统。

搜索基于文本匹配，不是语义搜索。架构检查匹配指定字符串，不分析完整依赖图。引用验证证明来源，不证明内容正确。文件和 SQLite 写入不是同一个事务。真实上下文压缩、崩溃、并发会话和分支切换仍需更多测试。

9,000 字符不是 token 上限，也不是已经测得的节省比例。使用云端主模型时，注入的记忆上下文会发送给该提供商。

不要将运行时 SQLite 提交到 Git。备份前停止会话，复制整个 `.memory`，包括 WAL/SHM；启用 personal 时另行备份 profile 的 `huimem/`。目前没有自动历史清理。

## 文档与开发

详细用户文档目前为俄语：[使用指南](../GUIDE.md)、[分层说明](../LAYERS.md)、[方案比较](../COMPARISON.md)、[测试结果](../VALIDATION.md)。英文开发资料：[发布流程](../PUBLISHING.md)、[OMP 来源](../OMP-SOURCES.md)。

安装 Bun 后，`bun run build` 构建扩展，`bun run check` 执行测试及包检查。同一组适配器测试同时验证源码和构建产物；最新测试数量见 VALIDATION.md。无需额外运行时 npm 依赖，构建产物已包含在仓库中。

保留全部七个 skills。代码及配套 skills 包含 [MIT 许可声明](../../THIRD_PARTY_NOTICES.md)。package.json 的 `private` 用于防止意外发布到 npm，不影响 GitHub 分发。
