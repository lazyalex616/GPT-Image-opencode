# GPT-Image-opencode 0.4.2

改进快速运动的光流补帧。固定背景上小物体跨帧移动较远时，旧版可能出现双影或主体缺失。现在先检查轮廓、颜色和透明度，再对能够可靠匹配的主体进行位置和方向校正。多人、遮挡或剧烈运动仍可能产生伪影。

保留 [0.4.1 的原生 GIF、批量生图、历史修订和静图精确导出](https://github.com/lazyalex616/GPT-Image-opencode/releases/tag/v0.4.1)。从 0.4.1 升级时无需更换光流依赖。请选择对应平台的压缩包，核对 SHA256SUMS 后更新本地插件目录。详见 [安装说明](https://github.com/lazyalex616/GPT-Image-opencode/blob/v0.4.2/README.md)。

目标 60 fps 优先使用动态 WebP。GIF 对播放器的时序处理很敏感，建议选择 50 fps 或更低。
