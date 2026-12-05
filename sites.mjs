import { createHash } from "node:crypto"

export const SITES = Object.freeze({
  xingchi: Object.freeze({
    id: "xingchi",
    name: "Xingchi",
    baseUrl: "https://api.xingchiapi.com/v1",
    panelSite: "https://xingchiapi.com",
    // 面板自带签到接口：/api/v1/user/checkin，令牌同面板会话。
    checkin: Object.freeze({ style: "panel" }),
  }),
  chatflowsai: Object.freeze({
    id: "chatflowsai",
    name: "ChatflowsAI",
    baseUrl: "https://ai.chatflowsai.com/v1",
    panelSite: "https://ai.chatflowsai.com",
    // 自定义签到页 /checkin/ 的接口，挂在站点根下而不是 /api/v1。
    checkin: Object.freeze({
      style: "custom",
      statusPath: "/api/checkin/status",
      claimPath: "/api/checkin",
    }),
  }),
  omniai: Object.freeze({
    id: "omniai",
    name: "OmniAI",
    baseUrl: "https://sub.omniai.cc/v1",
    panelSite: "https://sub.omniai.cc",
    checkin: Object.freeze({
      style: "custom",
      statusPath: "/api/checkin/status",
      claimPath: "/api/checkin",
    }),
  }),
})

export function resolveSite(id = "xingchi") {
  if (typeof id !== "string" || !Object.hasOwn(SITES, id)) {
    throw new Error(`不支持的站点：${String(id)}`)
  }
  return SITES[id]
}

export function siteAccount(result, site) {
  if (result?.type !== "success" || site.id === "xingchi") return result
  const identity = result.accountId || createHash("sha256").update(result.key ?? result.access).digest("hex")
  return {
    ...result,
    accountId: `${site.id}:${identity}`,
    metadata: { ...result.metadata, site: site.id },
  }
}
