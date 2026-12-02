# DSH FreeCAD 分阶段技术路线

更新日期：2026-12-02

状态：已开始按此路线实施，首条建模链路已有原型；当前证据与缺口见 [开发状态](development-status.md)。产品范围以 [PRD](prd.md) 为准，版本规则与模块职责见 [架构文档](architecture.md)。阶段划分表示实施顺序，全部阶段完成才覆盖已约定的首版。

## 1. 建议采用的技术组合

主路线是：**TypeScript / Node.js 的 DSH 原生插件 + React / Three.js 预览 + FreeCAD 内运行的 Python 桥接模块 + SQLite 元数据与 FCStd 文件版本**。DSH 现有 Agent 负责规划与修复，插件提供建模工具、执行状态和检查结果，不另起一个模型推理服务。

| 层次 | 采用技术 | 具体用途 |
| --- | --- | --- |
| DSH 后端插件 | TypeScript、Cordis、DSH `defineTool` | 注册工具，接收附件，管理任务、安装和版本，向会话发布结果。 |
| DSH 前端插件 | 宿主 React、TypeScript、DSH 会话和侧栏扩展 | 一套预览组件分别放在聊天消息和右侧面板；对接草稿引用。Web/Desktop 共用业务代码，保留小型宿主适配层。 |
| 三维预览 | Three.js `WebGLRenderer`、`BufferGeometry`、`OrbitControls`、`Raycaster` | 渲染网格与真实 CAD 边线，旋转/平移/缩放、拾取和高亮。 |
| 本机通信 | Node `net` + Python `socket`；TCP 上的 JSON-RPC 2.0 / JSON Lines | 控制请求与进度事件使用小型 JSON 消息；模型及网格用文件传输，避免大文件塞进工具文本。 |
| FreeCAD 桥接 | FreeCAD 自带 Python、PySide/Qt、Python 工作台模块 | 接收请求并排队，由 GUI 主线程调用 FreeCAD API；复用该安装自带 Python 和 Qt。 |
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
  C -->|本机 JSON-RPC| D[受管 FreeCAD GUI 进程]
  D --> E[Python：建模、重算、几何检查]
  E --> F[FCStd、预览网格、几何映射、检查报告]
  F --> G[保存文件并提交版本记录]
  G --> H[DSH 消息与右侧 Three.js 预览]
  H -->|面或边 ID 与版本 ID| A
  I[人工编辑 FreeCAD 文档并保存] --> J[保存完成事件与快照]
  J --> G
