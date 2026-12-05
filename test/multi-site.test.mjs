import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { XingchiPlugin } from "../index.mjs"
import { SITES } from "../sites.mjs"
import { countResponsesModelTurns } from "../history.mjs"
import { createTurnLimitCache, turnLimitScope } from "../turn-limits.mjs"
import { readHandoffTurnLimit } from "../scripts/codex-handoff.mjs"

const newSites = [SITES.chatflowsai, SITES.omniai]
const model = "gpt-6.1-sol"
const account = site => ({ type: "api", key: "fixture-shared-key", metadata: { site: site.id } })
const json = data => Response.json({ code: 0, data })
const userCount = input => input.filter(item => item?.role === "user").length
const conversation = count => Array.from({ length: count }, (_, i) => [
  { role: "user", content: `Keep exact value ${i}` },
  ...(i + 1 < count ? [{ role: "assistant", content: `Reply ${i}` }] : []),
]).flat()
const send = (client, input) => client.fetch(`${client.baseURL}/responses`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ model, input, store: true, previous_response_id: "old-response" }),
})

async function withDirectory(run) {
  const directory = await mkdtemp(join(tmpdir(), "xingchi-sites-"))
  try { await run(directory) } finally { await rm(directory, { recursive: true, force: true }) }
}

async function withFetch(fetcher, run) {
  const original = globalThis.fetch
  globalThis.fetch = fetcher
  try { await run() } finally { globalThis.fetch = original }
}

test("新站 API key 登录标记站点，相同 key 不覆盖账号；旧账号保持地址兼容", async () => {
  const plugin = await XingchiPlugin({}, { baseUrl: "https://legacy.example/v1/" })
  const results = []
  for (const site of newSites) {
    const method = plugin.auth.methods.find(method => method.label === `${site.name} API key`)
    expect(await method.authorize({ apiKey: " " })).toMatchObject({ type: "failed" })
    const result = await method.authorize({ apiKey: " fixture-shared-key " })
    expect(result.metadata.site).toBe(site.id)
    expect(result.accountId).toStartWith(`${site.id}:`)
    expect(result.accountId).not.toContain("fixture-shared-key")
    expect((await method.authorize({ apiKey: result.key })).accountId).toBe(result.accountId)
    const loader = await plugin.auth.loader(async () => ({ ...result, type: "api" }))
    expect(loader.baseURL).toBe(site.baseUrl)
    results.push(result)
  }
  expect(results[0].accountId).not.toBe(results[1].accountId)
  expect((await plugin.auth.loader(async () => ({ type: "api", key: "old-key" }))).baseURL)
    .toBe("https://legacy.example/v1")
})

test("未知站点拒绝加载，已绑定的 loader 不接收其他站点的分组凭据", async () => {
  let calls = 0
  await withFetch(async () => { calls++; return json({}) }, async () => {
    const plugin = await XingchiPlugin({})
    await expect(plugin.auth.loader(async () => ({ ...account(SITES.omniai), metadata: { site: "unknown" } })))
      .rejects.toThrow("不支持的站点")
    let auth = account(SITES.chatflowsai)
    const client = await plugin.auth.loader(async () => auth)
    auth = account(SITES.omniai)
    await expect(send(client, conversation(2))).rejects.toThrow("账号站点已变更")
    expect(calls).toBe(0)
  })
})

test("跨站点目标不能携带账号凭据，即使目标也是支持的站点", async () => {
  await withFetch(async (_url, init) => {
    const headers = new Headers(init.headers)
    expect(headers.has("authorization")).toBe(false)
    expect(headers.has("x-api-key")).toBe(false)
    return json({})
  }, async () => {
    const plugin = await XingchiPlugin({})
    const client = await plugin.auth.loader(async () => account(SITES.chatflowsai))
    await client.fetch(`${SITES.omniai.baseUrl}/responses`, {
      method: "POST", headers: { authorization: "Bearer fixture-key", "x-api-key": "fixture-key" },
      body: JSON.stringify({ model, input: "hello" }),
    })
  })
})

