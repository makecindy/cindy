import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (relative: string): string =>
  readFileSync(resolve(__dirname, relative), 'utf8').replace(/\r\n/g, '\n');

const chatInputSource = read('../components/new-chat/ChatInput.tsx');
const selectorSource = read('../components/new-chat/ModelSelector.tsx');
const panelSource = read('../components/new-chat/UnifiedModelPanel.tsx');
const draftRouteSource = read('../features/cc-agent/NewMakerDraftRoute.tsx');
const authSource = read('../contexts/AuthContext.tsx');

describe('ChatInput:远程 Agent 的模型记忆', () => {
  it('Agent 在另一台电脑时用那台电脑的记忆(被控电脑上的任务也是);远程控制不掺本机记忆', () => {
    const memo = chatInputSource.indexOf('const modelMemory = useMemo<ModelMemoryAccessors | undefined>');
    expect(memo).toBeGreaterThan(0);
    const agentDevice = chatInputSource.indexOf(
      'if (effectiveAgentDeviceId) return agentDeviceModelMemoryAccessors(effectiveAgentDeviceId);',
      memo,
    );
    const mirror = chatInputSource.indexOf('if (modelMemoryOverride) return modelMemoryOverride;', memo);
    const deviceLink = chatInputSource.indexOf('if (deviceLinkDeviceId) return undefined;', memo);
    const local = chatInputSource.indexOf('return LOCAL_MODEL_MEMORY;', memo);
    expect(agentDevice).toBeGreaterThan(memo);
    expect(mirror).toBeGreaterThan(agentDevice);
    expect(deviceLink).toBeGreaterThan(mirror);
    expect(local).toBeGreaterThan(deviceLink);
  });

  it('任务所在电脑那份记忆:被控电脑上的任务用它的镜像,本机任务用本机预设', () => {
    expect(chatInputSource).toContain(
      'const taskComputerModelMemory = deviceLinkDeviceId ? modelMemoryOverride : LOCAL_MODEL_MEMORY;',
    );
  });

  it('草稿与已建任务的面板都拿到按电脑取记忆的入口', () => {
    expect(chatInputSource.split('deviceModelMemory: agentDeviceModelMemoryAccessors,').length - 1).toBe(2);
  });

  it('从本机选到另一台电脑的模型时,档位按目标电脑写', () => {
    expect(chatInputSource).toContain(
      '? agentDeviceModelMemoryAccessors(selection.agentDevice.deviceId)',
    );
  });

  it('记忆变化时重渲染', () => {
    expect(chatInputSource).toContain('useAgentDeviceModelMemoryVersion();');
  });

  it('按模型所在目录写档位:另一台电脑写那台的一份,任务所在电脑写那份(没有就不写)', () => {
    const helper = chatInputSource.indexOf('function rememberCatalogModelPrefs(');
    expect(helper).toBeGreaterThan(0);
    const body = chatInputSource.slice(helper, chatInputSource.indexOf('\n}\n', helper));
    expect(body).toContain(
      'const memory = deviceId ? agentDeviceModelMemoryAccessors(deviceId) : taskComputerMemory;',
    );
    expect(body).toContain('if (!memory) return;');
    expect(body).toContain('memory.setEffort(agent, providerId, modelId, patch.effort)');
    expect(body).toContain('memory.setFast(agent, providerId, modelId, patch.fast)');
  });

  it('Agent 在另一台电脑的任务:换模后档位记进那台的记忆,模型选择写回任务所在电脑,不写本机草稿的本机模型栏', () => {
    const start = chatInputSource.indexOf('const syncSessionDraftModelPrefs = useCallback(');
    expect(start).toBeGreaterThan(0);
    const agentDeviceBranch = chatInputSource.indexOf('if (catalogAgentDeviceId) {', start);
    const remember = chatInputSource.slice(agentDeviceBranch).search(
      /rememberCatalogModelPrefs\(\s*catalogAgentDeviceId,\s*agentKind,\s*memoryProviderId,\s*modelId,\s*patch,\s*taskComputerModelMemory,\s*\);/,
    );
    const localWrites = chatInputSource.indexOf('setProviderModelChoice(agentKind,', start);
    const remoteWrites = chatInputSource.indexOf("'maker:apply-new-maker-draft-pref'", start);
    expect(agentDeviceBranch).toBeGreaterThan(start);
    expect(remember).toBeGreaterThan(0);
    const earlyReturn = chatInputSource.indexOf('return;', agentDeviceBranch + remember);
    expect(earlyReturn).toBeGreaterThan(agentDeviceBranch + remember);
    expect(localWrites).toBeGreaterThan(earlyReturn);
    expect(remoteWrites).toBeGreaterThan(earlyReturn);
    const writeBack = chatInputSource.slice(agentDeviceBranch, earlyReturn);
    expect(writeBack).toContain('writeAgentDeviceModelPrefs({');
    expect(writeBack).toContain('remoteAccepts: hostAcceptsNewMakerAgentDevicePref');
    expect(writeBack).toContain('markModelChoice: opts.markModelChoice === true');
    expect(chatInputSource.slice(remoteWrites, chatInputSource.indexOf('.catch((err)', remoteWrites))).toContain(
      '...(modelOnly && taskProviderId && !selectsDraftAgent ? { taskProviderId } : {}),',
    );
  });

  it('模型选择写回任务所在电脑的发送入口由公共模块承担,聊天输入框只负责把设备与任务所在电脑交给它', () => {
    expect(chatInputSource).toContain("} from './agentDeviceModelWriteBack';");
    const call = chatInputSource.indexOf('writeAgentDeviceModelPrefs({');
    const body = chatInputSource.slice(call, chatInputSource.indexOf('});', call));
    expect(body).toContain('invoke: (deviceId, channel, args) => window.electronAPI.deviceLink.invoke(deviceId, channel, args),');
    expect(chatInputSource).toContain(
      'hostCcCaps.capabilities?.supportsNewMakerAgentDevicePref === true',
    );
  });

  it('已有任务换电脑:档位记进目标电脑那份目录的记忆(改回任务所在电脑写那份)', () => {
    expect(chatInputSource).toContain(
      'rememberCatalogModelPrefs(relocateTo, targetAgentKind, providerId, newModelId, {',
    );
    expect(chatInputSource).toContain('}, taskComputerModelMemory);');
    expect(chatInputSource).toMatch(
      /rememberCatalogModelPrefs\(\s*relocateTo,\s*targetAgentKind,\s*syncedProviderId,\s*newModelId,\s*syncedPatch,\s*taskComputerModelMemory,\s*\)/,
    );
  });
});

describe('模型面板:浏览别的电脑的目录', () => {
  it('不是 Agent 当前所在电脑的目录时,读写那台电脑的记忆', () => {
    expect(selectorSource).toContain('remoteAgent.deviceModelMemory?.(remoteBrowse.deviceId)');
  });

  it('选择器与联合面板都订阅这份记忆的版本号', () => {
    expect(selectorSource).toContain('useAgentDeviceModelMemoryVersion()');
    expect(panelSource).toContain(
      'const memoryVersion = useProviderModelMemoryVersion() + useAgentDeviceModelMemoryVersion();',
    );
  });
});

describe('草稿与账号分区', () => {
  it('草稿取回那台电脑的选择时随记忆变化重新计算', () => {
    const memo = draftRouteSource.indexOf('const deviceDraftDefaults = useMemo<RemoteDraftDefaults | null>(');
    expect(memo).toBeGreaterThan(0);
    const deps = draftRouteSource.indexOf('agentDeviceModelMemoryVersion,', memo);
    expect(deps).toBeGreaterThan(memo);
  });

  it('随登录账号切换分区', () => {
    expect(authSource).toContain('setAgentDeviceModelMemoryOwner(state.dataOwnerId);');
  });
});
