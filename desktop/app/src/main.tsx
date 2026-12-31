import { useEffect, useEffectEvent, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import { invoke } from "@tauri-apps/api/core"
import {
  ArrowRight,
  CircleCheck,
  Download,
  KeyRound,
  Layers,
  LayoutDashboard,
  PackageOpen,
  RefreshCw,
  Search,
  Settings2,
  SlidersHorizontal,
  Trash2,
  Users,
  X,
  Activity,
  AlertCircle,
  Terminal,
} from "lucide-react"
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
  settle,
  taskPage,
  allowance,
  eligible,
  estimate,
  language,
  mergeSettings,
  models,
  repairable,
  targets,
} from "./state.ts"
import type {
  Config,
  DesktopPreferences,
  Operation,
  Preferences,
  Quota,
  Release,
  Status,
  Target,
  TaskList,
} from "./state.ts"
import { Settings, Switch, type UpdatePhase } from "./Settings.tsx"
import "./style.css"

type Platform = { os: string; arch: string; version: string }
type Report = { id: string; success: boolean; reasonCode: string }
type Caps = { subscription: { provider?: { imageGeneration?: boolean }; observed?: Record<string, number> } }
type Action =
  | "platform"
  | "status"
  | "quota"
  | "tasks"
  | "scan"
  | "preferences"
  | "savePreferences"
  | "manage"
  | "settings"
  | "login"
  | "setKey"
  | "deploy"
  | "repair"
  | "saveSettings"
  | "capabilities"
  | "batch"
  | "update"
  | "applyUpdate"
  | "uninstall"
  | "openRelease"
  | "export"
  | "models"
