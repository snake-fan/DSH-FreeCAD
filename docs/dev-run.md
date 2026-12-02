# 隔离 DSH Web 加载验证

本记录面向开发者，验证目标是把打包后的插件加载到真实 DeepSeek Harness Web profile。使用项目内的独立 `DSH_HOME`；无需模型 API Key，也不读取或修改用户默认 DSH profile。功能范围和缺口见 [development-status.md](development-status.md)。

## 构建与安装

在项目根目录执行：

```sh
pnpm install
pnpm pack:dev
```

`pack:dev` 会输出带内容哈希的 tarball 路径。用该完整路径安装：

```sh
DSH_HOME="$PWD/.runtime/dsh" dsh plugin --profile web add "$PWD/.runtime/packages/dsh-freecad-0.1.0-dev.1-<hash>.tgz"
```

同一个开发版本反复覆盖同名 tarball 时，包管理器可能复用旧安装内容。实测曾导致已修复的 OrbitControls 仍从旧包加载；内容哈希路径可避免这一问题。

等待安装命令退出后再启动 DSH。可对比根目录 `dist/client.js` 与 `.runtime/dsh/profiles/web/node_modules/dsh-freecad/dist/client.js` 的 SHA-256，确认实际安装内容一致。

## 启动与访问

```sh
DSH_HOME="$PWD/.runtime/dsh" \
DSH_FREECAD_DATA_DIR="$PWD/.runtime/web-freecad" \
dsh --profile web --host 127.0.0.1 --port 0 --no-open
```

用终端打印的带临时 token 的本机 URL 打开页面，完成浏览器认证。该 token 不应写进文档或提交记录。`--port 0` 会选择可用端口，停止前台进程即可结束测试服务器。

插件使用 Connection 的认证 exact Fetch 路由，预览地址为 `/api/freecad/preview`，保留标准 RPC envelope。DSH 的 `/api` singleton interceptor 由宿主 Typert 使用；插件不能占用它。浏览器模块由 DSH 的 `/plugins/??…` 资源合并路由加载，不是固定 `/plugins/dsh-freecad/client.js` 路径。

## 真实会话 UI 回放

先运行真实 FreeCAD 集成测试，生成 `.test-output/integration-latest.json`。随后将 `pack:dev` 输出的包路径传给独立测试：

```sh
pnpm test:integration
node tests/dsh-plugin/web-smoke.mjs .runtime/packages/dsh-freecad-0.1.0-dev.1-<hash>.tgz
```

测试自动创建新的 `.runtime/dsh-web-<timestamp>/`，其中包含隔离 profile、复制的真实 CAD 版本、启动日志和结果 JSON。它通过官方 Session API 回放两轮规范的 `assistant/message → tool/call → tool/result`，不调用 LLM。浏览器验证欢迎页保存、会话内两个固定版本预览、右栏放大、点面生成原生引用和刷新恢复；结束时自动停止服务器。

macOS 默认使用系统 Chrome。其他环境可通过 `CHROME_PATH` 指定 Chrome 路径，或安装 Playwright Chromium。生成的 `inline.png`、`expanded.png`、`reference.png`、`result.json` 是当前执行的证据；失败时另存 `failure.png`。

## 验证记录

2026-12-02，在 macOS arm64、DSH `0.2.2-rc.1`、系统 Chrome 中完成，测试包为 `dsh-freecad-0.1.0-dev.1-df67168eb517.tgz`。这是 **native tool 结果的无 LLM 回放**；真实 CAD 建模本身由独立 FreeCAD 集成测试覆盖。

- 干净 profile 安装成功，欢迎页“继续”能保存；4 个 FreeCAD 工具 schema 均注册，客户端模块加载成功，浏览器错误为零。
- 聊天中呈现 5 mm 与 8 mm 两个固定版本卡片。预览分别请求对应 versionId，均返回 HTTP 200。
- 点击“放大预览”后右栏出现可交互模型；聊天与右栏同时保留，刷新后两个历史卡片仍存在。
- 在右栏点选竖直面后，原生输入框出现 `@ MountingHole · Face8`；聊天和右栏同步高亮该面，未发送消息。
- 最新执行证据位于 `.runtime/dsh-web-1796188256103/`；测试自动结束服务器和浏览器。
- 另将 `.runtime/dsh-web-1796188176783/` 的宿主完全停止后重启，持久化会话冷读恢复为两个卡片且无浏览器错误；结果记录在该目录的 `cold-replay-result.json`。

实测修复了包安装缓存、Three.js addon 漏打包、抢占 Typert interceptor、Conversation Location key 与 Definition kind 不一致等接线问题。另将宿主 SDK 从普通依赖改为 peer 依赖：普通依赖曾引入第二份 `dsh-app-boot`，导致 Welcome 保存时查询不到宿主模块私有的 Include 状态。干净原版基线和修复后插件 profile 均保存成功。
