# Super DeepSeek 项目文档

Super DeepSeek 是一个面向 macOS 的本地优先（Local-First）DeepSeek 第三方客户端，由静态 React 前端与原生 AppKit + WKWebView 壳组成，无自建后端服务。

## 目录

| 文档 | 内容范围 |
| --- | --- |
| [前端架构与模块说明](frontend.md) | `chat-demo/` 的目录分层、核心服务（API/SSE、会话存储、压缩、记忆、配置式、计费）与 UI 组件模块 |
| [macOS 原生壳与工具链](macos-app.md) | `macapp/` 的 WKWebView 容器、原生菜单双向桥、全量抹除、自检、DMG 打包，以及 `tools/` 审计工具 |
| [通用对话导出（跨平台接力）设计](handoff-export-design.md) | 独立于本地归档的“跨大模型接力摘要导出”功能设计（复用到三档压缩、提示词封装、Markdown/剪贴板导出 UI） |
| [v4.8 发布说明](RELEASE-v4.8.md) | 当前版本功能亮点、安装与校验信息 |

## 总体架构

```text
chat-demo/ (React 18 + TypeScript + rspack + Zustand)
   └─ 编译输出静态资源 dist/
         │  (file:// 本地加载，不启动 HTTP 端口)
         ▼
macapp/ (Swift AppKit + WKWebView)
   ├─ 窗口、原生菜单双向桥 (NativeMenuController)、文件选择/保存面板、麦克风授权
   ├─ 独占 WebKit 存储：~/Library/WebKit/local.deepseek.chat
   └─ 直接通过 HTTPS / SSE 请求 api.deepseek.com
```

## 源码规模统计

统计仅包含仓库自有源码（排除 `node_modules`、`dist`、`build`、`.git`、`icon.iconset`、生成/声明文件 `.d.ts` 及文档）：

| 部分 | 文件数 | 总行数 | 非空行数 | 说明 |
| --- | ---: | ---: | ---: | --- |
| `chat-demo/src`（前端源码） | 183 | 32,908 | 30,460 | `.ts` 69 个（13,801 行）、`.tsx` 67 个（10,993 行）、`.css` 46 个（8,101 行）、`.html` 1 个（13 行） |
| `chat-demo/rspack.config.ts` | 1 | 120 | 115 | rspack 构建与分包配置 |
| `macapp/`（macOS 原生壳与打包） | 8 | 1,512 | 1,370 | `.swift` 4 个（1,384 行）、`.sh` 2 个、`.py` 1 个、`.plist` 1 个 |
| `tools/`（归档审计与合并工具） | 8 | 2,140 | 1,969 | `.swift` 6 个（1,936 行）、`.py` 1 个、`.sh` 1 个 |
| **合计（核心应用代码）** | **192** | **34,540** | **31,945** | 不含 `tools/` 与 `.d.ts` |
| **合计（含 `tools/`）** | **200** | **36,680** | **33,914** | 仓库全部自研源码 |
