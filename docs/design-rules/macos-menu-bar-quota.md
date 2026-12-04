# macOS 菜单栏额度面板

> 迁自 `DESIGN.md` §4，规范效力不变。文中未注明文档的 `§N` 均指 [DESIGN.md](./DESIGN.md)。
> **读取时机**：改动 macOS 菜单栏额度面板、Windows 托盘额度卡、手机抽屉用量卡的液柱或手机桌面用量小组件之前
> **适用路径**：`apps/desktop/native/menubar/**`、`apps/desktop/src/main/menubar/**`、`apps/desktop/src/main/quota-overview/**`、`apps/desktop/src/shared/quotaPanelDesign.ts`、`apps/desktop/src/shared/quotaTray.ts`、`apps/desktop/src/renderer/quota-tray-*.tsx`、`apps/desktop/src/renderer/styles/quota-tray.css`、`apps/mobile/src/widgets/**`、`apps/mobile/plugins/usage-widgets/**`、`apps/mobile/modules/cindy-usage-widgets/**`、`packages/maker-shared/src/quotaLevel.ts`

### macOS menu bar quota panel (owner-approved v6 prototype, 2026-10-11)

Windows 托盘面板（2026-11-18）沿用这里的内容顺序、默认任务数量、管理／账号详情／用量详情、
品牌资产与数字字体。鼠标在 Windows 托盘图标上连续悬停 100 毫秒后展示预热窗口，移入卡片后可以继续操作。
卡片只由悬停触发：左键单击保持原有行为，收起卡片并直接打开主窗口；右键收起卡片并弹出托盘菜单。
卡片收起时不展示额度，因此不算额度读取的使用者：只在卡片可见期间读取；开启「低额度提醒」时提醒需要后台读数，
才在收起后继续读取。启动时读取一次作为首帧，收起后保留最后一帧供下次展开直接显示，换账号立即清空。
鼠标停在图标上就会展开，所以展开不能决定请求频率：展开触发的全量刷新最多每 60 秒一次，其间再次展开只复用已有读数；
收起后继续持有读数 3 分钟且不发起新的读取，鼠标来回划过图标不会重新采集。
动效与 Mac 面板同曲线同时长（Swift 的 `Motion`），调整时两端同步：液柱液面与 `TubeView`／`LiquidSurface` 同形同参
（展开时升起并左右晃动后静止，与管壁以圆角相接，有任务在用的账号保持细波纹，鼠标移入时轻晃），额度与月度金额从零滚动到位，
额度列悬停上抬、按下回弹，翻页时离开的页面滑出后才移除，详情圆环逐环绘出，「打开 Cindy」的品牌箭头滑入，
刷新图标转一圈，运行中任务的图标向外扩散一圈细线。波纹与扩散线是仅有的两处循环动效，只在卡片可见时运行；
开启「减少动态效果」时全部静止。液面与数值滚动在 `src/renderer/quota-tray-tube.tsx`，其余在 `styles/quota-tray.css`。
首页和详情按内容测量高度，仅超过屏幕可用高度的 86% 才滚动。所有页面复用
`QuotaPanelController` 的取数、隐私处理、设置持久化和操作派发。
额度列的间距、管宽与数值排版跟随 Swift 的 `Cells`／`CellView`：超过 6 个额度时列间距从 8px 收为 4px；管子最宽 40px，
列更窄时随列收窄，液面按管子实际宽度绘制；管子上方的数值固定占一行 22px 高（额度 18px、余额 16px、
% 号 11px；credits 为 14px 数额叠 10px 单位，守 10px 字号下限，比 Swift 的 15pt／8pt 略高出数值行），
所有管子顶端对齐。数值放不下时整体缩小到列宽，不换行也不压到相邻列；Swift 的 `minimumScaleFactor`
缩到 75% 后截断，Windows 继续缩小以完整显示金额（2026-11-22，九个额度时「100」与「%」分成两行、
「¥90.20」压到相邻列）。推荐账号的描边画在管壁内侧，管子尺寸不变。重置时间仍是 11px 单行，放不下时省略。

两端的尺寸、短屏密度和语义色正本在 `src/shared/quotaPanelDesign.ts`（相对 Desktop）；
controller 随视图发送，Swift 的 `PanelDesign`／`Palette` 与 Windows 的 CSS 变量共同消费。
Swift 内的旧值只供旧预览数据缺字段时兼容，调整设计时改共享正本。平台渲染器仍各自维护页面
结构和原生交互，新增控件须同时适配；Mac 的系统模糊材质与 Windows 的背景合成各自由平台负责。
Windows 回归入口为 `pnpm ui:check --page quota-tray --case all --theme all --locale all`，
覆盖首页任务裁剪、管理、账号详情、用量详情与品牌按钮，以及九个额度并排时的对齐（`crowded`）；
Mac 仍须运行原生 helper 验证。

