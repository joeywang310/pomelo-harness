// npm 解包后可能丢失 node-pty 辅助程序的可执行位。只修复本机平台，不改系统目录。
import { existsSync, chmodSync } from "node:fs"
const helper = `node_modules/node-pty/prebuilds/${process.platform}-${process.arch}/spawn-helper`
if (existsSync(helper)) chmodSync(helper, 0o755)
