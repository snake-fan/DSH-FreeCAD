# 复杂模型与长对话预览

更新日期：2026-12-02。开发版本：`0.5.0`。这轮落实 R36，优化当前预览的数据加载、渲染和资源生命周期；保持 R35 的同一工作模型，以及历史快照和几何引用的版本身份。

## 实现

- 每个插件实例共享一个 `PreviewCache`，使用 `sessionId + versionId` 为键。同版本并发请求合并，返回的数据只校验一次；取消一张卡的加载不影响其他订阅者，全部取消后终止请求并忽略迟到结果。
- 已完成的数据按 LRU 保留，默认最多 12 条、64 MiB **估算解析数据**、60 秒闲置过期。超大条目只共享当前请求，不纳入保留缓存。失败不会被缓存，插件销毁清理所有条目和请求。这不是浏览器总内存上限；可见场景与 GPU 资源单独计量。
- 模型进入可见区域后才加载并建立 WebGL；离屏或页面隐藏时取消该卡的加载、释放场景及渲染器，保持占位高度和少量相机／选择模式状态。同版本重新进入时恢复视角，新版本重新适合视图。
- 相机、选择或尺寸变化才触发渲染；轨道控制的阻尼收敛后停止请求帧。普通工作状态轮询不触发无变化的选择重绘。
- 每个 CAD 面只建立实际使用的局部顶点、索引和法线。旧实现共享对象顶点，但每个面分别分配整个对象大小的法线；现在消除这部分冗余，原始面 ID、边 ID 和装配实例身份不变。
- 加载失败可在原卡重试；WebGL 中断释放资源并提供重建入口；读取工作状态失败时明确显示“上次读取的版本”，可重新检查。不增加输入区汇总面板。

## 基准方法

`pnpm test:preview-benchmark` 使用真实 FreeCAD 创建三个样例：4 孔参数底板、36 孔参数底板、16 实例／576 孔原生固定装配。每个工作进程在任务前后确认 Qt offscreen 且主窗口不可见，使用隔离文件和配置。记录建模、保存重开和发布总时间，以及文件读取、JSON 解析和结构校验各 5 次样本。

浏览器使用这些真实网格，不用 JavaScript 重复拼装假大模型。`tests/browser/preview-benchmark.spec.ts` 记录首次提交绘制、5 次成功选面的响应、无共享／有共享的 4 并发请求、30 张卡快速往返滚动和右栏，以及卸载后的资源计数。计时环境是 headless Chrome + SwiftShader；首次绘制包含着色器冷启动，选面响应包含两帧等待，不能直接解释为真实 Desktop 的交互延迟。

`previousRendererAttributeBytes` 是对旧算法顶点／法线／索引／边数组的计算值；新 `activeGeometryBytes` 是实际创建的 typed arrays 字节计数。两者都不是 GPU 驱动或整机内存。CDP 提供强制 GC 后的 V8 堆数据，也不等于总进程内存。测试没有制定用户未确认的性能达标阈值。

## 本轮测量结果

机器为 Apple M4、16 GiB、macOS arm64，FreeCAD 1.1.4，Node 26.11.1；浏览器为 Chrome 158.0.8127.89，使用 SwiftShader。以下 MB 均为十进制，选面为 5 次成功样本的中位数，含两帧调度：

| 真实样例 | 三角形 | JSON | 旧算法数组计算值 | 新数组实际计数 | 选面中位数 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 4 孔参数底板 | 2,044 | 0.11 MB | 0.283 MB | 0.063 MB | 26.6 ms |
| 36 孔参数底板 | 18,300 | 1.01 MB | 9.495 MB | 0.556 MB | 26.1 ms |
| 16 实例原生装配 / 576 孔 | 292,800 | 16.33 MB | 151.922 MB | 8.904 MB | 62.3 ms |

三档在观察区间的静止渲染新增帧均为 0。相同 loader 的 4 个并发调用由 4 次网络请求变为 1 次；这是请求共享的局部对照，不代表完整应用提升倍数。30 张模型卡的 9 段往返滚动及右栏只下载一次，滚动峰值为 3 个活动 viewer；卸载后活动 viewer、几何、材质和数组计数均归零。缓存清理后 V8 堆下降，未把剩余框架堆错误描述成模型泄漏或零内存。

首次提交绘制在独立冷启动及全量回归中变化明显，原始报告保留各次测量，不将单次首绘值作性能保证。相同机器的连续原生链路中，保存至验证后的预览可读约 1.74 秒、Agent 修改至同文件同步约 1.98 秒；该测量使用立即扫描，未包含正式轮询等待及 Desktop 绘制。

## 连续使用验证

`pnpm test:working-model` 在原有保存同步、冲突选择、离线恢复和 Save As 后，继续执行 FCStd 导出、新会话回导、准确孔面引用修改、旧引用拒绝及服务重开。检查附件字节不变、新旧会话独立、当前工作文件与几何一致。它通过测试连接控制真正的 FreeCAD 保存事件，全程后台；不冒充人工点击或自然语言 Agent 验收。

`scripts/history-ui.mjs`、`scripts/parts-ui.mjs` 和 `tests/dsh-plugin/selection-ui.mjs` 通过官方安装器在隔离 DSH profile 中测试真实宿主。模型卡即使离屏仍保留历史入口，测试滚动到预览区域再验证画布；在同一加载周期内检查聊天卡与放大预览共享版本请求。

## 重现

```sh
pnpm test:preview-benchmark
pnpm exec tsdown --config tests/browser/tsdown.config.ts
pnpm exec playwright test -c tests/browser/playwright.config.ts tests/browser/preview-benchmark.spec.ts tests/browser/preview-lifecycle.spec.ts
pnpm test:working-model
```

报告位置：`.test-output/preview-benchmark-latest.json`、`.test-output/preview-performance/*.json`、`.test-output/working-model-integration-latest.json`。报告保存机器、模型规模、实际样本与测试范围；本机数据不能外推为其他系统或任意大型装配支持。

## 后续边界

当前传输仍为 JSON，并非分块二进制或渐进网格；极大单项的首次解析与几何建立仍可能阻塞主线程。缓存上限不限制活跃场景的总内存，也不构成任意文件兼容承诺。未来按实测瓶颈推进传输／解析、更多实例优化及模型规模上限；用户真实 Desktop 完整操作、Windows/Linux 与硬件 GPU 仍需分别验收。
