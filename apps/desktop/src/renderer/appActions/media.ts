import type { AppActionHandlers } from '../../shared/appActions/define';
import type { mediaActions } from '../../shared/appActions/media';
import { defaultBotRotation, type BotRotationSettings } from '../../shared/botRotationSettings';
import type { WorkLouderCodexSettingsPatch } from '../../shared/workLouderCodex';
import type { XboxGamepadSettingsPatch } from '../../shared/xboxGamepad';
import { CLASSICAL_REPLY_STYLES, replyStyleFamilyOf } from '@cindy/maker-shared/classical-reply';
import { parseRemoteWorkerDefault, type OrcaCollaborationSettings } from '@cindy/maker-shared/orca-team';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { getBotPendingTaskOpenTarget, setBotPendingTaskOpenTarget } from '@/features/bots/useBotPendingTaskOpenTargetPreference';
import { getBotReplyTargetEnabled, setBotReplyTargetEnabled } from '@/features/bots/useBotReplyTargetPreference';
import { saveBetaChannel } from '@/hooks/useBetaChannelSettings';
import { readClassicalReplyStyle, saveClassicalReplyStyle } from '@/hooks/useLocale';
import { DEFAULT_VOICE_SERVICE_PATCH } from '@/hooks/useVoiceInputModelSelection';
import { saveVoiceInputShortcut } from '@/hooks/useVoiceInputSettings';
import { getVoiceInputUsageStats, resetVoiceInputUsageStats } from '@/hooks/useVoiceInputUsageStats';
import { getEffectiveLocale } from '@/lib/localePreference';
import { saveChatEmbedding } from '@/lib/chatEmbeddingStore';
import { resetGlobalVoiceCallPreference } from '@/lib/globalVoiceCallPreference';
import { isLiveViewAvailable, isLiveViewOpen, setLiveViewOpen } from '@/lib/liveView';
import { saveLspMode } from '@/lib/lspModeStore';
import { saveSilentEncryptedRetry } from '@/lib/silentEncryptedRetryStore';
import { readUserPrompt, setUserPrompt } from '@/lib/userPromptStore';
import { voiceModelNeedsDownload } from '@/lib/voiceModels';
import { AppActionError, pinAccount, requireApplied, unavailable } from './error';

const api = () => window.electronAPI;
const same = (left: string, right: string) => left.trim().toLowerCase() === right.trim().toLowerCase();

function matches(patch: object, saved: object): boolean {
  const current = saved as Record<string, unknown>;
  return Object.entries(patch).every(([key, value]) => {
    if (value === undefined || value === null || typeof value === 'object') return true;
    const next = current[key];
    return typeof value === 'string' && typeof next === 'string' ? value.trim() === next.trim() : next === value;
  });
}

async function readVoice() {
  const voice = api().voiceInput;
  const settings = voice.getDataSnapshot().settings;
  const [speakerFilter, offlineAsr, devices] = await Promise.all([
    voice.speakerFilter.getStatus(), voice.localAsr.getStatus(), navigator.mediaDevices?.enumerateDevices() ?? []]);
  return {
    language: settings.language, microphoneDeviceId: settings.microphoneDeviceId,
    muteSystemAudio: settings.muteSystemAudio, playInteractionSound: settings.playInteractionSound,
    fastActivationEnabled: settings.fastActivationEnabled, refinementEnabled: settings.refinementEnabled,
    refinementInstructions: settings.refinementInstructions, autoDictionaryEnabled: settings.autoDictionaryEnabled,
    dictionarySyncEnabled: settings.dictionarySyncEnabled, composerLongPressEnabled: settings.composerLongPressEnabled,
    speakerFilterEnabled: settings.speakerFilterEnabled, speakerFilterStrictness: settings.speakerFilterStrictness,
    offlineAsrEnabled: settings.offlineAsrEnabled, offlineAsrAlwaysLocal: settings.offlineAsrAlwaysLocal,
    shortcut: settings.shortcut, speakerFilter, offlineAsr,
    microphones: devices.filter(device => device.kind === 'audioinput').map(device => ({ id: device.deviceId, name: device.label })),
  };
}

function readDictionary() {
  const { dictionaryEntries, dictionaryCandidates } = api().voiceInput.getDataSnapshot().settings;
  return { entries: dictionaryEntries, candidates: dictionaryCandidates };
}

function requireDictionaryEntries(ids: readonly string[]) {
  const known = new Set(readDictionary().entries.map(entry => entry.id));
  if (ids.some(id => !known.has(id))) throw new AppActionError('NOT_FOUND', '词典里没有这个词。');
}

