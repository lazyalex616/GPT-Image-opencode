export type Language = "en" | "zh" | "system"
export type Preferences = {
  language: Language
  theme: "light" | "dark" | "system"
  autoStart: boolean
  silent: boolean
  autoUpdate: boolean
}
export type DesktopPreferences = Preferences & { initialized?: boolean; canApplyUpdate: boolean }
export type Release = { version: string; available: boolean; installed?: boolean }
export type Operation = "install" | "uninstall" | "enable" | "disable"
export type Config = {
  language: Language
  mode: "subscription" | "api" | "auto"
  model: string
  concurrency: number
  maxRequests: number
  maxPaid: number
  budgetCents: number
  unitCents: number
}
export type Target = {
  id: string
  name: string
  installed: boolean
  detected: boolean
  canInstall: boolean
  canManage: boolean
  enabled: boolean
  update: boolean
  repairable: boolean
  runtimeOk: boolean
  path: string
  reasonCode: string
  executable?: string
}
export type Status = {
  codexInstalled: boolean
  subscription: boolean
  statusError: boolean
  loginPending?: boolean
  loginFailed?: boolean
  apiKey: boolean
  storedKey: boolean
  keySource: string
  credentialStore?: string
  skill: boolean
  engine: boolean
}
export type Period = { remainingPercent: number; windowDurationMins?: number | null; resetsAt?: number }
export type Stats = {
  available: boolean
  today: number
  week: number
  month: number
  total: number
  api: number
  subscription: number
  retries: number
  failures: number
  estimatedCents: number
  unpriced: number
  agents?: Record<string, number>
}
export type Quota = {
  plan?: string
  image?: { available: boolean; remaining: number; limit: number; resetsAt?: number }
  local?: Stats
  codex?: { primary?: Period; secondary?: Period }
}
export type Task = {
  id: string
  state: string
  total: number
  completed: number
  review: number
  uncertain: number
  updatedAt: number
}
export const models = [
  "gpt-image-2.6-sunburst",
  "gpt-image-2.6-flare",
  "gpt-image-2.5-flare",
  "gpt-image-2.5-sunburst",
  "gpt-image-2",
]
export function language(choice: Language, system: string) {
  return choice === "system" ? (/^zh(?:[-_]|$)/i.test(system) ? "zh" : "en") : choice
}
export const targets = (list: Target[]) =>
  list
    .filter((t) => t.id.trim().toLowerCase() !== "chatgpt")
    .sort((a, b) => Number(b.installed) - Number(a.installed) || Number(b.detected) - Number(a.detected))
export function agentActions(t: Target) {
  const managed = t.detected && t.canManage && t.installed
  return {
    install: !t.installed && eligible(t),
    update: t.installed && eligible(t),
    toggle: managed,
    uninstall: managed,
    export: t.reasonCode === "import",
  }
}
export function matchAgent(t: Target, label: string, query: string) {
  const normalize = (s: string) => s.toLowerCase().replace(/[\s_-]/g, "")
  const search = normalize(query)
  const aliases: Record<string, string> = { qwen: "千问", doubao: "豆包", antigravity: "Antygravity" }
  return [t.id, t.name, label, aliases[t.id] ?? ""].some((s) => normalize(s).includes(search))
}
export const eligible = (t: Target) => t.detected && t.canInstall && (!t.installed || t.update)
export const repairable = (t: Target) => t.detected && t.repairable && (!t.installed || !t.runtimeOk)
export function estimate(s: Config) {
  const count = Math.min(s.maxPaid, s.maxRequests)
  if (!count) return 0
  if (!s.unitCents) return null
  return s.unitCents * Math.min(count, s.budgetCents ? Math.floor(s.budgetCents / s.unitCents) : count)
}
export function allowance(q: Quota | undefined, now: number) {
  const active = (t?: number) => !t || t > now
  const periods = [q?.codex?.primary, q?.codex?.secondary].filter(
    (p): p is Period => !!p && Number.isFinite(p.remainingPercent) && active(p.resetsAt),
  )
  const lowest = periods.length ? Math.min(...periods.map((p) => p.remainingPercent)) : null
  const i = q?.image
  const exact = i?.available && Number.isFinite(i.remaining) && active(i.resetsAt) ? i : null
  return { exact, lowest, periods }
}
export function mergeSettings(base: Config, latest: Config, next: Config, langOnly: boolean) {
  const output = { ...latest }
  for (const key of Object.keys(base) as (keyof Config)[]) {
    if ((key === "language") !== langOnly) continue
    if (base[key] !== latest[key]) throw Error("CONFLICT")
    Object.assign(output, { [key]: next[key] })
  }
  if (output.budgetCents && !output.unitCents) throw Error("PRICE")
  return output
}

