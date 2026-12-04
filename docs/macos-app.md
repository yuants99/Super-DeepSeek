# macOS 原生壳与工具链文档（`macapp/` & `tools/`）

`macapp/` 使用 Swift 5 + AppKit + WebKit 将 `chat-demo/dist` 封装为自包含的原生 macOS 应用（目标平台 `arm64-apple-macos12.0`），不启动任何本地 HTTP 服务器或监听端口。

## 1. 原生壳模块（`macapp/`）

| 文件 | 职责 |
| --- | --- |
| `App.swift` | 应用入口与 `AppDelegate`：单实例互斥、构建原生窗口与主菜单、加载 `web/index.html`、WebKit 代理（导航/外链、文件选择、麦克风权限、下载保存）、全量数据抹除及 `--selftest` 自检 |
| `NativeMenu.swift` | 原生菜单控制器与双向桥接（`NativeMenuController`）：动态维护「对话 / 模型 / 配置式 / 设置」四个顶级菜单及快捷键，接收 Web 状态并下发白名单命令 |
| `Info.plist` | 应用元信息（`BundleIdentifier: local.deepseek.chat`、版本、`NSMicrophoneUsageDescription`） |
| `build.sh` | 打包脚本：复制 `Info.plist` 与图标、编译 Swift 二进制、嵌入 `../chat-demo/dist` 到 `Contents/Resources/web` 并执行 ad-hoc 签名 |
| `make_icon.swift` | 矢量绘制应用图标并生成 `AppIcon.icns` |
| `make_dmg.sh` / `dmg-settings.py` / `make_dmg_bg.swift` | 生成带安装引导背景（1x / @2x）的分发 `.dmg` 镜像 |

### 1.1 原生容器行为要点

- **`file://` 本地运行与独占存储**：以 `allowingReadAccessTo: webRoot` 直接加载包内网页；WebKit 数据固定存放在 `~/Library/WebKit/local.deepseek.chat`，按 Bundle ID 归属，移动 `.app` 路径不会丢失数据。
- **单实例控制**：启动时检测同 Bundle ID 的已有进程，若已运行则激活原窗口并退出当前实例，避免多窗口并发写同一 IndexedDB。
- **客户端化右键菜单与手势**：`AppWebView` 移除了重载、前进/后退、检查元素等浏览器菜单项（具体编辑/复制右键菜单由前端 `AppContextMenu` 接管），同时禁用双指捏合缩放和左右滑动后退手势。
- **外链与下载隔离**：`http`/`https`/`mailto` 外部链接和 `target=_blank` 统一交给 `NSWorkspace.shared.open` 唤起系统默认浏览器；`<a download>` 与 Blob 导出通过 `WKDownloadDelegate` 弹出原生 `NSSavePanel` 保存到用户选定目录。
- **权限放行**：仅当 `WKSecurityOrigin.protocol == "file"` 时放行麦克风请求，再由 macOS TCC 以本 App 身份向用户弹窗授权。
- **全量抹除**：收到前端 `wipeAllData` 消息后，清理 `WKWebsiteDataStore` 全量网站数据、重置 `UserDefaults`、提示用户退出后删除本地 WebKit/Cache/Preferences 等残留目录。

### 1.2 原生菜单与 Web 双向桥接

- **数据流向**：Web 端为唯一状态源；原生端不持久化业务状态。
- **Web → Native（`window.webkit.messageHandlers.nativeMenu.postMessage`）**：
  - `ready`：前端初始化就绪，原生端 flush 队列中挂起的菜单命令。
  - `state`：同步语言、当前是否有会话/Key、是否流式生成中、思考/联网/模型/安全审核、提示词预设列表、配置式列表与选中状态。
  - `clipboardRead` / `clipboardWrite`：绕开 `file://` 下浏览器剪贴板权限限制，直接读写系统 `NSPasteboard`。
  - `fetchStatus`：由原生 `URLSession` 代取 `https://status.deepseek.com/feed.rss` 并回传 XML，规避浏览器 CORS 限制。
  - `wipeAllData`：触发原生全量数据抹除流程。
- **Native → Web（`window.__nativeBridge.execute(...)`）**：支持新对话（`⌘N`）、思考档位（`⌘⌥1–4`）、联网（`⌘⇧L`）、压缩上下文（`⌘⇧K`）、模型切换、系统提示词预设、安全审核、配置式切换及打开指定设置页（`⌘,`）。

### 1.3 自检模式

- `--selftest`：无窗口校验安全上下文、麦克风与文件选择 Delegate selector、原生桥就绪状态及 IndexedDB 跨进程持久化。
- `--selftest-download`：配合 `DS_DOWNLOAD_DIR` 验证 Blob `<a download>` 到 `WKDownloadDelegate` 落盘链路。

## 2. 构建与运行命令

```sh
# 1. 构建前端静态产物
cd chat-demo && pnpm build

# 2. 编译打包 macOS App（输出 macapp/build/Super DeepSeek.app）
cd ../macapp && ./build.sh

# 3. 打包分发 DMG（需已安装 dmgbuild）
./make_dmg.sh
```

## 3. 归档审计与合并工具（`tools/`）

用于独立校验和合并 `export_format_version: 3` 的会话导出 ZIP 包（纯离线 CLI，不参与 App 运行时打包）：

| 文件 | 职责 |
| --- | --- |
| `Zip.swift` | 自实现 ZIP32 流式读取（STORE/DEFLATE）、CRC32 校验与 ZIP 写入 |
| `Schema.swift` | 与前端 `schema.ts` 等价的严格 JSON 结构、片段与日历时间校验 |
| `Audit.swift` | 扫描容器条目顺序、索引一致性、消息树完整性及附件核对 |
| `Diff.swift` | 按“树节点索引路径 + 内容哈希”跨包对齐比对（不依赖重编号后的消息 ID） |
| `Merge.swift` | 以高保真包为母本按路径合并缺失分支与图片并集，重建索引 |
| `Main.swift` / `run.sh` | 串联审计与合并流程，输出 `审计报告.md` 与 `summary.json` |
| `verify_import.py` | 独立 Python 脚本，模拟前端导入规则进行单包交叉验证 |