const call = <T,>(action: Action, input: unknown = null) => invoke<T>("hub", { action, input })
const fmt = (v?: number) => (v == null ? "—" : v.toLocaleString())
const money = (v: number | null | undefined) => (v == null ? "—" : "$" + (v / 100).toFixed(2))
function App() {
  const [page, setPage] = useState(0)
  const [pref, setPref] = useState<Config>(),
    [draft, setDraft] = useState<Config>()
  const [host, setHost] = useState<Platform>(),
    [status, setStatus] = useState<Status>()
  const [agents, setAgents] = useState<Target[]>(),
    [quota, setQuota] = useState<Quota>()
  const [query, setQuery] = useState("")
  const [tasks, setTasks] = useState<TaskList | null>(),
    [taskIndex, setTaskIndex] = useState(0),
    [selected, setSelected] = useState<string[]>([])
  const [receipts, setReceipts] = useState<Report[]>([])
  const [caps, setCaps] = useState<Caps>()
  const [notice, setNotice] = useState<{ msg: string; bad?: boolean }>()
  const [busy, setBusy] = useState(true),
    lock = useRef(false)
  const [preferences, setPreferences] = useState<DesktopPreferences>()
  const [systemLanguage, setSystemLanguage] = useState(navigator.language)
  const [now, setNow] = useState(Date.now() / 1000)
  const [update, setUpdate] = useState<Release>()
  const [phase, setPhase] = useState<UpdatePhase>("idle")
  const [loaded, setLoaded] = useState(false)
  const updatePending = useRef(false)
  const keyField = useRef<HTMLInputElement>(null)
  const zh = language(preferences?.language ?? pref?.language ?? "system", systemLanguage) === "zh"
  const t = (cn: string, en: string) => (zh ? cn : en)
  const unknown = t("未知", "Unknown")
  const pages = [
    t("概览", "Overview"),
    t("Agent 管理", "Agents"),
    t("账号连接", "Accounts"),
    t("生图设置", "Image defaults"),
    t("任务与用量", "Activity"),
    t("设置", "Settings"),
  ]
  const icons = [LayoutDashboard, Users, KeyRound, SlidersHorizontal, Activity, Settings2]
  const [confirm, setConfirm] = useState<{ msg: string; run: () => void }>()
  const modal = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (confirm) modal.current?.showModal()
  }, [confirm])
  useEffect(() => {
    document.documentElement.lang = zh ? "zh-CN" : "en-US"
  }, [zh])
  useEffect(() => {
    document.documentElement.dataset.theme = preferences?.theme ?? "system"
  }, [preferences?.theme])
  useEffect(() => {
    const changed = () => setSystemLanguage(navigator.language)
    window.addEventListener("languagechange", changed)
    return () => window.removeEventListener("languagechange", changed)
  }, [])
  function error(e: unknown) {
    const code = e instanceof Error ? e.message : String(e)
    const reason: Record<string, string> = {
      CONFLICT: t("另一窗口已修改设置，请刷新后重试。", "Settings changed in another window. Refresh before saving."),
      PRICE: t("设置预算前请先填写单次预估费用。", "Set an estimated unit cost before using a budget."),
      NO_CLI: t("找不到配套的命令行程序。", "The companion CLI is missing."),
      TIMEOUT: t("请求超时，请先刷新确认状态。", "Request timed out. Refresh to check the result."),
      LOGIN_FAILED: t(
        "登录未完成，请检查终端权限和官方客户端后重试。",
        "Sign-in failed. Check terminal permissions and the official client, then retry.",
      ),
      INVALID_INPUT: t("请检查输入内容。", "Check the input values."),
      PREFERENCES: t("设置未保存，请刷新后重试。", "Could not save preferences. Refresh and try again."),
      MANAGE: t("未能更改 Agent 设置，请刷新后重试。", "Agent settings could not be changed. Refresh and try again."),
      FAILED: t("操作未完成，请检查命令行工具和账号状态。", "Operation failed. Check the CLI and account status."),
      EXPORT_FAILED: t("导出失败，请选择可写的空目录。", "Export failed. Choose a writable, empty directory."),
    }
    setNotice({
      bad: true,
      msg:
        reason[code] ??
        t("无法完成操作，请检查本机服务。", "Unable to complete this action. Check the local installation."),
    })
  }
  async function run(work: () => Promise<void>) {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    setNotice(undefined)
    try {
      await work()
    } catch (e) {
      error(e)
    } finally {
      setBusy(false)
      lock.current = false
    }
  }
  function ask(msg: string, work: () => Promise<void>) {
    setConfirm({ msg, run: () => void run(work) })
  }
  function done(msg: string) {
    setNotice({ msg })
  }
  async function scan() {
    const data = await call<{ targets: Target[] }>("scan").catch((e) => {
      setAgents(undefined)
      throw e
    })
    const clients = targets(data.targets)
    setAgents(clients)
    setSelected((old) => old.filter((id) => clients.some((a) => a.id === id && eligible(a))))
  }
  const taskView = taskPage(tasks, taskIndex)
  async function loadTasks() {
    try {
      const data = await call<TaskList>("tasks")
      setTasks({ ...data, tasks: data.tasks.sort((a, b) => b.updatedAt - a.updatedAt) })
    } catch (e) {
      setTasks(null)
      throw e
    }
  }
  async function loadStatus() {
    try {
      setStatus(await call<Status>("status"))
    } catch (e) {
      setStatus(undefined)
      throw e
    }
  }
  async function loadQuota() {
    try {
      setQuota(await call<Quota>("quota"))
    } catch (e) {
      setQuota(undefined)
      throw e
    }
  }
  const read = { scan, status: loadStatus, quota: loadQuota, clearCatalog: () => setCatalog(undefined) }
  async function loadPreferences() {
    const data = await call<DesktopPreferences>("preferences")
    let oldTheme = null
    try {
      oldTheme = localStorage.getItem("hub-theme")
    } catch {
      // The preferences service works even if the webview has no local storage.
    }
    const theme = legacyTheme(data, oldTheme)
    if (!theme) return setPreferences(data)
    setPreferences({ ...data, theme })
    setPreferences(await call<DesktopPreferences>("savePreferences", changedPreferences(data, { theme })))
  }
  async function changePreferences(change: Partial<Preferences>) {
    if (!preferences) return
    const latest = await call<DesktopPreferences>("preferences")
    for (const key of Object.keys(change) as (keyof Preferences)[]) {
      if (latest[key] !== preferences[key] && latest[key] !== change[key]) throw Error("CONFLICT")
    }
    const next = changedPreferences(latest, change)
    const saved = await call<DesktopPreferences>("savePreferences", next).catch(() => {
      throw Error("PREFERENCES")
    })
    setPreferences(saved)
    if (change.language && pref && draft) {
      const state = afterLanguageSave(pref, draft, await call<Config>("settings"))
      setPref(state.pref)
      setDraft(state.draft)
    }
  }
  function refresh() {
    void run(async () => {
      setReceipts([])
      setCaps(undefined)
      setCatalog(undefined)
      await settle([
        call<Platform>("platform").then(setHost),
        loadPreferences(),
        call<Config>("settings").then((p) => {
          setPref(p)
          setDraft(p)
        }),
        scan(),
        loadStatus(),
        loadTasks(),
        loadQuota(),
      ]).finally(() => setLoaded(true))
    })
  }
  useEffect(() => {
    refresh()
    const timer = setInterval(() => setNow(Date.now() / 1000), 15000)
    return () => clearInterval(timer)
  }, [])
  async function applyUpdate(quiet: boolean) {
    await run(async () => {
      updatePending.current = true
      setPhase("installing")
      try {
        const installed = await call<Release>("applyUpdate", quiet ? { quiet: true } : null)
        setUpdate(installed)
        setPhase(installed.installed ? "installed" : installed.available ? "installFailed" : "idle")
      } catch {
        setPhase("installFailed")
      } finally {
        updatePending.current = false
      }
    })
  }
  async function checkUpdate() {
    // A read can start while the switch's save is completing. Only serialize
    // it with other update operations, not unrelated desktop commands.
    if (updatePending.current) return
    updatePending.current = true
    setPhase("checking")
    try {
      const release = await call<Release>("update")
      setUpdate(release)
      setPhase("idle")
      return release
    } catch {
      setUpdate(undefined)
      setPhase("checkFailed")
    } finally {
      updatePending.current = false
    }
  }
  // Re-read the current page and drafts after the network round trip. The
  // installer exits the application, so leave a pending update in Settings
  // if the user started editing while we were checking for a release.
  const applyIfIdle = useEffectEvent(() => {
    if (
      preferences?.autoUpdate &&
      preferences.canApplyUpdate &&
      page === 0 &&
      !confirm &&
      !lock.current &&
      !status?.loginPending &&
      !selected.length &&
      !hasDraft(pref, draft)
    )
      void applyUpdate(true)
  })
  useEffect(() => {
    if (!loaded || !preferences?.autoUpdate) return
    let active = true
    const check = async () => {
      const release = await checkUpdate()
      if (active && release?.available) applyIfIdle()
    }
    void check()
    const timer = setInterval(check, 24 * 60 * 60 * 1000)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [loaded, preferences?.autoUpdate])
  const agentList = agents ?? [],
    detected = agentList.filter((a) => a.detected),
    installed = agentList.filter((a) => a.installed)
  const repairIds = agentList.filter(repairable).map((t) => t.id)
  const eligibleIds = agentList.filter((a) => eligible(a) && selected.includes(a.id)).map((t) => t.id)
  const local = quota?.local?.available ? quota.local : undefined
  const { exact, lowest, periods } = allowance(quota, now)
  const reset = (at: number) => {
    const mins = Math.ceil((at - now) / 60)
    return (
      t("重置时间 ", "Resets ") +
      new Date(at * 1000).toLocaleString(zh ? "zh-CN" : "en-US", {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      }) +
      " · " +
      Math.floor(mins / 60) +
      "h " +
      (mins % 60) +
      "m"
    )
  }
  const sub =
    !status || status.statusError
      ? unknown
      : status.subscription
        ? t("已登录", "Connected")
        : t("未登录", "Not connected")
  const account = accountState(status)
  const key = !status
    ? unknown
    : account.api === "invalid"
      ? t("密钥不可用", "Invalid key")
      : status.apiKey
        ? t("已配置", "Configured")
        : t("未配置", "Not configured")
  const remaining = exact ? fmt(exact.remaining) : lowest == null ? "—" : lowest + "%"
  const labels = exact ? t("剩余生图次数", "Images left") : t("共享额度剩余", "Shared allowance left")
  const reason = (id: string) =>
    (
      ({
        import: t("需手动导入", "Import manually"),
        missing: t("未检测到", "Not detected"),
        protected: t("已有文件受保护", "Protected installation"),
        conflict: t("已有同名技能", "Existing skill"),
        unsafe: t("目录不可用", "Directory unavailable"),
        update: t("可更新", "Update ready"),
        installed: t("已安装", "Installed"),
        enabled: t("已开启", "Enabled"),
        disabled: t("已关闭", "Disabled"),
        uninstalled: t("已卸载", "Uninstalled"),
        link: t("可关联", "Ready to link"),
        install: t("可安装", "Ready to install"),
        current: t("已是最新", "Up to date"),
        runtimeFailed: t("组件校验失败", "Runtime check failed"),
        linkFailed: t("关联失败", "Link failed"),
      }) as Record<string, string>
    )[id] ?? t("无法部署", "Unavailable")
  async function deploy(action: "deploy" | "repair", ids: string[]) {
    const data = await call<{ results: Report[] }>(action, { targets: ids })
    setReceipts(data.results)
    await refreshAfter(action, read)
    const ok = data.results.filter((r) => r.success).length
    setNotice({ bad: ok !== ids.length, msg: t("处理成功 ", "Completed ") + ok + " / " + ids.length })
  }
  async function manage(id: string, operation: Operation) {
    const result = await call<Report>("manage", { id, operation }).catch(() => {
      throw Error("MANAGE")
    })
    setReceipts([result])
    await refreshAfter("manage", read)
    if (!result.success) throw Error("MANAGE")
    if (operation === "install" || operation === "uninstall") {
      const agent = agentList.find((a) => a.id === id)
      done((agent ? name(agent) : id) + " · " + reason(result.reasonCode))
    }
  }
  async function exportSkill() {
    const d = await call<{ path?: string }>("export")
    if (d.path) done(t("已导出到 ", "Exported to ") + d.path)
  }
  async function save(next: Config) {
    if (!pref) return
    const merged = mergeSettings(pref, await call<Config>("settings"), next, false)
    const saved = await call<Config>("saveSettings", merged)
    setPref(saved)
    setDraft(saved)
    done(t("已保存生图设置。", "Image defaults saved."))
  }
  const go = (n: number) => {
    setPage(n)
    setNotice(undefined)
    document.querySelector("main")?.scrollTo(0, 0)
  }
  const stats = [
    [t("今日保存", "Saved today"), fmt(local?.today)],
    [t("本周", "This week"), fmt(local?.week)],
    [t("本月", "This month"), fmt(local?.month)],
    [t("累计", "All time"), fmt(local?.total)],
  ]
  const statGrid = (data: string[][]) => (
    <div className="stats">
      {data.map(([label, value]) => (
        <div key={label}>
          <small>{label}</small>
          <b>{value}</b>
        </div>
      ))}
    </div>
  )
  const badge = (text: string, good = false) => <span className={good ? "tag ok" : "tag"}>{text}</span>
  const name = (a: Target) =>
    (
      ({
        doubao: t("豆包工作", "Doubao Work"),
        qwen: t("千问 · Qwen Code", "Qwen Code"),
        "trae-cn": t("TRAE 国内版", "TRAE China"),
      }) as Record<string, string>
    )[a.id] ?? a.name
  const matches = agentList.filter((a) => matchAgent(a, name(a), query))
  const totalEnabled = detected.filter((a) => a.installed && a.enabled).length
  const [catalog, setCatalog] = useState<string[]>()
  const agentRows = (list: Target[], editable: boolean) =>
    list.map((a) => {
      const result = receipts.find((r) => r.id === a.id)
      const actions = agentActions(a)
      const ok = !!a.installed && a.enabled && !a.update && a.runtimeOk !== false
      const label = name(a)
      const select = t("批量选择 ", "Select ") + label
      const uninstall = t("卸载 ", "Uninstall ") + label + t(" 的技能", " skill")
      return (
        <div className="row agent" key={a.id} title={[a.executable, a.path].filter(Boolean).join("\n")}>
          {editable &&
            a.detected &&
            (eligible(a) ? (
              <input
                type="checkbox"
                aria-label={select}
                title={select}
                disabled={busy}
                checked={eligibleIds.includes(a.id)}
                onChange={(e) =>
                  setSelected(e.target.checked ? [...selected, a.id] : selected.filter((i) => i !== a.id))
                }
              />
            ) : (
              <span className="check-space" />
            ))}
          <span className="avatar" aria-hidden="true">
            {label[0]}
          </span>
          <div className="agent-name">
            <strong>{label}</strong>
            {a.detected && local && (
              <small>
                {fmt(local.agents?.[a.id] ?? 0)} {t("张", "saved")}
              </small>
            )}
          </div>
          <span className="spacer" />
          {badge(
            result && !result.success
              ? reason(result.reasonCode)
              : repairable(a)
                ? t("需修复", "Repair needed")
                : a.installed && a.canManage && (!a.enabled || !a.update)
                  ? reason(a.enabled ? "enabled" : "disabled")
                  : reason(a.reasonCode),
            ok,
          )}
          {editable && (
            <div className="row agent-actions">
              {actions.export && (
                <button disabled={busy} onClick={() => run(exportSkill)}>
                  <PackageOpen />
                  {t("导出技能", "Export skill")}
                </button>
              )}
              {actions.install && (
                <button disabled={busy} onClick={() => run(() => manage(a.id, "install"))}>
                  <Download />
                  {t("安装", "Install")}
                </button>
              )}
              {actions.update && (
                <button disabled={busy} onClick={() => run(() => deploy("deploy", [a.id]))}>
                  {t("更新", "Update")}
                </button>
              )}
              {actions.toggle && (
                <Switch
                  label={label}
                  value={a.enabled}
                  disabled={busy}
                  onChange={() => run(() => manage(a.id, a.enabled ? "disable" : "enable"))}
                />
              )}
              {actions.uninstall && (
                <button
                  className="remove"
                  disabled={busy}
                  aria-label={uninstall}
                  title={uninstall}
                  onClick={() => run(() => manage(a.id, "uninstall"))}
                >
                  <Trash2 />
                  {t("卸载", "Uninstall")}
                </button>
              )}
            </div>
          )}
        </div>
      )
    })
  const costs = [
    ["concurrency", t("并发数量", "Concurrency"), 1, 32],
    ["maxRequests", t("请求次数上限", "Request limit"), 1, 100000],
    ["maxPaid", t("付费请求上限", "Paid request limit"), 0, 100000],
    ["unitCents", t("单次估价（美分）", "Estimate per call (¢)"), 0, 100000000],
    ["budgetCents", t("批次预算（美分）", "Batch budget (¢)"), 0, 100000000],
  ] as const
  const titles: Record<string, string> = {
    queued: "排队中",
    running: "运行中",
    uncertain: "需核对",
    review: "待审",
    cancelled: "已取消",
    paused: "已暂停",
    limited: "达到上限",
    completed: "已完成",
    failed: "失败",
  }
  const no = t("取消", "Cancel")
  const ready = t("可用", "Available")
  const unavailable = t("不可用", "Unavailable")
  const onWindows = host?.os === "windows" && status?.credentialStore !== "none"
  const editKey = onWindows && status && status.keySource !== "environment"
  const accountUnknown = t("无法读取连接状态，请刷新后重试。", "Connection status unavailable. Refresh and retry.")
  const loginHint = {
    unknown: accountUnknown,
    pending: t("请先在终端中完成登录，然后刷新。", "Sign-in is pending. Finish in the terminal, then refresh."),
    failed: t(
      "上次登录失败，请检查官方客户端后重试。",
      "Last sign-in failed. Check the official client and try again.",
    ),
    connected: t("已通过官方 Codex 客户端连接。", "Connected through the official Codex client."),
    missing: t("请安装官方 Codex 客户端，然后刷新。", "Install the official Codex client, then refresh."),
    retry: t(
      "无法确认登录状态，请检查官方 Codex 客户端后刷新。",
      "Could not verify sign-in. Check the official Codex client and refresh.",
    ),
    ready: t("使用官方设备码登录。完成后刷新页面。", "Use device sign-in and refresh when finished."),
  }[account.login]
  const keyHint = !status
    ? accountUnknown
    : account.api === "invalid"
      ? t(
          "环境变量 GPT_IMAGE_HUB_API_KEY 中的密钥不可用。请先修正或移除该变量。",
          "GPT_IMAGE_HUB_API_KEY is invalid. Correct or unset it before continuing.",
        )
      : account.api === "environment"
        ? t("当前使用环境变量 GPT_IMAGE_HUB_API_KEY。", "Using GPT_IMAGE_HUB_API_KEY from the environment.")
        : editKey
          ? t("密钥保存在 Windows 凭据管理器。", "Keys are kept in Windows Credential Manager.")
          : t(
              "如需启用，请在启动应用前设置环境变量 GPT_IMAGE_HUB_API_KEY。",
              "Set GPT_IMAGE_HUB_API_KEY in the environment before launching the app to enable access.",
            )
  async function saveKey() {
    const input = keyField.current
    if (!input?.value.trim()) return
    const key = input.value.trim()
    input.value = ""
    await call("setKey", { key, replace: !!status?.storedKey })
    await refreshAfter("setKey", read)
    done(t("已保存项目密钥。", "Project key saved."))
  }
  return (
    <div className="app">
      <aside inert={phase === "installing"}>
        <div className="brand">
          <span>
            <Layers size={21} />
          </span>
          GPT-Image Hub
        </div>
        <nav>
          {pages.map((p, i) => {
            const Icon = icons[i]
            return (
              <button key={p} aria-current={page === i ? "page" : undefined} onClick={() => go(i)}>
                <Icon />
                {p}
                {i === 5 && update?.available && phase !== "installed" && (
                  <span className="update-dot" title={t("有可用更新", "Update available")} />
                )}
              </button>
            )
          })}
        </nav>
        <div className="foot">
          <div className="row">
            <span className={status?.engine ? "dot good" : "dot"} />
            {status?.engine
              ? t("引擎就绪", "Engine ready")
              : busy
                ? t("检查中", "Checking")
                : t("检查引擎", "Check engine")}
          </div>
          <small>{host ? "v" + host.version + " · " + host.os + " " + host.arch : ""}</small>
        </div>
      </aside>
      <main inert={phase === "installing"}>
        <div className="wrap">
          <header className="row">
            <h1>{pages[page]}</h1>
            <span className="spacer" />
            <button onClick={refresh} disabled={busy}>
              <RefreshCw className={busy ? "spin" : ""} />
              {busy ? t("读取中", "Working") : t("刷新", "Refresh")}
            </button>
          </header>
          {notice && (
            <div role="status" className={notice.bad ? "notice bad" : "notice"}>
              {notice.bad ? <AlertCircle /> : <CircleCheck />}
              <span>{notice.msg}</span>
              <button aria-label={t("关闭", "Dismiss")} onClick={() => setNotice(undefined)}>
                <X />
              </button>
            </div>
          )}
          {page === 0 && (
            <>
              <section className="hero">
                <div className="scenery" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                  <i />
                </div>
                <div className="row">
                  <b>ChatGPT {quota?.plan?.toUpperCase()}</b>
                  <span>·</span>
                  {sub}
                </div>
                <div className="balance">
                  <strong>{remaining}</strong>
                  {labels}
                </div>
                <p>
                  {exact
                    ? t("来自服务方提供的生图额度。", "Reported by the provider.")
                    : t(
                        "与其他任务共享，无法换算为生图张数。",
                        "Shared with other tasks. No image count is available.",
                      )}
                </p>
                <button onClick={() => go(status?.subscription ? 4 : 2)}>
                  {status?.subscription ? t("查看用量", "View usage") : t("账号连接", "Connect account")}
                  <ArrowRight />
                </button>
              </section>
              {lowest != null && lowest <= 10 && (
                <div className="notice bad">
                  <AlertCircle />
                  {t(
                    "共享额度不足或等于 10%，批量操作前请检查用量。",
                    "Shared allowance is at 10% or below. Check usage before starting a batch.",
                  )}
                </div>
              )}
              {statGrid(stats)}
              <section>
                <div className="row">
                  <h2>Agents</h2>
                  {badge((agents ? totalEnabled + " / " + detected.length : "—") + t(" 已开启", " enabled"))}
                  <span className="spacer" />
                  <button className="link" onClick={() => go(1)}>
                    {t("管理部署", "Manage")}
                    <ArrowRight />
                  </button>
                </div>
                {detected.length ? (
                  agentRows(detected.slice(0, 4), false)
                ) : (
                  <p>
                    {busy
                      ? t("正在检测…", "Detecting…")
                      : t(
                          "未检测到客户端，可在 Agent 管理中导出技能。",
                          "No clients detected. Export a skill from Agents.",
                        )}
                  </p>
                )}
              </section>
            </>
          )}
          {page === 1 && (
            <>
              <section className="toolbar">
                <div className="row">
                  <label className="search">
                    <Search size={16} />
                    <input
                      type="search"
                      placeholder={t("搜索 Agent", "Search agents")}
                      aria-label={t("搜索 Agent", "Search agents")}
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                    />
                  </label>
                  <span className="spacer" />
                  <button disabled={busy} onClick={() => run(exportSkill)}>
                    <PackageOpen />
                    {t("导出技能", "Export skill")}
                  </button>
                  <button
                    className="primary"
                    disabled={busy || !eligibleIds.length}
                    onClick={() => run(() => deploy("deploy", eligibleIds))}
                  >
                    <Download />
                    {t("安装或更新", "Install or update")} ({eligibleIds.length})
                  </button>
                </div>
                <p>
                  {t(
                    "开关只控制该 Agent 的生图权限。共用目录的客户端仍可能看到技能。",
                    "Each switch controls image access for one agent. Shared skills may still appear in other clients.",
                  )}
                </p>
              </section>
              <section className="clients">
                <div className="row client-heading">
                  <h2>{t("本机 Agent", "Local agents")}</h2>
                  {agents && badge(totalEnabled + " / " + detected.length + t(" 已开启", " enabled"))}
                </div>
                {!agents ? (
                  <p>
                    {busy ? t("正在检测…", "Detecting…") : t("检测失败，请刷新。", "Scan failed. Refresh to retry.")}
                  </p>
                ) : query.trim() ? (
                  matches.length ? (
                    agentRows(matches, true)
                  ) : (
                    <p>{t("找不到匹配的 Agent。", "No matching agents.")}</p>
                  )
                ) : (
                  <>
                    {agentRows(detected, true)}
                    {!detected.length && <p>{t("没有检测到兼容客户端。", "No compatible clients detected.")}</p>}
                    {agentList.some((a) => !a.detected) && (
                      <details>
                        <summary>
                          {t("其他客户端", "Other clients")} ({agentList.length - detected.length})
                        </summary>
                        {agentRows(
                          agentList.filter((a) => !a.detected),
                          true,
                        )}
                      </details>
                    )}
                  </>
                )}
              </section>
            </>
          )}
          {page === 2 && (
            <>
              <section>
                <div className="row">
                  <h2>ChatGPT</h2>
                  {badge(sub, account.login === "connected")}
                </div>
                <p>{loginHint}</p>
                <button
                  className="primary"
                  disabled={busy || !["ready", "failed"].includes(account.login)}
                  onClick={() =>
                    run(async () => {
                      const reply = await call<{ subscription?: boolean }>("login")
                      if (reply.subscription) {
                        await refreshAfter("login", read)
                        return
                      }
                      setStatus((previous) =>
                        previous ? { ...previous, loginPending: true, loginFailed: false } : previous,
                      )
                      done(t("请在新窗口中完成登录，然后刷新。", "Finish sign-in in the new window and refresh."))
                    })
                  }
                >
                  <Terminal />
                  {t("登录 ChatGPT", "Sign in to ChatGPT")}
                </button>
              </section>
              <section>
                <div className="row">
                  <h2>OpenAI API</h2>
                  {badge(key, status?.apiKey)}
                </div>
                <p>
                  {t("API 用量单独计费。", "API usage is billed separately. ")}
                  {keyHint}
                </p>
                {editKey && (
                  <form
                    className="row"
                    onSubmit={(e) => {
                      e.preventDefault()
                      if (status?.storedKey) ask(t("替换本机保存的 API 密钥？", "Replace the saved API key?"), saveKey)
                      else void run(saveKey)
                    }}
                  >
                    <input
                      type="password"
                      required
                      disabled={busy}
                      ref={keyField}
                      autoComplete="off"
                      placeholder={t("输入项目密钥", "Enter a project key")}
                      aria-label="OpenAI API key"
                    />
                    <button disabled={busy}>
                      {status.storedKey ? t("替换密钥", "Replace key") : t("保存密钥", "Save key")}
                    </button>
                  </form>
                )}
                {status?.apiKey && (
                  <>
                    <button
                      disabled={busy}
                      onClick={() =>
                        run(async () => {
                          setCatalog(undefined)
                          setCatalog((await call<{ models: string[] }>("models")).models)
                        })
                      }
                    >
                      {t("查询 API 模型", "List API models")}
                    </button>
                    {catalog && <p>{catalog.join(" · ") || t("没有可用模型", "No models returned")}</p>}
                  </>
                )}
              </section>
            </>
          )}
          {page === 3 && !draft && (
            <section>
              {busy ? t("读取中", "Working") : t("无法读取设置，请刷新。", "Could not read settings. Please refresh.")}
            </section>
          )}
          {page === 3 && draft && (
            <>
              <section>
                <form
                  onSubmit={(e) => {
                    e.preventDefault()
                    void run(() => save(draft))
                  }}
                >
                  <h2>{t("默认参数", "Image preferences")}</h2>
                  <fieldset disabled={busy} className="grid">
                    <label>
                      {t("首选通道", "Preferred route")}
                      <select
                        value={draft.mode}
                        onChange={(e) => setDraft({ ...draft, mode: e.target.value as Config["mode"] })}
                      >
                        <option value="subscription">{t("仅使用订阅", "Subscription only")}</option>
                        <option value="auto">{t("自动选择", "Automatic")}</option>
                        <option value="api">{t("仅使用付费 API", "Paid API only")}</option>
                      </select>
                    </label>
                    <label>
                      {t("付费 API 模型", "Paid API model")}
                      <select value={draft.model} onChange={(e) => setDraft({ ...draft, model: e.target.value })}>
                        {models.map((m) => (
                          <option key={m}>{m}</option>
                        ))}
                      </select>
                    </label>
                    {costs.map(([field, label, min, max]) => (
                      <label key={field}>
                        {label}
                        <input
                          type="number"
                          min={min}
                          max={max}
                          required
                          value={Number.isNaN(draft[field]) ? "" : draft[field]}
                          onChange={(e) => setDraft({ ...draft, [field]: e.target.valueAsNumber })}
                        />
                      </label>
                    ))}
                    <div className="meter">
                      <small>{t("单批最高预估花费", "Estimated maximum per batch")}</small>
                      <b>{money(estimate(draft))}</b>
                    </div>
                  </fieldset>
                  <p>
                    {t(
                      "付费调用仍需逐次授权。付费请求上限设为 0 可禁用付费。预算设为 0 只限制次数。",
                      "Paid requests still need approval. A paid limit of 0 disables billing. A budget of 0 only limits request counts.",
                    )}
                  </p>
                  <div className="row">
                    <button className="primary" disabled={busy}>
                      {t("保存设置", "Save defaults")}
                    </button>
                    <button
                      disabled={busy}
                      type="button"
                      onClick={() => run(async () => setCaps(await call<Caps>("capabilities")))}
                    >
                      {t("检查订阅能力", "Check capabilities")}
                    </button>
                  </div>
                </form>
              </section>
              {caps && (
                <section>
                  <h2>{t("已观察到的订阅能力", "Subscription evidence")}</h2>
                  <p>
                    {t("生图工具 ", "Image tool ")}
                    {caps.subscription.provider?.imageGeneration == null
                      ? unknown
                      : caps.subscription.provider.imageGeneration
                        ? ready
                        : unavailable}
                  </p>
                  {statGrid(
                    [
                      ["PNG", "png"],
                      ["GIF", "gif"],
                      [t("透明", "Transparency"), "transparent"],
                      ["4K", "4k"],
                      ["Image 2.6", "model26"],
                    ].map(([label, id]) => [label, fmt(caps.subscription.observed?.[id])]),
                  )}
                  <p>
                    {t("历史记录无法保证下次的模型或尺寸。", "Past saves do not guarantee a particular model or size.")}
                  </p>
                </section>
              )}
            </>
          )}
          {page === 4 && (
            <>
              <section>
                <div className="row">
                  <h2>{t("共享额度", "Shared allowance")}</h2>
                  {exact && badge(t("剩余图片 ", "Images left ") + exact.remaining)}
                </div>
                {exact?.resetsAt && <p>{reset(exact.resetsAt)}</p>}
                {periods.map((p, i) => (
                  <div className="period" key={i}>
                    <div className="row">
                      <strong>{periodLabel(p) ?? t("额度窗口 ", "Window ") + (i + 1)}</strong>
                      {p.remainingPercent}%<span className="spacer" />
                      <small>{p.resetsAt ? reset(p.resetsAt) : ""}</small>
                    </div>
                    <progress value={p.remainingPercent} max={100} />
                  </div>
                ))}
                {!periods.length && <p>{t("暂时没有可用的共享额度数据。", "Shared allowance is unavailable.")}</p>}
              </section>
              {statGrid(stats)}
              <section>
                <h2>{t("本机记录", "Local history")}</h2>
                {statGrid([
                  [t("订阅", "Subscription"), fmt(local?.subscription)],
                  ["API", fmt(local?.api)],
                  [t("失败", "Failed"), fmt(local?.failures)],
                  [t("重试", "Retries"), fmt(local?.retries)],
                  [t("预估费用", "Estimate"), money(local?.estimatedCents)],
                ])}
                {!!local?.unpriced && (
                  <p>
                    {t("未计价请求 ", "Unpriced calls ")}
                    {local.unpriced}
                  </p>
                )}
                {Object.entries(local?.agents ?? {}).map(([id, count]) => (
                  <div className="row line" key={id}>
                    {id}
                    <span className="spacer" />
                    {count}
                  </div>
                ))}
              </section>
              <section>
                <h2>{t("最近批次", "Recent batches")}</h2>
                {tasks === undefined && <p>{t("正在读取批次…", "Loading batches…")}</p>}
                {tasks === null && (
                  <p role="alert">
                    {t("无法读取批次记录，请刷新后重试。", "Could not load batch history. Refresh and retry.")}
                  </p>
                )}
                {taskView.unreadable > 0 && (
                  <p role="alert">
                    {t("无法读取的批次记录数量 ", "Unreadable batch records ")}
                    {taskView.unreadable}
                  </p>
                )}
                {taskView.empty && (
                  <p>{t("暂无批次，请在 Agent 里发起任务。", "No batches yet. Start one from your agent.")}</p>
                )}
                {taskView.total > 0 && (
                  <p>
                    {t(
                      "暂停或取消只会停止后续请求。在原项目中通过 Agent 继续。",
                      "Pause and cancel stop future requests. Resume in the original agent project.",
                    )}
                  </p>
                )}
                {taskView.pages > 1 && (
                  <div className="row">
                    <button disabled={!taskView.page} onClick={() => setTaskIndex(taskView.page - 1)}>
                      {t("上一页", "Previous")}
                    </button>
                    <small>
                      {taskView.page + 1} / {taskView.pages} · {taskView.total} {t("个批次", "batches")}
                    </small>
                    <button
                      disabled={taskView.page + 1 >= taskView.pages}
                      onClick={() => setTaskIndex(taskView.page + 1)}
                    >
                      {t("下一页", "Next")}
                    </button>
                  </div>
                )}
                {taskView.rows.map((job) => (
                  <div className="row line" key={job.id}>
                    <div className="flow">
                      <strong>{job.id}</strong>
                      <small>
                        {job.completed}/{job.total} · {t("待审", "Review")} {job.review} · {t("需核对", "Uncertain")}{" "}
                        {job.uncertain}
                      </small>
                    </div>
                    <span className="spacer" />
                    {badge(zh ? (titles[job.state] ?? job.state) : job.state, job.state === "completed")}
                    {["pause", "cancel"].map((action) => {
                      const pause = action === "pause"
                      const allowed = (
                        pause
                          ? ["running", "queued"]
                          : ["running", "queued", "paused", "review", "limited", "uncertain"]
                      ).includes(job.state)
                      const label = pause ? t("暂停", "Pause") : no
                      return (
                        allowed && (
                          <button
                            key={action}
                            disabled={busy}
                            onClick={() =>
                              ask(label + " " + job.id + "?", async () => {
                                await call("batch", { id: job.id, action })
                                await loadTasks()
                              })
                            }
                          >
                            {label}
                          </button>
                        )
                      )
                    })}
                  </div>
                ))}
              </section>
            </>
          )}
          {page === 5 && (
            <>
              <Settings
                t={t}
                preferences={preferences}
                busy={busy}
                phase={phase}
                update={update}
                version={host?.version}
                onChange={(change) => run(() => changePreferences(change))}
                onCheck={checkUpdate}
                onApply={() => applyUpdate(false)}
                onRelease={() =>
                  run(async () => {
                    await call("openRelease")
                  })
                }
              />
              <section className="preferences">
                <div className="row">
                  <div className="flow">
                    <h2>{t("Agent 管理", "Agents")}</h2>
                    <small>
                      {agents
                        ? t(
                            `检测到 ${detected.length} 个，已开启 ${totalEnabled} 个`,
                            `${detected.length} detected · ${totalEnabled} enabled`,
                          )
                        : unknown}
                    </small>
                  </div>
                  <span className="spacer" />
                  <button onClick={() => go(1)}>
                    {t("管理 Agent", "Manage agents")}
                    <ArrowRight />
                  </button>
                </div>
                <details className="maintenance">
                  <summary>{t("安装维护", "Maintenance")}</summary>
                  <p>
                    {t("引擎 ", "Engine ")}
                    {status ? (status.engine ? ready : unavailable) : unknown} · {t("共享技能 ", "Shared skill ")}
                    {status ? (status.skill ? ready : unavailable) : unknown}
                  </p>
                  <div className="row">
                    <button
                      disabled={busy || !repairIds.length}
                      onClick={() =>
                        ask(t("修复以下客户端？", "Repair these clients?") + " " + repairIds.join(", "), () =>
                          deploy("repair", repairIds),
                        )
                      }
                    >
                      {t("修复组件", "Repair")} ({repairIds.length})
                    </button>
                    <button
                      className="danger"
                      disabled={busy || !(installed.length || status?.skill || repairIds.length)}
                      onClick={() =>
                        ask(
                          t(
                            "移除所有客户端的共享技能？账号信息、成图和运行组件将保留。",
                            "Remove the shared skill for all agents? Credentials, images and runtimes will remain.",
                          ),
                          async () => {
                            const r = await call<{ removed: boolean }>("uninstall", { confirm: true })
                            await refreshAfter("uninstall", read)
                            done(
                              r.removed
                                ? t("已移除共享技能。", "Shared skill removed.")
                                : t("没有受管技能可移除。", "No managed skill found."),
                            )
                          },
                        )
                      }
                    >
                      {t("移除共享技能", "Remove shared skill")}
                    </button>
                  </div>
                </details>
              </section>
            </>
          )}
        </div>
      </main>
      {phase === "installing" && (
        <div className="installing" role="status">
          <div className="row">
            <RefreshCw className="spin" size={18} />
            {t("正在下载并安装更新…", "Downloading and installing the update…")}
          </div>
        </div>
      )}
      <dialog ref={modal} onCancel={() => setConfirm(undefined)} aria-label={t("确认操作", "Confirm action")}>
        <h2>{t("确认操作", "Confirm action")}</h2>
        <p>{confirm?.msg}</p>
        <div className="row">
          <button
            onClick={() => {
              modal.current?.close()
              setConfirm(undefined)
            }}
          >
            {t("返回", "Go back")}
          </button>
          <button
            className="primary"
            onClick={() => {
              modal.current?.close()
              setConfirm(undefined)
              confirm?.run()
            }}
          >
            {t("确认", "Confirm")}
          </button>
        </div>
      </dialog>
    </div>
  )
}
createRoot(document.getElementById("root")!).render(<App />)
