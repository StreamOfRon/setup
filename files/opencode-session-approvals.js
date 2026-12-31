// session-approvals: restore V1 "Always allow = for this session" behavior.
//
// OpenCode V2 persists "Always allow" clicks as durable, project-scoped rules
// in the local database, and they outrank configured `ask` rules in every
// later session (anomalyco/opencode#48456). The companion global config policy
//
//   "policies": [
//     { "action": "experimental.permission.save", "resource": "*", "effect": "deny" }
//   ]
//
// stops core from writing/replaying those rules, but it also downgrades
// "Always allow" to "Allow once" (core strips request.save patterns under the
// policy). This plugin provides the missing session scope itself:
//
//   - caches pending requests from `permission.asked`
//   - on a "always" `permission.replied`, remembers the action + patterns for
//     that session only, and batch-approves matching requests still pending in
//     the same session (mirrors core's own batch settle)
//   - the `permission.evaluate` hook allows later matching requests in that
//     session; nothing is ever persisted, and configured denies are respected
//   - approvals are dropped on `session.deleted`
//
// Managed by this repo (tasks/opencode.yml); do not edit the deployed copy.

import { Plugin } from "@opencode/plugin"

// Commands whose permission-relevant unit is a two-word subcommand; core
// proposes the same shape when saving shell approvals ("git push *",
// "kubectl get *"). Everything else falls back to "<argv0> *".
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

// sessionID -> Map<action, Set<pattern>>; survives only as long as the server.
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
  if (pattern.endsWith(" *")) {
    const head = pattern.slice(0, -2)
    if (value === head) return true
  }
  return globToRegExp(pattern).test(value)
}

function matchesAny(patterns, value) {
  for (const pattern of patterns) if (matches(pattern, value)) return true
  return false
}

// Under the save-deny policy core removes request.save before it reaches the
// events, so derive equivalent patterns from the concrete resources. Exact
// resources are always included, keeping the session grant no broader than
// what was actually approved in core's scheme.
function derivePatterns(action, resources, save) {
  const patterns = new Set(save ?? [])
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

export default Plugin.define({
  id: "session-approvals",
  async setup(ctx) {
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
            if (!request) return
            const patterns = derivePatterns(request.action, request.resources, request.save)
            record(sessionID, request.action, patterns)
            // Core only batch-settles other pending requests when the reply
            // carries save patterns; reproduce that for our session map.
            const pending = await ctx.permission.list({ sessionID })
            for (const other of pending) {
              if (other.id === requestID) continue
              if (other.action !== request.action) continue
              if (other.metadata?.required === true) continue
              if (!other.resources.every((resource) => matchesAny(patterns, resource))) continue
              await ctx.permission
                .reply({ sessionID, requestID: other.id, decision: "always" })
                .catch(() => {})
            }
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
      controller.abort()
      await watch
    }
  },
})
