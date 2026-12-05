# React 前端架构与模块说明（`chat-demo/`）

`chat-demo/` 是整个客户端的核心状态源与业务逻辑所在，基于 **React 18 + TypeScript + Zustand + rspack** 构建，产物为纯静态文件，既可在浏览器中运行，也可由 macOS 壳通过 `file://` 直接加载。

## 1. 构建与工程配置

- **`rspack.config.ts`**：配置 `builtin:swc-loader` 与 `builtin:lightningcss-loader`，通过 `publicPath: 'auto'` 适配 `file://` 相对路径加载；按 `react-vendor`、`markdown-vendor`、`vendors` 拆分异步/公共 chunk，并在构建期注入 `__API_ORIGIN__` 与 `__APP_VERSION__`。
- **`package.json`**：使用 `oxlint`、`oxfmt`、`tsc` 做静态检查与格式化。

## 2. 应用入口与适配层（`src/app/`）

| 模块 | 职责 |
| --- | --- |
| `App.tsx` | 顶层装配：初始化会话存储、首次无 Key 引导、默认隐私模式入口、低余额/402 提醒、全局浮层（设置弹窗、图片查看器、Toast、右键菜单） |
| `nativeBridge.ts` | macOS WKWebView 双向桥：防抖镜像 Web 状态到原生菜单，执行原生下发的白名单命令，代理剪贴板读写、官方状态 RSS 拉取与全量抹除 |
| `theme.ts` / `theme.css` / `global.css` | 浅色/深色/跟随系统主题变量管理与全局基础样式 |
| `viewport.ts` | 移动端断点判断、虚拟键盘/视口高度适配、阻止页面级意外滚动 |

## 3. 核心服务层（`src/services/`）

### 3.1 API 与流式协议（`services/api/`）

| 模块 | 职责 |
| --- | --- |
| `client.ts` | 封装 DeepSeek HTTPS 请求：`/anthropic/v1/messages` 流式对话、`/anthropic/v1/files` 上传删除、`/user/balance` 余额查询、`/models` Key 校验 |
| `sse.ts` / `parseEvent.ts` | WHATWG 规范的字节流 SSE 解码器与增量事件解析，处理断流中断与 `AbortSignal` 取消 |
| `speech.ts` | ASR 语音转写与 TTS 流式语音合成接口 |
| `errors.ts` / `types.ts` | 错误分类（HTTP、流错误、网络、断流、协议、文件失效提取）与协议类型定义 |

### 3.2 会话、分支与本地存储（`services/chat/`）

| 模块 | 职责 |
| --- | --- |
| `store.ts` | 对话核心 Zustand store：管理会话列表与 LRU 详情缓存（上限 5 条）、流式生成与 rAF 节流刷新、文件失效自动重传、自动标题、**每对话独立设置快照同步**、**上下文压缩（`compressSession`）**、**隐私模式状态隔离** |
| `compaction.ts` / `handoff.ts` | 共享三档压缩配额配置；跨平台通用摘要导出服务（流式生成结构化摘要并拼装交接提示词，支持未打开会话） |
| `branches.ts` | 对话树与分支管理：线性历史规范化、沿 `selectedChildId` 提取当前可见路径、兄弟版本索引缓存、编辑/重新生成挂接新分支 |
| `reply.ts` | 流式事件归并（思考/正文/引用/工具调用）、续写条件判断、将本地分支消息转换为 API 请求 `messages`（过滤安全拒绝与模板消息） |
| `db.ts` | IndexedDB（`chat-demo` v11）封装：分离 `sessions` 与 `sessionSummaries`（启动只读摘要）、`files` 附件原件引用计数清理、`sessionsStaging`/`filesStaging` 导入暂存原子替换 |
| `drafts.ts` | 按会话 ID（含新对话 `null`）保存文本草稿与待上传附件 |
| `view.ts` | 从助手回复块推导 UI 渲染视图：聚合思考步骤、搜索/开页/查找/读链接工具时间线、生成带编号的 `[citation:N]` 引用来源 |
| `backup.ts` / `history/` | 导入导出队列串行化；支持导出 `export_format_version: 3` ZIP（含 `compaction` 扩展状态）及流式校验导入、冲突扫描与逐会话合并 |
| `latestReminder.ts` / `sessionGroups.ts` / `describe.ts` | 请求时间/地点元信息拼接、侧栏时间分组、报错/中断状态文案映射 |

### 3.3 业务能力服务（`services/*.ts`, `services/markdown/`, `services/speech/`）