Received shared subscriptions (owner correction, 2026-11-05): while the panel is open, authorized weekly allowances use the existing tube and detail layout. The tube shows the sharer’s existing display name (for example dash), falling back to the provider label when absent; detail title places the sharer first, followed by the provider, so a long provider label cannot hide who shared it. The update fact says the localized “Shared by <name>”. This uses the received-share directory identity, never a quota account email or device identity. When Hide personal information is enabled, project every sharer label to the provider brand across tubes, recommendation copy, management rows, detail titles and update facts; do not emit the original nickname. Turning privacy off restores the received name without changing the quota. For groups or multiple accounts, select the readable ready account with the highest unexpired weekly percentage; take all detail windows, reset times and update time from that same account. Partial results may use the readable subset. Label the detail “Shared · highest weekly” and explain that this is the highest readable account allowance, not a combined or personal allowance; selection does not promise a routing destination. A single-account share keeps the existing “Shared” label and account-wide notice. Use neutral detail rings, without account email, device identity, reset-credit controls or local-provider task selection. Unavailable/expired/balance-only accounts do not participate; no eligible account means no tube. Manual refresh within the same owner/share identity retains the displayed source until the new result arrives, so an open detail stays open. Repeated refreshes join the current pending batch instead of stacking requests; a reopened panel or changed identity/relationship starts a new lease without reusing old results; a confirmed failure or unavailable permission removes that share immediately, without waiting for pending siblings. Owner/share changes and closing the panel clear readings immediately. Subscribe to synchronous session invalidation so clearing starts at the account boundary, before asynchronous sign-out cleanup or auth notifications finish. If identity invalidation leaves no usable overview, immediately publish an empty account-free native view instead of waiting for collection: signed-out users see the existing sign-in gate, while a signed-in account switch waits empty for its new build. Access-epoch changes invalidate only affected shares even with unchanged directory DTOs; refusal notifications do not immediately query again or cancel healthy sibling reads, and retries follow the bounded five-second polling schedule. Published windows reproject at their local reset deadline, independently of network refresh, removing expired values or selecting a still-live group account. Authorized raw snapshots for this projection are kept only for the visible-panel lease and cleared on invalidation/close. The same layout applies in every locale and appearance.

Icon refinement reference (2026-10-18, macOS AppKit rendering; enlarged and actual 18pt size):
[Light/Dark before and after](assets/menubar-icon-refinement.png).

