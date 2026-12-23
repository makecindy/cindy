import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8').replace(/\r\n/g, '\n');

describe('mobile Orca collaboration wiring', () => {
  it('lets the session + panel open the team panel for Leads and the enable form otherwise', () => {
    const source = read('app/sessions/[sessionId].tsx');
    expect(source).toContain('useSessionOrcaCollab({');
    expect(source).toContain("contextSheetView === 'collab' && collab.isLead ? (\n            <OrcaTeamPanelView");
    expect(source).toContain('testID="session.contextSheetCollabRow"');
    expect(source).toContain('onPress={() => void collab.submitEnable()}');
    expect(source).toContain('onPress={() => void collab.submitCreate()}');
    expect(source).toContain('onWorkerLongPress={collab.showWorkerActions}');
    expect(source).toContain('onWorkerPress={collab.openWorker}');
    expect(read('src/session/ContextSheetCollabView.tsx')).toContain('onLongPress={onWorkerLongPress && (() => onWorkerLongPress(worker))}');
    const collabView = read('src/session/ContextSheetCollabView.tsx');
    expect(collabView).not.toMatch(/\.focused\b/);
    expect(collabView).not.toContain('session.collab.focused');
    expect(collabView).toContain("const showStatusWord = !unreachable && worker.status !== 'idle';");
  });

  it('keeps the Worker model picker separate from the task model', () => {
    const source = read('app/sessions/[sessionId].tsx');
    const start = source.indexOf('testID="session.collabModelSheet"');
    const block = source.slice(source.lastIndexOf('<ModelPickerSheet', start), start);
    expect(block).toContain('onSelect: collab.workerForm.modelPicker.select');
    expect(block).not.toContain('selectUnifiedComposerModel');
    expect(block).toContain('onClosed={collab.workerForm.modelPicker.closed}');
    expect(block).toContain('loadMobileAgentCapabilities({');
    expect(block).toContain('collab.workerForm.maker.getCapabilities(kind as MobileSessionAgentKind)');
    expect(block).toContain('providersReady={collabDeviceProviders.ready}');
    expect(block).toContain('pricing={collabModelPricing}');
  });

  it('wires execution-device selection and the target model catalog in both creation entry points', () => {
    for (const [file, form] of [['app/sessions/[sessionId].tsx', 'collab.workerForm'], ['app/sessions/new.tsx', 'collabForm']]) {
      const source = read(file!);
      expect(source).toContain(`executionDevices={${form}.executionDevices}`);
      expect(source).toContain(`const collabWorkerDeviceId = ${form}.form.executionDeviceId`);
      expect(source).toContain('useDeviceProviders(collabWorkerDeviceId');
      expect(source).toContain(`onPickDirectory={${form}.directoryPicker.openPicker}`);
      expect(source).toContain(`<OrcaWorkerDirectoryPicker picker={${form}.directoryPicker}`);
    }
    const source = read('src/session/ContextSheetCollabView.tsx');
    expect(source).toContain('<ContextSheetSelectRow');
    expect(source).toContain('session.collab.remoteDirChat');
    expect(source).toContain('session.collab.remoteDirPath');
  });

  it('shows a collaboration bar for Leads and a way back to the Lead for Workers', () => {
    const source = read('app/sessions/[sessionId].tsx');
    expect(source).toContain('testID="session.collabBar"');
    expect(source).toContain('collab.openLead();');
    expect(source).toContain("prefsScope: outboxOwner.accountKey || null,\n    connectionEpoch,");
    expect(source).toContain('takeOrcaStartFailure(sessionId)');
    expect(source).toContain('return subscribeOrcaStartFailure((failedSessionId) => {');
  });

  it('keeps Worker lifecycle on the Orca path instead of the generic task menu', () => {
    const source = read('src/session/SessionMenuSheet.tsx');
    expect(source).toContain("const lifecycleHidden = sharedGuest || session.orcaRole === 'worker';");
    expect(source).toContain("{!messageOnly && session.orcaRole !== 'worker' &&");
  });

  it('starts new-task collaboration after create with the pending Lead input as Worker context', () => {
    const source = read('app/sessions/new.tsx');
    expect(source).toContain('buildDraftWorkerInitialTask(collabDraft.initialTask, effectiveDraft.firstMessage)');
    expect(source).toContain('buildDraftWorkerInitialTask(collabDraft.initialTask, input.objective)');
    expect(source.indexOf('await enableOrcaTeam(maker, result.sessionId'))
      .toBeLessThan(source.indexOf('await maker.goal.set({ sessionId: result.sessionId'));
    expect(source).toContain('setCollabDraft(null);');
    expect(source).toContain("if (collabEnabled && session.orcaRole !== 'lead') session = { ...session, orcaRole: 'lead' };");
    expect(source).toContain('prefsScope: outboxOwner.accountKey || null,');
    expect(source).toContain('if (collabDraftTargetRef.current !== collabTargetKey) setCollabDraft(null);');
    expect(source).toContain('useNewSessionStashedDraft({');
    expect(source).toContain('onRestoreCollab:');
  });
});
