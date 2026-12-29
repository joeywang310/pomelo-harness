// 只规范可以确定含义的别名，保留其他字段交给原始 strict schema 校验。
// 不改 assistant 消息，避免破坏模型签名和历史前缀。
export function normalizeArguments(name:string,input:unknown) {
  if (!input || typeof input!=="object" || Array.isArray(input)) return input
  const args=input as Record<string,unknown>
  if (name==="read_file") {
    if ("offset" in args && "end" in args && !["start","limit","ranges","column"].some(k=>k in args)) {
      const {offset,end,...rest}=args
      return {...rest,ranges:[{start:offset,end}]}
    }
    if ("start" in args && "end" in args && !("ranges" in args)) {
      const {start,end,...rest}=args
      return {...rest,ranges:[{start,end}]}
    }
    if (Array.isArray(args.ranges)) {
      const rows=args.ranges
      if (rows.length>12) throw Error("Use at most 12 ranges per read_file.")
      if (rows.length===2 && rows.every(Number.isInteger))
        return {...args,ranges:[{start:rows[0],end:rows[1]}]}
      return {...args,ranges:rows.map(row=>Array.isArray(row) && row.length===2
        ? {start:row[0],end:row[1]} : row)}
    }
  }
  if (name==="shell" || name==="process_output") {
    if ("yield_time_ms" in args && !("yield_ms" in args)) {
      args.yield_ms=args.yield_time_ms
      delete args.yield_time_ms
    }
    // shell 固定在项目根运行。其他目录必须报错，不能悄悄改变命令作用范围。
    if (name==="shell" && (args.workdir==="." || args.workdir==="./")) delete args.workdir
  }
  return args
}