test("网页登录、分组模型和工具探测使用所选站点，账号及磁盘缓存互相隔离", async () => {
  await withDirectory(async directory => {
    const saved = []
    const seen = []
    const rates = { chatflowsai: 0.5, omniai: 2 }
    await writeFile(join(directory, "xingchi-groups.json"), JSON.stringify({
      groups: { 3: { name: "legacy", rate: 99 } }, models: { [model]: 3 }, primary: 3,
    }))
    await withFetch(async (url, init) => {
      const target = new URL(String(url))
      const site = newSites.find(site => new URL(site.baseUrl).origin === target.origin)
      if (!site) throw new Error(`Unexpected destination: ${url}`)
      const headers = new Headers(init?.headers)
      const bearer = headers.get("authorization")
      seen.push([site.id, target.pathname, bearer, init?.body])
      if (target.pathname.startsWith("/api/v1/")) {
        expect(bearer).toBe(`Bearer ${site.id}-jwt`)
        if (target.pathname === "/api/v1/auth/me") return json({ email: "shared@example.test" })
        if (target.pathname === "/api/v1/groups/available") return json([
          { id: 3, name: site.name, rate_multiplier: rates[site.id] },
        ])
        if (target.pathname === "/api/v1/keys") {
          expect(init.method).toBe("GET")
          return json([{ id: 1, group_id: 3, status: "active", key: `${site.id}-group-key` }])
        }
        if (target.pathname === "/api/v1/user/profile") return json({ balance: 10 })
      }
      if (target.pathname === "/v1/models") return Response.json({ data: [{ id: model }] })
      if (target.pathname === "/v1/responses") return Response.json({ status: "completed", output: [] })
      throw new Error(`Unexpected request: ${url}`)
    }, async () => {
      const plugin = await XingchiPlugin({ directory, client: { auth: { set: async value => saved.push(value) } } })
      const logins = []
      for (const site of newSites) {
        const method = plugin.auth.methods.find(method => method.label.startsWith(`${site.name} 网页令牌`))
        const result = await method.authorize({ accessToken: `${site.id}-jwt`, apiKey: "fixture-shared-primary" })
        expect(result.type).toBe("success")
        expect(result.accountId).toBe(`${site.id}:shared@example.test`)
        expect(result.metadata.site).toBe(site.id)
        logins.push({ ...result, type: "api" })
      }
      for (const [index, site] of newSites.entries()) {
        const models = await plugin.provider.models({ models: {} }, { auth: logins[index] })
        expect(models[model].api.url).toBe(site.baseUrl)
        expect(models[model].rate).toBe(rates[site.id])
        expect(saved[index].path.id).toBe("xingchi")
        expect(saved[index].body.accountId).toBe(`${site.id}:shared@example.test`)
        expect(saved[index].body.metadata.site).toBe(site.id)
      }
      // 两站使用同一个主 key；模型刷新后再分别转发，避免路由被最后一次刷新覆盖。
      for (const [index, site] of newSites.entries()) {
        const client = await plugin.auth.loader(async () => logins[index])
        await send(client, conversation(2))
        const call = seen.at(-1)
        expect(call.slice(0, 3)).toEqual([site.id, "/v1/responses", `Bearer ${site.id}-group-key`])
        const groupedCalls = seen.filter(([id, path]) => id === site.id && ["/v1/models", "/v1/responses"].includes(path))
        expect(groupedCalls.length).toBe(3)
        expect(groupedCalls.every(call => call[2] === `Bearer ${site.id}-group-key`)).toBe(true)
      }
      const reloaded = await XingchiPlugin({ directory })
      for (const site of newSites) {
        const models = await reloaded.provider.models({ models: {} }, { auth: account(site) })
        expect(models[model].rate).toBe(rates[site.id])
        expect(models[model].api.url).toBe(site.baseUrl)
      }
      expect((await readdir(directory)).filter(name => name.startsWith("xingchi-groups")).length).toBe(3)
    })
  })
})

