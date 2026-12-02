# 开发状态与验证

更新日期：2026-12-02

当前开发版本为 `0.5.0`，本轮继续改善复杂模型和长对话预览：共享加载、有界缓存、离屏释放、按需渲染、面缓冲压缩及原卡重试。此前已修复同一工作文件同步及完整选择操作，补齐中断恢复和升级兼容。此前在附件、装配与工程图基础上扩展可组合的参数化零件建模、连续添加特征及按边圆角／倒角。自动任务按 R32 后台执行，只有明确人工接手才打开 FreeCAD 窗口；模型卡及选择/导出工具栏重新整理，仍从对话历史查找模型。安装包以 `pnpm pack:dev` 输出为准，用户当前安装版本以 Desktop 插件页为准。范围与使用见 [附件导入与导出](model-files.md)、[原生装配](assembly.md) 与 [工程图](drawings.md)。完整首版仍按 [PRD](prd.md) 推进。

版本按用户要求统一为 **0.5.0**，开发阶段编号与产品版本无关。当前不满足 1.0 发布条件，见 [发布标准](release-policy.md)。旧 dev.2–dev.5 记录作为历史证据保留，不代表这些检查已对当前构建重新执行。

## 已实现

| 模块 | 当前能力 |
| --- | --- |
| DSH Host | 十八个工具、十五个认证 exact RPC 路由和两个认证下载 GET 路由；Agent 模型结果继续使用原生工具结果的 presentation metadata。新增人工编辑、版本查询、任务状态和取消工具，并通过官方 SystemPrompt 动态上下文刷新当前模型与未解决冲突。 |
| DSH Client | 聊天工作卡与右栏按 modelId 跟随同一工作文件；人工保存/恢复刷新原卡。显式历史入口与图纸来源保持固定版本，冲突在原卡选择一个结果并等待编辑器确认。输入区无汇总面板。 |
| FreeCAD Bridge | 本机令牌认证 JSON-RPC、Qt 主线程执行、任务独立配置与工作目录；人工编辑进程可与 Host 脱离，取消任务和 Host 退出不关闭人工窗口。 |
| 参数化建模 | 原有 L 支架，以及命名尺寸、矩形／圆形草图、Pad／Pocket 组合的零件；多 Body、追加特征、原生圆角／倒角，卡片显示固定版本的参数及特征。范围见 [参数化零件](parametric-parts.md)。 |
| 几何检查 | 实体有效性、孔径、材料体积、外部尺寸与参数表达式检查；Agent 发布前保存重开，人工保存由独立工作进程检查保存快照。 |
| 人工保存同步 | FreeCAD 保存完成事件捕获已保存文件，原子生成快照和清单；同内容保存去重，未保存改动不发布；Host 停止期间的保存可在重启后导入。 |
| 版本与冲突 | 内部 FCStd 和预览不可变；当前编辑器及文件复用。当前版本、编辑 revision 与保存摘要校验，GUI 回执后才推进 current；并发候选内部保留，用户选择一个结果，过期或未保存的自动覆盖被拒绝。 |
| 发布恢复 | 资源及摘要清单先落位，再将版本、任务完成、人工保存回执和事件原子提交到 SQLite；重启恢复已落位且完整的结果，不重做 CAD。 |
| 有限修复 | 当前支架任务最多两轮：强制重算，再从固定源建立新工作副本重新执行；持续失败不发布结果，认证/参数等错误不盲目重试。 |
| 三维预览 | 实际面网格和拓扑边、版本内拾取映射、对象/面/边选择；同版本请求共享、有界缓存、离屏释放、按需渲染、按面局部缓冲、视角恢复及 WebGL 重试。 |
| 附件与一般编辑 | 官方附件或用户在当前会话的路径引用；原件快照、FCStd 工作副本、数值属性/顶层位移/实体圆柱切除/网格缩放、保存重开检查。 |
| 导出下载 | 使用 FreeCAD 已有导出器，模型卡按文档类型提供格式，通过有会话归属的分块 RPC 下载并校验文件摘要。 |
| 原生装配 | 固定来源版本、内嵌参数依赖和 App::Link 实例；固定／旋转关节、原生求解及残差检查、引用调整关节偏移、保存重开和自包含导出。范围见 [装配说明](assembly.md)。 |
| 工程图 | 独立图纸记录绑定固定模型版本和摘要；原生 TechDraw A4 第三角三视图、实际线性／直径尺寸、SVG 预览、FCStd 保存重开；聊天及右栏缩放、来源模型查看与认证下载。 |
| 后台任务 | Qt offscreen、隐藏文档、独立配置、宏内事件循环；后台失败不切回前台。人工编辑模式保持独立可见窗口。 |
| 环境准备 | 固定 FreeCAD 1.1.4 官方发行物和 SHA-256；受管安装及既有安装探测；创建时缺失则准备环境。 |

