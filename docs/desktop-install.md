# 在 DSH 桌面端安装与试用

本文面向 `dsh-freecad 0.5.0` 开发包，目标 DSH 版本为 `0.2.2-rc.1 || 0.2.2-rc.5`。当前优先接入本机已安装的 macOS Desktop `0.2.2-rc.5`。插件通过 DSH 官方「添加插件」安装，不需要添加 MCP server，也不需要设置环境变量。

## 准备安装包

在本项目目录构建：

```sh
cd /Users/snake/Documents/DSH-FreeCAD
pnpm install
pnpm pack:dev
```

复制命令最后输出的、以 `.tgz` 结尾的完整绝对路径。文件名形式为 `dsh-freecad-0.5.0-<内容哈希>.tgz`；`<内容哈希>` 是占位符，必须使用实际输出，不能原样输入。带哈希的文件名可以避免开发包更新后仍命中旧的本地安装缓存。安装包已经包含构建产物；当前不使用 GitHub 仓库地址直接安装。

## 通过桌面端官方插件页安装

1. 打开现有 DSH Desktop，在左侧选择「插件」，点击「添加插件」。
2. 将刚才复制的 `.tgz` 完整绝对路径粘贴到安装输入框，点击「安装」。本地包仍可能需要联网获取其依赖。
3. 等待安装完成，点击「立即启用」。若直接关闭完成对话框，插件会保持已安装但未启用，可从插件详情页开启。
4. 确认「已安装插件」中出现 `dsh-freecad`，版本为 `0.5.0`。进入详情，确认组合包开关已开启，并在「包含的组件」中确认 `freecad` 开关开启、状态为「运行中」。总开关开启不代表内部组件已经启用。若 DSH 提示需要重启，完全退出应用后重新打开。

安装和启用由官方 Plugin Manager 处理，插件及启用状态归属于当前 Desktop profile。无需另开 DSH Web 服务，现有桌面端的账号与模型设置继续使用。安装成功只证明包已经安装，下面的实际建模检查用于确认运行能力。

## 第一次试用

如果安装或升级后历史模型卡完全消失，先打开「插件 → dsh-freecad → 包含的组件」。若显示「1 已停用」或 `freecad 已关闭`，打开该组件开关，确认变为「运行中」，再返回原会话。2026-12-02 已在真实 Desktop dev.4 安装中复现此状态：总开关开启而组件关闭；通过官方界面启用组件后，原 5 mm、8 mm 历史模型卡及右侧放大预览恢复。两版模型文件完整，无需重新建模或重新安装。此次恢复只验证已有模型的显示，没有重新执行建模或引用修改。

在桌面端新建对话，选择已有的可用模型，保持默认 Agent 配置。发送：

> 请调用 freecad_status 检查本机环境，然后调用 freecad_create_bracket 创建参数化 L 形支架：宽 40 mm、底座深 30 mm、总高 30 mm、厚度 4 mm、安装孔直径 5 mm。完成后展示模型。

`freecad_status` 只探测环境，不负责安装；第一次显示尚未找到 FreeCAD 不代表插件加载失败。首次创建模型时，插件会先寻找已有 FreeCAD，缺失时自动下载、校验并安装受管 FreeCAD。首次下载需要等待完成。DSH 与 FreeCAD 在同一台电脑运行；自动任务使用后台 FreeCAD，不显示桌面窗口；只有明确请求人工编辑才打开窗口。

应看到成功的工具结果、聊天内三维模型卡和「放大预览」按钮。拖动模型可旋转，滚轮缩放，右键拖动平移；点击「放大预览」后，右侧面板应跟随同一个工作模型。

继续发送：

> 把刚才支架的安装孔直径改为 8 mm，保留原版本。

普通模型卡与工作右栏应更新为 8 mm；从旧消息的“此消息版本”入口仍可查看 5 mm 历史快照。也可切到「面」模式，点选孔的内壁，确认输入框出现引用卡片，再发送修改要求。聊天内与右侧模型应同步高亮该引用。

当前注册十八个工具，参数化零件新增 `freecad_create_part`，工程图新增 `freecad_create_drawing`、`freecad_inspect_drawing`，装配新增 `freecad_create_assembly`、`freecad_edit_assembly`；文件工具为 `freecad_files`、`freecad_formats`、`freecad_import_model`、`freecad_edit_model`、`freecad_export_model`，原有工具为：`freecad_status`、`freecad_create_bracket`、`freecad_change_hole`、`freecad_inspect`、`freecad_open_editor`、`freecad_list_versions`、`freecad_jobs`、`freecad_cancel_job`。如果 Agent 找不到这些工具，先检查插件是否已启用以及组件是否报错；若有错误，在插件页查看安装或加载详情。

