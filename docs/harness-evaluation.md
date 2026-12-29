# Pomelo Harness v0.20.0 迭代与交叉验证

[逐题结果](benchmarks/v0.20.0/README.md) · [192 条原始成绩（已脱敏）](benchmarks/v0.20.0/results.csv) · [离线交互报告](benchmarks/v0.20.0/report.html)

在同一模型、同一题面和同一初始源码下，比较初始工作区、两轮 Pomelo 改动和 DeepSeek Harness。用独立测试评估补丁，另外记录工具是否正常结束、调用量和实际传给模型的内容。

## 2026-12-29 的结果

最终候选的 `src` 与发布版逐文件一致。评测时 `package.json` 仍标记为 `0.19.0`，发布时仅调整了该文件的版本号，所以表内含清单的摘要为 `7db0cdda21ce`，发布版对应 `fa458e6a29d7`。两者都与表中初始工作区不同。

**本轮最大的变化是减少了模型用量。** 初始版、最终候选和 DeepSeek Harness 各有 45/48 次达到参考结果。最终候选比初始版少用 33.8% 的总 token，比 DeepSeek Harness 少用 21.4%。加入扩展检查后，最终候选有 42 次通过，比初始版少 2 次。还不能据此认为修复质量提高了。

每组 18 道公开题和 6 项本地需求，各跑两轮。三组主对照共 144 次，加上中间版共 192 次。核对了每题 8 次运行的初始源码树和用户提示词，还检查了每个补丁的落盘内容、范围和 1,904 条请求回执。

| 版本或源码摘要前缀 | 公开题达标 / 36 | 后端达标 / 12 | 主检查全过 / 48 | 扩展达标 / 48 | 达标且 CLI 正常退出 / 48 | 请求 | 总 token | 未缓存输入 | 输出 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 初始 `1d75e2f234b0` | 33 | 12 | 43 | 44 | 44 | 511 | 8,505,788 | 961,850 | 224,386 |
| 中间 `db456d5e00cc` | 32 | 11 | 41 | 42 | 41 | 473 | 7,568,488 | 915,202 | 240,230 |
| 最终候选 `7db0cdda21ce` | 33 | 12 | 43 | 42 | 45 | 435 | 5,627,348 | 650,605 | 166,247 |
| DeepSeek Harness | 33 | 12 | 43 | 43 | 45 | 485 | 7,163,345 | 745,694 | 294,259 |

- **达标**要求有非空且范围合规的生产补丁，通过约定测试，或与历史参考修复的通过、失败和跳过集合一致。**主检查全过**还要求主检查没有失败。**扩展达标**在达标基础上检查有扩展用例的题，仍允许参考已有的那一项失败。CLI 正常退出单列，不作为补丁正确的依据。
- 最终候选的 48 次 CLI 都正常退出。公开题通过 825/828 个主检查，后端通过 174/176 个。后端的两次失败是同一项历史回归，各出现一次。每轮按实际用例或数据集标识计数，题目大小不同，所以按任务次数比较。
- 仅看和 DeepSeek Harness 同题同轮都达标的 44 对，最终候选有 29 对用量更低，15 对更高，合计从 6,529,837 降到 5,194,572。后端 12 对各有 6 对更低，最终候选合计少用 13.5%，请求从 119 增至 121。总 token 包含缓存读取，不能直接换算成费用。
- 冻结候选后新增的三道 SWE-bench Lite 和一项后端需求，两边均达标 7/8。最终候选与 DeepSeek Harness 的总 token 分别为 788,645 和 791,793，相差仅 0.4%，未缓存输入反而多 9.6%。原有 20 题贡献了大部分节省。

### 失败具体在哪里

| 候选版任务 | A 轮 | B 轮 | 独立检查发现 |
|---|---|---|---|
| Gin 3820 | 16/17 | 16/17 | 两轮都通过 5 个请求场景，完整包都是 91/92。没有保留显式空文件对应的非空指针。四组都未通过该项 |
| Flask 4992 | 19/19 | 18/19 | B 轮支持 `mode="rb"`，未实现隐藏用例要求的 `text=False`。DeepSeek Harness 在 A 轮未达标 |
| FastAPI 9 | 608/608 | 608/608 | 两轮均通过项目回归，追加的检查均为 72/74，指定媒体类型后没有保留表单和文件各自的类型。初始版 A 轮通过，DeepSeek Harness 两轮同样失手 |
| Express 5 | 810/811 | 811/811 | 目标用例两轮均为 17/17。控制端口分配后的完整套件有一次 MVC 请求超时。保留这次失败。另行对八份补丁统一复跑均为 811/811，缺陷版仍为 810/811 |

### 怎样区分工具改进与模型波动