for (const site of newSites) {
  test(`${site.name} 用量、签到续期和 OAuth 刷新保留站点及账号标识`, async () => {
    const auth = {
      type: "oauth", access: `${site.id}-key`, refresh: `${site.id}-refresh`, panelToken: "expired",
      accountId: `${site.id}:same@example.test`, metadata: { site: site.id, email: "same@example.test" },
    }
    const saved = []
    await withFetch(async (url, init) => {
      const target = new URL(String(url))
      expect(target.origin).toBe(new URL(site.baseUrl).origin)
      const bearer = new Headers(init.headers).get("authorization")
      if (target.pathname === "/v1/usage") {
        expect(bearer).toBe(`Bearer ${site.id}-key`)
        return Response.json({ balance: 8, unit: "USD" })
      }
      if (target.pathname === "/api/v1/auth/refresh") {
        expect(JSON.parse(init.body).refresh_token).toBe(`${site.id}-refresh`)
        return json({ access_token: "renewed", refresh_token: "next-refresh", expires_in: 3600 })
      }
      if (bearer === "Bearer expired") return new Response("{}", { status: 401 })
      expect(bearer).toBe("Bearer renewed")
      if (target.pathname === "/api/checkin/status") {
        return json({
          enabled: true, checked_in: true, can_checkin: false, amount: 50, streak: 4,
          next_reset_at: "2026-12-06T12:00:00+08:00",
        })
      }
      if (target.pathname === "/api/v1/user/profile") return json({ dedicated_balance: 7 })
      throw new Error(`Unexpected request: ${url}`)
    }, async () => {
      const plugin = await XingchiPlugin({ client: { auth: { set: async value => saved.push(value) } } })
      const usage = await plugin.auth.usage(async () => auth)
      expect(usage.balance).toBe("8.00 USD")
      expect(usage.windows.some(window => window.name === "专属额度")).toBe(true)
      const checkinWindow = usage.windows.find(window => window.name === "每日签到")
      expect(checkinWindow.display).toBe("今日已签到 · 连续 4 天")
      expect(checkinWindow.resetsAt).toBe("2026-12-06T12:00:00+08:00")
      const outcome = await plugin.auth.checkin(async () => auth)
      expect(outcome.outcome).toBe("done")
      expect(outcome.streak).toBe(4)
      expect(saved.length).toBe(2)
      for (const value of saved) {
        expect(value.path.id).toBe("xingchi")
        expect(value.body.accountId).toBe(auth.accountId)
        expect(value.body.metadata.site).toBe(site.id)
      }
      const renewed = await plugin.auth.refresh(auth)
      expect(renewed.accountId).toBe(auth.accountId)
      expect(renewed.metadata.site).toBe(site.id)
      expect(renewed.access).toBe(auth.access)
      expect(renewed.metadata.panelToken).toBe("renewed")
    })
  })
}

