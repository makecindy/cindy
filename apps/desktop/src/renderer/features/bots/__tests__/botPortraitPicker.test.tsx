// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BotAvatar } from '../BotAvatar';
import { BOT_PORTRAIT_COUNT, BotPortraitPicker, PORTRAIT_PICKER_OWNER_KEY, galleryPortrait } from '../BotPortraitPicker';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { number: number }) => (options ? `${key}-${options.number}` : key),
  }),
}));
const chooseAvatar = vi.fn();
const drawImage = vi.fn();
const decode = vi.fn(async () => {});
beforeEach(() => {
  chooseAvatar.mockReset().mockResolvedValue({ canceled: true });
  vi.stubGlobal('electronAPI', {
    profileChooseAvatar: vi.fn(() => { throw new Error('Account service is unavailable in local mode'); }),
    localDb: { bots: { chooseAvatarSource: chooseAvatar } },
  });
  drawImage.mockClear();
  decode.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal(
    'Image',
    class {
      src = '';
      width = 1024;
      height = 1024;
      decode = decode;
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage,
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue(
    'data:image/png;base64,cG9ydHJhaXQ=',
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('shared teammate portrait gallery', () => {
  it('offers Cindy first, all existing portraits next and upload last', () => {
    const onChange = vi.fn();

    render(<BotPortraitPicker value="existing.png" onChange={onChange} />);
    expect(document.querySelector('img')?.getAttribute('src')).toBe('existing.png');
    fireEvent.click(screen.getByRole('button', { name: 'bots.profile.changeAvatar' }));
    const buttons = within(screen.getByRole('dialog')).getAllByRole('button');
    expect(buttons).toHaveLength(27);
    expect(buttons[0].getAttribute('aria-label')).toBe('Cindy');
    expect(buttons.slice(1, 26).map((button) => button.getAttribute('aria-label'))).toEqual(
      Array.from({ length: 25 }, (_, i) => `bots.guided.portrait-${i + 1}`),
    );
    expect(buttons[26].getAttribute('aria-label')).toBe('bots.guided.upload');
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(buttons[26]);
    expect(chooseAvatar).toHaveBeenCalledOnce();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('returns image bytes when Cindy is explicitly selected', async () => {
    const onChange = vi.fn();
    render(<BotPortraitPicker onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'bots.profile.changeAvatar' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cindy' }));
    await waitFor(() =>
      expect(onChange).toHaveBeenCalledWith('data:image/png;base64,cG9ydHJhaXQ='),
    );
    expect(drawImage.mock.calls[0][0].src).toContain('cindy.png');
    expect(drawImage.mock.calls[0].slice(1)).toEqual([0, 0, 1024, 1024, 0, 0, 256, 256]);
  });

  it.each([1, 4, 5, 16, 25])('slices the 5×5 sheet at equal cell boundaries for gallery choice %i', async (index) => {
    await galleryPortrait(index);
    const cell = index - 1;
    expect(drawImage.mock.calls[0][0].src).toContain('teammate-portrait-gallery.png');
    const cellSize = 1024 / 5;
    expect(drawImage.mock.calls[0].slice(1)).toEqual([
      ((cell % 5) * 1024) / 5,
      (Math.floor(cell / 5) * 1024) / 5,
      cellSize,
      cellSize,
      0,
      0,
      256,
      256,
    ]);
  });

  it.each([-1, BOT_PORTRAIT_COUNT, 0.5])('rejects invalid gallery index %i', async (index) => {
    await expect(galleryPortrait(index)).rejects.toThrow('Unknown portrait');
  });

  it('lets the upload action supersede an earlier pending gallery selection', async () => {
    let complete!: () => void;
    decode.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          complete = resolve;
        }),
    );
    const onChange = vi.fn();

    render(<BotPortraitPicker onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'bots.profile.changeAvatar' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cindy' }));
    fireEvent.click(screen.getByRole('button', { name: 'bots.guided.upload' }));
    await act(async () => complete());
    expect(chooseAvatar).toHaveBeenCalledOnce();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('does not apply a late image selection after leaving the picker', async () => {
    let complete!: () => void;
    decode.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          complete = resolve;
        }),
    );
    const onChange = vi.fn();
    const view = render(<BotPortraitPicker onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'bots.profile.changeAvatar' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cindy' }));
    view.unmount();
    await act(async () => complete());
    expect(onChange).not.toHaveBeenCalled();
  });
});

it.each(['cindy://avatar/preset/cindy', '🤖', '👩🏽‍💻'])(
  'renders a current avatar fallback while prioritizing a new image draft: %s',
  (avatar) => {
    const fallback = <BotAvatar bot={{ name: 'Cindy', avatar }} />;
    const view = render(<BotPortraitPicker fallback={fallback} onChange={vi.fn()} />);
    const trigger = screen.getByRole('button', { name: 'bots.profile.changeAvatar' });
    if (avatar.startsWith('cindy://'))
      expect(trigger.querySelector('img')?.getAttribute('src')).toContain('cindy.png');
    else expect(trigger.textContent).toContain(avatar);
    view.rerender(
      <BotPortraitPicker
        value="data:image/jpeg;base64,/9j/2Q=="
        fallback={fallback}
        onChange={vi.fn()}
      />,
    );
    expect(trigger.querySelectorAll('img')).toHaveLength(1);
    expect(trigger.querySelector('img')?.getAttribute('src')).toBe(
      'data:image/jpeg;base64,/9j/2Q==',
    );
    expect(trigger.textContent).not.toContain(avatar);
  },
);

it.each(['error', 'cancel', 'unmount'])(
  'releases native image preparation on %s without accepting a portrait',
  async (outcome) => {
    let resolve!: (result: { canceled: boolean }) => void;
    chooseAvatar.mockImplementationOnce(() =>
      outcome === 'error'
        ? Promise.reject(new Error('HDR conversion failed'))
        : new Promise((done) => {
            resolve = done;
          }),
    );
    const pending = vi.fn();
    const onChange = vi.fn();
    const view = render(<BotPortraitPicker onChange={onChange} onPreparingChange={pending} />);
    fireEvent.click(screen.getByRole('button', { name: 'bots.profile.changeAvatar' }));
    fireEvent.click(screen.getByRole('button', { name: 'bots.guided.upload' }));
    if (outcome === 'unmount') view.unmount();
    await act(async () => {
      if (outcome !== 'error') resolve({ canceled: true });
    });
    expect(pending.mock.calls).toEqual([[true], [false]]);
    expect(onChange).not.toHaveBeenCalled();
  },
);

it('keeps the newer gallery operation pending when an older decode settles', async () => {
  const decodes: Array<() => void> = [];
  decode.mockImplementation(() => new Promise<void>((resolve) => decodes.push(resolve)));
  const pending = vi.fn();
  const onChange = vi.fn();
  render(<BotPortraitPicker onChange={onChange} onPreparingChange={pending} />);
  fireEvent.click(screen.getByRole('button', { name: 'bots.profile.changeAvatar' }));
  fireEvent.click(screen.getByRole('button', { name: 'Cindy' }));
  fireEvent.click(screen.getByRole('button', { name: 'bots.guided.portrait-1' }));
  await act(async () => decodes[0]());
  expect(pending.mock.calls).toEqual([[true]]);
  expect(onChange).not.toHaveBeenCalled();
  await act(async () => decodes[1]());
  expect(pending.mock.calls).toEqual([[true], [false]]);
  expect(onChange).toHaveBeenCalledOnce();
});

it('releases preparation after a gallery decode failure', async () => {
  decode.mockRejectedValueOnce(new Error('decode failed'));
  const pending = vi.fn();
  const onChange = vi.fn();
  render(<BotPortraitPicker onChange={onChange} onPreparingChange={pending} />);
  fireEvent.click(screen.getByRole('button', { name: 'bots.profile.changeAvatar' }));
  fireEvent.click(screen.getByRole('button', { name: 'Cindy' }));
  expect(pending).toHaveBeenNthCalledWith(1, true);
  await screen.findByRole('alert');
  expect(pending.mock.calls).toEqual([[true], [false]]);
  expect(onChange).not.toHaveBeenCalled();
});

const cropIO = vi.hoisted(() => ({ load: vi.fn(), export: vi.fn() }));
vi.mock('@/components/settings/avatarCropImage', () => ({
  loadAvatarSource: cropIO.load,
  exportAvatarCrop: cropIO.export,
}));

describe('custom portrait crop confirmation', () => {
  let closeBitmap: ReturnType<typeof vi.fn>;
  const upload = () => {
    fireEvent.click(screen.getByRole('button', { name: 'bots.profile.changeAvatar' }));
    fireEvent.click(screen.getByRole('button', { name: 'bots.guided.upload' }));
  };
  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    chooseAvatar.mockResolvedValue({
      canceled: false,
      previewDataUrl: 'data:image/png;base64,c2Ry',
    });
    closeBitmap = vi.fn();
    cropIO.load.mockReset().mockResolvedValue({
      bitmap: { close: closeBitmap },
      size: { width: 800, height: 400 },
    });
    cropIO.export.mockReset().mockResolvedValue({ blob: new Blob(['cropped']) });
    vi.stubGlobal(
      'FileReader',
      class {
        result = 'data:image/png;base64,Y3JvcHBlZA==';
        onload = () => {};
        readAsDataURL() {
          this.onload();
        }
      },
    );
  });

  it('uses the host-prepared SDR source before decoding a custom upload', async () => {
    render(<BotPortraitPicker onChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'bots.profile.changeAvatar' }));
    fireEvent.click(screen.getByRole('button', { name: 'bots.guided.upload' }));
    await waitFor(() => expect(cropIO.load).toHaveBeenCalledWith('data:image/png;base64,c2Ry'));
    expect(chooseAvatar).toHaveBeenCalledOnce();
  });

  const animationUrl = 'data:image/webp;base64,YW5pbWF0ZWQ=';
  function chooseAnimation(byteLength = 479_540) {
    chooseAvatar.mockResolvedValue({ canceled: false, previewDataUrl: animationUrl });
    cropIO.load.mockResolvedValue({
      bitmap: { close: closeBitmap },
      size: { width: 256, height: 256 },
      animatedWebp: { dataUrl: animationUrl, byteLength },
    });
    upload();
  }

  it('keeps an animated upload intact only after the local profile confirms it', async () => {
    const onChange = vi.fn();
    render(<BotPortraitPicker allowAnimatedUpload value="old.png" onChange={onChange} />);
    chooseAnimation();
    const dialog = within(await screen.findByRole('alertdialog'));
    expect(cropIO.load).toHaveBeenCalledWith(animationUrl, { detectAnimation: true });
    expect(dialog.getByRole('switch', { name: 'bots.profile.keepAnimation' }).getAttribute('aria-checked')).toBe('true');
    expect(dialog.getByText('bots.profile.avatarOriginal')).toBeTruthy();
    expect(dialog.queryByRole('group')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole('button', { name: 'common.save' }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith(animationUrl);
    expect(cropIO.export).not.toHaveBeenCalled();
    expect(closeBitmap).toHaveBeenCalledOnce();
  });

  it('lets the user choose a static crop, warns before confirming and allows cancellation', async () => {
    const onChange = vi.fn();
    render(<BotPortraitPicker allowAnimatedUpload onChange={onChange} />);
    chooseAnimation();
    const dialog = within(await screen.findByRole('alertdialog'));
    fireEvent.click(dialog.getByRole('switch'));
    expect(dialog.getByText('bots.profile.avatarStaticCrop')).toBeTruthy();
    expect(dialog.getByRole('group')).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: 'settings.userProfile.edit.cancel' }));
    expect(onChange).not.toHaveBeenCalled();
    expect(closeBitmap).toHaveBeenCalledOnce();
    chooseAnimation();
    const reopened = within(await screen.findByRole('alertdialog'));
    expect(reopened.getByRole('switch').getAttribute('aria-checked')).toBe('true');
    fireEvent.click(reopened.getByRole('switch'));
    fireEvent.click(reopened.getByRole('button', { name: 'settings.userProfile.edit.crop.done' }));
    await waitFor(() => expect(onChange).toHaveBeenCalledExactlyOnceWith('data:image/png;base64,Y3JvcHBlZA=='));
    expect(cropIO.export).toHaveBeenCalledOnce();
  });

  it('explains the limit and only offers a still crop for oversized animations', async () => {
    const onChange = vi.fn();
    render(<BotPortraitPicker allowAnimatedUpload onChange={onChange} />);
    chooseAnimation(5 * 1024 * 1024 + 1);
    const dialog = within(await screen.findByRole('alertdialog'));
    expect(dialog.getByText('bots.profile.avatarAnimationTooLarge')).toBeTruthy();
    expect(dialog.queryByRole('switch')).toBeNull();
    expect(dialog.getByRole('group')).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: 'settings.userProfile.edit.crop.done' }));
    await waitFor(() => expect(onChange).toHaveBeenCalledExactlyOnceWith('data:image/png;base64,Y3JvcHBlZA=='));
  });

  it('leaves the regular upload path unchanged when animation preservation is unavailable', async () => {
    const onChange = vi.fn();
    render(<BotPortraitPicker onChange={onChange} />);
    chooseAnimation();
    const dialog = within(await screen.findByRole('alertdialog'));
    expect(cropIO.load).toHaveBeenCalledExactlyOnceWith(animationUrl);
    expect(dialog.queryByRole('switch')).toBeNull();
    fireEvent.click(dialog.getByRole('button', { name: 'settings.userProfile.edit.crop.done' }));
    await waitFor(() => expect(onChange).toHaveBeenCalledExactlyOnceWith('data:image/png;base64,Y3JvcHBlZA=='));
  });

  it('retains the old avatar until Done and submits exported bytes', async () => {
    const onChange = vi.fn();
    render(<BotPortraitPicker value="old.png" onChange={onChange} />);
    upload();
    await screen.findByRole('alertdialog');
    expect(onChange).not.toHaveBeenCalled();
    expect(document.querySelector('img')?.getAttribute('src')).toBe('old.png');
    fireEvent.click(screen.getByRole('button', { name: 'settings.userProfile.edit.crop.done' }));
    await waitFor(() =>
      expect(onChange).toHaveBeenCalledExactlyOnceWith('data:image/png;base64,Y3JvcHBlZA=='),
    );
    expect(cropIO.export.mock.calls[0][1]).toEqual({ cx: 400, cy: 200, side: 400 });
    expect(closeBitmap).toHaveBeenCalledOnce();
  });

  it('cancels without changing the avatar and permits selecting the same file again', async () => {
    const onChange = vi.fn();
    render(<BotPortraitPicker value="old.png" onChange={onChange} />);
    upload();
    await screen.findByRole('alertdialog');
    fireEvent.click(screen.getByRole('button', { name: 'settings.userProfile.edit.cancel' }));
    expect(onChange).not.toHaveBeenCalled();
    expect(closeBitmap).toHaveBeenCalledOnce();
    upload();
    await screen.findByRole('alertdialog');
    expect(cropIO.load).toHaveBeenCalledTimes(2);
  });

  it('rejects a corrupt image and releases the navigation guard', async () => {
    cropIO.load.mockRejectedValueOnce(new Error('Invalid image'));
    const onChange = vi.fn();
    const pending = vi.fn();
    render(<BotPortraitPicker onChange={onChange} onPreparingChange={pending} />);
    upload();
    await screen.findByRole('alert');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    expect(pending.mock.calls).toEqual([[true], [false]]);
  });

  it('discards a decoded upload after the picker unmounts', async () => {
    let resolve!: (source: unknown) => void;
    cropIO.load.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const onChange = vi.fn();
    const view = render(<BotPortraitPicker onChange={onChange} />);
    upload();
    await act(async () => {});
    view.unmount();
    await act(async () =>
      resolve({ bitmap: { close: closeBitmap }, size: { width: 800, height: 400 } }),
    );
    expect(closeBitmap).toHaveBeenCalledOnce();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('selects the built-in minimalist black cat live avatar radio and renders live preview', () => {
    const onChange = vi.fn();
    const { rerender } = render(<BotPortraitPicker allowLiveAvatar onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'bots.profile.changeAvatar' }));
    const radio = screen.getByRole('radio');
    expect(radio.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(radio);
    expect(onChange).toHaveBeenCalledWith('cindy://avatar/live/blackcat');

    rerender(<BotPortraitPicker allowLiveAvatar value="cindy://avatar/live/blackcat" onChange={onChange} />);
    expect(screen.getByTestId('portrait-picker-live-cat')).not.toBeNull();
  });
});

