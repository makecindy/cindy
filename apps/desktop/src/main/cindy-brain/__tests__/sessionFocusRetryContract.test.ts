import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it, vi } from 'vitest';
import { registerEmbeddedGhostSessionFocus } from '../sessionFocusIpc';

describe('session focus retry wiring', () => {
  const mainSource = readFileSync(
    resolve(process.cwd(), 'src/main/cindy-brain/index.ts'),
    'utf8',
  ).replace(/\r\n/g, '\n');

  it('forwards same-id IPC focus reports to the primary tracker for retries', () => {
    const start = mainSource.indexOf('function recordGhostWindowSessionFocus(');
    const end = mainSource.indexOf('\n}\n\nfunction mainShellWindows', start);
    const body = mainSource.slice(start, end);

    expect(body).toContain('if (previous !== sessionId)');
    expect(body).toContain('return sessionId;');
    expect(body).not.toContain('if (previous === sessionId)');
    const registrationStart = mainSource.indexOf('  registerEmbeddedGhostSessionFocus({');
    const registration = mainSource.slice(registrationStart, mainSource.indexOf('\n  });', registrationStart));
    expect(registration).toContain('hostOwnsFocus: sessionFocusDelegated,');
    expect(registration).toContain('record: recordGhostWindowSessionFocus,');
    expect(registration).toContain('dispatch: noteGhostSessionFocused,');

    const on = vi.fn<Parameters<typeof registerEmbeddedGhostSessionFocus>[0]['on']>();
    const dispatch = vi.fn();
    registerEmbeddedGhostSessionFocus({
      hostOwnsFocus: false,
      on,
      admit: () => true,
      record: () => 'session-a',
      dispatch,
    });
    expect(on).toHaveBeenCalledExactlyOnceWith('ghosts:session-focused', expect.any(Function));
    const [, listener] = on.mock.calls[0]!;
    listener({ sender: {} } as Parameters<typeof listener>[0], 'session-a');
    listener({ sender: {} } as Parameters<typeof listener>[0], 'session-a');
    expect(dispatch.mock.calls).toEqual([['session-a'], ['session-a']]);
  });

  it('releases raw focus when session-switch eligibility is temporarily unavailable', () => {
    const coreSource = readFileSync(
      resolve(process.cwd(), 'src/main/cindy-brain/ghostTaskObserversCore.ts'),
      'utf8',
    ).replace(/\r\n/g, '\n');
    const start = coreSource.indexOf('return function notifyGhostSessionEvent(');
    const body = coreSource.slice(start, coreSource.indexOf('\n  };\n}', start));
    expect(start).toBeGreaterThan(-1);
    expect(mainSource).toContain('export const notifyGhostSessionEvent = createGhostSessionNotifier({');

    expect(body).toContain('onRetry: (resetPrimary?: boolean) => void = () => {}');
    expect(body).toContain("if (info.outcome === 'retry') onRetry();");
    expect(mainSource).toContain(
      "notifyGhostSessionEvent('switched', { sessionId }, claim, releaseRaw)",
    );
  });
});
