import { createHash } from 'node:crypto';
import type { AppearanceSettings } from '../shared/appearanceSettings.js';
import { parseThemeSelection, type ThemeSelection } from '../shared/appearanceDefinition.js';
import { isValidCompanionWallpaperKey, type CompanionWallpaperMap } from '../shared/companionWallpapers.js';
import { LOCAL_THEME_SUFFIX } from '../shared/local-themes.js';
import { extractIpcError } from '../shared/ipcError.js';
import { throwIpcError } from './utils/ipcValidate.js';
import {
  encodeWallpaperMediaPayload,
  parseAppearanceResetFields,
  type HostThemeSelectionPayload,
  type WallpaperMediaMimeType,
  type WallpaperMediaPayload,
} from './attachedAppearanceCore.js';

export interface PreparedWallpaperBytes { readonly buffer: Buffer; readonly mimeType: WallpaperMediaMimeType }
export interface PreparedThemeForHost {
  readonly defaults: Partial<AppearanceSettings>;
  readonly wallpaper?: PreparedWallpaperBytes;
  readonly fallbackWallpaper?: { readonly buffer: Buffer; readonly mimeType: 'image/webp' };
}

function clientWallpaperUrlForBytes(buffer: Buffer, mimeType: WallpaperMediaMimeType): string {
  const hash = createHash('sha256').update(buffer).digest('hex');
  return `cindy-media://client-wallpaper/${hash}${mimeType === 'video/mp4' ? '.mp4' : '.webp'}`;
}

function rethrowWallpaperError(error: unknown, fallbackMessage: string): never {
  const ipc = extractIpcError(error);
  if (ipc) throwIpcError(ipc.code, ipc.message);
  throwIpcError('INTERNAL', fallbackMessage);
}

export async function runHostGlobalWallpaperImport(ports: {
  check(): void; checkDelivery(): void; pickAndPrepare(): Promise<PreparedWallpaperBytes | null>;
  invoke(payload: WallpaperMediaPayload): Promise<AppearanceSettings>; publish(settings: AppearanceSettings): void;
}): Promise<AppearanceSettings | null> {
  ports.check();
  let prepared: PreparedWallpaperBytes | null;
  try { prepared = await ports.pickAndPrepare(); } catch (error) { rethrowWallpaperError(error, 'Unable to import wallpaper image'); }
  if (!prepared) return null;
  ports.check();
  const settings = await ports.invoke(encodeWallpaperMediaPayload(prepared));
  ports.checkDelivery();
  ports.publish(settings);
  return settings;
}

export async function runHostCompanionWallpaperImport(key: unknown, ports: {
  check(): void; checkDelivery(): void; pickAndPrepare(): Promise<PreparedWallpaperBytes | null>;
  invoke(validKey: string, payload: WallpaperMediaPayload): Promise<CompanionWallpaperMap>;
}): Promise<CompanionWallpaperMap | null> {
  if (!isValidCompanionWallpaperKey(key)) throwIpcError('INVALID_PARAMS', 'Invalid buddy wallpaper key');
  ports.check();
  let prepared: PreparedWallpaperBytes | null;
  try { prepared = await ports.pickAndPrepare(); } catch (error) { rethrowWallpaperError(error, 'Unable to import wallpaper image'); }
  if (!prepared) return null;
  ports.check();
  const map = await ports.invoke(key, encodeWallpaperMediaPayload(prepared));
  ports.checkDelivery();
  return map;
}

export async function runHostResetAppearanceFields(rawFields: unknown, ports: {
  check(): void; checkDelivery(): void;
  invoke(fields: string[]): Promise<AppearanceSettings>; publish(settings: AppearanceSettings): void;
}): Promise<AppearanceSettings> {
  const fields = parseAppearanceResetFields(rawFields);
  ports.check();
  const settings = await ports.invoke(fields);
  ports.checkDelivery();
  ports.publish(settings);
  return settings;
}

export function createHostThemeSelectionController() {
  let generation = 0;
  let attachment = 0;
  let tail: Promise<void> = Promise.resolve();
  return {
    reset() { ++generation; ++attachment; },
    async select(raw: unknown, ports: {
      check(): void; checkDelivery(): void;
      prepareTheme(selection: ThemeSelection): Promise<PreparedThemeForHost>;
      invoke(payload: HostThemeSelectionPayload | null): Promise<AppearanceSettings>;
      commitProjection(selection: ThemeSelection | undefined, values?: Partial<AppearanceSettings>): void;
      readCurrent(): AppearanceSettings; publish(settings: AppearanceSettings): void;
    }): Promise<AppearanceSettings> {
      const selection = raw === null ? null : parseThemeSelection(raw);
      if (raw !== null && (!selection || !selection.familyId.endsWith(LOCAL_THEME_SUFFIX))) {
        throwIpcError('INVALID_PARAMS', 'Invalid theme package selection');
      }
      ports.check();
      const myGeneration = ++generation;
      const origin = attachment;
      function submit(payload: HostThemeSelectionPayload | null, commit: () => void) {
        const result = tail.then(async () => {
          ports.check();
          if (myGeneration !== generation) return ports.readCurrent();
          const settings = await ports.invoke(payload);
          ports.checkDelivery();
          if (origin !== attachment) return ports.readCurrent();
          commit();
          ports.publish(settings);
          return settings;
        });
        tail = result.then(() => undefined, () => undefined);
        return result;
      }
      if (selection === null) return submit(null, () => ports.commitProjection(undefined));
      let prepared: PreparedThemeForHost;
      try { prepared = await ports.prepareTheme(selection); } catch (error) { rethrowWallpaperError(error, 'Unable to prepare theme package'); }
      ports.check();
      if (myGeneration !== generation) return ports.readCurrent();
      const payload: HostThemeSelectionPayload = {
        ...(Object.keys(prepared.defaults).length ? { defaults: prepared.defaults } : {}),
        ...(prepared.wallpaper ? { wallpaper: encodeWallpaperMediaPayload(prepared.wallpaper) } : {}),
        ...(prepared.fallbackWallpaper ? { fallbackWallpaper: { data: prepared.fallbackWallpaper.buffer.toString('base64'), mimeType: 'image/webp' } } : {}),
      };
      return submit(payload, () => ports.commitProjection(selection, {
        ...prepared.defaults,
        ...(prepared.wallpaper ? { wallpaperId: 'custom' as const, customWallpaperUrl: clientWallpaperUrlForBytes(prepared.wallpaper.buffer, prepared.wallpaper.mimeType) } : {}),
        ...(prepared.fallbackWallpaper ? { customWallpaperFallbackUrl: clientWallpaperUrlForBytes(prepared.fallbackWallpaper.buffer, 'image/webp') } : {}),
      }));
    },
  };
}
