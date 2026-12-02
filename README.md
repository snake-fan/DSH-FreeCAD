# DSH-FreeCAD

面向 DeepSeek Harness 的 FreeCAD 建模插件。通过对话和模型引用完成零件、装配与工程图工作，在会话中直接预览，并可在右侧面板放大查看。

当前提供 `0.5.0` 开发版本，优先通过 DSH Desktop 官方插件管理器安装。支持参数化支架、矩形／圆形草图与拉伸／切除组合建模、追加特征及原生圆角／倒角、模型附件导入、数值参数修改、实体圆柱切除、位移和网格缩放，原生固定/旋转关节装配、绑定固定源版本的 TechDraw 三视图与尺寸标注，以及聊天/右栏三维预览和二维图纸、按固定版本导出、人工保存同步和恢复。自动任务在后台执行；明确人工接手才打开 FreeCAD 窗口。完整首版范围仍按 PRD 分阶段推进。

版本号不随技术阶段跳升；同版构建通过安装包内容哈希区分。达到 [真实可用的发布标准](docs/release-policy.md) 后才发布 1.0。

## 桌面端安装与试用

在 DSH Desktop 打开 **插件 → 添加插件**，输入 `pnpm pack:dev` 输出的 `.tgz` 绝对路径，点击 **安装 → 立即启用**。本包声明兼容 DSH `0.2.2-rc.1` 和 `0.2.2-rc.5`；使用官方兼容性检查，不需要配置 MCP 或修改应用文件。缺少 FreeCAD 时，第一次建模会自动下载并校验受管版本。

创建新对话后发送：

> 请调用 freecad_create_bracket 创建宽 40 mm、深 30 mm、高 30 mm、厚 4 mm、孔径 5 mm 的 L 形支架，并展示模型。

完整安装、启用、试用与卸载步骤见 [桌面端官方安装指南](docs/desktop-install.md)。安装与运行验证的具体范围见 [开发状态](docs/development-status.md)。

模型统一从对话历史查找，输入框上方没有 FreeCAD 汇总面板。普通模型卡与放大预览跟随同一个当前工作文件；在 FreeCAD 保存后原卡自动更新，Agent 正常修改也同步到已打开的编辑器。同模型重复点击编辑复用原窗口。冲突时在原卡内选一个结果，等待文件与编辑器同步后完成；有未保存手动修改时会提示先保存或明确放弃。此消息的历史快照从卡内明确入口查看，旧引用仍绑定原版本。关闭 DSH 不会关闭已交接的编辑窗口，重开后继续同步离线保存。

复杂模型预览已加入同版本请求共享、有界缓存、离屏延迟加载与资源释放，静止模型停止持续渲染；WebGL 中断可在卡内重试。真实样例规模和测量边界见 [预览性能](docs/preview-performance.md)。

## 项目文档

- [产品需求文档](docs/prd.md)：已确认需求、设计默认值与验收方案。
- [架构文档](docs/architecture.md)：接入证据、模块职责、版本与任务流程，以及技术验证计划。
- [分阶段技术路线](docs/technical-roadmap.md)：具体技术选型、八个实施阶段、依赖顺序和完成标准。
- [开发状态与验证](docs/development-status.md)：已经实现、实际验证和仍待完成的能力。
- [桌面端官方安装指南](docs/desktop-install.md)：通过 Desktop 自带插件管理器安装、启用与试用。
- [桌面端验收记录](docs/desktop-acceptance.md)：真实 Agent 建模、聊天预览、放大预览及选孔引用修改的实测结果。
- [0.5 参数化零件](docs/parametric-parts.md)：底板、带盖外壳、参数联动、连续添加特征与按边圆角／倒角。
- [0.5 原生装配](docs/assembly.md)：零件实例、关节、引用修改与依赖恢复的范围。
- [0.5 工程图](docs/drawings.md)：原生三视图、真实尺寸、固定来源版本、SVG 与 FCStd 导出。
- [版本与发布标准](docs/release-policy.md)：0.5 构建管理与 1.0 的真实验收门槛。
- [附件导入与导出](docs/model-files.md)：文件格式、实际编辑能力、下载和验证边界。
- [阶段 4 验证记录](docs/stage4-validation.md)：人工保存、并发版本、恢复和取消的历史验证与范围。
- [对话历史中的模型](docs/history-preview.md)：dev.4 移除工作记录面板后的模型查找、保存同步和冲突入口。
- [Web 开发环境验证](docs/dev-run.md)：隔离开发环境及 DSH Web 预览验证步骤。

