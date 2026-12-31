import assert from "node:assert/strict"
import { test } from "node:test"
import {
  accountState,
  agentActions,
  afterLanguageSave,
  changedPreferences,
  hasDraft,
  legacyTheme,
  matchAgent,
  periodLabel,
  refreshAfter,
  taskPage,
  allowance,
  eligible,
  estimate,
  language,
  mergeSettings,
  repairable,
  targets,
} from "../src/state.ts"

const base = {
  language: "system",
  mode: "subscription",
  model: "gpt-image-2",
  concurrency: 3,
  maxRequests: 15,
  maxPaid: 8,
  budgetCents: 41,
  unitCents: 6,
}
test("language follows system until explicitly changed", () => {
  assert.equal(language("system", "zh-TW"), "zh")
  assert.equal(language("system", "fr-FR"), "en")
  assert.equal(language("en", "zh-CN"), "en")
})
test("list installed agents first, keep Codex opt-in and exclude ChatGPT", () => {
  const row = { id: "grok", installed: false, detected: true, canInstall: true, canManage: true }
  const codex = { ...row, id: "codex", enabled: false }
  const items = targets([
    { ...row, id: "cursor", detected: false },
    row,
    codex,
    { ...row, id: "claude", installed: true },
    { ...row, id: " ChatGPT " },
  ])
  assert.deepEqual(
    items.map((t) => t.id),
    ["claude", "grok", "codex", "cursor"],
  )
  assert.deepEqual(items.filter(eligible), [row, codex])
  assert.equal(agentActions(codex).install, true)
  assert.equal(agentActions(codex).toggle, false)
  assert.equal(eligible({ ...row, installed: true, update: false }), false)
  assert.equal(eligible({ ...row, installed: true, update: true }), true)
  assert.equal(repairable({ ...row, installed: true, repairable: true, runtimeOk: false }), true)
})
test("installed agents can be toggled, updated and removed independently", () => {
  const agent = { installed: true, detected: true, canManage: true, enabled: false, update: true, canInstall: true }
  assert.deepEqual(agentActions(agent), { install: false, update: true, toggle: true, uninstall: true, export: false })
  assert.equal(agentActions({ ...agent, enabled: true }).toggle, true)
  assert.equal(agentActions({ ...agent, canManage: false }).uninstall, false)
  assert.equal(agentActions({ ...agent, detected: false }).toggle, false)
  const manual = { detected: true, canManage: false, canInstall: false, installed: false, reasonCode: "import" }
  assert.deepEqual(agentActions(manual), {
    install: false,
    update: false,
    toggle: false,
    uninstall: false,
    export: true,
  })
  assert.equal(agentActions({ ...manual, reasonCode: "protected" }).export, false)
})
test("agent search accepts IDs, translated names and whitespace", () => {
  const qwen = { id: "qwen", name: "Qwen Code" }
  assert.equal(matchAgent(qwen, "Qwen Code", "千问"), true)
  assert.equal(matchAgent(qwen, "千问", "QWEN-CODE"), true)
  assert.equal(matchAgent(qwen, "千问", "Codex"), false)
  assert.equal(matchAgent({ id: "grok", name: "Grok Build" }, "Grok Build", " grokbuild "), true)
})
test("only migrate a known webview theme until native settings have been saved", () => {
  const first = { initialized: false, theme: "system" }
  assert.equal(legacyTheme(first, "dark"), "dark")
  assert.equal(legacyTheme(first, "light"), "light")
  for (const old of [null, "system", "invalid"]) assert.equal(legacyTheme(first, old), undefined)
  assert.equal(legacyTheme({ ...first, initialized: true }, "dark"), undefined)
})
test("preference writes preserve other settings, omit platform flags and clear silent without startup", () => {
  const data = { theme: "dark", language: "system", autoStart: true, silent: true, autoUpdate: false }
  const native = { ...data, canApplyUpdate: true, initialized: true }
  assert.deepEqual(changedPreferences(native, { language: "zh" }), { ...data, language: "zh" })
  assert.deepEqual(changedPreferences(native, { autoStart: false }), { ...data, autoStart: false, silent: false })
  assert.deepEqual(changedPreferences(native, { autoUpdate: true }), { ...data, autoUpdate: true })
})
test("an incomplete image draft is still an edit when checking for idle installation", () => {
  assert.equal(hasDraft(base, { ...base }), false)
  assert.equal(hasDraft(base, { ...base, maxPaid: 0 }), true)
  assert.equal(hasDraft(base, { ...base, budgetCents: NaN }), true)
})
test("shared quota never invents an image count or reuses expired windows", () => {
  const p = { remainingPercent: 36, resetsAt: 5 }
  const q = { codex: { primary: p, secondary: { ...p, remainingPercent: 12, resetsAt: 4 } } }
  assert.equal(allowance(q, 3).lowest, 12)
  assert.equal(allowance(q, 4).lowest, 36)
  assert.equal(allowance(q, 5).lowest, null)
  assert.equal(allowance(q, 4).exact, null)
  assert.equal(allowance({ ...q, image: { available: true, remaining: 0 } }, 4).exact.remaining, 0)
})
test("honor all limits, including zero paid requests and unpriced calls", () => {
  assert.equal(estimate(base), 36)
  assert.equal(estimate({ ...base, budgetCents: 0 }), 48)
  assert.equal(estimate({ ...base, maxRequests: 2 }), 12)
  assert.equal(estimate({ ...base, maxPaid: 0 }), 0)
  assert.equal(estimate({ ...base, budgetCents: 0, unitCents: 0 }), null)
})
test("save preferences without overwriting concurrent edits", () => {
  const other = { ...base, maxPaid: 0 }
  assert.deepEqual(mergeSettings(base, other, { ...base, language: "zh" }, true), { ...other, language: "zh" })
  assert.throws(() => mergeSettings(base, other, base, false), /CONFLICT/)
  assert.throws(() => mergeSettings(base, base, { ...base, unitCents: 0 }, false), /PRICE/)
})
test("unknown quota window duration preserves the percentage without inventing hours", () => {
  const { periods } = allowance({ codex: { primary: { remainingPercent: 44 } } }, 0)
  assert.equal(periods[0].remainingPercent, 44)
  assert.equal(periodLabel(periods[0]), null)
  for (const value of [null, 0, -1, Infinity, NaN]) assert.equal(periodLabel({ windowDurationMins: value }), null)
  assert.equal(periodLabel({ windowDurationMins: 90 }), "90 min")
  assert.equal(periodLabel({ windowDurationMins: 300 }), "5 h")
})
test("language changes preserve unsaved edits and adopt new external limits", () => {
  const latest = { ...base, maxPaid: 0 }
  const saved = mergeSettings(base, latest, { ...base, language: "zh" }, true)
  const { pref, draft } = afterLanguageSave(base, { ...base, concurrency: 5 }, saved)
  assert.deepEqual(pref, saved)
  assert.deepEqual(draft, { ...saved, concurrency: 5 })
  assert.equal(mergeSettings(pref, saved, draft, false).maxPaid, 0)
})
test("overlapping edits remain a conflict even after changing the language", () => {
  const saved = { ...base, language: "zh", maxPaid: 0 }
  const { pref, draft } = afterLanguageSave(base, { ...base, maxPaid: 10 }, saved)
  assert.equal(draft.maxPaid, 10)
  assert.throws(() => mergeSettings(pref, saved, draft, false), /CONFLICT/)
})
test("batch history distinguishes unavailable, unreadable and empty journals", () => {
  assert.equal(taskPage(undefined, 0).empty, false)
  assert.equal(taskPage(null, 0).empty, false)
  assert.equal(taskPage({ tasks: [] }, 0).empty, true)
  const broken = taskPage({ tasks: [], unreadable: 3 }, 0)
  assert.equal(broken.empty, false)
  assert.equal(broken.unreadable, 3)
  const data = { tasks: Array.from({ length: 101 }, (_, id) => ({ id })), unreadable: 2 }
  assert.equal(taskPage(data, 0).rows.length, 100)
  assert.equal(taskPage(data, 0).pages, 2)
  assert.deepEqual(taskPage(data, 1).rows, [{ id: 100 }])
  assert.equal(taskPage(data, 2).page, 1)
})
test("deployment and repair refresh installed targets and runtime status", async () => {
  for (const action of ["deploy", "repair", "uninstall", "manage"]) {
    const calls = []
    await refreshAfter(action, {
      scan: async () => {
        calls.push("scan")
      },
      status: async () => {
        calls.push("status")
      },
    })
    assert.deepEqual(calls.sort(), ["scan", "status"])
  }
})
test("key replacement invalidates the catalog even if the status refresh fails", async () => {
  let catalog = ["prior-key-model"]
  await assert.rejects(
    refreshAfter("setKey", {
      clearCatalog: () => (catalog = undefined),
      status: async () => {
        throw Error("FAILED")
      },
    }),
    /FAILED/,
  )
  assert.equal(catalog, undefined)
})
test("connection hints distinguish absent, pending, failed and unusable credentials", () => {
  assert.deepEqual(accountState(undefined), { login: "unknown", api: "unknown" })
  const status = { codexInstalled: true, statusError: true, keySource: "environment", apiKey: false }
  assert.deepEqual(accountState(status), { login: "retry", api: "invalid" })
  assert.equal(accountState({ ...status, apiKey: true }).api, "environment")
  assert.equal(accountState({ ...status, codexInstalled: false }).login, "missing")
  assert.equal(accountState({ ...status, loginPending: true }).login, "pending")
  assert.equal(accountState({ ...status, statusError: false, loginFailed: true }).login, "failed")
  assert.equal(accountState({ ...status, statusError: false, subscription: true }).login, "connected")
})
test("confirmed sign-in refreshes credentials and quota without touching skill state", async () => {
  const calls = []
  await refreshAfter("login", {
    quota: async () => {
      calls.push("quota")
    },
    status: async () => {
      calls.push("status")
    },
  })
  assert.deepEqual(calls.sort(), ["quota", "status"])
})
