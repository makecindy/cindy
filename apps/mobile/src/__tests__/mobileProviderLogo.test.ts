import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

function readSource(relativePath: string): string {
  return readFileSync(resolve(process.cwd(), relativePath), 'utf8')
    .replace(/\s+/g, ' ')
    .trim();
}

function collectMobileSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
      collectMobileSourceFiles(full, out);
    } else if (/\.(?:ts|tsx)$/.test(entry.name) && !/\.test\.(?:ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe('sessionControls identity import', () => {
  it('does not load the Desktop provider catalog through the package root', () => {
    const source = readSource('src/session/sessionControls.ts');
    expect(source).toContain("from '@cindy/model-providers/provider-identity'");
    expect(source).toContain("from '@cindy/model-providers/types'");
    expect(source).not.toContain("from '@cindy/model-providers';");
  });

  it('forbids non-test mobile value imports from catalog-bearing @cindy/model-providers entrypoints', () => {
    const rootDir = process.cwd();
    const files = [
      ...collectMobileSourceFiles(resolve(rootDir, 'src')),
      ...collectMobileSourceFiles(resolve(rootDir, 'app')),
    ];
    const forbidden = /\b(?:import|export)\s+(?!type\b)[\s\S]*?\bfrom\s+['"]@cindy\/model-providers(?:\/(?:catalog|provider-model-catalog))?['"]/g;
    const offenders: string[] = [];
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      if (forbidden.test(content)) {
        offenders.push(relative(rootDir, file).replace(/\\/g, '/'));
      }
      forbidden.lastIndex = 0;
    }
    expect(offenders).toEqual([]);
  });
});

describe('MobileProviderMark', () => {
  it('renders shared official paths and keeps unknown providers on the monogram fallback', () => {
    const source = readSource('src/session/MobileProviderMark.tsx');

    expect(source).toContain("from '@cindy/model-providers/branding';");
    expect(source).toContain('isProviderLogoKind(logoKind) ? logoKind : resolveProviderLogoKind(');
    expect(source).toContain('<Path d={PROVIDER_LOGO_PATHS[kind]} fill={fill} />');
    expect(source).toContain('{providerMonogram(name)}');
    expect(source).not.toContain('switch (providerId)');
  });

  it('marks a provider on another computer without shrinking or moving its glyph', () => {
    const mark = readSource('src/session/RemoteSourceMark.tsx');
    const source = readSource('src/session/MobileProviderMark.tsx');

    expect(mark).not.toContain('scale');
    expect(mark).toContain('style={{ height: size, width: size }}');
    expect(mark).toContain('right: inset.x - band, top: inset.y - band');
    expect(source).toContain('<RemoteSourceMark color={color} inset={inset} size={MARK_SIZE}>');
    expect(source).toContain(
      'const GLYPH_INSET = { x: (MARK_SIZE - GLYPH_SIZE) / 2, y: (MARK_SIZE - GLYPH_SIZE) / 2 };',
    );
  });

  it('uses theme text color by default and the error status color for a disconnected source', () => {
    const source = readSource('src/session/MobileProviderMark.tsx');
    const session = readSource('app/sessions/[sessionId].tsx');

    expect(source).toContain('const fill = color ?? colors.textSecondary;');
    expect(source).toContain('fill={fill}');
    expect(source).toContain('color ? { color } : null');
    expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}/);
    expect(session).toContain('composerSelectedSourceDisconnected');
    expect(session).toContain('color={composerSelectedSourceDisconnected ? colors.statusError : undefined}');
    expect(session).toContain('providerId={composerPillSourceId}');
  });

  it('passes provider branding through model rows and both current-model entries', () => {
    const list = readSource('src/session/MobileModelPickerList.tsx');
    const draft = readSource('app/sessions/new.tsx');
    const session = readSource('app/sessions/[sessionId].tsx');

    expect(list).toContain('routing={row.provider.routing}');
    expect(list).toContain('logoKind={row.provider.logoKind}');
    expect(draft).toContain('routing={activeSourceProvider.routing}');
    expect(draft).toContain('logoKind={activeSourceProvider.logoKind}');
    expect(session).toContain('routing={composerPillSourceProvider?.routing}');
    expect(session).toContain('logoKind={composerPillSourceProvider?.logoKind}');
  });

  it('renders the projected remote model icon in the shared task composer pill', () => {
    const session = readSource('app/sessions/[sessionId].tsx');
    const leadingStart = session.indexOf('leading={customManagedRoute ?');
    const leadingEnd = session.indexOf('testID="session.composerModelButton"', leadingStart);
    const leading = session.slice(leadingStart, leadingEnd);

    expect(leadingStart).toBeGreaterThan(-1);
    expect(leadingEnd).toBeGreaterThan(leadingStart);
    expect(leading).toContain('sharedRemoteModelDisplay');
    expect(leading).toContain('icon={sharedRemoteModelDisplay.modelIcon}');
    expect(leading).toContain('logoKind={sharedRemoteModelDisplay.providerLogoKind}');
  });
});
