# DSH FreeCAD 分阶段技术路线

更新日期：2026-12-02

状态：首条桌面建模与引用改孔链路已通过 dev.2 验收，阶段 4 的支架人工接手与可靠执行已有 dev.3 分层验证；dev.4 按 R31 移除输入区工作记录面板，模型统一从对话历史查找。阶段 5 已实现附件导入、四类结构化编辑及导出，macOS 后台运行与七种格式代表样例已通过技术验证；Windows/Linux 及当前用户 Desktop 新版人工保存仍待验收。当前证据与缺口见 [开发状态](development-status.md)。产品范围以 [PRD](prd.md) 为准，全部阶段完成才覆盖已约定的首版。

实施优先级更新：先把当前原型通过官方插件管理器接入用户现有 Desktop `0.2.2-rc.5`，完成安装、启用、对话建模与预览验收，再继续扩展能力和其余环境；不取消 Web 或三平台要求。交付形式及步骤见 [桌面端官方安装](desktop-install.md)。

2026-12-02 进度：已完成阶段 4 的独立人工工作副本、保存快照、同步检查、版本选择、取消、有限修复和发布恢复实现。真实 FreeCAD 测试覆盖人工 6 mm 与 Agent 8 mm 竞态、Host 离线保存、取消隔离及一次重算修复；dev.3 隔离 Web 曾验证工作记录与选择交互；dev.4 将这些模型预览和必要的冲突选择归入相关历史模型卡，不保留汇总面板。这些不等同于新版 Desktop 或 Windows/Linux 已验收，详见 [阶段 4 验证](stage4-validation.md)。

阶段 5 当前进度：官方聊天附件与 Desktop `@路径` 归一化、原始文件归档、通用文档检查、数值属性修改／平移／实体圆柱切除／网格等比缩放、固定版本导出及认证分块下载已经实现。macOS arm64 / FreeCAD 1.1.4 的真实后台验证覆盖 FCStd 孔径 5→8→9 mm、STEP 圆柱切除、IGES 曲面壳与 BREP 平移，以及 STL／OBJ／3MF 网格缩放 1.5 倍。七种格式均导出、回导到新会话继续编辑，原文件与历史摘要不变；范围见 [模型文件支持矩阵](model-files.md)。

R32 后台检查已通过：创建／保存重开／预览前后的握手均为 `offscreen` 平台且主窗口不可见，记录在 [.test-output/background-latest.json](../.test-output/background-latest.json)。七种格式记录 [.test-output/stage5-integration-latest.json](../.test-output/stage5-integration-latest.json) 全部通过，使用 `--no-manual`；当前用户 Desktop 人工保存验收为避免干扰办公延后。以上不代替 Windows/Linux、任意模型或完整首版验收。

## 1. 建议采用的技术组合

主路线是：**TypeScript / Node.js 的 DSH 原生插件 + React / Three.js 预览 + FreeCAD 内运行的 Python 桥接模块 + SQLite 元数据与 FCStd 文件版本**。DSH 现有 Agent 负责规划与修复，插件提供建模工具、执行状态和检查结果，不另起一个模型推理服务。

