# DSH FreeCAD 插件架构草案

状态：实施中的架构基线；首条链路已有原型，实际通过项与缺口见 [开发状态](development-status.md)。本文包含尚待实现的完整目标设计。

更新日期：2026-12-02

## 架构结论与边界

建议采用“DSH 插件界面与工具接入 + 本机任务协调 + FreeCAD 适配层 + 按会话保存的不可变模型版本”的结构。DSH 与 FreeCAD 同机运行，建模时默认显示 FreeCAD 窗口；三平台与双客户端覆盖相同核心能力。产品范围以 [PRD](prd.md) 为准。

本方案同时承载从零建模、模型附件导入、单零件修改、装配定位与配合、工程图及尺寸标注。新建模型保留可编辑尺寸参数；导入模型保留已有参数，不要求重建文件缺失的原始参数历史。导出调用 FreeCAD 当前可用且适合对象类型的能力。

下文中的模块划分、数据字段、工具名称和状态机是建议设计，不是现有 DSH API 或已完成实现。设计默认值 D1—D8 与 PRD 对齐。建议实施基线现已明确为 TypeScript/Cordis、React/Three.js、FreeCAD Python/Qt、本机 JSON-RPC，以及 SQLite + FCStd 版本存储；具体版本与适配细节须通过验证门槛。每阶段的任务、技术与完成标准见 [分阶段技术路线](technical-roadmap.md)。

## 已核实的接入证据

调查基于 2026-12-02 的官方文档与本机随包文档。本机 npm 包为 `@deepseek-ai/dsh`，版本 `0.2.2-rc.1`；该版本只是调查基线，不代表已选定的兼容版本或 Desktop 版本。[包元数据](/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/package.json)

