# Pomelo Harness · 技术方案

**V0.2.0** · 本地编程 Agent，TypeScript 实现。桌面和 CLI 共用一个 [Session.task](../src/runtime.ts)。本版新增完全权限和逐轮执行日志。

[运行与配置](../README.md) · [Agent Loop](#agent-loop) · [执行日志](#执行日志) · [后续迭代计划](#后续迭代计划)

## 已实现的功能

| 模块 | 实现逻辑 | 代码入口 |
|---|---|---|
| 会话 | 按项目分组，支持新建、搜索、重命名、删除。每个会话独立选择模型和权限 | [Sidebar](../desktop/ui/Sidebar.tsx) · [Library](../desktop/library.ts) |
| 任务 | 输入任务、追加要求、查看计划与工具结果、审批、停止、执行验收命令 | [Chat](../desktop/ui/Chat.tsx) · [Agent.run](../desktop/agent.ts) |
| 工作区 | 文件树和 @ 引用、Git 差异、Monaco 手动编辑、xterm 交互终端 | [Project](../desktop/ui/Project.tsx) · [inspect](../desktop/project.ts) · [Editor](../desktop/ui/Editor.tsx) · [Console](../desktop/ui/Console.tsx) |
| 设置 | 主题、供应商增删改、选择模型、新会话权限和步数预设 | [Settings](../desktop/ui/Settings.tsx) · [ProviderEditor](../desktop/ui/ProviderEditor.tsx) |
| 日志 | 按任务、轮次查看模型消息、HTTP、工具与审批，回看耗时、用量和失败原因 | [Logs](../desktop/ui/Logs.tsx) · [LogDetail](../desktop/ui/LogDetail.tsx) |

## 桌面架构

```mermaid
flowchart TD
    UI[React + Zustand] <-->|send / watch| P[隔离的 preload]
    P <-->|IPC| H[Electron 主进程 · 校验窗口和参数]
    H <--> C[供应商配置与密钥]
    H <-->|命令、状态和日志通知| W[Node 子进程 · worker]
    W <--> DB[(SQLite)]
    W <--> PTY[用户终端 · node-pty]
    W --> A[每个会话一个 Agent]
    A --> S[Session.task]
    CLI[Bun CLI] --> S
    S <--> M[模型协议适配]
    S <--> T[工作区工具]
    style S fill:#235c48,color:#fff
```

[主进程](../desktop/main.ts) 用 [Zod](../desktop/protocol.ts) 校验命令，按序号匹配返回值。[worker.handle](../desktop/worker.ts) 启动任务后继续接收审批和取消。不同会话可同时运行，同一会话只运行一个循环。

## Agent Loop

一次模型请求算 **一步**，同一步可以调用多个工具。CLI 和桌面默认每个任务 32 步，桌面可设 1～128 步。

```mermaid
flowchart TD
    Q[submit 取出任务] --> B{还有步数？}
    B -->|有| M[合并补充指令，调用模型]
    M -->|有工具| T[dispatch 按顺序执行整批工具]
    T --> R[按调用 ID 写回每个结果或错误]
    R --> B
    M -->|无工具| V{候选回答}
    V -->|有补充指令| B
    V -->|需要验收| C[执行验收命令]
    C -->|失败可重试或收到补充| B
    C -->|通过且没有新指令| D[done 交付回答]
    V -->|无需验收| D
    C -->|第三次失败或拒绝验收| X[停止并清空队列]
    B -->|耗尽| X
    style M fill:#344ea1,color:#fff
    style D fill:#235c48,color:#fff
```

- **输入**　桌面运行中发送的文字进入 `steer`，在轮次之间生效。CLI 普通输入排队，`/steer` 才是补充。验收期间收到补充也会继续下一轮。
- **执行**　[dispatch](../src/runtime.ts) 查工具表，解析参数，按 `tool_call_id` 回填 `{ ok, output }`。工具出错交给模型处理，模型请求异常则停止。
- **验收**　用户指定的 `check` 独立于模型发起的 `shell`。每次限时 120 秒，失败重试共用步数预算。取消会中止请求和等待，已执行的修改保留。

**跟一次真实任务**　[运费示例](../desktop/project.ts) 要求满 50 元免运费。模型读文件、把 `>` 改为 `>=`、检查差异。用户配置 `node verify.mjs` 后，宿主用 49、50、51 元分别验证运费为 5、0、0 元。[端到端脚本](../scripts/live-desktop.mjs) 另查测试文件未改动和 Git 差异范围。

## 工具与权限

[workspace](../src/tools.ts) 根据权限注册工具。[同一份 Zod 定义](../src/tools/shared.ts) 生成模型看到的参数说明，并在本地执行前校验参数。完整清单见 [11 个工具](../README.md#工具和权限)。

| 桌面权限 | 文件与工具 | Shell、验收和手动操作 |
|---|---|---|
| 只读 | 7 个项目内查询与计划工具，禁止外部路径 | 禁用命令、验收、保存和终端 |
| 逐次确认（默认） | 11 个工具，外部访问和写入分别审批 | 命令、验收、手动保存和启动终端需确认 |
| 完全权限 | 11 个工具，项目内外读写自动允许 | 上述操作免确认，`ask_user` 仍等待业务答复 |

```mermaid
sequenceDiagram
    participant S as Session
    participant F as 文件工具
    participant A as Agent
    participant U as 用户
    S->>F: edit_file 或 write_file
    F->>F: 检查路径和版本，计算 Diff
    F->>A: 请求写入
    alt 逐次确认
        A->>U: 展示路径和 Diff
        U-->>A: 会话 ID、一次性令牌、答复
    else 完全权限
        A->>A: 记录自动允许
    end
    A-->>F: 返回审批结果
    F->>F: 仅批准且版本一致时提交临时文件
    F-->>S: 写入结果、拒绝或冲突
```

[路径检查](../src/tools/paths.ts) 接受绝对路径和字面量 `[id]`，拒绝 `..`、符号链接和多硬链接文件。[文件写入](../src/tools/files.ts) 在提交前复查版本，修改用 `rename`，新建用 `link` 防止覆盖。没有跨进程文件锁。

**完全权限只适用于可信项目。** [命令执行器](../src/tools/process.ts) 和手动终端均以当前用户身份运行，没有系统沙箱。模型不能向手动终端发送命令。

## 模型接入

```mermaid
flowchart TD
    F[官方预设或自定义 API] --> V[校验供应商 ID、协议、地址]
    V --> L[按协议鉴权，分页获取模型]
    V --> I[手动添加模型 ID]
    L --> P[保存并使用]
    I --> P
    P --> J[providers.json · 配置与密钥引用]
    P --> K[密钥 · 内存或本机加密文件]
    J --> W[Library.configure 建立供应商表]
    K --> W
    W --> A[按会话的供应商 ID 和模型 ID 创建适配器]
    A --> M[下一轮发起推理请求]
    style M fill:#344ea1,color:#fff
```

[Settings.handle](../desktop/settings.ts) 默认只在内存持有密钥，勾选记住后用 `safeStorage` 单独加密，绑定供应商 ID、协议和地址。修改目标需重填密钥。[拉取清单](../src/catalog.ts) 不发送对话。

| 接口 | 工具往返 |
|---|---|
| [DeepSeek / OpenAI](../src/model.ts) | Chat Completions 按 ID 配对。DeepSeek 的 `reasoning_content` 只在内存中随历史回传 |
| [Anthropic](../src/anthropic.ts) | 按顺序保留内容块与签名，把同批 `tool_result` 合并进下一条用户消息 |
| [Gemini](../src/gemini.ts) | 保留原始 parts，用函数名和可用的调用 ID 关联 `functionCall` 与 `functionResponse` |

「保存并使用」影响当前会话与新会话默认值。聊天区切换仅影响当前会话。CLI 与桌面的「本地配置」通过 [config.ts](../src/config.ts) 读取环境变量或 Claude 配置。

## 执行日志

在 **右侧 → 日志** 选择任务。每轮先看 HTTP 的「消息」，再点工具行看参数和结果。用调用 ID 对照下一轮请求，就能看到模型如何利用工具输出。横条标明各事件在任务中的起点和耗时，审批等待可能与工具耗时重叠。

```mermaid
flowchart TD
    H[postModel · 请求与响应] --> S[隐藏凭据、私有推理与签名]
    E[Session · 工具、插话、验收] --> R[RunLog 按任务和轮次关联]
    S --> R
    R --> DB[(SQLite · 日志摘要与压缩正文)]
    DB -->|仅通知会话 ID| U[右侧面板查询时间线]
    U -->|点击事件| D[按会话 ID 和记录 ID 加载详情]
    style R fill:#235c48,color:#fff
```

| 数据 | 保存与恢复 |
|---|---|
| [会话](../desktop/library.ts) | `sessions.sqlite` 保存可见消息、工具结果和差异。重启或换模型后仅恢复最近 24 组完成的问答，切换服务后这些问答会发给新服务 |
| [日志](../desktop/logs.ts) | 新任务开始记录。中断后标记状态，不重放工具和授权。删除会话同步删除日志。CLI 只输出终端进度 |
| [HTTP 副本](../src/trace.ts) | 记录桌面推理请求，保留允许的头字段，省略查询串与网关错误原文。单份超过 512,000 字符保留首尾。Tokens 取自服务返回，未上报时显示「—」 |

本机数据库未加密，日志可能包含对话、源码和工具输出。请勿在输入或命令里放凭据。当前模型按轮返回，执行事件实时更新。

## 后续迭代计划

以下是建议顺序，版本号用于讨论，尚未排期。先解决日志存储和长任务体验，再扩展工具。

| 建议版本 | 要解决的问题与实现方向 | 可验证的完成标准 |
|---|---|---|
| V0.2.1 | 日志增加关键字搜索、保存期限、单独清理和脱敏导出 | 按调用 ID 定位前后两轮。清日志后对话仍在，导出不含测试密钥 |
| V0.3 | 在协议适配器接入流式输出，文字增量展示，工具参数组装完成后再校验 | 文字可中途停止。截断的工具参数不执行，完整调用只执行一次 |
| V0.4 | 按模型预算裁剪上下文，按轮摘要旧消息，保留任务约束与成对工具结果 | 长对话不超预算，重启后记得关键约束，历史审批不会自动执行 |
| V0.5 | 按任务记录文件写入前后的版本和差异，支持预览与选择性撤销 | 能撤销本次文件工具的写入，后续人工编辑产生冲突时保留人工版本 |
| V0.6 | 将 MCP 工具接入现有工具表，按服务配置授权范围并沿用日志 | 禁用服务后工具不可调用，超时可停止，日志可追溯到具体服务 |

每次迭代运行 [核心测试与桌面回归](../README.md#验证)。协议变更再用明确指定的真实供应商验证工具往返。