- Remote control uses the same active-controller set as the in-app connection indicator. Its menu-bar dot uses a brighter orange (`#FF9F0A`, owner correction, 2026-10-25). The 5pt dot sits near the icon's upper-left corner, centered at (4.5pt, 4.5pt), with a 0.75pt transparent rim, without widening the 18pt icon or moving the unread count. Release builds light it only for active controllers and clear it when the last one leaves; development builds temporarily keep it visible for visual tuning. The number uses 13pt regular monospaced digits with a thin space after the icon. The native menu item and its settings preview use the same artwork (owner request, 2026-10-25).
- When the remote-control dot is visible, the main panel explains it directly below the wordmark: a neutral computer symbol with the same orange dot, “Remote control active”, and the active devices' names, joined by middle dots (owner request, 2026-10-26). Names update on connection, disconnection and rename even while usage collection is pending; two visible lines keep the strip compact, with the full list available on hover and to accessibility. The entire row opens Settings → Remote control through the existing main-window navigation, with a quiet chevron and hover fill. This status strip stays above the scrolling quota content, shares the panel's warm neutrals and translucent backdrop, and ends with the existing inset hairline. Development preview without a real controller keeps the generic explanation rather than inventing a device name, including on the sign-in panel. Both appearances and every locale in `SUPPORTED_LOCALES` share this layout.
- A native status item (`NSStatusItem`) and panel rendered by the Swift helper in `apps/desktop/native/menubar/`, not an HTML window. Main builds every sentence and value; the helper renders, animates and formats only times that tick while the panel is open. Its motion, including the two running markers in the task lists (the icon tile's expanding ring and the breathing dot, registered 2026-11-11), is registered in `DESIGN.md` §14.4 「macOS menu bar quota fill」. Available on macOS 14+ and toggled in Settings → Window behavior (default on).
- The panel uses the system popover material (`NSVisualEffectView`, `.popover`) with a 0.5pt hairline edge, so it follows the desktop wallpaper and Light/Dark automatically. Over the material it lays a warm tint (Light `#F8F7F3` at 50%, Dark `#1A1918` at 54%; owner corrections, 2026-10-16: 72%/74% was noticeably more solid than the plain material, 22%/26% let busy wallpapers wash out gray text and made the tiles read as pasted-on boxes) and a faint Heart Orange glow in the top-left corner, so the panel reads in Cindy's warm neutrals instead of the cool system gray (owner-approved B2 direction, 2026-10-16). Because the panel is translucent, every neutral — text, outlines, hairlines, tiles, the glass wells, the liquid and neutral ring arcs — is Cindy's warm black `#26221C` (Light) or warm white `#F2EFE9` (Dark) at an opacity, never a fixed gray, so its contrast tracks whatever shows through instead of drifting (owner decision, 2026-10-16): primary text 92% / 94%, secondary 60% / 62%, tertiary 42% / 42%, outlines 14% / 13%, hairlines 8% / 7%, faint fills and ring tracks 5% / 5%; tiles are white 45% / warm white 5%; wells white 70%→50% / warm white 7%→2.5%. Solid colors are reserved for state (warning, error), brand (logo red), Agent/harness identity (including the Codex blue and Claude orange detail rings, kept by owner decision 2026-10-16) and the primary pill fill (`#1F1E1C` / `#F2EFE9`), which must read at full contrast. Native SwiftUI controls (segmented `Picker`, `Toggle`, Swift Charts) are used as-is; their system geometry is not restyled to Web tokens. A segmented control is used only where its labels fit in every language (see below).
- The menu bar icon uses a fixed Light/Dark image pair with template tinting disabled (owner-approved hair and earring refinement, 2026-10-18). Its silhouette stays flat and 100% opaque: pure black in Light, pure white in Dark. Four irregular, tapered hair strands add gray detail over that silhouette (`#BDBDBD` in Light / `#686868` in Dark, at 58%, 48%, 36% and 52%); these are tonal overlays, not transparent cutouts or whole-character shading. The `>` earring cutout is larger and shifted slightly left. The native status button's effective appearance selects the image, since the wallpaper can make the menu bar differ from the app; the settings preview uses the same pair. These fixed grays belong only to this native brand asset. Provider/harness logos remain template images (monochrome, tinted by the system). Brand red (logo red `#F70121`) appears only in the Cindy wordmark, a fixed Light/Dark image pair, and in the logo's `>` mark that leads the footer "Open Cindy" pill (owner request, 2026-10-16); it is never used for state.
- Status colors are fixed native values shared by both appearances and follow the shared quota rule (owner decision 2026-10-31, replacing "15% / used up"): yellow `#F3A115` and red `#EF4444`, with thresholds in [exceptions/color.md](./exceptions/color.md#narrowly-scoped-exceptions)「Quota colors, one rule everywhere」. Agent/harness fills reuse the identity colors of the §2 Usage History registration: `--engine-badge-cc` `#D97757` (with two lighter steps for Claude's session/per-model rings), `--engine-badge-codex` `#7A9DFF` and `--usage-model-1` teal for Pi; neutral ink fills carry no state.
- Usage tubes are glass wells holding a translucent liquid instead of solid paint (owner correction, 2026-10-16: the opaque gray read as dirty): one flat tone with no gradient — warm black `#26221C` at 46% (Light) or warm white `#F2EFE9` at 72% (Dark) — so the well shows through and each appearance stays clean; deliberately lower contrast than the text so seven full tubes do not read as hard black or white bars. Neutral ring arcs (Grok, a balance) use the same warm black 42% / warm white 80%; a yellow or red liquid is flat `#F3A115` / `#EF4444` with a still glow under the tube. The recommended tube gets a quiet 1pt tertiary-gray (`ink3`) outline when two or more tubes are shown (refined 2026-12-04 from `ink2` so the border stays velvety beside the softer glass sheen; earlier 1.5pt ink outline read as a selection or error) and nothing else — no halo and no logo tile before the header. The warning glow does not animate. The liquid's top corners are softly rounded (4pt, less for a very low level) so the surface does not read as a hard flat line (owner request, 2026-11-01): on the Mac panel the corner follows the surface while it ripples or sloshes, and the iPhone and Android widgets use the same 4pt. Main still populates `headlinePrimary` / `headlineSecondary` / `headlineAlert` for phone widgets and legacy consumers.
- Numbers use Barlow Condensed (OFL, shipped next to the helper): tube values and their % sign (the sign at about 60% of the value, same baseline), reset times, task amounts and shares, the task total, the month total, the detail ring value, and the usage page total and harness amounts. The detail page's fact-card values ("62,500", "周四 14:13") stay in the system font (owner correction, 2026-10-16): they are content, often mixing words, not metrics. Only pure numbers take Barlow (digits, money and % signs, and unit letters straight after a digit: "53", "$31.17", "12.5k", "98%"); any string that mixes in Chinese or words ("15天12时后重置", "周四 14:13", "5d 11h") stays entirely in the system font, because a condensed face beside Chinese reads uneven (owner correction, 2026-10-16). Two-line rows align the amount to the title's baseline and the share to the meta line's. If the font files are missing the helper falls back to a smaller system font.
- Separators inside the panel are a single 0.5pt hairline in the soft `line` color (Light `#26221C` at 8%, Dark white at 7%); a system `Divider` is not used because it draws its own darker separator under any overlay (owner correction, 2026-10-16).
- Copy is truthful: the headline recommends the source with the most room ("{{name}} has the most left.") without promising a task's routing destination.
- Subscription pools (issue #10110): each unpaused account has its own tube, with identity, plan, windows and balance from that account's snapshot. Signed-out or unavailable accounts do not borrow the CLI default's quota; an unused default slot stays hidden. Migrated provider aliases do not create extra tubes. Duplicate local and peer accounts share one source only when their account identity is sufficient: a Codex email alone does not identify a ChatGPT workspace, so pooled readings without a workspace ID remain separate. Matching percentages never identify pooled accounts. The local running marker comes from that account's running count. Codex reset credits remain exclusive to the default account. A pooled account's new-task action names the provider, since dispatch still belongs to the pool. Peer account labels follow the existing privacy masking. When pooled short names collide (including after masking), prefix the plan; matching or missing plans use a source-ID-ordered ordinal without exposing the ID. This keeps the distinguishing part visible in narrow tubes and uses the same name in recommendations, management rows and phone widgets. Phone widgets reuse this projection. Manual refresh bypasses the local pool's quota cache while coalescing concurrent reads; an older in-flight cached read finishes before one fresh read. Legacy Codex defaults keep their plan from the same profile's native quota response. Pool account metadata takes precedence for the plan; if it is missing or blank, preserve the plan derived from that same account's usage snapshot. Implementation and regressions: `menubar/collect.ts`, `quota-overview/service.ts`, `subscription-accounts/runtime.ts`, `nativeCli.ts` and their tests. No native layout or appearance changes are needed.
- Accounts read from another computer of the same Cindy account (owner request, 2026-11-29): the tube name, recommendation copy, management title and detail title use the name that computer shows, followed once by a middle dot and that computer's name. A chosen provider or account name wins, for example “OpenAI · 工作 · M5 Pro”; otherwise the account handle, else the provider brand, for example “pricky · M5 Pro”. Do not append the computer again when the chosen name already includes it, and do not show the computer name alone. Hide personal information masks an `@` in a chosen name, and masks the handle, as on the owning computer; the computer name stays. Received shared subscriptions keep their sharer label without a computer name.
- Every subscription tube shows its weekly window: value, fill, countdown, the headline and low warnings all read it, so accounts compare on one scale and a 5-hour window that has not started (no reset time yet) never blanks the countdown (owner decision, 2026-10-31). An exhausted 5-hour window is therefore visible only in the detail page, which still lists every window. Accounts without a weekly window fall back to their tightest window.
  - **A plugin account that meters several model groups reads the group in use** (owner decision, 2026-12-02; user report: Antigravity showed the Claude and GPT group's weekly 21% while the user only ran Gemini, whose weekly was 91%, and read it as a runaway task draining the account). For a pooled account, use the models of its running leases on the actual executing computer, otherwise its latest positive turn-usage receipt within 7 days while that runtime is alive. The receipt belongs only to that confirmed login. A failed status probe or a turn verification error temporarily hides its evidence without ending the login. Confirming the same login restores that evidence, but confirmed sign-out or a different identity retires it. After signing back into the same account, new prompts from an idle task, including native manual compaction, can use the new login; already-dispatched work stays attributed to its original login. A new visible receipt or a change to the engine’s effective model on a dispatched lease invalidates the overview through a local, coalesced refresh, even when the number of running leases stays the same. The engine’s effective model is authoritative, including on restore and during a turn. Positive usage whose model could not be identified supersedes the previous receipt. If any model in the available evidence is unknown or does not match a group, keep the tightest weekly. Engines without account pools keep the tightest weekly and do not infer a quota group from the task list. Usage charts keep both local and remote task accounting, but neither aggregate can identify the account that paid for a turn. The tube, countdown, headline and low warnings read only the windows of those models' groups, chosen by the shared per-model rule (`selectPluginWindowsForModel`, the same one the task indicator uses); weekly-first applies inside them. With no attributable use, the tube keeps the tightest weekly across all groups. The detail page still exposes both windows in each group's tab. Phone widgets, the drawer card and the Windows tray card reuse this projection. Implementation: `menubar/collect.ts` (`pluginEnginePoolSources`) and `menubar/snapshot.ts` (`focusedPluginLimits`).
- Size and density (owner request, 2026-10-12: lighter on small laptops, verified in every language): every page is 320–368pt wide by tube count, with a 20pt panel radius and 14pt tile radius. The panel never takes more than 86% of the screen's visible height; longer content scrolls between the fixed header and footer. When the visible height is under 1000pt (13–14" laptops at default scaling), the panel opens in a short layout: 82pt tubes instead of 104pt, 160pt rings instead of 188pt, and two task rows instead of three.
- The usage page (owner-approved redesign, 2026-10-12) shares the panel width and slides in like a detail page instead of widening into a dashboard. Top to bottom it shows: back, title and a 7/30/90-day switch; one total with two caption lines (period, scope and value basis; daily average, paid and tokens); a 100pt stacked chart labeled only with its first day and Today, where hovering a day swaps the total for that day's amount and harness split; a thin harness bar with share and amount per harness; the top five models or today's tasks; and the value note. There is no amount/tokens switch and no scope switch: the scope follows Settings, and the caption names it.
- Every row must fit in the longest supported language. A segmented control is used only where all its labels fit on one row in every language. The four menu bar text options are a two-column chip grid. Other controls fall back instead of overflowing: the usage-scope picker moves under its title. Screenshots for review cover English, Simplified and Traditional Chinese, Japanese and Korean, in Light and Dark.
- Keep the main panel's original order: model quota first, tasks second, then the usage chart (owner correction, 2026-10-26). The task section uses three quiet text tabs: Unread, In progress and Today's usage. These are deliberately frameless, with no filled segment track; ink emphasis and a short underline identify selection. Each keeps a 28pt hit height and native keyboard/selected accessibility. Opening with attention selects Unread; otherwise it restores the last manually selected non-unread tab for this helper lifetime. Before any manual choice, prefer In progress when work exists, otherwise Today's usage. Updates never switch an already-open panel, including when the last unread item clears. Opening or switching tabs never acknowledges messages.
- Unread and In progress reuse the island's full candidate projection before current-card clipping, including remote tasks and restored companion chats. Unread counts the exact attention candidates; In progress includes running and waiting-for-input tasks. Preserve the island's candidate order: waiting items come first in In progress, then the latest user/scheduler prompt; agent output and tool progress never reorder running rows (owner correction, 2026-10-27). Rows show identity, a single-line message/status preview with tail truncation, and time; no full-content hover tooltip (owner correction, 2026-10-27). Privacy mode masks both identity and preview. Clicking uses the island's existing device-aware navigation and read acknowledgement. Two rows on short screens, otherwise three, with an in-place All tasks / Collapse action; usage keeps its existing money ranking and usage-page link.

### Routing tree

Owner request, 2026-12-03: when smart routing has merged providers, the panel shows them first; the user switches between
merged providers and custom routes to read each balance, and taps a tube to see what is below it, layer by layer, as on the
routing map in Settings. Main builds the whole tree (`src/main/menubar/routing.ts`, sent as `MenubarView.routing`); the helper
only keeps which scope and layer the user is looking at.

- **When it appears & unified flat fallback.** The quota area becomes the tree when the user has a merged provider the panel
  can read as two or more tubes, or a visible custom route. Otherwise the panel shows the flat row of accounts using the same
  compact two-row Option A header (owner decision, 2026-12-04: remove the legacy 2-line display headline in flat mode too so
  brand-new Cindy-only users, flat multi-account users, and smart-routing users share one completely consistent visual layout):
  Row 2 displays the quiet “Providers” (`供应商`) label on the left and the same amber expiring-quota pill on the right when
  any non-shared flat subscription is expiring unused (with a compact body empty hint only when `sources` is empty).
  `MenubarView.sources` and the flat headline fields are always sent as before: older helpers and the phone widgets keep
  reading them, and so does the Windows tray card, which still shows the flat row until it is brought to parity with this
  section (new controls must reach both renderers; owed before this ships on Windows).
- **Compact header, frameless scope tabs, and automatic refresh.** Above the tubes, the routing tree replaces the two-line
  display headline and pill segmented control with a compact two-row header (owner approval of Option A, 2026-12-04):
  - Row 1 holds the Cindy wordmark, the relative update time, and (on the right) the smart-routing settings button. There is
    no visible refresh button (owner decision, 2026-12-04): automatic refresh keeps readings healthy via panel-open refresh,
    a 60-second interactive timer while the panel stays on screen (stopped immediately on close), event-driven rebuilds on
    task/usage/account changes, and a reset-deadline timer that re-reads right after the earliest window resets (`⌘R` stays
    as an invisible shortcut).
  - Row 2 holds frameless text tabs — **“Providers”** (`供应商`, default, containing both merged providers and every
    unmerged standalone provider) and **“Smart routing”** (`智能路由`) — with a sliding bottom underline matching the task
    tabs below. With a single scope there is no underline, only its quiet label. The scope picked in the panel is remembered
    (`MenubarSettings.routingScope`); reopening the panel returns to the top of that scope.
  - When expiring-unused quota exists in the current layer, a clickable amber pill (`QuotaLeftPie` + `headlineExpiringBadge`
    + subtle `›`, e.g. `1 份快过期 ›` / `1 expiring ›`, tooltip carrying the full sentence) sits right-aligned on Row 2
    (`ViewThatFits` drops it neatly below the tabs only in long locales on narrow panels). Tapping the pill opens a focused
    “Expiring” (`快过期`) layer in place with a clickable breadcrumb (`‹ 供应商 › ◔ 快过期`) and deduplicated accounts sorted
    soonest-expiring first (owner request, 2026-12-04): 1–4 expiring items render as native glass tubes (keeping panel height
    steady), and 5+ items switch to compact urgency-sorted rows so names and model pools stay readable. Tapping any expiring
    item opens its account detail page (automatically preselecting the expiring model pool when grouped) and pressing back
    returns to the expiring layer so multiple expiring items can be checked in turn (`Esc` / `⌘[` exits the layer).
  - Inside a drilled-in layer, Row 2's tabs give way to a clickable breadcrumb carrying the opened layer's aggregate
    percentage right beside its title (`‹ 供应商 › Anthropic 50%`), above a thin branch rail connecting down to the tubes.
- **What each scope lists.** Providers: one tube per merged provider, plus every standalone provider/account no merged
  provider took whole (single-account subscriptions, unmerged pools, Cindy balance, received shares, and any pay-as-you-go
  source turned on in Manage), in the user's source order. On the top row of Providers, a standalone single-account
  subscription reads by its provider name (“Grok”, “Codex”) whenever that name is unique on the row, falling back to its
  account handle when siblings share the same brand; clicking into it opens its full account detail. A pool of several
  unmerged accounts reads as one tube that opens to its accounts. An engine that only lends its same-named models
  (Antigravity's Claude models inside “Anthropic”) counts inside the provider for those models and keeps its own tube beside
  it. Smart routing: one tube per visible custom route. Hidden routes and members switched off in a route are never drawn:
  the panel shows what a new task can draw on.
- **Layers.** Merged provider → its connections (a provider on one computer, an engine, a share) → that connection's accounts;
  with a single connection the accounts come directly. Custom route → its rows, named by model (“Fable 5.2”, path title
  “Fable 5.2 · Anthropic”) → the accounts serving that row. A member with one account is that account: no layer of one. An
  account opens its existing detail page; back from the detail returns to the layer it was opened from.
- **One number per tube, and the layer below adds up to it.** A tube is the average of the tubes directly below it
  (`averageRemainingPercent`; unread and pay-as-you-go members are left out of the average). An account reads the same weekly
  window as its flat tube (the panel's one scale, owner decision 2026-10-31), so its number is the same in both views. A row
  of a custom route reads its accounts for that model only: an engine's pool for the model, and Claude's per-model weekly
  limit caps the weekly number, so “Fable 5.2 · Anthropic” never reads fuller than Fable can run. The routing map and the model
  picker use each account's tightest window, the 5-hour one included ([model-groups.md](../product-rules/model-groups.md));
  the panel does not, so the same provider can read higher here while a 5-hour window is the tight one.
- **A merged tube is one uniform glass with stacked depth echoes.** Every tube keeps the same standard width (`40pt` max,
  `13pt` radius) — varying tube widths across a row read uneven (owner correction, 2026-12-04). A merged provider or route
  draws one flat liquid at the average level and the number above in the color of the mixed balance (yellow at 30%, red at
  10%); it is not divided into internal lanes (owner correction, 2026-12-03). To show how many accounts sit behind the
  percentage, multi-account tubes display a quiet `×N` beside the logo (`accountCount`, deduplicated count of measured
  subscription accounts) and subtle frosted glass silhouettes peeking behind the right-rear edge (1 echo for 2 accounts, 2
  for 3+, knocked out behind the front glass so no edges cross the liquid; fanning slightly on hover and retracting while
  tubes gather/spread). A quiet chevron (`›`) after the name marks a drillable group, and its tooltip / breadcrumb carries
  the inner count (“3 accounts”, “2 sources”, “3 models”). Remote connections inside a merged provider append the computer's
  name (“Anthropic · Mac mini” in headlines/paths, and “Mac mini” under the brand logo when inside the same-named provider).
- **Next reset time on every node, and the expiring pie.** Every node shows a countdown under its name rather than hiding
  the timing behind a count or the word “Expiring” (owner correction, 2026-12-04):
  - When any descendant account (excluding received shares) has a long window resetting within 24 hours with at least 10
    percentage points still unused at the current pace (`willLeaveQuotaUnused`, the same rule as the model picker; an
    account that will be nearly empty at the reset, such as 8% left a few hours out, is not expiring — owner decision
    2026-12-04), the line shows the earliest expiring countdown in yellow (`warn`, never red on a group)
    with the model picker's small yellow pie (`QuotaLeftPie`, `expiringLeft` from `@cindy/maker-shared/mixed-balance`)
    beside it showing how much of the expiring quota is still unused. The same pie replaces the headline's warning dot
    whenever the second headline line is about expiring quotas, deduplicating accounts reached through multiple branches.
  - Otherwise, the line shows the earliest upcoming reset/replenish countdown across the node's descendants in neutral ink
    (falling back to the count only when no descendant reports a reset time). Model-narrowed rows read both percentage and
    countdown from the window(s) governing those models.
  - The headline of a scope names the tube with the most left and, when it applies, how many quotas are expiring; inside
    a layer the headline is the opened tube's own balance (“Anthropic has 36% left.”) with the same second line.
- **Unreadable members.** A member of a merged provider the panel reads nothing for is left out (an account signed in on two
  computers is one source, so its second member is not missing). A row of a custom route is always listed, because the route
  is the user's own list: “No reading” as a quiet row under the tubes, like any unmeasured source.
- **Finding the way.** Inside a layer the scope switch gives way to a path: back, the scope, then each tube opened. Earlier
  steps are buttons straight back to that layer. A step named like the one before it shows what it holds instead (“Anthropic ›
  3 accounts”, not “Anthropic › Anthropic”). Escape and ⌘[ climb one level at a time (detail, each layer, then the panel). A
  thin fork is drawn from the path down to the tubes of the layer, the same picture as the routing map. The slider button at
  the right of this bar opens Settings → Smart routing.
- **Nothing below moves.** The panel width is that of the widest layer in the tree, the headline always reserves two lines,
  and the fork's 12pt band is reserved at the top of a scope too, so walking the tree never resizes the window or shifts the
  task list.
- **Glass.** Tubes carry a soft satin light on the glass itself (owner refinement, 2026-12-04: replaced the hard 2.5pt vertical
  specular bar and 1pt rim with a softer continuous optical finish): a continuous cylindrical upper-left sheen wash (no discrete
  bar or blur seam) and a delicate 0.5pt top-left hairline rim (`sheen`: white 45% Light, warm white 11% Dark), paired with a
  softer 2.5pt recessed well inner shadow (`wellShade`: black 6% Light, 34% Dark). The liquid stays one flat tone underneath,
  and all shared glass tokens live in `quotaPanelDesign.ts`.

### Linux tray quota card (2026-12-01)

Linux 复用 Windows 托盘额度卡（同一个 `WindowsQuotaPanel` 和 `styles/quota-tray.css`），内容顺序、
默认任务数量和视觉与 Windows 一致。差异只有打开方式：Linux 托盘走 StatusNotifierItem，拿不到图标
坐标和悬停事件，所以改为点击托盘图标打开，托盘菜单顶部另有「配额与任务」入口（Ubuntu 的
AppIndicator 左键直接弹出菜单，靠这个入口打开）。只有检测到 `org.kde.StatusNotifierWatcher`
时才创建卡片并在设置页显示对应开关；X11 上没有 watcher 时保留原来的托盘图标，但不提供卡片。托盘
宿主晚于 Cindy 启动时（例如 Waybar、AppIndicator 扩展），下次主窗口获得焦点会重新探测，宿主已就绪就补建
托盘和卡片，不需要重启。

### Windows tray quota card

- **Windows tray quota card — same picture as the macOS menu bar panel.** `styles/quota-tray.css` keeps the two gradients the Swift panel draws natively: the tube's glass well (`wellTop → wellBottom`, the pair `TubeView` fills with) and the card background that stands in for the macOS blur material (warm glows over one base tone). They belong to this card only; the liquid itself stays one flat tone. See the macOS panel section above.

### Menu bar quota fill motion

**macOS menu bar quota fill (owner request, 2026-10-11; liquid and ripple 2026-10-16).** The native menu bar panel (`apps/desktop/native/menubar/`) fills its detail rings from empty over 0.5s with `timingCurve(0.22, 1, 0.36, 1)` (no overshoot) each time the panel opens or a page loads; page switches use the same curve and duration.
Usage tube liquid rises on the same curve over 0.9s, staggered 60ms per tube; while it rises the surface rocks only slightly (about 1pt, a quick 0.34s rock that swells mid-climb and is level again on arrival) and it sloshes properly once it stops — inertia tips the surface from side to side (first mode, up to about 5pt at the edges for a nearly full tube, ~0.95s period) with a smaller faster second mode, decaying over about 4.5s.
How hard a tube sloshes follows how high its liquid climbed (momentum grows with level^1.5, so a low tube barely moves), and every opening draws a fresh profile — first lean direction, strength, period, decay, the second mode and the instant of arrival — so the tubes never repeat themselves. The slosh then decays to the gentle ripple on a source in use and to a still surface everywhere else.
The task total reads "3M token · $66.46": tokens first, so the amount ends flush with the task amounts below; without tokens the amount alone sits at the right. Plain numbers (tube values, task amounts and total, the month total, the detail ring value) count up from zero on the same 0.9s curve each time the panel opens, with the final text reserving its width so nothing shifts; strings that mix in words stay static.
Today's task total (19pt) reads larger than each task's amount (14pt). After the opening settles, continuous motion carries one meaning only — **tokens are being spent right now**: the liquid surface of a source that a running task on this computer is drawing on ripples gently (about 1.5pt, a 3.6s period; main marks it `active` from the running session's provider, with Cindy-managed providers marking the Cindy balance), and a running task's share bar carries a travelling highlight.
Two "running" markers in the task lists share that meaning: a running task's icon tile has an outline ring that expands and fades on a 2.2s ease-out loop (scale 0.92 → 1.12, opacity 0.7 → 0; In progress rows and Today's usage task rows), and a breathing dot pulses opacity 1 ↔ 0.2 on a 0.8s ease-in-out reversing loop (before "Running 00:12" in a task row, and as the harness-colored dot of a running task in the usage page list).
Under Reduce Motion the ring is not drawn and the dot stays still — in the usage page list a static ring around the dot marks it as running instead. When the task stops, the ripple eases to a flat, still surface over 1.4s; every other tube and the warning glow stay still. Feedback: moving the pointer onto a tube gives its liquid a small nudge (about a third of the opening slosh, scaled by its level, random first direction) that dies down within about a second, and sweeping across the row does not restart a nudge that just began; a pressed tube squeezes to 95% and springs back; the "Open Cindy" `>` slides in once as the panel opens, leans 2pt forward on hover and pushes 4pt on press.
**Routing tree (owner request, 2026-12-03).** Walking the tree is one physical move, a spring (response 0.5s, damping 0.84)
with no bounce-back. Opening a tube pours it out into the layer below: every tube of that layer starts in the spot of the
opened tube, at its level and in its color, and slides to its own column while its liquid finds its own level (spring,
response 0.55s, damping 0.82) and its number counts on from the opened tube's number. The tube whose column is nearest
to that spot is there from the first frame, so the liquid never dims while one layer hands over to the next; the others
come out from behind it (0.16s). The rest of the layer just left fades (0.12s linear), labels ease in after the glass
(0.42s, 35ms later per column), and the fork above draws from its stem outward over 0.6s. Going back is the reverse and
quicker: the tubes gather into that spot at the opened tube's level (spring, response 0.3s, damping 0.92) while their
labels and the fork clear, and 0.2s later the layer above is shown with that tube already standing there; its neighbors
ease in column by column (scale 0.86 → 1 from the base). A tube that was on screen a moment ago keeps its level and only
sloshes once from the move, and numbers the user was just looking at do not count up again. Jumping back several levels
through the path, or opening a quiet row that has no tube, skips the gathering and eases the layer in. Switching scope
slides the thumb, and the new scope's tubes come in 28pt from the side its tab is on, liquids rising as on opening; the
headline crosses over with an 8pt vertical drift. Coming back from a detail page is a page load (liquids rise), not
another pour. Reduce Motion replaces all of it with an immediate change.
These are SwiftUI motions, not Web duration tiers: the Web tokens do not apply inside the native helper. Reduced motion shows the final values without animation and keeps every surface still. The usage card in Mobile’s drawer repeats the opening only, once each time the drawer opens — the 0.9s rise staggered 60ms per tube, the rock and slosh with their lengths scaled to its narrower well, and the count-up of the tube values and of today’s total (0.2s later, like the month total).
The drawer card has no in-use ripple, pointer nudge or press squeeze, and its liquid is drawn on the UI thread by Reanimated (`apps/mobile/src/widgets/usageOpeningMotion.tsx`), not with the Mobile duration tiers. Beyond that card, this exception does not apply to any other Mobile or Web surface.