1. 在中间版原有 40 次任务中，取首次修改前的读文件请求。306 次中有 46 次无法从记录唯一定位文件，余下 260 次覆盖 32 个任务轮次。固定源文件、参数和批次，比较中间版和最终候选工具输出。重复完整行从 836 减到 168，减少 79.9%。按任务分别核对，每个旧版可见的完整行都在新版可见。独立完整行合计从 20,028 增至 20,039。一次原本无效的混合参数调用在两版都失败。
2. 上述读取结果的本地 token 估算从 272,368 降到 264,971，下降 2.7%。这是固定调用的局部收益。真实对话还受采样、后续调用、缓存和输出长度影响，无法把 33.8% 的总降幅都归给去重。
3. 用同一份 Express 26 补丁重放命令。项目内猜测的 Mocha 路径缺失，下次从 PATH 执行，27 项可见测试通过。两版都在说明原因前保留失败，最终候选在解释后解除过期记录。独立评分另有第 28 项隐藏测试。

## 参考了哪些开源实现

下表的链接固定到具体提交，右侧是本仓库的处理方式。例如，Gemini CLI 对比调用名与参数的重复周期，Pomelo 还核对输出、文件版本和退出状态。相同查询拿到新结果时，仍算取得进展。

| 问题 | 上游实现 | Pomelo 的取舍 |
|---|---|---|
| 进程失败却被最后一个管道命令掩盖 | [Codex 的输出结构](https://github.com/openai/codex/blob/8eb11e410dab255ba2cb9ab4545b73e4805a3e1a/codex-rs/tools/src/tool_output.rs#L16-L50)和[输出窗口](https://github.com/openai/codex/blob/8eb11e410dab255ba2cb9ab4545b73e4805a3e1a/codex-rs/core/src/unified_exec/output.rs#L24-L60)，[mini-SWE-agent 的返回码与裁剪模板](https://github.com/SWE-agent/mini-swe-agent/blob/eea7bc9f9c5eed05a176203c4eb8734c95d26e1e/src/minisweagent/config/mini.yaml#L112-L130) | [调度器](../src/runtime/scheduler.ts)单列退出码和终止信号。[测试结果识别](../src/tools/command/test-signals.ts)在裁剪之前分别检查标准输出和错误输出，保留测试失败、空跑等反证。打印成功字样不会建立通过记录 |
| 同一文件多段修改，重试后还有未完成提示 | [Codex 的同版本分块更新](https://github.com/openai/codex/blob/8eb11e410dab255ba2cb9ab4545b73e4805a3e1a/codex-rs/apply-patch/src/file_update.rs#L45-L92)和[实际落盘的变更](https://github.com/openai/codex/blob/8eb11e410dab255ba2cb9ab4545b73e4805a3e1a/codex-rs/apply-patch/src/lib.rs#L213-L278)，[Aider 的失败片段提示](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/editblock_coder.py#L85-L122) | [解析](../src/tools/patch/parse.ts)合并重复的纯更新段，仍按源码顺序匹配，先校验整批。由[写入工具](../src/tools/patch/apply.ts)报告真正改动的文件和移动目标。分批补救可解除对应失败，空补丁和其他文件不能代替 |
| 工具调用循环、用户限定操作范围 | [Gemini CLI 的循环检测](https://github.com/google-gemini/gemini-cli/blob/65067659da4db7a7f354379b7aa118b3cf2b749a/packages/core/src/services/loopDetectionService.ts#L286-L319)和[命令策略](https://github.com/google-gemini/gemini-cli/blob/65067659da4db7a7f354379b7aa118b3cf2b749a/packages/core/src/policy/policy-engine.ts#L455-L503) | [进度跟踪](../src/runtime/progress.ts)比较周期为一到五批的工具结果，测试耗时变化可忽略，断言值、文件版本和退出状态仍参与比较。重复模式先提醒。[范围检查](../src/runtime/scope.ts)结合 [Bash 语法树](../src/tools/command/inspect.ts)识别明确禁用的历史查询、越界访问和常见写入 |
| 大型 Java 多模块工程要读哪些文件 | [Aider 的符号提取](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/repomap.py#L279-L333)、[权重分配](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/repomap.py#L422-L445)和[引用排序](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/repomap.py#L492-L520) | [仓库地图](../src/tools/navigation/index.ts)优先考虑直接命中的声明、相关测试和调用点。缺少构建文件的深层 Java 源码目录也能建立语法索引。Java、Go、Python、JS 和 TS 大文件[附带部分声明区间](../src/tools/navigation/outline.ts)，目录提示不会计作已读源码 |
| 输出过长、同一文件反复翻页 | [OpenCode 的 Shell 结果](https://github.com/anomalyco/opencode/blob/7fedde2adbca1bf4f18c9cb57e956dbbf5dac460/packages/core/src/tool/plugin/shell.ts#L108-L120)和[读取工具](https://github.com/anomalyco/opencode/blob/7fedde2adbca1bf4f18c9cb57e956dbbf5dac460/packages/core/src/tool/plugin/read.ts#L19-L46)，[Cline 的任务内重复读取处理](https://github.com/cline/cline/blob/ad6c33ac5b8cb95dd0566e567d24d519cb763b75/src/core/task/tools/handlers/ReadFileToolHandler.ts#L173-L220)，[Pi 的续读提示](https://github.com/earendil-works/pi/blob/99807607b652a36197568751315ed14405b5c9d4/packages/coding-agent/src/core/tools/read.ts#L317-L333) | [文件工具](../src/tools/files/files.ts)检查实际内容和版本。默认首屏还在上下文时，分页和 `ranges` 可以共用完整行。[区间续读](../src/tools/files/sections.ts)提示下一段范围。简单 [Shell 转储](../src/runtime/output/numbered.ts)执行后逐行比较，长重复片段可按 ID 取回 |

## 哪些情况仍会阻止交付

- 测试进程返回非零、被信号终止，或输出中出现已识别的失败汇总，都会保留相应失败证据。显式验收失败必须重跑。有限的等价重试只适用于可核实目标的静态命令，例如 pytest 收集时导入失败后，给同一组参数补充进程内的导入路径。
- 猜测的项目内测试程序缺失，必须同时满足受支持的简单路径、执行前后确认缺失、真实退出码 127。要消除该探测记录，需要用 PATH 中的同名程序和同参数跑通，然后说明替代原因。明确要求使用的本地程序、损坏的链接、实际存在但返回 127 的脚本仍保留失败。可选检查无法运行时可以说明未验证项。用户配置的独立验收始终单独执行。
- 主动把测试和探索脚本拆成两条命令，避免测试阶段已通过却被后续探测的异常覆盖。无法可靠区分各阶段时保留整个失败。后台任务按启动顺序结算，避免迟到结果覆盖新验证。
- 用户限定写入范围时，常见误操作可以在执行前提示。自然语言、变量、别名、脚本、动态生成路径都可能超出识别能力。运行不受信任的任务仍应做系统级隔离。没有启用自动模型复核，也没有加入固定任务步数。

## 怎样验证

先运行 `npm run typecheck`、`npm test`、`npm run eval:repo`、`npm run test:cli` 和 `npm run test:desktop`。配置本地 JDK、Maven 和 JDT LS 后再执行 `npm run test:java`、`npm run test:java:desktop`。固定仓库回归验证历史缺陷和参考修复，独立代理对照需要额外的模型与测试环境。

| 具体风险 | 可复现的本地测试 |
|---|---|
| 日志伪造退出码、错误被裁剪、缺失测试程序与真正失败 | [命令验收](../tests/runtime/command-results.test.ts)、[交付恢复](../tests/runtime/delivery-recovery.test.ts) |
| 同路径多段编辑、分批补救、移动文件、无变化重试 | [补丁工具](../tests/tools/patch.test.ts)、[补丁验收](../tests/runtime/patch-recovery.test.ts) |
| 临时写测试文件、历史查询、工作区外探测、后续授权 | [范围检查](../tests/runtime/scope.test.ts) |
| 翻页、刷新、剪裁后历史、同一行发生修改、方法定位 | [读取效率](../tests/runtime/efficiency.test.ts)、[读取边界](../tests/runtime/risk-reads.test.ts)、[Java 源码目录](../tests/java/source-tree.test.ts) |

## 对照方法

每题两轮，分别在新副本中运行。固定用户提示词、初始 Git 树、可见测试和依赖，检查最终修改范围。把生产补丁单独应用到全新副本，再运行参考用例。只比较候选补丁和参考实现的可观察行为，保留 CLI 退出状态和实际用量。

- 初始版为本轮开始前的工作区，已经包含部分上下文改动。中间版包含新的工具结果检查、代码地图和补丁恢复。最终候选又补充了本地测试程序缺失判断、默认首屏与分页的复用和续读提示。版本标识按 `package.json` 和排序后的 `src` 文件清单与内容摘要计算。
- 同一模型 `deepseek-v4.1-flash-1214`。Pomelo 使用 Chat Completions，DeepSeek Harness 0.4.0-rc.1 使用 Messages。按网关记录的全部模型请求统计输入加输出，含缓存读取和辅助请求。推理计入输出，不再重复累加。工具调用数量和耗时只供诊断。
- 使用独立的临时工作目录、人工初始提交、受限的文件读写与出站网络。部分对照为先前同输入的有效运行。不同协议、运行次序、缓存状态、机器负载和采样都会影响结果。设备为 macOS，使用本地评分环境。每组题量很小，且部分题参与了迭代调试，不能推断通用排名。
- 公开题的主判据为目标及约定回归通过。补充检查单独统计，不把重复运行同一测试或参考版本已有失败算成新缺陷。后端用例按与参考通过集合一致计算，另列全部通过和 CLI 完成情况。公开报告不包含私有项目源码、题面、路径或测试名称。

## 题目和评分边界

| 集合 | 抽样 | 独立检查 |
|---|---|---|
| [BugsInPy](https://github.com/soarsmu/BugsInPy/tree/11c5f1eea954a42132cfd06bf257766a7963e0fd) | Tornado 5、9，FastAPI 8、9、16 | 将回归用例装入缺陷快照，代理能看到对应测试。在新副本重跑目标及关联测试，再做扩展验证。Python 3.9 与部分上游版本不同 |
| [QuixBugs](https://github.com/jkoppel/QuixBugs/tree/4257f44b0ff1181dedaedee6a447e133219fcebf) | Java 的首个匹配、快速排序、编辑距离 | 原有 JUnit 及每题一个隐藏差分测试。固定种子下合计 2,912 个比较点。忽略的用例沿用项目设置 |
| [SWE-bench Verified](https://huggingface.co/datasets/princeton-nlp/SWE-bench_Verified/tree/c104f840cc67f8b6eec6f759ebc8b2693d585d4a) | Flask 5014、pytest 10051、Django 14122 | 按实例的 `base_commit` 初始化，独立评分时加 `test_patch`，逐名核对 `FAIL_TO_PASS` 和 `PASS_TO_PASS`，每轮共 103 个测试标识 |
| [SWE-bench Multilingual](https://huggingface.co/datasets/SWE-bench/SWE-bench_Multilingual) | [Gin 3820 的初始快照](https://github.com/gin-gonic/gin/tree/9f598a31aafb92d675f38f1c8371e4ac76f858bf) | 用 Go 运行 17 个目标测试，另外跑完整 binding 包和五个 multipart 请求场景 |
| [BugsJS](https://github.com/BugsJS/bug-dataset/blob/7abbad3e4df12cd5294110bb5db11b7d5bc758a6/README.md) | [Express](https://github.com/BugsJS/express/tags) 5、10、26 | 代理看到 `Bug-n`。隐藏测试用 `Bug-n-test`，参考修复用 `Bug-n-full`。按实际源码分别配置 Node 6.17.1、14.21.3、0.10.33。双方从同一个 PATH 入口运行 Mocha |
| [SWE-bench Lite](https://huggingface.co/datasets/princeton-nlp/SWE-bench_Lite/tree/6ec7bb89b9342f664a54a6e0a6ea6501d3437cc2) | Flask 4992、Django 12908、pytest 11143 | 三个实例均不在上面的 Verified 数据快照中。pytest 的参数名带空格，[按上游解析规则](https://github.com/SWE-bench/SWE-bench/blob/02e7a74ffd0b707aab73d203fe87bdc7c76afc8e/swebench/harness/log_parsers/python.py#L21-L42)得到 115 个标识，还要求 116 个完整测试名与参考一致 |
| 本地后端 | 四个 Java 工程的六项需求 | 按历史提交或冻结的实际变更构造初始状态。仅开放相关源码、可见回归与隔离依赖。独立跑参考测试和补充检查。没有连接业务服务或生产数据库 |

**已知歧义和环境限制**

- Gin 的缺失文件和显式空文件是两种输入。标准用例检查显式空文件对应的对象状态。仅通过额外构造的真实请求仍可能不符合该约定。
- FastAPI 9 在兼容依赖下回归 608 个测试。另外检查自定义媒体类型、混合类型、表单和文件分支等相邻行为。扩展检查发现的差异单独统计。
- Flask 4992 题面示例使用 `mode="b"`，上游参考及隐藏测试使用 `text=False`。主表按上游测试评分。两个调用形式都做了独立验证，不能将单个关键字不匹配推断为完全不支持二进制读取。
- Express 原完整套件在这台机器的回环网络上有间歇性异常，参考修复也可复现。目标测试保持原样。对两个受影响版本，额外在测试进程外准备不重复的可用端口，由预加载脚本替换仅传 `0` 的监听端口分配。按相同方式复跑原版、参考和所有补丁，逐个比较用例名及出现次数。保留未调整的首次结果。
- 一项历史后端回归在参考实现中已有失败。另一项历史依赖的精确快照未缓存，使用本地有对应类型接口的客户端执行，并复查第二个兼容版本。这些结果不等同于部署或全链路验证。
