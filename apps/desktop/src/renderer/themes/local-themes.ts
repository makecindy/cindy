import { createLogger } from '@/lib/logger';
import { toLocalFileUrl } from '@/lib/localPathResolver';

import {
  isLocalThemeId,
  LOCAL_THEME_SUFFIX,
  type LocalThemeWire,
  type LocalThemesResult,
} from '../../shared/local-themes';
import { Emitter } from './event';
import { normalizeLocalThemeColors } from './local-themes-normalize';
import { exportThemeColors } from './theme-service';
import type { Theme, ThemeType } from './types';

const log = createLogger('themes/local-themes');

let cachedThemes: Theme[] = [];
let cachedSignature = '';
const didChange = new Emitter<void>();

function mapWireTheme(theme: LocalThemeWire): Theme {
  const iconPath = theme.brand?.icon;
  const logoPath = theme.brand?.logo;
  const splashArtwork = theme.packageSha256 && theme.brand?.splashArtwork
    ? { src: toLocalFileUrl(theme.brand.splashArtwork) }
    : undefined;
  const icon = iconPath
    ? {
        src: toLocalFileUrl(iconPath, theme.brandRevisions?.icon),
        ...(theme.brandBounds?.icon ? { visibleBounds: theme.brandBounds.icon } : {}),
      }
    : undefined;
  const logo = logoPath
    ? {
        src: toLocalFileUrl(logoPath, theme.brandRevisions?.logo),
        ...(theme.brandBounds?.logo ? { visibleBounds: theme.brandBounds.logo } : {}),
      }
    : undefined;
  return {
    id: theme.id,
    name: theme.name,
    type: theme.type,
    ...(theme.family ? { family: theme.family } : {}),
    colors: normalizeLocalThemeColors(theme.colors, theme.type),
    ...(theme.packageSha256 ? {
      packageSha256: theme.packageSha256,
      ...(theme.appearance ? { appearance: theme.appearance } : {}),
      ...(theme.decorations ? { decorations: theme.decorations } : {}),
    } : {}),
    ...(icon || logo || splashArtwork ? {
      brand: {
        ...(icon ? { icon } : {}),
        ...(logo ? { logo } : {}),
        ...(splashArtwork ? { splashArtwork } : {}),
      },
    } : {}),
  };
}

function signatureOf(themes: Theme[]): string {
  return JSON.stringify(
    themes.map((t) => [t.id, t.type, t.name, t.family, t.colors, t.brand,
      ...(t.packageSha256 ? [t.packageSha256, t.appearance, t.decorations] : [])]),
  );
}

function updateCachedThemes(payload: LocalThemesResult): boolean {
  const next = payload.success ? payload.themes.map(mapWireTheme) : [];
  const nextSignature = signatureOf(next);
  cachedThemes = next;
  if (nextSignature === cachedSignature) return false;
  cachedSignature = nextSignature;
  return true;
}

export function bootstrapLocalThemesSync(): void {
  try {
    updateCachedThemes(window.electronAPI.localThemes.listSync());
  } catch (error) {
    log.warn('Failed to bootstrap local themes:', error);
  }
  window.electronAPI.localThemes.onChanged((payload) => {
    if (updateCachedThemes(payload)) didChange.fire(undefined);
  });
}

export async function refreshLocalThemes(): Promise<LocalThemesResult> {
  const payload = await window.electronAPI.localThemes.list();
  if (updateCachedThemes(payload)) {
    didChange.fire(undefined);
  }
  return payload;
}

export function getLocalThemes(): Theme[] {
  return [...cachedThemes];
}

export function onLocalThemesChange(listener: () => void): () => void {
  return didChange.event(listener);
}

export function buildCopyFromTheme(source: Theme): {
  baseId: string;
  theme: {
    id: string;
    name: string;
    type: ThemeType;
    brand: {
      icon: string;
      logo: string;
    };
    colors: Record<string, string>;
  };
} {
  const sourceId = isLocalThemeId(source.id)
    ? source.id.slice(0, -LOCAL_THEME_SUFFIX.length)
    : source.id;
  const baseId = `${sourceId}-copy`;
  return {
    baseId,
    theme: {
      id: baseId,
      name: `${source.name} Copy`,
      type: source.type,
      brand: {
        icon: '/absolute/path/to/your-image-folder/icon-square-50x50px.png',
        logo: '/absolute/path/to/your-image-folder/logo-horizontal-110x37.5px.png',
      },
      colors: exportThemeColors(source),
    },
  };
}
