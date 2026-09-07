# VSR 图片放大

一个 Windows 桌面小工具：用 RTX 显卡的 RTX Video Super Resolution 神经网络放大图片，重建纹理和边缘，而不是把像素拉伸糊掉。

![预览](preview.png)

## 功能

- **3 个放大倍率**：X1（不放大、纯画质增强）/ X2 / X4
- **5 个质量档**（0–4），对应 NGX 的 `QualityLevel`
- **所见即所得**：预览就是导出结果，全尺寸推理，不用代理图
- **参数缓存**：切换倍率 / 质量档不重复推理，秒切
- **诚实对比**：原图侧最近邻放大，不掺插值假细节；分屏对比（可拖分割线）+ 快速预览（按住左键看原图）
- **三种导入**：文件选择 / 拖入窗口 / Ctrl+V 粘贴
- **导出**：PNG（无损）或 JPG（质量 60–100，默认 98），文件名后缀可自定义（默认 `_vsr_x2`）

## 系统要求

- Windows 10 / 11
- NVIDIA RTX 20 系及以上显卡（GTX 不支持）
- 驱动 **531.18** 或更新

## 使用

从 [Releases](../../releases) 下载 zip，解压后双击 `vsr-image-upscale.exe` 即可。

自检：`vsr-image-upscale.exe --selftest`，输出 `SELFTEST_OK` 表示 GPU 链路正常；异常时看 `vsr_run.log`。

## 工作原理

```
源图 → Rust 解码 → Lanczos3 升采样 → rtx_vsr_host (D3D12 + NGX Feature 16) → 编码 PNG/JPG → 输出
```

NGX 会话启动时建立一次；单次推理失败自动销毁重建会话。

## 致谢与许可

- 宿主封装基于 [JDui/GUI-DLSS5](https://github.com/JDui/GUI-DLSS5) 的 `rtx_vsr_host.cpp`
- VSR 运行时（`nvngx_vsr.dll`）归 NVIDIA 所有，随包分发仅供本地研究使用，请勿商用
