# GPT-Image Hub

[English](README.md) · **简体中文**

用 OpenCode 已有的 ChatGPT 登录画图、基于参考图编辑、批量生成和制作动图。Rust 负责图片校验和本地导出。可选的 Python 扩展可以为已有动画补帧。

[下载](https://github.com/lazyalex616/GPT-Image-opencode/releases) · [批量与版本](docs/batch-roadmap.md) · [Rust CLI](engine/README.md) · [Python 动图](python/README.md) · [构建](CONTRIBUTING.md)

**1.2.1** 支持在另一台电脑上复用已同步的 Hub 技能说明。每台电脑独立安装运行程序，分别管理 Agent 开关。GitHub 匿名查询达到上限时，Hub 可以通过已安装的 GitHub CLI 查询公开版本。

**1.2.0** 新增[设置和 Agent 管理](desktop/README.md)。可以搜索客户端，单独安装、开关或移除画图技能。Codex 默认关闭。语言和外观默认跟随系统。开启开机自启后可以选择静默进入托盘。Windows 便携版和 EXE 安装版在管理器运行时可自动检查并安装稳定版。

**1.1.1** 会在生图前检查输出文件名。批量任务里有一项误填目录或只写了扩展名，整批都会在第一次请求前停下。插件和 Hub 都能识别 .JPG、.WebP 等大小写混合的扩展名。

**1.1.0** 新增[跨平台桌面管理器](desktop/README.md)，支持 Windows、macOS 和 Linux 的 x64 与 ARM64。界面可跟随系统，或手动切换浅色和深色。原版 Windows 便携管理器仍然保留。

**1.0.2** 每次扫描后都默认不勾选任何客户端。当时移除了 Codex 和 ChatGPT 部署入口，其他 Agent 仍可通过官方 Codex 客户端使用 ChatGPT 订阅。

**1.0.1** 让 Hub 在内存中处理参考图。等待 Codex 返回结果时强制结束进程，也不会留下参考图副本或空的输出文件。请同时更新插件和 [Hub CLI](hub/README.md)。

**1.0.0** 支持多个 Agent 通过 CLI 共用[批量任务和断点恢复](docs/hub-batches.md)。六页 Windows 管理器提供安装、修复、升级和用量统计。[查看原生生图演示](docs/showcase.md)。多客户端部署请下载 Hub 压缩包。npm 包名仍为 `gpt-image-opencode`，用于安装 OpenCode 插件。

## Agent 管理器

从[发布页](https://github.com/lazyalex616/GPT-Image-opencode/releases/latest)选对应系统和处理器的安装包。Windows 用 EXE 或 MSI，Mac 用 DMG，Linux 用 DEB、RPM 或 AppImage。Windows ZIP 保留原管理器，其他平台的 Hub 压缩包提供便携命令行工具。

打开「账号连接」检查 ChatGPT 登录，在「Agent 部署」勾选需要的客户端并安装[共享技能和命令行工具](hub/README.md)。可选的 API Key 在 Windows 使用凭据管理器保存，macOS 和 Linux 沿用环境变量 `GPT_IMAGE_HUB_API_KEY`。ChatGPT 订阅仍为默认选项，付费 API 需要另行授权。

部署后关闭窗口，在 Agent 的新会话中说「用 GPT-Image Hub 画一张透明背景的橙色纸灯笼，保存为 lantern.png」。账号和密钥留在当前电脑。读取同一共享目录的客户端也能发现技能。使用自有技能市场的客户端可尝试「导出技能包」，按客户端要求导入导出的技能目录，原 Windows 便携版也能导出 ZIP。

如果旧版自动升级失败，请直接打开新版管理器，重新勾选支持的 Agent。受管电脑通过技能登记排除 Codex。其他电脑如已有 Codex 配置目录，Hub 会单独禁用这个共享技能，保留账号和其他技能。遇到同一路径的手动启用或配置冲突时，部署会停止。原有批次记录仍可读取。

「额度与用量」按账号实际返回显示剩余百分比和重置时间。Pro 生图会消耗共享周额度，百分比不能换算成剩余张数，详见 [OpenAI 生图说明](https://help.openai.com/en/articles/11084440-images-in-chatgpt)。本机计数仅含本版本 Hub 成功保存的图片。

普通 PNG 和原生 GIF 默认使用 Codex 的 ChatGPT 登录。自动模式下，指定模型、准确像素、画质或 WebP 等要求会转到 API 预检。付费任务需要单次明确授权，订阅失败不会自动改走 API。原有五个工具和登录方式保持不变。

## 安装

用 npm 安装时，在 OpenCode 2 的 `plugins` 数组中添加 `gpt-image-opencode@latest`，按第 3 步登录。[npm 包](https://www.npmjs.com/package/gpt-image-opencode) 会选择对应平台的程序。每台机器只保留一种加载方式。

手动安装请按以下步骤操作。

1. 从 Releases 选择 win32-x64、win32-arm64、linux-x64、linux-arm64、darwin-x64 或 darwin-arm64，核对 SHA256SUMS 后解压到固定目录。
2. 在 OpenCode 2 的 `opencode.jsonc` 中替换原来的 `opencode-gpt-imagegen@latest`，保留其余配置。若另装了注册 `gpt_imagegen_gif` 的本地插件，停用旧注册，避免同名冲突。示例路径相对于配置文件，升级时改用新版的 dist 目录。
3. 使用支持图片接口的 OpenAI 连接。Codex browser 或 device code 登录可用，单纯的 token sharing 不满足这个插件的图片授权要求。重新加载后用 `opencode plugin list` 检查 `gpt-image-opencode`。
4. 原生 GIF、拼图切帧和静图转换无需 Python。若要补帧，在独立环境安装 [光流依赖](python/README.md)，再在 options 中指定解释器绝对路径 `pythonPath`。配置文件只写路径，不写凭据。

```json
{
  "plugins": [
    {
      "package": "./installed/gpt-image-opencode/dist",
      "options": { "concurrency": 3, "maxRedraws": 0, "timeoutMs": 300000 }
    }
  ]
}
```

## 五个工具

| 想做的事             | 工具                | 示例                                                                     |
| -------------------- | ------------------- | ------------------------------------------------------------------------ |
| 画图、修图、看图核对 | `gpt_imagegen`      | 画一只折纸鹤，透明底，交付 1920×1080 PNG，检查有没有真正透明的像素。     |
| 本地转换             | `gpt_image_convert` | 把这两张图导成 320×180 透明 WebP，保留完整主体，每张最多 80 KB。         |
| 批量生图与修订       | `gpt_image_batch`   | 做一套节气图。先试画第一张，再并发画其余的。只改春分的颜色，保留第一版。 |
| 原生 GIF 与本地动图  | `gpt_imagegen_gif`  | 让纸船循环起伏。保留原生 GIF，再用光流补到每秒 60 帧，导出动态 WebP。    |
| 复查现有文件         | `gpt_image_review`  | 比较两个版本的颜色、透明边缘和人物细节，再检查 GIF 有没有缺帧。          |

## 让 GPT 连续编辑同一个角色

先说“用这张照片做一张纸雕风格的封面，保留衣服和脸型”，再说“沿用上一版，只换成雨天”。单张图用 `images` 提供参考图，`referenceRoles` 逐张标记用途。批量任务可在 JSON 清单中用 `presets` 保存角色、产品和场景参考，按名称选择。单项设置优先于预设和批次默认值。插件不会扫描相册或在本机识别人脸。

```json
{
  "defaults": { "aspectRatio": "1:1", "style": "纸雕", "palette": ["湖蓝", "米白"] },
  "presets": { "小舟": { "images": ["boat.png"], "referenceRoles": ["保留船身和字样"] } },
  "jobs": [
    { "id": "rain", "preset": "小舟", "prompt": "换成雨天", "out": "rain.png" },
    { "id": "snow", "preset": "小舟", "prompt": "换成雪天", "out": "snow.png" }
  ]
}
```

清单保存为 `weather.json` 后，用 `{"batch":"weather","manifest":"weather.json","maxCalls":0}` 预检，改为 1 试画一张。用 `{"batch":"weather","action":"resume","maxCalls":1}` 继续。清单含原始文字和图片路径，请放在私有目录。

### 检查和试画

- **先查能力。** 让 OpenCode 调用 `gpt_image_review`，传 `{"mode":"health"}` 检查版本、组件校验值、磁盘和排队情况。加 `checkLogin: true` 可检查宿主有无适用的登录凭据。`{"mode":"capabilities"}` 列出插件参数范围、当前项目在该通道拿到的原图和服务器标签。这两项不发起生图，工具列表以宿主能提供的为限。
- **先试构图。** 下方的 `probe` 请求消耗一次生图额度，必须设置 `maxCalls: 1`。结果以原图实际尺寸和透明像素为准。
- **先看样图再批量。** 严格原生请求会按能力组合先试一张，失败的组暂停，恢复时仍然生效。`autoReview: true` 让当前 Agent 复核样图，`action: "review"` 查询待办。按任务 ID 和版本给出接受或修改决定。`maxCorrections` 限制单项修正次数，`maxTotalRequests` 限制累计生成次数，原图保留。详见[批量示例](docs/batch-roadmap.md)。

```json
{
  "mode": "probe",
  "probe": { "format": "png", "aspectRatio": "16:9" },
  "maxCalls": 1,
  "out": "landscape.png"
}
```

- **改中文海报。** 用 `images` 和 `referenceRoles` 指明主体、产品、版式，`preserve` 列出要保留的元素，`changes` 列出要改的地方，`text` 写逐字文案。编辑默认沿用首张原图的透明背景。用支持识图的 Agent 对照原图复核小字和标识。
- **指明位置。** `mask` 可以传同尺寸 PNG，透明区域代表要改的位置。`markup` 可传标注图，两者选一个。默认给 GPT 多发一张定位参考图，占用五张参考图中的一个位置。`guideMode: "native"` 只发实验字段，实测可能改错位置。两种路径都需要复核。
- **连续修改。** 显式用 `keepEditContext: true` 后，若宿主拿到可用状态，下轮用 `continueFrom` 填上次回执 ID，`images` 第一张传未转换的原始 PNG。只在同项目、同一个订阅连接下短期留在内存，过期后可以明确改为仅用图片继续。收到成功响应仍不足以证明后台使用了该状态。
- **原生动图。** `motion` 描述运动、镜头和循环，透明动图用 `background: "transparent"`。`editGif` 取原动画首、中、尾共两到三张静态参考图，交给 GPT 重新生成。会核验实际尺寸、帧数、时长和透明像素。`sourceGif` 仍用于本地处理。

### 长提示词

单图、原生 GIF 和批量任务中的每一张图，主提示词和各种说明合计可使用 **32000 个 Unicode 码点**，含字段标签和分隔符。527 字的风格描述可以原样使用。风格和人物各建议 8000 字，单条配色建议 1000 字，单条排除要求建议 2000 字，每张参考图的用途建议 4000 字。某一项超过建议值时可以使用其他项剩余的空间。配色和排除要求各最多 64 条。

总量超限会在提交前报告字段占用及需要减少的字符数。自动追加的构图说明放不下时，订阅请求会保留用户完整的创作要求，省略这句说明。额外重画要求放不下时跳过重画。文字核对清单 `checkText` 和验收清单 `criteria` 各允许 64 条，每份清单合计最多 8192 个字符。

## 格式、分辨率和透明度

```json
{
  "prompt": "One emerald origami crane with gold accents, isolated on a clear background",
  "out": "crane.png",
  "aspectRatio": "16:9",
  "output_format": "png",
  "resolution": "1920x1080",
  "alpha": true,
  "fit": "contain"
}
```

`aspectRatio` 控制静图构图提示，支持 `auto`、`1:1`、`16:9`、`9:16`、`4:3`、`3:4`、`3:2`、`2:3` 和 `21:9` 等自定义宽高比。省略时可从交付尺寸推断画幅。显式填写 `auto` 可让 GPT 自行构图。用 `resolution` 指定本地导出尺寸，原始 PNG 单独保留。

- `output_format` 选 png、jpeg 或 webp，扩展名须匹配。省略格式时按扩展名推断。可加 `maxBytes` 和 `export_quality`，后者控制本地 JPEG、WebP 的质量或 PNG 的无损压缩力度。
- `fit` 可选 contain 补边、cover 居中裁切、stretch 拉伸。透明图用 `alpha: true` 或 `background: "transparent"`。工具分别检查通道与透明像素，只有补边透明时也会告警。JPEG 无透明通道。
- `images` 最多五张静图，每张上限 12 MiB，总量上限 24 MiB。支持 PNG、JPEG、WebP。
- 订阅服务决定模型、画质和原图尺寸。原生 GIF 可以要求帧数和时长，实际画幅由服务端决定。
- OpenCode 2 视觉模型可接收最长边 256 像素的缩略图。明确允许时用 `review: true` 同时对比前两张参考图。用 `checkText` 给出要核对的文字。小字应查看原件。视觉判断由 Agent 完成。V1 和已知纯文本模型仅接收文字。设 `preview: false` 可禁止缩略图进入当前对话模型。
- `gpt_image_convert` 需要 `inputs`、`outDir`、`format`，每次最多 16 张。支持 `size` 或 `preset`、`quality`、`fit`、`background` 和 `maxBytes`。重编码时清除源文件元数据。

### 原生参数与验收

- `requireNative: true` 要求先验收原图，静图宽高比允许 1% 的舍入误差。未满足要求时保留原件，停止转换和重画。本地导出 4K 会标记为转换。
- 兼容旧清单和历史记录。旧版非严格任务中无效的模型、质量、复杂度和原生尺寸参数会被省略并提示。严格任务可复用已达标的历史原件，需要新提交时会暂停，避免静默降级或浪费额度。显式设置的兼容代理保留旧选项。
- 参考图抠图用 `cutout: "subject"`，要保留接触阴影可选 `"shadow"`。边缘和毛发由 GPT 处理。`trim: true` 另存去掉全透明边缘的版本。`gpt_image_convert` 的 `centerAlpha` 可在原画布居中，两者互斥。
- 用 `gpt_image_review` 的 `inputs` 并排看最多 16 张图，可指定 `out` 保存对照图。`mode: "gif"` 检查单个 GIF，`mode: "grid"` 检查单张网格。相似图、空白、疑似裁边、残色、重复帧、跳帧和循环接缝只作提醒。用 `criteria` 提醒当前视觉 Agent 对照人物、产品标识或字幕，不能保证识别正确。

## 原生 GIF 和高帧率

```json
{
  "prompt": "Loop a small paper boat rocking on calm water. Stationary camera.",
  "out": "boat.gif",
  "frame_count": 10,
  "frame_duration_ms": 100
}
```

有 `prompt` 时请求服务端原生 GIF，可用 `images` 指定静态参考图。2–16 帧，每帧 20–2000 毫秒，默认 9 帧和 200 毫秒。原始字节经完整解码校验后保存。原生能力取决于账号和入口。遇到拒绝不会自动改走其他渠道。参见 [OpenAI 图片文档](https://developers.openai.com/api/docs/guides/image-generation#generate-animated-gif-output)。

对刚才的 GIF 进行第二次本地处理，10 个原始画面加 50 个光流估算画面，共 1 秒。

```json
{ "sourceGif": "boat.gif", "out": "smooth.webp", "interpolate": 6, "fps": 60, "width": 512 }
```

- `sheet` 加 `cols`、`rows` 处理网格图，也可传 `inputs` 静图序列。兼容 `frame_ms`、`frames`、`width`、`inset`、`key` 和 `tolerance`。默认使用 Rust，`engine: "python"` 可切换兼容实现。
- `sourceGif` 或 `interpolate` 需要 Python。光流补帧倍率 2–8，最多 240 帧。补帧可能在遮挡处产生重影，请检查边缘和首尾衔接。
- 本地 `fps` 支持 1–60。60 fps 的 WebP 使用 17/16/17 毫秒帧间隔。GIF 只能用百分之一秒计时，名义 60 fps 采用 20/10/20 毫秒。部分播放器会延长 10 毫秒帧。建议流畅播放用 WebP，兼容 GIF 选 50 fps 或更低。工具回报编码时序，无法保证屏幕实播帧率。

- `autoGrid: true` 代替行列参数，可识别有分隔的网格。识别不可靠时须指定行列。`centerAlpha: true` 按可见范围居中各帧，刻意移动的主体不适用。`once: true` 播放一次，与 `loop` 互斥。
- 本地可选 `format` 为 gif、webp、apng、sheet（PNG）或 sequence（新的 PNG 序列目录及时间表）。Python 可选择 `playback` 为 reverse 或 pingpong、`speed`、`stabilize`、`maxBytes`。已有 GIF 指定 fps 时默认保留时长，`preserveDuration: false` 可改为直接重定时。
- 只有显式请求 MP4 或 WebM 时才使用已配置的 Python 和 `ffmpegPath` 指向的 FFmpeg。插件不下载模型，不需要 GPU，不自动插帧。

- 网格行列各不超过 240，总格数不超过 256，选取 2 至 240 帧。帧序和时长支持前导零、空格及中英文逗号。相同尺寸静图可直接交给 Python 缩放和补帧。

## 并发、隐私与恢复

内联任务最多 100 项，外部 JSON 清单最多 10000 项，每段最多 100 项。默认 `balanced` 根据内存选择 1–3 并发，`profile` 还可设 `eco` 单并发并默认关闭预览、`performance` 八并发或 `adaptive` 根据内存设置最多 32 并发，显式配置 `concurrency` 优先。配置上限可设为 1–32，低配置机器建议 1–3。实际速度受服务端和本机内存限制。用 `budget` 限制清单累计请求，`maxCalls` 限制本轮，`status`、`pause`、`resume`、`cancel` 管理进度。`overview` 生成分页总览，`localOnly` 只使用已有图。首次请求先试一张。用 `maxCalls: 0` 预检，用 `history` 查询，`restore` 导出历史版本。历史依赖保留的文件。已知生成结果可用 `reconcile` 核对。详见 [批量示例](docs/batch-roadmap.md)。

同一台机器上，共用状态目录的会话会按通道排队并共享限流。默认在 `~/.local/state/gpt-image-opencode/requests.sqlite` 记录技术回执。可用 `batchStateDir` 指定私有本地目录，不同账号建议分开。收到的图片在保存期间临时保留，保存成功即清除这份数据，失败则留作恢复。用 `gpt_image_review` 的 `mode: "history"` 查记录，对可恢复原图传 `{"mode":"recover","receiptId":"回执 ID","out":"restored.png"}`，无需重新生图。结果未知时先检查文件。`deduplicate: true` 可拦截同一项目内正在执行的相同请求。

生成、编辑和重画会消耗当前通道额度。单图的 `redraws` 和配置的 `maxRedraws` 默认都是零，取较小值，最多两次。超时、连接中断、损坏响应、限流时不自动重发。并发同名保存按 -v2 至 -v999 分版。外部目录访问遵守宿主权限。

可选 `baseURL` 代理必须实现兼容的图片路由。它会收到提示词和参考图，插件不会向其发送 ChatGPT 登录凭据。只安装可信发布包。使用 `enginePath` 或 `GPT_IMAGE_BIN` 可指定绝对路径。配置 `convert: false` 可停用单独的转换工具。

Independent MIT fork of [Yuji Hatakeyama's opencode-gpt-imagegen](https://github.com/yuji-hatakeyama/opencode-gpt-imagegen). See [NOTICE.md](NOTICE.md).
