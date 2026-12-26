import assert from "node:assert/strict"
import { test } from "node:test"
import { allowance, eligible, estimate, language, mergeSettings, repairable, targets } from "../src/state.ts"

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
test("reject legacy deployment targets and preserve detected eligibility", () => {
  const row = { id: "grok", detected: true, canInstall: true }
  const items = targets([
    { ...row, id: "cursor", detected: false },
    row,
    { ...row, id: "Codex" },
    { ...row, id: "ChatGPT" },
  ])
  assert.deepEqual(
    items.map((t) => t.id),
    ["grok", "cursor"],
  )
  assert.deepEqual(items.filter(eligible), [row])
  assert.equal(eligible({ ...row, installed: true, update: false }), false)
  assert.equal(eligible({ ...row, installed: true, update: true }), true)
  assert.equal(repairable({ ...row, installed: true, repairable: true, runtimeOk: false }), true)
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
