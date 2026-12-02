# hook-render-watermark-for-new-river-side.cc
hook新版清水河畔水印生成，替换字符串,
注意不是官方老清水河畔，原版见：https://github.com/WhyPilotXia/Crack-SVG-watermark-for-bbs.uestc.edu.cn
新版河畔水印原来中间是域名，现改成了用户ID且为数值型，已适配更新
效果图

<img width="305" height="353" alt="image" src="https://github.com/user-attachments/assets/f95d9734-2448-4ae8-884f-e3c84c0998d8" />

## 避免上传压缩

站点上传图片时会触发前端压缩（Squoosh WASM，按 `encode_quality` 等站点设置重编码），且实测服务端会对超过约 1MB 的上传原图做二次强制压缩（尺寸减半 + 低质量重编码）。本脚本在此基础上提供压缩控制，默认为“最优大小”模式：

- 双层接管：一层锁定 Discourse 站点设置（`site-settings` getter 锁定）；一层拦截压缩 Worker 的 `postMessage`，即使站点改了设置名，只要“向 Worker 发 convert 消息”结构不变仍能接管
- 阈值直传：原图 ≤ 阈值（默认 999KB）时伪造 `skipped` 回执，原图直传，前后端都不碰

 <img width="197" height="320" alt="image" src="https://github.com/user-attachments/assets/ed48d15d-2699-4a54-9888-2d89cf1f5e86" />

- 二分逼近：原图 > 阈值时本地 canvas 压缩，先用 q=40 探测图建立“质量→字节数”比例模型反推初始质量，再二分搜索（精度 0.02，一般 3-5 次编码）找到恰好小于阈值的最高 JPEG 质量；极端情况按面积比例缩尺寸兜底，保证必定压进阈值

 <img width="220" height="385" alt="image" src="https://github.com/user-attachments/assets/481d033e-24ed-48a5-a42d-d4372d570f42" />

- 结果回注：压缩结果按 Squoosh worker 的成功回执协议（`{type:'file', file, fileName, fileId, outputType}`）送回站点上传流，主线程照常上传；另保留文件选择阶段的 canvas 兜底路径
- 可选模式：菜单打开配置面板，可切换“最优大小 / 自定义质量（encode_quality + resize_target）”，阈值、缩放宽度均可调
<img width="530" height="438" alt="image" src="https://github.com/user-attachments/assets/533042a9-25a1-4405-a871-c0d3b5f5a6f8" />
