import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const sourcePath = resolve(
  __dirname,
  '..',
  'components',
  'chat',
  'MarkdownRenderer.tsx',
);
const source = readFileSync(sourcePath, 'utf8');

describe('MarkdownRenderer — urlTransform allows xdt-audio://', () => {
  it("urlTransform whitelists 'xdt-audio://' (else react-markdown sanitizes href to empty)", () => {
    expect(source).toContain("url.startsWith('xdt-audio://')");
  });
});

describe('MarkdownRenderer — <a> renderer routes xdt-audio:// to <audio>', () => {
  const linkComponentMatch = source.match(
    /function MarkdownTargetLink\([\s\S]*?function InlineCodeWithTarget/,
  );

  it('routes audio through the unified markdown target classifier', () => {
    expect(linkComponentMatch).not.toBeNull();
    const branch = linkComponentMatch![0];
    expect(branch).toContain("target.kind === 'audio'");
    expect(branch).toContain('<InlineXdtAudioPlayer src={rewriteToRemoteMediaOrigin(normalized, remoteMediaOrigin)} sessionId={sessionId} />');
  });

  it('renders <audio controls> with preload="metadata" controlsList="nodownload" src={href}', () => {
    const playerMatch = source.match(/function InlineXdtAudioPlayer[\s\S]*?function LightboxImage/);
    expect(playerMatch).not.toBeNull();
    const player = playerMatch![0];
    expect(player).toContain('<audio');
    expect(player).toContain('controls');
    expect(player).toContain('preload="metadata"');
    expect(player).toContain('controlsList="nodownload"');
    expect(player).toContain('src={src}');
  });

  it('does NOT set autoplay / loop (avoid surprise sound, chromium blocks audio autoplay anyway)', () => {
    const playerMatch = source.match(/function InlineXdtAudioPlayer[\s\S]*?function LightboxImage/);
    expect(playerMatch).not.toBeNull();
    const player = playerMatch![0];
    expect(player).not.toContain('autoplay');
    expect(player).not.toContain('loop');
  });

  it('does NOT set a React key (mdast node identity stabilises children; key={href} would warn on legitimate URL repeats)', () => {
    const playerMatch = source.match(/function InlineXdtAudioPlayer[\s\S]*?function LightboxImage/);
    expect(playerMatch).not.toBeNull();
    const player = playerMatch![0];
    expect(player).not.toMatch(/\bkey=/);
  });
});