当前 0.5 支持模型附件导入、结构化修改、按版本导出、原生固定／旋转装配，以及固定布局的工程图，使用与限制见 [附件导入与导出](model-files.md)、[装配](assembly.md) 与 [工程图](drawings.md)。通用任意建模仍待实现。现已通过公开草稿和输入接口实现 Shift 加选、Ctrl 减选、空白清空；操作保留正文、引文、命令和附件。

## 参数化零件试用

在新对话发送：

> 请用 freecad_create_part 做一块 100 × 60 × 6 mm 的底板，四角各有直径 6 mm 的通孔，孔心距相邻边各 12 mm。保留可编辑参数并展示。

展开模型卡的「尺寸与特征」，核对尺寸，再发送“将宽度改为 120 mm，保留孔心到边缘的距离和旧版本”。工作卡应显示 120 mm；“此消息版本”入口保留 100 mm 快照。追加安装柱、外壳及上盖示例见 [参数化零件](parametric-parts.md)；当前只支持 XY 草图及所列原生操作，不将此步骤视为已完成真实 Desktop 验收。

## 工程图试用

在已有支架的对话中发送：

> 请为原来 5 mm 孔的支架版本生成工程图，包含三视图、外形尺寸和孔径；再为 8 mm 版本生成另一张图纸。保留两张图纸，使用 FreeCAD 工具。

应出现两张独立图纸卡，分别显示固定来源版本；点击「放大图纸」查看右栏，使用缩放和平移查看细节。「查看源模型」应打开对应版本；「导出」可下载 SVG 或原生 FCStd。创建图纸不推进模型当前版本，不替换旧图纸。当前支持 A4 横向第三角主／俯／右视图，复杂排版和其他范围见 [工程图说明](drawings.md)。

以上是新版试用步骤；后台 CAD、隔离 DSH Web 和安装版运行时检查不能代替用户 Desktop 的 Agent 端到端验收。

升级提示：通过官方插件页重新安装新包后，保存并关闭旧版本打开的 FreeCAD 编辑窗口，再从模型卡重新打开；旧进程不会自动加载新版保存观察器，也不会被插件强制关闭。

## 人工接手与历史预览试用

安装版本以 Desktop 插件页为准；以下步骤面向当前 0.5，请按官方流程安装对应包。当前版本已移除输入框上方的 FreeCAD 工作记录面板，模型从对话历史查找。此次修改不会自动升级用户 profile。已有后端证据见 [阶段 4 验证](stage4-validation.md)，当前界面行为及验收见 [历史预览说明](history-preview.md)。

1. 在已有支架模型卡点击「在 FreeCAD 中编辑」。也可发送“请把这个版本交给我在 FreeCAD 中手动编辑”，由 Agent 调用 `freecad_open_editor`。插件打开当前工作文件；重复点击复用原窗口，内部历史快照保持不变。
2. 在 FreeCAD 模型树选择 `Parameters`，将 `HoleDiameter` 改为 6 mm，确认模型更新后保存。未保存改动不会进入 DSH。
3. 返回来源模型所在的对话历史，原工作卡与工作模式右栏应自动更新为 6 mm，不追加人工版本卡；同步包括独立进程检查，因此不是零延迟。明确历史模式仍显示旧快照。
4. 若没有冲突，继续发送“基于当前保存的模型把孔改为 7 mm”。Agent 可通过官方动态上下文和 `freecad_list_versions` 取得当前保存版本；若有冲突，在原工作卡内选一个结果，等编辑文件同步后完成。有未保存手动修改时先保存，再选择手动结果；明确保存 Agent 结果则放弃未保存手动修改。当前版本或编辑状态变化时，旧选择会被拒绝。
5. 如需查询任务或取消，向 Agent 提出要求，分别使用 `freecad_jobs` 和 `freecad_cancel_job`。取消建模不会关闭人工编辑窗口；DSH 停止期间仍可在该窗口保存，重启后再同步。人工窗口由用户自行关闭。

保存同步现在区分支架专项检查与一般实体/曲面/网格检查。无效几何或缺失外部依赖仍可能无法通过检查；此时保存文件和旧版本保留，可通过 `freecad_jobs` 查询同步错误。当前自动修复仅为强制重算、从固定源重新执行两轮，不是通用模型修复器。

## 模型与 FreeCAD 的存放位置

未配置覆盖项时，插件把 `.dsh-freecad` 解析到 Desktop Host 的工作目录，即 Desktop profile 内。默认 profile 为 `~/.dsh/profiles/desktop`，因此模型版本、任务记录和受管 FreeCAD 位于 `~/.dsh/profiles/desktop/.dsh-freecad`。如果启动 Desktop 时指定了其他 `DSH_HOME`，对应路径为 `$DSH_HOME/profiles/desktop/.dsh-freecad`；显式插件配置或环境变量可以覆盖数据目录。

