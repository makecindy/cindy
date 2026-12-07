/**
 * RightSidebarToggle — 工具面板开关按钮（纯图标，无选中底色）
 * ---------------------------------------------------------------------------
 * 单一一份裸图标按钮，多处复用，两平台同款样式、不同落点：
 *   - Mac：显示入口钉在聊天区右上角；关闭入口跟随侧栏。
 *   - Windows：显示入口始终在聊天区靠面板一侧的角上；关闭入口位于 TabBar 末端。
 *     入口不依赖具体路由页面渲染。
 * `action="show"` 是单向显示 / 聚焦语义，关闭或收起由面板自己的按钮负责。
 * resting 无底无边、仅 hover 底色（用户明确这个开关不要圆底；chip 栈里下方两个
 * chip 保留圆底，裸图标 + 圆底 chip 连成一列）。尺寸 h-7 / 图标 15 / 圆形，与左栏折叠按钮
 * （ChromeActions 的 PanelLeft）同一规格族（DESIGN §5：按钮为胶囊档）。
 * chip 栈容器是 pointer-events-none，本按钮自带 `pointer-events-auto` 才能接收点击
 * （Windows chip 栈约束；mac 在 ContentHeader 里无副作用）。图标随 `side` 翻转:
 * 面板在右 = lucide `PanelRight`(与左栏 `PanelLeft` 对称),面板在左 = `PanelLeft`
 * ——图标画的就是"面板贴哪条边",跟着面板走才不说谎。
 */

import { PanelLeft, PanelRight, X } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Tip } from '@/components/ui/tooltip';
import { useAppShortcutDisplay } from '@/hooks/useAppShortcut';
import { cn } from '@/lib/utils';

export interface RightSidebarToggleProps {
  /** 右栏是否折叠（用于 aria-expanded）。 */
  collapsed: boolean;
  onToggle: () => void;
  /** 面板当前贴哪条边(B2b:由布局树推导,经 MainLayout 下发);决定图标方向。默认 'right'。 */
  side?: 'left' | 'right';
  /** toggle 表达展开 / 收起；show 是聊天区的显示入口；close 是侧栏的关闭入口。 */
  action?: 'toggle' | 'show' | 'close';
  attentionBadge?: ReactNode;
}

export function RightSidebarToggle({
  collapsed,
  onToggle,
  side = 'right',
  action = 'toggle',
  attentionBadge,
}: RightSidebarToggleProps) {
  const { t } = useTranslation();
  const Icon = action === 'close' ? X : side === 'left' ? PanelLeft : PanelRight;
  // B2c:文案只说动作(折叠/展开),不提"右栏"等方位名词 —— 按钮按位置寻址,
  // 管的是"贴这条缘的面板",绑定方位词会在面板换侧后说谎。
  const label = t(
    action === 'close'
      ? 'rightSidebar.tabs.controls.closeAria'
      : action === 'show'
      ? 'rightSidebar.tabs.controls.showAria'
      : collapsed
        ? 'contentHeader.expandPanel'
        : 'contentHeader.collapsePanel',
  );

  const panelToggleShortcut = useAppShortcutDisplay('toggle-right-sidebar');

  return (
    <Tip text={label} shortcut={panelToggleShortcut} side="bottom">
      <button
        type="button"
        className={cn(
          'pointer-events-auto flex h-7 w-7 items-center justify-center rounded-full',
          'text-titlebar-icon',
          'transition-colors',
          'hover:bg-titlebar-button-hover',
        )}
        onClick={onToggle}
        aria-label={label}
        aria-expanded={action === 'close' ? undefined : !collapsed}
      >
        <span className="relative inline-flex">
          <Icon size={15} />
          {collapsed && action !== 'close' && attentionBadge}
        </span>
      </button>
    </Tip>
  );
}