| 层次 | 采用技术 | 具体用途 |
| --- | --- | --- |
| DSH 后端插件 | TypeScript、Cordis、DSH `defineTool` | 注册工具，接收附件，管理任务、安装和版本，向会话发布结果。 |
| DSH 前端插件 | 宿主 React、TypeScript、DSH 会话和侧栏扩展 | 一套预览组件分别放在聊天消息和右侧面板；对接草稿引用。Web/Desktop 共用业务代码，保留小型宿主适配层。 |
| 三维预览 | Three.js `WebGLRenderer`、`BufferGeometry`、`OrbitControls`、`Raycaster` | 渲染网格与真实 CAD 边线，旋转/平移/缩放、拾取和高亮。 |
| 本机通信 | Node `net` + Python `socket`；TCP 上的 JSON-RPC 2.0 / JSON Lines | 控制请求与进度事件使用小型 JSON 消息；模型及网格用文件传输，避免大文件塞进工具文本。 |
| FreeCAD 桥接 | FreeCAD 自带 Python、PySide/Qt、Qt offscreen 平台、Python 工作台模块 | 自动任务在后台 Qt 主线程调用 FreeCAD API，文档隐藏；明确人工接手时另开原生平台编辑窗口。复用安装自带 Python 和 Qt。 |
| 建模 | Sketcher、PartDesign、Part，复用 FreeCAD 的 OpenCASCADE 几何内核 | 草图约束、参数化特征、实体运算与几何验证。 |
| 装配和制图 | FreeCAD 内建 Assembly、`App::Link`、TechDraw / TechDrawGui | 零件实例、定位配合、二维投影和尺寸标注；封装目标 FreeCAD 版本的接口差异。 |
| 持久化 | 插件独立 SQLite，优先 Node `node:sqlite`；FCStd + 资源文件 | SQLite 存任务、模型、版本、当前指针、发布事件；文件存原始附件、模型、依赖、预览和图纸。 |
| 验证 | TypeScript 测试、FreeCAD 内 Python 检查、Playwright、三平台实际运行 | 分别验证版本逻辑、几何事实、Web 交互，以及 Desktop 和本机安装/GUI。 |

这些是明确的技术选型建议，依赖版本在阶段 1 锁定。DSH 本机调查版为 `0.2.2-rc.1`，不将它或 FreeCAD 的开发分支直接当成已兼容版本。SQLite 使用插件自己的数据库，不写入 DSH 会话搜索等内部业务表。

## 2. 数据如何走完一次建模

```mermaid
flowchart TD
  A[用户指令与几何引用] --> B[DSH Agent 规划并调用工具]
  B --> C[TypeScript 插件：固定版本、建立任务副本]
  C -->|本机 JSON-RPC| D[后台 FreeCAD 工作进程与隐藏文档]
  D --> E[Python：建模、重算、几何检查]
  E --> F[FCStd、预览网格、几何映射、检查报告]
  F --> G[保存文件并提交版本记录]
  G --> H[DSH 消息与右侧 Three.js 预览]
  H -->|面或边 ID 与版本 ID| A
  I[人工编辑 FreeCAD 文档并保存] --> J[保存完成事件与快照]
  J --> G
```

对外仍使用 DSH 原生工具。JSON-RPC 只用于插件和同机 FreeCAD 的内部通信；首版不需要额外部署 MCP Server、云 CAD 服务或另一套 Web 应用。

人工编辑与 Agent 执行放在**不同的 FreeCAD 进程和工作文件**中。按 R32，Agent 建模、导入／导出、检查与能力探测均在启动前选择 Qt offscreen 平台并使用隐藏文档，不弹窗、不抢焦点；后台方式不可用时失败，不改用可见窗口。只有用户明确请求人工接手时才用原生平台打开编辑窗口。每个模型的 Agent 修改串行调度，任务使用独立配置目录；后续任务另取固定源版本副本，既有人工会话保持独立。macOS 后台路径已有实际证据，Windows/Linux 行为及三平台资源成本仍需分别实测。

协议握手携带版本与随机连接令牌，端口仅监听本机。请求绑定 `requestId`、`jobId`、`baseVersionId`；断线后查询任务状态，不直接重放建模请求。Python 网络接收与 CAD 执行分离，CAD 操作在 Qt 主线程串行执行。长运算无法及时中断时，由协调层终止它持有的专用任务进程，不能终止人工进程。

## 3. 阶段与完成标准

产品当前为 **0.5.0**，下面的阶段编号仅用于安排工程工作，不对应发布版本号。完整真实验收达到 [发布标准](release-policy.md) 后才进入 1.0。

