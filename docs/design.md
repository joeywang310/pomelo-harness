# Pomelo Harness · V0.9.0 技术方案

[使用与配置](../README.md) · [开源实现对比](agent-comparison.md) · [上下文管理技术方案](context-management.md) · [Agent Loop](#agent-loop) · [工具调度](#工具调度) · [多文件补丁](#多文件补丁) · [执行日志](#执行日志) · [观测中心](#观测中心) · [上下文分析器](#上下文分析器)

## 代码审阅路线

建议先沿着一次「读取两个文件、应用补丁、跑测试」的任务读代码。核心测试使用本地脚本模型，便于设置断点，不需要真实密钥。

| 先看什么 | 实现入口 | 可复现的行为 |
|---|---|---|
| 一个任务何时进入下一轮 | [TurnRuntime.loop](../src/runtime/turn.ts) · [系统提示](../src/runtime/prompt.ts) | [排队、插话、取消和验收](../tests/runtime/runtime.test.ts) |
| 哪些工具能并发，谁先回填 | [注册工作区](../src/tools/index.ts) · [schedule](../src/runtime/scheduler.ts) | [强制后发先至，检查写入顺序和结果 ID](../tests/runtime/scheduler.test.ts) |
| 长输出和任务预算 | [裁剪](../src/runtime/output/render.ts) · [回读](../src/runtime/output/store.ts) · [计量](../src/runtime/budget/meter.ts) | [三种模型协议的费用与限额](../tests/runtime/budget.test.ts) |
| 删除、清理、压缩与重启 | [消息投影](../src/runtime/context/manager.ts) · [预算与压缩流程](../src/runtime/context/run.ts) · [检查点](../desktop/agent/context-store.ts) | [上下文测试](../tests/runtime/compaction.test.ts) · [桌面端到端回归](../scripts/desktop/context-test.mjs) |
| 哪些情况阻止提前交付 | [Completion](../src/runtime/completion.ts) · [Agent.verify](../desktop/agent/agent.ts) | [计划漏项、命令失败、拒绝和二次复核](../tests/runtime/completion.test.ts) |
| 搜索密钥和网页访问 | [注册与缓存](../src/tools/web/index.ts) · [请求](../src/tools/web/transport.ts) · [搜索](../src/tools/web/search.ts) | [DNS、重定向、分页、缓存和密钥](../tests/tools/web.test.ts) |
| 多文件修改如何处理冲突 | [解析](../src/tools/patch/parse.ts) · [预检、提交与补偿](../src/tools/patch/apply.ts) | [预览、移动、冲突与回滚](../tests/tools/patch.test.ts) |
| 进程如何管理和退出 | [命令](../src/tools/command/process.ts) · [后台任务](../src/tools/command/background.ts) · [管道和 PTY](../src/tools/command/child.ts) | [真实进程、标准输入、会话隔离与超时](../tests/tools/background.test.ts) |
| 两端如何接入 | [CLI](../src/cli.ts) · [桌面 Agent](../desktop/agent/agent.ts) · [用量和进程](../desktop/ui/chat/Activity.tsx) | [CLI 测试](../tests/runtime/cli.test.ts) · [Electron 回归](../scripts/desktop/runtime-test.mjs) |

目录按职责分组。`src/runtime` 决定何时请求模型和交付答案，`src/providers` 在协议之间翻译，`src/tools` 持有工作区资源。`desktop/agent` 负责会话及日志，`desktop/settings` 管配置和密钥，`desktop/ui` 按聊天、日志、项目、设置分开。`tests` 对应核心模块，`scripts/desktop` 存放真实窗口回归脚本。

## Agent Loop

[Session](../src/runtime/session.ts) 串行消费任务队列，[TurnRuntime](../src/runtime/turn.ts) 负责从一次任务开始到结束。桌面在 [Agent](../desktop/agent/agent.ts) 层排队，逐项建立独立的日志与验收上下文，CLI 直接使用 Session 队列。详见 [v0.13](v0.13.md)。每项任务有自己的步数、时长、Token、费用、工具计数和完成度状态。不同会话可同时运行。CLI 和桌面默认每项任务最多 32 次模型请求，单独嵌入 `Session` 且省略步数时为 12 次。

```mermaid
flowchart TD
    Start[取出一项任务] --> Model[合入补充要求，预估请求，检查预算]
    Model --> |需要清理或压缩| Resize[处理历史，保留工具配对]
    Resize --> Model
    Model --> |窗口和预算允许| Reply[请求模型并结算用量]
    Reply --> |有工具| Quota[为整批工具检查额度]
    Quota --> Dispatch[分组执行工具，裁剪结果]
    Dispatch --> Pair[按原调用顺序写回历史]
    Pair --> Model
    Reply --> |候选回答| Local{计划与关键操作已完成？}
    Local --> |仍有欠项| Retry[反馈具体原因]
    Local --> |通过| Check{用户验收命令通过或未设置？}
    Check --> |失败| Retry
    Check --> |是| Review{可选模型复核}
    Review --> |有遗漏| Retry
    Review --> |通过或未启用| Final{有补充要求或后台失败？}
    Final --> |有| Model
    Final --> |无| Done[发送最终回答]
    Retry --> Model
    Model --> |超时或额度不足且未追加| Stop[停止，交互队列暂停]
    Local --> |受阻或重试耗尽| Stop
    Check --> |拒绝或第三次失败| Stop
    Review --> |受阻或复核格式不合法| Stop
```

- 桌面运行中发送的文字进入 `steer`。CLI 的普通输入排队，`/steer` 才会补充到当前任务。普通插话在下一次主请求时加入。暂停重判会先撤回当前工具批次，补齐回执再加入新要求。
- 一步可以有多个工具调用。模型输出不完整、调用 ID 重复或单轮超过 128 项时不会执行本批。单个工具出错则返回失败结果，继续处理其他调用。
- 停止会中断模型请求、等待中的问题、联网请求和进程。取消后尚未启动的工具仍有对应的失败结果。已完成的修改保留。任务出错或取消时释放资源，不自动重放工具。
- [离线示例](../src/examples/offline.ts) 在临时目录内把 41 改成 42。第二轮故意提前回答，宿主检查文件后退回，第四轮才交付。桌面[运费示例](../desktop/agent/project.ts) 可用 `node verify.mjs` 核验 49、50、51 元三个边界。

## 工具调度

[workspace](../src/tools/index.ts) 按权限注册工具。同一份 [Zod 定义](../src/tools/shared.ts) 用于构造模型看到的 JSON Schema 和执行前的本地校验。调度器从注册表取并发类别，未声明时独占，模型无法通过参数扩大权限。

| 类别 | 工具 | 调度方式 |
|---|---|---|
| `read` | 项目内 `read_file`、`list_dir`、两个 Git 查询、输出回读 | 共用总并发额度 |
| `search` | 项目内 `glob`、`grep` | 同时最多 2 项 |
| `network` | 已免确认的 `web_fetch`、`web_search` | 同时最多 3 项 |
| `exclusive` | 写操作、Shell 和进程工具、计划、提问、需要审批的访问、未知工具或损坏参数 | 等前段完成后逐项执行 |

总并发默认 4，可设为 1～16。资源类别上限也受总并发限制。调度器在连续可并发的区间内取第一项尚有名额的工作。`grep` 占满两个搜索名额时，后面的文件读取仍可开始。遇到独占操作就先等整段执行完毕。

```text
请求顺序    read_file(a)    grep(x)    apply_patch    read_file(a)    git_diff
执行分组   [        可同时执行        ] → [ 独占写入 ] → [      可同时执行       ]
回填顺序    1               2          3              4               5
```

界面和 SQLite 按 `callId` 关联实际完成事件。历史中按原顺序回填 `{ ok, output }`，避免网络快慢改变下一轮的输入次序。隔离范围是单个会话中的一批调用。另一个会话、编辑器或已经运行的后台命令仍可能同时改动文件。

## 工具结果裁剪与回读

每项分得 `min(4000, floor(12000 / 本轮调用数))` 个估算 Token。ASCII 每 3 个字符估算 1 个，其他字符按 UTF-16 单元估算。这个上限作用于输出正文，模型协议封装、参数、JSON 转义和实际分词另计。

- 过长的结果保留首尾、原长度和 `output_id`。命令与验收优先提取错误行，Git 差异优先提取文件和变更块标题。
- `read_tool_output` 可用 `pattern` 定位字面匹配，或用 `offset` 和 `limit` 分页。游标从 0 开始，以 UTF-16 计数。`read_file` 的行号和超长行列号从 1 开始。
- 前台 Shell 和 Git 采集保留约 2 Mi 字符。回读缓存最多 64 项、合计 16 Mi 字符，先淘汰最早写入的内容。超出采集窗口的原始内容无法通过 ID 恢复。后台进程有独立的滚动窗口。
- 输出 ID 只在当前工具表内有效。清空、切换权限或模型、重新配置、任务异常和退出都会释放它。删除整轮会释放属于该轮的输出。历史工具结果会在窗口压力下进一步[清理和压缩](context-management.md)。

## Token 和费用预算

[TaskMeter](../src/runtime/budget/meter.ts) 独立于日志。请求前根据序列化后的消息和工具定义预估输入，至少为输出保留一个 Token。设置 Token 或费用上限后，根据剩余额度向接口传入输出上限，普通回答最多 4,096。摘要请求另受[摘要模型和窗口上限](context-management.md)约束，匹配 DeepSeek 的指定推理模型时最多 8,192。额度不足时交互端可为当前任务追加，完全权限也需要单独确认。扩额不会改动下一项任务的预设。

[用量归一化](../src/runtime/budget/usage.ts) 将普通输入、输出、缓存读取和缓存写入分开，推理 Token 包含在输出中。费用为各项用量乘对应单价后求和，再除以一百万。接口未提供明细时标记为估算。费用上限只计模型请求，分词估算和服务端计费可能有误差，无法保证供应商账单绝对小于上限。

收到真实用量后再检查本批是否还能执行，整批工具名额不足时不会先写一半。使用量达到 80% 和 95% 时提示。步数与时长为硬限制，时长包含等待用户答复的时间。桌面按秒填写，CLI 按毫秒填写。用户验收命令单独计数，受任务时长约束。

## 完成度检查

1. **计划与工具证据**　`update_plan` 每次替换整份清单。`pending` 或 `in_progress` 会阻止交付，移除未完成项要说明 `reason`。`blocked` 会结束任务并保留受阻原因。
2. **失败与拒绝**　记录文件修改、补丁、Shell 等关键失败。相同目标成功可消除对应失败，其他命令成功不会清空它。预期失败可用 `reason` 和检查返回的准确 `resolved` 键说明。审批拒绝由错误类型识别，单独提示，不把拒绝当作重试指令。
3. **后台命令**　启动命令和读取输出时传递轻量的状态引用。候选回答到达时和验收之后都会检查退出状态。非零退出或超时会阻止交付。主动停止和仍在提供服务的进程不算失败，服务是否可用仍需显式验证。
4. **用户验收**　用户指定的命令每次限时 120 秒，失败时把日志反馈给模型。第三次失败或拒绝验收直接停止。当前用户身份下执行，模型改动项目测试也可能影响结果。
5. **可选语义复核**　至少两次工具操作或当前计划有多步时触发。只发送当前任务、补充要求、工具证据和候选回答，不开放工具。结论为 `completed`、`incomplete`、`needs_user` 或 `blocked`。非法结论不能作为通过依据。本地完成度与复核合计最多三次失败，独立于用户验收的失败次数。

本地检查能发现已有证据的矛盾。对没有写进计划、没有执行测试的功能，它无法证明正确性。需要稳定验收时优先提供独立的测试命令。

## 多文件补丁

`apply_patch` 接收一份文本补丁。下面把已有函数中的临界值改为包含等号，同时新增一个示例文件。

```diff
*** Begin Patch
*** Update File: shipping.ts
@@
-export const free = (sum: number) => sum > 50
+export const free = (sum: number) => sum >= 50
*** Add File: examples/boundary.txt
+50
*** End Patch
```

- 一批最多 32 个文件操作。`*** Update File` 后可紧接 `*** Move to`。`@@` 引入变更块，行首空格表示上下文，`-` 删除，`+` 新增。`*** End of File` 将变更块限定到末尾。`*** Delete File` 删除文件。
- 先[解析](../src/tools/patch/parse.ts)整批并检查路径、版本与精确上下文。禁止跨出工作区、重复或重叠路径、软链接、多硬链接、模糊匹配和覆盖移动目标。保留 BOM、统一的换行格式、末尾换行习惯与权限位。
- [预览和提交](../src/tools/patch/apply.ts)用同一份修改结果。审批后复查整批版本。[单文件写入](../src/tools/files/storage.ts)使用同目录临时文件，更新使用 `rename`，新增使用 `link` 防止覆盖。移动先创建目标再删除来源。
- 失败时逆序撤销已经提交、版本仍然匹配的文件，只清理空的新目录。若其他进程已改动文件则保留该改动并报告待检查路径。没有跨文件事务或跨进程文件锁，进程崩溃时仍需核对工作区。

## 联网与进程

`web_search` 的 [SearchProvider](../src/tools/web/search.ts) 首个实现为 Tavily。搜索密钥只发给固定官方接口，不向网页透传，不跟随带鉴权的跳转。查询支持 `domains`、`recency_days` 和 `max_results`。搜索摘要、网页文本和工具输出均视为外部数据。

`web_fetch` 仅访问公开 HTTP(S) 的标准端口。每跳都校验 URL 和 DNS 记录，连接固定到已检查的地址并保留原始 Host 和 TLS 主机名。拒绝内部地址、URL 凭据和 HTTPS 降级。最多 4 次跳转，每次网络请求限时 20 秒、响应最多 2 MiB。逐次确认模式下每个目标都单独审批。没有 Cookie、脚本运行、浏览器登录状态或系统代理转发。

[正文提取](../src/tools/web/content.ts)支持 Markdown 和纯文本。会话缓存最多 8 个 URL 与格式组合，保留 5 分钟，`refresh` 可强制重取。命中缓存也要通过权限检查。网页分页使用 `next_offset`，动态渲染站点可能没有可读正文。

[后台工具](../src/tools/command/background.ts)只接受随机进程 ID，不能传宿主 PID。每会话同时运行 4 个，最多保留 12 条记录。`process_output` 按累计字符游标读取最近 1 Mi 字符，`dropped` 表示已被挤出的长度。`yield_ms` 最多等待 10 秒。管道输入用 `eof` 关闭，伪终端发送 Ctrl-D。桌面直接使用 `node-pty`，Bun CLI 通过独立 [Node 桥接](../src/tools/command/pty-host.cjs)启动伪终端。

停止时对受管进程组发送 TERM，必要时在 500 毫秒后升级为 KILL。主动脱离进程组的程序无法保证被一同停止。手动 [xterm 终端](../desktop/ui/project/Console.tsx) 单独管理，模型无法向它写入。

## 桌面架构

```mermaid
flowchart TD
    UI[React + Zustand] <-->|send / watch| P[隔离的 preload]
    P <-->|IPC| H[Electron 主进程 · 校验窗口和参数]
    H <--> C[模型、搜索与密钥配置]
    H <-->|命令、状态和日志通知| W[worker 子进程]
    W <--> DB[(SQLite)]
    W <--> PTY[用户手动终端]
    W --> A[每个会话一个 Agent]
    A --> S[Session.task]
    CLI[Bun CLI] --> S
    S <--> M[模型协议适配]
    S <--> T[工作区工具与后台进程]
```

[主进程](../desktop/main.ts) 按 [Zod 协议](../desktop/protocol.ts) 校验消息。[worker](../desktop/worker.ts) 启动任务后仍可接收审批、停止和补充指令。[Agent.wait](../desktop/agent/agent.ts) 为每次审批生成独立令牌，重复点击不能授权下一项操作。完全权限仅自动答复操作审批，业务问题和增加预算仍需本人答复。

[设置](../desktop/settings/settings.ts) 默认只在内存持有密钥。首次选择记住时，在用户数据目录生成随机的 32 字节本机密钥 `credentials.bin`。每份凭据使用 AES-256-GCM 和独立的随机 IV 加密，绑定供应商、协议和地址。搜索密钥有独立绑定。本机密钥和密文文件均以 `0600` 创建，依赖用户目录权限保护。旧版密文不会触发钥匙串授权，需重新输入密钥。[供应商表](../desktop/agent/library.ts) 只把名称、模型、状态等公开字段投影到窗口。[模型清单](../src/providers/catalog.ts) 不携带对话。

| 协议 | 工具结果如何回传 |
|---|---|
| [DeepSeek / OpenAI](../src/providers/model.ts) | Chat Completions 按 ID 配对，`reasoning_content` 仅在进程内用于协议回传 |
| [Anthropic](../src/providers/anthropic.ts) | 保留原始内容块与签名，同批 `tool_result` 合并到下一条用户消息 |
| [Gemini](../src/providers/gemini.ts) | 保留原始 parts，按函数名和可用 ID 关联 `functionCall` 与 `functionResponse` |

## 执行日志

从[右侧日志](../desktop/ui/logs/Logs.tsx)选任务，再进入[单次调用详情](../desktop/ui/logs/LogDetail.tsx)。核对请求中的工具调用 ID、工具结果和下一轮模型消息。请求、工具和审批可能在时间线上重叠，耗时不能直接求和。

| 数据 | 保存与恢复 |
|---|---|
| [会话](../desktop/agent/library.ts) | SQLite 保存可见消息、用量和差异。重启或换模型后按有效检查点和保留的已完成问答恢复，无固定轮数限制。审批令牌、后台句柄和输出缓存不会恢复 |
| [执行日志](../desktop/agent/logs.ts) | 按任务、轮次、调用 ID 关联并发事件，记录最终用量。重启将中断任务标记出来，不自动重试。删除会话同时删除日志 |
| [HTTP 副本](../src/providers/trace.ts) | 仅记录模型请求，过滤鉴权、私有推理与签名，省略查询串和网关错误原文。单份超过 512,000 字符保留首尾。HTTP 行保留供应商上报数，另存本轮结算、估算标记和计时 |

数据库未加密，脱敏后仍可能含源码和对话中的敏感信息。命令和输入会出现在模型请求或审批记录中，不能用它们传递密钥。

## 观测中心

[桌面入口](../desktop/ui/metrics/Metrics.tsx)通过严格校验的 `metrics` 指令请求 [worker 聚合](../desktop/agent/metrics.ts)。时间筛选走任务开始时间的 SQLite 表达式索引，项目按会话根目录区分。按 `chat + run` 读取各轮摘要，任务索引每页 25 条。聚合不解压输入输出，详情继续按会话和记录 ID 单条读取。桌面关闭观测中心时取消订阅，删除会话沿用原日志删除路径。没有独立的遥测上传。

- **模型**　[传输层](../src/providers/model.ts)从发起 HTTP 调用计时到响应头、JSON 解析完成或异常终止，不含发请求前的预算审批。端到端输出速率用非估算输出总量除以对应的正请求耗时之和，包含网络等待。分位数对成功请求耗时排序，取从 1 开始的第 `ceil(n × p)` 项。HTTP 成功后还可能发生模型协议解析或复核失败，需结合任务结果判断。
- **用量**　[计量器](../src/runtime/budget/meter.ts)更新任务累计预算，同时返回单次结算。只累加每次请求的结算，忽略重复累计通知。区分上报总量、明细求和、本机估算和未采集。推理只展示计数。缓存读取比例只使用有缓存读取报告的请求。参考[单价与换算](../src/runtime/budget/usage.ts)。
- **验收**　执行状态取任务行，验收按实际 `check` 行统计。同一任务失败后重试通过只算一次通过。仅有退回、审批或复核不能算验收。通过后被新指令或检查退回时等待重新验收。拒绝和取消不作为命令失败。
- **时间**　[调度器](../src/runtime/scheduler.ts)按批记录队列等待、原序号、调度类别、启动并发数、采集与回填裁剪。字符数从调度器收到的字符串开始计算，估算 Token 沿用输出预算算法。[分段统计](../desktop/ui/metrics/phases.ts)以任务为边界合并并发区间。用户等待优先，其次为验收、复核、模型、工具，其余计入其他。排队时间不再另加。
- **回归**　[隔离 SQLite 测试](../tests/desktop/metrics.test.ts)覆盖混合版本、分页与筛选、审批重叠、取消及计价。[日志回归](../scripts/desktop/log-test.mjs)验证重启和删除，[桌面运行时回归](../scripts/desktop/runtime-test.mjs)核对四个页面、跨页跳转、金额和窄屏。

## 上下文分析器

[ContextRun](../src/runtime/context/run.ts) 在请求观察回调中用本轮消息和任务起始下标生成[分类快照](../src/runtime/context.ts)。工具定义以实际协议载荷为准，消息按内部角色归类，避免把 Claude 和 Gemini 编码成 user 的工具结果重复计入用户消息。复核使用独立的历史边界。压缩后的参考消息单列。文件按调用 ID 配对，分类快照只保留计数、脱敏工具名及读取路径，沿用 HTTP 日志的删除周期。

[RunLog](../desktop/agent/logs.ts) 收到响应后记录归一化的输入量。普通输入、缓存读取与写入各计一次，仅有总用量时保留本地估算。主请求更新当前窗口，完成回答后追加可见回答估值，复核与压缩请求只更新分析历史，压缩成功后按新消息重新估算。当前值随内存会话销毁，[恢复逻辑](../desktop/agent/history.ts)与发送下一条消息共用同一份历史筛选规则。

[输入框面板](../desktop/ui/chat/Context.tsx) 打开时才订阅该会话的日志摘要。百分比的分母按供应商 ID 和模型 ID 在本地覆盖。内置参考值来自 [DeepSeek](https://api-docs.deepseek.com/quick_start/pricing/)、[OpenAI](https://developers.openai.com/api/docs/models/gpt-4o)、[Anthropic](https://platform.claude.com/docs/en/about-claude/models/overview) 和 [Gemini](https://ai.google.dev/gemini-api/docs/models/gemini-2.5-flash) 的公开说明。网关、模型别名和用户可用额度可能不同。

## 后续迭代计划

V0.8 和 V0.9 已交付[上下文管理](context-management.md)。LSP 代码导航和诊断留待后续讨论。其他候选工具见[缺口与优先级](agent-comparison.md#缺口与优先级)，未分配版本号。

改动后运行[核心测试与桌面回归](../README.md#验证)。[真实模型脚本](../scripts/desktop/live-desktop.mjs) 会产生模型费用，需另行配置。