function requireCandidate(text: string) {
  if (!readDictionary().candidates.some(candidate => same(candidate.text, text)))
    throw new AppActionError('NOT_FOUND', '候选词里没有这个词。');
}

function publicAddress(value: string) {
  try {
    const url = new URL(value);
    return { address: `${url.protocol}//${url.host}${url.pathname}`,
      hasHiddenParts: Boolean(url.username || url.password || url.search || url.hash) };
  } catch {
    return { address: null, hasHiddenParts: true };
  }
}

function publicVoiceService(result: Awaited<ReturnType<typeof window.electronAPI.voiceInput.getModelSelection>>) {
  const { customAsr, ...selection } = result.selection;
  return {
    selection: { ...selection, configPath: undefined, ...(customAsr ? { customAsr: { ...customAsr, websocketUrl: publicAddress(customAsr.websocketUrl) } } : {}) },
    defaultAsrProvider: result.defaultAsrProvider, asrProfiles: result.asrProfiles, refinerProfiles: result.refinerProfiles,
    readiness: result.readiness, customAsrApiKeyConfigured: result.customAsrApiKeyConfigured,
    customAsrReusableProviders: result.customAsrReusableProviders?.map(provider => ({ ...provider, baseUrl: publicAddress(provider.baseUrl) })),
  };
}

async function readVoiceCall() {
  const call = api().voiceConversation;
  return call.globalPreference ? call.globalPreference() : unavailable();
}

async function readShell() {
  const [current, available] = await Promise.all([api().terminal.getDefaultShellPref(), api().terminal.listAvailableShells()]);
  return { current, available };
}

async function readLabs() {
  const maker = api().maker;
  const [silentRetry, semanticIndex, lsp] = await Promise.all([
    maker.silentEncryptedRetryGet(), maker.chatEmbeddingGet(), maker.lspModeGet()]);
  return { silentRetry, semanticIndex, lsp: { ...lsp, appliesTo: 'new-tasks' } };
}

async function readCollaboration() {
  return await api().localDb.orcaWorkflows.getCollaborationSettings() as OrcaCollaborationSettings & { botRotation?: BotRotationSettings };
}

function readTeammateDisplay() {
  return { showReplyTarget: getBotReplyTargetEnabled(), pendingTaskOpensIn: getBotPendingTaskOpenTarget() };
}

function readReplyStyle() {
  return { available: replyStyleFamilyOf(getEffectiveLocale()) !== null, current: readClassicalReplyStyle(),
    options: CLASSICAL_REPLY_STYLES.lzh.map(style => style.id) };
}

function readLiveView() {
  return { available: isLiveViewAvailable(), open: isLiveViewOpen() };
}

async function readKeypad() {
  const [devices, codexGuard] = await Promise.all([api().workLouderCodex.getState(), api().codexMicroGuard.getState()]);
  return { devices, codexGuard };
}

