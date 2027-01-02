import {
  isRemoteVoiceSettingsV2, isRemoteVoiceSettingsV3, findRecommendedRemoteTierModel,
  visibleRemoteVoiceModels, visibleRemoteSpeechModels, findRemoteVoiceModel, findRemoteSpeechModel,
  buildSelectionForModel, buildSpeechSelectionForModel, remoteVoiceModelKey, remoteSpeechModelKey,
  resolveRemoteVoiceOptions, supportsRealtimeSpeed, VOICE_SPEED_PRESETS, parseRemoteVoiceSettingsResult,
  parseRemoteVoiceVoicesResult, COMPATIBLE_REMOTE_REALTIME_PROTOCOLS, COMPATIBLE_REMOTE_SPEECH_PROTOCOLS
} from './protocol.generated';

const option = (id, label = id, translated = false) => ({ id, label, translated });
const modelName = model => [model.providerName || model.providerId, model.name || model.id].filter(Boolean).join(' · ');
const toggleLabels = { sentencePlayback: 'sentencePlayback', openingGreeting: 'openingGreeting', playInteractionSound: 'interactionSound' };

function speeds(range) {
  const presets = range ? [...new Set([range.min, range.default, range.max,
    ...VOICE_SPEED_PRESETS.filter(v => v >= range.min && v <= range.max)])].sort((a, b) => a - b) : VOICE_SPEED_PRESETS;
  return presets.map(v => option(String(v), v + '×'));
}

export class VoiceConfiguration {
  constructor(call, guard) {
    this.call = call;
    this.guard = guard;
  }

  async update(data) {
    this.guard();
    data.models = data.models.map(model => Array.isArray(model.systemVoices) ? model : { ...model, systemVoices: [] });
    this.data = data;
    this.realtime = data.globalRealtimeSelection ?? data.resolvedDefault;
    this.speech = data.globalSpeechSelection ?? data.resolvedSpeechDefault;
    this.models = visibleRemoteVoiceModels(data.models, data.globalRealtimeSelection, data.previousSelection);
    this.tts = visibleRemoteSpeechModels(data.speechModels ?? [], data.globalSpeechSelection);
    this.tiers = isRemoteVoiceSettingsV3(data)
      ? ['standard', 'pro'].filter(tier => findRecommendedRemoteTierModel(data.models, tier)) : [];
    this.tier = !data.globalRealtimeSelection && (this.tiers.includes(data.globalRealtimeTier)
      ? data.globalRealtimeTier : this.tiers[0]);
    return this.view();
  }

  async speechVoices(selection, model, protocol) {
    if (!selection || !protocol) return [];
    const { modelId, providerId, agent } = selection;
    const fallback = (model?.protocol || (providerId === 'xd' ? 'openai' : '')) === protocol ? model?.voices ?? [] : [];
    const key = JSON.stringify([modelId, providerId, agent, protocol]);
    if (key !== this.catalogKey) {
      let voices;
      try {
        const result = await this.call({ op: 'get-voices', modelId, providerId, agent, protocol });
        voices = parseRemoteVoiceVoicesResult(result)?.voices;
      } catch { }
      this.guard();
      this.catalog = voices?.length ? voices : fallback;
      this.catalogKey = key;
    }
    return this.catalog;
  }