人工保存现在区分支架专检与一般文档检查。导入和结构化编辑可处理实体、曲面和三角网格；新增受约束的原生参数化建模，仍不包含任意 Python 建模与通用自主修复；支持本插件的自包含原生装配；任意第三方链接装配和缺失外部依赖被拒绝，原文件和历史版本保留。

## 本机验证证据

测试环境：macOS arm64、FreeCAD 1.1.4 官方 arm64 发行包。开发检查使用 Node.js 26.11.1 和 DSH `0.2.2-rc.5` SDK；桌面运行时检查使用安装版自带 Electron 44.7.0 / Node.js 24.21.0。首轮 Web 接入证据来自 DSH `0.2.2-rc.1`。

1. dev.3 的 `pnpm typecheck`、`pnpm build`、TypeScript 和 Python 测试均通过；dev.4 的类型检查和相关 TypeScript 测试也通过，新增覆盖历史归属、父链回溯及所属 turn 的持久化。具体当前检查见 [历史预览说明](history-preview.md)，数量以执行输出为准。核心/客户端/Host 测试覆盖 SQLite 和文件操作、安装恢复、桥接生命周期、原生工具元数据、引用、预览及宿主 Location 契约。Python 测试覆盖认证、参数/路径、主线程消费和保存观察器。涉及 CAD 的单元测试替身不能作为真实几何证据。
2. 原有真实 FreeCAD 集成测试创建 5 mm 支架、保存重开、按孔内壁改为 8 mm，再从历史 5 mm 另做 6 mm；检查几何、版本关系和原文件摘要。报告：`.test-output/integration-latest.json`。
3. 阶段 4 真实 FreeCAD 集成全部通过：未保存改动不发布；人工 6 mm 与 Agent 8 mm 并发保留；过期版本选择拒绝；Host 停止期间保存 7 mm，重启后仅导入一次；取消 Agent 工作进程不关人工窗口；注入一次检查故障后重算修复；原文件摘要不变。报告：`.test-output/stage4-integration-latest.json`。保存和竞态由测试 RPC 控制，未冒充人工点击或 Desktop 端到端验收。
4. 真实 FreeCAD 保存观察器与进程脱离另有证据：未保存排除、保存快照摘要匹配、detach 后 abort/close 不杀人工进程、启动它的 Host 进程退出后仍存活。报告：`.test-output/manual-observer-latest.json`、`.test-output/manual-survival-latest.json`。
5. 合成故障测试覆盖旧数据库迁移、事务回滚、发布后返回前重启、完整性损坏拒绝、事件不重复、仅恢复已到发布阶段的任务、延迟发布后的人工保存顺序，以及修复次数上限。见 `tests/core/store-recovery.test.ts`、`publication-recovery.test.ts`、`manual-service.test.ts`。
6. dev.3 的真实隔离 DSH Web 工作记录验证通过：聊天保留两个固定版本，人工/恢复结果另呈现预览；过期选择拒绝、保留当前版本解除冲突、明确选择人工版本、刷新不重复卡片。报告：`.test-output/stage4-ui-latest.json`。使用真实 CAD 文件回放、人工与冲突状态 fixture，不调用 LLM。这是已移除面板的历史证据，不能作为 dev.4 当前界面截图；步骤与旧版 Web 证据见 [开发运行说明](dev-run.md)。
7. 独立预览组件在系统 Chrome 中使用真实 WebGL 和 CAD 网格验证孔内壁与其他面/边/对象拾取、Shift/Ctrl/空白、尺寸变化及卸载重挂；不替代完整 DSH 草稿交互验收。
8. dev.4 构建及 Desktop 安装版运行时契约检查通过，覆盖官方兼容性评估、SQLite 落盘重开、真实 Cordis/native 元数据、Connection 路由与 owner 权限、官方 SystemPrompt 动态上下文。它使用替身 CAD，不打开桌面窗口。另已通过 Desktop 自带 CLI 在隔离 Web profile 安装 dev.2；这些证据与真实桌面安装分开记录。
9. 用户真实 macOS Desktop 已通过官方插件页安装 dev.2，并完成真实 Agent 建模、聊天内/右侧预览、Face6 引用改孔 5→8 mm；旧 FCStd 与预览摘要未变。见 [dev.2 桌面验收记录](desktop-acceptance.md)。该记录只证明当时的 dev.2 行为，不表示当前安装版本或 dev.4 新界面已验收。
10. dev.4 隔离 DSH Web 历史预览检查通过：工作记录面板、版本索引和任务汇总均移除；旧数据按父链显示 5→人工 6→8 mm 三张历史卡；卡内冲突选择、过期选择拒绝、放大、原生几何引用、刷新及会话切回均通过，页面错误为零。报告：`.test-output/history-ui-latest.json`。使用真实 CAD 文件和 fixture 会话，不调用 LLM，不修改用户 Desktop。

