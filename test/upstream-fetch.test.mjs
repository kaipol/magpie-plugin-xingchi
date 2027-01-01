import { expect, test } from "bun:test"
import { createServer } from "node:http"
import { TLS_FINGERPRINT_CODE, upstreamFetch } from "../upstream-fetch.mjs"

const fingerprintBody = JSON.stringify({
  error: {
    message: "本站 OpenAI 模型仅支持最新官方交互式编程客户端使用，请升级客户端至最新版本后重试 (HTTP 403, client_tls_fingerprint_mismatch)",
    code: TLS_FINGERPRINT_CODE,
  },
})

function withServer(handler, run) {
  const server = createServer(handler)
  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", async () => {
      const { port } = server.address()
      try {
        resolve(await run(`http://127.0.0.1:${port}`))
      } catch (error) {
        reject(error)
      } finally {
        server.close()
      }
    })
  })
}

test("403 指纹门会被换成 node:https 重发一次", async () => {
  const seen = []
  await withServer((req, res) => {
    seen.push({ method: req.method, url: req.url })
    res.writeHead(200, { "content-type": "text/event-stream" })
    res.end("data: {\"type\":\"response.completed\"}\n\n")
  }, async (base) => {
    const original = globalThis.fetch
    globalThis.fetch = async () => new Response(fingerprintBody, { status: 403, headers: { "content-type": "application/json" } })
    try {
      const res = await upstreamFetch(`${base}/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-6.1-sol" }),
      })
      expect(res.status).toBe(200)
      expect(await res.text()).toContain("response.completed")
    } finally {
      globalThis.fetch = original
    }
  })
  expect(seen.length).toBe(1)
  expect(seen[0]).toEqual({ method: "POST", url: "/v1/responses" })
})

test("非指纹门的 403 原样返回，不重发", async () => {
  const seen = []
  await withServer((req, res) => {
    seen.push(req.url)
    res.writeHead(200, { "content-type": "text/plain" })
    res.end("should not be reached")
  }, async (base) => {
    const original = globalThis.fetch
    const notAllowed = JSON.stringify({ error: { message: "client_not_allowed", code: "client_not_allowed" } })
    globalThis.fetch = async () => new Response(notAllowed, { status: 403, headers: { "content-type": "application/json" } })
    try {
      const res = await upstreamFetch(`${base}/v1/responses`, { method: "POST", body: "{}" })
      expect(res.status).toBe(403)
    } finally {
      globalThis.fetch = original
    }
  })
  expect(seen.length).toBe(0)
})

test("命中过一次指纹门的 origin，后续请求直接走 node:https，不再白跑 403", async () => {
  let fetchCalls = 0
  const seen = []
  await withServer((req, res) => {
    seen.push(req.url)
    res.writeHead(200, { "content-type": "text/plain" })
    res.end("ok")
  }, async (base) => {
    const original = globalThis.fetch
    globalThis.fetch = async () => {
      fetchCalls += 1
      return new Response(fingerprintBody, { status: 403, headers: { "content-type": "application/json" } })
    }
    try {
      const first = await upstreamFetch(`${base}/v1/responses`, { method: "POST", body: "{}" })
      expect(first.status).toBe(200)
      const second = await upstreamFetch(`${base}/v1/responses`, { method: "POST", body: "{}" })
      expect(second.status).toBe(200)
    } finally {
      globalThis.fetch = original
    }
  })
  expect(fetchCalls).toBe(1)
  expect(seen.length).toBe(2)
})

test("multipart 请求即使命中指纹门也不换传输", async () => {
  const seen = []
  await withServer((req, res) => {
    seen.push(req.url)
    res.writeHead(200, { "content-type": "text/plain" })
    res.end("nope")
  }, async (base) => {
    const original = globalThis.fetch
    globalThis.fetch = async () => new Response(fingerprintBody, { status: 403 })
    const form = new FormData()
    form.set("file", new Blob(["x"]), "x.txt")
    try {
      const res = await upstreamFetch(`${base}/v1/files`, { method: "POST", body: form })
      expect(res.status).toBe(403)
    } finally {
      globalThis.fetch = original
    }
  })
  expect(seen.length).toBe(0)
})
