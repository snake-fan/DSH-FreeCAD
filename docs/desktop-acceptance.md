# macOS Desktop 验收记录

日期：2026-12-02。范围：用户已安装的 DSH Desktop `0.2.2-rc.5`，通过官方插件页安装启用 `dsh-freecad 0.1.0-dev.2`。本次使用真实 Agent、FreeCAD 和桌面界面，没有注入测试会话事件或使用 CAD 替身。

## 环境与方法

- macOS arm64；Desktop 内置 Electron `44.7.0` / Node.js `24.21.0`；FreeCAD 官方 `1.1.4`。
- 开发包 SHA-256：`ccfde407745cd6b75458b3395f6193a65082cefb147756fae7c8ad64c75bed07`。
- Desktop profile 下的 `.dsh-freecad` 保存模型、版本和受管安装，不需要另开 Web 服务。
- 自动化工具可读取桌面辅助功能树和截图，并操作部分按钮；键盘输入和画布坐标点击不可靠。因此用户协助发送两条测试消息、点选孔内壁，验收方独立读取实际界面、工具参数及文件。不能将本记录称为完全自动化 UI 测试。

## 桌面建模

**通过。** Agent 调用 `freecad_status`，随后调用 `freecad_create_bracket`，创建宽 40、深 30、高 30、厚 4、孔径 5 mm 的支架。首次运行自动下载、校验并安装 FreeCAD，桌面显示总用时 7 分 20 秒；该耗时包含首次环境准备。

真实 FCStd 包含原生尺寸属性、Sketcher 表达式、两个 Pad 和 Pocket，孔径参数可编辑。发布前桥接完成保存、关闭、重开和几何检查；检查结果为一个有效实体，外形 `40×30×30 mm`，体积 `8881.460183660256 mm³`，孔内壁 `Face6` 半径 `2.5 mm`。只读文件复核确认 FCStd ZIP 完整、参数与表达式存在、摘要匹配版本记录，预览孔内壁顶点半径与几何检查一致。

## 聊天内预览

**通过。** 完成建模后，真实桌面聊天中显示支架的三维模型卡、固定版本号和零件/面/边模式按钮。截图中可见支架与孔的实际几何；修改后出现另一个固定版本的模型卡。

## 放大预览

**通过。** 点击聊天卡的「放大预览」，右侧打开「FreeCAD 模型」面板，显示同一固定版本的更大三维画布。修改完成后，已打开的旧版本面板仍显示 5 mm 模型，聊天中的新卡显示 8 mm 模型。本次未单独验收窗口全屏、拖动旋转、滚轮缩放或右键平移。

## 模型引用与修改

**通过单面引用修改流程。** 用户在「面」模式点选孔内壁并发送改孔指令。真实发送消息携带原生引用序列化信息：模型、固定版本、对象 `MountingHole`、类型 `face`、元素 `Face6`。Agent 先调用 `freecad_inspect` 核对引用，再调用 `freecad_change_hole`；桌面展开工具调用后观察到以下输入：

```json
{
  "versionId": "3ca284f4-de84-4e44-b171-a24361f2de87",
  "diameter": 8,
  "selection": {
    "modelId": "66d823fc-ec8f-41bd-9ace-659af0796d8c",
    "versionId": "3ca284f4-de84-4e44-b171-a24361f2de87",
    "objectId": "MountingHole",
    "elementType": "face",
    "elementKey": "Face6"
  }
}
```

桌面显示 23 秒完成修改，新版本 `2ca43032-1aac-4809-90ed-412eb5b8bbfa` 的父版本指向原 5 mm 版本。工具结果显示孔径 8 mm、一个有效实体、外形不变、体积约 `8758.94 mm³`，并呈现新版本的实际三维预览。

独立只读复核确认：当前版本指针已转到新版本；新 FCStd 的原生 `HoleDiameter=8` 且仍可编辑，表达式和 Pad/Pocket 特征链保留；预览 `Face6` 顶点的实际半径为 4 mm。原 5 mm FCStd 与预览文件的 SHA-256 均与修改前基线完全一致，未被覆盖。两次任务均为 `completed`，错误字段为空。

## 证据定位与限制

- 测试会话：`session-8eb082ab-bc64-4e22-91d1-d738a8a9abc3`。
- 模型：`66d823fc-ec8f-41bd-9ace-659af0796d8c`。
- 原 5 mm 版本：`3ca284f4-de84-4e44-b171-a24361f2de87`。
- 新 8 mm 版本：`2ca43032-1aac-4809-90ed-412eb5b8bbfa`。
- 本地只读文件核验报告：`.test-output/desktop-acceptance-model.json`；运行产物不纳入源码提交。

| 文件 | SHA-256 |
| --- | --- |
| 原 5 mm FCStd，修改前后相同 | `8297f052975a4d58cd75c533eaebaef279a290be050d059b8794f7273b362a40` |
| 原 5 mm 预览，修改前后相同 | `88f715d20db3d4288d0cceb3ccf7a74bdbaa785cc1ccdf0fdca0e03dbb45cf5e` |
| 新 8 mm FCStd | `c30f5c260158a26fc4bc8fff1bd9dae321af60a1ab64b2b617a3dcdf3fe0c60d` |

这验证了当前支架样例在 macOS Desktop 的完整调用链，不代表通用建模、导入导出、装配、工程图或其他操作系统已验收。Shift 多选与 Ctrl 减选/空白清空不在本次实测范围；宿主缺少按原生引用身份删除的公开接口，仍需在输入框删除引用，见 [接口缺口](../packages/client/HOST-REFERENCE-API.md)。
