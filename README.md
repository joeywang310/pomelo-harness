# Pomelo Harness · V0.5.0

一个用 TypeScript 编写的本地编程 Agent。桌面端用 Electron 和 React，命令行用 Bun，共享同一个 [Agent Loop](src/runtime/session.ts)。

[技术方案与代码审阅路线](docs/design.md) · [开源 Agent 调度对比与工具差距](docs/agent-comparison.md) · [桌面审批](desktop/agent/agent.ts) · [执行日志](desktop/agent/logs.ts)

| 版本 | 这次完成的工作 |
|---|---|
| V0.3 | 独立工具并发、长结果裁剪与回读、任务级 Token 和费用预算、交付前完成度检查 |
| V0.4 | `web_search` 搜索、`web_fetch` 读取公开网页、独立搜索密钥和会话缓存 |
| V0.5 | 多文件补丁、后台进程、管道和伪终端交互 |

本次开发止于 V0.5.0。LSP 和历史上下文压缩留待后续迭代。

## 开始

本次在 Apple Silicon macOS、Node.js 26 和 npm 11 下验证。需要 Git 和 POSIX Shell，项目依赖包含 Bun 与 ripgrep。

```sh
npm ci
npm run demo:offline               # 无需模型或密钥，演示验收失败后继续修正
npm run desktop                    # 开发模式，首次需要下载 Electron
npm run pack:mac                   # 生成 release/0.5.0/mac-arm64/Pomelo.app
npm start -- --cwd /path/to/repo   # 在指定目录启动 CLI，省略 --cwd 使用当前目录
```

打开桌面版后先配置模型。选「试用示例项目」会在独立目录创建带初始提交的 Git 仓库。检查预填任务，通过输入框旁的清单按钮指定 `node verify.mjs`，发送后可逐次核对文件差异和验收结果。

用 ⌘O 打开项目，粘贴带 `[id]` 的绝对路径，或点文件旁的 @ 引用。⌘N 新会话，⌘K 搜索，⌘S 保存，⌘, 设置。任务运行时发送的新要求会加入下一轮。

## 模型与搜索

打开「设置 → 模型 → 添加模型提供商」。预设包含 DeepSeek、OpenAI、Anthropic 和 Google Gemini。自定义 API 需填写唯一 ID、名称、协议和基础地址，例如 `https://gateway.example/v1`。本机服务可用 HTTP 和无密钥模式。可以拉取可用模型，也可以手填模型 ID。

「保存并使用」切换当前会话和新会话的默认提供商。输入框的模型菜单只影响当前会话。继续旧对话时，最近完成的问答会发送给所选服务。

桌面密钥默认只在本次运行有效。选择在本机记住后，用 Electron `safeStorage` 加密并单独保存，密钥与目标绑定。勿将密钥写进 `providers.json`。手动修改配置后可到「通用设置」重新读取。

CLI 和桌面的「本地配置」在未指定 `POMELO_PROVIDER` 时依次检查 DeepSeek、OpenAI、Claude。

| `POMELO_PROVIDER` | 配置来源 |
|---|---|
| `deepseek` | `DEEPSEEK_API_KEY`。可用 `DEEPSEEK_MODEL` 选择 `deepseek-flash` 或 `deepseek-v4-pro` |
| `openai` | `OPENAI_API_KEY` 和 `OPENAI_MODEL`，可选 `OPENAI_BASE_URL` |
| `claude` | `~/.claude/settings.json` 的 `env` 中的地址、令牌和模型，支持顶层别名 |

