import { Task } from "./Task"
import { prefix } from "../../../src/text"
import { useState } from "react"
import * as Dialog from "@radix-ui/react-dialog"
import { Trash2 } from "lucide-react"
import { send, toast } from "../store"

// 只在每轮的第一条用户消息旁提供入口，插话、工具和回答作为整体处理。
export function Turn(props: { id:string; turnId:string; text:string; busy:boolean; excluded?:boolean; decision?:string; interrupted?:boolean }) {
  const {id,turnId,text,busy} = props
  const [open, show] = useState(false)
  const [saving, lock] = useState(false)
  return <div className={"turn-question"+(props.excluded?" excluded":"")}>
    <Task {...props}/>
    <Dialog.Root open={open} onOpenChange={show}>
      <Dialog.Trigger className="icon turn-delete" disabled={busy} aria-label="删除这轮对话"
        title={busy ? "任务结束后可删除" : "删除这轮对话"}><Trash2 size={15}/></Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="overlay"/>
        <Dialog.Content className="dialog turn-dialog">
          <Dialog.Title>删除这轮对话？</Dialog.Title>
          <blockquote>{prefix(text,160)}{text.length > 160 && "…"}</blockquote>
          <Dialog.Description>将从聊天和后续模型请求中移除本轮提问、补充指令、工具结果和回答，并清除覆盖该轮或后续轮次的摘要。本轮的固定项和文件快照也将删除，其他轮次保留。不会撤销文件改动或清除独立执行日志。</Dialog.Description>
          <div className="actions">
            <Dialog.Close className="secondary">取消</Dialog.Close>
            <button className="destructive" disabled={busy || saving} onClick={async () => {
              lock(true)
              const result = await send({ type: "deleteTurn", id, turnId })
              lock(false)
              if (result !== undefined) {
                show(false)
                toast("已删除这轮对话")
              }
            }}>确认删除本轮</button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
    <div className="bubble user">{text}</div>
  </div>
}
