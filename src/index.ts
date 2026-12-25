/**
 * CLI 和 Desktop 共享的入口。运行时只依赖工具和回调，界面自己决定怎样
 * 显示事件、怎样等用户答复。这里不能导入 readline、Electron 或 React。
 */
export { Session, type Event } from "./runtime"
export { connect, provider, type Provider } from "./config"
export { customProvider, listModels } from "./catalog"
export { workspace, type Policy, type Request } from "./tools"
export { codingPrompt } from "./prompt"
export { shell } from "./tools/process"
export { clip } from "./tools/shared"
