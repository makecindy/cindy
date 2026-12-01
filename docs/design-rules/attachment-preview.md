# 附件预览视觉与交互

> **读取时机**：改动附件、文件预览窗口的外壳、顶栏或类型工具栏之前
> **适用路径**：`apps/desktop/src/renderer/components/chat/ImageLightbox.tsx`、`apps/desktop/src/renderer/components/chat/TextLightbox.tsx`、`apps/desktop/src/renderer/features/cc-agent/workdir-browse/FileBodyView.tsx`、`apps/desktop/src/renderer/features/cc-agent/workdir-browse/PdfPreview.tsx`、`apps/mobile/src/session/PreviewChrome.tsx`、`apps/mobile/src/session/PreviewNativeChrome.ios.tsx`、`apps/mobile/src/session/PdfDocumentPreview.tsx`、`apps/mobile/src/session/pdfWebViewHtml.ts`

依据 `DESIGN.md` §2 语义颜色、§3 字体、§4 Buttons / Dialog & Modal、§5 布局，以及 `design-governance.md` §13 点击目标。此文补充附件预览的固定结构，不创建另一套主题。

## 呈现方式（用户定稿 2026-11-03）

Desktop 与手机分别贴合各自平台：Desktop 预览浮在原界面之上，手机（含 iPad）全屏并沿用内置浏览器的浮动玻璃按钮。各查看器只换外壳，内容与操作不变。

- **Desktop 非模态查看器（2026-11-25）**：文本 / Markdown、视频与音频、通用文件、Mermaid、3D 模型、工具 payload 及附件集合共用 `PreviewWindow` 浮窗：默认贴右、宽度约窗口 44%，标题栏可拖动整个浮窗，右下角手柄调整尺寸。不画遮罩、不圈禁 Tab、不锁背景滚动；浮窗所在 portal 层 `pointer-events: none`，只有浮窗本身吃点击，背景消息保持可读 / 可滚动 / 可选中 / 可复制，消息栏可用。关闭走标题栏按钮、Esc 或浮窗内空白背景；点背景对话不关闭。顶部 40px 仍让给窗口标题栏（mac 红绿灯、拖动窗口），浮窗从它下面开始。颜色、圆角、描边、阴影与 64px 顶栏沿用现有 `.modal-panel` 与 §4/§10 语义 token，Light/Dark 同源。几何与组件见 `PreviewWindow.tsx` / `previewWindowGeometry.ts`。
- **Desktop 图片查看器**：本分支仍用弹窗同款 `.modal-scrim`，点窗外即关闭；预览窗距窗口四边 40px，最宽 1440px 并水平居中；12px 圆角、Board 描边、`--shadow-menu`。遮罩整层 no-drag，盖掉主界面顶栏的拖拽区（Electron 只按几何命中，不看层级，否则会吞掉关闭键的点击），顶部 40px 再声明为拖拽区。几何与组件见 `PreviewChrome.tsx` 的 `PREVIEW_PANEL_STYLE` / `PreviewScrim`；图片的非模态改造由另一张已发布 PR 负责，本分支不重复实现。
- **Desktop 其余仍模态的入口**：受限 HTML 预览（`MailHtmlPreview` / `InlineHtmlPreview`）沿用 Radix Dialog / webview 的脚本与资源策略，不换本外壳；系统 / 浏览器原生全屏播放天然独占；手机端按产品合同全屏。这些入口不在本次非模态收敛范围内，安全降级附件也不因换壳新增打开权限。
- **Desktop 打不开的文件**（压缩包等，只有文件信息和「在系统中打开 / 显示所在文件夹」）用同一外观的居中小窗（480×360），同样是非模态、可拖动；「显示所在文件夹」在访达 / 资源管理器里选中该文件。
- **iOS / Android（含 iPad）**：全屏，外壳与内置浏览器同一做法。顶部是浮动的玻璃圆钮「关闭」、文件名、玻璃圆钮「更多」；文件名背后的玻璃和文件名一样宽、居中，不拉满中间一栏，过长时截断（最宽 560pt）；顶栏不画底色与分隔线。文件详情收进「更多」，「更多」用系统下拉菜单（Android 全屏看图器在预览窗口内打开底部操作面板；没有系统菜单的旧包也沿用面板）。底部类型工具与查看器自带工具行（页码、缩放、查找、换行等）各成一枚玻璃胶囊，居中浮在页面上；手机不放附件集合导航（上一项 / 下一项与计数），切换方式见产品合同。iOS 上顶栏、底部工具、查看器工具行与载入提示全部是 SwiftUI 原生控件（见 [iOS 原生界面规范](./ios-native-design.md) §1「能用原生的都用原生」）：玻璃风格与 App 自己的界面（任务页顶栏、首页、远程画面）一致，直接复用同一套组件：单个圆钮是 `NativeChromeButton`，成组按钮共用 `useNativeGlassGroupStyle` 的一枚玻璃胶囊、组内是 borderless 按钮，「更多」与首页显示菜单同一写法（`useNativeGlassButtonStyle({ shape: "circle" })`），文件名与载入提示用按钮组同一材质；按钮用 SF Symbol，图标色由 Host 的 `seedColor` 统一，玻璃不压底色。不为预览另配一套玻璃参数。成组按钮是一枚整体胶囊，不给每个按钮各包一块圆形玻璃再融合（会留下串珠状腰线）。iOS 26 以前退回 `surfaceElevated` 实色圆角底；Android 用 React Native 画同样结构的实色胶囊。查看器内容区不自带底色，跟随宿主页面，避免透明顶栏下露出接缝。组件见 `apps/mobile/src/session/PreviewChrome.tsx` 的 `PreviewGlassGroup`（按钮组）/ `PreviewIconButton`（需同时给 lucide 图标与 SF Symbol）/ `PreviewToolLabel` / `PreviewToolbar`，iOS 原生画法在 `PreviewNativeChrome.ios.tsx`。

