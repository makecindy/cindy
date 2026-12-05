# Cindy Design System（不可约简视觉裁决）

> **读取时机**：新增或修改任何 Desktop/Mobile UI 组件、样式、布局、动效或文案之前
> **适用路径**：`apps/desktop/src/renderer/**`、`apps/mobile/app/**`、`apps/mobile/src/**/*.tsx`、`apps/mobile/src/theme/**`、`packages/design-tokens/**`

- **双模式与语义 Token**：所有界面必须同时成立 Light/Dark，一律使用语义 Token（禁硬编码色值，由 `pnpm check:design-colors` 门禁）；优先复用 `apps/desktop/src/renderer/components/ui/*` 标准原语（`Button`/`Input`/`SearchInput`/`Select`/`Badge`/`ConfirmDialog`/`SettingsRow`/`Spinner` 等）。
- **三层层次**：全窗页面用扁平 `--surface` + 1px `--border-default` 分隔（不做整页 Card 拆分）；居中卡片/弹窗/输入框等浮起控件用 `--surface-elevated`；默认无阴影，仅浮层用 `--shadow-menu`。
- **文本阶梯与层级**：严格遵循 `primary > description > secondary > tertiary > placeholder` 五档中性字色，禁用 `tertiary` 作 placeholder，禁靠 `opacity` 凑灰阶；叠放用 `z-<layer>` token（禁裸 `z-50`/`z-[999]`）。
- **单一动效焦点与视觉克制**：同屏尽量只保留一个主动态焦点，避免多个 spinner/光环同时争抢注意力；状态与进度优先用结构化视觉（分段条、进度环、节奏条、大纲）表达而非长段解释文案，图标 + tooltip 能说清就不堆冗余文字标签；刷新态静默更新、保留旧内容不闪白。
- **渐变与环状动效例外**：默认使用扁平语义 Token；经批准的品牌/连接态多段渐变例外须将全套调色板色标集中定义在对应主题 token（如 `apps/mobile/src/theme/tokens.ts` 的 `resolveHomeAvatarRingPalette`），每个组件实例用 `useId()` 隔离 SVG `<Defs>` ID，对 `rotation={-90}` 等旋转 SVG 做渐变坐标补偿，并遵守 `useReducedMotion()`。当前显式例外：`apps/mobile/src/components/HomeConnectionAvatar.tsx` 头像连接环。
- **英文与界面文案**：不用 `Please`、`successfully`、直引号或无宾语 `Confirm`/`OK`/`Submit`（由 `check:i18n-glossary` 校验）；全部文案走 `useTranslation()` `t(...)`。
- **手机任务与项目全滑**：iOS／Android 共用 `useTaskRowSwipeWidth.ts`，阈值按实际行宽取 `clamp(160pt, 55% 行宽, 248pt)`；项目标题左滑越过同一阈值，松手只打开预填的新建页。iOS 只按位移触发，动作文字出现即表示松手生效，回拉超过 12pt 可取消；主图标轻弹确认，遵循减弱动态效果。左滑完成／归档在原位生效并随行收拢，取消归档和右滑已读回位，不拉伸到整行宽度。

## 生成的语义色表与字号阶梯（DS-8）

<!-- BEGIN GENERATED DS-8: numeric-type -->
- **UI 段:{10, 11, 12, 13, 14, 15, 16}px;标题 / 内容段:{18, 20, 24, 28}px。** 下限 10px —— 9px 及以下禁止(再小就不是文字是纹理)。
<!-- END GENERATED DS-8: numeric-type -->