11. dev.5 历史检查：92 项 TypeScript、20 项 Python、6 项真实 Electron/DSH 运行时契约检查通过。七种格式的真实 FreeCAD 导入/修改/导出/新会话继续链路全部通过，使用后台模式并明确跳过人工窗口。后台专检确认 offscreen 平台和主窗口不可见；新版隔离 Web 历史卡支持旧版本 FCStd 实际下载且页面错误为零。前端额外通过真实网格拾取和浅/深色、390px 窄卡片、hover/focus 验收。报告与格式限制见 [模型附件](model-files.md)。这些不包含用户 Desktop 新附件上传和人工编辑端到端操作。

12. **0.5.0 装配阶段检查**：99 项 TypeScript、24 项 Python、6 项安装版 Electron/DSH 运行时契约及 5 项浏览器检查通过。真实后台 FreeCAD 验证三实例原生固定装配、旋转固定件上的孔面旋转关节、实例引用改关节、非目标保持、历史分支、矛盾约束拒绝、原件摘要不变，以及全部原路径不可用后的独立 FCStd 回导继续修改。前端使用真实装配网格逐实例拾取并检查卡片。原有七种格式的真实导入／修改／导出／新会话续作全部回归通过。报告：`.test-output/stage6-integration-latest.json`、`stage5-integration-latest.json`；测试输出和截图见 `.test-output/v0.5-*-latest.log` 与 `browser-results/native-assembly-card.png`。未进行当前用户 Desktop 的装配 Agent／人工编辑验收。

13. **0.5.0 工程图阶段检查**：110 项 TypeScript、32 项 Python、6 项安装版 Electron/DSH 运行时契约与 12 项浏览器检查通过。真实 TechDraw 验证 5／8 mm 原生孔径、三个方向的实际外形尺寸、历史版更改比例后读数不变、两实例装配完整、固定源摘要与模型当前指针不变、认证下载、重启恢复，以及移走源模型／任务／模板路径后的独立 FCStd 重开导出。10 个任务进程的 20 次握手全部为 offscreen 且主窗口不可见。浏览器直接检查四张真实原生 SVG 的可见范围、文字重叠、下载摘要及浅深色／窄窗口；修复标题和多孔标注间距，并限制每视图最多四个自动直径。隔离 DSH Web 图纸与三维历史回归通过：三张固定来源图纸去重恢复、聊天／右栏缩放、返回指定源模型、SVG／FCStd 下载，页面错误为零。报告为 `.test-output/stage7-integration-latest.json`、`drawing-ui-latest.json`、`history-ui-latest.json`，检查日志为 `stage7-*-latest.log`，真实图纸截图为 `browser-results/native-drawing-*-card.png`。这些不调用 LLM、不修改用户 Desktop，不作为当前用户桌面端工程图 Agent 验收。