```

对外仍使用 DSH 原生工具。JSON-RPC 只用于插件和同机 FreeCAD 的内部通信；首版不需要额外部署 MCP Server、云 CAD 服务或另一套 Web 应用。

推荐将人工编辑与 Agent 执行放在**不同的 FreeCAD 进程和工作文件**中：Agent 任务进程默认有可见窗口，完成结果可交给用户编辑；后续 Agent 任务另取源版本副本。每个模型的 Agent 修改串行调度。受管任务使用独立配置目录，既有人工会话保持独立。这增加一定内存和启动成本，但能隔离任务崩溃、强制取消和人工未保存编辑，阶段 1 实测成本及多实例行为。

协议握手携带版本与随机连接令牌，端口仅监听本机。请求绑定 `requestId`、`jobId`、`baseVersionId`；断线后查询任务状态，不直接重放建模请求。Python 网络接收与 CAD 执行分离，CAD 操作在 Qt 主线程串行执行。长运算无法及时中断时，由协调层终止它持有的专用任务进程，不能终止人工进程。

## 3. 阶段与完成标准

| 阶段 | 做什么 | 用什么技术 | 交付与通过条件 |
| --- | --- | --- | --- |
| 1. 打通宿主与 FreeCAD | 建立插件骨架，验证消息、右侧面板、引用入口和 SQLite 驱动；启动 FreeCAD 并读写一个测试文档。提前验证三平台启动和发行包安装方式。 | Cordis + TypeScript；React；DSH UI/附件接口；Python 工作台 + Qt；本机 JSON-RPC；`node:sqlite`。 | Web/Desktop 各能加载插件、调用工具、显示测试几何；验证引用插入和删除联动，以及两端 Host 的 SQLite 导入、事务和重启读回；三系统都能启动独立 GUI、握手、创建并保存文档；形成兼容矩阵。对应 G1/G2。 |
| 2. 做出可编辑的零件 | Agent 从自然语言创建带 5 mm 孔的支架，参数保留，完成保存与几何检查。 | Sketcher 约束 + PartDesign 特征；Python 操作辅助库；DSH Agent 工具循环；SQLite + FCStd 初始版本存储。 | 产出可在 FreeCAD 手工调整尺寸的模型，重开后参数仍有效；尺寸、实体有效性检查通过。此时就建立不可变版本身份。对应 G6、AC02 的建模部分。 |
| 3. 完成预览到修改的完整流程 | 会话预览、右侧放大、零件/面/边选择、引用卡片，选孔内壁改为 8 mm。 | FreeCAD 逐面网格化、逐边离散；Three.js 渲染与拾取；版本内几何映射；DSH 输入框引用适配。 | 一次真实流程完成“创建 → 预览 → 选面 → 发指令 → 修改 → 新版本”；旧消息仍是 5 mm；Shift/Ctrl/空白取消正确。对应 G3、AC02/AC03。 |
| 4. 完成人工接手与可靠执行 | 人工保存自动同步、并发保留双版本、历史续作、取消/中断恢复和有限修复。 | FreeCAD 文档保存观察器；独立任务进程；SQLite 事务、当前指针条件更新、发布事件补发；DSH Agent 检查/修复循环。 | 5→8 的 Agent 任务与人工改为 6 并发时保留两份；历史 5→6 不覆盖当前 8；取消或重启无半成品覆盖。对应 G4/G5/G9、AC07–AC09/AC11/AC12。 |
| 5. 接入模型附件和导出 | 支持候选原生、交换几何、网格文件进入同一建模和预览流程，按 FreeCAD 能力导出。 | DSH attachment/file-upload；FreeCAD 原生打开、Part/Import、Mesh 导入和已有导出器；能力注册表。 | 各格式代表样例能导入、定位、实际修改并交付；原文件不被改写；能在新会话重新附加支持导入的文件继续编辑。对应 G6、AC04/AC10。 |
| 6. 扩展到多零件装配 | 加入零件实例、定位与配合、重复实例引用和依赖打包。 | FreeCAD 内建 Assembly + `App::Link`；版本适配器；Three.js 实例变换与实例 ID；依赖清单。 | 支架、底板、连接件形成可恢复装配；重复实例可区分；配合求解和保存重开检查通过。对应 G7、AC05。 |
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

SQLite 只保存元数据，FCStd、预览及依赖使用插件数据目录内的资源文件，内容摘要用于完整性检查。建议布局如下，均为拟议运行时目录：

```text
<plugin-data>/
  models.sqlite
  assets/<content-hash>/...
  versions/<version-id>/manifest.json
  jobs/<job-id>/working/...
  runtime/<freecad-version>/<platform>/...
