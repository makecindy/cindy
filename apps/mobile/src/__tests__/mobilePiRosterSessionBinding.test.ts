import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

function readRoute(name: 'new.tsx' | '[sessionId].tsx'): string {
  return readFileSync(resolve(process.cwd(), 'app/sessions', name), 'utf8').replace(/\r\n/g, '\n');
}

describe('mobile Pi roster session binding', () => {
  it('binds both live-task roster requests and their slash cache to the active session', () => {
    const source = readRoute('[sessionId].tsx');

    expect(source).toMatch(
      /maker\.listAgentCommands\(\s*agentKind,\s*slashForceReload \? \{ sessionId: currentSession\.id, forceReload: true \} : \{ sessionId: currentSession\.id \},/,
    );
    expect(source).toMatch(
      /maker\.listAgentSkills\(agentKind, \{[\s\S]*?forceReload: slashForceReload,[\s\S]*?sessionId: currentSession\.id,[\s\S]*?\}\)/,
    );
    expect(source).toMatch(
      /buildComposerPaletteCacheKey\([\s\S]*?currentSession\.workingDir \?\? '',[\s\S]*?currentSession\.id,[\s\S]*?\)/,
    );
  });

  it('keeps new-task roster loading on the explicit unbound preview path', () => {
    const source = readRoute('new.tsx');

    expect(source).toContain('maker.listAgentCommands(agentKind)');
    expect(source).not.toContain('maker.listAgentCommands(agentKind, { sessionId:');
    expect(source).toMatch(/maker\.listAgentSkills\(agentKind, \{[\s\S]*?forceReload: false,[\s\S]*?\}\)/);
  });

  it('loads skills for remote plugin engines on both task and new-task palettes', () => {
    const sessionSource = readRoute('[sessionId].tsx');
    const newSource = readRoute('new.tsx');

    for (const source of [sessionSource, newSource]) {
      expect(source).not.toContain('pluginSlashRemote');
      expect(source).not.toContain("'acp:remote'");
    }
  });

  it('keeps session slash and @ palettes loading during remote control recovery and retries on reconnect', () => {
    const source = readRoute('[sessionId].tsx');
    const paletteStart = source.indexOf('function SessionComposerPalette(');
    const paletteEnd = source.indexOf('function SessionComposerInput(', paletteStart);
    expect(paletteStart).toBeGreaterThan(-1);
    expect(paletteEnd).toBeGreaterThan(paletteStart);
    const palette = source.slice(paletteStart, paletteEnd);

    expect(palette).toContain('const canLoadPalette = canUseComposer && !shareSelectionActive && !isRemoteSessionMissing(currentSession);');
    expect(palette).toContain('workingDir: canLoadPalette ? currentSession?.workingDir : undefined,');
    expect(palette).toContain("if (!canLoadPalette || composerTrigger.kind !== 'slash' || !currentSession || !deviceId)");
    expect(palette).toContain("canUseRemoteSessionControls, canLoadPalette && composerTrigger.kind === 'slash'");
    expect(palette).toContain('controlsAvailable: canUseRemoteSessionControls,');
    expect(palette).toContain('onRetry={retrySlash}');
  });
});
