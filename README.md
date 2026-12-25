# Pomelo Harness · V0.2.0

一个用 TypeScript 编写的本地编程 Agent。桌面端用 Electron + React，命令行用 Bun，共享同一个 Agent Loop。

**读代码**　[技术方案与流程图](docs/design.md) · [后续迭代计划](docs/design.md#后续迭代计划) · [Session.task](src/runtime.ts) · [桌面审批](desktop/agent.ts) · [执行日志](desktop/logs.ts)

## 开始

本机验证环境为 Apple Silicon、macOS、Node.js 22.15 和 npm 10。使用 Git、POSIX Shell，npm 安装 Bun 与 ripgrep。

```sh
npm ci
npm run desktop                    # 开发模式，首次需要下载 Electron
npm run pack:mac                   # 生成 release/0.2.0/mac-arm64/Pomelo.app
npm start -- --cwd /path/to/repo   # 命令行，可省略 --cwd 使用当前目录
```

打开桌面版后选「试用示例项目」，检查预填任务后发送。示例在独立目录创建含初始提交的 Git 仓库。也可按 ⌘O 打开真实项目，直接粘贴带 `[id]` 的绝对路径，或点文件旁的 @ 引用。⌘N 新会话，⌘K 搜索，⌘S 保存，⌘, 设置。

输入框旁的清单按钮可指定本次验收命令，如 `npm test`。逐次确认时每次执行前询问，完全权限时自动运行。失败时把错误交给模型修复，第三次失败停止。任务中发送新内容会补充到下一轮。

## 看一次 Agent Loop

打开右侧「日志」或点击窗口右上角的脉冲图标。顶部切换当前会话的历史任务，时间线按模型请求分轮，可筛选 HTTP、工具和异常。

1. 点「模型请求」看本轮消息，切换到「请求参数」或「响应结果」查看、复制脱敏 JSON。
2. 点工具行查看调用 ID、参数和执行结果。打开下一轮请求，可以看到上轮结果如何交回模型。
3. 在时间线上核对审批、补充指令、验收重试及最终回答。Tokens 来自接口返回，横条表示事件发生时间和持续时长。

升级前的任务没有历史日志。仅记录桌面 Agent 的模型请求与执行事件。设置页拉取模型清单、手动终端命令和 CLI 不在其中。

## 模型

按 ⌘, → **模型 → 添加模型提供商**。预设包含 DeepSeek API、OpenAI、Anthropic 和 Google Gemini。DeepSeek 默认使用 `deepseek-flash`，可切换 `deepseek-v4-pro`。[DeepSeek 官方说明](https://api-docs.deepseek.com/zh-cn/)

自定义 API 填写唯一 ID、显示名称、协议和基础地址。例如 OpenAI 兼容服务填写 `https://gateway.example/v1`。本机服务支持 HTTP 和无需密钥。点击「获取可用模型」选择模型，也可直接「添加模型」填写 ID。

「保存并使用」会切换当前会话和新会话的默认提供商。输入框的模型菜单仅更改当前会话。继续旧对话会向所选服务发送最近问答。

默认只记住配置，退出后需补填密钥。勾选「在本机记住密钥」时，应用通过 [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage) 加密后单独保存。请勿将密钥填进 `providers.json`。手动更改配置后在「通用设置」中重新读取。

从终端启动时，先在当前进程提供 `DEEPSEEK_API_KEY`，可用 `DEEPSEEK_MODEL` 指定默认模型。没有指定 `POMELO_PROVIDER` 时依次检查 DeepSeek、OpenAI、Claude。

| `POMELO_PROVIDER` | 配置来源 |
|---|---|
| `deepseek` | `DEEPSEEK_API_KEY` |
| `openai` | `OPENAI_API_KEY` 和 `OPENAI_MODEL`，可选 `OPENAI_BASE_URL` |
| `claude` | `~/.claude/settings.json` 的 `env` 中的地址、令牌和模型，支持顶层别名 |

## 工具和权限

点输入框下方的权限菜单切换当前会话。偏好设置中的「Agent 预设」决定新会话的默认权限。运行期间不能切换。

- **逐次确认**（默认）会在写入、外部访问和执行命令前询问。
- **只读**保留 7 个查询与计划工具，禁用写入、外部访问、命令、手动保存和终端。
- **完全权限**允许直接读写项目内外文件、执行任意本机命令和验收，手动保存及启动终端也免确认。文件版本检查和业务提问仍保留。

| 可写模式的 11 个工具 | 用途 |
|---|---|
| `list_dir` · `glob` · `grep` | 浏览目录、查文件和代码，递归搜索遵循忽略规则 |
| `read_file` | 按行分页，读取 8 MiB 以内的 UTF-8 文件 |
| `edit_file` · `write_file` | 局部替换、创建或覆盖。逐次确认时预览差异，版本冲突时拒绝 |
| `shell` | 按会话权限执行，默认 60 秒，最长 300 秒 |
| `git_status` · `git_diff` | 检查已暂存、未暂存及新增文件 |
| `update_plan` · `ask_user` | 更新计划、询问用户 |

**只在可信项目使用。** 工具结果会发送给模型。文件工具拒绝 `..`、符号链接和多硬链接文件。Shell、终端、验收命令均无系统沙箱，取消无法撤销写入。

桌面会话、工具输出、差异和执行日志保存在未加密的本机数据库 `~/Library/Application Support/Pomelo/sessions.sqlite`。删除会话时一并删除日志并保留项目文件。日志会隐藏认证头、已知密钥和私有推理字段，仍可能包含源码与敏感文本。不要把凭据粘贴进对话。手动终端独立于模型，手动编辑器限 1 MB 文本。

## CLI

| 用法 | 行为 |
|---|---|
| `/help` · `/tools` · `/plan` | 查看帮助、工具、进度 |
| `/steer 补充要求` | 插入当前任务。普通输入排队，审批时输入 y 或 yes 同意一次 |
| `/cancel` · `/clear` · `/exit` | 取消并清队列、清空闲会话、退出 |
| `--read-only` · `--write` · `--allow-shell` | 只读、免确认写项目、免确认执行任意命令 |
| `--full-access` | 完全权限，允许外部路径、写入和命令，不能与 `--read-only` 同用 |
| `-p "任务"` · `--max-steps 32` | 单任务后退出、限制每项任务的模型请求数 |
| `--check "npm test"` | 交付前直接运行指定验收命令 |

无交互终端时默认只读、不提问。进度走 stderr，回答走 stdout。脚本示例为 `npm run --silent start -- -p "解释这个项目"`。

## 验证

```sh
npm run typecheck && npm test   # 核心、模型协议、工具和 CLI
npm run test:desktop            # 真实 Electron 下的任务、供应商、权限与日志回归（本地 HTTP）
npm run test:desktop:live       # 真实模型在临时项目中改代码并验收
npm run demo                    # CLI 真实模型修复运费边界
npm run demo:files              # CLI 真实模型读写随机 UUID
npm run demo:offline            # 离线演示验收纠错
```

真实模型测试会消耗额度。桌面打包使用本地临时签名，未做 Apple 公证。
