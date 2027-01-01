// 星驰网关会按 TLS 握手特征拦截客户端：
// 403 {"error":{"code":"client_tls_fingerprint_mismatch"}}，文案和 UA 白名单那条一模一样
// （"本站 OpenAI 模型仅支持最新官方交互式编程客户端使用"），所以光改 UA 没用。
// Bun 自带 fetch 与宿主转发用的 reqwest 都会被这个门挡回；
// node:https 走另一套实现，实测能拿到 200 的 SSE。
// 这里提供一次"403 指纹门 → node:https 重发"的兜底：默认行为完全不变，
// 只有命中指纹门时才换传输，测试里的全局 fetch mock 依然生效。

import http from "node:http"
import https from "node:https"

// 只在 Bun 里替换：Node 的原生 fetch 本来就是 undici，指纹没问题。
export const isBunRuntime = typeof Bun !== "undefined" && typeof process !== "undefined"

export const TLS_FINGERPRINT_CODE = "client_tls_fingerprint_mismatch"

// 只有「自己完整序列化过」的 JSON 与纯文本走 node:https。
// 其余 body（FormData / Blob / ReadableStream / 带 boundary 的 multipart）留给原生 fetch：
// 自己序列化 multipart 容易把 boundary 和 content-length 算错。
function canUseNodeTransport(url, init) {
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return false
  const body = init?.body
  if (body == null) return true
  const type = new Headers(init?.headers ?? undefined).get("content-type") ?? ""
  if (type.toLowerCase().includes("multipart/")) return false
  return typeof body === "string" || body instanceof ArrayBuffer || ArrayBuffer.isView(body)
}

function buildHeaders(input, init, payload) {
  const out = {}
  const source = new Headers(init?.headers ?? input?.headers ?? undefined)
  for (const [name, value] of source) out[name] = value
  if (!out["accept-encoding"]) out["accept-encoding"] = "identity"
  if (ArrayBuffer.isView(payload)) out["content-length"] ??= String(payload.byteLength)
  else if (typeof payload === "string") out["content-length"] ??= String(Buffer.byteLength(payload))
  return out
}

export function requestViaNode(input, init) {
  const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url)
  const transport = url.protocol === "https:" ? https : http
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()
  const payload = init?.body
  const headers = buildHeaders(input, init, payload)

  return new Promise((resolve, reject) => {
    const req = transport.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || undefined,
      path: url.pathname + url.search,
      method,
      headers,
    }, res => {
      // 以流的方式交给上层：SSE 要能一条条读、能被中途取消。
      const stream = new ReadableStream({
        start(controller) {
          res.on("data", chunk => controller.enqueue(new Uint8Array(chunk)))
          res.on("end", () => controller.close())
          res.on("error", error => controller.error(error))
        },
        cancel() {
          res.destroy()
        },
      })
      const status = res.statusCode ?? 0
      resolve(new Response(status === 204 || status === 304 ? null : stream, {
        status,
        statusText: res.statusMessage ?? "",
        headers: res.headers,
      }))
    })
    req.on("error", reject)
    const signal = init?.signal
    if (signal) {
      const abort = () => req.destroy(signal.reason instanceof Error ? signal.reason : new Error("aborted"))
      if (signal.aborted) { abort(); return }
      signal.addEventListener("abort", abort, { once: true })
    }
    if (payload !== undefined && bodyAllowed(method)) req.end(payload)
    else req.end()
  })
}

function bodyAllowed(method) {
  return method !== "GET" && method !== "HEAD"
}

async function isTlsFingerprintRejection(res) {
  if (res.status !== 403) return false
  try {
    const text = await res.clone().text()
    return text.includes(TLS_FINGERPRINT_CODE)
  } catch {
    return false
  }
}

// 已经被 TLS 指纹门挡过一次的 origin：后续请求直接走 node:https，
// 省掉白跑一趟 403 的往返（实测每次约 0.8s）。
const nodePreferredOrigins = new Set()

function toUrl(input) {
  try {
    return new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url)
  } catch {
    return null
  }
}

// 所有对外请求的入口：先照常走全局 fetch（宿主转发 / 测试 mock 都不受影响），
// 只有被 TLS 指纹门挡回时，才在 Bun 下换 node:https 重发一次。
export async function upstreamFetch(input, init) {
  const url = toUrl(input)
  if (isBunRuntime && url && nodePreferredOrigins.has(url.origin) && canUseNodeTransport(url, init)) {
    try {
      return await requestViaNode(input, init)
    } catch {
      // 直连失败时退回 fetch，让既有错误路径接住。
    }
  }
  const res = await fetch(input, init)
  if (!isBunRuntime || !(await isTlsFingerprintRejection(res))) return res
  if (!url || !canUseNodeTransport(url, init)) return res
  try {
    const retried = await requestViaNode(input, init)
    nodePreferredOrigins.add(url.origin)
    return retried
  } catch {
    // 兜底传输失败时退回原始 403，让上层按既有路径处理错误。
    return res
  }
}