| 已知事实 | 来源与架构影响 |
| --- | --- |
| 官方 DSH 采用 Cordis 插件体系。 | [官方 README](https://github.com/deepseek-ai/deepseek-harness/blob/master/README.md)。可用插件承载能力，实际接口仍须按目标版本核实。 |
| Web 与 Desktop 的运行和插件管理入口不同。 | [CLI 文档](/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/README.zh.md:20)。需要两端分别验证安装与加载。 |
| 工具可经 `ctx.tools.register(defineTool(...))` 注册。 | [工具文档](/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-tools/README.zh.md:30)。是建模工具的候选接入点。 |
| Conversation 提供事件与视图注册；已有交付物组件进入会话末尾。 | [Conversation](/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-conversation/README.zh.md:51)、[交付物 UI](/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-deliverables/README.zh.md:67)。不等于已验证三维渲染或右侧面板。 |
| 右侧面板提供 tab、正文 slot 与资源打开接口；UI 使用 React。 | [侧栏接口](/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-sidebar-right/README.zh.md:85)、[UI 包](/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-deliverables/package.json:63)。建议复用同一 React/Three.js 组件，实际双客户端渲染须验证。 |
| 输入框提供结构化引用，但完整的按引用移除与选择联动接入尚待验证。 | [草稿引用类型](/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-conversation/lib/types/client/contract/draft-editor.d.ts:12)、[输入接口](/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-conversation/lib/types/client/contract/input.d.ts:168)。G1 优先证明双向联动，不能只验证插入。 |
| 前端连接服务提供认证 RPC、Fetch 路由和流。 | [连接接口](/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-connection/README.zh.md:34)。预览文件与状态复用宿主传输，前端不直接连接 Python 桥接。 |
| 本机 CLI 要求 Node >=24.9.0，随包服务已有 `node:sqlite` 用例。 | [运行时要求](/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/package.json:178)、[SQLite 用例](/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-session-query-sqlite/lib/types/schema.d.ts:2)。建议用插件独立 SQLite 文件；Desktop 运行时与驱动兼容性在 G1 验证。 |
| 浏览器可上传通用文件，取得 Session 范围的暂存凭证。 | [上传接口](/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-file-upload/README.zh.md:28)。模型字节通过文件链路交给工具。 |
| 通用附件原样持久保存，Agent 收到只读路径句柄；Desktop 的真实路径文件可能成为路径引用。 | [附件](/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-attachment/README.zh.md:38)、[Desktop 路径行为](/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-conversation/README.zh.md:123)。两种来源须先归一化，再建立可写模型。 |
| 附件具有内容身份，可按引用读取或定位宿主文件。 | [引用类型](/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-attachment/lib/types/types.d.ts:34)、[服务类型](/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-attachment/lib/types/index.d.ts:100)、[只读存储](/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-attachment-local/README.zh.md:92)。原附件应保留，修改使用独立工作副本。 |
| 普通 `present` 文件交付不会复制文件内容。 | [present 文档](/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-tool-present/README.zh.md:78)。可变文件路径不能直接充当历史模型版本。 |

FreeCAD 的[格式总表](https://github.com/FreeCAD/FreeCAD-documentation/blob/main/wiki/Import_Export.md)、[FCStd 格式](https://github.com/FreeCAD/FreeCAD-documentation/blob/main/wiki/File_Format_FCStd.md)、[Part Import](https://github.com/FreeCAD/FreeCAD-documentation/blob/main/wiki/Part_Import.md)与[Mesh Import](https://github.com/FreeCAD/FreeCAD-documentation/blob/main/wiki/Mesh_Import.md)支持将候选导入分为原生工程、CAD 交换几何和网格三类。[Base Feature](https://github.com/FreeCAD/FreeCAD-documentation/blob/main/wiki/PartDesign_Body.md)及[网格转形状](https://github.com/FreeCAD/FreeCAD-documentation/blob/main/wiki/Part_ShapeFromMesh.md)提供继续建模的机制线索，不能据此声称已恢复来源软件的特征历史。

## 职责与数据流

```mermaid
flowchart LR
  subgraph Host[同一台电脑]
    UI[DSH Web UI 或 Desktop]
    View[消息预览与右侧面板]
    Input[选择与草稿引用]
    Agent[DSH Agent 规划与修复决策]
    Adapter[DSH 工具及附件适配]
    Jobs[执行调度与检查状态]
    Store[会话模型与版本存储]
    Bridge[FreeCAD 本机适配]
    CAD[可见 FreeCAD 窗口与工作文档]
    Setup[环境检测与自动安装]
    UI --> View
    View --> Input
    Input -->|发送指令和版本引用| Agent
    Agent -->|调用工具| Adapter
    Adapter --> Jobs
    Jobs -->|检查结果和错误| Agent
    Jobs <--> Store
    Jobs <--> Bridge
    Bridge <--> CAD
    CAD -->|人工保存| Store
    Store -->|版本事件和预览资源| View
    Setup --> Bridge
  end
```

| 模块 | 主要职责与边界 |
| --- | --- |
| 宿主适配 | 分别加载 Web/Desktop 插件，注册工具，接收附件或路径引用，写入会话事件及结果卡片。 |
| 预览与引用 | 在正文和右侧面板渲染指定版本；将零件、面、边选择转换为有版本身份的草稿引用。 |
| Agent 与任务协调 | DSH Agent 拆解任务并决定修复；协调层固定来源版本，创建执行副本，调度操作与独立检查，记录修复次数，处理取消与发布。 |
| FreeCAD 适配 | 驱动本机 FreeCAD，管理可见文档和执行文档，完成建模、装配、制图、检查及已有格式导出。 |
| 模型版本存储 | 保存原始输入、可恢复模型状态、依赖、预览、图纸与检查报告；维护当前工作版本和来源关系。 |
| 保存同步 | 将人工保存变为新版本，刷新当前面板；检测执行期间的版本变化，保留冲突结果供选择。 |
| 环境准备 | 检测兼容安装；缺失时下载、安装和配置；对不兼容已有版本采用并行受管安装的设计默认值。 |

建议将 Agent 计算放在默认可见的专用 FreeCAD GUI 进程，通过 Python/Qt 桥接执行；人工编辑使用独立进程和工作文件。每个任务从固定源版本建立工作副本，避免改写用户正在编辑的文件。G2 验证多实例启动、配置隔离和资源成本；这一路线必须满足默认可见窗口、人工接手和冲突双版本要求。

## 会话、模型与版本关系

以下为逻辑模型，具体字段编码和存储引擎可在实现时调整。

| 实体 | 建议字段及约束 |
| --- | --- |
| `SessionModel` | `sessionId`、`modelId`、`currentVersionId`、名称；模型归属当前会话，当前指针与历史版本分离。 |
| `ModelVersion` | `versionId`、`modelId`、`parentVersionId`、来源 `agent/manual/import`、内容摘要、可编辑模型资源、依赖清单、能力描述和检查报告；发布后不可变。 |
| `ObjectRef` | `modelId`、`versionId`、`objectId`、可选 `instancePath`、元素类型与元素键；显示名称不承担身份。 |
| `AssemblyInstance` | 所属装配版本、`instanceId`、来源零件版本、变换与配合关系；同一零件重复使用时分别寻址。 |
| `DrawingVersion` | `drawingVersionId`、来源模型/装配 `versionId`、视图与尺寸对象、模板和资源；来源固定，重绘形成新图纸版本。 |
| `PreviewArtifact` | 所属模型或图纸版本、资源摘要、渲染数据及拾取映射；由版本派生，不作为唯一可编辑源。 |
| `Job` | `jobId`、请求身份、操作意图、源版本、启动时当前版本、状态、尝试次数、工作副本、检查和错误；与完成版本分别记录。 |
| `MessageBinding` | 会话消息/事件与模型版本、图纸版本或执行结果的关联；历史消息不解析为可变的“最新版”路径。 |

关系为：一个会话包含多个模型；模型包含不可变版本，并持有一个当前指针。装配版本固定其零件版本及实例关系，工程图版本固定其来源模型版本。新建会话重新附加文件后建立新的会话模型身份，不自动带入旧会话的全部历史。

建议把资源存放在宿主管理的本机插件数据目录，用摘要和相对资源键关联清单。先完成文件和依赖保存，再发布版本清单及会话事件；重启恢复只读取已完成发布的版本。真实路径属于实现细节，不作为持久模型身份。路径布局、原子发布与宿主事件提交边界须通过 G4 验证。

### 几何引用与选择

预览三角面/线段的拾取结果需映射回该版本的建模对象及装配实例。面与边标识限定在版本内；不能默认 FreeCAD 的元素序号在重算或修改后仍表示同一对象。旧引用恢复旧版本，新增版本建立自己的映射。无法唯一解析目标时请求澄清，不猜测另一个几何目标。

D1—D2：普通点击替换选择，Shift 加选，Ctrl 减选，点击空白清空；选择与草稿几何引用双向联动。删除引用卡片也移除对应选择，仅影响草稿几何，保留正文、文件附件和已发消息。一次几何选择集合限定一个模型版本，同一装配内可包含多个实例；切换另一版本时替换草稿几何选择。这不限制装配任务接收多个独立零件模型作为输入。按用户指定的 Ctrl 语义验证三个系统，不能擅自换成其他按键。

右侧面板分为“当前工作版本”与“固定历史版本”两种绑定。D4：人工保存追加版本及同步记录，当前面板刷新；固定历史面板保持原版本。正文预览与放大面板显示同一指定版本，图纸保留来源关系；工程图的展示组件不自动继承三维拾取语义。

## 拟议逻辑工具契约

下表描述插件内部能力与 Agent 可调用边界，名称不是 DSH 已存在的 API，也不要求一行对应一个最终工具。宿主注册方式以 G1 为准。

| 能力 | 输入要点 | 输出与约束 |
| --- | --- | --- |
| `environment.prepare` | 目标本机、检测结果 | 兼容环境及能力清单；已有兼容安装复用，不兼容安装按 D7 并行保留。 |
| `model.import` | 会话、持久附件或本机路径引用 | 原始输入快照、初始模型版本、实际编辑能力及预览；不修改输入文件。 |
| `model.inspect` | 精确模型版本，可选对象引用 | 对象/实例清单、参数、尺寸和有效性信息；供计划与自检使用。 |
| `job.submit` | Agent 制定的操作程序、用户目标、源版本或创建规格、对象引用、操作类别、期望检查 | `jobId`；类别覆盖创建、几何修改、装配、制图。持有请求身份，避免同次提交被重复执行；不是另一个负责理解目标的 Agent 服务。 |
| `job.status / cancel` | `jobId` | 阶段进度、错误或最终版本；取消保留已有完成版本，不把未完成结果发布为成功。 |
| `model.setCurrent` | 会话模型、明确版本、预期当前指针 | 更新工作版本；历史续作和冲突结果均需明确选择，不以最后完成时间覆盖当前。 |
| `model.export` | 精确版本、目标对象/图纸、当前适用格式 | 导出副本及来源版本；可用格式由实际 FreeCAD 环境决定，不另造转换器。 |

每次执行记录模型能力和操作前提，例如参数可编辑、实体几何或网格；Agent 不能将网格导入成功解释为所有参数操作均可用。工具返回结构化阶段、检查结果和可修复错误，同时提供会话中的简短进度文本。状态与结果的数据契约在两客户端保持一致。

## 执行、自检与修复

需求明确时，Agent 自主完成拆解、执行、自检和失败修复，完成后交付。设计意图或目标版本存在歧义时暂停询问；冲突版本由用户选择。安装和系统交互沿目标平台要求处理，不增加每步建模的例行确认。

```mermaid
stateDiagram-v2
  [*] --> Received
  Received --> AwaitingInput: 意图或版本不明确
  AwaitingInput --> Planning: 获得澄清
  Received --> Planning: 输入明确
  Planning --> AwaitingInput: 发现设计或版本歧义
  Planning --> Executing: 固定来源并建立工作副本
  Executing --> Checking: 操作完成
  Executing --> Repairing: 明确且可修复的执行错误
  Checking --> Repairing: 明确且可修复的检查错误
  Checking --> AwaitingInput: 目标引用无法唯一确定
  Repairing --> Executing: 未超过修复轮数
  Repairing --> Failed: 超出轮数或无法修复
  Checking --> Failed: 无法确认结果正确
  Checking --> Publishing: 检查通过
  Publishing --> AwaitingVersionChoice: 检测到并发版本变化
  AwaitingVersionChoice --> Completed: 用户选定后续版本
  Publishing --> Completed: 无冲突或历史独立结果
  Executing --> Cancelling: 用户取消
  Checking --> Cancelling: 用户取消
  Repairing --> Cancelling: 用户取消
  Cancelling --> Cancelled
  Completed --> [*]
  Failed --> [*]
  Cancelled --> [*]
```

D5、D8：反馈阶段进度并提供取消；默认最多进行 2 轮修复，可配置。修复只针对明确几何或执行错误，保持用户目标、来源版本及检查条件不变；不靠改变孔径要求、换模型或自动合并冲突来“通过”。需要重做时使用受控工作副本，不能在状态不明的文档上盲目重复操作。

自检至少覆盖：请求尺寸与实际几何是否一致、未要求部分的变化、新建/导入模型各自的参数保留、装配依赖与定位配合、工程图尺寸与来源版本、预览映射完整性。具体检查器及几何容差随代表性样例在 G6—G8 确定。

所有活动阶段响应取消；状态图仅展开长操作中的主要路径。失败或取消不发布未完成模型为可用结果，可保留诊断信息和隔离的工作副本。发布成功要求模型、依赖、预览和检查报告可关联读取；发布临界区需避免取消与成功回执互相矛盾。D6：重启可恢复完成版本与消息预览，中断任务显示为中断，不自动重跑。

## 人工保存、历史续作与冲突提交

每个可写文档关联来源版本与工作句柄；一次人工保存生成新的不可变版本，未保存的编辑不进入自动同步链路。保存完成判定、内容一致性检查及自身写入事件去重由 G4/G5 验证。

D4：同步失败时不把不完整状态推进为当前版本，界面标明同步未完成。后续修改前先自动重新读取并校验基线；只有仍无法确定目标状态时才询问用户，不增加正常流程的人工批准。

建议采用保守提交检查：从当前版本启动的任务记录启动时的 `currentVersionId`，发布前再次比较。期间只要该模型的当前版本已变化，就独立保留人工结果和通过自检的 Agent 结果，并等待用户选择；首版不自动判断两个改动可合并。即使改动位于不同几何位置，也先按版本冲突处理。

人工版与 Agent 版均使用独立资源身份，Agent 完成较晚不覆盖人工文件。冲突候选可在会话中查看，但在用户选择前不擅自替换后续编辑基线；只读查看、检查和导出仍能明确指向任一版本。

D3：从历史消息续作明确以旧版本为源，生成新版本并保留当前工作版本；这不是一次因“源版本较旧”而误判的并发冲突。新结果不自动成为当前版本，用户通过“设为当前”明确切换。新建结果及正常无冲突的当前版本修改可按任务流程设为当前。

## 附件、安装和持久化策略

模型导入先取得原始字节并建立可恢复快照，再生成可写文档。Web 持久附件与 Desktop 路径引用走同一归一化流程；后者不能只记录一个可能改变的外部路径。装配的外部依赖进入版本清单，缺失依赖须报告，不能悄悄省略零件。

候选导入覆盖 FCStd、STEP/STP、IGES/IGS、BREP/BRP、STL、OBJ、3MF，按 PRD 中的文件类型和编辑边界验收。实际可用导出格式按 FreeCAD 版本、组件和对象类型发现；保留内部可编辑源与历史版本，导出文件仅是指定版本的交付副本。

D7：优先探测并复用兼容已有安装；缺失或不兼容时下载兼容的受管版本，后者采用并行安装以保留用户原有环境。安装位置、软件包来源与校验、平台权限交互、失败恢复和已有 GUI 的连接方式均在 G2 验证，不能从自动安装要求推定三平台已能以同一种方式静默安装。

D6：原会话重开恢复已发布模型、版本和预览；被消息或图纸引用的版本不按时间自动清理。临时作业与缓存和持久版本分开管理。新会话重新添加支持导入的模型格式文件后建立独立模型身份，首版不提供跨会话模型库；内容字节是否去重不改变会话归属和历史不可变性。模型导出与跨会话回导分别验证，不能推定图纸等所有导出产物都可重新导入为模型。

## 原型验证门槛

这些是技术验证与支持矩阵制定任务，不再作为已回答产品问题的访谈阻塞项。失败时应记录能力缺口及影响，并调整方案，不能悄悄缩减已确认范围。

| 门槛 | 最小证明 | 通过后确定 | PRD 验收关联 |
| --- | --- | --- | --- |
| G1 宿主接入 | 两客户端各完成插件加载、工具调用、正文三维预览、右侧面板及引用发送。 | DSH 兼容版本、发布与安装入口、事件/面板/输入框契约。 | AC01、AC03 |
| G2 本机执行与安装 | 三平台从缺失环境自动安装；复用兼容安装、并行保留不兼容安装；默认 GUI 可见且可人工编辑。 | 系统/架构/发行版矩阵、FreeCAD 版本、安装器和本机进程协议。 | AC01、AC11 |
| G3 选择映射 | 支架孔内壁、边、零件及重复装配实例均能精确引用；修改重算后旧引用仍恢复旧版；验证三平台 Shift/Ctrl。 | 预览格式、渲染库、拾取映射、对象与实例标识规则。 | AC02、AC03、AC05、AC09 |
| G4 版本与恢复 | 附件原始快照、装配依赖、图纸来源、模型与预览一致发布；模拟中断后恢复，无半完成版本。 | 目录布局、清单/数据库、会话事件提交、资源保留机制。 | AC08、AC09、AC12 |
| G5 保存与冲突 | 人工保存触发新版本；5→8 的 Agent 任务与人工改为 6 并发时保留两份；验证历史 5→6 独立续作及同步失败后的自动基线校验。 | 保存完成信号、变更去重、提交检查与当前指针更新。 | AC07、AC08、AC09 |
| G6 格式与单零件 | 候选格式逐项完成附件导入、预览、代表性修改；新建与导入分别验证参数；验证适用导出，另用可导入模型文件验证新会话复用。 | 格式×操作支持矩阵、几何检查与容差、文件规模上限。 | AC02、AC04、AC10 |
| G7 装配 | 支架、底板和连接零件定位配合；重复实例可选，保存恢复完整依赖。 | 装配接口、首版配合类型、求解及失败检查规则。 | AC05 |
| G8 工程图 | 指定版本生成二维视图及孔径等尺寸，核对数值、来源，保存并使用适用格式导出。 | 制图接口、模板、视图/标注覆盖与图纸展示组件。 | AC06 |
| G9 自主执行 | 明确任务自主完成；注入可修复错误、持续错误、歧义、取消和发布中断，核对修复上限与状态恢复。 | 错误分类、检查报告、取消语义、进度和性能指标。 | AC11、AC12 |

### 三平台与双客户端验收

| 操作系统 | Web UI | Desktop |
| --- | --- | --- |
| macOS | 未验证 | 未验证 |
| Windows | 未验证 | 未验证 |
| Linux | 未验证 | 未验证 |

每格至少验证 G1—G9 对该组合的适用流程：自动准备环境、支架建模及 5→8 mm 修改、人工保存同步、冲突双版本、历史续作、附件导入导出、装配、图纸、取消与会话恢复。后端测试结果可复用证据，但不能替代该客户端的端到端检查。

正式支持矩阵应列明 DSH/FreeCAD 版本、系统与 CPU、Linux 发行版和 Web 浏览器，附代表性文件及结果记录。同步延迟、预览加载时间、任务耗时与资源占用在样例上测量后制定指标。当前完整六组环境验收尚未完成；本机原型验证见 [开发状态](development-status.md)，不能将单项证据视为整组通过。
