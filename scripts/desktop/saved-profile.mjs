// 付费测试显式选择一个已保存的供应商。密钥和密文仍由 Pomelo 读取，测试不解密、不复制日常数据库。
import { readFile, symlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

const origin=join(homedir(),"Library/Application Support/Pomelo")
export async function savedProfile(providerId){
  if(!providerId) throw Error("真实测试会产生费用。请通过 POMELO_CONTEXT_PROVIDER 指定已保存的供应商 ID。")
  const config=JSON.parse(await readFile(join(origin,"providers.json"),"utf8"))
  const profile=config.profiles.find(p=>p.id===providerId)
  if(!profile||profile.linked||profile.auth!=="saved"||!/^[a-f0-9-]{36}$/.test(profile.keyRef)||!profile.models.length){
    throw Error("该回归需要已在 Pomelo 保存密钥的普通供应商配置")
  }
  return profile
}

export async function installFixture(home,profile,agent){
  for(const file of [profile.keyRef+".key","credentials.bin"]) await symlink(join(origin,file),join(home,file))
  await writeFile(join(home,"providers.json"),JSON.stringify({profiles:[profile],defaultId:profile.id,agent}),{mode:0o600,flag:"wx"})
}
