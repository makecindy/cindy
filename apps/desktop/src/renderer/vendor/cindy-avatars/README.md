# cindy-avatars (vendored)

Cindy 设计团队交付的伙伴动态头像引擎：26 位伙伴的纯内联 SVG 2.5D 分层纸偶，零依赖 ES Module，原样 vendor 进仓库。

- **来源**: Cindy 设计团队交付包 `cindy-avatars-handoff/sdk/`（2026-12-09）
- **文件**: `cindy-avatars.js`、`cindy-avatars.d.ts`，除下方「本地补丁」外未做修改
- **License**: Apache-2.0（Cindy 自有资产，见同目录 `LICENSE`）
- **伙伴序号**: `PARTNER_BY_CLIENT_INDEX[i]` 与 `BotPortraitPicker` 的第 `i` 个内置形象一一对应（0 = Cindy）

## 本地补丁

- **`cindy-avatars.js`：Cindy 与黑猫替换为 2026-12-18 / 2026-12-17 修正版**。仅替换 `cindy`（脸颊平滑、唇色调整，4 个非待机嘴型 CSS `filter` 已烘焙为静态色值实现零滤镜绘制）与 `cat`（红底珊瑚轮廓光，特效层已接入 `effectNodes`/`clearEffect` 节点复用）；其余 24 位伙伴、序号映射及共享调度/属性写缓存等本地补丁保持不变。
- **`cindy-avatars.js`：`uidSeq` 提升为模块级计数器**（2026-12-09）。原因：原实现在 `createCindyAvatarHub` 内为每个 hub 从 1 起计数，同一伙伴在两个不同 hub 同时挂载时会生成相同的 `l-<partner>-<n>` / `c-<partner>-<n>` fragment id，`url(#…)` 与 `href="#…"` 在文档内互相串台（SC-ADV-001）。模块级计数器保证同一文档内每个内联 SVG 实例的 fragment id 全局唯一。更新引擎时若交付包已自行修复，删除本补丁并同步本节。
- **`cindy-avatars.js`、`cindy-avatars.d.ts`：可选的 `frameScheduler` 调度器**。桌面端插画与 WebGL 黑猫共用一次屏幕刷新回调，按下一帧的时间唤醒。插画沿用待机 10 帧/秒、工作 20 帧/秒，极简黑猫待机 20 帧/秒、工作 30 帧/秒。挂载首帧仍立即绘制，未传调度器的静态图生成脚本保持原行为。
- **`cindy-avatars.js`：按需初始化**。首次挂载某个动态形象时才创建它的动作状态。每帧只遍历挂载中的形象，同一形象的多个实例共享时钟。只有启用视差时才监听鼠标移动，关闭视差或销毁时解除监听。
- **`cindy-avatars.js`：复用 SVG 特效节点**。在同一个特效容器中，只有模板变化时才重建节点。连续帧只更新几何、颜色和透明度等动态属性。更新引擎时一并检查星星、声波、键盘和屏幕等特效。
- **`cindy-avatars.js` / `cindy-avatars.d.ts`：共享 rAF 调度、帧率节流、隐藏/失焦待机停帧、属性写缓存与按需 `pointermove` 绑定**（2026-12-14）。原因：原实现每个 hub 独立跑 60/120Hz `requestAnimationFrame`、`document.hidden` 时仍持续 reschedule rAF、每帧重复写入未变化的 SVG 属性与 `r.fx.innerHTML = ''`，且在 `parallax: false` 时仍绑定全局 `pointermove`，导致高刷屏与多伙伴场景下 Renderer/GPU/WindowServer 持续高占用。本地补丁改为单一模块级共享 rAF 调度器、支持 `fps` / `idleFps` / `pauseIdleWhenUnfocused`、隐藏或无活动槽位时彻底取消 rAF 并通过 `visibilitychange`/`focus`/`blur` 恢复、对 rig 元素做属性写入去重并复用特效节点，并仅在启用 `parallax` 时绑定 `pointermove`。更新引擎时若交付包已自行修复，删除本补丁并同步本节。

## 更新方式

```bash
cp <handoff>/sdk/cindy-avatars.{js,d.ts} ./
pnpm --filter desktop portraits:render
```

第二步用新引擎重新渲染内置形象图（`resources/teammate-portrait-gallery.png`、桌面端 `cindy.png` 与移动端 `cindy.webp`），并刷新形象指纹表。

## 渲染环境

`portraits:render` 需要一个 Chromium 内核浏览器，按以下顺序发现：

1. `PORTRAIT_BROWSER` 环境变量（显式指定时优先；路径不存在会直接报错，不会静默换用别的浏览器）
2. Playwright 自带 Chromium（`pnpm --filter desktop exec playwright-core install chromium`）
3. 系统浏览器：macOS 的 Chrome / Edge / Chromium；Windows 在 `Program Files`、`Program Files (x86)`、`LOCALAPPDATA` 下找 Chrome 与 Edge；Linux 找 `google-chrome` / `chromium` 的常见安装路径

只装了系统 Chrome 或 Edge 的机器无需额外配置；想固定浏览器或自动安装 Chromium 时：

```bash
pnpm --filter desktop exec playwright-core install chromium
PORTRAIT_BROWSER="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" pnpm --filter desktop portraits:render
```

脚本先校验各份历史图集、引擎文件与浏览器，再在内存里渲染整组产物，全部成功后才统一写盘；写盘阶段出错会回滚已替换的旧文件，不会留下半更新的图集、预设或指纹表（回滚本身失败会报错并点名待人工处理的文件）。`--dry-run` 完整跑一遍生成（含读取历史提交里的旧图集）但不写文件，适合改完引擎后核对结果：

```bash
pnpm --filter desktop portraits:render --dry-run
```

## 不要直接 import 这个目录

业务方一律走 `@/features/bots/animated-avatar`，它负责按需加载、每位伙伴独立状态、减弱动态效果回退和销毁。
