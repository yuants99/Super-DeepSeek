# 通用对话导出（跨平台接力摘要导出）设计方案

## 1. 背景与定位

当前客户端已有两处导出能力，核心目的均为**本客户端内的全量保真备份与迁移**：
- 「设置 → 数据管理 → 导出向导（`ExportDialog`）」：批量导出 `.zip` / `.dsarchive`（含消息树、图片原件与 `compaction` 扩展字段）。
- 「会话菜单 → 导出对话（`SessionExportDialog`）」：单会话导出 `.zip` / `.dsarchive`。

本设计新增的**通用对话导出**面向完全不同的场景：**跨产品/跨大模型接力续聊**。用户可从任意单个会话的菜单触发，将整段对话按强度压缩为结构化 Markdown 摘要，并附带面向下一个 LLM 的“交接提示词（Handoff Prompt）”，支持一键复制或导出为 `.md` 文件，直接粘贴或上传到其他 C 端大模型（如 ChatGPT、Claude、Gemini、官方 DeepSeek 网页等）开新窗口继续对话。

---

## 2. 功能与交互设计

### 2.1 入口与菜单区分

在侧栏 `SessionItem.tsx` 的三点菜单中，明确区分两种导出语义：

| 菜单项 | 建议文案（中 / 英） | 作用说明 |
| --- | --- | --- |
| 原有单会话导出 | `导出存档 (.zip)` / `Export Archive (.zip)`（或保持现有 `导出对话` 加副标说明） | 导出本客户端专用的完整对话存档与图片原件 |
| **新增通用导出** | **`导出通用摘要` / `Export Handoff Summary`** | 生成带交接提示词的 Markdown 文档，用于迁移到其他 AI 继续对话 |

> 隐私模式说明：通用摘要导出不修改原会话、不写库，即使在隐私模式或已打开的普通会话均可按内存/DB 读取上下文；唯一前提是配置了可用的 API Key（通过 `ensureApiKey()` 检查）。

### 2.2 复用三档压缩强度

直接复用上下文压缩的 `COMPRESSION_LEVELS` 配置（从 `store.ts` 抽离到共享模块或导出为常量），默认选中用户当前设置中的 `modelSettings.compression`：

| 档位 | 目标比例（`ratio`） | 输出上限（`cap`） | 下限 | 适用场景 |
| --- | :---: | :---: | :---: | --- |
| **轻（`light`）** | 12% | 6,000 tokens | 512 | 长技术讨论、代码方案，保留较多细节与参数 |
| **均衡（`balanced`）** | 8% | 4,000 tokens | 512 | 默认推荐，兼顾上下文完整度与新窗口上下文开销 |
| **激进（`aggressive`）** | 5% | 2,500 tokens | 512 | 超长对话只保留核心目标、决策与待办结论 |

每次生成时动态计算 `max_tokens`：
```ts
const maxTokens = Math.min(config.cap, Math.max(512, Math.round(inputTokens * config.ratio)))
```

### 2.3 独立导出弹窗 UI（`SessionHandoffModal`）

设计为独立弹窗组件，不混入 `SessionExportDialog`，避免用户对 `.dsarchive` 加密与跨平台 Markdown 混淆。弹窗采用三段式布局：

1. **配置区（生成前 / 随时可调）**
   - **压缩强度选择**：三选一卡片/分段按钮（轻 / 均衡 / 激进），展示当前对话估算输入 Token、对应档位预计摘要上限，以及当前使用的模型名称。
   - **附加说明（可选，单段输入）**：允许用户用一段话补充摘要重点或要忽略的内容（最多 500 字，支持语音输入），作为最高优先级指引交给摘要模型，不引入多轮交互复杂度。
   - **交接选项**：
     - 勾选「包含给下一位 AI 的接力引导提示词」（默认开启；关闭则只输出纯对话摘要）。
     - 交接模板语言：默认跟随应用 `locale`（或提供 `中文 / English` 切换）。
   - **生成按钮**：打开弹窗后由用户确认档位再点击「生成摘要」（避免误触菜单立即消耗 API Token）；生成后变为「重新生成」，切换档位后可直接重新生成覆盖预览。

2. **预览与编辑区（流式展示）**
   - 请求发起后实时流式渲染/展示生成的文本，支持滚动查看；提供「取消生成」按钮（立即 `abort()`）。
   - 生成完成后，主体为**可编辑的等宽/文本域或“预览 / 原文编辑”切换**，方便用户在导出前手动删改敏感信息或补充最后一句新指令。
   - 状态栏实时显示最终导出文档的 **字符数** 与 **估算 Token 数**（复用 `estimateTextTokens`）。

3. **导出操作区（Footer）**
   - **「复制到剪贴板」**：调用 `writeClipboard(finalMarkdown)`（macOS 走 `NSPasteboard`，浏览器走 Clipboard API），复制后提示 `Toast` 成功，**不自动关闭弹窗**，方便用户同时留存文件。
   - **「导出为 Markdown」**：生成 `Blob([finalMarkdown], { type: 'text/markdown;charset=utf-8' })`，通过 `<a download>` 触发下载；在 macOS 壳中由 `WKDownloadDelegate` 自动弹出系统原生保存面板。
   - 文件名规则：`{清理非法字符后的对话标题}-handoff-{YYYY-MM-DD}.md`（无标题时回退为 `deepseek-chat-handoff-YYYY-MM-DD.md`）。

