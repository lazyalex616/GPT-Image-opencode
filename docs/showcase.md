# Moon Post Office · 月球邮局

![A rabbit post carrier crossing the night sky](showcase/cover.png)

One brief, three originals and a pause for review. All three images came from the ChatGPT subscription through the Hub CLI. No API key was used. The original files linked here have not been resized or interpolated.

| [Transparent sticker](showcase/sticker.png)                                         | [Native looping GIF](showcase/wave.gif)                                       |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| <img src="showcase/sticker.png" width="320" alt="The courier flying a paper plane"> | <img src="showcase/wave.gif" width="320" alt="The courier waves an envelope"> |
| 1254 × 1254 PNG with transparent pixels                                             | 440 × 440 GIF, six frames at 150 ms each, infinite loop                       |

## What happened when we resumed

1. We asked for a paper rabbit courier, brass goggles, an orange flight suit and a teal satchel. The shared brief went into three jobs with two workers and a review after two results.
2. The first run produced a poster and a transparent sticker. The poster reads 月球邮局. We asked the verifier to check for 3840 × 2160 and a specific model. The original was **1672 × 941**, and the provider did not name an image model. Hub preserved the picture, flagged both checks and stopped for review.
3. We accepted those two originals for this demonstration and resumed the same batch. Only the animated sticker ran. The hashes of the first two files stayed the same. After review, the journal recorded **three completed images, three submissions, zero paid attempts**.

To reproduce the workflow with your own prompt, follow the [batch example](hub-batches.md). Use a new ID and your own output directory. The same prompt can produce different images.

## Windows manager

Choose your agents, sign in once through Codex and close the manager. Ask the agent to create images in your project. The screenshots show the 1.0.0 manager with simulated accounts, counters, clients and tasks. In 1.0.2, scans start with no selection and the deployment list excludes Codex and ChatGPT.

| Overview                           | Agent discovery                            |
| ---------------------------------- | ------------------------------------------ |
| ![Overview](showcase/home.png)     | ![Agent discovery](showcase/installed.png) |
| **Route and cost controls**        | **Queue and review**                       |
| ![Defaults](showcase/defaults.png) | ![Activity](showcase/tasks.png)            |

[Get GPT-Image Hub](https://github.com/lazyalex616/GPT-Image-opencode/releases/tag/v1.0.2) · [CLI guide](../hub/README.md) · [OpenCode plugin](../README.md)

## 中文说明

这组图通过 ChatGPT 订阅实测。第一轮并发生成海报和透明贴纸。海报上的四个字准确，原图为 1672 × 941，未达到 4K，服务也未返回具体图片模型。人工接受原图后，续跑只生成了最后一张透明动图。三次提交，三张原图，付费调用为零。上图是 1.0.0 管理器的离线演示。1.0.2 扫描后默认不勾选任何客户端，部署列表也已排除 Codex 和 ChatGPT。
