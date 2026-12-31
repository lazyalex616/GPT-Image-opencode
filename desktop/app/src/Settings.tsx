import { ArrowUpRight, Download, Monitor, Moon, RefreshCw, Sun } from "lucide-react"
import type { DesktopPreferences, Preferences, Release } from "./state.ts"

export type UpdatePhase = "idle" | "checking" | "installing" | "installed" | "checkFailed" | "installFailed"
type SettingProps = {
  t: (cn: string, en: string) => string
  preferences?: DesktopPreferences
  busy: boolean
  version?: string
  phase: UpdatePhase
  update?: Release
  onChange: (change: Partial<Preferences>) => void
  onCheck: () => void
  onApply: () => void
  onRelease: () => void
}

export function Switch({
  label,
  value,
  disabled,
  onChange,
}: {
  label: string
  value: boolean
  disabled: boolean
  onChange: (value: boolean) => void
}) {
  return (
    <button
      type="button"
      className="switch"
      role="switch"
      aria-label={label}
      aria-checked={value}
      disabled={disabled}
      onClick={() => onChange(!value)}
    />
  )
}

export function Settings({
  t,
  preferences,
  busy,
  version,
  phase,
  update,
  onChange,
  onCheck,
  onApply,
  onRelease,
}: SettingProps) {
  const checking = phase === "checking"
  const canInstall = preferences?.canApplyUpdate
  const available = update?.available && phase !== "installed"
  const failed = phase === "checkFailed" || phase === "installFailed"
  const startup = t("开机自启", "Launch at login")
  const silent = t("静默启动", "Start silently")
  const autoUpdate = canInstall ? t("自动更新", "Automatic updates") : t("自动检查更新", "Check automatically")
  const system = t("跟随系统", "System")
  const themes = [
    ["system", Monitor, system],
    ["light", Sun, t("浅色", "Light")],
    ["dark", Moon, t("深色", "Dark")],
  ] as const
  const message = {
    idle: !update
      ? ""
      : available
        ? t(`发现新版本 v${update.version}`, `Version ${update.version} is available`)
        : t("当前已是最新版本", "You're up to date"),
    checking: t("正在检查更新…", "Checking for updates…"),
    installing: t("正在安装更新…", "Installing update…"),
    installed: t("已安装更新，正在重新启动…", "Update installed. Restarting…"),
    checkFailed: t("未能检查更新，请检查网络后重试。", "Could not check for updates. Check your connection and retry."),
    installFailed: t("安装失败，请重试或从 GitHub 下载。", "Could not install. Retry or download from GitHub."),
  }[phase]
  return (
    <>
      {!preferences ? (
        <section>
          {busy ? t("读取中…", "Loading…") : t("无法读取设置，请刷新。", "Could not load settings. Refresh to retry.")}
        </section>
      ) : (
        <section className="preferences">
          <h2>{t("通用", "General")}</h2>
          <div className="grid">
            <label>
              {t("语言", "Language")}
              <select
                value={preferences.language}
                disabled={busy}
                onChange={(e) => onChange({ language: e.target.value as Preferences["language"] })}
              >
                <option value="system">{system}</option>
                <option value="zh">简体中文</option>
                <option value="en">English</option>
              </select>
            </label>
            <div>
              <small>{t("主题", "Theme")}</small>
              <div className="row themes" role="group" aria-label={t("主题", "Theme")}>
                {themes.map(([theme, Icon, text]) => (
                  <button
                    key={theme}
                    aria-pressed={preferences.theme === theme}
                    disabled={busy}
                    onClick={() => onChange({ theme })}
                  >
                    <Icon />
                    {text}
                  </button>
                ))}
              </div>
            </div>
          </div>
          <div className="row preference">
            <strong>{startup}</strong>
            <Switch
              label={startup}
              value={preferences.autoStart}
              disabled={busy}
              onChange={(autoStart) => onChange({ autoStart })}
            />
          </div>
          {preferences.autoStart && (
            <div className="row preference nested">
              <div className="flow">
                <strong>{silent}</strong>
                <small>{t("登录时只在系统托盘显示图标。", "Start in the system tray without opening a window.")}</small>
              </div>
              <Switch
                label={silent}
                value={preferences.silent}
                disabled={busy}
                onChange={(silent) => onChange({ silent })}
              />
            </div>
          )}
        </section>
      )}
      <section className="preferences">
        <div className="row">
          <h2>{t("软件更新", "Software updates")}</h2>
          {version && <small>v{version}</small>}
          <span className="spacer" />
          <button className="link" onClick={onRelease} disabled={busy}>
            GitHub Releases <ArrowUpRight />
          </button>
          <button disabled={busy || checking} onClick={onCheck}>
            <RefreshCw className={checking ? "spin" : ""} />
            {t("检查更新", "Check for updates")}
          </button>
        </div>
        {message && (
          <div className={failed ? "row update-result failed" : "row update-result"} role="status">
            <span>{message}</span>
            {available && !checking && (
              <button className="primary" disabled={busy} onClick={canInstall ? onApply : onRelease}>
                <Download />
                {canInstall ? t("更新并重启", "Update and restart") : t("下载更新", "Download update")}
              </button>
            )}
          </div>
        )}
        {preferences && (
          <div className="row preference">
            <div className="flow">
              <strong>{autoUpdate}</strong>
              <small>
                {canInstall
                  ? t(
                      "启动时和每隔 24 小时检查更新，空闲时自动安装。",
                      "Check at launch and every 24 hours. Install when idle.",
                    )
                  : t(
                      "启动时和每隔 24 小时检查更新，有新版本时提示下载。",
                      "Check at launch and every 24 hours. Download from GitHub when available.",
                    )}
              </small>
            </div>
            <Switch
              label={autoUpdate}
              value={preferences.autoUpdate}
              disabled={busy}
              onChange={(autoUpdate) => onChange({ autoUpdate })}
            />
          </div>
        )}
      </section>
    </>
  )
}