```

发布依次执行：在暂存目录写完并检查资源 → 同文件系统完成资源落位 → SQLite 事务写入版本、检查当前指针并记录待发布事件 → 将事件投递给 DSH。模型文件和 SQLite 不属于同一个原子事务，必须用这个顺序和恢复扫描处理孤立文件；不能用“数据库有事务”替代文件一致性设计。

采用 SQLite WAL 和适合持久提交的同步设置；由协调层统一写入。版本数据和待发布事件在同一事务中提交，事件具有唯一 ID，重复投递去重；重开会话可重新查询版本结果。DSH 会话事件幂等写入或 UI 去重的具体方式在阶段 4 验证。[SQLite WAL](https://www.sqlite.org/wal.html)、[事务](https://www.sqlite.org/lang_transaction.html)

人工保存以 `slotFinishSaveDocument(doc, file)` 为主要信号，收到后在文件稳定且可读取时复制快照、检查和生成预览。文档观察器配合磁盘检查处理另存为与重复事件；未保存编辑不进入版本链。观察器的具体签名以锁定版本源码和实测为准。[保存观察器源码](https://github.com/FreeCAD/FreeCAD/blob/main/src/App/DocumentObserverPython.cpp)

Agent 提交比较启动时的当前版本。若人工保存已经推进它，保留独立 Agent 结果并进入版本选择；从历史版本明确续作则保持当前指针。人工已有未保存改动时，交付新版本也不能直接重载覆盖其文档；新结果作为独立文档供接手。

### 4.5 导入、装配和工程图

导入按三条路径：FCStd 保留文档结构；STEP/IGES/BREP 走实体/曲面导入；STL/OBJ/3MF 走网格导入。格式支持表需要记录“可读、可预览、可做哪些修改、可导出”，不能用读取成功代替修改成功。网格转实体只在模型条件与操作适合时使用，保留源网格。

装配使用内建 Assembly，而非只记录零件的摆放矩阵。第一批建议验证固定、同轴和贴合等关系，通过该版本支持的关节/约束组合表达；检查求解状态与实际位置。实例使用独立 ID，`App::Link` 的外部文件与参数对象纳入版本依赖。该关系清单是实施样例，不是声称任意配合已支持。

工程图在带 GUI 的 FreeCAD 进程中调用 TechDraw / TechDrawGui，保留图纸对象、模板、来源版本及标注引用。建议先做主视、俯视、等轴测及孔径/线性尺寸，用 SVG 在会话或面板中预览，导出使用目标环境已有能力。绘图视图比例和单位必须与尺寸数值分开验证，不能靠截图读数。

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

优先完成的真实演示是：**一句话创建可编辑支架 → 聊天中旋转查看 → 点选孔内壁 → 输入“改为 8 mm” → 得到新版本 → 旧消息仍可查看 5 mm**。这个演示打通真实 CAD、几何引用和版本身份，之后的导入、装配、工程图复用同一条数据链。

## 6. 来源与待验证项

DSH 接入依据来自本机官方 npm 包文档和类型，详见架构文档；具体版本需在阶段 1 验证。FreeCAD 公开文档部分已归档，API 以选定发行版对应源码和实际执行为准。

- [FreeCAD 启动配置](https://github.com/FreeCAD/FreeCAD-documentation/blob/main/wiki/Start_up_and_Configuration.md)：额外模块路径、独立配置与启动参数的候选机制。
- [FreeCAD TopoShape API](https://freecad.github.io/API/db/d71/classPart_1_1TopoShapePy.html)：网格化接口；逐面映射仍由插件实现并验证。
- [Sketcher scripting](https://github.com/FreeCAD/FreeCAD-documentation/blob/main/wiki/Sketcher_scripting.md)、[Assembly 工作台](https://github.com/FreeCAD/FreeCAD-documentation/blob/main/wiki/Assembly_Workbench.md)：参数化建模和内建装配的能力依据。
- [TechDraw API](https://github.com/FreeCAD/FreeCAD-documentation/blob/main/wiki/TechDraw_API.md)、[TechDrawGui API](https://github.com/FreeCAD/FreeCAD-documentation/blob/main/wiki/TechDrawGui_API.md)：视图、尺寸及图纸导出机制。[TechDrawGui 源码](https://github.com/FreeCAD/FreeCAD/blob/main/src/Mod/TechDraw/Gui/AppTechDrawGui.cpp)明确限制 console-only 加载，因此主路线使用 GUI 进程。
- [FreeCAD 官方下载](https://www.freecad.org/downloads.php)：安装器发行包来源；具体版本和架构须锁定。
- [JSON-RPC 2.0](https://www.jsonrpc.org/specification)：请求/响应/通知结构；本机传输、认证、任务幂等属于插件设计。
- [Playwright Projects](https://playwright.dev/docs/test-projects)：复用 Web 测试配置；不能替代 Desktop 宿主和真实 FreeCAD GUI 验证。

阶段 1 的关键退出条件是：宿主引用可用、两端 SQLite 驱动可用、三平台 GUI 桥接可启动、实际几何可执行。SQLite 驱动若在某个 Host 运行时不可用，需先调整并验证驱动，不能从 CLI 要求推定 Desktop 兼容。若任一项失败，先修正对应适配方案并给出证据，再扩大实现范围。当前没有把源码线索、技术选型或文档检查当成兼容性通过记录。
