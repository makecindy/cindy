import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const source = fs.readFileSync(path.join(__dirname, '../maker-ipc/register.ts'), 'utf8').replace(/\r\n?/g, '\n');

const runtimeSelectionApplySource = fs
  .readFileSync(path.join(__dirname, '../maker-ipc/sessionRuntimeSelectionApply.ts'), 'utf8')
  .replace(/\r\n?/g, '\n');

function handlerBody(): string {
  const movedStart = runtimeSelectionApplySource.indexOf('const handleSetModel = async (');
  const movedEnd = runtimeSelectionApplySource.indexOf('  return handleSetModel;', movedStart);
  const start = source.indexOf('const handleSetModel = createHandleSetModel(');
  const end = source.indexOf('applyPiModelSettingsRefresh = async', start);
  expect(movedStart).toBeGreaterThan(0);
  expect(movedEnd).toBeGreaterThan(movedStart);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  return runtimeSelectionApplySource.slice(movedStart, movedEnd) + source.slice(start, end);
}

describe('agent-device model selection wiring', () => {
  it('routes agent-device tasks before any local catalog check', () => {
    const body = handlerBody();
    expect(body).toContain('agentDeviceId: sessions.agentDeviceId,');
    const branch = body.indexOf('if (runtimeStatus.agentDeviceId && !runtimeStatus.remoteHostId) {');
    expect(branch).toBeGreaterThan(0);
    const applyLocked = body.indexOf('const applyLocked = async () => {');
    const firstCatalogCheck = body.indexOf('await assertModelRouteUsable(', applyLocked);
    const firstCatalogLookup = body.indexOf('findCatalogModel(', applyLocked);
    expect(branch).toBeGreaterThan(applyLocked);
    expect(branch).toBeLessThan(firstCatalogCheck);
    expect(branch).toBeLessThan(firstCatalogLookup);
  });

  it('keeps picker clicks as intents and applies them through the live session at send time', () => {
    const body = handlerBody();
    const branch = fs.readFileSync(path.join(__dirname, '../maker-ipc/agentDeviceRuntimeSelection.ts'), 'utf8');
    expect(source).toContain('const applyAgentDeviceRuntimeSelection = createAgentDeviceRuntimeSelection(');
    expect(body).toContain('return applyAgentDeviceRuntimeSelection({');
    expect(branch).toMatch(/internalOptions\.source === 'user' && !internalOptions\.applyingUserSelectionOnSend/);
    expect(branch).toMatch(/await agentSwitchPending\.set\(sessionId, remoteChoice, \{\s*beforeMutation: internalOptions\.beforeMutation, assertSelectionCurrent: assertRuntimeOwnerCurrent,?\s*\}\);/);
    expect(branch).toContain('pendingUntilSend: true');
    expect(branch).toContain('live.requiresModelSwitchRebuild?.(model, { providerId: targetProviderId, ...remoteModelSwitchPrefs })');
    expect(branch).toContain('await live.setModel?.(model');
    expect(branch).toContain('await persistSessionFields(sessionId, patch, internalOptions.modelChoiceCommit');
    expect(branch).not.toContain('assertModelRouteUsable');
    expect(branch).not.toContain('getActiveCatalog');
  });

  it('restores the agent computer from the task record when starting', () => {
    const start = source.indexOf('async function bootstrapSession(');
    const end = source.indexOf('const usingFallback =', start);
    expect(end).toBeGreaterThan(start);
    const body = source.slice(start, end);
    expect(body).toContain('const agentDeviceId = await readSessionAgentDeviceId(o.id);');
    expect(body).toContain('if (agentDeviceId) o.agentDeviceId = agentDeviceId;');
    expect(body).toContain('const agentOnOtherDevice = Boolean(o.agentDeviceId) && !o.remoteHostId;');
  });

  it('treats a failed task lookup as a local task', () => {
    const start = source.indexOf('async function readSessionAgentDeviceId(');
    const body = source.slice(start, source.indexOf('\n  }\n', start));
    expect(body).toContain('return row?.agentDeviceId && !row.remoteHostId ? row.agentDeviceId : null;');
    expect(body).toMatch(/catch \(error\) \{[\s\S]*treating the task as local[\s\S]*return null;/);
  });

  it('refuses Review for these tasks before collecting evidence', () => {
    const select = source.indexOf('.where(eq(sessions.id, request.sourceSessionId))');
    const guard = source.indexOf('if (source.agentDeviceId) {', select);
    const scope = source.indexOf('await resolveReviewScope(source.id)', select);
    const evidence = source.indexOf('await prepareReviewEvidence({', select);
    expect(select).toBeGreaterThan(0);
    expect(guard).toBeGreaterThan(select);
    expect(guard).toBeLessThan(scope);
    expect(scope).toBeLessThan(evidence);
    expect(guard).toBeLessThan(evidence);
    expect(source.slice(guard, scope)).toContain("throwIpcError('UNSUPPORTED_CAPABILITY'");
  });

  it('keeps tasks created from these tasks on the same computer', () => {
    const start = source.indexOf('async function sendToSessionInternal(');
    const body = source.slice(start, source.indexOf('assertDesktopSendDispatched(sendResult', start));
    expect(body).toContain('const sourceAgentDeviceId = meta.agentDeviceId && !meta.remoteHostId ? meta.agentDeviceId : null;');
    expect(body).toContain('inheritedAgentDeviceId = route.agentDeviceId ?? undefined;');
    expect(body).toContain('...(inheritedAgentDeviceId ? { agentDeviceId: inheritedAgentDeviceId } : {}),');
    expect(body).toContain('availableModels: deviceRouting.remoteCodexModels ?? maker.getCapabilities(agentKind).availableModels,');
    expect(body).toContain('providerRouting: deviceRouting,');
  });

  it("lists the other computer's models for Orca leads whose agent runs there", () => {
    const start = source.indexOf('listAvailableModels: async (');
    expect(start).toBeGreaterThan(0);
    const body = source.slice(start, source.indexOf('await waitForModelVisibilityMirror();', start));
    expect(body).toContain('readLeadProviderGroupEntry(callerSessionId, null).providerGroupEntry');
    expect(body).toMatch(/const leadAgentDeviceId = leadGroupEntry\s+\? leadGroupEntry\.agentDeviceId\s+: callerSessionId \? await readSessionAgentDeviceId\(callerSessionId\) : null;/);
    expect(body).toMatch(/requestedAgentDeviceId === undefined\s+\? leadAgentDeviceId/);
    expect(body).toContain('readDeviceProviderViews(remoteBackgroundInvoke, agentDeviceId, { visibleOnly: true })');
    expect(body).toContain('deviceAvailableModels(views, a)');
    expect(body).toContain('return agentDeviceCatalogFailure(err);');
  });
});
