// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const translate = (key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key;
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ dataOwnerId: 'fixture-owner' }), useOptionalAuthDeviceId: () => null }));
vi.mock('@/hooks/useModelRouteDevices', () => ({
  useModelRouteDevices: () => ({ devices: [], leadAgentDeviceId: null }),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translate, i18n: { language: 'en' } }) }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', async importOriginal => ({
  ...await importOriginal<typeof import('@/features/device-link/useDeviceLinkDeviceList')>(),
  useDeviceLinkDeviceList: () => [],
}));

const mocks = vi.hoisted(() => ({
  BotModelSelectionRequiredError: class extends Error {},
  addBotProfileAndWait: vi.fn(),
  navigate: vi.fn(),
}));
vi.mock('@/state/newMakerDraft', () => ({
  getDraftForPreferenceSync: () => ({
    vendor: 'codex',
    lastByVendor: { codex: { providerId: 'openai', model: 'cindy-selected-model' } },
  }),
}));
vi.mock('@/hooks/useProviderOnboarding', () => ({ useProviderOnboarding: () => ({ visible: false }) }));
vi.mock('@/hooks/useAvailableAgents', () => ({ useAvailableAgents: () => ({ availableVendors: new Set(['codex']), loaded: true }) }));
vi.mock('@/components/onboarding/ConnectProviderCard', () => ({ ConnectProviderCard: () => <div>Shared provider setup</div> }));
vi.mock('../botStore', () => ({
  BotModelSelectionRequiredError: mocks.BotModelSelectionRequiredError,
  addBotProfileAndWait: mocks.addBotProfileAndWait,
  useBotProfiles: () => [],
  subscribeBotGlobalModel: () => () => {},
  getEffectiveBotModelChain: () => [{ harness: 'codex', model: 'cindy-selected-model', providerId: 'openai', effort: 'high', fastMode: false }],
  refreshBotProfiles: vi.fn(),
  retryBotInvitation: vi.fn(),
  getEffectiveBotModelSettings: () => ({ model: 'cindy-selected-model', providerId: 'openai', effort: 'high', fastMode: false }),
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => mocks.navigate, useSearchParams: () => [new URLSearchParams(), vi.fn()] as const }));

import { BotRosterView } from '../BotRosterView';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

const chooseAvatar = vi.fn();
const closeFrame = vi.fn();
const closeDecoder = vi.fn();
const frame = { image: { close: closeFrame } };

async function animatedWebp() {
  const pixels = Buffer.alloc(8 * 8 * 4 * 2);
  for (let i = 0; i < pixels.length; i += 4) pixels.set(i < pixels.length / 2 ? [200, 40, 10, 128] : [10, 60, 220, 255], i);
  return sharp(pixels, { raw: { width: 8, height: 16, pageHeight: 8, channels: 4 } })
    .webp({ lossless: true, loop: 0, delay: [70, 130] }).toBuffer();
}

beforeEach(() => {
  setDataOwnerGeneration('fixture-owner');
  mocks.addBotProfileAndWait.mockReset().mockResolvedValue({ id: 'bot-new', name: 'Mika' });
  mocks.navigate.mockReset();
  chooseAvatar.mockReset();
  closeFrame.mockReset();
  closeDecoder.mockReset();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { localDb: { bots: { chooseAvatarSource: chooseAvatar, generateDraft: vi.fn() } } },
  });
  URL.createObjectURL = vi.fn(() => 'blob:synthetic');
  URL.revokeObjectURL = vi.fn();
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal('Image', class {
    width = 8;
    height = 8;
    naturalWidth = 8;
    naturalHeight = 8;
    onload: (() => void) | null = null;
    decode = vi.fn(async () => {});
    set src(_value: string) {
      queueMicrotask(() => this.onload?.());
    }
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage: vi.fn(),
    clearRect: vi.fn(),
    getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(4) })),
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'high',
  } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,Z2FsbGVyeQ==');
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 8, height: 8, close: vi.fn() })));
  vi.stubGlobal('ImageDecoder', class {
    tracks: { ready: Promise<void>; selectedTrack: { frameCount: number } };
    decode = vi.fn(async () => frame);
    close = closeDecoder;
    constructor({ data }: { data: Uint8Array }) {
      this.tracks = { ready: Promise.resolve(), selectedTrack: { frameCount: Buffer.from(data).toString('latin1').split('ANMF').length - 1 } };
    }
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('creating a local companion with an animated portrait', () => {
  it('keeps the animated WebP instead of flattening it to a still crop', async () => {
    const bytes = await animatedWebp();
    chooseAvatar.mockResolvedValue({ canceled: false, previewDataUrl: `data:image/webp;base64,${bytes.toString('base64')}` });
    render(<BotRosterView inline />);
    fireEvent.click(screen.getByRole('button', { name: 'bots.profile.changeAvatar' }));
    fireEvent.click(screen.getByRole('button', { name: 'bots.guided.upload' }));
    const dialog = within(await screen.findByRole('alertdialog'));
    expect(dialog.getByRole('switch').getAttribute('aria-checked')).toBe('true');
    fireEvent.click(dialog.getByRole('button', { name: 'common.save' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Mika' } });
    const submit = screen.getByRole('button', { name: 'bots.guided.generate' }) as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    await waitFor(() => expect(mocks.addBotProfileAndWait).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Mika',
      avatarImageBase64: bytes.toString('base64'),
    })));
  });
});