vi.mock('../animated-avatar/AnimatedCompanionPortrait', () => ({
  AnimatedCompanionPortrait: ({ portraitIndex, ownerKey }: { portraitIndex: number; ownerKey: string }) => (
    <span data-hovered-portrait={portraitIndex} data-preview-owner={ownerKey} />
  ),
}));

describe('hovered portrait preview lifecycle', () => {
  const previews = () =>
    Array.from(document.querySelectorAll<HTMLElement>('[data-hovered-portrait]')).map((node) =>
      node.getAttribute('data-hovered-portrait'),
    );
  const flushDismissal = () =>
    act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
  const openPicker = () => {
    const trigger = screen.getByRole('button', { name: 'bots.profile.changeAvatar' });
    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
  };
  const portraitTile = (index: number) =>
    screen.getByRole('button', { name: index === 0 ? 'Cindy' : `bots.guided.portrait-${index}` });

  it('animates only the tile under the pointer', () => {
    render(<BotPortraitPicker onChange={vi.fn()} />);
    openPicker();
    fireEvent.pointerEnter(portraitTile(3));
    expect(previews()).toEqual(['3']);
    fireEvent.pointerEnter(portraitTile(4));
    expect(previews()).toEqual(['4']);
    fireEvent.pointerLeave(portraitTile(4));
    expect(previews()).toEqual([]);
  });

  it('namespaces the hover preview away from companion ids', () => {
    render(<BotPortraitPicker onChange={vi.fn()} />);
    openPicker();
    fireEvent.pointerEnter(portraitTile(0));
    const preview = document.querySelector('[data-hovered-portrait]');
    expect(preview?.getAttribute('data-preview-owner')).toBe(PORTRAIT_PICKER_OWNER_KEY);
    expect(PORTRAIT_PICKER_OWNER_KEY).toBe('#portrait-picker');
    expect(PORTRAIT_PICKER_OWNER_KEY).not.toBe('portrait-picker');
  });

  it.each([
    [
      'escape',
      () => {
        fireEvent.keyDown(document.body, { key: 'Escape', code: 'Escape' });
      },
    ],
    [
      'an outside pointer press',
      () => {
        fireEvent.pointerDown(document.body);
        fireEvent.click(document.body);
      },
    ],
  ])('drops the hovered preview after closing with %s and reopening', async (_path, close) => {
    render(<BotPortraitPicker onChange={vi.fn()} />);
    openPicker();
    await flushDismissal();
    fireEvent.pointerEnter(portraitTile(6));
    expect(previews()).toEqual(['6']);
    close();
    await flushDismissal();
    expect(screen.queryByRole('dialog')).toBeNull();
    openPicker();
    expect(screen.getByRole('dialog')).not.toBeNull();
    expect(previews()).toEqual([]);
    fireEvent.pointerEnter(portraitTile(7));
    expect(previews()).toEqual(['7']);
  });

  it('drops the hovered preview when a selection closes the picker', async () => {
    const onChange = vi.fn();
    render(<BotPortraitPicker onChange={onChange} />);
    openPicker();
    fireEvent.pointerEnter(portraitTile(2));
    fireEvent.click(portraitTile(2));
    await waitFor(() => expect(onChange).toHaveBeenCalledOnce());
    expect(screen.queryByRole('dialog')).toBeNull();
    openPicker();
    expect(previews()).toEqual([]);
  });

  it('drops the hovered preview when the picker becomes unavailable', () => {
    const view = render(<BotPortraitPicker onChange={vi.fn()} />);
    openPicker();
    fireEvent.pointerEnter(portraitTile(0));
    expect(previews()).toEqual(['0']);
    view.rerender(<BotPortraitPicker onChange={vi.fn()} disabled />);
    expect(screen.queryByRole('dialog')).toBeNull();
    view.rerender(<BotPortraitPicker onChange={vi.fn()} />);
    expect(previews()).toEqual([]);
  });
});