| 模块 | 职责 |
| --- | --- |
| `settings.ts` | `localStorage` 持久化配置管理：多 API Key（上限 20）、模型切换、系统提示词与预设、采样参数、安全审核、个性化提示词拼装（`composePersonalizationPrompt`）、“我的”信息与记忆拼装（`composeMePrompt`） |
| `profiles.ts` | 多配置式（Profile）管理：独立设置空间的创建/切换/重命名/删除，以及基于 PBKDF2-SHA256 + AES-GCM 的 `.dsprofile` 加密导入导出 |
| `memory.ts` | 长期记忆辅助：流式「与记忆对话」（解析 `<memory>` 草稿）及「从对话总结记忆」（基于 `highlights` + `memory` 标签提取，不写回原会话） |
| `tokenEstimate.ts` | 按官方比例估算文本与路径 Token（中文 ≈0.6、其他字符 ≈0.3），提供 `1M - 80K` 预算及 70%/85%/95% 三档告警阈值 |
| `usage.ts` | 按 Key 隔离记录 Token、缓存命中/创建、工具调用与 ASR/TTS 流水，按北京时间峰谷时段（工作日 9–12 / 14–18 峰时 2×）估算费用与近 N 天汇总 |
| `archiveCrypto.ts` | 归档文件加解密容器（`DSAR` 头 + PBKDF2-SHA256 21 万次 + AES-GCM-256），用于 `.dsarchive` 加密导出与解密导入 |
| `attachments.ts` / `uploadExts.ts` | 附件白名单校验、并发队列上传（上限 3）、超限图片检测与重传 |
| `status.ts` | 拉取并解析 `status.deepseek.com/feed.rss` 服务健康状态（macOS 原生优先代取，Web 直连） |
| `clipboard.ts` / `location.ts` | 原生/浏览器剪贴板统一读写；中国省市与全球地区位置数据 |
| `markdown/` | 基于 `micromark` + `mdast` 的 Markdown AST 解析、`PrismJS` 按需语言高亮、`KaTeX` 异步公式渲染、`Mermaid` 严格模式串行渲染 |
| `speech/` | `AudioContext` 流式 PCM 朗读调度（`readAloud.ts`）与麦克风录音编码（`recorder.ts`） |

## 4. UI 组件层（`src/components/`）

| 目录 | 核心组件与职责 |
| --- | --- |
| `sider/` | 侧栏布局（桌面固定/折叠态 + 移动端抽屉）、按时间分组的 `SessionItem`（含三点菜单：对话设置、记忆总结、重命名、本地存档导出、通用摘要导出、删除）、`SessionHandoffModal`、配置式快速切换、服务可用性弹窗、峰谷时段角标 |
| `session/` | `SessionView`、`Welcome` 欢迎页、`SessionSettingsDialog`（每对话独立设置面板）与 `NewChatSettingsModal`（开启新对话前置配置及从其他对话平台导入背景摘要并自动生成标题） |
| `chatInput/` | 自适应 `ChatInput`（IME 组合保护、快捷设置条、窄屏自动折叠、附件拖拽/粘贴、语音输入与频谱）、`SessionStatsBar`（耗时/TTFT/TPS、Token 与花费、上下文环形进度及压缩/取消压缩） |
| `messages/` | `MessageList`（rAF 贴底跟随与版本切换锚点保持）、`UserMessage`、`AssistantMessage`、`ReplyArea`（思考与搜索步骤折叠区）、`BranchSwitcher`、`CompactionCard`（可展开压缩摘要卡片）、复制与朗读按钮 |
| `settings/` | `SettingsDialog`（配置式 / 通用 / 我的 / 个性化 / 模型 / 计费中心 / API Key / 数据管理 / 关于）、`ExportDialog`（多条件筛选导出向导）、`ImportWizard`（冲突比对与逐项合并向导）、`MemorySummaryModal`、`BillingCenter` |
| `markdown/` | `Markdown`、`MarkdownAstRenderer`（防 HTML 注入纯文本化）、`CodeBlock`、`MathFormula`、`MermaidDiagram`、`useThrottleMarkdownRender`（按渲染耗时动态节流） |
| `files/` | `ImageViewer`（内置原图查看器：滚轮缩放、拖拽平移、双击重置、保存）、`FileCard`、`useFileView` |
| `search/` | `SearchPanel`（右侧抽屉展示全部搜索/阅读来源）、`CitationLink`（正文角标悬停预览）、`HoverCard`、`SourceCard` |
| `privacy/` | `PrivacyBanner`（顶部隐私模式入口与退出提示条） |
| `base/` | 通用基础组件：`Modal`、`Menu`、`Select`、`Switch`、`Button`、`IconButton`、`Tooltip`、`Toast`、`AppContextMenu`（自实现仅限输入区与消息正文的客户端右键菜单） |

## 5. 国际化与隐私设计要点

- **国际化（`src/i18n/`）**：支持 `zh-CN` 与 `en-US` 双语词条与模板插值，切换语言会同步更新原生菜单栏语言。
- **隐私模式**：开启后在内存中运行临时会话，不落 IndexedDB、不记录 `usage` 流水、禁用附件上传与导出；进入时保存并临时关闭联网与安全审核，退出时还原。
