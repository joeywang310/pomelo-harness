// 用界面中同一枚柚子图标生成 macOS 图标资源。发布时直接使用已生成的 icns。
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { execFileSync } from "node:child_process"
const dir = mkdtempSync(join(tmpdir(), "pomelo-icon-"))
const folder = dir + ".iconset"
const logo = readFileSync("assets/mark.svg","utf8").replace('viewBox="0 0 128 128"', 'x="162" y="143" width="700" height="700" viewBox="0 0 128 128"')
writeFileSync(dir+"/app.svg",`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024"><rect x="96" y="96" rx="195" width="832" height="832" fill="#fffaf1"/>${logo}</svg>`)
try {
  execFileSync("mkdir",[folder])
  for (const n of [16,32,128,256,512]) for (const ratio of [1,2]) {
    const file = folder+"/icon_"+n+"x"+n+(ratio===2?"@2x":"")+".png"
    execFileSync("rsvg-convert",["-w",String(n*ratio),"-o",file,dir+"/app.svg"])
  }
  execFileSync("iconutil",["-c","icns",folder,"-o","assets/icon.icns"])
} finally { for (const d of [dir,folder]) rmSync(d,{recursive:true,force:true}) }
