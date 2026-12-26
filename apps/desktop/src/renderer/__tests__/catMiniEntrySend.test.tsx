// @vitest-environment jsdom
import i18next from 'i18next';
import zh from '../i18n/locales/zh-CN/common.json';
import { beginVoiceNote } from '../cat-mini-voice';
import { beforeAll as setUpLocale } from 'vitest';
setUpLocale(async () => {
  await i18next.init({
    lng: 'zh-CN',
    resources: { 'zh-CN': { translation: zh } },
    interpolation: { escapeValue: false },
  });
});
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { MiniBridge, MiniOffset, MiniTask, MiniView } from '../../shared/catMini';

vi.mock('../features/cc-agent/CindyCatSdfPet', () => ({
  CindyCatSdfPet: ({ paletteKey }: { paletteKey: string }) => <span data-testid="cat" data-palette={paletteKey} />,
}));
vi.mock('../cat-mini-voice', () => ({ beginVoiceNote: vi.fn() }));

const REMOTE_KEY = JSON.stringify(['dev-home', 's-remote']);
const row = (over: Partial<MiniTask>): MiniTask => ({
  sessionId: REMOTE_KEY,
  id: 's-remote',
  deviceId: 'dev-home',
  current: true,
  companion: '远端伙伴',
  rowStatus: 'idle',
  cat: 'idle',
  local: false,
  title: '远端伙伴',
  compactDetail: '',
  lastActivityAt: 0,
  phase: 'idle',
  ...over,
});
const view: MiniView = { owner: 7, available: true, petX: 190, tasks: [row({})] };

const send = vi.fn<MiniBridge['send']>(async (_owner, id) => id ?? '');
const blurListeners = new Set<() => void>();
const viewListeners = new Set<(next: MiniView) => void>();
const listenOffsetListeners = new Set<(offset: MiniOffset | null) => void>();
const bridge: MiniBridge = {
  onFlight: () => () => {},
  onCursor: () => () => {},
  onListenOffset: (l) => {
    listenOffsetListeners.add(l);
    return () => listenOffsetListeners.delete(l);
  },
  fly: () => {},
  landed: async () => {},
  pendingFlight: async () => null,
  view: async () => view,
  subscribe: (l) => {
    viewListeners.add(l);
    return () => viewListeners.delete(l);
  },
  focus: async () => {},
  onBlur: (l) => {
    blurListeners.add(l);
    return () => blurListeners.delete(l);
  },
  ready: async () => {},
  shape: async () => {},
  voice: async (_o, id) => id,
  listening: async () => {},
  drag: () => {},
  disable: async () => {},
  open: async () => {},
  send,
};

beforeAll(async () => {
  Object.assign(window, { catMini: bridge });
  window.matchMedia ??= ((q: string) => ({
    matches: false,
    media: q,
    addEventListener() {},
    removeEventListener() {},
  })) as never;
  const root = document.createElement('div');
  root.id = 'root';
  document.body.appendChild(root);
  const suspendedPaint = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(0);
  try {
    await act(async () => {
      await import('../cat-mini-entry');
    });
    await waitFor(() => expect(document.querySelector('main')?.dataset.flying).toBe('false'));
  } finally {
    suspendedPaint.mockRestore();
  }
});
afterAll(() => window.dispatchEvent(new Event('pagehide')));

async function openComposer() {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '展开黑猫工具栏', hidden: true }));
  });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '给伙伴发消息', hidden: true }));
  });
  await waitFor(() => expect(document.querySelector('main')?.dataset.mode).toBe('write'));
  return screen.getByRole('textbox', { name: '给伙伴发消息', hidden: true }) as HTMLInputElement;
}

