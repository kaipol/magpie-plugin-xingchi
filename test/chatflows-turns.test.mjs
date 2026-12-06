import { expect, test } from "bun:test"
import { ChatflowsAIPlugin } from "../index.mjs"
import { countUserInputs, isPersonalUserInput, packResponsesHistory } from "../history.mjs"
import { SITES } from "../sites.mjs"

const site = SITES.chatflowsai
const model = "gpt-6.1-sol"
const ask = (index) => ({ role: "user", content: `ask ${index}` })
const toolResult = (index) => ({
  role: "user",
  content: [{ type: "tool_result", tool_use_id: `c${index}`, content: "ok" }],
})
const send = (client, input, session = "chatflows-turn-test") => client.fetch(`${site.baseUrl}/responses`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-magpie-session": session },
  body: JSON.stringify({ model, input }),
})

async function withFetch(fetcher, run) {
  const original = globalThis.fetch
  globalThis.fetch = fetcher
  try { await run() } finally { globalThis.fetch = original }
}

test("只计用户亲自输入，tool_result / *_call_output 不计", () => {
  const input = [
    ask(0),
    { type: "function_call", call_id: "c0", name: "read", arguments: "{}" },
    { type: "function_call_output", call_id: "c0", output: "ok" },
    toolResult(0),
    { role: "user", content: [{ type: "text", text: "typed reply" }] },
  ]
  expect(countUserInputs(input)).toBe(3)
  expect(countUserInputs(input, { includeToolResults: false })).toBe(2)
  expect(isPersonalUserInput(input[0])).toBe(true)
  expect(isPersonalUserInput(input[3])).toBe(false)
  expect(isPersonalUserInput(input[4])).toBe(true)
})

test("历史封装按用户亲自输入计数，工具结果不会触发额外切分", () => {
  const input = [ask(0), ask(1), toolResult(0), toolResult(1), ask(2)]
  expect(packResponsesHistory(input, 3, undefined, { userInputOnly: true })).toBe(input)

  const longer = [ask(0), ask(1), ask(2), ask(3), ask(4), toolResult(0), toolResult(1)]
  const packed = packResponsesHistory(longer, 3, undefined, { userInputOnly: true })
  expect(packed).not.toBe(longer)
  expect(countUserInputs(packed, { includeToolResults: false })).toBeLessThanOrEqual(3)
})

test("同一会话 100 次用户输入内放行，工具续发不占额度，第 101 次拒绝", async () => {
  let calls = 0
  await withFetch(async (url) => {
    expect(String(url)).toBe(`${site.baseUrl}/responses`)
    calls++
    return Response.json({ status: "completed", output: [] })
  }, async () => {
    const plugin = await ChatflowsAIPlugin({})
    const client = await plugin.auth.loader(async () => ({
      type: "api", key: "chatflows-turn-key", metadata: { site: "chatflowsai" },
    }))
    for (let i = 0; i < 100; i++) {
      expect((await send(client, [ask(i)], "rolling-window-test")).status).toBe(200)
    }
    // 工具续发沿用最后一条用户输入，不应增加计数。
    const continuation = [
      ask(99),
      { type: "function_call", call_id: "c99", name: "read", arguments: "{}" },
      { type: "function_call_output", call_id: "c99", output: "ok" },
    ]
    expect((await send(client, continuation, "rolling-window-test")).status).toBe(200)
    expect(calls).toBe(101)

    const rejected = await send(client, [ask(100)], "rolling-window-test")
    expect(rejected.status).toBe(400)
    const payload = await rejected.json()
    expect(payload.error.code).toBe("session_turn_limit_exceeded")
    expect(payload.error.message).toContain("100")
    expect(payload.error.message).toContain("/new")
    expect(payload.error.message).toContain("/clear")
    expect(calls).toBe(101)
  })
})

test("上游明确说 1 小时 100 次时直接给出切换提示，不做历史重排重试", async () => {
  let calls = 0
  await withFetch(async () => {
    calls++
    return Response.json({ error: {
      code: "session_turn_limit_exceeded",
      message: "每会话滚动 1 小时内超过 100 次用户输入",
    } }, { status: 400 })
  }, async () => {
    const plugin = await ChatflowsAIPlugin({})
    const client = await plugin.auth.loader(async () => ({
      type: "api", key: "chatflows-hourly-key", metadata: { site: "chatflowsai" },
    }))
    const response = await send(client, [ask(0)], "hourly-error-test")
    expect(response.status).toBe(400)
    const payload = await response.json()
    expect(payload.error.code).toBe("session_turn_limit_exceeded")
    expect(payload.error.message).toContain("/new")
    expect(calls).toBe(1)
  })
})
