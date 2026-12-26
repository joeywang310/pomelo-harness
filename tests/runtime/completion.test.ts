import { expect, test } from "bun:test"
import { Session, workspace } from "../../src"
import type { Reply } from "../../src/providers/model"
import { Completion } from "../../src/runtime/completion"

const answer = (content: string): Reply => ({ role: "assistant", content })
function plan(status: string, text = "verify"): Reply {
  return { role: "assistant", content: null, tool_calls: [{ id: "plan", type: "function", function: {
    name: "update_plan", arguments: JSON.stringify({ steps: [{ text, status }] })
  } }] }
}

test("pending plan blocks delivery and command checks until plan is finished", async () => {
  const steps = [plan("in_progress"), answer("premature"), plan("completed"), answer("ready")]
  const checks: string[] = []
  const retries: string[] = []
  const session = new Session({ tools: await workspace("."), model: async () => steps.shift()!,
    emit(e) { if (e.type === "retry") retries.push(e.reason) },
    check: async text => { checks.push(text); return undefined }
  }, "test")
  await session.submit("go")
  expect(checks).toEqual(["ready"])
  expect(retries[0]).toContain("Unfinished plan: verify")
})

test("a replacement checklist cannot silently remove open work, repeated failure stops", async () => {
  const steps = [plan("pending"), plan("completed", "another item")]
  const session = new Session({ tools: await workspace("."), model: async () => steps.shift() ?? answer("done") }, "test")
  await expect(session.submit("go")).rejects.toThrow("Dropped steps")
  const blocked = new Session({ tools: await workspace("."), model: async () => steps.shift() ?? answer("done") }, "test")
  steps.push(plan("blocked", "credentials needed"))
  await expect(blocked.submit("go")).rejects.toThrow("credentials needed")
})

test("only unresolved critical failures count, success on another command does not erase evidence", () => {
  const state = new Completion()
  const shell = { callId: "x", name: "shell", args: { command: "npm test" }, ok: false, output: "exit 1" }
  state.observe(shell)
  state.observe({ ...shell, ok: true, args: { command: "git status" } })
  expect(state.inspect()).toContain("npm test")
  state.observe({ ...shell, ok: true })
  expect(state.inspect()).toBeUndefined()
  state.observe(shell)
  state.observe({ ...shell, name: "update_plan", ok: true, args: {
    steps: [{ text: "reproduce", status: "completed" }], resolved: ["shell npm test"], reason: "Expected failure reproduced"
  } })
  expect(state.inspect()).toBeUndefined()
})

test("optional review cannot execute tools, shares step budget and skips a simple answer", async () => {
  const tools = await workspace(".")
  const steps = [plan("pending"), plan("completed"), answer("candidate"), answer('{"status":"incomplete","reason":"missing test"}'),
    answer("final"), answer('{"status":"completed"}'), answer("simple")]
  const reviewed: string[] = [], answers: string[] = []
  const session = new Session({ tools, review: true, maxSteps: 6, model: async (history, _, __, meter) => {
    if (meter?.review) reviewed.push(history.at(-2)!.content!)
    return steps.shift()!
  }, emit(e) { if (e.type === "done") answers.push(e.answer) } }, "test")
  await session.submit("complex")
  await session.submit("hello")
  expect(reviewed).toEqual(["candidate", "final"])
  expect(answers).toEqual(["final", "simple"])
  const attack = [plan("pending"), plan("completed"), answer("candidate"), plan("completed")]
  await expect(new Session({ tools, review: true, model: async () => attack.shift()! }, "x").submit("go"))
    .rejects.toThrow("禁止调用工具")
})

test("a failure printed by a command cannot masquerade as a user refusal", async () => {
  const tools = await workspace(".", { shell: true })
  const replies: Reply[] = [{ role: "assistant", content: null, tool_calls: [{
    id: "failure", type: "function", function: {
      name: "shell", arguments: JSON.stringify({ command: "echo 'User denied access'; exit 1" })
    }
  }] }]
  const session = new Session({ tools, model: async () => replies.shift() ?? answer("done") }, "test")
  await expect(session.submit("go")).rejects.toThrow("shell echo")
})

test("an actual denial is reported alongside the answer and does not request another attempt", async () => {
  let approvals = 0
  const tools = await workspace(".", { approve: async () => { approvals++; return false } })
  const replies: Reply[] = [{ role: "assistant", content: null, tool_calls: [{
    id: "denied", type: "function", function: { name: "shell", arguments: '{"command":"echo hello"}' }
  }] }]
  const notices: string[] = []
  const session = new Session({ tools, model: async () => replies.shift() ?? answer("blocked"),
    emit: e => { if (e.type === "notice") notices.push(e.text) }
  }, "test")
  await session.submit("go")
  expect(approvals).toBe(1)
  expect(notices[0]).toContain("shell")
})

test("a job that fails during the acceptance check invalidates the candidate answer", async () => {
  const tools = await workspace(".", { shell: true })
  const replies: Reply[] = [{ role: "assistant", content: null, tool_calls: [{
    id: "start", type: "function", function: { name: "shell", arguments: JSON.stringify({
      command: "echo ready; read line; exit 42", background: true, yield_ms: 1000
    }) }
  }] }]
  let id = ""
  const session = new Session({
    tools, model: async () => replies.shift() ?? answer("done"),
    emit: e => { if (e.type === "tool") id = JSON.parse(e.output).process_id },
    check: async (_, signal) => {
      await tools.get("write_stdin")!.run({ process_id: id, input: "go\n" }, signal)
      const last = await tools.get("process_output")!.run({ process_id: id, offset: 6, yield_ms: 1000 }, signal)
      expect(JSON.parse(last).status).toBe("exit 42")
      return undefined
    }
  }, "test")
  await expect(session.submit("go")).rejects.toThrow("shell echo ready")
})
