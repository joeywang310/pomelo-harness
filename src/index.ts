/**
 * CLI 和 Desktop 共享的入口。运行时只依赖工具和回调，界面自己决定怎样
 * 显示事件、怎样等用户答复。这里不能导入 readline、Electron 或 React。
 */
export type { TurnResult, TaskCheckpoint } from "./runtime/turn"
export { Session, type Event } from "./runtime/session"
export { connect, provider, type Provider } from "./providers/config"
export { customProvider, listModels } from "./providers/catalog"
export { workspace, type Policy, type Request } from "./tools"
export { codingPrompt } from "./runtime/prompt"
export { shell } from "./tools/command/process"
export { tavily, type SearchProvider } from "./tools/web/search"
export { captureLimit, clip } from "./tools/shared"
export { catalog, extensionPrompt, type Catalog } from "./extensions/catalog"
export { defaults as extensionDefaults, type ExtensionConfig } from "./extensions/settings"