  async view() {
    const { data, realtime, speech, tier } = this;
    const rt = findRemoteVoiceModel(data.models, realtime);
    const tts = findRemoteSpeechModel(data.speechModels ?? [], speech);
    const protocol = speech?.protocol || tts?.protocol || (tts?.providerId === 'xd' ? 'openai' : '');
    const rows = [];
    const row = (key, label, active, options, manual = false) => {
      const selected = options.find(o => o.id === active);
      rows.push({ key, label, active: active || '', options, selected, manual });
    };
    if (data.models.length) {
      row('mode', 'voice.conversationModeTitle', data.globalMode, [
        option('realtime', 'callSettings.modeRealtime', true), option('speech', 'callSettings.modeSpeech', true)
      ]);
    }
    const voices = items => items.map(v => option(v.id, v.name || v.id));
    const realtimeRows = () => {
      if (!data.models.length) return;
      const models = this.tiers.map(t => option(t, t === 'standard' ? 'voice.realtimeTierStandard' : 'voice.realtimeTierPro', true));
      if (!this.tiers.length) models.push(option('default', 'callSettings.followDefault', true));
      models.push(...this.models.map(m => option(remoteVoiceModelKey(m), modelName(m))));
      row('realtimeModel', 'voice.realtimeModelTitle', tier || (data.globalRealtimeSelection && rt ? remoteVoiceModelKey(rt) : 'default'), models);
      if (!realtime || !rt) return;
      if (!rt.protocolLocked && !tier) row('realtimeProtocol', 'callSettings.protocolSection',
        realtime.protocol, COMPATIBLE_REMOTE_REALTIME_PROTOCOLS.map(p => option(p)));
      const options = resolveRemoteVoiceOptions(rt, realtime.protocol);
      if (options.length || !rt.realtimeVoice) row('realtimeVoice', 'callSettings.voiceSection',
        realtime.voice, voices(options), !rt.realtimeVoice);
      if (rt.realtimeVoice ? rt.realtimeVoice.speed : supportsRealtimeSpeed(realtime)) {
        row('realtimeSpeed', 'voice.speedTitle', String(realtime.speed ?? rt.realtimeVoice?.speed?.default ?? 1), speeds(rt.realtimeVoice?.speed));
      }
    };
    const speechRows = async () => {
      if (!this.tts.length && !speech) return;
      row('speechModel', 'voice.speechModelTitle', tts && (data.globalSpeechSelection || this.draft) ? remoteSpeechModelKey(tts) : 'default',
        [option('default', 'callSettings.followDefault', true), ...this.tts.map(m => option(remoteSpeechModelKey(m), modelName(m)))]);
      if (!speech || !tts) return;
      if (!tts.protocolLocked) row('speechProtocol', 'callSettings.protocolSection', protocol, COMPATIBLE_REMOTE_SPEECH_PROTOCOLS.map(p => option(p)));
      if (protocol) {
        row('speechVoice', 'callSettings.voiceSection', speech.voice, voices(await this.speechVoices(speech, tts, protocol)), true);
        row('speechSpeed', 'voice.speedTitle', String(speech.speed ?? 1), speeds());
      }
    };
    if (data.globalMode === 'speech') { await speechRows(); realtimeRows(); }
    else { realtimeRows(); await speechRows(); }
    this.guard();
    const switches = Object.keys(toggleLabels).filter(k => typeof data[k] === 'boolean')
      .map(key => ({ key, label: 'voice.' + toggleLabels[key], enabled: data[key] }));
    return { rows, switches, error: '', draft: !!this.draft };
  }

  async change(key, value) {
    this.guard();
    const { data, realtime, speech } = this;
    let patch;
    if (key === 'reset') {
      patch = { mode: null, realtimeSelection: null, speechSelection: null, sentencePlayback: null,
        ...(typeof data.openingGreeting === 'boolean' ? { openingGreeting: null } : {}) };
    } else if (key === 'mode') patch = { mode: value };
    else if (Object.prototype.hasOwnProperty.call(toggleLabels, key) && typeof data[key] === 'boolean') patch = { [key]: value === 'true' };
    else if (key === 'realtimeModel') {
      if (this.tiers.includes(value)) patch = { realtimeTier: value };
      else patch = { realtimeSelection: value === 'default' ? null :
        buildSelectionForModel(this.models.find(m => remoteVoiceModelKey(m) === value), realtime) };
    } else if (key === 'realtimeProtocol') {
      const voices = resolveRemoteVoiceOptions(findRemoteVoiceModel(data.models, realtime), value);
      const voice = voices.some(v => v.id === realtime.voice) ? realtime.voice : voices[0]?.id ?? realtime.voice;
      patch = { realtimeSelection: { ...realtime, protocol: value, voice } };
    } else if (key === 'realtimeVoice' || key === 'realtimeSpeed') {
      const next = key === 'realtimeVoice' ? { voice: value.trim() } : { speed: Number(value) };
      patch = this.tier ? { realtimeTier: this.tier, realtimeTierVoice: next } : { realtimeSelection: { ...realtime, ...next } };
    } else if (key === 'speechModel' && value === 'default') patch = { speechSelection: null };
    else if (['speechModel', 'speechProtocol', 'speechVoice', 'speechSpeed'].includes(key)) {
      let next;
      if (key === 'speechModel') next = buildSpeechSelectionForModel(this.tts.find(m => remoteSpeechModelKey(m) === value), speech);
      if (key === 'speechProtocol') next = buildSpeechSelectionForModel(findRemoteSpeechModel(data.speechModels, speech), speech, value);
      if (key === 'speechVoice') next = { ...speech, voice: value.trim() };
      if (key === 'speechSpeed') next = { ...speech, speed: Number(value) };
      if (!next.voice || !next.protocol) {
        this.speech = next;
        this.draft = true;
        return this.view();
      }
      patch = { speechSelection: next };
    } else throw new Error('invalid');
    const result = parseRemoteVoiceSettingsResult(await this.call({ op: 'set-settings', scope: 'global', ...patch }));
    this.guard();
    if (!result || !isRemoteVoiceSettingsV2(result)) throw new Error('invalid');
    this.draft = false;
    return this.update(result);
  }
}
