# VSR Image Upscale

一个 Windows 桌面小工具：用 RTX 显卡的 **RTX Video Super Resolution**（神经网络）放大图片，导出 PNG 或 JPG。

与系统默认的“放大”不同，VSR 是**网络超分**——它会重建纹理和边缘，而不是把像素拉伸糊掉。对 AI 生图、低清素材、老照片、游戏截图的效果尤为明显。

## 截图

> 界面预览（左侧原图，右侧 VSR 2x，中间可拖动分割线对比；按住左键临时看原图）

## 功能

- **3 个放大倍率**：X1（不放大但走一遍 VSR 当画质增强）/ X2 / X4
- **5 个质量档**（0–4）：对应 NGX 的 `QualityLevel`
- **预览 = 导出结果**：所见即所得，没有“预览快、导出慢”的双重标准
- **多参数缓存**：切换倍率/质量档不会重复跑 VSR，秒切
- **3 种导入方式**：文件选择、拖进窗口、Ctrl+V 粘贴
- **导出格式**：PNG（无损）/ JPG（默认质量 98，可调 60–100）
- **文件名后缀**：默认 `_vsr_x2`，可自定义
- **诚实对比**：原图侧用最近邻放大，不掺任何插值假细节

## 系统要求

- **操作系统**：Windows 10 / 11
- **GPU**：NVIDIA RTX 20 系及以上（含 RTX 30 / 40 / 50 系）
- **驱动**：550 版本以上
- **运行时 DLL**：需在 exe 同目录放置 `rtx_vsr_host.dll` 与 `nvngx_vsr.dll`
  （见下方说明）

## 使用

1. 从 [Releases](../../releases) 下载最新版本的 zip，解压到任意目录
2. 把 `rtx_vsr_host.dll` 和 `nvngx_vsr.dll` 放到同一目录
3. 双击 `vsr-image-upscale.exe` 启动

## 关于运行时 DLL

本工具只是 RTX VSR 的前端包装。VSR 神经网络的运行时来自 NVIDIA 的官方 NGX snippet（`nvngx_vsr.dll`）以及社区编译的宿主 wrapper（`rtx_vsr_host.dll`）。这两个文件 **不在本仓库分发**，原因有二：

1. `nvngx_vsr.dll` 来自 NVIDIA 官方 SDK，属于带限制的组件
2. 部分分发渠道对其许可证状态尚有争议

用户需要自行获取这两个 DLL（合法途径：注册 NVIDIA RTX Video SDK Developer Program）。Release zip 中仅包含可执行文件本体。

## 工作原理

```
源图 → Rust 解码 (image crate) → 升采样到目标尺寸 (Lanczos3) → rtx_vsr_host (D3D12 + NGX) → 编码 PNG/JPG → 输出
```

- **会话模型**：启动时建立一次 NGX 会话；VSR 失败自动销毁并重建
- **预览路径**：全尺寸实时推理（8K 图像按住切换为 60ms opacity 过渡，瞬时响应）
- **输出路径**：用户选定格式与质量，独立编码

## 自检

exe 支持 `--selftest` 模式，启动后不打开窗口，直接走完：

```
vsr-image-upscale.exe --selftest
```

输出 `SELFTEST_OK` 表示 GPU 链路通畅；日志写在 `vsr_run.log`。

## 致谢

- [JDui/GUI-DLSS5](https://github.com/JDui/GUI-DLSS5) —— 宿主 C++ 代码的来源（`vsr_host/rtx_vsr_host.cpp`）
- NVIDIA RTX Video SDK —— VSR 神经网络的运行时

## 许可

本仓库代码按 MIT 发布。运行时 DLL 及其相关权利归各自所有方。