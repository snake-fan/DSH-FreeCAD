# DSH 原生引用编辑适配

当前验证基线：`@deepseek-ai/dsh 0.2.2-rc.1` 和桌面端内置的 `0.2.2-rc.5`。

插件已经使用宿主原生 `SessionInput.insertReference`、`inputTriggers` owner codec 和 `InputState.occurrences` 实现插入、序列化及手动删除后的高亮同步。

公开 `InputActions` 仍没有按引用 occurrence 身份删除的方法。`occurrences.offset/length` 使用 clipboard 坐标；`insertText` 和 `TokenSpan` 使用 detect 坐标。原生编辑器把 reference、command、quote 三种节点都压缩为一个 detect 字符，公开 `InputState` 不含 quote 的位置。不能直接把 occurrence 的坐标传给 `insertText('', span)`。

现在通过宿主的另一项公开合同取得完整坐标信息，已经实现正常点击替换、Shift 加选、Ctrl 减选和空白清空：

1. `ctx.slots.entriesOfSlot('conversation.session')` 的公开 store seat 对应导出的 `ConversationStore` / `ConversationStoreState`。同一 store handle 在相同 session scope 内共享实例，这是 Slot 的正式共享机制。
2. `composer-draft.tsx` 注册一个返回 `null` 的 `conversation.input.dock` observer，共享该 handle，通过公开 `useStore` 只读完整 `DraftSnapshot`。不会出现可见的版本面板或工具栏。
3. 点击时先调用 `inputActions.persistDraft()`，再显式请求 observer 渲染并等待对应 ticket 的 layout effect。这样即使 store 通知按动画帧合并，也能读到此次持久化后的语义内容。没有读取 localStorage 的内部 key。
4. `composer-selection.ts` 在等待前后校验 `draftRev` 与可编辑 phase，校验正文、每个原生 reference、command 和所有 atomic span。将完整 quote / command / reference 坐标压缩成 detect 坐标，按倒序调用公开 `insertText('', span)` 精确移除目标 chip；新增仍使用 `SessionInput.insertReference`。
5. 每一步使用当前 revision 做 CAS。提交锁、等待时输入新文字、会话卸载或语义快照不一致都会拒绝继续。高亮始终来自实际 `InputState.occurrences`，撤销、重做、手动编辑输入框也会同步。

插件不读取或修改 DOM / Lexical 私有字段，不重写整段草稿，不替换原生引用为普通文本，不修改桌面应用签名或 app.asar。重复几何引用按独立 occurrence 删除；非 FreeCAD 来源、无法识别的新格式引用、正文、quote、command 和附件保持原状。

遵循 PRD D2，一次几何 selection 限定同一个模型版本。Shift 在当前版本内加选；开始选择另一模型或版本时替换旧几何 selection。已有引用不会仅因工作模型更新而被悄悄重映射，直到用户主动开始新的选择。

## 验证

`tests/client/composer-selection.test.ts` 覆盖 command / quote / 其他 reference 坐标换算、重复项、非法快照、过期 revision、提交锁以及 observer 卸载。

`tests/dsh-plugin/selection-ui.mjs` 使用官方插件安装流程、独立 `DSH_HOME` 和无 LLM 的历史模型 fixture，在真实宿主 Web renderer 中验证画布操作与原生 chips、真实 PNG 附件、quote、command、其他来源引用、重复引用、原生 undo / redo 和挂起提交保护。设置 `DSH_TEST_DESKTOP=1` 时以 `ELECTRON_RUN_AS_NODE` 启动已安装桌面应用的 CLI，覆盖桌面端实际 rc.5 SDK；不会打开桌面窗口或访问用户 profile。

```sh
DSH_TEST_DESKTOP=1 node tests/dsh-plugin/selection-ui.mjs /absolute/path/to/package.tgz
node tests/dsh-plugin/selection-ui.mjs /absolute/path/to/package.tgz
```

## 可选的宿主改进

在 `InputActions` 或 `SessionInput` 增加原子操作：

```typescript
removeReferences(request: {
  source: string;
  occurrenceIds: readonly number[];
  draftRev: number;
}): boolean;
```

宿主负责在一次 Lexical update 中检查草稿 revision、可编辑 phase、occurrence 是否仍属于该 source，再按原生节点身份移除。任何一项不满足则整批拒绝。操作保留正文、附件、非目标引用和 quotes，作为一次 undo 操作，并同步 InputState 与持久草稿。引用节点身份只在宿主内部解析，插件不访问 Lexical 实例。

当前适配已经能安全编辑引用，但官方 `insertText` 每次调用构成独立 undo 单元，清空多个引用需按对应次数撤销。上述接口可把批量删除合并成一次撤销，并减少共享语义 store 的适配工作。也可进一步扩成 `updateReferences({removeOccurrenceIds, insert, draftRev})`，让整组替换在一个 undo 单元完成。这是后续改进，已不再阻塞 Shift / Ctrl / 空白操作。

必须覆盖的宿主测试：quote 在引用前面、命令 chip 在前面、同一引用出现两次、正文跨行、只删除部分引用、revision 过期、提交锁定、undo/redo、会话切换后旧操作。