14. **0.5.0 参数化零件阶段检查**：120 项 TypeScript、41 项 Python 和 7 项安装版 Electron/DSH 运行时契约检查通过。真实后台验证 100×60×6 mm 四孔底板、80×50×30 mm 外壳及带止口的独立上盖，检查体积／外形／孔心／孔径；修改宽度后联动特征、按准确边圆角／倒角并继续改参数、保留圆角后追加拉伸、给外壳追加安装柱及盲孔、历史分支和无效修改拒绝。固定源版本制图、FCStd／STEP 导出回导、服务重开和移走原始路径后的独立文件编辑均通过。23 个进程的 46 次握手确认 offscreen 且主窗口不可见。修复毫米参数与数值混合表达式的单位问题，以及多实体 STEP 回导的 App::Part 容器重复统计；原有七格式真实回归和阶段 7 工程图回归均通过。报告：`.test-output/parts-integration-latest.json`、`stage5-integration-latest.json`、`stage7-integration-latest.json`；日志：`parts-*-latest.log`、`parametric-stage5-regression.log`。

参数化模型的浏览器检查覆盖固定版本参数、逐实体对象／面拾取、浅深色、390px 窄卡片、预览加载失败和重试。`scripts/parts-ui.mjs <package.tgz>` 通过官方安装器在隔离 DSH Web profile 回放真实原生零件，检查参数卡、放大、原生引用、按版本下载与重开；结果记录为 `.test-output/parts-ui-latest.json`。它不调用 LLM、不修改用户 Desktop；用户桌面端自然语言连续建模与人工保存仍未验收。

阶段 4 的流程、重现命令和证据边界集中记录在 [阶段 4 验证](stage4-validation.md)。运行目录中的日志、模型、截图与报告不作为源码提交。dev.3 历史通过项与 dev.4 本次界面检查分开记录，后续修改应重新运行适用检查。

FreeCAD 能力探测确认 Part、Sketcher、TechDraw、TechDrawGui 可加载，Assembly 工作台存在，`App::Link` 和 `TechDraw::DrawPage` 可创建；这些早期能力探测不替代后续装配与工程图实际工作流检查。CI 基础配置覆盖三系统，但尚无 Windows/Linux 的真实 FreeCAD 与 Desktop 完整验收。

插件仍声明 DSH `0.2.2-rc.1 || 0.2.2-rc.5`；`dsh.client.platform: web` 复用 Desktop 共享渲染器，宿主 SDK 为 peer 依赖。安装始终使用官方插件管理器或安装版自带 CLI，不修改签名应用或绕过兼容检查。

## 0.5 工作模型修复与稳定性回归

本轮通过 138 项 TypeScript、50 项 Python、29 项浏览器与 7 项安装版 Electron/DSH 运行时契约检查。新增真实后台 `pnpm test:working-model` 验证：同模型只启动一个编辑器，人工保存文件与当前版本的 FCStd 摘要相同，预览身份对应，Agent 成功后原编辑器几何及工作文件更新，dirty 自动覆盖被拒绝，过期选择拒绝，分别选择手动／Agent 后文件统一，Host 离线保存仅恢复一次，Save As 后继续修改同一个新路径。10 个隔离进程的 20 次握手全部为 offscreen 且主窗口不可见，报告 `.test-output/working-model-integration-latest.json`。

实际已安装 Desktop rc.5 的 CLI/renderer 在隔离 profile、经官方安装器验证选择操作与旧会话升级：正文、quote、command、真实 PNG 附件、其他来源引用、重复模型引用、撤销/重做和提交锁均通过；rc.1 同套选择测试也通过。历史回归覆盖无事件表旧数据库迁移、current 工作卡与右栏联动、旧引用保持、固定历史导出、刷新恢复及明确采用历史结果。参数化底板／外壳的工作与历史参数、跨模型隔离也通过。证据分别为 `.runtime/selection-ui-1796221587037/result.json`、`.runtime/selection-ui-1796221609230/result.json`、`.runtime/history-ui-1796222324852/result.json`、`.runtime/parts-ui-1796222249514/result.json`。

恢复测试进一步覆盖回执缺失后又保存、数据库提交失败、已应用但 current 变化、进程死亡且命令未确认、打开/检查失败恢复未保存内容和原生保存提示。这些是实际文件与受控故障测试，不作为用户桌面端或断电实机验收。未改用户 Desktop profile，未运行 LLM，未弹出 FreeCAD 窗口；保持 0.5.0。

## 0.5 复杂模型和长对话回归