<!-- BEGIN GENERATED DS-8: semantic-colors -->
| Category | Slot | Classic Light | Classic Dark | Primary use |
| --- | --- | --- | --- | --- |
| **Surface** | `--surface` | `#f8f8f6` | `#1f1f1e` | Page Surface (hex form) |
|  | `--surface-hsl` | `60 12.5% 97%` | `60 2% 12%` | Same, HSL triplet — consume via `hsl(var(--xxx))` |
|  | `--surface-elevated` | `#ffffff` | `#2c2c2a` | Card lift / dialogs / popovers |
|  | `--surface-elevated-soft` | `#e5e5e5` | `#2c2c2a` | Disabled-state Card |
|  | `--surface-card-ivory` | `#faf9f5` | `#2c2c2a` | Slightly warm ivory Card (Settings) |
|  | `--surface-chip` | `#e5e5e5` | `#3c3c3a` | Chips / pills / selected rows |
|  | `--surface-chip-alt` | `#e5e5e5` | `#2c2c2a` | Chip variant that collapses to Card in Dark |
|  | `--surface-hover` | `#e5e5e5` | `#3c3c3a` | General hover bg |
|  | `--surface-hover-soft` | `#f8f8f6` | `#3c3c3a` | Soft hover bg |
|  | `--surface-hover-hsl` | `0 0% 90%` | `60 2% 23%` | Hover, HSL form |
|  | `--surface-on-card` | `#ffffff` | `#1f1f1e` | Dark foreground on CTAs / checked icons |
| **Border** | `--border-default` | `#d7d7d4` | `#3c3c3a` | This spec's Board 1px border |
|  | `--border-default-hsl` | `60 3% 84%` | `60 2% 23%` | Board, HSL form |
|  | `--border-shadcn-hsl` | `0 0% 90%` | `30 4% 28%` | shadcn input/border HSL |
|  | `--border-transparent-mixed` | `transparent` | `#3c3c3a` | Single-side borders (progress track etc.) |
| **Text** | `--text-primary` | `#262626` | `#d4d4d4` | Primary headings / body |
|  | `--text-primary-hsl` | `0 0% 15%` | `0 0% 83%` | Primary, HSL form |
|  | `--text-primary-on-dark` | `#262626` | `#ffffff` | Inverse text (stop-button icon etc.) |
|  | `--text-primary-emphasis` | `#1a1a1a` | `#d4d4d4` | Plan emphasized primary text |
|  | `--text-primary-inv` | `#1a1a1a` | `#ffffff` | Plan-action approve text |
|  | `--text-primary-body-strong` | `#525252` | `#d4d4d4` | Plan content body, strong |
|  | `--text-secondary` | `#737373` | `#a3a3a3` | Secondary text / icons |
|  | `--text-secondary-cross` | `#a3a3a3` | `#a3a3a3` | Lighter cross-theme secondary |
|  | `--text-secondary-mid` | `#525252` | `#a3a3a3` | Muted body text |
|  | `--text-tertiary` | `#a3a3a3` | `#737373` | Tertiary text / metadata (never placeholders — use --text-placeholder) |
|  | `--text-tertiary-stone` | `#737373` | `#737373` | Cross-theme Stone tertiary |
|  | `--text-tertiary-mid` | `#525252` | `#737373` | Mid-gray tertiary |
|  | `--text-tertiary-hsl` | `0 0% 45%` | `0 0% 64%` | Secondary tier (`--text-secondary`), HSL form — sidebar muted / welcome text |
|  | `--text-disabled` | `#d4d4d4` | `#525252` | Disabled / failed |
|  | `--text-disabled-tertiary` | `#a3a3a3` | `#737373` | Disabled placeholder variant |
|  | `--text-placeholder` | `#c4c4c4` | `#525252` | Unified placeholder slot (lighter than tertiary — reads as empty); chat/ask/settings/plan-action-fb inputs all resolve here |
| **Accent** | `--accent-cta-bg` | `#262626` | `#ffffff` | Inverse CTA bg |
|  | `--accent-cta-bg-pure` | `#000000` | `#ffffff` | Pure CTA bg |
|  | `--accent-emphasis` | `#262626` | `#d4d4d4` | Settings primary button etc. |
|  | `--accent-soft` | `#262626` | `#ffffff` | Soft accent (folder button etc.) |
|  | `--accent-hover` | `#262626` | `#e5e5e5` | CTA pressed/hover |
|  | `--accent-pure-cta-fg` | `#ffffff` | `#000000` | Pure-inverse CTA text |
<!-- END GENERATED DS-8: semantic-colors -->