| 阶段 | 做什么 | 用什么技术 | 交付与通过条件 |
| --- | --- | --- | --- |
| 1. 打通宿主与 FreeCAD | 建立插件骨架，验证消息、右侧面板、引用入口和 SQLite 驱动；后台启动 FreeCAD 并读写一个测试文档，明确人工接手时打开编辑器。提前验证三平台启动和发行包安装方式。 | Cordis + TypeScript；React；DSH UI/附件接口；Python 工作台 + Qt；本机 JSON-RPC；`node:sqlite`。 | Web/Desktop 各能加载插件、调用工具、显示测试几何；验证引用插入和删除联动，以及两端 Host 的 SQLite 导入、事务和重启读回；三系统都能后台握手、创建并保存文档，无弹窗／焦点干扰；形成兼容矩阵。对应 G1/G2。 |
| 2. 做出可编辑的零件 | Agent 从自然语言创建带 5 mm 孔的支架，参数保留，完成保存与几何检查。 | Sketcher 约束 + PartDesign 特征；Python 操作辅助库；DSH Agent 工具循环；SQLite + FCStd 初始版本存储。 | 产出可在 FreeCAD 手工调整尺寸的模型，重开后参数仍有效；尺寸、实体有效性检查通过。此时就建立不可变版本身份。对应 G6、AC02 的建模部分。 |
| 3. 完成预览到修改的完整流程 | 会话预览、右侧放大、零件/面/边选择、引用卡片，选孔内壁改为 8 mm。 | FreeCAD 逐面网格化、逐边离散；Three.js 渲染与拾取；版本内几何映射；DSH 输入框引用适配。 | 一次真实流程完成“创建 → 预览 → 选面 → 发指令 → 修改 → 新版本”；旧消息仍是 5 mm；Shift/Ctrl/空白取消正确。对应 G3、AC02/AC03。 |
| 4. 完成人工接手与可靠执行 | 人工保存自动同步、并发保留双版本、历史续作、取消/中断恢复和有限修复。 | FreeCAD 文档保存观察器；独立任务进程；SQLite 事务、当前指针条件更新、发布事件补发；DSH Agent 检查/修复循环。 | 5→8 的 Agent 任务与人工改为 6 并发时保留两份；历史 5→6 不覆盖当前 8；取消或重启无半成品覆盖。对应 G4/G5/G9、AC07–AC09/AC11/AC12。 |
| 5. 接入模型附件和导出 | 支持原生、交换几何、网格文件进入同一建模和预览流程，按 FreeCAD 能力导出。已实现附件、四类结构化编辑与导出；macOS 后台七种格式代表样例已通过。 | DSH attachment/file-upload 与 scoped filesystem；FreeCAD 原生打开、Part/Import、Mesh 导入和已有导出器；通用检查器、能力注册表、认证分块下载。 | 各格式代表样例能导入、定位、实际修改并交付；原文件不被改写；能在新会话重新附加支持导入的文件继续编辑。已验证的七种格式与操作边界见 [支持矩阵](model-files.md)，不等于任意模型兼容或 Desktop 全流程验收。对应 G6、AC04/AC10。 |
| 6. 扩展到多零件装配 | 已加入原生固定／旋转关节、重复实例引用、内嵌依赖和关节偏移修改；macOS 后台保存恢复链路已验证。完整真实 Desktop AC05 仍待验收。 | FreeCAD 内建 Assembly + `App::Link`；版本适配器；Three.js 实例变换与实例 ID；依赖清单。 | 支架、底板、连接件形成可恢复装配；重复实例可区分；配合求解和保存重开检查通过。对应 G7、AC05。 |
| 7. 加入工程图 | 指定模型/装配版本生成二维视图、孔径等尺寸标注及图纸预览。 | TechDraw / TechDrawGui；FreeCAD 图纸模板；SVG 预览和适用格式导出。 | 视图、实际尺寸和来源版本一致，图纸可保存重开；选旧模型版本得到对应旧版图纸。对应 G8、AC06。 |
| 8. 完成安装、兼容与发布 | 将阶段 1 的环境原型做成正式自动安装器，完成性能、恢复和六组环境的验收。 | Node 下载安装器；平台适配脚本；npm 插件包与前端资源；Playwright + 各系统真实 FreeCAD/DSH。 | 缺失时自动安装，兼容安装可复用，不兼容安装并行保留；macOS/Windows/Linux × Web/Desktop 全部核心验收通过，给出支持版本与性能边界。对应 AC01–AC12。 |