已发布的模型版本用于保持历史预览，请通过模型卡的「在 FreeCAD 中编辑」打开独立工作副本，避免直接修改 versions 目录中的原版 FCStd。卸载插件与删除模型数据是两项操作，卸载不会自动清理该数据目录。

## 卸载与重新安装

在「插件」中打开 `dsh-freecad` 详情，使用官方「卸载」并确认。如果只是暂时停用，关闭组合包开关即可保留已安装包。对本地压缩包升级时，先卸载旧包，再用 `pnpm pack:dev` 输出的新路径安装，并点击「立即启用」；按界面提示决定是否重启。

## 备用方式：桌面安装版自带 CLI

仅在需要终端安装时使用此方式。先正常启动一次 Desktop 以初始化 profile，再**完全退出 Desktop**；关闭窗口并不一定退出应用。随后使用安装版自带命令，不能使用 Homebrew/npm 安装的另一份 `dsh` 管理 Desktop profile。

下面路径中的 `<实际内容哈希>` 仍是占位符，执行前替换为 `pnpm pack:dev` 的实际输出：

```sh
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" \
  plugin --profile desktop add \
  "/Users/snake/Documents/DSH-FreeCAD/.runtime/packages/dsh-freecad-0.5.0-<实际内容哈希>.tgz"
```

命令成功结束后重新打开 Desktop，在插件页确认启用与运行状态。若此前在终端为 Web 试用设置过 `DSH_HOME`，先确认该变量与 Desktop 实际使用的 home 一致；默认安装不需要设置它。

同样在完全退出 Desktop 后，可通过官方 CLI 卸载：

```sh
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" \
  plugin --profile desktop remove dsh-freecad
```

## 验证状态与来源

2026-12-02：用户已在真实 Desktop `0.2.2-rc.5` 中通过官方插件页安装并启用 `dsh-freecad-0.1.0-dev.2-ccfde407745c.tgz`。实际桌面会话首次自动下载并安装 FreeCAD 1.1.4，完成宽 40 mm、深 30 mm、高 30 mm、厚 4 mm、孔径 5 mm 的参数化支架；本次含首次下载共用时约 7 分 20 秒。生成的 FCStd 可重新打开，参数仍可编辑。已实际确认聊天内三维模型正常显示，点击「放大预览」后右侧显示同一固定版本。

单面引用修改已在真实桌面端验收：用户点选孔内壁 `Face6` 并发送修改要求，已确认发送消息中的模型、版本及面引用与 `freecad_change_hole` 的 `selection` 输入完全一致。本次约 23 秒完成孔径 5 → 8 mm；独立检查确认新 FCStd 参数为 8 mm、孔内壁网格半径为 4 mm、新版本的父版本精确指向旧版且当前指针已更新，旧 FCStd 和预览文件哈希均未改变。已实际观察到聊天内新 8 mm 模型与右侧旧 5 mm 模型同时显示。详细证据见 [桌面端验收记录](desktop-acceptance.md)。

以上是当时 dev.2 的 macOS Desktop 单面引用修改记录。当前 0.5 已在实际 Desktop rc.5 运行时的隔离 profile 验证完整 Shift/Ctrl/空白草稿联动；用户新版桌面人工操作与其他系统仍须分别验收。

`0.5.0` 已通过实际 Electron/rc.5 SDK 的运行时契约检查：官方兼容评估、SQLite 落盘重开、工具元数据、认证工作区路由和官方 SystemPrompt 动态上下文。运行 `pnpm build && pnpm test:desktop` 可复查；该命令使用测试替身 CAD 服务，不打开桌面窗口。历史模型界面检查见 [历史预览说明](history-preview.md)，完整边界见 [开发状态与验证](development-status.md)。

- [官方 Desktop 文档：内置命令运行时与安装归属](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/desktop/README.zh.md#bundled-command-runtime)：Desktop 使用共享 Web 插件管理器；内置 CLI 可在应用退出后管理已初始化的 Desktop profile。
- [官方插件界面文档](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-plugin-manager/README.zh.md)：添加插件接受包名、Git 地址、压缩包和本地绝对路径，并提供「立即启用」、卸载及重启提示。
- [官方 Plugin Manager 文档](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/boot/plugin-manager/README.zh.md)：安装、启用、版本兼容性检查与 profile 归属。

以上安装行为同时与本机 `0.2.2-rc.5` 的 `app.asar` 内官方实现核对；线上 `master` 文档可能随项目后续版本变化。
