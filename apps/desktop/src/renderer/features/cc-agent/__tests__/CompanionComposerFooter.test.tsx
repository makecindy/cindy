// @vitest-environment jsdom
/**
 * Companion chat composer footer row (plugin statusbar + native quota indicator).
 *
 * 测试价值
 * - 生产入口与可观察结果：真实 CompanionComposerFooter 组件；验证伙伴聊天框下方能够同时呈现左侧插件
 *   statusbar 与右侧原生剩余额度入口，且在两者均停用（如侧栏精简窗 hideRuntimeControls 且无插件
 *   statusbar）时不渲染多余空行。
 * - 规则依据：伙伴聊天框与普通任务底栏的职责边界（只保留插件 statusbar 与原生剩余额度，不展示工作目录、
 *   worktree、项目记忆图标与上下文容量环），同时避免因外层 display:none 阻断 PluginUiSlot 可见性监听。
 * - 现有覆盖缺口：此前 CCAgentSessionView 的 botChatIdentity 分支只挂了裸 PluginUiSlot，没有任何针对
 *   伙伴底栏额度展示与空态收敛的单测覆盖。
 * - 最小失败输入与 tier：unit(jsdom)；传入 quotaIndicator 后仍未渲染、仅传 pluginStatusbar 时外层被隐藏
 *   或缺少容器、或两者都为空时仍多出占位节点。
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { CompanionComposerFooter } from '../CompanionComposerFooter';

afterEach(() => {
  cleanup();
});

describe('CompanionComposerFooter', () => {
  it.each([
    {
      name: 'renders right-aligned quota indicator without plugin statusbar',
      hasPluginStatusbar: false,
      pluginStatusbar: null,
      quotaIndicator: <button type="button">剩余 68%</button>,
      expectFooter: true,
      expectQuota: '剩余 68%',
      expectPlugin: null,
    },
    {
      name: 'renders both plugin statusbar on the left and quota indicator on the right',
      hasPluginStatusbar: true,
      pluginStatusbar: <button type="button">Magpie 剩余 87%</button>,
      quotaIndicator: <button type="button">剩余 68%</button>,
      expectFooter: true,
      expectQuota: '剩余 68%',
      expectPlugin: 'Magpie 剩余 87%',
    },
    {
      name: 'keeps plugin statusbar mounted and visible when quota indicator is hidden',
      hasPluginStatusbar: true,
      pluginStatusbar: <span role="status">插件状态</span>,
      quotaIndicator: null,
      expectFooter: true,
      expectQuota: null,
      expectPlugin: '插件状态',
    },
    {
      name: 'returns null when neither plugin statusbar nor quota indicator is active',
      hasPluginStatusbar: false,
      pluginStatusbar: <button type="button">should not mount</button>,
      quotaIndicator: null,
      expectFooter: false,
      expectQuota: null,
      expectPlugin: null,
    },
  ])('$name', ({ hasPluginStatusbar, pluginStatusbar, quotaIndicator, expectFooter, expectQuota, expectPlugin }) => {
    const { container } = render(
      <CompanionComposerFooter
        hasPluginStatusbar={hasPluginStatusbar}
        pluginStatusbar={pluginStatusbar}
        quotaIndicator={quotaIndicator}
      />,
    );

    if (!expectFooter) {
      expect(container.firstChild).toBeNull();
      return;
    }

    const footer = screen.getByTestId('companion-composer-footer');
    expect(footer).toBeTruthy();
    expect(footer.className).not.toContain('hidden');

    if (expectQuota) {
      const quotaBox = screen.getByTestId('companion-composer-quota');
      expect(quotaBox.textContent).toContain(expectQuota);
    } else {
      expect(screen.queryByTestId('companion-composer-quota')).toBeNull();
    }

    if (expectPlugin) {
      expect(footer.textContent).toContain(expectPlugin);
    } else {
      expect(screen.queryByText('should not mount')).toBeNull();
    }
  });
});