export const mediaHandlers: AppActionHandlers<typeof mediaActions> = {
  'voice.read': readVoice,
  'voice.update': async (patch) => {
    const voice = api().voiceInput;
    const before = await readVoice();
    if (patch.microphoneDeviceId && !before.microphones.some(device => device.id === patch.microphoneDeviceId))
      throw new AppActionError('NOT_FOUND', '找不到这个麦克风。');
    if (patch.speakerFilterEnabled && !before.speakerFilter.supported) unavailable('这台电脑不支持只听我的声音。');
    if ((patch.offlineAsrEnabled || patch.offlineAsrAlwaysLocal) && !before.offlineAsr.supported) unavailable('这台电脑不支持离线识别。');
    requireApplied(matches(patch, await voice.updateSettings(patch)));
    if (patch.speakerFilterEnabled && voiceModelNeedsDownload(before.speakerFilter)) await voice.speakerFilter.downloadModels();
    if (patch.offlineAsrEnabled && voiceModelNeedsDownload(before.offlineAsr)) await voice.localAsr.downloadModel();
    return readVoice();
  },
  'voice.set-shortcut': async ({ shortcut }) => {
    const result = await saveVoiceInputShortcut(shortcut && (shortcut.trigger === 'modifier'
      ? { trigger: 'modifier', code: shortcut.code, key: shortcut.code, modifiers: { meta: false, ctrl: false, alt: false, shift: false, fn: false } }
      : { trigger: 'keyboard', code: shortcut.code, key: shortcut.code.replace(/^(Key|Digit)/, ''),
        modifiers: { meta: shortcut.meta, ctrl: shortcut.ctrl, alt: shortcut.alt, shift: shortcut.shift, fn: shortcut.fn } }));
    if (!result.ok) throw result.conflict
      ? new AppActionError('CONFLICT', '这个快捷键和发送消息的快捷键冲突。')
      : new AppActionError(result.errorCode ?? 'NOT_APPLIED', '快捷键没有保存，可能已被占用或不受支持。');
    return { shortcut: result.settings.shortcut, ...(result.pendingInputMonitoring
      ? { pending: true, message: '已保存，但要等用户在系统设置里允许 Cindy 监听键盘后才生效。' } : {}) };
  },
  'voice.model-download': async ({ model, type }) => {
    const voice = api().voiceInput;
    const target = model === 'speaker-filter'
      ? { read: voice.speakerFilter.getStatus, start: voice.speakerFilter.downloadModels, cancel: voice.speakerFilter.cancelDownload }
      : { read: voice.localAsr.getStatus, start: voice.localAsr.downloadModel, cancel: voice.localAsr.cancelDownload };
    if (!(await target.read()).supported) unavailable();
    const status = await target[type]();
    if (type === 'start' && status.modelState === 'failed') throw new AppActionError('DOWNLOAD_FAILED', '模型没有下载成功。');
    return { ...status, pending: status.modelState === 'downloading' };
  },
  'voice.delete-voiceprint': async () => {
    const status = await api().voiceInput.speakerFilter.deleteProfile();
    requireApplied(!status.enrolled);
    return status;
  },
  'voice-dictionary.read': async () => readDictionary(),
  'voice-dictionary.add': async ({ words }) => {
    const voice = api().voiceInput;
    const { dictionaryEntries } = words.length === 1 ? await voice.addDictionaryEntry(words[0]!) : await voice.importDictionaryEntries(words);
    const has = (word: string) => dictionaryEntries.some(entry => same(entry.text, word));
    const notAdded = words.filter(word => !has(word));
    requireApplied(notAdded.length < words.length);
    return { inDictionary: words.filter(has), notAdded, total: dictionaryEntries.length };
  },
  'voice-dictionary.edit': async ({ id, text, aliases }) => {
    requireDictionaryEntries([id]);
    const { dictionaryEntries } = await api().voiceInput.editDictionaryEntry(id, text, aliases);
    const entry = dictionaryEntries.find(item => item.id === id);
    requireApplied(Boolean(entry && same(entry.text, text)));
    return entry;
  },
  'voice-dictionary.accept-candidate': async ({ text }) => {
    requireCandidate(text);
    const { dictionaryEntries } = await api().voiceInput.promoteDictionaryCandidate(text);
    const entry = dictionaryEntries.find(item => same(item.text, text));
    requireApplied(Boolean(entry));
    return entry;
  },
  'voice-dictionary.remove': async ({ ids, candidate }) => {
    const sameAccount = pinAccount();
    if (ids) requireDictionaryEntries(ids);
    if (candidate) requireCandidate(candidate);
    sameAccount();
    if (ids) await api().voiceInput.deleteDictionaryEntries(ids);
    sameAccount();
    if (candidate) await api().voiceInput.deleteDictionaryCandidate(candidate);
    sameAccount();
    const next = readDictionary();
    requireApplied(!next.entries.some(entry => ids?.includes(entry.id))
      && !(candidate && next.candidates.some(item => same(item.text, candidate))));
    return { entries: next.entries.length, candidates: next.candidates.length };
  },
  'voice-history.read': async ({ limit }) => ({ entries: api().voiceInput.getHistory(limit ?? 50), usage: getVoiceInputUsageStats() }),
  'voice-history.delete': async ({ ids }) => {
    const known = new Set(api().voiceInput.getHistory().map(entry => entry.id));
    if (ids.some(id => !known.has(id))) throw new AppActionError('NOT_FOUND', '找不到这条识别记录。');
    for (const id of ids) api().voiceInput.deleteHistoryEntry(id);
    const remaining = api().voiceInput.getHistory();
    requireApplied(!remaining.some(entry => ids.includes(entry.id)));
    return { deleted: ids.length, remaining: remaining.length };
  },
  'voice-history.reset-usage': async () => {
    resetVoiceInputUsageStats();
    const usage = getVoiceInputUsageStats();
    requireApplied(usage.sessionCount === 0 && usage.totalAudioMs === 0);
    return usage;
  },
  'voice-service.read': async () => publicVoiceService(await api().voiceInput.getModelSelection()),
  'voice-service.update': async ({ refinerFallbackProvider, ...patch }) => {
    const sameAccount = pinAccount();
    const voice = api().voiceInput;
    const own = patch.asrProvider || patch.refinerProvider || patch.refinerModel || patch.customAsr || refinerFallbackProvider;
    sameAccount();
    if (own && patch.serviceMode === undefined && (await voice.getModelSelection()).selection.serviceMode !== 'byok')
      throw new AppActionError('PRECONDITION_FAILED', '现在用的是 Cindy 语音服务，需要同时把 serviceMode 设为 byok。');
    sameAccount();
    const result = await voice.setModelSelection({ ...patch,
      ...(refinerFallbackProvider === undefined ? {} : { refinerProviderChain: refinerFallbackProvider ? [refinerFallbackProvider] : null }) });
    const { selection } = result;
    requireApplied(matches(patch, selection)
      && (!patch.customAsr || (selection.customAsr?.model === patch.customAsr.model && selection.customAsr.protocol === patch.customAsr.protocol))
      && (!refinerFallbackProvider || (selection.refinerProviderChain as readonly string[]).includes(refinerFallbackProvider)));
    sameAccount();
    return publicVoiceService(result);
  },
  'voice-service.reset': async () => {
    const result = await api().voiceInput.setModelSelection(DEFAULT_VOICE_SERVICE_PATCH);
    requireApplied(!result.customAsrApiKeyConfigured);
    return publicVoiceService(result);
  },
  'voice-service.clear-key': async () => {
    const result = await api().voiceInput.setModelSelection({ customAsrApiKey: null });
    requireApplied(!result.customAsrApiKeyConfigured);
    return publicVoiceService(result);
  },
  'voice-service.test': () => api().voiceInput.testConnection(),
  'voice-call.read': readVoiceCall,
  'voice-call.models': async () => {
    const call = api().voiceConversation;
    const [realtime, speech] = await Promise.all([call.realtimeModels?.() ?? [], call.models()]);
    return { realtime, speech };
  },
  'voice-call.voices': selection => api().voiceConversation.voices(selection),
  'voice-call.update': async ({ mode, tier, tierVoice, sentencePlayback, openingGreeting }) => {
    const call = api().voiceConversation;
    if ((mode !== undefined && !call.setGlobalMode) || (tier !== undefined && !call.setGlobalRealtimeTier)
      || (sentencePlayback !== undefined && !call.setGlobalSpeechPreference)
      || (openingGreeting !== undefined && !call.setGlobalOpeningGreeting)) unavailable();
    if (mode !== undefined) await call.setGlobalMode!(mode);
    if (tier !== undefined) await (tierVoice === undefined ? call.setGlobalRealtimeTier!(tier) : call.setGlobalRealtimeTier!(tier, tierVoice));
    if (sentencePlayback !== undefined) await call.setGlobalSpeechPreference!(undefined, sentencePlayback);
    if (openingGreeting !== undefined) await call.setGlobalOpeningGreeting!(openingGreeting);
    const next = await readVoiceCall();
    requireApplied(matches({ mode, realtimeTier: tier, sentencePlayback, openingGreeting }, next));
    return next;
  },
  'voice-call.select-model': async (args) => {
    const sameAccount = pinAccount();
    const call = api().voiceConversation;
    if (args.mode === 'realtime') {
      if (!call.setGlobalRealtimePreference) unavailable();
      sameAccount();
      const next = await call.setGlobalRealtimePreference(args.selection && { mode: 'realtime', ...args.selection });
      requireApplied(!args.selection || matches({ modelId: args.selection.modelId, providerId: args.selection.providerId }, next.realtimeSelection ?? {}));
      return next;
    }
    if (!call.setGlobalSpeechPreference) unavailable();
    sameAccount();
    const next = await call.setGlobalSpeechPreference(args.selection);
    requireApplied(!args.selection || matches({ modelId: args.selection.modelId, voice: args.selection.voice }, next.speechSelection ?? {}));
    return next;
  },
  'voice-call.reset': async () => {
    const call = api().voiceConversation;
    if (!call.setGlobalMode || !call.setGlobalRealtimePreference || !call.setGlobalSpeechPreference) unavailable();
    return resetGlobalVoiceCallPreference(call);
  },
  'instructions.read': async () => ({ text: readUserPrompt() }),
  'instructions.update': async ({ text, expected }) => {
    const sameAccount = pinAccount();
    const owner = getDataOwnerGeneration();
    sameAccount();
    if (await setUserPrompt(text, expected, () => isDataOwnerGenerationCurrent(owner)) === 'conflict')
      throw new AppActionError('CONFLICT', '自定义指令刚被改过，请重新读取后再修改。');
    sameAccount();
    return { text: readUserPrompt() };
  },
  'memory-care.read': () => api().maker.memoryTidyStatus(),
  'memory-care.detail': async ({ runId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const detail = await (api().maker.memoryTidyRunDetail?.(runId) ?? unavailable());
    sameAccount();
    return detail ?? unavailable('没有这次整理的改动记录。');
  },
  'memory-care.set-cadence': async ({ cadence }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const next = await api().maker.memoryTidySetCadence(cadence);
    requireApplied(cadence === null ? !next.isCustomCadence : next.cadence === cadence);
    return next;
  },
  'memory-care.run': async () => {
    const sameAccount = pinAccount();
    sameAccount();
    const result = await api().maker.memoryTidyRun();
    if (result.outcome === 'error') throw new AppActionError('MEMORY_TIDY_FAILED', result.summary || '记忆整理没有完成。');
    return result;
  },
  'memory-care.undo': async ({ runId }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const result = await (api().maker.memoryTidyRunUndo?.(runId) ?? unavailable());
    if (result.status !== 'undone' && result.status !== 'already-undone')
      throw new AppActionError('NOT_APPLIED', `这次整理没有撤销：${result.blockedReason ?? result.status}`);
    return result;
  },
  'memory-care.clear': ({ target }) => target === 'cindy' ? api().maker.makerMemoryReset() : api().maker.memoryReset(target),
  'terminal-shell.read': readShell,
  'terminal-shell.set': async ({ shell }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const { available } = await readShell();
    const choice = shell === 'auto' ? shell : available.find(item => item.id === shell)?.id;
    if (!choice) throw new AppActionError('NOT_FOUND', '这台电脑上没有这个 Shell。');
    sameAccount();
    await api().terminal.setDefaultShellPref(choice);
    sameAccount();
    const next = await readShell();
    requireApplied(next.current === choice);
    return next;
  },
  'labs.read': readLabs,
  'labs.update': async ({ silentRetry, semanticIndex, lsp }) => {
    const sameAccount = pinAccount();
    sameAccount();
    if (semanticIndex && (await api().maker.chatEmbeddingGet()).available === false) unavailable('当前账号或运行方式不支持对话语义索引。');
    sameAccount();
    if (silentRetry !== undefined) await saveSilentEncryptedRetry(silentRetry);
    sameAccount();
    if (semanticIndex !== undefined && await saveChatEmbedding(semanticIndex) === 'superseded')
      throw new AppActionError('CONFLICT', '对话语义索引刚被改过，请重新读取。');
    sameAccount();
    if (lsp !== undefined) await saveLspMode(lsp);
    sameAccount();
    const next = await readLabs();
    requireApplied((silentRetry == null || next.silentRetry.enabled === silentRetry)
      && (semanticIndex == null || (next.semanticIndex.configuredEnabled ?? next.semanticIndex.enabled) === semanticIndex)
      && (lsp === undefined || next.lsp.enabled === lsp));
    return next;
  },
  'collaboration.read': readCollaboration,
  'collaboration.update': async ({ workerSoftLimit, workerHardLimit, workerIdleReleaseMinutes, remoteWorkerModel, botRotation }) => {
    const sameAccount = pinAccount();
    const workflows = api().localDb.orcaWorkflows;
    sameAccount();
    const current = await readCollaboration();
    const limits = [['workerHardLimit', workerHardLimit], ['workerSoftLimit', workerSoftLimit]] as const;
    for (const [key, value] of (workerHardLimit ?? 20) < current.workerSoftLimit ? [...limits].reverse() : limits)
      if (value !== undefined) {
        sameAccount();
        await workflows.setCollaborationSetting(key, value);
      }
    if (workerIdleReleaseMinutes !== undefined) {
      sameAccount();
      await workflows.setCollaborationSetting('workerIdleReleaseMinutes', workerIdleReleaseMinutes);
    }
    if (remoteWorkerModel !== undefined) {
      sameAccount();
      await workflows.setCollaborationSetting('remoteWorkerModel', parseRemoteWorkerDefault(remoteWorkerModel) ?? null);
    }
    if (botRotation !== undefined) {
      const { contextTokens, ...merged } = { ...defaultBotRotation, ...current.botRotation, ...botRotation };
      sameAccount();
      await workflows.setCollaborationSetting('botRotation', botRotation && { ...merged, ...(contextTokens ? { contextTokens } : {}) });
    }
    sameAccount();
    const next = await readCollaboration();
    requireApplied(matches({ workerSoftLimit, workerHardLimit, workerIdleReleaseMinutes }, next)
      && (remoteWorkerModel === undefined || next.remoteWorkerModel?.model === remoteWorkerModel?.model)
      && (!botRotation || matches(botRotation, next.botRotation ?? {})));
    return next;
  },
  'collaboration.reset': async () => {
    const sameAccount = pinAccount();
    sameAccount();
    await api().localDb.orcaWorkflows.resetCollaborationSettings();
    sameAccount();
    return readCollaboration();
  },
  'teammate-display.read': async () => readTeammateDisplay(),
  'teammate-display.update': async ({ showReplyTarget, pendingTaskOpensIn }) => {
    if (showReplyTarget !== undefined) setBotReplyTargetEnabled(showReplyTarget);
    if (pendingTaskOpensIn !== undefined) setBotPendingTaskOpenTarget(pendingTaskOpensIn);
    const next = readTeammateDisplay();
    requireApplied(matches({ showReplyTarget, pendingTaskOpensIn }, next));
    return next;
  },
  'reply-style.read': async () => readReplyStyle(),
  'reply-style.set': async ({ style }) => {
    if (!readReplyStyle().available) unavailable('界面语言切换到文言后才能选择文体。');
    saveClassicalReplyStyle(style);
    requireApplied(readClassicalReplyStyle() === style);
    return readReplyStyle();
  },
  'keypad.read': readKeypad,
  'keypad.detect': () => api().workLouderCodex.probe(),
  'keypad.update': async ({ model, settings }) => {
    const next = await api().workLouderCodex.setSettings(model, settings as WorkLouderCodexSettingsPatch);
    requireApplied(matches(settings, next[model].settings));
    return next[model];
  },
  'keypad.reset': async ({ model }) => (await api().workLouderCodex.resetSettings(model))[model],
  'keypad.codex-guard': async ({ type }) => {
    const sameAccount = pinAccount();
    const guard = api().codexMicroGuard;
    sameAccount();
    const state = await guard.getState();
    if (!state.supported) unavailable('这项保护只在 macOS 上可用。');
    if (type === 'recover') {
      if (state.status !== 'recovery-required') unavailable('现在不需要恢复。');
      sameAccount();
      const next = await guard.recover();
      requireApplied(next.status !== 'recovery-required' && next.status !== 'error');
      return next;
    }
    if (state.status === 'paused' || state.status === 'recovery-required') unavailable('这项保护已暂停，暂时不能开关。');
    sameAccount();
    const next = await guard.setEnabled(type === 'enable');
    requireApplied(next.enabled === (type === 'enable') && next.status !== 'error');
    return next;
  },
  'gamepad.read': () => api().xboxGamepad.getState(),
  'gamepad.detect': () => api().xboxGamepad.probe(),
  'gamepad.update': async ({ family, settings }) => {
    const next = await api().xboxGamepad.setSettings(family, settings as XboxGamepadSettingsPatch);
    requireApplied(matches(settings, next[family].settings));
    return next[family];
  },
  'gamepad.reset': async ({ family }) => (await api().xboxGamepad.resetSettings(family))[family],
  'live-view.read': async () => readLiveView(),
  'live-view.set': async ({ open }) => {
    if (!isLiveViewAvailable()) unavailable('只能在 Cindy 主窗口打开实况窗口。');
    requireApplied(setLiveViewOpen(open));
    return readLiveView();
  },
  'beta.read': () => api().getUpdateChannelSettings(),
  'beta.set': async ({ enabled }) => {
    const sameAccount = pinAccount();
    sameAccount();
    const before = await api().getUpdateChannelSettings();
    if (before.enableBeta === enabled) return before;
    sameAccount();
    if (await saveBetaChannel(enabled) === 'unavailable') unavailable('暂时连不上 Beta 更新服务器。');
    sameAccount();
    const next = await api().getUpdateChannelSettings();
    requireApplied(next.enableBeta === enabled);
    return { ...next, pending: true, message: '已保存，重启 Cindy 后生效。' };
  },
};