// The previous desktop stored only the theme in its webview. Import it once,
// without sending platform capabilities or the migration marker back over IPC.
export function legacyTheme(settings: DesktopPreferences, oldTheme: string | null) {
  if (settings.initialized === false && (oldTheme === "dark" || oldTheme === "light")) return oldTheme
  return undefined
}
export function changedPreferences(settings: DesktopPreferences, change: Partial<Preferences>): Preferences {
  const { language, theme, autoStart, silent, autoUpdate } = { ...settings, ...change }
  return { language, theme, autoStart, silent: autoStart && silent, autoUpdate }
}
export function hasDraft(base?: Config, draft?: Config) {
  return !!base && !!draft && (Object.keys(base) as (keyof Config)[]).some((key) => draft[key] !== base[key])
}

export function periodLabel({ windowDurationMins: minutes }: Period) {
  if (!minutes || minutes <= 0 || !Number.isFinite(minutes)) return null
  return minutes % 60 === 0 ? minutes / 60 + " h" : minutes + " min"
}

// Rebase only untouched fields. Keep the original baseline under every unsaved
// edit so the next Save still detects a concurrent edit to that same field.
export function afterLanguageSave(base: Config, draft: Config, saved: Config) {
  const pref = { ...saved },
    next = { ...saved }
  for (const field of Object.keys(base) as (keyof Config)[]) {
    if (field === "language" || base[field] === draft[field] || draft[field] === saved[field]) continue
    Object.assign(pref, { [field]: base[field] })
    Object.assign(next, { [field]: draft[field] })
  }
  return { pref, draft: next }
}

export type TaskList = { tasks: Task[]; unreadable?: number }
export function taskPage(data: TaskList | null | undefined, index: number) {
  const rows = data?.tasks ?? []
  const unreadable = data?.unreadable ?? 0
  const size = 100
  const pages = Math.ceil(rows.length / size)
  const page = Math.max(0, Math.min(index, pages - 1))
  return {
    rows: rows.slice(page * size, (page + 1) * size),
    unreadable,
    pages,
    page,
    total: rows.length,
    empty: !!data && !rows.length && !unreadable,
  }
}

export function accountState(status?: Status) {
  const login = !status
    ? "unknown"
    : status.subscription && !status.statusError
      ? "connected"
      : !status.codexInstalled
        ? "missing"
        : status.loginPending
          ? "pending"
          : status.statusError
            ? "retry"
            : status.loginFailed
              ? "failed"
              : "ready"
  const api = !status
    ? "unknown"
    : status.keySource === "environment"
      ? status.apiKey
        ? "environment"
        : "invalid"
      : status.apiKey
        ? "stored"
        : "none"
  return { login, api }
}

// Wait for every IPC response before re-enabling mutations, even if one fails.
export async function settle(requests: Promise<unknown>[]) {
  const results = await Promise.allSettled(requests)
  const failed = results.find((r) => r.status === "rejected")
  if (failed) throw failed.reason
}
export function refreshAfter(
  change: "deploy" | "repair" | "uninstall" | "manage" | "setKey" | "login",
  read: {
    scan: () => Promise<void>
    status: () => Promise<void>
    quota: () => Promise<void>
    clearCatalog: () => void
  },
) {
  if (change === "setKey") read.clearCatalog()
  const requests = [read.status()]
  if (change === "login") requests.push(read.quota())
  else if (change !== "setKey") requests.push(read.scan())
  return settle(requests)
}