## 本地开发

需要 Node.js >=24.9 和 pnpm 10。安装依赖后执行：

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm test:python
pnpm build
```

`pnpm setup:freecad` 下载并校验官方 FreeCAD 1.1.4，在 `.dsh-freecad/runtime` 内部署独立受管版本。创建模型时若找不到现有 FreeCAD，后端也会调用安装器；macOS arm64 安装已实测，其他平台安装分支尚待实机验证。已有安装可通过 `DSH_FREECAD_EXECUTABLE` 或插件 `executable` 配置指定。

```sh
pnpm setup:freecad
pnpm test:integration
pnpm test:stage5
pnpm test:stage6
pnpm test:stage7
pnpm test:parts
pnpm exec tsdown --config tests/browser/tsdown.config.ts
pnpm exec playwright test -c tests/browser/playwright.config.ts
pnpm pack:dev
```

集成测试调用后台 FreeCAD，创建 5 mm 孔支架、改为 8 mm、从旧版另做 6 mm，核对保存重开、几何和历史文件。浏览器测试读取该真实模型，使用系统 Chrome 验证 WebGL 拾取。生成文件位于 `.test-output/`，安装包和模型数据均已排除版本控制。

人工编辑测试会打开窗口，仅在方便时显式运行 `pnpm test:stage4`；自动回归使用 `pnpm exec tsx scripts/stage5-integration.ts --no-manual`，不会进入人工编辑阶段。

## 当前工具与边界

- `freecad_files`：列出当前对话中用户附加或通过 `@路径` 引用的文件。
- `freecad_formats`：检查本机实际可用的格式能力。
- `freecad_import_model`：保存原始附件快照、导入为独立模型并预览。
- `freecad_create_part`：组合命名尺寸、矩形／圆形草图与原生拉伸／切除，创建可编辑的单体或多实体零件。
- `freecad_edit_model`：按适用性修改参数、追加草图特征、圆角／倒角、位移、实体切孔或网格缩放。
- `freecad_export_model`：导出指定版本，亦可在模型卡点击「导出」下载。
- `freecad_create_assembly`：从当前会话的固定零件版本创建自包含原生装配，支持固定和旋转关节。
- `freecad_edit_assembly`：携带准确实例引用调整关节偏移，重新求解并发布新版本。
- `freecad_create_drawing`：从指定实体或本插件装配版本生成 A4 三视图及可验证的实际尺寸。
- `freecad_inspect_drawing`：检查图纸来源、视图、尺寸和下载文件，或列出当前会话图纸。
- `freecad_status`：查询本机环境。
- `freecad_create_bracket`：创建带可编辑参数的 L 支架。
- `freecad_change_hole`：从精确版本修改安装孔孔径，可携带孔内壁引用。
- `freecad_inspect`：读取指定版本的检查结果或列出当前会话版本。
- `freecad_open_editor`：打开指定版本的独立人工编辑窗口，保存后自动同步。
- `freecad_list_versions`：查询人工保存、当前版本、历史分支和冲突结果。
- `freecad_jobs`：查询任务与人工编辑窗口状态。
- `freecad_cancel_job`：取消当前会话的 Agent 或保存校验任务，不关闭人工窗口。

导入使用原生工程、实体/曲面、网格各自已有的能力，不重建缺失的参数历史。文件上限 128 MiB，支持本插件创建的自包含原生装配；任意第三方链接装配、外部依赖与嵌套装配暂不支持。工程图当前支持固定 A4 横向第三角三视图和外形／可匹配圆形直径标注；多页、剖视、公差和自动排版尚未实现，见 [工程图范围](docs/drawings.md)。通用任意 Python 建模仍待开发。只有原有支架操作启用最多两轮重算/重建修复；一般导入与编辑失败时报告检查结果，保留原件。后台任务不显示桌面窗口，后台平台不可用时报告错误，不自动弹窗；人工窗口由用户自行关闭。

几何选择与原生草稿引用联动：普通点击替换、Shift 加选、Ctrl 减选、点击空白清空。通过官方 Slot/草稿快照与输入接口定位引用，保留正文、其他来源引用、引文、命令及附件；草稿变化或提交锁定时拒绝旧操作。实现与适配限制见 [原生引用适配](packages/client/HOST-REFERENCE-API.md)。

首版目标覆盖 macOS、Windows、Linux，以及 DSH Web UI 和桌面客户端；DSH 与 FreeCAD 同机运行。
