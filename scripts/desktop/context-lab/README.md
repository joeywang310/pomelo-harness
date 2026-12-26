# 上下文批量实测

这套脚本通过 Electron 启动 Pomelo，从桌面 IPC 发送任务，再核对请求日志、用量、检查点、重启后的会话以及实际回答。只运行 `npm test` 或 `npm run test:desktop` 时不会启动这套付费测试。

## 运行前

- 需要 macOS、已安装的项目依赖、支持 `node:sqlite` 的 Node 和一个在 Pomelo 保存了密钥的 OpenAI Chat 兼容供应商。仅使用所选配置的首个模型。应确认供应商允许接收测试材料。
- **真实请求会产生费用。** 一次长历史组可能消耗数十万 Token。测试会沿用供应商协议与地址，脚本不打印请求头或明文密钥。运行中不应更改对应的供应商配置。
- 每批使用新的临时应用目录、SQLite 数据库和独立项目。仅链接所选配置需要的本地凭据文件，聊天内容均由脚本构造。退出后移除临时目录。批次报告包含合成回答、摘要、用量和断言结果，位于被 Git 忽略的 `out/context-lab/`。测试不读取日常聊天记录。
- 默认只读。`work` 组使用逐次审批模式，只能放行临时文件 `settings.ini` 中符合预期的一行变更，以及脚本固定的本地 grep 验收命令。该组不会批准模型生成的 Shell、外部路径或联网请求。`budget` 只在临时预设中模拟额度确认。
- 只有显式选择 `operations` 组时，脚本才会额外使用临时 Git 仓库、批准固定内容的新文件和双文件补丁、启动 `/bin/cat` 并单独审批固定输入、或允许读取单一公开页面 `https://www.iana.org/domains/reserved`。可以用用例正则排除 `public-web-fetch`。Git 测试只在临时项目内建初始提交，不接触工作目录和个人 Git 配置。
- 本地端到端回归可用 `npm run test:cli` 和 `npm run test:desktop`，两者均使用本地 HTTP 夹具，适合日常开发。

## 运行方法

先选择一个供应商，按需运行一组或一条用例。批次名不能重复，以免误覆盖上次结果。

```sh
export POMELO_CONTEXT_PROVIDER="填入供应商ID"
npm run test:context:live -- recall trial-1
npm run test:context:live -- flow trial-2 'delete|undo'
POMELO_NONSTREAM=1 npm run test:context:live -- recall trial-3 'manual-restart|threshold-95'
```

也可以直接指定打包应用。脚本不自动更新打包产物。

```sh
export POMELO_APP="$PWD/release/0.9.0/mac-arm64/Pomelo.app/Contents/MacOS/Pomelo"
node scripts/desktop/context-lab/run.mjs long verify-long 'archive-224|turns-100'
```

参数顺序为 `组名 批次名 [用例名称正则] [轮次]`。轮次默认为 1，部分组会据此变化数据，重复同一道题应沿用同一轮次和正则。`POMELO_REVIEW=1` 开启复杂操作的模型复核。使用 `POMELO_NONSTREAM=1` 可以在临时配置中关闭流式传输。未指定时沿用已保存的开关。

| 组名 | 主要覆盖 |
|---|---|
| `recall` | 手动与自动、默认和高阈值、显式选择同一摘要模型、不同语言、分段与未压缩对照 |
| `long` | 不同资料长度、关键信息在首中尾、默认 128K 的本地触发与硬上限、多段摘要、25 至 200 轮问答 |
| `quality` | 原文、手动、自动三组，核对长问题、前后更正、代码补丁、相近记录、Unicode、未知与零、权限和不可信引用 |
| `flow` | 按 ID 删除、相同问题、插话、取消、撤销、重启、连续压缩和工单状态更正 |
| `tools` | 实际文件读取、重复清理、截断与回读、失败恢复、并行工具、轮内摘要和取消 |
| `boundary` | 非法配置、极小窗口、分段上限、重复压缩、删除唯一问答、忙状态及无效摘要回退 |
| `budget` | 确认加额、拒绝、取消、拒绝后保留已提交的检查点、整批工具预算 |
| `lifecycle` | 分段与主回答中途取消、两次插话、同进程双会话并发、11 次连续压缩及回退 |
| `work` | 从摘要提取参数、按授权修改临时文件、拒绝写入、核查磁盘和重启后复述结果 |
| `operations` | 工作区搜索、Git 暂存与未暂存差异、计划和建文件、多文件补丁、提问、后台输入与终止、指定网页 |
| `legacy` | 旧摘要的标识摘录夹带已过期数字，验证重启、遗漏编号补回、继续压缩、删除与回退 |
| `dialog` | 空白会话真实交接、插入并删除题外话、更正、重启和六轮追问，对比原文、手动和自动 |

单独运行 `budget` 组的 `^reject-after-summary$` 时，可以设置 `POMELO_TEST_BUDGET=6600`，与默认的 4,800 Token 总额做同材料对照。该变量只改变此测试的临时任务预算。摘要用尽剩余额度时应保留原文，拒绝追加后不得继续请求。该场景仍按能否完成有效压缩及后续问答计分。

自动摘要对照可以给 `quality` 组中以 `-auto` 结尾的任务显式设置 `POMELO_QUALITY_WINDOW=9000` 或 `13000`。例如下列两条使用相同材料和 50% 阈值，区分小窗口限制与生成波动。两次均发真实请求，另行计费。带窗口覆盖参数的结果不参与默认回放。

