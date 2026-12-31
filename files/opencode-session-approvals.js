// session-approvals: keep "Always allow" scoped to the session, V1-style.
//
// OpenCode V2 persists every "Always allow" click as a durable, project-scoped
// rule in the local database, where it outranks configured ask rules in all
// later sessions (anomalyco/opencode#48456). An `experimental.permission.save`
// deny policy would neutralize that, but core also strips request.save under
// the policy, and the TUI hides the "Always allow" button when save is empty —
// so there would be no way to say "for this session" at all.
//
// This plugin instead keeps core's native flow intact and undoes its durable
// half right after each click:
//
//   - caches pending requests from `permission.asked` (action/resources/save)
//   - on `permission.replied` with reply "always", mirrors the request's save
//     patterns into an in-memory per-session map, then revokes the rows core
//     just wrote via `GET/DELETE /api/permission/saved` using the service
//     registration file (~/.local/state/opencode/service.json)
//   - the `permission.evaluate` hook allows later matching requests in that
//     session; configured denies are never overridden
//   - a startup + periodic sweep revokes any surviving rows for this
//     location's project, in case an event or revoke call was missed
//   - `session.deleted` drops the session's map
//
// Durable exceptions belong in opencode.json `permissions`, which is where
// they are visible and reviewable. Managed by the setup repo
// (tasks/opencode.yml); do not edit the deployed copy.

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Plugin } from "@opencode/plugin"

// Commands whose permission-relevant unit is a two-word subcommand; core
// proposes the same shape ("git push *", "kubectl get *"). Fallback only —
// used when a request reaches us without save patterns.
const SUBCOMMAND_TOOLS = new Set([
  "aws",
  "az",
  "brew",
  "bun",
  "cargo",
  "deno",
  "docker",
  "dotnet",
  "gh",
  "git",
  "gcloud",
  "go",
  "helm",
  "kubectl",
  "npm",
  "npx",
  "opencode",
  "pip",
  "pipx",
  "pnpm",
  "podman",
  "terraform",
  "uv",
  "worktrunk",
  "wt",
  "yarn",
])

// sessionID -> Map<action, Set<pattern>>; lives only as long as the server.
const approvals = new Map()
// requestID -> { sessionID, action, resources, save }
const requests = new Map()

function globToRegExp(pattern) {
  const body = pattern
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("[\\s\\S]*")
  return new RegExp("^" + body + "$")
}

// Mirrors OpenCode's wildcard rule matching, including the documented
// special case that a pattern ending in " *" also matches without arguments.
function matches(pattern, value) {
  if (pattern === value) return true
  if (pattern.endsWith(" *") && value === pattern.slice(0, -2)) return true
  return globToRegExp(pattern).test(value)
}

function matchesAny(patterns, value) {
  for (const pattern of patterns) if (matches(pattern, value)) return true
  return false
}

function derivePatterns(action, resources) {
  const patterns = new Set()
  for (const resource of resources) {
    patterns.add(resource)
    if (action === "shell") {
      const tokens = resource.split(/\s+/).filter(Boolean)
      const head = tokens[0]
      if (!head) continue
      const second = tokens[1]
      if (second && (SUBCOMMAND_TOOLS.has(head) || second.startsWith("-")))
        patterns.add(`${head} ${second} *`)
      else patterns.add(`${head} *`)
    } else if (action === "webfetch") {
      try {
        patterns.add(new URL(resource).origin + "/*")
      } catch {
        // Not a parseable URL; the exact resource is enough.
      }
    }
  }
  return patterns
}

function record(sessionID, action, patterns) {
  let byAction = approvals.get(sessionID)
  if (!byAction) {
    byAction = new Map()
    approvals.set(sessionID, byAction)
  }
  let set = byAction.get(action)
  if (!set) {
    set = new Set()
    byAction.set(action, set)
  }
  for (const pattern of patterns) set.add(pattern)
}

// Local service discovery: url + password from the registration file; see
// packages/client/src/effect/service.ts ("that file is the complete discovery
// contract"). Fall back to the config password with the advertised port.
function endpoint() {
  const stateHome = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state")
  const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share")
  for (const dir of [stateHome, dataHome, path.join(os.homedir(), ".config")]) {
    const file = path.join(dir, "opencode", "service.json")
    try {
      const info = JSON.parse(fs.readFileSync(file, "utf8"))
      if (info.url && info.password) return { url: info.url, password: info.password }
    } catch {
      // Missing or unreadable; try the next candidate.
    }
  }
  return undefined
}

