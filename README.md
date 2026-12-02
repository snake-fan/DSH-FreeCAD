# DSH-FreeCAD

面向 DeepSeek Harness 的 FreeCAD 建模插件。通过对话和模型引用完成零件、装配与工程图工作，在会话中直接预览，并可在右侧面板放大查看。

当前已开始实现，提供 `0.1.0-dev.1` 开发原型：DSH 工具、FreeCAD GUI 桥接、参数化支架、按版本修改孔径，以及聊天/右栏三维预览。完整首版范围仍按 PRD 分阶段推进。

- [产品需求文档](docs/prd.md)：已确认需求、设计默认值与验收方案。
- [架构文档](docs/architecture.md)：接入证据、模块职责、版本与任务流程，以及技术验证计划。
- [分阶段技术路线](docs/technical-roadmap.md)：具体技术选型、八个实施阶段、依赖顺序和完成标准。
- [开发状态与验证](docs/development-status.md)：已经实现、实际验证和仍待完成的能力。
- [安装到 DSH 与试用](docs/dev-run.md)：隔离开发环境、插件打包安装及实际 DSH Web 预览验证步骤。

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
pnpm exec tsdown --config tests/browser/tsdown.config.ts
pnpm exec playwright test -c tests/browser/playwright.config.ts
pnpm pack:dev
```

集成测试实际启动 FreeCAD GUI，创建 5 mm 孔支架、改为 8 mm、从旧版另做 6 mm，核对保存重开、几何和历史文件。浏览器测试读取该真实模型，使用系统 Chrome 验证 WebGL 拾取。生成文件位于 `.test-output/`，安装包和模型数据均已排除版本控制。

## 当前工具与边界

- `freecad_status`：查询本机环境。
- `freecad_create_bracket`：创建带可编辑参数的 L 支架。
- `freecad_change_hole`：从精确版本修改安装孔孔径，可携带孔内壁引用。
- `freecad_inspect`：读取指定版本的检查结果或列出当前会话版本。

当前建模操作限于上述支架；通用建模、附件导入/导出、人工保存同步、装配和工程图尚未实现。任务窗口可见，任务验证结束后会关闭；可复制生成的 FCStd 文件另行手动编辑，保留原版本文件不变，但人工接手与自动同步尚未接通。

原生引用插入已接入。DSH 当前公开接口缺少按引用身份删除的方法，因此需要移除旧引用的 Ctrl 减选、空白清空或替换选择会明确提示先在输入框删除卡片，高亮与实际待发引用保持一致。完整交互仍待 [宿主引用接口补齐](packages/client/HOST-REFERENCE-API.md)。独立三维组件的这些手势已通过浏览器测试，不能将其等同于 DSH 草稿联动已全部完成。

首版目标覆盖 macOS、Windows、Linux，以及 DSH Web UI 和桌面客户端；DSH 与 FreeCAD 同机运行。
