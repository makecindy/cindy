import { companionAvatarPreset } from '@/components/companionAvatarPresets';
import {
  desktopEntryGlyph,
  type DesktopEntryAvatar,
} from './desktopEntryModel';

export type DesktopEntryIcon =
  | { kind: 'image'; pngBase64: string; background?: string }
  | { kind: 'glyph'; text: string; background?: string }
  | { kind: 'brand' };

export interface DesktopEntryIconInput {
  avatar?: DesktopEntryAvatar | null;
  name: string;
  deviceId: string;
  cachedAvatarUri?: (identity: string) => Promise<string | null>;
  mediaAvatarUri?: () => Promise<string | null>;
}

export async function resolveDesktopEntryIcon(input: DesktopEntryIconInput): Promise<DesktopEntryIcon> {
  const background = avatarColor(input.avatar?.color);
  const glyph = desktopEntryGlyph(input.avatar, input.name);
  const fallback: DesktopEntryIcon = glyph
    ? { kind: 'glyph', text: glyph, background }
    : { kind: 'brand' };
  try {
    const uri = await avatarUri(input);
    if (!uri) return fallback;
    const pngBase64 = await avatarPng(uri);
    return pngBase64 ? { kind: 'image', pngBase64, background } : fallback;
  } catch {
    return fallback;
  }
}

async function avatarUri(input: DesktopEntryIconInput): Promise<string | null> {
  const value = input.avatar?.value?.trim() ?? '';
  if (!value) return null;
  const preset = companionAvatarPreset(value);
  if (preset) return bundledAssetUri(preset);
  if (input.avatar?.kind !== 'media') return null;
  const cached = await input.cachedAvatarUri?.(JSON.stringify([input.deviceId, value])).catch(() => null);
  if (cached) return cached;
  return (await input.mediaAvatarUri?.().catch(() => null)) ?? null;
}

async function bundledAssetUri(moduleId: number): Promise<string | null> {
  const { Asset } = await import('expo-asset');
  const asset = Asset.fromModule(moduleId);
  if (!asset.localUri) await asset.downloadAsync();
  return asset.localUri ?? asset.uri ?? null;
}

async function avatarPng(uri: string): Promise<string | null> {
  const [{ ImageManipulator, SaveFormat }, { File }] = await Promise.all([
    import('expo-image-manipulator'),
    import('expo-file-system'),
  ]);
  const context = ImageManipulator.manipulate(uri);
  let image: Awaited<ReturnType<typeof context.renderAsync>> | undefined;
  try {
    context.resize({ width: 256 });
    image = await context.renderAsync();
    const saved = await image.saveAsync({ format: SaveFormat.PNG, base64: true });
    try {
      new File(saved.uri).delete();
    } catch {
    }
    return saved.base64 ?? null;
  } finally {
    image?.release();
    context.release();
  }
}

function avatarColor(value: string | undefined): string | undefined {
  return value && /^#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?$/.test(value) ? value : undefined;
}