function makeApi() {
  let cached
  const headers = (fresh) => {
    if (fresh || !cached) cached = endpoint()
    if (!cached) return undefined
    return {
      Authorization: "Basic " + Buffer.from(`opencode:${cached.password}`).toString("base64"),
    }
  }
  const call = async (method, apiPath, init = {}) => {
    if (!cached) return undefined
    const response = await fetch(cached.url + apiPath, {
      ...init,
      headers: { ...headers(init.retry), ...(init.headers ?? {}) },
    }).catch(() => undefined)
    if (response?.status === 401) {
      // Service restarted with a new password between file read and request.
      cached = undefined
      const auth = headers(true)
      if (auth)
        return call(method, apiPath, { ...init, headers: { ...init.headers, ...auth }, retry: false })
    }
    return response
  }
  return {
    async listSaved(projectID) {
      const response = await call("GET", `/api/permission/saved?projectID=${encodeURIComponent(projectID)}`)
      if (!response?.ok) return []
      return (await response.json().catch(() => ({ data: [] })))?.data ?? []
    },
    removeSaved(id) {
      return call("DELETE", `/api/permission/saved/${encodeURIComponent(id)}`)
    },
  }
}

export default Plugin.define({
  id: "session-approvals",
  async setup(ctx) {
    const api = makeApi()
    const projectID = ctx.location?.project?.id

    const revoke = async (action, patterns) => {
      if (!projectID) return
      const rows = await api.listSaved(projectID)
      for (const row of rows) {
        if (row.action !== action) continue
        if (!patterns.has(row.resource)) continue
        await api.removeSaved(row.id)
      }
    }

    const revokeAll = async () => {
      if (!projectID) return
      for (const row of await api.listSaved(projectID)) await api.removeSaved(row.id)
    }

    // Belt and braces: core writes rows synchronously, so an event we missed
    // (restart during a click, dropped frame) must not leave them behind.
    await revokeAll()
    const sweep = setInterval(() => revokeAll().catch(() => {}), 60_000)
    sweep.unref?.()

    const controller = new AbortController()

    await ctx.permission.hook("evaluate", (event) => {
      // Never override a deny that rules or policies already produced.
      if (event.effect === "deny") return
      const byAction = approvals.get(event.sessionID)
      if (!byAction) return
      const patterns = byAction.get(event.action)
      if (!patterns?.size) return
      if (event.resources.every((resource) => matchesAny(patterns, resource)))
        event.effect = "allow"
    })

    const watch = (async () => {
      for await (const event of ctx.event.subscribe({
        types: ["permission.asked", "permission.replied", "session.deleted"],
        signal: controller.signal,
      })) {
        try {
          if (event.type === "permission.asked") {
            const { id, sessionID, action, resources, save } = event.data
            requests.set(id, { sessionID, action, resources, save })
            if (requests.size > 10000) requests.clear()
          } else if (event.type === "permission.replied") {
            const { requestID, sessionID, reply } = event.data
            if (reply !== "always") {
              requests.delete(requestID)
              continue
            }
            const request = requests.get(requestID)
            requests.delete(requestID)
            if (!request) continue
            const patterns = request.save?.length
              ? new Set(request.save)
              : derivePatterns(request.action, request.resources)
            record(sessionID, request.action, patterns)
            // Core publishes the replied event before its saved.add write
            // lands, so give the insert a moment before revoking; the
            // periodic sweep is the backstop if this attempt misses.
            await new Promise((resolve) => setTimeout(resolve, 500))
            await revoke(request.action, patterns)
          } else if (event.type === "session.deleted") {
            const { sessionID } = event.data
            approvals.delete(sessionID)
            for (const [id, request] of requests) {
              if (request.sessionID === sessionID) requests.delete(id)
            }
          }
        } catch {
          // A malformed or unexpected event must not kill the watcher.
        }
      }
    })().catch(() => {})

    return async () => {
      clearInterval(sweep)
      controller.abort()
      await watch
    }
  },
})
