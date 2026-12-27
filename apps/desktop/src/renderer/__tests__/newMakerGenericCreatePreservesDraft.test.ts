import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import {
  consumeNewMakerDialogueTargetRequest,
  isSameNewMakerDevice,
  shouldPrefillDefaultNewTaskWorkingDir,
} from '@/features/cc-agent/lib/newMakerRouteState';

const topNavSource = readFileSync(
  resolve(__dirname, '..', 'components', 'sidebar', 'SidebarTopNav.tsx'),
  'utf8',
);

const sidebarUpperSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'CCAgentSidebarUpper.tsx'),
  'utf8',
);

const draftRouteSource = readFileSync(
  resolve(__dirname, '..', 'features', 'cc-agent', 'NewMakerDraftRoute.tsx'),
  'utf8',
);

function extractHandlerBlock(source: string, name: string): string {
  const re = new RegExp(`const ${name}\\s*=\\s*[\\s\\S]*?(?:\\}, \\[|\\};)`);
  const match = source.match(re);
  expect(match, `expected to find handler ${name}`).not.toBeNull();
  return match![0];
}

function runDialogueTargetEffect(keepSelectedModel: boolean) {
  const source = ts.createSourceFile('route.tsx', draftRouteSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let effect: ts.Expression | undefined;
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(source) === 'useLayoutEffect' &&
      node.arguments[0]?.getText(source).includes('handledDialogueTargetRequestRef.current = ')
    ) {
      effect = node.arguments[0];
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!effect) throw new Error('dialogue target effect missing');
  const code = ts.transpileModule(`(${effect.getText(source)})`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const dialogueTargetRequest = {
    requestId: 'request-1',
    deviceId: null,
    deviceName: null,
    preserveWorkspaceIfSameDevice: true,
    ...(keepSelectedModel ? { keepSelectedModel } : {}),
  };
  const selection = { projectModel: null as string | null, temporaryModel: 'other-computer' as string | null };
  const applyDraftTarget = vi.fn(() => { selection.projectModel = 'remembered-model'; });
  const run = runInNewContext(code, {
    dialogueTargetRequest,
    handledDialogueTargetRequestRef: { current: null },
    modePickerSelectionSeqRef: { current: 0 },
    pendingImportRef: { current: null },
    alternateModel: { agentDevice: { deviceId: 'desk-2', name: 'Office Mac' } },
    setAlternateModel: () => { selection.temporaryModel = null; },
    clearPendingLocalWorkdirModelRestore: () => { selection.projectModel = null; },
    getDraft: () => ({ workingDir: null, deviceLinkDeviceId: null, remoteHostId: null }),
    getDefaultNewTaskWorkingDir: () => '/project',
    visibleWorkingDir: (dir: string) => dir,
    dataOwnerId: 'owner-a',
    location: { pathname: '/cc-agent/new', search: '', hash: '', state: { workspacePrompt: 'generic', dialogueTargetRequest } },
    navigate: vi.fn(),
    patchCollab: vi.fn(),
    applyDraftTarget,
    isSameNewMakerDevice,
    shouldPrefillDefaultNewTaskWorkingDir,
    consumeNewMakerDialogueTargetRequest,
  }) as () => void;
  run();
  expect(applyDraftTarget).toHaveBeenCalledOnce();
  return selection;
}

describe('通用「新建」保留 newMakerDraft 选择', () => {
  it('从额度面板选好来源后,默认项目记住的模型和其他电脑的临时模型不再盖过它', () => {
    expect(runDialogueTargetEffect(true)).toEqual({ projectModel: null, temporaryModel: null });
    expect(runDialogueTargetEffect(false)).toEqual({
      projectModel: 'remembered-model',
      temporaryModel: 'other-computer',
    });
  });

  it('草稿保留与目标迁移共用包含 SSH 身份的同机判据', () => {
    expect(draftRouteSource).toContain(
      'const sameDevice = isSameNewMakerDevice(dialogueTargetRequest.deviceId, currentDraft)',
    );
    expect(draftRouteSource).toContain(
      'const deviceChanged = !isSameNewMakerDevice(req.deviceId, {',
    );
  });
  it('旋钮的新建站使用与侧栏相同的当前任务设备请求', () => {
    const start = sidebarUpperSource.indexOf("if (target.kind === 'new-task')");
    const block = sidebarUpperSource.slice(start, sidebarUpperSource.indexOf('return;', start));
    expect(start).toBeGreaterThan(-1);
    expect(block).toContain('state: makeGenericNewMakerRouteState(location.pathname)');
  });

  it('展开态 SidebarTopNav.handleNew 只 navigate、不清空 workingDir', () => {
    const block = extractHandlerBlock(topNavSource, 'handleNew');
    expect(block).toMatch(/navigate\(['`]\/cc-agent\/new['`]/);
    expect(block).not.toContain('workingDir: null');
    expect(topNavSource).not.toContain("from '@/state/newMakerDraft'");
  });

  it('折叠态 CCAgentSidebarUpper.handleNewCCS 只 navigate、不清空 workingDir', () => {
    const block = extractHandlerBlock(sidebarUpperSource, 'handleNewCCS');
    expect(block).toMatch(
      /navigate\(['`]\/cc-agent\/new['`],\s*\{\s*state:\s*makeGenericNewMakerRouteState\(location.pathname\)\s*\}\)/,
    );
    expect(block).not.toContain('workingDir: null');
  });

  it('显式「新建对话」入口仍清空 workingDir,但由创建页集中迁移目标', () => {
    const block = extractHandlerBlock(sidebarUpperSource, 'handleCreateDialogue');
    expect(block).toContain('state: withCurrentTaskModelInheritance(makeDialogueNewMakerRouteState(target), location.pathname)');
    expect(block).toContain('target = selectedDialogueDeviceResolution.target;');
    expect(block).toContain("selectedDialogueDeviceResolution.status === 'pending'");
    expect(block).not.toContain('resetDraftWorkspaceTargets');
    expect(draftRouteSource).toContain("workspacePrompt === 'generic'");
    expect(draftRouteSource).toContain('workingDir: defaultDir,');
  });

  it('NewMakerDraftRoute mount 时清空 extraDirs(引用目录不跨草稿保留)', () => {
    expect(draftRouteSource).toContain(
      'if (getDraft().extraDirs.length > 0 || getDraft().writableDirs.length > 0) {',
    );
  });
});
