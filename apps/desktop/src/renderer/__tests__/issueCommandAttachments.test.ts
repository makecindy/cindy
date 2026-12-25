import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

interface RelayCmd {
  name: string;
  kind: 'desktop' | 'agent-builtin' | 'agent-skill';
}

function makeIssueFilesRelay<F>() {
  let snapshot: F[] | undefined;
  return {
    dispatch(hit: RelayCmd | undefined, files: F[] | undefined): boolean {
      if (hit?.kind !== 'desktop') return false;
      if (hit.name === 'issue') {
        snapshot = files && files.length > 0 ? files : undefined;
      }
      return true;
    },
    consume(): F[] | undefined {
      const f = snapshot;
      snapshot = undefined;
      return f;
    },
  };
}

const ISSUE: RelayCmd = { name: 'issue', kind: 'desktop' };
const HELP: RelayCmd = { name: 'help', kind: 'desktop' };
const COMPACT: RelayCmd = { name: 'compact', kind: 'agent-builtin' };

describe('/issue attachment relay contract', () => {
  it('snapshots composer files on /issue dispatch and hands them back on consume', () => {
    const relay = makeIssueFilesRelay<string>();
    const handled = relay.dispatch(ISSUE, ['xdt-image://a.png', 'xdt-image://b.png']);
    expect(handled).toBe(true);
    expect(relay.consume()).toEqual(['xdt-image://a.png', 'xdt-image://b.png']);
  });

  it('yields undefined when /issue carries no attachments', () => {
    const relay = makeIssueFilesRelay<string>();
    relay.dispatch(ISSUE, undefined);
    expect(relay.consume()).toBeUndefined();

    relay.dispatch(ISSUE, []);
    expect(relay.consume()).toBeUndefined();
  });

  it('does NOT snapshot files for non-issue desktop commands (no cross-command leak)', () => {
    const relay = makeIssueFilesRelay<string>();
    const handled = relay.dispatch(HELP, ['xdt-image://a.png']);
    expect(handled).toBe(true);
    expect(relay.consume()).toBeUndefined();
  });

  it('is consume-once: a second consume without re-dispatch is empty', () => {
    const relay = makeIssueFilesRelay<string>();
    relay.dispatch(ISSUE, ['xdt-image://a.png']);
    expect(relay.consume()).toEqual(['xdt-image://a.png']);
    expect(relay.consume()).toBeUndefined();
  });

  it('a later /issue overwrites an un-consumed snapshot (latest wins)', () => {
    const relay = makeIssueFilesRelay<string>();
    relay.dispatch(ISSUE, ['xdt-image://old.png']);
    relay.dispatch(ISSUE, ['xdt-image://new.png']);
    expect(relay.consume()).toEqual(['xdt-image://new.png']);
  });

  it('returns false for non-desktop commands (forwarded to agent, relay untouched)', () => {
    const relay = makeIssueFilesRelay<string>();
    expect(relay.dispatch(COMPACT, ['xdt-image://a.png'])).toBe(false);
    expect(relay.dispatch(undefined, ['xdt-image://a.png'])).toBe(false);
    expect(relay.consume()).toBeUndefined();
  });
});

const sessionViewSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'CCAgentSessionView.tsx'),
  'utf8',
);

describe('CCAgentSessionView /issue attachment wiring', () => {
  it('declares the pendingIssueFilesRef snapshot ref', () => {
    expect(sessionViewSource).toContain(
      'const pendingIssueFilesRef = useRef<AttachedFile[] | undefined>(undefined);',
    );
  });

  it('snapshots files only for the /issue command before dispatch', () => {
    const guard = sessionViewSource.indexOf("if (hit.name === 'issue') {");
    const snapshot = sessionViewSource.indexOf('pendingIssueFilesRef.current = files', guard);
    expect(guard).toBeGreaterThan(-1);
    expect(snapshot).toBeGreaterThan(guard);
  });

  it('passes composer files through both dispatch entry points', () => {
    expect(sessionViewSource).toMatch(
      /maybeDispatchDesktopSlashCommand\(message, files(?:,|\))/,
    );
    expect(sessionViewSource).toMatch(
      /maybeDispatchDesktopSlashCommand\(\s*pending\.text,\s*pending\.files,/,
    );
  });

  it('consumes the snapshot (consume-once) and forwards it to handleSend in the issue effect', () => {
    const read = sessionViewSource.indexOf('const issueFiles = pendingIssueFilesRef.current;');
    const clear = sessionViewSource.indexOf('pendingIssueFilesRef.current = undefined;', read);
    const forward = sessionViewSource.indexOf('issueFiles,', clear);
    expect(read).toBeGreaterThan(-1);
    expect(clear).toBeGreaterThan(read);
    expect(forward).toBeGreaterThan(clear);
  });
});