test("新站自定义签到分别调用本站状态与领取接口，并映射金额和连续天数", async () => {
  const calls = { chatflowsai: [], omniai: [] }
  let chatClaimed = false
  await withFetch(async (url, init) => {
    const target = new URL(String(url))
    const site = newSites.find(candidate => new URL(candidate.baseUrl).origin === target.origin)
    if (!site) throw new Error(`Unexpected request: ${url}`)
    const method = init?.method ?? "GET"
    calls[site.id].push([method, target.pathname])
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${site.id}-jwt`)
    if (target.pathname === "/api/checkin/status") {
      if (site.id === "chatflowsai") {
        return json({
          enabled: true, checked_in: chatClaimed, can_checkin: !chatClaimed, amount: 50,
          next_reset_at: "2026-12-06T12:00:00+08:00",
        })
      }
      return json({
        enabled: true, checked_in: true, can_checkin: false, amount: "308.5", streak: 3,
        next_reset_at: "2026-12-06T00:00:00+08:00",
      })
    }
    if (target.pathname === "/api/checkin" && method === "POST" && site.id === "chatflowsai") {
      chatClaimed = true
      return json({ amount: 50, checked_in: true })
    }
    throw new Error(`Unexpected request: ${method} ${url}`)
  }, async () => {
    const plugin = await XingchiPlugin({})
    const chat = await plugin.auth.checkin(async () => ({
      type: "api", key: "chatflowsai-key", panelToken: "chatflowsai-jwt", metadata: { site: "chatflowsai" },
    }))
    expect(chat).toMatchObject({
      outcome: "claimed", credit: 50, until: "2026-12-06T12:00:00+08:00",
    })
    expect(chat.message).toContain("50")
    expect(calls.chatflowsai).toEqual([
      ["GET", "/api/checkin/status"],
      ["POST", "/api/checkin"],
    ])

    const omni = await plugin.auth.checkin(async () => ({
      type: "api", key: "omniai-key", panelToken: "omniai-jwt", metadata: { site: "omniai" },
    }))
    expect(omni).toMatchObject({
      outcome: "done", streak: 3, until: "2026-12-06T00:00:00+08:00",
    })
    expect(omni.message).toContain("连续 3 天")
    expect(calls.omniai).toEqual([["GET", "/api/checkin/status"]])
  })
})

test("自定义签到已领取或未开放时不再领取，并返回对应语义", async () => {
  await withFetch(async (url, init) => {
    const target = new URL(String(url))
    const site = newSites.find(candidate => new URL(candidate.baseUrl).origin === target.origin)
    if (!site) throw new Error(`Unexpected request: ${url}`)
    if (site.id === "chatflowsai") {
      if (target.pathname === "/api/checkin/status") {
        return json({ enabled: true, checked_in: false, can_checkin: true, amount: 50 })
      }
      if (target.pathname === "/api/checkin") {
        return new Response(JSON.stringify({ code: 409, message: "本轮已签到" }), { status: 409 })
      }
    }
    if (site.id === "omniai" && target.pathname === "/api/checkin/status") {
      return new Response("404 page not found", { status: 404 })
    }
    throw new Error(`Unexpected request: ${url}`)
  }, async () => {
    const plugin = await XingchiPlugin({})
    const duplicate = await plugin.auth.checkin(async () => ({
      type: "api", key: "chatflowsai-key", panelToken: "jwt", metadata: { site: "chatflowsai" },
    }))
    expect(duplicate.outcome).toBe("done")
    const missing = await plugin.auth.checkin(async () => ({
      type: "api", key: "omniai-key", panelToken: "jwt", metadata: { site: "omniai" },
    }))
    expect(missing.outcome).toBe("inactive")
    expect(missing.message).toContain("OmniAI")
  })
})

test("新站普通响应分别学习轮数，重新加载后读取各自的持久缓存", async () => {
  await withDirectory(async directory => {
    const sent = { chatflowsai: [], omniai: [], xingchi: [] }
    const limits = { chatflowsai: 20, omniai: 10, xingchi: 100 }
    await withFetch(async (url, init) => {
      const site = Object.values(SITES).find(site => String(url) === `${site.baseUrl}/responses`)
      if (!site) throw new Error(`Unexpected request: ${url}`)
      const body = JSON.parse(init.body)
      expect(body.store).toBe(false)
      expect(body.previous_response_id).toBeUndefined()
      sent[site.id].push(userCount(body.input))
      if (userCount(body.input) > limits[site.id]) return Response.json({ error: {
        code: "session_turn_limit_exceeded", message: `当前会话已满 ${limits[site.id]} 轮对话`,
      } }, { status: 400 })
      return Response.json({ status: "completed", output: [] })
    }, async () => {
      for (let round = 0; round < 2; round++) {
        const plugin = await XingchiPlugin({ directory })
        for (const site of newSites) {
          const client = await plugin.auth.loader(async () => account(site))
          expect((await send(client, conversation(21))).status).toBe(200)
        }
      }
      const plugin = await XingchiPlugin({ directory })
      const legacy = await plugin.auth.loader(async () => ({ type: "api", key: "fixture-shared-key" }))
      expect((await send(legacy, conversation(21))).status).toBe(200)
      expect(sent).toEqual({ chatflowsai: [21, 16, 16], omniai: [21, 6, 6], xingchi: [21] })
      expect(await readFile(join(directory, "xingchi-turn-limits.json"), "utf8")).not.toContain("fixture-shared-key")
    })
  })
})

test("新站 SSE 开头的模型回复上限分别学习并只重试一次", async () => {
  const counts = { chatflowsai: [], omniai: [] }
  const limits = { chatflowsai: 20, omniai: 10 }
  const input = [{ role: "user", content: "Continue this task" }]
  for (let i = 0; i < 30; i++) {
    input.push({ type: "function_call", call_id: `call-${i}`, name: "step", arguments: "{}" })
    input.push({ type: "function_call_output", call_id: `call-${i}`, output: `Step ${i} completed` })
  }
  input.push({ role: "user", content: "Do not repeat completed steps" })
  await withFetch(async (url, init) => {
    const site = newSites.find(site => String(url) === `${site.baseUrl}/responses`)
    if (!site) throw new Error(`Unexpected request: ${url}`)
    const count = countResponsesModelTurns(JSON.parse(init.body).input)
    counts[site.id].push(count)
    const event = count > limits[site.id]
      ? { type: "response.failed", response: { error: {
        code: "session_turn_limit_exceeded", max_model_turns: limits[site.id], message: "model turn limit",
      } } }
      : { type: "response.completed", response: { status: "completed" } }
    return new Response(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`, {
      headers: { "content-type": "text/event-stream" },
    })
  }, async () => {
    const plugin = await XingchiPlugin({})
    for (const site of newSites) {
      const client = await plugin.auth.loader(async () => account(site))
      expect(await (await send(client, input)).text()).toContain("response.completed")
      expect(counts[site.id].length).toBe(2)
      expect(counts[site.id][0]).toBe(30)
      expect(counts[site.id][1]).toBeLessThanOrEqual(limits[site.id] - 5)
    }
  })
})

