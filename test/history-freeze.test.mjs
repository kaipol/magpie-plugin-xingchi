import { expect, test } from "bun:test"
import { isFrozenBlock, countModelActions } from "../history-freeze.mjs"
import { packResponsesHistory } from "../history.mjs"

const user = (text) => ({ role: "user", content: text })
const call = (index) => ({ type: "function_call", call_id: `c${index}`, name: "read", arguments: "{\"i\":" + index + "}" })
const result = (index, output = `exact result ${index}`) => ({ type: "function_call_output", call_id: `c${index}`, output })
const tools = (count) => [user("Continue the task."), ...Array.from({ length: count }, (_, i) => [call(i), result(i)]).flat()]
const turns = (count) => Array.from({ length: count }, (_, i) => [
  user(`question ${i}`), { role: "assistant", content: `answer ${i}` },
]).flat()
const blocks = (input) => input.filter(isFrozenBlock)

function recordsOf(block) {
  return block.content[0].text.split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line).record)
}

function imagesOf(input) {
  return input.flatMap((item) => [item.content, item.output]
    .filter(Array.isArray).flat().filter((part) => part?.type === "input_image"))
}

test("高模型动作上限使用冻结块，低上限仍走单归档", () => {
  const input = tools(120)
  const frozen = packResponsesHistory(input, undefined, 100)
  expect(blocks(frozen).length).toBe(1)
  expect(countModelActions(frozen)).toBeLessThanOrEqual(100)
  const isAnchor = (item) => item?.role === "user" &&
    item.content?.[0]?.text?.startsWith("[HISTORY_FREEZE_INDEX]")
  expect([...recordsOf(blocks(frozen)[0]),
    ...frozen.filter((item) => !isFrozenBlock(item) && !isAnchor(item))]).toEqual(input)

  const archive = packResponsesHistory(input, undefined, 50)
  expect(blocks(archive).length).toBe(0)
  expect(archive[0].content[0].text).toContain("EARLIER CONVERSATION")
  expect(countModelActions(archive)).toBeLessThanOrEqual(50)
})

test("冻结块在追加请求后保持原样，旧块不被重新切分", () => {
  const first = packResponsesHistory(tools(120), undefined, 100)
  const second = packResponsesHistory(tools(150), undefined, 100)
  const old = blocks(first)
  const next = blocks(second)
  expect(old.length).toBeGreaterThan(0)
  expect(next.slice(0, old.length)).toEqual(old)
  expect(countModelActions(second)).toBeLessThanOrEqual(100)
})

test("图片与未决工具在冻结时保留，图片不进入文本记录", () => {
  const input = tools(120)
  const image = { type: "input_image", image_url: "data:image/png;base64,AAAA", detail: "high" }
  const target = input.find((item) => item.type === "function_call_output" && item.call_id === "c1")
  target.output = [{ type: "input_text", text: "screenshot" }, image]
  const pending = { type: "function_call", call_id: "still-pending", name: "read", arguments: "{}" }
  input.push(pending)
  const packed = packResponsesHistory(input, undefined, 100)
  expect(blocks(packed).length).toBeGreaterThan(0)
  expect(imagesOf(packed)).toEqual(imagesOf(input))
  expect(packed.includes(pending)).toBe(true)
  for (const block of blocks(packed)) {
    expect(JSON.stringify(recordsOf(block))).not.toContain("data:image/png")
  }
})

test("用户轮次不够时冻结索引会让位", () => {
  const packed = packResponsesHistory(tools(120), 1, 100)
  expect(blocks(packed).length).toBeGreaterThan(0)
  expect(packed.filter(item => item?.role === "user" &&
    item.content?.[0]?.text?.startsWith("[HISTORY_FREEZE_INDEX]")).length).toBe(0)
  expect(packed.filter(item => item?.role === "user").length).toBeLessThanOrEqual(1)
})

test("用户轮次无法容纳冻结块时回退单归档", () => {
  const input = turns(110)
  const packed = packResponsesHistory(input, 20, 100)
  expect(blocks(packed).length).toBe(0)
  expect(packed[0].content[0].text).toContain("EARLIER CONVERSATION")
  expect(packed.filter((item) => item?.role === "user").length).toBeLessThanOrEqual(20)
})
