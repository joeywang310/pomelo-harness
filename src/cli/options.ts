import { profiles } from "../runtime/budget/profiles"
import { windowSize } from "../runtime/context/policy"
import { version } from "../../package.json"
import { parseArgs } from "node:util"
import { limitsSchema } from "../runtime/budget/meter"
import { priceSchema } from "../runtime/budget/usage"

export const help = `Pomelo ${version} · npm start -- [选项]
  --cwd <目录>          指定项目工作目录
  -p, --prompt <任务>   执行单个任务后退出
  --write              免确认写入工作目录
  --allow-shell        免确认运行任意命令，无沙箱
  --full-access        完全权限，免确认联网、写入、访问外部路径和执行命令
  --read-only          仅注册只读工具和计划，禁用命令与外部路径
  --extensions <文件>   从指定 JSON 加载 mcpServers 和 skills 目录
  --cc-switch          只读关联 CC Switch 中 Claude Code、Codex 已启用的 MCP 与技能
                       非交互执行 MCP 需 --full-access，仅使用可信配置
  --maven <绝对路径>    当前工程 mvn 可执行文件，默认查找 mvnw、PATH 和常用安装目录
  --maven-settings <绝对路径>  指定本项目使用的 settings.xml
  --java-home <目录>    仅为当前项目构建指定 JDK
  --no-project-preload  关闭 Java 工程自动预读，保留手动工具
  --maven-online       允许 Maven 解析远程依赖，默认离线
  --jdtls-home <目录>   可信 Java 语言服务安装目录，需命令权限
  --jdtls-java-home <目录>  语言服务 JDK，独立于业务编译
  --no-code-index      停用项目代码索引与语言服务
  --profile <模式>     quick 12、standard 32、deep 80、continuous 128（每 32 步确认）
                       各档均可单独用 --review 开启模型复核
  --retry-transient    短期限流或服务暂不可用时最多重试两次，可能额外计费
  --max-steps <次数>    每项任务的模型调用上限，默认 32
  --allow-web          免确认访问公网，TAVILY_API_KEY 启用搜索
  --concurrency <次数>  只读工具并发上限，默认 4，范围 1～16
  --context-window <数量>  单次请求上下文窗口，最小 1024 Token
  --precompute-summary  允许在长上下文 Maven 验证时并行生成一次付费摘要
  --no-auto-compact    禁用自动摘要和溢出重试
  --no-auto-prune      禁用自动折叠旧工具结果
  --max-tokens <数量>   每项任务累计输入和输出 Token 上限
  --max-cost <美元>     每项任务预估模型费用上限，需配置单价
  --price-input / --price-output <美元>  每百万 Token 输入和输出单价
  --price-cache-read / --price-cache-write <美元>  可选缓存单价
  --max-tools <次数>    工具调用上限
  --max-time-ms <毫秒>  每项任务最长时长，含等待确认
  --review             对复杂任务附加一次模型复核（消耗请求额度）
  --check <命令>        在交付前运行指定验收命令，失败时反馈给模型
  -h, --help           显示帮助

/processes  后台进程   /stop <进程 ID>  停止后台命令
/context  当前上下文   /prune  清理历史工具输出   /compact [保留重点]  压缩历史
/tools  工具列表   /plan  进度   /clear  清空会话   /cancel  取消
/queue  查看队列    /resume  恢复暂停的队列    /clear-queue  清空待办
/replan <新要求>  暂停当前批次并重新判断
/steer <补充指令>  插入当前任务    /exit  退出
普通输入按顺序排队。授权时输入 y 仅同意本次操作，回车拒绝。`

export function options() {
  const { values } = parseArgs({ options: {
    cwd: { type: "string" },
    prompt: { type: "string", short: "p" },
    check: { type: "string" },
    help: { type: "boolean", short: "h" },
    write: { type: "boolean" },
    "read-only": { type: "boolean" },
    "allow-shell": { type: "boolean" },
    "full-access": { type: "boolean" },
    "allow-web": { type: "boolean" },
    extensions: { type: "string" },
    "cc-switch": { type: "boolean" },
    maven: { type:"string" }, "maven-settings":{type:"string"}, "java-home":{type:"string"}, "no-project-preload":{type:"boolean"}, "maven-online":{type:"boolean"},
    "jdtls-home":{type:"string"}, "jdtls-java-home":{type:"string"}, "no-code-index":{type:"boolean"},
    profile: { type: "string" },
    "retry-transient": { type: "boolean" },
    review: { type: "boolean" },
    concurrency: { type: "string" },
    "context-window": { type: "string" },
    "precompute-summary": { type: "boolean" },
    "no-auto-compact": { type: "boolean" },
    "no-auto-prune": { type: "boolean" },
    "max-tokens": { type: "string" },
    "max-tools": { type: "string" },
    "max-time-ms": { type: "string" },
    "max-cost": { type: "string" },
    "price-input": { type: "string" },
    "price-output": { type: "string" },
    "price-cache-read": { type: "string" },
    "price-cache-write": { type: "string" },
    "max-steps": { type: "string" }
  } })
  if (values.help) return console.log(help)
  const readonly = values["read-only"]
  const full = values["full-access"]
  if (readonly && (full || values.write || values["allow-shell"] || values["allow-web"] || values.check)) throw Error("--read-only 不能与写入、联网或命令选项组合")
  if (!!values["jdtls-home"]!==!!values["jdtls-java-home"]) throw Error("--jdtls-home 和 --jdtls-java-home 需要同时指定")
  const name = values.profile ?? "standard"
  if (!Object.hasOwn(profiles,name)) throw Error("--profile 需要 quick、standard、deep 或 continuous")
  const profile = profiles[name as keyof typeof profiles]
  const maxSteps = Number(values["max-steps"] ?? profile.maxSteps)
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1) throw Error("--max-steps 需要正整数")
  const concurrency = Number(values.concurrency ?? 4)
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) throw Error("--concurrency 需要 1～16 的整数")
  const number = (v?: string) => v === undefined ? undefined : v.trim() ? Number(v) : NaN
  const window = windowSize.optional().safeParse(number(values["context-window"]))
  if (!window.success) throw Error("--context-window 需要 1024 到 1000000000 的整数")
  const limits = limitsSchema.safeParse({
    maxTokens: number(values["max-tokens"]), maxCostUSD: number(values["max-cost"]),
    maxToolCalls: number(values["max-tools"]), maxDurationMs: number(values["max-time-ms"])
  })
  if (!limits.success) throw Error("预算需要正数，Token、工具次数和毫秒数须为整数，最长 24 小时。")
  const rates = {
    input: number(values["price-input"]), output: number(values["price-output"]),
    cacheRead: number(values["price-cache-read"]), cacheWrite: number(values["price-cache-write"])
  }
  const priced = Object.values(rates).some(value => value !== undefined)
  const price = priceSchema.safeParse(rates)
  if ((priced || limits.data.maxCostUSD) && !price.success) throw Error("请同时填写非负单价 --price-input 和 --price-output")
  return { values, profile, readonly, full, window:window.data, maxSteps, concurrency, limits: limits.data, price: price.data }
}
