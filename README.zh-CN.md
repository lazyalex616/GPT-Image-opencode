# GPT-Image-opencode

[English](README.md) · **简体中文**

用 OpenCode 已有的 ChatGPT 登录画图、基于参考图编辑、批量生成和制作动图。Rust 负责图片校验和本地导出。可选的 Python 扩展可以为已有动画补帧。

[下载](https://github.com/lazyalex616/GPT-Image-opencode/releases) · [批量与版本](docs/batch-roadmap.md) · [Rust CLI](engine/README.md) · [Python 动图](python/README.md) · [构建](CONTRIBUTING.md)

## 安装

用 npm 安装时，在 OpenCode 2 的 `plugins` 数组中添加 `gpt-image-opencode@latest`，按第 3 步登录。[npm 包](https://www.npmjs.com/package/gpt-image-opencode) 内含五个平台的程序。每台机器只保留一种加载方式。

手动安装请按以下步骤操作。

1. 从 Releases 选择 win32-x64、linux-x64、linux-arm64、darwin-x64 或 darwin-arm64，核对 SHA256SUMS 后解压到固定目录。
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
  "defaults": { "size": "1254x1254", "style": "纸雕", "palette": ["湖蓝", "米白"] },
  "presets": { "小舟": { "images": ["boat.png"], "referenceRoles": ["保留船身和字样"] } },
  "jobs": [
    { "id": "rain", "preset": "小舟", "prompt": "换成雨天", "out": "rain.png" },
    { "id": "snow", "preset": "小舟", "prompt": "换成雪天", "out": "snow.png" }
  ]
}
```

清单保存为 `weather.json` 后，用 `{"batch":"weather","manifest":"weather.json","maxCalls":0}` 预检，改为 1 试画一张。用 `{"batch":"weather","action":"resume","maxCalls":1}` 继续。清单含原始文字和图片路径，请放在私有目录。

### 0.5.1 的长提示词

单图、原生 GIF 和批量任务中的每一张图，主提示词和各种说明合计可使用 **32000 个 Unicode 码点**，含字段标签和分隔符。527 字的风格描述可以原样使用。风格和人物各建议 8000 字，单条配色建议 1000 字，单条排除要求建议 2000 字，每张参考图的用途建议 4000 字。某一项超过建议值时可以使用其他项剩余的空间。配色和排除要求各最多 64 条。

总量超限会在提交前报告字段占用及需要减少的字符数。仅当自动追加的尺寸说明放不下时，插件会保留完整创作要求，改用尺寸参数传递。额外重画要求放不下时跳过重画。文字核对清单 `checkText` 和验收清单 `criteria` 各允许 64 条，每份清单合计最多 8192 个字符。

## 格式、分辨率和透明度

```json
{
  "prompt": "One emerald origami crane with gold accents, isolated on a clear background",
  "out": "crane.png",
  "size": "1672x941",
  "output_format": "png",
  "resolution": "1920x1080",
  "alpha": true,
  "fit": "contain"
}
```

`size` 为构图提示，可选 1254x1254、1536x1024、1024x1536、1448x1086、1086x1448、1672x941、941x1672。用 `resolution` 指定准确交付尺寸。服务端决定原图尺寸和质量。转换时保留原始 PNG，单独回报实际交付路径。4K 导出可在本地完成，不能据此声称原生 4K。

- `output_format` 选 png、jpeg 或 webp，扩展名须匹配。省略格式时按扩展名推断。可加 `maxBytes` 和 `export_quality`，后者控制本地 JPEG、WebP 的质量或 PNG 的无损压缩力度。
- `fit` 可选 contain 补边、cover 居中裁切、stretch 拉伸。透明图用 `alpha: true` 或 `background: "transparent"`。工具分别检查通道与透明像素，只有补边透明时也会告警。JPEG 无透明通道。
- `images` 最多五张静图，每张上限 12 MiB，总量上限 24 MiB。支持 PNG、JPEG、WebP。
- `model` 可提交 gpt-image-2、gpt-image-2.6、gpt-image-2.6-sunburst 或 gpt-image-2.6-flare。订阅接口可能回报 gpt-image-2-codex。应区分请求值和回报值，不能由成功状态推断模型版本。
- OpenCode 2 视觉模型可接收最长边 256 像素的缩略图。明确允许时用 `review: true` 同时对比前两张参考图。用 `checkText` 给出要核对的文字。小字应查看原件。视觉判断由 Agent 完成。V1 和已知纯文本模型仅接收文字。设 `preview: false` 可禁止缩略图进入当前对话模型。
- `gpt_image_convert` 需要 `inputs`、`outDir`、`format`，每次最多 16 张。支持 `size` 或 `preset`、`quality`、`fit`、`background` 和 `maxBytes`。重编码时清除源文件元数据。

### 原生参数与验收

- `nativeSize: "3840x2160"` 和 `nativeQuality: "high"` 直接提交给订阅接口。填写 `nativeSize` 或 `resolution` 时可省略 `size`，插件将自动匹配构图比例。尺寸允许使用 x、X 或 × 和两侧空格。两边为 16 的倍数，最长边 3840，长宽比至多 3 比 1，总像素 655360 到 8294400。合法的参数不代表当前账号有相应的原生能力。
- 加 `requireNative: true` 时，任何指定的模型、画质、原图尺寸或透明要求未满足或未得到确认，都保留实际源图并停止交付转换，`nativeSatisfied` 为 false。不会再请求一次。只关心原图尺寸时不用指定模型。`resolution` 是另行转换的交付尺寸。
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

内联任务最多 100 项，外部 JSON 清单最多 10000 项，每段最多 100 项。默认并发 3，配置上限可设为 1–32，低配置机器建议 1–3。实际速度受服务端和本机内存限制。用 `budget` 限制清单累计请求，`maxCalls` 限制本轮，`status`、`pause`、`resume`、`cancel` 管理进度。`overview` 生成分页总览，`localOnly` 只使用已有图。首次请求先试一张。用 `maxCalls: 0` 预检，用 `history` 查询，`restore` 导出历史版本。历史依赖保留的文件。已知生成结果可用 `reconcile` 核对。详见 [批量示例](docs/batch-roadmap.md)。

生成、编辑和重画会消耗当前通道额度。单图的 `redraws` 和配置的 `maxRedraws` 默认都是零，取较小值，最多两次。超时、连接中断、损坏响应、限流时不自动重发。并发同名保存按 -v2 至 -v999 分版。外部目录访问遵守宿主权限。

可选 `baseURL` 代理必须实现兼容的图片路由。它会收到提示词和参考图，插件不会向其发送 ChatGPT 登录凭据。只安装可信发布包。使用 `enginePath` 或 `GPT_IMAGE_BIN` 可指定绝对路径。配置 `convert: false` 可停用单独的转换工具。

Independent MIT fork of [Yuji Hatakeyama's opencode-gpt-imagegen](https://github.com/yuji-hatakeyama/opencode-gpt-imagegen). See [NOTICE.md](NOTICE.md).