阶段 1 也要做一次最小 Assembly 和 TechDraw API 探测，及三平台发行包下载、部署与启动试验，提前暴露基础能力缺口；完整装配/制图功能分别在阶段 6/7 实现。三平台和双客户端不能只在最后才首次尝试。

依赖顺序：**1 → 2 → 3 → 4**；完成阶段 4 后，5、6、7 可并行，装配工程图依赖阶段 6 的实例/依赖契约；阶段 8 汇总全部能力。第一份可实际演示的成果是阶段 3，完整首版到阶段 8 才交付。

## 4. 各阶段中的关键实现

### 4.1 DSH 接入与构建

后端用 `ctx.tools.register(defineTool(...))` 注册能力；前端采用宿主 React 和共享依赖机制，避免插件再打包另一份 React。会话结果从 `conversation.chat.turnTail` 入口实现模型结果卡，右栏通过 `ctx.sidebarRightTabs.register`、`sidebar.right.pane.tab` 和 `ctx.sidebarRight.openResource` 接入。[DSH 接入证据](architecture.md#已核实的接入证据)

前端与 DSH 后端复用 `ctx.connection` 的认证 RPC、Fetch 路由和状态流；网格缓冲通过宿主资源路由加载，浏览器不直接连接 Python TCP 端口。JSON-RPC 桥接只存在于 Host 到 FreeCAD 这一段。Web 和 Desktop 具体传输由 DSH 的连接适配处理。[连接接口](/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-connection/README.zh.md:34)

构建基线采用 pnpm 管理工作区、tsdown 输出 Host 和客户端入口；按目标 DSH 模板的 `dsh.bundle.patch`、`dsh.client` 声明后端装配与前端依赖，限定已验证的宿主版本。CLI/Web 和 Desktop 分别加载到对应 profile。阶段 1 同时验证两端 Host 的 `node:sqlite` 导入、事务和恢复，再锁定 SQLite 驱动。[插件装配](/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-app-boot/README.zh.md:50)

工具先提供模型检查、建模执行、任务状态/取消、版本选择和导出。执行输入包含固定源版本、目标引用、Python 操作程序和预期检查。DSH Agent 负责根据返回错误决定修复，协调层负责计数、执行和发布，按 D8 默认最多 2 轮。几何检查器使用独立实现，不能仅凭执行脚本自报成功就发布。

新建模型的脚本优先调用插件提供的 Python 辅助函数，统一草图约束、特征命名、单位和保存方式；通用修改允许调用目标 FreeCAD 版本的 Python API，避免只支持少量固定模板。代码在专用任务进程执行；进程隔离用于保护模型工作状态，不等于操作系统权限沙箱。

草稿引用采用宿主的引用/编码机制，结构化保留 `modelId + versionId + objectId + instancePath + elementKey`，同时生成用户可读标签。阶段 1 必须验证草稿引用插入、移除和选择联动。若公开扩展缺少必要的删除能力，应记录接口缺口及最小宿主扩展方案；不以操作 DOM 或伪造文本来冒充可靠的几何引用。

### 4.2 参数化模型与几何校验

支架首个样例使用带尺寸约束的 Sketcher 草图和 PartDesign 拉伸/切除等特征。孔径等关键尺寸有明确的参数入口，并记录“参数 → 草图约束/特征属性”的绑定；Agent 将 5 改为 8 时更新已有参数，调用重算，再读取真实几何检查。

检查同时看参数值、目标圆柱面/孔的尺寸、实体有效性与非目标结构，保存后重开验证。前端网格只服务交互，孔径等精确测量以 FreeCAD 几何为准。导入文件没有原参数时，使用它已有的实体或网格能力，不虚构特征历史。

### 4.3 三维数据与拾取映射

可编辑源统一保留为 FCStd 及依赖；预览生成独立的内部派生资源：`scene.json` 描述对象/实例/单位/变换，二进制缓冲保存顶点、法线、三角形和线段，`pick-map` 保存三角形/边线到 FreeCAD 元素的对应。它是插件内部渲染缓存，不增加用户需要选择的自定义导出格式。

面由 FreeCAD 的面形状逐个网格化，边由真实拓扑边逐个离散。合并渲染缓冲时保留元素区间；不要从三角网格外观猜测 CAD 边。点选得到的三角形序号与对象/实例 ID，结合映射表转换成版本内的 FreeCAD 面/边引用。Three.js 的 `Raycaster` 提供对象、面索引与实例索引等拾取信息，但 CAD 元素映射由插件负责。[Raycaster 源码](https://github.com/mrdoob/three.js/blob/dev/src/core/Raycaster.js)

`Face7` 等编号只在对应的不可变版本内解释。新版本重新生成映射，旧消息保留旧映射；跨版本需要重新解析目标，不能把旧编号套到新模型。拾取阶段校验重载、对象变换、面朝向、重复装配实例与毫米单位的一致性。

相机采用 `OrbitControls`，选择手势独立处理。其默认 Shift/Ctrl + 拖拽与平移有关，必须增加输入仲裁：区分点击与拖动，将 Shift/Ctrl 点击留给加选/减选，避免相机控制吞掉选择；macOS 的 Ctrl 点击也要实测。[OrbitControls 源码](https://github.com/mrdoob/three.js/blob/dev/examples/jsm/controls/OrbitControls.js)

历史消息保留可交互性，但不需要始终维持全部 WebGL 上下文。组件按可见性加载资源，暂离视口可释放 GPU 缓冲，返回时按固定版本恢复；正文与右栏共享数据缓存，不共享会错误覆盖历史版本的“最新模型”对象。

### 4.4 版本发布、人工保存和恢复

SQLite 保存元数据、任务、编辑记录、已处理保存回执与版本事件，FCStd 和预览使用插件数据目录内的资源文件。当前实现采用以下布局；阶段 5 已增加原始附件和导出副本，装配依赖归档仍在后续阶段：

```text
<plugin-data>/
  models.sqlite
  versions/<version-id>/{model.FCStd,preview.json,inspection.json,manifest.json}
  imports/<source-id>/{source.<format>,manifest.json}
  exports/<export-id>/{<file-name>,manifest.json}
  jobs/<job-id>/attempt-<n>/model.FCStd
  jobs/<job-id>/publish/...
  editors/<edit-id>/model.FCStd
  editors/<edit-id>/saves/<save-id>/{model.FCStd,snapshot.json}
  runtime/<freecad-version>/<platform>/...
```

发布依次执行：写完整资源与摘要清单并刷盘 → 同文件系统重命名落位 → SQLite 事务写版本、当前指针条件更新、任务完成、保存回执和事件 → 客户端重新读取。模型文件和 SQLite 不属于同一个事务。落位后若数据库提交失败，保留发布状态并在重启时校验恢复；未完成的 CAD 操作不自动重跑。存在延迟发布的人工编辑器会暂停后续快照导入，保存文件仍保留。

采用 SQLite WAL 和 FULL 同步设置，由单一协调层写入。版本事件使用唯一 ID，可按序号重放；0.5 当前客户端同 turn 按 modelId 去重，工作卡跟随 current；人工保存/恢复刷新原卡，明确历史模式保留固定 versionId。输入区不设置版本/任务汇总；未解决冲突在相关模型卡内选择。没有向 DSH 注入不受支持的自定义会话事件。[SQLite WAL](https://www.sqlite.org/wal.html)、[事务](https://www.sqlite.org/lang_transaction.html)

人工保存以 `slotFinishSaveDocument(doc, file)` 为主要信号，保存完成时复制本次已保存字节并原子发布快照清单。Host 在独立进程打开快照、检查、生成预览；相同内容去重，未保存编辑不进入版本链。FreeCAD 1.1.4 已完成真实观察器和进程脱离验证，另存为边界另由单元测试覆盖；其他平台仍需实测。[保存观察器源码](https://github.com/FreeCAD/FreeCAD/blob/main/src/App/DocumentObserverPython.cpp)

Agent 提交比较启动时的当前版本。若人工保存已经推进它，保留独立 Agent 结果并进入版本选择；从历史版本明确续作则保持当前指针。人工已有未保存改动时，不自动覆盖文档；原卡显示冲突供用户选一个结果。持久同步意图和文件信箱先让原编辑器核对 revision/保存摘要、备份并替换工作文件，回执后再事务推进 current；失败或重启可恢复，不另开独立工作模型。

当前支架有限修复顺序为强制重算和从固定源重新执行，最多两轮；新工作副本与原件分离。阶段 5 增加四类结构化编辑及通用文档检查；0.5 后续增加声明式参数化零件、追加草图特征和原生圆角／倒角，见 [参数化零件](parametric-parts.md)。仍未实现任意 Python 建模程序或 LLM 任意代码修复。人工新增特征必须通过所选模型检查器，未通过时保留源文件并报告同步错误。

### 4.5 导入、装配和工程图

导入按三条路径：FCStd 保留文档结构；STEP/IGES/BREP 走实体/曲面导入；STL/OBJ/3MF 走网格导入。格式支持表需要记录“可读、可预览、可做哪些修改、可导出”，不能用读取成功代替修改成功。网格转实体只在模型条件与操作适合时使用，保留源网格。

装配使用内建 Assembly，而非只记录零件的摆放矩阵。第一批建议验证固定、同轴和贴合等关系，通过该版本支持的关节/约束组合表达；检查求解状态与实际位置。实例使用独立 ID，`App::Link` 的外部文件与参数对象纳入版本依赖。0.5 当前实现将已归档的零件版本及参数图内嵌到自包含装配，任意第三方外部链接与嵌套装配仍未支持，见 [装配范围](assembly.md)。该关系清单是实施样例，不是声称任意配合已支持。

阶段 7 已在具备 Gui 模块的 offscreen FreeCAD 进程中接入 TechDraw / TechDrawGui，不允许失败后自动弹窗。当前采用 A4 横向第三角主视、俯视、右视三视图，保留原生页面、模板、固定来源版本及线性／直径标注引用；以 SVG 在会话和右栏预览，导出 SVG 与 FCStd。真实集成分别检查原生尺寸、比例、来源版本与独立文件重开；浏览器另检查可见范围和排版，不靠截图证明数值。范围及后续制图能力见 [工程图](drawings.md)。

### 4.6 安装与交付

建立随插件发布的兼容清单，包含 FreeCAD 版本、系统/CPU、官方下载来源、校验信息、安装步骤和探测命令。安装器检测已有兼容版本，缺失时部署受管版本，并安装 Python 桥接模块与连接配置。

首选平台路径为：macOS 挂载官方 DMG、复制其中的应用包到受管目录；Windows 解包官方 portable 7z；Linux 部署官方 AppImage 并验证 FUSE 或解包运行方式及图形依赖。原型阶段按实际提供的系统/CPU 发行物固定方案，不能假设所有平台都能完全静默部署。保持原安装，不以容器作为桌面 GUI 主部署路径。[官方下载](https://www.freecad.org/downloads.php?lang=en)

前端与后端打包遵循目标 DSH 插件模板；Python 桥接代码与插件版本一同发布并进行协议握手。安装、模型、图纸和预览测试都记录 DSH、FreeCAD、Python/Qt、操作系统与 CPU 版本，更新任一组件时跑相关回归。

## 5. 建议代码结构

建议目录如下；当前实际落地情况见代码和开发状态，尚未实现的模块不以空目录冒充完成：

```text
packages/
  dsh-plugin/       # Cordis、工具、附件、会话事件和资源路由
  client/           # React 结果卡、右栏、引用交互
  viewer/           # Three.js、拾取映射、相机与资源生命周期
  core/             # 任务、版本、SQLite、进程与安装管理
  contracts/        # 工具、桥接协议、预览和引用 schema
python/
  freecad_bridge/   # 工作台启动、Qt队列、保存观察器
  cad_operations/   # 零件、导入、装配、制图与独立检查器
fixtures/           # 支架、装配、交换格式和网格样例
tests/              # 版本/协议、FreeCAD集成、Web端到端
```

优先完成的真实演示是：**一句话创建可编辑支架 → 聊天中旋转查看 → 点选孔内壁 → 输入“改为 8 mm” → 得到新版本 → 从旧消息的明确历史入口查看 5 mm**。这个演示打通真实 CAD、几何引用和版本身份，之后的导入、装配、工程图复用同一条数据链。

## 6. 来源与待验证项

DSH 接入依据来自本机官方 npm 包文档和类型，详见架构文档；具体版本需在阶段 1 验证。FreeCAD 公开文档部分已归档，API 以选定发行版对应源码和实际执行为准。

- [FreeCAD 启动配置](https://github.com/FreeCAD/FreeCAD-documentation/blob/main/wiki/Start_up_and_Configuration.md)：额外模块路径、独立配置与启动参数的候选机制。
- [FreeCAD TopoShape API](https://freecad.github.io/API/db/d71/classPart_1_1TopoShapePy.html)：网格化接口；逐面映射仍由插件实现并验证。
- [Sketcher scripting](https://github.com/FreeCAD/FreeCAD-documentation/blob/main/wiki/Sketcher_scripting.md)、[Assembly 工作台](https://github.com/FreeCAD/FreeCAD-documentation/blob/main/wiki/Assembly_Workbench.md)：参数化建模和内建装配的能力依据。
- [TechDraw API](https://github.com/FreeCAD/FreeCAD-documentation/blob/main/wiki/TechDraw_API.md)、[TechDrawGui API](https://github.com/FreeCAD/FreeCAD-documentation/blob/main/wiki/TechDrawGui_API.md)：视图、尺寸及图纸导出机制。[TechDrawGui 源码](https://github.com/FreeCAD/FreeCAD/blob/main/src/Mod/TechDraw/Gui/AppTechDrawGui.cpp)明确限制 console-only 加载，因此主路线保留 Gui 运行时；R32 要求自动任务使用后台平台，当前固定三视图流程已在 macOS arm64 的后台环境实际验证，其他系统仍待实机验收。
- [FreeCAD 官方下载](https://www.freecad.org/downloads.php)：安装器发行包来源；具体版本和架构须锁定。
- [JSON-RPC 2.0](https://www.jsonrpc.org/specification)：请求/响应/通知结构；本机传输、认证、任务幂等属于插件设计。
- [Playwright Projects](https://playwright.dev/docs/test-projects)：复用 Web 测试配置；不能替代 Desktop 宿主和真实 FreeCAD GUI 验证。

阶段 1 的关键退出条件是：宿主引用可用、两端 SQLite 驱动可用、三平台后台 Qt 桥接可启动且不干扰前台、实际几何可执行。SQLite 驱动若在某个 Host 运行时不可用，需先调整并验证驱动，不能从 CLI 要求推定 Desktop 兼容。若任一项失败，先修正对应适配方案并给出证据，再扩大实现范围。当前没有把源码线索、技术选型或文档检查当成兼容性通过记录。
