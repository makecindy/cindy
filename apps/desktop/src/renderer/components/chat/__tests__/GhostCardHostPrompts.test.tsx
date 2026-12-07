// @vitest-environment jsdom
import { cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { GhostCardPromptPanel } from '../GhostCardHostPrompts';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

afterEach(cleanup);

/** 点遮罩:mousedown 必须被 preventDefault(保住焦点),且不触发任何关闭回调。 */
function pressScrim(): boolean {
  const scrim = screen.getByTestId('ghost-card-scrim');
  const down = createEvent.mouseDown(scrim);
  fireEvent(scrim, down);
  fireEvent.mouseUp(scrim);
  fireEvent.click(scrim);
  return down.defaultPrevented;
}

it('prompt panel keeps typed text when the scrim is clicked and closes only via Cancel or Escape', () => {
  const onCancel = vi.fn();
  const onSubmit = vi.fn();
  render(
    <GhostCardPromptPanel
      top={0}
      left={0}
      placeholder=""
      text="draft prompt"
      onTextChange={() => {}}
      onSubmit={onSubmit}
      onCancel={onCancel}
    />,
  );
  const textarea = screen.getByPlaceholderText('chat.mivoAction.promptPlaceholder');
  expect(pressScrim()).toBe(true);
  expect(onCancel).not.toHaveBeenCalled();
  expect(onSubmit).not.toHaveBeenCalled();
  expect((textarea as HTMLTextAreaElement).value).toBe('draft prompt');

  fireEvent.keyDown(textarea, { key: 'Escape' });
  expect(onCancel).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'chat.mivoAction.promptCancel' }));
  expect(onCancel).toHaveBeenCalledTimes(2);
  fireEvent.keyDown(textarea, { key: 'Enter' });
  expect(onSubmit).toHaveBeenCalledTimes(1);
});

// 回归测试（PR #15600 P1）：MessageStream 滚动容器加 contain: size layout style 后，
// BlockingScrim 与输入面板必须一并 portal 到 document.body，既保证 fixed inset-0 覆盖全窗口、
// 又保证面板（z-50）与遮罩（z-page-top）同在根层叠上下文且跟随锚点滚动更新视口坐标。
it('portals scrim and prompt panel to document.body outside a contained ancestor and tracks anchor viewport coords on scroll', () => {
  let anchorTop = 240;
  let anchorLeft = 360;
  const rectSpy = vi
    .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid === 'ghost-card-prompt-anchor') {
        return new DOMRect(anchorLeft, anchorTop, 0, 0);
      }
      return new DOMRect(0, 0, 0, 0);
    });
  try {
    const { container } = render(
      <div data-testid="contained-scroll" style={{ contain: 'size layout style' }}>
        <div style={{ position: 'relative' }}>
          <GhostCardPromptPanel
            top={48}
            left={16}
            placeholder=""
            text="keep draft"
            onTextChange={() => {}}
            onSubmit={() => {}}
            onCancel={() => {}}
          />
        </div>
      </div>,
    );

    const contained = screen.getByTestId('contained-scroll');
    const anchor = screen.getByTestId('ghost-card-prompt-anchor');
    const scrim = screen.getByTestId('ghost-card-scrim');
    const panel = screen.getByTestId('ghost-card-prompt-panel');

    expect(contained.contains(anchor)).toBe(true);
    expect(container.contains(scrim)).toBe(false);
    expect(container.contains(panel)).toBe(false);
    expect(scrim.parentElement).toBe(document.body);
    expect(panel.parentElement).toBe(document.body);
    expect(panel.style.top).toBe('240px');
    expect(panel.style.left).toBe('360px');

    // 消息区滚动后，固定定位面板同步跟随锚点最新视口坐标。
    anchorTop = 180;
    anchorLeft = 340;
    fireEvent.scroll(contained);
    expect(panel.style.top).toBe('180px');
    expect(panel.style.left).toBe('340px');
  } finally {
    rectSpy.mockRestore();
  }
});