本轮 `pnpm typecheck`、构建、149 项 TypeScript、50 项 Python、36 项浏览器及 7 项安装版 Electron/DSH 运行时契约检查通过。真实 FreeCAD 生成 4 孔／36 孔底板和 16 实例／576 孔装配，最大样例 292,800 三角形、16.33 MB JSON；三次进程任务前后的 6 次握手确认 offscreen 且窗口不可见。浏览器同版本 4 并发请求由 4 次变为 1 次；30 卡往返及右栏只下载一次，滚动峰值 3 个 viewer，卸载后的几何／材质／数组计数归零。按面局部缓冲在最大样例实际占 8,903,808 B；旧算法数组计算为 151,922,304 B，不等于 GPU 或整机内存。方法和全部边界见 [预览性能](preview-performance.md)。

连续使用原生测试扩展为“手动保存／Agent 修改／冲突选择 → 导出 → 新会话回导 → 准确孔面引用修改 → 旧引用拒绝 → 重开”，检查原附件与原工作文件不变、新会话独立，13 个隔离进程的 26 次后台握手通过。测试仍用受控 RPC 触发真正的 FreeCAD 保存事件，不作为人手操作验收。

实际 Desktop rc.5 runtime 在隔离 profile、经官方安装验证旧历史与参数化零件的工作／历史预览、请求共享、放大、导出、重开与历史采用；原生草稿再次验证 Shift/Ctrl/空白、正文／引文／命令／附件保留、撤销重做及提交锁。报告为 `.runtime/history-ui-1796226186164/result.json`、`.runtime/parts-ui-1796226255047/result.json`、`.runtime/selection-ui-1796226270757/result.json`。未更改用户实际 Desktop profile、未调用 LLM、未打开可见 FreeCAD；用户自然语言与人工桌面完整验收、其他平台和更广模型规模仍待完成，保持 0.5.0。

## 已知缺口

| 项目 | 当前状态与后续工作 |
| --- | --- |
| 几何选择和草稿双向删除 | 已通过公开 Slot 完整草稿快照与 InputActions 适配完成，实际 rc.1/rc.5 宿主验证普通替换、Shift/Ctrl/空白、正文/quote/command/附件保留、重复引用和撤销/提交锁。批量删除的撤销每引用一步；见 [引用适配](../packages/client/HOST-REFERENCE-API.md)。 |
| 人工接手验收 | 同一文件的保存同步、Agent 更新、dirty 冲突、双重过期选择、Save As 与离线恢复已通过原生后台测试；用户真实 Desktop 人工编辑及新版安装需单独验收。 |
| Agent 建模与修复 | 已有矩形／圆形 XY 草图、拉伸／切除、追加特征及原生圆角／倒角；空间草图、扫掠／放样、通用阵列与一般自主修复未实现。真实桌面自然语言零件建模仍待验收。 |
| 装配、图纸 | 已实现原生固定／旋转装配及固定 A4 三视图工程图，并进行分层验证。任意第三方装配、剖视、公差与自动排版未支持；用户真实 Desktop 使用及完整 AC05／AC06 仍待验收。 |
| 平台覆盖 | macOS 有分层证据；Windows/Linux 尚无完整实测。不能把隔离 Web 或后端集成结果外推为六组客户端/系统通过。 |
| 安装产品化 | 仍需各平台失败恢复、Linux 图形/FUSE 依赖、Windows 解包依赖和兼容已有安装判定。 |
| 大模型与归档 | 已有真实 29 万三角形／16 实例样例及 30 卡资源基准；JSON 首次解析／几何构建、任意更大装配与硬件 GPU 仍需扩展验证。外部依赖归档、空间清理与 Windows 断电实机检查仍待完成。 |

## 阶段位置

阶段 1–3 已打通 macOS 的首条真实桌面建模与引用修改链路，本轮补齐公开接口下的引用删除联动；另外两系统验证仍未完成。阶段 4 的支架人工接手、保存同步、冲突选择、历史续作、取消、有限修复和持久恢复已有实现及分层测试，尚未完成新版真实 Desktop 人工验收与跨平台验收。阶段 5 已进入附件、结构化编辑、导出与界面验证；阶段 6 已推进原生装配链路，阶段 7 已实现固定布局的原生工程图；本轮继续推进阶段 8：旧会话升级兼容、同文件冲突恢复、实际 Desktop 运行时草稿和历史采用链路；本轮补齐真实规模基准、共享请求与离屏资源管理；后续仍需用户真实使用验收、平台适配及更广模型规模／硬件验证。当前不是完整首版发布结论。
