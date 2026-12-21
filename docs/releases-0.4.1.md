# GPT-Image-opencode 0.4.1

本次合并 0.4.0 批量生图与 0.4.1 动图功能。

- 原生 GIF 支持文字生成和静态参考图编辑。服务端返回成品后逐帧解码，检查画面变化和时长。
- Rust 支持精灵图、静图序列、GIF、动态 WebP。可选 Python 兼容实现支持光流补帧。最高目标 60 fps，建议使用 WebP。部分 GIF 播放器会减速。
- 支持精确分辨率、透明 PNG、JPEG、WebP、文件体积上限和本地转换。明确区分原图、导出尺寸和服务端模型标识。订阅接口无法承诺锁定 Image 2.6。
- 批量生图一次最多 100 项，支持并发、断点复用、历史版本、分支编辑与恢复。未知结果不自动重发。

下载对应平台的压缩包，核对 SHA256SUMS，更换 OpenCode 配置里的插件目录。如果之前已有独立 GIF 工具，请停用同名注册。光流功能需按 [说明](https://github.com/lazyalex616/GPT-Image-opencode/blob/v0.4.1/python/README.md) 配置独立 Python 环境。
