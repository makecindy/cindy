# Cindy Design System（不可约简视觉裁决）

> **读取时机**：新增或修改任何 Desktop/Mobile UI 组件、样式、布局、动效或文案之前
> **适用路径**：`apps/desktop/src/renderer/**`、`apps/mobile/app/**`、`apps/mobile/src/**/*.tsx`、`apps/mobile/src/theme/**`、`packages/design-tokens/**`

- **双模式与语义 Token**：所有界面必须同时成立 Light/Dark，一律使用语义 Token（禁硬编码色值，由 `pnpm check:design-colors` 门禁）；优先复用 `apps/desktop/src/renderer/components/ui/*` 标准原语（`Button`/`Input`/`SearchInput`/`Select`/`Badge`/`ConfirmDialog`/`SettingsRow`/`Spinner` 等）。
- **三层层次**：全窗页面用扁平 `--surface` + 1px `--border-default` 分隔（不做整页 Card 拆分）；居中卡片/弹窗/输入框等浮起控件用 `--surface-elevated`；默认无阴影，仅浮层用 `--shadow-menu`。
- **文本阶梯与层级**：严格遵循 `primary > description > secondary > tertiary > placeholder` 五档中性字色，禁用 `tertiary` 作 placeholder，禁靠 `opacity` 凑灰阶；叠放用 `z-<layer>` token（禁裸 `z-50`/`z-[999]`）。
- **英文与界面文案**：不用 `Please`、`successfully`、直引号或无宾语 `Confirm`/`OK`/`Submit`（由 `check:i18n-glossary` 校验）；全部文案走 `useTranslation()` `t(...)`。