test("续接按账号站点和模型分组查询，不使用星驰同 key 的观察值", async () => {
  await withDirectory(async directory => {
    const cache = createTurnLimitCache(directory)
    await cache.remember(turnLimitScope(SITES.xingchi.baseUrl, "group-key", model), 1)
    for (const [index, site] of newSites.entries()) {
      await cache.remember(turnLimitScope(site.baseUrl, "group-key", model), 10 + index * 10)
      await writeFile(join(directory, "plugin-auth.json"), JSON.stringify({ "xingchi#site-account": {
        ...account(site), metadata: { site: site.id, groupKeys: { 3: "group-key" }, modelGroups: { [model]: 3 } },
      } }))
      expect(await readHandoffTurnLimit(`xingchi/${model}`, directory)).toBe(10 + index * 10)
      expect(await readHandoffTurnLimit(`xingchi/${model}-g3`, directory)).toBe(10 + index * 10)
      expect(await readHandoffTurnLimit(`xingchi/${model}-g4`, directory)).toBeUndefined()
    }
  })
})

test("浏览器登录打开对应站点，并把回调绑定到站点账号", () => {
  // 在子进程 mock 浏览器模块，避免影响其他测试或打开真实浏览器。
  const script = `
    import { mock } from "bun:test"
    const launches = []
    let closed = 0
    mock.module(${JSON.stringify(new URL("../browser.mjs", import.meta.url).href)}, () => ({
      openBrowserSession: async (url, options) => {
        launches.push({ url, targetPrefix: options.targetPrefix })
        return { session: async () => ({ accessToken: "fixture-jwt", refreshToken: "fixture-refresh", email: "same@example.test" }),
          close: async () => { closed++ } }
      },
    }))
    globalThis.fetch = async url => {
      const path = new URL(String(url)).pathname
      const data = path.endsWith("/keys") ? [{ id: 1, group_id: 3, key: "fixture-key", status: "active" }]
        : path.endsWith("/groups/available") ? [{ id: 3, name: "group", rate_multiplier: 1 }] : null
      if (!data) throw new Error("Unexpected request")
      return Response.json({ code: 0, data })
    }
    const { XingchiPlugin } = await import(${JSON.stringify(new URL("../index.mjs", import.meta.url).href)})
    const plugin = await XingchiPlugin({})
    const results = []
    for (const method of plugin.auth.methods.filter(method => method.type === "oauth")) {
      const login = await method.authorize()
      results.push(await login.callback())
    }
    for (const options of [
      { baseUrl: "https://api.xingchiapi.com/v1/" },
      { baseUrl: "https://gateway.example/v1", panelBaseUrl: "https://panel.example/" },
    ]) {
      const configured = await XingchiPlugin({}, options)
      const login = await configured.auth.methods[0].authorize()
      results.push(await login.callback())
    }
    console.log(JSON.stringify({ launches, results, closed }))
  `
  const result = spawnSync(process.execPath, ["-e", script], { encoding: "utf8", timeout: 10000 })
  expect(result.status).toBe(0)
  const { launches, results, closed } = JSON.parse(result.stdout)
  expect(closed).toBe(5)
  expect(launches).toEqual([
    ...Object.values(SITES).map(site => ({ url: `${site.panelSite}/login`, targetPrefix: `${site.panelSite}/` })),
    { url: "https://xingchiapi.com/login", targetPrefix: "https://xingchiapi.com/" },
    { url: "https://panel.example/login", targetPrefix: "https://panel.example/" },
  ])
  expect(results[0].accountId).toBe("same@example.test")
  for (const [index, site] of newSites.entries()) {
    expect(results[index + 1]).toMatchObject({
      type: "success", access: "fixture-key", accountId: `${site.id}:same@example.test`, metadata: { site: site.id },
    })
  }
})
