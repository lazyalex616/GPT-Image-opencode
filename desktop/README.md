# GPT-Image Hub manager for Windows

This small Chinese-language Windows Forms app manages agent installation, credentials and usage. Image requests stay in your chosen agent. You can close the manager after setup.

## Use the manager

- **Agent 部署** is the home screen. The manager calls the adjacent Hub CLI to scan local agents. Review the preselected compatible targets and click once to install or update the skill and matching command-line tools. Only selected target IDs go through the UTF-8 pipe. The CLI resolves the destinations. Compatible agents may discover a shared skill even when only one is selected. On managed machines a shared deployment can register this machine in the skill registry. The app leaves running clients alone. **导出技能包** exports a folder and a ZIP for client-specific import. Both contain the same guide, local Windows binaries and notices. They contain no credentials. Clients that block executables or run in the cloud need a compatible local tool integration.
- **账号连接** checks local sign-in and key availability. **登录 ChatGPT** starts official Codex device authorization in a separate window. The masked API key field sends only the new key to `key set --stdin`. Windows Credential Manager stores it. Replacing an existing key requires confirmation. The dedicated `GPT_IMAGE_HUB_API_KEY` environment override disables saving in this window.
- **额度与用量** runs `quota` on first view and on manual refresh. There is no background polling. Reset times are local. A Pro seven-day window is shared across ChatGPT and Codex tasks, including images. A percentage cannot tell you how many images remain. Other windows show the duration the account reports. Missing image-specific data is marked **未提供**. Local totals count successful Hub operations on this machine only.

## Build and check

Run `npm run build:hub` for a complete build. For the desktop check alone, use the following commands in PowerShell from the repository root on 64-bit Windows with .NET Framework 4.8. The offline harness tests simulated scan, deployment, account and quota states, verifies UTF-8 pipes with a hidden copy of itself, renders the sample screens at 100% and 150%, and writes the app icon. Its real CLI calls and interactive prompts are disabled.

```powershell
$ErrorActionPreference='Stop'
$art=Join-Path $PWD 'artifacts\manager-prototype'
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