```sh
POMELO_QUALITY_WINDOW=9000 npm run test:context:live -- quality small-window '^unicode-and-time-auto$'
POMELO_QUALITY_WINDOW=13000 npm run test:context:live -- quality large-window '^unicode-and-time-auto$'
```

文件修改对照需要单独运行 `work` 组。设置 `POMELO_WORK_CONTROL=direct`，可直接带原文执行相同的修改或拒绝任务。设置 `POMELO_WORK_CONTROL=clarify`，可保留压缩、文件、工具与审批条件，仅把提问改为明确区分此前整理和本轮修改的权限。两者都不会自动授予额外权限，这些对照也不作为默认回放样本。

请求返回 401、402、403 或 429 时，先保存这次任务的记录，再停止当前用例与批次。其他断言不通过时会记录问题、继续执行其余用例，批次最终以非零状态结束。不存在静默重试失败用例的流程。

## 读取结果

```sh
npm run test:context:report
npm run test:context:report -- trial-1 trial-2
```

离线命令会生成 `out/context-lab/report.html` 和 `out/context-lab/results.json`。默认收集所有批次，指定名称时只汇总所选批次。可按供应商和模型、批次、组别、传输模式和是否通过组合筛选。验收按钮会重置其他筛选，再依次筛选首个存在的批次组（`ds-final-`、`ds-main-`、`official-`、`stable-`、`v09-`、`release-`、`verify-`、`final-`）。可搜索构建标识（打包文件 SHA-256 前 12 位），查看同一版本号下不同构建的结果。报告可以离线打开，无外部脚本、字体或统计服务。点开用例可以展开所有通过的检查，并在同名用例的多次运行间切换。对照不同阶段时请留意构建、数据轮次、复核及流式设置，断言也可能变化。

回答保留原文。结构化问答的评分器接受单个 JSON、完整的 Markdown 代码围栏或一对完整的 `<escape>…</escape>` 标签，并记录包装类型。带额外说明、半截标签和多个 JSON 的回答不会从中截取答案。这个规则仅用于问答评分，不改变聊天显示。按字段精确比较答案的数值、类型、布尔值和空值。回复中出现某个文件名不足以证明其角色正确。待办、工具配对、原文是否仍在请求、是否有被删材料、传输与累计用量分别校验。请求内容来自应用脱敏日志，未对服务端存储或账单作断言。大型用例的历史由测试程序直接构造，不等于逐轮向服务发送同样数量的用户任务。

当同一批次存在完整的 `dialog` 原文、手动、自动三组时，页面会按问题列出六轮追问的累计 Token。默认从删除题外话之后起算，手动组包含删除后重做摘要的用量。勾选删除前的消耗，还会计入最初三轮和删除后失效的那份摘要。任何一条缺失用量或请求失败时不显示这组对比。

窗口占比和压缩降幅使用本地估算。账单用量需看服务上报的总 Token，已包括命中缓存的输入和输出中的推理。未取得用量的取消请求不能按零费用理解。不同请求的推理和时延会波动。一次通过不能保证同一组下次结果完全相同。

## 本机回放与故障测试

先完成 `npm run build`，或像上文一样指定打包应用。以下三条用本机 HTTP 服务，不需要密钥或历史实测数据。

```sh
node scripts/desktop/context-lab/quota-test.mjs
node scripts/desktop/context-lab/restore-test.mjs
node scripts/desktop/context-recovery-test.mjs
```

预算测试让摘要固定需要 2,000 Token，对比 4,800 和 6,600 的任务预算，并单独验证四种状态码能在多轮用例内立即停止后续输入。`restore-test.mjs` 预装两份旧摘要，在重启前后分别检查项目编号、快照之后的最终回答和删除结果。`context-recovery-test.mjs` 在隔离环境中断测试应用自己的后台进程，另模拟摘要阶段和主请求阶段的 401，检查重启后的上下文、持久化结果和请求次数。

批量回放需先从已有实测记录生成 `out/context-lab/results.json`。从新检出的仓库运行时该文件不会自动出现。对每个入选用例，回放使用同组同名、数据轮次为 1、流式且关闭复核的最近一次通过记录。步数和额度需与该组匹配，排除 `POMELO_WORK_CONTROL` 对照和 6,600 Token 等另设预算的样本。旧记录缺少额度字段时按当时的默认预算处理。缺少记录时可缩小正则范围。不同模型的样本分别启动本机应用，不需要选择真实供应商。

```sh
npm run test:context:report
node scripts/desktop/context-lab/replay.mjs my-legacy '^legacy/' stream
node scripts/desktop/context-lab/replay.mjs my-stream . stream
node scripts/desktop/context-lab/replay.mjs my-json . json
```

参数依次是新批次名、匹配 `组名/用例名` 的正则、传输模式。默认跳过公开网页用例，现有用例共 117 个，其中 116 个可全程离线。确实要由网页工具读取 IANA 公开页面时，在上述命令末尾显式添加 `--public-web`。结果保存在 `out/context-replay/<批次名>.jsonl`，不会写入实测用量报告。

回放会发本机 HTTP 请求，执行临时项目内指定的工具、审批和 SQLite 操作，核对应用发出的消息、工具顺序和重启状态。模型回复和用量是固定样本，工具参数由脚本构造，不执行记录中的任意命令。由于日志未保存所有中间摘要，多段请求复用已落盘摘要或构造最小中间摘要。因此回放只验证应用流程，无法衡量实时模型的记忆能力、服务可用性或费用。

真实界面路径另见 [context-live.mjs](../context-live.mjs)，协议与失败注入见 [context-errors.test.ts](../../../tests/runtime/context-errors.test.ts)，批量实测结论见[实测报告](../../../docs/context-test-report.md)。
