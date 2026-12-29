# Agent 工具并发与能力对比

有关工具输出、补丁恢复、命令限制、大文件读取和仓库地图的源码对照，见 [本次迭代与交叉验证](harness-evaluation.md)。

范围为同一条模型回复中的多个工具调用。这里要解决三个问题。哪些调用可以同时开始，哪些必须等待前面的操作结束，以及怎样把结果准确地交回模型。下面的源码链接固定到本次核对的提交。

## 三种开源做法

| 实现 | 如何决定并发 | 带来的取舍 |
|---|---|---|
| Codex | [路由判断调用能否并行](https://github.com/openai/codex/blob/f8cc658d4616a071489aa0d2d67a04b57cb20412/codex-rs/core/src/tools/parallel.rs#L209-L218)，[执行时取得共享读锁或独占写锁](https://github.com/openai/codex/blob/f8cc658d4616a071489aa0d2d67a04b57cb20412/codex-rs/core/src/tools/parallel.rs#L333-L358) | 兼容的调用可以共享执行机会，独占调用等其他持锁者离开。工具分类必须准确 |
| Gemini CLI | [取出相邻且可并行的调用，统一校验并等到就绪后执行](https://github.com/google-gemini/gemini-cli/blob/65067659da4db7a7f354379b7aa118b3cf2b749a/packages/core/src/scheduler/scheduler.ts#L495-L550)。[分类函数](https://github.com/google-gemini/gemini-cli/blob/65067659da4db7a7f354379b7aa118b3cf2b749a/packages/core/src/utils/tool-utils.ts#L23-L38)对编辑操作、主题更新和 `wait_for_previous` 单独处理 | 批次边界清晰，方便展示排队与确认状态。某项等待审批时可能影响同组的其他调用 |
| Pi | [全局要求串行，或有一个工具标记为串行，整批就按顺序执行](https://github.com/earendil-works/pi/blob/99807607b652a36197568751315ed14405b5c9d4/packages/agent/src/agent-loop.ts#L488-L496)。[并行分支按原数组收集结果](https://github.com/earendil-works/pi/blob/99807607b652a36197568751315ed14405b5c9d4/packages/agent/src/agent-loop.ts#L551-L614) | 策略容易推断。混合读写的一整批可能失去并发机会 |

## Pomelo 的选择

[调度器](../src/runtime/scheduler.ts)采用连续分组，工具声明由[工作区](../src/tools/index.ts)控制。举例来说，模型请求读取 A、读取 B、修改 A、再读 A、查看 Git 差异。前两项可以并发，写入等两项都完成后执行，最后两项再并发。即使 B 先返回，下一轮模型收到的仍是 A、B、写入结果、新 A、差异。

选择这个顺序有三个原因。

1. 用户能从请求顺序推断写入前和写入后分别看到了什么。跨越写入重排会改变结果。
2. 桌面和 CLI 当前只允许一个待回答的审批或提问。需要用户确认的访问独占执行，防止两个回调争抢同一输入。
3. 大量 grep 可能占用磁盘和子进程资源。整体并发默认 4，搜索子进程上限 2，免确认网络请求上限 3。设置为 1 可以复现串行执行。

只有模型在同一轮提出多项独立调用时才能缩短等待。它无法加速依赖前一项输出才能构造参数的请求。工具并发也不隔离另一个会话、后台服务或手动编辑器的修改。可用[调度测试](../tests/runtime/scheduler.test.ts)查看乱序完成、独占等待、并发限额、失败和取消。

## 缺口与优先级

对照 [Claude Code 工具清单](https://code.claude.com/docs/en/tools-reference) 和 [OpenCode 工具清单](https://opencode.ai/docs/tools/)，V0.5.0 已覆盖文件浏览与搜索、编辑和补丁、Git 查询、交互命令、后台进程、网页搜索与抓取、计划及业务提问。下面按使用场景列出建议，均未开发或排期。

| 场景 | 目前还缺什么 | 何时值得优先做 |
|---|---|---|
| 跨目录重构 | 符号定义、引用和编译诊断。现有 grep 能找文本，无法分辨同名符号 | 后续做 LSP 时先验证重命名与引用定位。按本次要求延后 |
| 修改隔离和恢复 | 为任务创建独立 Git worktree，记录任务前后差异，按文件安全撤销 | 多会话常在同一仓库改代码时。批量补丁只补偿本次提交失败 |
| 前端开发 | 浏览器操作、截图、控制台报错和图片输入。`web_fetch` 只取静态文本 | 需要 Agent 自己复现界面问题、验证交互和布局时 |
| 团队工具 | MCP 工具发现和逐服务授权，可复用的项目技能 | 需要访问工单、设计稿或团队内部系统时。应先明确数据可发送到哪里 |
| 大型跨模块任务 | 独立上下文的子任务、进度汇总和子任务预算 | 单个任务包含多块相互独立、资料量大的研究或实现工作时。先解决工作目录隔离和预算归属 |

**对当前项目的建议**是先观察两类实际失败。若人工经常要恢复误改，优先做任务差异和撤销。若常见失败是编译通过但交互仍不可用，优先补浏览器验证。上下文管理已在 V0.8 和 V0.9 实现，详见[独立技术方案与四个主流 Agent 的源码对照](context-management.md#与其他-agent-的区别)。
