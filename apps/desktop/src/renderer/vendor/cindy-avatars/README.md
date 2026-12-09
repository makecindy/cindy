# cindy-avatars (vendored)

Cindy 设计团队交付的伙伴动态头像引擎：26 位伙伴的纯内联 SVG 2.5D 分层纸偶，零依赖 ES Module，原样 vendor 进仓库。

- **来源**: Cindy 设计团队交付包 `cindy-avatars-handoff/sdk/`（2026-12-09）
- **文件**: `cindy-avatars.js`、`cindy-avatars.d.ts`，未做任何修改
- **License**: Apache-2.0（Cindy 自有资产，见同目录 `LICENSE`）
- **伙伴序号**: `PARTNER_BY_CLIENT_INDEX[i]` 与 `BotPortraitPicker` 的第 `i` 个内置形象一一对应（0 = Cindy）

## 更新方式

```bash
cp <handoff>/sdk/cindy-avatars.{js,d.ts} ./
pnpm --filter desktop portraits:render
```

第二步用新引擎重新渲染内置形象图（`resources/teammate-portrait-gallery.png` 与各端 `cindy.png`），并刷新形象指纹表。

## 不要直接 import 这个目录

业务方一律走 `@/features/bots/animated-avatar`，它负责按需加载、每位伙伴独立状态、减弱动态效果回退和销毁。
