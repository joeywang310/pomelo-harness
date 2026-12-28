import { z } from "zod"

const absolute=z.string().trim().max(4096).regex(/^\/[^\x00-\x1f\x7f]*$/,"请填写绝对路径")
export const javaSettings=z.strictObject({
  maven:absolute.optional(), mavenSettings:absolute.optional(), javaHome:absolute.optional(),
  online:z.boolean().optional(),
  jdtlsHome:absolute.optional(), jdtlsJavaHome:absolute.optional(),
  disablePreload:z.boolean().optional(),
  disableIndex:z.boolean().optional()
})
export type JavaSettings=z.infer<typeof javaSettings>
export const projectSettings=javaSettings.extend({root:absolute})