**网页搜索**使用 [Tavily Search](https://docs.tavily.com/documentation/api-reference/endpoint/search)。在「设置 → 联网工具」填写密钥，或在 CLI 环境提供 `TAVILY_API_KEY`。桌面未单独配置时也可读取环境变量。未配置密钥时隐藏 `web_search`，仍可按权限调用免密钥的 `web_fetch`。搜索查询会发给 Tavily，网站会收到网页请求，结果会发给当前模型。请勿在查询或 URL 里放入私有代码和凭据。

## 工具和权限

桌面权限菜单控制当前会话。「设置 → Agent 预设」中的默认权限只影响新会话。运行中无法切换。

- **逐次确认**为默认模式。访问外部路径、写入文件、联网、执行命令和向后台进程输入内容前会询问。多文件补丁统一展示差异并审批一次。
- **只读**提供 8 个项目内查询、结果回读和计划工具，禁用外部路径、联网工具、写入、命令、验收、手动保存和终端。使用远程模型仍会发送模型请求。
- **完全权限**允许直接联网、读写项目内外文件、运行命令和验收。手动保存和终端也免确认。文件版本检查、业务提问和追加预算确认仍然保留。

桌面可交互模式有 18 个工具，配置搜索后有 19 个。

| 工具 | 用法 |
|---|---|
| `list_dir` · `glob` · `grep` | 列目录，查文件和代码，递归搜索遵循忽略规则 |
| `read_file` | 读取 8 MiB 以内的 UTF-8 文件，行号和长行列号从 1 开始 |
| `git_status` · `git_diff` | 检查暂存、未暂存及未跟踪路径，差异只含已跟踪文件 |
| `read_tool_output` | 根据 `output_id` 回读被截断的结果，可按字面串查找或跟随 `next_offset` |
| `update_plan` · `ask_user` | 更新计划、说明受阻步骤、询问业务问题。只读模式无提问工具 |
| `edit_file` · `write_file` · `apply_patch` | 精确替换、创建或覆盖文件，或用[一份补丁](docs/design.md#多文件补丁)增删改移项目内文件 |
| `web_search` · `web_fetch` | 按域名和时间筛选搜索结果，按页读公开网页。抓取结果在会话内缓存 5 分钟 |
| `shell` | 前台默认 60 秒，最长 300 秒。`background: true` 启动后台命令，`tty: true` 选择伪终端 |
| `process_list` · `process_output` · `write_stdin` · `process_stop` | 查看进程与增量输出、发送输入或停止指定进程组 |

**后台进程**每会话最多同时运行 4 个，默认超时 30 分钟，最长 24 小时。任务成功后可以继续使用。可在聊天区手动停止，或用 CLI 的 `/processes` 和 `/stop <id>`。清空会话、任务取消或异常、切换模型或权限、重新应用配置、删除会话、退出进程时会清理。CLI 单任务模式返回后不保留进程。macOS 关闭窗口时应用可能仍在运行，退出应用请用 ⌘Q。

**只在可信项目启用命令权限。** 文件工具拒绝 `..`、符号链接和多硬链接文件。Shell、手动终端和验收命令以当前用户身份运行，没有系统沙箱。允许命令后，命令本身可联网及读写项目外的文件。取消不会撤销已完成的操作。

## 预算和完成度

在「设置 → Agent 预设」调整并发、步数与每项任务的预算。默认 32 步、4 路并发。工具调用数、累计 Token、模型费用和时长留空表示不限。长结果默认每项估算 4,000 Token，同一轮合计最多 12,000，超出后保留首尾和回读标识。回读只覆盖当前会话内仍保留的内容。

按**供应商和模型**填写每百万 Token 的美元单价。缺少缓存单价时沿用输入价。没有单价时显示费用未知，若设置费用上限则在请求前停止。用量优先采用接口返回，缺失时估算。分词差异和服务端计费可能导致实际用量超出预估。预算只估算模型费用，未包含 Tavily 等外部服务。

Token、费用和工具次数不足时，交互端询问是否为当前任务追加额度。拒绝或无交互时停止，超时或步数耗尽直接停止。候选回答还要通过下面的检查。

1. 默认检查计划和关键操作的失败记录。未完成的计划、未说明原因的删项和未处理的失败会退回模型。明确受阻时停止。用户拒绝的操作单独提示。
2. 可选验收命令由用户指定。桌面逐次确认模式每次运行前询问，CLI 的 `--check` 直接授权本条命令。失败日志回到模型，连续三次失败停止。
3. 可选模型复核默认关闭。复杂任务会另发一次不带工具的请求，共享原任务的步数、Token、费用与时长预算。

## 查看执行日志

在右侧选择「日志」，或点右上角的脉冲图标。选择任务后按模型请求分轮查看 HTTP、工具和异常。

1. 点「模型请求」看本轮消息、请求参数和响应。可复制已脱敏的 JSON。
2. 点工具行看调用 ID、参数和结果。并发调用可以乱序结束，下一轮请求按原顺序带回每个结果。
3. 对照审批、补充指令、用量、重试和最终回答。时间线横条表示实际发生时间和持续时长。

桌面的对话、可见结果、差异和日志保存在未加密的 `~/Library/Application Support/Pomelo/sessions.sqlite`。删除会话同步删除日志，项目文件保留。日志会隐藏认证头、已知密钥和私有推理字段，仍可能包含源码与敏感文本。拉取模型清单、独立手动终端和 CLI 不记入桌面执行日志。

## CLI

```sh
npm start -- --help
npm run --silent start -- --read-only --concurrency 4 --max-tokens 80000 -p "解释这个项目"
npm run --silent start -- --allow-web -p "阅读 https://example.com/ 并标出来源"
npm start -- --write --check "npm test" --max-tools 30 --max-time-ms 600000
```

| 用法 | 行为 |
|---|---|
| `/help` · `/tools` · `/plan` | 查看帮助、工具、进度 |
| `/steer 补充要求` | 插入当前任务。普通输入排队，审批时输入 y 或 yes 同意一次 |
| `/processes` · `/stop <id>` | 列出会话内进程、停止指定后台命令 |
| `/cancel` · `/clear` · `/exit` | 取消并清队列、清空闲会话、退出 |
| `--read-only` · `--write` · `--allow-shell` · `--allow-web` | 只读，或分别允许免确认项目写入、执行任意命令、访问公网 |
| `--full-access` | 完全权限，不能与 `--read-only` 同用 |
| `-p "任务"` · `--max-steps 32` · `--concurrency 4` | 单任务后退出、推理步数、只读工具并发数 1～16 |
| `--max-tokens` · `--max-tools` · `--max-time-ms` | 累计 Token、工具次数、时长上限。计时含审批等待，最长 24 小时 |
| `--max-cost` · `--price-input` · `--price-output` | 模型费用上限与输入输出单价。缓存单价用 `--price-cache-read` 和 `--price-cache-write` |
| `--check "npm test"` · `--review` | 指定验收命令、开启复杂任务模型复核 |

非交互模式默认只读，不提问。进度走 stderr，最终回答走 stdout。

## 验证

```sh
npm run typecheck && npm test   # 核心、模型协议、工具、CLI
npm run test:desktop            # 真实 Electron + 本地 HTTP 模型，使用隔离数据目录
npm run demo:offline            # 本地脚本模型与真实文件操作
npm run test:desktop:live       # 以下三项会调用真实模型并消耗额度
npm run demo
npm run demo:files
```

桌面打包使用本地临时签名，未做 Apple 公证。更多实现和回归入口见[技术方案](docs/design.md)。
