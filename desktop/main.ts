import { app, BrowserWindow, dialog, ipcMain, Menu, utilityProcess } from "electron"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { writeFile } from "node:fs/promises"
import { mkdirSync } from "node:fs"
import { command, type Input, type Result } from "./protocol"
import { Settings } from "./settings/settings"

app.setName("Pomelo")
const testHome = process.env.POMELO_TEST_HOME
if (testHome) app.setPath("userData", testHome)
const home = app.getPath("userData")
const settings = new Settings(home)
mkdirSync(home, { recursive: true, mode: 0o700 })
const here = fileURLToPath(new URL(".", import.meta.url))
const url = (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) ||
  pathToFileURL(join(here, "../renderer/index.html")).href
let win: BrowserWindow | undefined
let worker: Electron.UtilityProcess | undefined
let stopping = false
let next = 0
const waiting = new Map<number, { resolve: (value: string) => void; reject: (error: Error) => void }>()

/** 每次调用分配序号，异步结果按序号返回。工具进度和终端输出主动推送，不占用请求队列。 */
function request(input: Input) {
  if (!worker) throw Error("Agent 进程未启动，请重启 Pomelo")
  const serial = ++next
  return new Promise<string>((resolve, reject) => {
    waiting.set(serial, { resolve, reject })
    worker!.postMessage({ input, serial })
  })
}

function startWorker() {
  worker = utilityProcess.fork(join(here, "worker.js"), [home], { serviceName: "Pomelo Agent" })
  worker.on("message", (msg: Result) => {
    if ("serial" in msg) {
      const pending = waiting.get(msg.serial)
      waiting.delete(msg.serial)
      if (msg.error) pending?.reject(Error(msg.error))
      else pending?.resolve(msg.data ?? "")
    } else if (win && !win.isDestroyed()) win.webContents.send("pomelo:event", msg)
  })
  worker.on("exit", code => {
    worker = undefined
    for (const call of waiting.values()) call.reject(Error("后台进程已退出"))
    waiting.clear()
    if (stopping) app.quit()
    else {
      console.error("Agent 进程退出", code)
      win?.webContents.send("pomelo:event", { type: "offline" })
    }
  })
}

function createWindow() {
  const window = win = new BrowserWindow({
    width: 1360, height: 870, minWidth: 900, minHeight: 620, show: false, title: "Pomelo",
    titleBarStyle: "hiddenInset", trafficLightPosition: { x: 18, y: 19 }, backgroundColor: "#fbfbfa",
    webPreferences: {
      preload: join(here, "../preload/index.cjs"), sandbox: true,
      contextIsolation: true, nodeIntegration: false, webviewTag: false
    }
  })
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
  window.webContents.on("will-navigate", e => e.preventDefault())
  window.webContents.session.setPermissionRequestHandler((_sender, _permission, callback) => callback(false))
  window.webContents.on("will-prevent-unload", event => {
    const choice = dialog.showMessageBoxSync(window, {
      message: "文件还有未保存的编辑，确定放弃？", buttons: ["继续编辑", "放弃编辑"], defaultId: 0, cancelId: 0
    })
    // Electron 的此事件表示窗口正在阻止关闭。用户确认放弃时才取消阻止。
    if (choice === 1) event.preventDefault()
  })
  window.on("closed", () => {
    win = undefined
    worker?.postMessage({ serial: 0, input: { type: "detach" } })
  })
  window.once("ready-to-show", () => { if (!testHome) window.show() })
  window.loadURL(url)
}

app.whenReady().then(() => {
  if (testHome) app.dock?.hide()
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: "appMenu" }, { role: "editMenu" },
    { label: "视图", submenu: [{ role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { role: "togglefullscreen" }] },
    { role: "windowMenu" }
  ]))
  startWorker()
  ipcMain.handle("pomelo:command", async (event, raw) => {
    const frame = event.senderFrame
    if (!win || frame !== win.webContents.mainFrame || frame.url !== new URL(url).href) throw Error("无效窗口")
    const parsed = command.safeParse(raw)
    if (!parsed.success) throw Error("参数格式不正确，请检查填写的内容")
    const input = parsed.data
    if (input.type === "metrics" && input.exportReport) {
      const report = await request(input)
      const result = await dialog.showSaveDialog(win, {
        title:"导出筛选范围内所有任务的统计", defaultPath:"pomelo-"+Date.now()+".json",
        filters:[{name:"JSON",extensions:["json"]}]
      })
      if (result.canceled || !result.filePath) return ""
      await writeFile(result.filePath, report, {mode:0o600})
      return "已导出任务统计"
    }
    if (!worker && input.type === "init") startWorker()
    if (input.type === "settings" || input.type === "init") return settings.handle(input, request)
    if (settings.busy && (input.type === "resumeQueue" || input.type === "send" || input.type === "compact" || input.type === "model")) throw Error("请等待供应商更新完成")
    if (input.type==="isolate" || input.type==="integrate") {
      const create = input.type==="isolate"
      const result = await dialog.showMessageBox(win,{
        message:create ? "创建本地 Git 分支及隔离工作区？" : "将已审阅的变更写入原项目？",
        detail:create ? "从提交 " + input.base + " 创建，不带入未提交修改。Git 可能运行本地配置的过滤器。" :
          "将再次检查冲突。仅更新原项目工作目录，不暂存或提交。",
        buttons:[create?"创建":"合入","取消"],defaultId:1,cancelId:1
      })
      if (result.response!==0) throw Error("已取消")
    }
    if (input.type==="undoFile") {
      const response = await dialog.showMessageBox(win,{
        message:"撤销本次任务对 " + input.file + " 的修改？",
        detail:"恢复首次写入前的文件状态。若磁盘版本不再匹配，操作会停止。暂存区保持不变。",
        buttons:["撤销文件修改","取消"],defaultId:1,cancelId:1
      })
      if (response.response!==0) throw Error("已取消")
    }
    if (input.type === "open") {
      const result = await dialog.showOpenDialog(win, { title: "打开项目", properties: ["openDirectory"] })
      return result.canceled ? "" : request({ type: "folder", root: result.filePaths[0] })
    }
    // 只采信后台会话的实际权限。窗口不能通过伪造参数跳过保存或启动终端的确认。
    if (input.type === "save" || (input.type === "terminal" && input.action === "start")) {
      const result = await request({ type: "tryManual", command: input })
      if (result !== "needsApproval") return result
      const saving = input.type === "save"
      const response = await dialog.showMessageBox(win, {
        message: saving ? "保存对 " + input.path + " 的编辑？" : "启动本机终端？",
        detail: saving ? "将检查磁盘版本，若有冲突则停止写入。" : "终端以当前用户身份运行，不受工作区边界限制。模型不能向这个终端发送命令。",
        buttons: [saving ? "保存" : "启动", "取消"], defaultId: 1, cancelId: 1
      })
      if (response.response !== 0) throw Error("已取消")
    }
    return request(input)
  })
  createWindow()
  app.on("activate", () => { if (!win && !stopping) createWindow() })
})

app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit() })
// 关闭窗口可能被未保存的编辑拦截。等窗口确实关闭后再清理后台任务。
app.on("will-quit", event => {
  if (!worker) return
  event.preventDefault()
  if (stopping) return
  stopping = true
  worker.postMessage({ serial: 0, input: { type: "shutdown" } })
  setTimeout(() => worker?.kill(), 5500).unref()
})