---

## 3. 提示词与输出结构设计

### 3.1 摘要生成 System Prompt（给当前 DeepSeek 模型）

与上下文压缩的提示词区分：客户端内部压缩偏重“自己接着续写”，而跨平台交接需要**零上下文的新模型能看懂完整来龙去脉**，因此要求模型按固定 Markdown 结构输出，且严禁编造：

- **必须保留**：
  1. 用户的核心目标、角色背景与明确约束（技术栈、偏好、禁忌）。
  2. 已经确认的事实、最终结论与关键决策（以及被否决的方案与原因，避免新模型重走弯路）。
  3. 关键实体：文件路径、函数/符号名、配置项、网址链接、核心代码片段或关键命令。
  4. 当前进度与未完成事项（下一步要做什么、悬而未决的问题）。
- **必须过滤**：寒暄、试错过程中的废话、重复表述；对对话中不确定或未验证的内容明确标注「不确定 / 待确认」。
- **格式要求**：使用清晰的二级/三级 Markdown 标题与列表，直接输出摘要正文，不要额外输出开场白或结语。

### 3.2 跨平台交接模板（给下一个 LLM 的前置 Prompt）

生成的摘要正文外层由客户端本地拼装标准交接说明（用户勾选开启时附加）：

**中文模板示例**：
```markdown
> **跨平台对话交接说明（请阅读后再回复）**
> 以下内容是我从另一个 AI 对话中导出的结构化上下文摘要，用于在当前新对话中延续此前的工作。
> 请你：
> 1. 将下方摘要视为我们已知的前置背景与既定约束，直接在此基础上继续协作；
> 2. 严格区分摘要中「已确认事实」与「待办/不确定项」，不要自行脑补摘要未提及的历史细节；如有必要，先向我确认关键缺口；
> 3. 如果我在下方直接附带了新问题，请直接回答；如果尚未附带新问题，请先用 2–3 句话简要确认你已理解当前目标与进度，并询问下一步指示。

---

# 对话背景摘要：{对话标题}

- **导出时间**：{YYYY-MM-DD HH:mm}
- **原始规模**：共 {rounds} 轮对话（摘要强度：{轻 / 均衡 / 激进}）

{模型生成的结构化摘要正文}

---

> **我的后续需求 / 新问题**（可直接在此下方输入，或另起一条消息发送）：
```

英文模板保持对称结构与语义。

---

## 4. 数据读取与技术实现要点

### 4.1 抽取通用摘要服务（`services/chat/handoff.ts`）

1. **会话加载（兼容未打开的会话）**
   - 不能仅依赖 `sessionCache`（`compressSession` 仅处理当前打开的会话），需效仿 `memory.ts` 的 `extractMemoryFromSession`：优先读 `sessionCache[sessionId]`，未命中时调用 `db.loadSession(sessionId)`，避免侧栏对未打开会话点导出时失败。
2. **上下文路径与既有压缩处理**
   - 默认通过 `getVisibleMessages(session)` 提取当前选中分支的完整可见消息，通过 `getContextRounds` 检查有效轮数（至少 1 轮有效问答即可导出）。
   - 若会话已存在 `compaction`：
     - **策略（推荐）**：只要总估算 Token 在上下文预算（`CONTEXT_BUDGET`）以内，优先使用完整可见消息 `path` 重新生成，确保跨平台交接不因历史二次压缩而丢细节；若原会话超长（接近或超过预算）或用户主动选择，再回退为 `compaction.digest` + 压缩点后的增量消息。
3. **无副作用与流式可控**
   - 不写入 `session.compaction`、不修改 `updatedAt`、不写库。
   - 接收 `AbortSignal` 与 `onChunk(text)` 回调；生成完成后（非隐私模式下）调用 `recordUsage` 记录一次合成用量（例如 `'handoff-export'` 或沿用当前模型流水），计费中心可准确统计本次生成花费。
   - 不开启思考（`thinking: { type: 'disabled' }`）、不声明联网工具（`tools: []`），保证输出纯净且响应迅速。

### 4.2 模块改动清单（预期实施范围）

| 文件 | 改动类型 | 说明 |
| --- | --- | --- |
| `src/services/chat/compaction.ts`（或保留在 `store.ts` 导出） | 抽出共享常量 | 抽离 `COMPRESSION_LEVELS` 常量供 `store.ts`、`ModelSettings.tsx` 与 `handoff.ts` 共用 |
| `src/services/chat/handoff.ts` | 新增 | 实现 `exportSessionHandoff()` 流式摘要生成与 `composeHandoffMarkdown()` 交接模板拼装 |
| `src/components/sider/SessionHandoffModal.tsx` | 新增 | 档位选择、流式预览/编辑、字数与 Token 统计、剪贴板复制、`.md` 文件导出 |
| `src/components/sider/SessionItem.tsx` | 修改 | 在三点菜单中增加「导出通用摘要」入口并挂载 `SessionHandoffModal` |
| `src/i18n/zh.ts` / `en.ts` | 修改 | 补充菜单项、档位说明、弹窗操作与 Toast 的中英文词条 |
| `macapp/` | 无需改动 | `.md` 的 Blob `<a download>` 已由现有 `WKDownloadDelegate` 原生保存面板完整支持；剪贴板复制自动走 `nativeBridge.writeClipboard` |