describe('desktop cat composer sends to the companion the player sees', () => {
  it('uses the registered palette until the main window publishes its theme', () => {
    expect(document.documentElement.style.getPropertyValue('--surface-elevated')).not.toBe('');
    expect(document.documentElement.style.getPropertyValue('--text-primary')).not.toBe('');
  });

  it('forwards a same-mode palette change to the mounted cat', async () => {
    const cat = screen.getByTestId('cat');
    const before = cat.dataset.palette;
    const theme = { 'companion-black-cat-body': '#123456' };
    await act(async () => {
      for (const publish of viewListeners) publish({ ...view, theme });
    });
    expect(screen.getByTestId('cat')).toBe(cat);
    expect(cat.dataset.palette).not.toBe(before);
    expect(document.documentElement.style.getPropertyValue('--companion-black-cat-body')).toBe('#123456');
    await act(async () => {
      for (const publish of viewListeners) publish(view);
    });
  });

  it('sends to a companion living on another computer (send button)', async () => {
    send.mockClear();
    const field = await openComposer();
    expect(field.placeholder).toContain('远端伙伴');
    await act(async () => {
      fireEvent.change(field, { target: { value: '帮我理一下周报' } });
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '发送', hidden: true }));
    });
    await waitFor(() => expect(send).toHaveBeenCalledWith(7, REMOTE_KEY, '帮我理一下周报'));
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('已发给远端伙伴'));
  });

  it('a focus change during the send press does not swallow the message', async () => {
    send.mockClear();
    const field = await openComposer();
    await act(async () => {
      fireEvent.change(field, { target: { value: '别丢这条' } });
    });
    const button = screen.getByRole('button', { name: '发送', hidden: true });
    await act(async () => {
      fireEvent.pointerDown(button);
      window.dispatchEvent(new Event('blur'));
      for (const l of blurListeners) l();
    });
    expect(document.querySelector('main')?.dataset.mode).toBe('write');
    await act(async () => {
      fireEvent.click(button);
    });
    await waitFor(() => expect(send).toHaveBeenCalledWith(7, REMOTE_KEY, '别丢这条'));
  });

  it('Enter submits, but not while an IME composition is confirming', async () => {
    send.mockClear();
    const field = await openComposer();
    await act(async () => {
      fireEvent.change(field, { target: { value: '中文输入' } });
    });
    const notPrevented = fireEvent.keyDown(field, { key: 'Enter', keyCode: 229 });
    expect(notPrevented).toBe(false);
    expect(send).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.submit(field.closest('form')!);
    });
    await waitFor(() => expect(send).toHaveBeenCalledWith(7, REMOTE_KEY, '中文输入'));
  });

  it.each(['success', 'failure'])('discards a late %s after privacy clears the view', async outcome => {
    let finish!: () => void;
    send.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => outcome === 'success'
        ? resolve(REMOTE_KEY)
        : reject(new Error('[DELIVERY_FAILED] 远端伙伴离线'));
    }));
    const field = await openComposer();
    await act(async () => {
      fireEvent.change(field, { target: { value: '私密草稿' } });
    });
    await act(async () => { fireEvent.submit(field.closest('form')!); });
    await act(async () => {
      for (const publish of viewListeners) publish({ ...view, available: false, tasks: [], catKey: null });
    });
    expect(field.value).toBe('');
    expect(document.querySelector('main')?.dataset.mode).toBe('rest');
    await act(async () => { finish(); });
    expect(screen.queryByRole('status')).toBeNull();
    await act(async () => {
      for (const publish of viewListeners) publish(view);
    });
  });

  it('stops the microphone and clears the recipient when privacy turns on', async () => {
    const capture = { cancel: vi.fn(), finish: vi.fn() };
    vi.mocked(beginVoiceNote).mockResolvedValueOnce(capture);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.desktopCat.tools, hidden: true }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zh.desktopCat.record, hidden: true }));
    });
    expect(document.querySelector('main')?.dataset.mode).toBe('record');
    await act(async () => {
      for (const publish of viewListeners) publish({ ...view, available: false, tasks: [], catKey: null });
    });
    expect(capture.cancel).toHaveBeenCalledTimes(1);
    expect(capture.finish).not.toHaveBeenCalled();
    expect(document.querySelector('main')?.dataset.mode).toBe('rest');
    expect(document.body.textContent).not.toContain('远端伙伴');
    await act(async () => {
      for (const publish of viewListeners) publish(view);
    });
  });

  it('shows why a send failed and keeps the draft', async () => {
    send.mockClear();
    send.mockRejectedValueOnce(
      new Error(
        "Error invoking remote method 'cat-mini:action': Error: [DELIVERY_FAILED] 伙伴所在的电脑已离线，连上后再发",
      ),
    );
    const field = await openComposer();
    await act(async () => {
      fireEvent.change(field, { target: { value: '离线也别丢' } });
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '发送', hidden: true }));
    });
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toBe(
        '伙伴所在的电脑已离线，连上后再发（草稿已保留）',
      ),
    );
    expect(
      (screen.getByRole('textbox', { name: '给伙伴发消息', hidden: true }) as HTMLInputElement)
        .value,
    ).toBe('离线也别丢');
  });

  it('tracks main-window composer listening direction across all quadrants via listenOffset', async () => {
    await act(async () => {
      fireEvent.keyDown(window, { key: 'Escape' });
    });
    await waitFor(() => expect(document.querySelector('main')?.dataset.mode).toBe('rest'));

    await act(async () => {
      const listeningView: MiniView = {
        ...view,
        listenOffset: { dx: -800, dy: 480 },
        tasks: [row({ cat: 'listening' })],
      };
      for (const l of viewListeners) l(listeningView);
    });
    await waitFor(() =>
      expect(document.querySelector('.pet')?.getAttribute('data-state')).toBe('listening'),
    );
    const parseListen = () => {
      const tag = document.querySelector('main')?.dataset.listen ?? '';
      const [x, y] = tag.split(',').map(Number);
      return { tag, x, y };
    };
    const bl = parseListen();
    expect(bl.x).toBeLessThan(-0.8);
    expect(bl.y).toBeLessThan(-0.45);

    await act(async () => {
      for (const l of listenOffsetListeners) l({ dx: 800, dy: 480 });
    });
    const br = parseListen();
    expect(br.x).toBeGreaterThan(0.8);
    expect(br.y).toBeLessThan(-0.45);

    await act(async () => {
      for (const l of listenOffsetListeners) l({ dx: -800, dy: -480 });
    });
    const tl = parseListen();
    expect(tl.x).toBeLessThan(-0.8);
    expect(tl.y).toBeGreaterThan(0.45);

    await act(async () => {
      for (const l of viewListeners)
        l({ ...view, listenOffset: null, tasks: [row({ cat: 'idle' })] });
    });
    await waitFor(() => expect(document.querySelector('main')?.dataset.listen).toBe(''));
  });

  it('renders cleaned unread reply summaries for companions in To Read and keeps multi-item running lists scrollable', async () => {
    const runningTasks = Array.from({ length: 7 }, (_, i) =>
      row({
        id: `run-${i}`,
        sessionId: JSON.stringify([null, `run-${i}`]),
        deviceId: undefined,
        local: true,
        companion: undefined,
        title: `正在执行任务 #${i + 1}`,
        phase: 'running',
        rowStatus: 'running',
        cat: 'working',
      }),
    );
    const unreadWithSummary = row({
      id: 's-remote',
      sessionId: REMOTE_KEY,
      companion: '远端伙伴',
      title: '远端伙伴',
      unread: true,
      phase: 'completed',
      preview:
        '### 已完成\n两项修复均已验证，详见 [实机报告](cindy://session/abc) ![图](cindy-media://blobs/x.png)',
    });
    const unreadNoText = row({
      id: 's-local-empty',
      sessionId: JSON.stringify([null, 's-local-empty']),
      deviceId: undefined,
      local: true,
      companion: 'Cindy',
      title: 'Cindy',
      unread: true,
      phase: 'completed',
      preview: '',
    });

    await act(async () => {
      for (const l of viewListeners) {
        l({ ...view, tasks: [...runningTasks, unreadWithSummary, unreadNoText] });
      }
    });

    expect(document.querySelector('sup')?.textContent).toBe('9');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /待办 9/, hidden: true }));
    });
    await waitFor(() => expect(document.querySelector('main')?.dataset.mode).toBe('todos'));

    const runningList = document.querySelector('.todo-list[aria-label="正在处理"]');
    expect(runningList?.querySelectorAll('.todo-row').length).toBe(7);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /待阅读/, hidden: true }));
    });
    const unreadList = document.querySelector('.todo-list[aria-label="待阅读"]');
    const summaries = [...(unreadList?.querySelectorAll('.todo-summary') ?? [])].map(
      (el) => el.textContent,
    );
    expect(summaries[0]).toBe('已完成 两项修复均已验证，详见 实机报告');
    expect(summaries[1]).toBe('有新回复');

    await act(async () => {
      fireEvent.keyDown(window, { key: 'Escape' });
    });
    await waitFor(() => expect(document.querySelector('main')?.dataset.mode).toBe('rest'));
  });
});
