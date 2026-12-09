import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

describe('VoiceInputSection shortcut recording gate', () => {
  it('disables app shortcuts while recording voice input shortcuts', () => {
    const source = readFileSync(
      new URL('../../components/settings/VoiceInputSection.tsx', import.meta.url),
      'utf8',
    );

    expect(source).toContain("document.body.dataset.appShortcutRecording = '1'");
    expect(source).toContain('window.electronAPI.appShortcuts.setRecording(true)');
    expect(source).toContain('delete document.body.dataset.appShortcutRecording');
    expect(source).toContain('window.electronAPI.appShortcuts.setRecording(false)');
  });

  it('checks the active Composer binding before preview and persistence', () => {
    const source = readFileSync(
      new URL('../../components/settings/VoiceInputSection.tsx', import.meta.url),
      'utf8',
    );

    expect(source).toContain('const hasComposerVoiceConflict = useCallback(');
    expect(source).toContain('getComposerSendShortcutPreference()');
    expect(source).toContain('findComposerVoiceInputConflict(');
    expect(source).toContain("result.conflict === 'composer-voice-input'");
    expect(source).toContain("settings.shortcuts.errors.composerVoiceConflict");
    expect(source).toContain('findVoiceInputAppShortcutConflict(shortcut, getAppShortcutEntries(), getAppShortcutOverrides())');
  });

  it('waits for shortcut suspension before committing and restores the latest persisted shortcut', () => {
    const source = readFileSync(
      new URL('../../components/settings/VoiceInputSection.tsx', import.meta.url),
      'utf8',
    );

    expect(source).toContain('await shortcutSuspendPromiseRef.current');
    expect(source).toContain('suspendVoiceInputGlobalShortcut().then(');
    expect(source).toContain('\n      void window.electronAPI.voiceInput.stopModifierShortcutRecording();');
    expect(source).not.toContain('\n        void window.electronAPI.voiceInput.stopModifierShortcutRecording();');
    expect(source).not.toContain('syncVoiceInputGlobalShortcut(null)');
    expect(source).toContain('shortcutSuspendPromiseRef.current = suspendPromise');
    expect(source).toContain('syncVoiceInputGlobalShortcut(getVoiceInputSettings().shortcut)');
    expect(source).toContain('const pendingCommit = shortcutCommitPromiseRef.current;');
    expect(source).toContain('void pendingCommit.then(restoreRegistration, restoreRegistration);');
    expect(source).toContain('const recordingSession = (recordingSessionRef.current += 1);');
    expect(source).toMatch(
      /const restoreRegistration = \(\): void => \{\s*\n\s*if \(recordingSessionRef\.current !== recordingSession\) return;/,
    );
    expect(source).toContain('}, [recordingShortcut, startFnKeyCapture]);');
    expect(source).not.toContain('}, [recordingShortcut, permissions.inputMonitoring.ok, t]);');
  });

  it('keeps the Fn capture callback identity stable so the recording effect never re-runs mid-recording', () => {
    const source = readFileSync(
      new URL('../../components/settings/VoiceInputSection.tsx', import.meta.url),
      'utf8',
    );

    const startIdx = source.indexOf('const startFnKeyCapture = useCallback(');
    const endIdx = source.indexOf('const inputMonitoringGrantedRef = useRef(', startIdx);
    expect(startIdx).toBeGreaterThan(-1);
    expect(endIdx).toBeGreaterThan(startIdx);
    const startFnKeyCaptureBlock = source.slice(startIdx, endIdx);
    expect(startFnKeyCaptureBlock).toMatch(/\r?\n {2}\}, \[\]\);/);
    expect(startFnKeyCaptureBlock).not.toMatch(/\r?\n {2}\}, \[t\]\);/);
    expect(source).toContain('const translateRef = useRef(t);');
    expect(source).toContain('translateRef.current = t;');
  });

  it('discards a stale shortcut submission before running its side effects', () => {
    const source = readFileSync(
      new URL('../../components/settings/VoiceInputSection.tsx', import.meta.url),
      'utf8',
    );

    expect(source).toContain('const submission = (shortcutSubmissionRef.current += 1);');
    expect(source).toMatch(
      /const result = await setShortcut\(shortcut\);\s*\n\s*if \(isStaleSubmission\(\)\) return;/,
    );
    expect(source).toMatch(/useEffect\(\(\) => \(\) => \{\s*\n\s*shortcutSubmissionRef\.current \+= 1;\s*\n\s*\}, \[\]\);/);
  });

  it('surfaces a listener failure when re-registering after the permission is granted', () => {
    const source = readFileSync(
      new URL('../../components/settings/VoiceInputSection.tsx', import.meta.url),
      'utf8',
    );

    expect(source).toMatch(
      /const result = await syncVoiceInputGlobalShortcut\(settings\.shortcut\);[\s\S]{0,600}?toast\.error\(translateRef\.current\('settings\.voiceInput\.shortcut\.toast\.listenerUnavailable'\)\)/,
    );
    expect(source).toContain("if (result.errorCode === 'permission' || result.errorCode === 'superseded') return;");
    expect(source).toContain('if (cancelled || result.ok) return;');
    expect(source).not.toContain('void syncVoiceInputGlobalShortcut(settings.shortcut);');
  });

  it('clears stale custom ASR form fields when the saved config is removed', () => {
    const source = readFileSync(
      new URL('../../components/settings/VoiceInputSection.tsx', import.meta.url),
      'utf8',
    );

    expect(source).toContain('if (!selection?.customAsr) {');
    expect(source).toContain("setCustomAsrProtocol('openai-realtime')");
    expect(source).toContain("setCustomAsrWebsocketUrl('')");
    expect(source).toContain("setCustomAsrModel('')");
    expect(source).toContain("setCustomAsrApiKey('')");
  });

  it('preserves a dirty custom ASR endpoint and key across unrelated selection refreshes', () => {
    const source = readFileSync(
      new URL('../../components/settings/VoiceInputSection.tsx', import.meta.url),
      'utf8',
    );

    expect(source).toContain('if (customAsrSelected && customAsrFormDirtyRef.current) return;');
    expect(source).toContain('}, [customAsrSelected, selection?.customAsr]);');
    expect(source).toContain('customAsrFormDirtyRef.current = true;');
  });

  it('invalidates a previous connection result when any local custom ASR field changes', () => {
    const source = readFileSync(
      new URL('../../components/settings/VoiceInputSection.tsx', import.meta.url),
      'utf8',
    );

    expect(source).toMatch(
      /setConnectionTest\(\{ status: 'idle' \}\);[\s\S]*customAsrProtocol,[\s\S]*customAsrWebsocketUrl,[\s\S]*customAsrModel,[\s\S]*customAsrApiKey,/,
    );
  });
});
