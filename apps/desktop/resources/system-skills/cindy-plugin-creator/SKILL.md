---
name: cindy-plugin-creator
description: Create, resume, edit, debug, package, or publish Cindy plugins (.cindy packages with ghost.json), in ordinary chat or Create with Cindy. Use again for follow-up changes to a plugin, its native controls, or its manifest. Use for host API questions; not for creating standalone Skills or simply using an installed plugin.
metadata:
  short-description: Create or update a Cindy plugin
---

# Cindy Plugin Creator

Build a Cindy plugin from the user's request, or update an existing plugin. This Skill and its references are the authoring documentation shipped with the current Cindy host. Start by identifying the plugin's execution host and pinning its source to a verified tag or commit; use the shipped contracts and matching source together. Keep the user's language for discussion.

## Workflow

1. Read [host version and source verification](references/plugin-source-verification.md). Identify the Cindy computer that will execute the plugin, obtain its version through available read-only host information, and resolve that release's tag or the build's source commit in the official repository. Trace each public entry point you need into the host implementation at that exact commit. For usage, quota, models, routing, or UI, verify which providers, routes, devices, surfaces and permissions the host actually covers and how it reports missing support or data. Reuse its existing tools, routing and UI primitives. Avoid plugin-side provider or plan-name special cases and parallel implementations of existing host capabilities. If the version or source cannot be verified, follow the reference's fallback and state the limitation.
2. Before scaffolding or editing, use the [design preflight (§0)](references/plugin-design.md) in an ordinary chat as well as in Create with Cindy. Read the [authoring overview](references/plugin-overview.md), [structure](references/plugin-structure.md), and [manifest and capabilities](references/plugin-manifest.md). From the current request, earlier decisions, and the existing `ghost.json` and source, write down the agreed outcome, the declaration or API that produces it, and the observable result to check. Keep this in the existing conversation or plan so the next edit can recover it after a handoff or context compaction. Recheck only the contracts affected by this turn and ask only about a missing decision that affects the outcome.

   - **First use.** Identify who needs the plugin, their goal and one request or action that gives them a visible result. Record how users find and open it, which setup is required, and whether the entry stays visible when idle or empty.
   - **Permissions and verification.** Record what runs in an Agent tool call, what runs autonomously, which permissions each needs, and how to verify the intended behavior.
   - **Language and theme.** Record the supported locales and how to verify the UI in Light and Dark modes.
   - **Plugin list and details icon.** Follow the [choice and recovery rules (§7.1)](references/plugin-packaging.md#71-图标来源与用户选择) before editing. A new plugin needs a recorded choice. On a follow-up, carry forward a known pending choice as well as settled choices. The composer button icon is a separate visual decision.

3. Before writing code, read the [sandbox boundaries](references/plugin-sandbox.md) and [packaging workflow](references/plugin-packaging.md). Read the capability references below as needed; do not load the whole manual at once.
4. For a new plugin in a blank location, prefer `ghost_forge_scaffold` with the appropriate `plain`, `agent-action`, `node-json-rpc` or `node-mcp` template, then edit the generated files. When adding a new plugin to an existing plugin repository, follow that repository's directory layout and contract tests. For either path, use a separate authoring directory outside installed plugins and host-managed state. Use `schemaVersion: 3`, set `minCindyVersion` per the manifest reference, and check `locales` against the agreed languages (`en` is required when `locales` is declared). Apply the chosen icon source with consent before image generation. Leave `icon` unset for the Cindy default symbol. For updates, preserve the plugin's identity, data and compatible behavior and carry out the recovered icon decision.
   - Follow [listing guidance (§2.0)](references/plugin-manifest.md#20-插件简介与详情). Give users one sentence in `description`. Write separate discovery cues in `whenToUse` for Agent-facing plugins. Add `readme` only when it helps someone decide or get started. Replace template copy with the actual behavior.
5. Implement the requested behavior and run source checks against the agreed result. Before packing, installing or publishing, [review the localized listing and first use (§7.2)](references/plugin-packaging.md#72-打包安装与验证). When adding or changing a native composer button or the plugin list icon, use the Forge source check in that section before packaging or direct installation. Compare the returned position, label, action and list icon with the design. Fix any mismatch within the agreed scope before delivery. After an authorized install, exercise the real entry point, including the agreed locales and Light and Dark modes for UI. For `subscribe.topics` or `controlPoints`, use [`ghost_forge_simulate` (§4.6.5)](references/plugin-forge-simulation.md) with the exact install receipt `instanceId` to check delivery, approval, selection and failure, then exercise the real handler. Follow the grant boundaries for Agent tool calls and autonomous plugin actions. Use [tool discovery](references/plugin-tool-discovery.md) and [manuals](references/plugin-manual.md) as needed.
6. Choose the [Forge delivery path (§7.2)](references/plugin-packaging.md#72-打包安装与验证) from the user's request. Use `ghost_forge_pack` for a `.cindy` artifact. When installation or update is requested in the current Cindy instance, call `ghost_forge_install` directly. It validates and packs the current source itself. For another independently running Cindy instance, pack and import into that instance. Report the actual outcome, what was tested and what remains unverified. For publication, follow [public marketplace publication and attribution (§7.3–7.4)](references/plugin-packaging.md#73-向公开市场发布插件) or [publication to the current organization (§7.2)](references/plugin-packaging.md#72-打包安装与验证) for the user's chosen destination, and read [publishing signatures and review (§8)](references/plugin-publishing.md) as applicable. Read the [`releaseNotes` contract](references/plugin-manifest.md#更新说明releasenotes) before submitting a version.

Cindy supplies the Forge tools. If they are unavailable in the current environment, explain the missing capability and continue any local source work that is possible; do not claim to have packaged, installed or published. The legacy ghost_forge_guide tool serves these same references by section number or title when needed. It is a compatibility entry point, not a second source of documentation.

## Reference index

These references describe Cindy plugin contracts and host APIs available to plugins. Read only the topics needed for the plugin being built. Existing section numbers are preserved for ghost_forge_guide callers and cross-references; files are named by plugin capability rather than reading order.

### 插件基础与工具设计

Start here to define the plugin's behavior, package and Agent-facing tools.

- [先按宿主版本定位开源源码：tag / commit（§0a）](references/plugin-source-verification.md)
- [插件创作总览](references/plugin-overview.md)
- [插件需求与交互设计（§0）](references/plugin-design.md)
- [插件源码与包目录结构（§1）](references/plugin-structure.md)
- [插件身份卡与能力声明 ghost.json（§2）](references/plugin-manifest.md)
- [插件工具定义 tools（§3）](references/plugin-tools.md)
- [插件工具发现与两段式目录（§3.5）](references/plugin-tool-discovery.md)
- [插件使用手册 manual（§3.6）](references/plugin-manual.md)

### 插件运行与宿主接口

Use when implementing plugin code, calling host APIs or declaring access to resources.

- [插件后台 main.js 与基础模型调用（§4）](references/plugin-runtime.md)
- [插件沙箱边界（§6）](references/plugin-sandbox.md)
- [插件读取宿主公开上下文（§4.1）](references/plugin-host-context.md)
- [插件处理 Agent 在途调用：网络与工作目录（§4.2）](references/plugin-agent-call-context.md)
- [插件读取可用 Agent 模型列表（§4.0.3a）](references/plugin-agent-models.md)
- [插件打开宿主统一模型选择器 pickModel（§4.0.3b）](references/plugin-agent-models.md)
- [插件调用决策与重排模型 decisions / rerank（§4.0.3c）](references/plugin-decisions-rerank.md)
- [插件接入媒体模型与生成结果（§4.0.4）](references/plugin-media.md)
- [插件联网与凭证代发 network（§4.7）](references/plugin-network.md)
- [插件文件操作、持久作品库与对话文件交接 fs / library / cindy_handoff_files（§4.10）](references/plugin-files-and-library.md)
- [插件随包 Node 工作进程、CLI 与 stdio MCP（§4.12）](references/plugin-node-worker.md)

### 插件界面与用户交互

Use for the UI surfaces and interactions the plugin actually exposes; mobile pages are optional.

- [插件界面扩展：具名插件交互视图、原生入口、上下文与宿主操作](references/plugin-host-ui.md)
- [插件界面扩展：SDK、外观与完整示例](references/plugin-host-ui-sdk.md)
- [插件交互视图：生成首屏、SDK 交互与完整示例（§4.23）](references/plugin-interactive-pages.md)
- [插件面板与主题适配（§5）](references/plugin-panels.md)
- [插件一级主视图与导航 SVG（mainView.navIcon，§4.20）](references/plugin-main-view.md)
- [插件跟对话的任务页 taskView（§4.22）](references/plugin-task-view.md)
- [插件移动端页面接入与操作来源（§5.1）](references/plugin-mobile-pages.md)
- [插件聊天卡片 card（§4.5）](references/plugin-chat-cards.md)
- [插件设置页与自定义参数 settingsHtml / kv（§4.8）](references/plugin-settings.md)
- [插件轻提示与未读角标 notify / badge（§4.9）](references/plugin-notifications.md)
- [插件目录选择 pick（§4.14）](references/plugin-directory-picker.md)
- [插件面板预览 preview（§4.15）](references/plugin-panel-preview.md)
- [插件接管打开的文件类型 fileOpener（§4.25）](references/plugin-file-opener.md)
- [插件随包浏览器扩展 browserExtension（§4.24）](references/plugin-browser-extension.md)
- [插件确认弹窗 confirm（§4.18）](references/plugin-confirm-dialog.md)
- [插件表单弹窗 form（§4.19）](references/plugin-form-dialog.md)
- [插件推荐任务（§4.21）](references/plugin-recommendations.md)

### 插件事件与任务协作

Use when the plugin listens for events, screens automation runs or interacts with Agent tasks.

- [插件事件 routineEvents：叫醒用户选定的自动化（收到消息、新邮件等）](references/plugin-routine-events.md)
- [插件事件订阅 subscribe（§4.6）](references/plugin-event-subscriptions.md)
- [插件实时旁听工具执行过程](references/plugin-tool-observation.md)
- [插件处理 Agent 回复的消息钩子（§4.6.1）](references/plugin-message-hooks.md)
- [插件控制节点：自动化运行前、新任务选模型时先问插件（§4.6.2）](references/plugin-control-points.md)
- [给模型选择器提供模型 models（§4.6.3）](references/plugin-models.md)
- [提供任务执行引擎 harnesses（ACP Agent，§4.6.4）](references/plugin-harnesses.md)
- [用 Forge 预演事件与控制节点（§4.6.5）](references/plugin-forge-simulation.md)
- [插件发起 Agent 任务、请求自动化与查看伙伴（§4.11）](references/plugin-agent-tasks.md)
- [插件调用与 Agent 共用的宿主工具 cindy.host.call](references/plugin-host-tools.md)
- [宿主设置、定时任务与任务操作](references/plugin-host-tool-operations.md)
- [插件管理所有来源的输入队列与共享运行控制](references/plugin-queue-control.md)
- [读取与修改原生工具目录](references/plugin-native-tool-catalog.md)
- [读取工具历史、自动化 Webhook 与 Node HTTP 示例](references/plugin-history-and-http.md)
- [插件读取当前任务上下文 sessionContext（§4.13）](references/plugin-session-context.md)
- [插件创建工作区任务入口 workspace（§4.17）](references/plugin-workspace-sessions.md)

### 插件打包、发布与兼容

Read packaging before implementation and delivery. Read publishing only for publication, and bundled Skills when the plugin ships a slash-command workflow or local scripts.

- [插件打包、安装与验证（§7）](references/plugin-packaging.md)
- [插件发布签名与审核（§8）](references/plugin-publishing.md)
- [插件版本兼容与拒装排查（§9）](references/plugin-compatibility.md)
- [捆绑 Agent Skill，以及它与 Manual 的分工（§4.16）](references/plugin-bundled-skills.md)
