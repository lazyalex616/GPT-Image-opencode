# GPT-Image Hub desktop

[Download the latest build](https://github.com/lazyalex616/GPT-Image-opencode/releases/latest). Choose one installer for your operating system and CPU. Check its SHA256 against the accompanying `SHA256SUMS`. Unsigned Windows installers and ad-hoc signed Mac builds are for testing. They can trigger publisher warnings.

| Platform | Intel/AMD  | ARM          | Install                                                                              |
| -------- | ---------- | ------------ | ------------------------------------------------------------------------------------ |
| Windows  | win32-x64  | win32-arm64  | Choose the EXE or MSI. Both include the same tools.                                  |
| macOS    | darwin-x64 | darwin-arm64 | Open the DMG and copy GPT-Image Hub into Applications.                               |
| Linux    | linux-x64  | linux-arm64  | Use DEB or RPM for your distribution, or mark the AppImage executable before launch. |

The Tauri 2 app in `app/` uses React and TypeScript. Its Rust bridge only invokes predefined actions on the bundled Hub CLI. The original Windows Forms manager and the new app use the same account, settings, usage and batch formats. Both can be closed after setup. Image creation stays inside your agent.

- **Settings** follows system appearance and display language until you choose light or dark, English or Simplified Chinese. The language setting is shared with the portable manager.
- **Accounts** opens the official Codex device login in a terminal on request. A terminal and the official client are required. Refresh after signing in. Windows can store an optional project key in Credential Manager. On macOS and Linux, the CLI uses `GPT_IMAGE_HUB_API_KEY` inherited at launch. Login codes and keys are never included in exported skills.
- **Agents** starts with no selection. Choose clients and click **Install or update**. Some clients need manual import. **Export skill** writes a portable directory with the matching binaries. Codex starts off and can be installed explicitly. ChatGPT is not a deployment target.
- **Image defaults** sets the route and budget. **Activity** shows reported quota, saved files and batch status. The app can pause or cancel pending work. Resume in the original project through your agent.
- **Settings** follows the system language and color scheme by default. Start at login is off. Enable it to reveal the option to start silently in the tray.
- **Check for updates** compares the current version with the stable GitHub release. Automatic checks run at startup and every 24 hours while the manager runs. Windows setup EXE and portable editions can install updates. MSI, macOS and Linux users get the release link for their package.

### Appearance

Sample data in the light and dark previews illustrates the interface. The displayed percentages are shared account usage.

| Light · 简体中文                     | Dark · English                     |
| ------------------------------------ | ---------------------------------- |
| ![Light overview](preview-light.png) | ![Dark overview](preview-dark.png) |

## Original Windows portable manager

This small Windows Forms app manages agent installation, credentials and usage. Image requests stay in your chosen agent. You can close the manager after setup.

The manager follows the Windows display language by default. Chinese locales use Simplified Chinese. Other locales use English. Override this in **Settings**. Applying a new language reopens only the manager. Windows translates native dialogs and buttons. Agent IDs, file paths, CLI commands and JSON fields remain unchanged.

## Use the manager

### Overview · 首页

Check ChatGPT sign-in, available allowance, detected applications, deployment and local usage at a glance. The app refreshes at startup and on demand. A local clock updates the countdown without polling the provider. When an image count is unavailable, the overview shows the lowest reported shared percentage. Shared allowance covers other tasks too. It cannot predict how many images remain. At 10% or less, check usage before starting a batch.

### Agents · Agent 管理

Review detected targets and select **Install** or **Update**. The manager passes selected IDs to the adjacent CLI through a UTF-8 pipe. Compatible applications may discover a common skill even if only one was selected. Existing sessions keep running.

Detection, installation, sign-in and recorded saves are separate measures. A launcher on disk cannot establish that its associated editor is signed in. Hover over a row to inspect its executable and skill location. Counts use the agent ID supplied with each Hub job. Prior saves do not prove that credentials still work.

**Export skill** creates a folder and a ZIP with the shared guide, local Windows binaries and notices. Both exclude credentials. Import depends on the destination client's ability to run local commands.

### Accounts · 账号连接

Sign in through the official Codex device flow. The masked project key field sends the new key to `key set --stdin` for Windows Credential Manager. Replacing an existing key requires confirmation. A dedicated `GPT_IMAGE_HUB_API_KEY` environment override disables local key edits.

### Image defaults · 生图设置

Choose a preferred route, paid API model, concurrency and request limits. Subscription is the default. Paid requests require explicit authorization from the calling agent. Setting the maximum paid request count to zero disables paid use.

Enter an estimated per-call cost and a batch cap in US cents. The app shows the maximum estimated spend under these settings. A zero budget leaves request-count limits in effect. OpenAI determines actual charges. **Check capabilities** reads the official tool flag and locally measured subscription results without requesting a new image.

### Activity · 任务与用量

View quota windows and local reset times. Select **Tasks & stats** for weekly and monthly counts, failed attempts, retries, estimates and breakdowns by agent. Missing pricing is flagged separately. The batch list shows the 100 most recently updated local journals. Pause or cancel stops new submissions. In-flight requests may still finish. Resume through your agent in the original project with the same manifest. The journal omits prompts.

### Settings · 设置

Run diagnostics, repair detected damaged installations, or uninstall the shared skill and managed links. Uninstalling the skill affects all compatible agents on this PC. Accounts, saved images and runtime files are retained.

The portable manager verifies GitHub asset digests and SHA256SUMS, stages the new package in a separate folder, refreshes enabled integrations and reopens the manager. The Start menu shortcut follows new versions. Existing agent sessions stay open. The automatic update switch defaults to on.

## Build and check

Run `npm run build:hub` for a complete build. For the desktop check alone, use the following commands in PowerShell from the repository root on 64-bit Windows with .NET Framework 4.8. The offline harness tests simulated deployment, accounts, limits, defaults, queue and maintenance states, verifies UTF-8 pipes with a hidden copy of itself, renders the sample screens at 100% and 150% in both languages, and writes the app icon. It checks Chinese and English fallback with `zh-TW` and `fr-FR`, along with deployment reason codes and older Chinese responses. Look under `en-US` and `zh-CN` in the output directory for each scale. Its real CLI calls and interactive prompts are disabled.

```powershell
$ErrorActionPreference='Stop'
$art=Join-Path $PWD 'artifacts\i18n-prototype'
$null=New-Item -ItemType Directory -Force $art
$csc=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$flags=@('/nologo','/langversion:5','/codepage:65001','/optimize+','/r:System.Drawing.dll','/r:System.IO.Compression.dll','/r:System.Windows.Forms.dll','/r:System.Web.Extensions.dll')
& $csc @flags /target:exe /define:OFFLINE "/out:$art\Preview.exe" desktop\GptImageHub.cs
if ($LASTEXITCODE) { throw "Failed with exit code $LASTEXITCODE" }
& "$art\Preview.exe" "$art"
if ($LASTEXITCODE) { throw "Failed with exit code $LASTEXITCODE" }
& $csc @flags /target:winexe "/win32icon:$art\hub.ico" "/out:$art\GPT-Image-Hub-Desktop.exe" desktop\GptImageHub.cs
if ($LASTEXITCODE) { throw "Failed with exit code $LASTEXITCODE" }
Get-ChildItem "$art" | Select-Object Name,Length
```

Keep three matching executables together in a trusted local directory.

| File                        | Purpose                                     |
| --------------------------- | ------------------------------------------- |
| `GPT-Image-Hub-Desktop.exe` | Windows manager                             |
| `gpt-image-hub.exe`         | Account checks, deployment and usage        |
| `gpt-image.exe`             | Companion engine distributed with the skill |

The PowerShell check builds only the desktop executable. Exclude `Preview.exe`, fixture screenshots and the loose icon from distributions. The separate Windows integration fixture exercises scanning and ZIP export through the production manager in a temporary profile.
