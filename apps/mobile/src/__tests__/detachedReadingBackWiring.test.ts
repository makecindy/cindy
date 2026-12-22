import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const readTextLf = (...args: Parameters<typeof readFileSync>): string =>
  String(readFileSync(...args)).replace(/\r\n/g, '\n');

describe('detached reading back guard wiring', () => {
  it('is called by the session route with the detached reading state and the return-to-live callback', () => {
    const route = readTextLf(resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8');
    expect(route).toContain("import { useDetachedReadingBack } from '@/session/useDetachedReadingBack';");
    expect(route).toContain('useDetachedReadingBack(detachedReading, returnToLiveHistory)');
  });

  it('every same-screen back listener claims local back ownership in the effect that registers it', () => {
    const listeners = [
      'src/session/SessionListDrawer.tsx',
      'src/session/useConversationTaskDrawer.ts',
      'src/session/SessionPrStrip.tsx',
      'src/session/RunningTokenRatePopover.tsx',
      'src/session/useMinimizedVoiceOverlay.ts',
      'src/session/MobileVoiceOverlayHost.tsx',
    ];
    for (const file of listeners) {
      const source = readTextLf(resolve(process.cwd(), file), 'utf8');
      expect(source, `${file}: claims ownership before registering`).toMatch(
        /const release = acquireLocalBack\(\);\s*const \w+ = BackHandler\??\.addEventListener(\?\.)?\(\s*['"]hardwareBackPress['"]/,
      );
      expect(source, `${file}: releases with the listener`).toMatch(/release\(\);\s*\w+\.remove\(\)/);
    }
  });
});
