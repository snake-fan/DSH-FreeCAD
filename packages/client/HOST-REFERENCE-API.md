# DSH 原生引用移除接口缺口

当前适配基线：`@deepseek-ai/dsh 0.2.2-rc.1`。

插件已经使用宿主原生 `SessionInput.insertReference`、`inputTriggers` owner codec 和 `InputState.occurrences` 实现插入、序列化及手动删除后的高亮同步。

公开 `InputActions` 没有按引用 occurrence 身份删除的方法。`occurrences.offset/length` 使用 clipboard 坐标；`insertText` 和 `TokenSpan` 使用 detect 坐标。原生编辑器把 reference、command、quote 三种节点都压缩为一个 detect 字符，公开 `InputState` 不含 quote 的位置。因此插件不能把 occurrence 的坐标直接传给 `insertText('', span)`；那可能删除其他正文或引用。

现阶段需要移除原生引用的操作会明确提示用户先在输入框删除卡片，画布保留高亮以与实际待发引用一致。没有 DOM 操作、整段草稿替换或伪造文本引用。Shift 添加、首次点选、原生删除后同步已实现；Ctrl 减选、空白清空和替换旧选择仍依赖以下接口扩展，不能视为完整验收通过。

## 建议的最小宿主接口

在 `InputActions` 或 `SessionInput` 增加原子操作：

```typescript
removeReferences(request: {
  source: string;
  occurrenceIds: readonly string[];
  draftRev: number;
}): boolean;
```

宿主负责在一次 Lexical update 中检查草稿 revision、可编辑 phase、occurrence 是否仍属于该 source，再按原生节点身份移除。任何一项不满足则整批拒绝。操作保留正文、附件、非目标引用和 quotes，作为一次 undo 操作，并同步 InputState 与持久草稿。引用节点身份只在宿主内部解析，插件不访问 Lexical 实例。

插件随后可以先移除差集，再插入新增引用，完整实现 Shift/Ctrl/空白与草稿双向同步。若需要替换多引用在一个 undo 单元完成，可将宿主接口扩成 `updateReferences({removeOccurrenceIds, insert, draftRev})`，仍由宿主处理节点与坐标。

必须覆盖的宿主测试：quote 在引用前面、命令 chip 在前面、同一引用出现两次、正文跨行、只删除部分引用、revision 过期、提交锁定、undo/redo、会话切换后旧操作。
