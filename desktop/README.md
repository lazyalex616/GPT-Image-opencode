# GPT-Image Hub desktop for Windows

The desktop app is a Chinese-language Windows Forms front end for the Rust Hub. It shares the CLI's routing and image checks. It does not need a resident process, OpenCode session, local model or GPU.

## Build and check

Use PowerShell in the repository root on 64-bit Windows with .NET Framework 4.8. The in-box C# compiler needs UTF-8 source mode. The offline build runs a hidden copy of itself to verify UTF-8 pipes, checks state transitions and redacted result reporting, renders sample screens at 100% and 150%, and writes the app icon. Its CLI, login, and confirmation actions are disabled. All account states and examples in the screenshots are fixtures.

```powershell
$ErrorActionPreference='Stop'
$art=Join-Path $PWD 'artifacts\window-prototype'
$null=New-Item -ItemType Directory -Force $art
$csc=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$flags=@('/nologo','/langversion:5','/codepage:65001','/optimize+','/r:System.Drawing.dll','/r:System.Windows.Forms.dll','/r:System.Web.Extensions.dll')
& $csc @flags /target:exe /define:OFFLINE "/out:$art\Preview.exe" desktop\GptImageHub.cs
if ($LASTEXITCODE) { throw "Failed with exit code $LASTEXITCODE" }
& "$art\Preview.exe" "$art"
if ($LASTEXITCODE) { throw "Failed with exit code $LASTEXITCODE" }
& $csc @flags /target:winexe "/win32icon:$art\hub.ico" "/out:$art\GPT-Image-Hub-Desktop.exe" desktop\GptImageHub.cs
if ($LASTEXITCODE) { throw "Failed with exit code $LASTEXITCODE" }
Get-ChildItem "$art" | Select-Object Name,Length
```

Place the three matching executables in one trusted, local directory.

| File                        | Purpose                                                               |
| --------------------------- | --------------------------------------------------------------------- |
| `GPT-Image-Hub-Desktop.exe` | Launch this app                                                       |
| `gpt-image-hub.exe`         | Discover credentials, plan jobs, generate images and manage the skill |
| `gpt-image.exe`             | Inspect image files                                                   |

Only the desktop executable is built above. Build both Rust executables separately. Keep `Preview.exe`, the fixture screenshots and the loose icon out of the distribution. The production build includes the icon.

## Behavior

- On launch the app checks local commands and invokes the adjacent Hub's `status`. For subscription access, make `codex.exe` available on PATH or set `CODEX_BIN` to its absolute path. Only clicking **登录 Codex** opens the interactive device login window. The app does not start or restart an agent.
- **账号连接** accepts a project API key through a masked field. The app sends UTF-8 bytes to `key set --stdin`. The Hub stores the key in Windows Credential Manager. Replacement requires confirmation. A dedicated `GPT_IMAGE_HUB_API_KEY` override disables saving in this window.
- **图像创作** starts in subscription mode. Up to five local reference images may be selected. The app sends the job over stdin to `plan` and shows the route, output path and reference filenames before submission. A paid plan requires separate approval for that job. Automatic mode never retries through the paid API after a subscription failure.
- Model, quality and exact resolution options are API requests. The actual size and any settings the Hub could not confirm appear after saving. The app does not resize or convert output to meet a request. Closing the window during an operation minimizes it. After completion, closing exits.
- **Agent 接入** lists command availability. Detection does not guarantee a client loaded the skill. A confirmed shared install creates `~/.agents/skills/gpt-image-hub` with a guide and both Rust binaries. On a managed machine, use **导出技能包** to stage the folder elsewhere for registration. Neither action changes client trust settings.