## Desktop

顶部 64px：左侧文件名与简短信息，右侧保存、更多、关闭；图标 16px、热区 32px、圆形按钮。非模态浮窗在左侧增加静音（`aria-hidden`）的拖动把手，标题栏空白区同样承担移动浮窗，右下角手柄调整尺寸；不新增文案，按钮布局不变。底部为类型工具栏，图片顺序是缩小、比例、放大、适应、标注；已有集合在工具栏旁显示上一项 / 计数 / 下一项。工具栏不跟着内容缩放。文档使用主题表面，媒体保留媒体画布，标题与控件有独立背景。

## iOS / Android

普通窗口顶栏为安全区加 64px；Duo 按 [iOS 原生规范 §8](./ios-native-design.md#8-mobile-ios-navigation-chrome--iphone-duo) 复用 `floatingTopRow`：竖屏与状态栏共行并避开状态区，横屏路由的关闭/菜单交给系统侧栏、标题保留顶部间距。Modal 的按钮留在自身窗口，不修改宿主路由。正文起始位置与顶栏共用 `usePreviewChromeFrame` 的 `documentContentTop`，不得另加固定 64px。顶栏结构：左侧关闭、居中文件名、右侧更多（均为浮动玻璃按钮，见上节）；图标 20px、热区与 App 顶栏同一尺寸 `navigationChrome.target`（44pt；原生按钮把整块设为可点区域，不能只有图标笔画）。底部只有类型工具一行。系统播放器负责媒体控件，宿主负责退出与文件操作。横屏按实际可用区域计算，不能直接缩小一张竖屏截图。

Android 图片预览的底部工具栏直接显示「保存原图」，「更多」面板也提供同一操作。Android 11 及以上保存到系统图库，较早版本由用户选择保存目录。

手机外壳的三条固定做法（用户定稿 2026-11-06）：

- **图片铺满整屏**：图片页的画布就是整个窗口，顶栏与底栏浮在图上，单击图片把两者一起收起（与系统相册一致），再点一下出来——收起时关闭仍是一次单击可达；适应、放大和拖动都以整屏为准，不能把画布限制在顶栏与底栏之间，否则放大后图被裁在工具栏位置、上下露出两条底色。视频页的 chrome 常驻，只有它让出顶栏与底栏的高度，系统播放控件不被底栏压住。可滚动的文档仍按下文「工具栏不遮住文本首行」处理。
- **缩放只靠手势**：图片、PDF、Mermaid 图与 3D 模型在手机上用捏合、双击缩放，不放放大 / 缩小 / 适应按钮；图片的原始尺寸在「更多」里，模型只保留「复位」，PDF 工具行只留查找（多页时加翻页）。PDF 关掉 WebView 自带的缩放（它只把已画好的页面拉大而发糊），由阅读器接管：捏合中先做预览缩放，松手后按新倍率重新绘制，手指下的内容停在原处；双击在适应与 2.5 倍之间切换。实现见 `apps/mobile/src/session/pdfWebViewHtml.ts`。Desktop 没有捏合，仍保留下文的缩放工具。
- **载入中只显示载入提示**：内容还在取件或解码时，底栏整条换成与工具同高的载入胶囊，不摆一排点不动的按钮；共享外壳 `PreviewFooter` 的 `loading` 负责这一点，查看器只报告是否在载入，不自己拼底栏。失败不算载入，仍由页内重试接手。

## 还原要求

图片/视频保持固有比例。Desktop 文件浏览及复用 `FileBodyView` / `PdfPreview` 的 PDF 预览，初次打开与切换文件默认适应宽度，优先保证窄面板的文字可读性；宽而矮的面板允许纵向滚动，不承诺初始整页可见。独立的「适应页面」按钮按正文区可用宽高完整显示单页；两种适应模式都随容器尺寸变化重算，手动缩放保持用户选择的倍率。iOS / Android PDF 仍初始完整适应可用区域。此项 Desktop 默认行为由 [PR #8448](https://github.com/makecindy/cindy/pull/8448) 的宽度自适应范围更新，取代此前跨端统一的初始整页适应要求；验证范围见[补充记录](../design-evidence/2026-11-01/attachment-preview/README.md#pr-8448-desktop-pdf-宽度自适应2026-11-02)。

文件名一行省略，完整名称在更多面板可读；长标题不能压扁关闭键。工具栏不悬浮遮住文本首行，不随手势滑出视口。颜色来自当前主题，不为某张原型写死主题。

多语言使用已有术语和翻译资源；只有实有能力显示动作，禁用动作有相应可访问性状态。共享操作与专用内容不互相覆盖。关闭不能兼任移除待发附件。

产品合同见 [attachment-preview.md](../product-rules/attachment-preview.md)，真实组件和三端截图见 [验证记录](../design-evidence/2026-11-01/attachment-preview/README.md)。
