import { Buffer } from 'node:buffer';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WatchAudioChunker } from '@/watch-voice/audioChunker';
import {
  decodeImaAdpcmPacket,
  encodeImaAdpcmPacket,
  pcm16BytesToSamples,
  resamplePcm16Linear,
  samplesToPcm16Bytes,
} from '@/watch-voice/codec';
import {
  decodeBase64ToBytes,
  decodeWatchAudioFrame,
  encodeBytesToBase64,
  encodeWatchAudioFrame,
  parsePhoneToWatchEvent,
  parseWatchToPhoneCommand,
  WATCH_AUDIO_FLAG_DONE,
  WATCH_AUDIO_FLAG_SILENCE_DTX,
  WATCH_AUDIO_MAGIC_0,
  WATCH_AUDIO_MAGIC_1,
  WATCH_VOICE_PROTOCOL_VERSION,
} from '@/watch-voice/protocol';
import { WatchPlaybackJitterBuffer } from '@/watch-voice/simulator';
import { WatchVoiceSessionMachine } from '@/watch-voice/stateMachine';

const require = createRequire(import.meta.url);

function makeSinePcm16(
  sampleCount: number,
  amplitude = 4_000,
  freqHz = 440,
  sampleRate = 16_000,
): Uint8Array {
  const samples = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    samples[i] = Math.round(Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amplitude);
  }
  return samplesToPcm16Bytes(samples);
}

function makeSilencePcm16(sampleCount: number): Uint8Array {
  return new Uint8Array(sampleCount * 2);
}

describe('Watch voice binary protocol & IMA-ADPCM codec', () => {
  it('round-trips binary audio frames and rejects malformed headers or oversized packets', () => {
    const pcm = makeSinePcm16(160);
    const adpcm = encodeImaAdpcmPacket(pcm);
    const wire = encodeWatchAudioFrame({
      direction: 'downlink',
      codec: 'ima_adpcm',
      flags: WATCH_AUDIO_FLAG_DONE,
      sampleRate: 16_000,
      seq: 42,
      generation: 7,
      timestampMs: 12_345,
      itemId: 'item-resp-1',
      payload: adpcm,
    });
    expect(wire[0]).toBe(WATCH_AUDIO_MAGIC_0);
    expect(wire[1]).toBe(WATCH_AUDIO_MAGIC_1);
    expect(wire[2]).toBe(WATCH_VOICE_PROTOCOL_VERSION);

    const decoded = decodeWatchAudioFrame(wire);
    expect(decoded).toEqual({
      version: WATCH_VOICE_PROTOCOL_VERSION,
      direction: 'downlink',
      codec: 'ima_adpcm',
      flags: WATCH_AUDIO_FLAG_DONE,
      sampleRate: 16_000,
      seq: 42,
      generation: 7,
      timestampMs: 12_345,
      itemId: 'item-resp-1',
      payload: adpcm,
    });

    const badMagic = wire.slice();
    badMagic[0] = 0;
    expect(decodeWatchAudioFrame(badMagic)).toBeNull();
    expect(decodeWatchAudioFrame(wire.subarray(0, 12))).toBeNull();

    const dtxWire = encodeWatchAudioFrame({
      direction: 'uplink',
      codec: 'ima_adpcm',
      flags: WATCH_AUDIO_FLAG_SILENCE_DTX,
      sampleRate: 16_000,
      seq: 1,
      generation: 0,
      timestampMs: 2_000,
      itemId: '',
      payload: new Uint8Array(0),
    });
    expect(decodeWatchAudioFrame(dtxWire)?.payload.byteLength).toBe(0);
  });

  it.each([0, 1, 2, 3, 15, 160, 1_280])(
    'encodes/decodes self-contained IMA-ADPCM preserving exact sample count (%i)',
    (count) => {
      const pcm = makeSinePcm16(count, 6_000);
      const packet = encodeImaAdpcmPacket(pcm);
      if (count === 0) {
        expect(packet.byteLength).toBe(0);
        expect(decodeImaAdpcmPacket(packet)?.byteLength).toBe(0);
        return;
      }
      if (count === 1_280) {
        expect(packet.byteLength).toBe(644);
      }
      const decoded = decodeImaAdpcmPacket(packet);
      expect(decoded?.byteLength).toBe(count * 2);

      if (count >= 160) {
        const orig = pcm16BytesToSamples(pcm);
        const rec = pcm16BytesToSamples(decoded!);
        let errSq = 0;
        let sigSq = 0;
        for (let i = 0; i < count; i += 1) {
          const diff = orig[i]! - rec[i]!;
          errSq += diff * diff;
          sigSq += orig[i]! * orig[i]!;
        }
        const snrDb = 10 * Math.log10(sigSq / Math.max(1, errSq));
        expect(snrDb).toBeGreaterThan(count >= 1_280 ? 20 : 15);
      }
    },
  );

  it('matches Swift golden IMA-ADPCM vector and resamples 24 kHz downlink to 16 kHz', () => {
    const goldenSamples = new Int16Array([0, 1000, 2000, -1500, 500]);
    const packet = encodeImaAdpcmPacket(samplesToPcm16Bytes(goldenSamples));
    const goldenPacket = new Uint8Array([0x00, 0x00, 0x00, 0x00, 0x77, 0x7f]);
    expect(packet).toEqual(goldenPacket);
    expect(decodeImaAdpcmPacket(goldenPacket)).toEqual(
      samplesToPcm16Bytes(new Int16Array([0, 11, 41, -22, 114])),
    );
    const bad = packet.slice();
    bad[2] = 99;
    expect(decodeImaAdpcmPacket(bad)).toBeNull();

    const pcm24k = makeSinePcm16(2_400, 3_000, 440, 24_000);
    const pcm16k = resamplePcm16Linear(pcm24k, 24_000, 16_000);
    expect(pcm16k.byteLength).toBe(1_600 * 2);
  });

  it('validates Watch <-> iPhone control messages strictly', () => {
    expect(
      parseWatchToPhoneCommand({
        type: 'start_call',
        audioMode: 'watch_audio',
        preferredCodec: 'ima_adpcm',
        wristState: 'raised',
      }),
    ).toEqual({
      type: 'start_call',
      audioMode: 'watch_audio',
      preferredCodec: 'ima_adpcm',
      wristState: 'raised',
    });
    expect(parseWatchToPhoneCommand({ type: 'start_call', audioMode: 'invalid' })).toBeNull();
    expect(
      parseWatchToPhoneCommand({
        type: 'interrupt',
        callId: 'c1',
        reason: 'barge_in',
        playbackGeneration: 3,
        position: { itemId: 'item-1', playedMs: 420 },
      }),
    ).toMatchObject({ type: 'interrupt', playbackGeneration: 3, position: { itemId: 'item-1', playedMs: 420 } });

    expect(
      parsePhoneToWatchEvent({
        type: 'snapshot',
        protocolVersion: 1,
        revision: 2,
        phoneAccountReady: true,
        reason: 'ready',
        companions: [{ id: 'cindy', name: 'Cindy', monogram: 'C', hostOnline: true }],
        selectedCompanionId: 'cindy',
        call: null,
        capabilities: { watchAudioSupported: true, standaloneSupported: false, supportedCodecs: ['ima_adpcm'] },
      }),
    ).toMatchObject({ type: 'snapshot', revision: 2, selectedCompanionId: 'cindy' });
    expect(parsePhoneToWatchEvent({ type: 'unknown_event' })).toBeNull();
  });
});

describe('WatchAudioChunker continuous VAD, DTX, and route-aware barge-in', () => {
  it('captures pre-roll on onset, holds 1400ms hangover for server VAD, and emits DTX silence markers', () => {
    const chunker = new WatchAudioChunker({
      sampleRate: 16_000,
      frameMs: 80,
      preRollMs: 240,
      hangoverMs: 1_400,
      attackMs: 120,
      dtxEnabled: true,
      dtxHeartbeatMs: 320,
      route: 'watch_speaker',
    });

    const quiet80ms = makeSilencePcm16(1_280);
    const speech80ms = makeSinePcm16(1_280, 3_000);

    let dtxCount = 0;
    for (let i = 0; i < 4; i += 1) {
      const r = chunker.pushPcm16(quiet80ms);
      dtxCount += r.chunks.filter((c) => c.dtxSilence).length;
    }
    expect(dtxCount).toBe(1);

    const r1 = chunker.pushPcm16(speech80ms);
    expect(r1.speechStarted).toBe(false);
    const r2 = chunker.pushPcm16(speech80ms);
    expect(r2.speechStarted).toBe(true);
    expect(r2.speechActive).toBe(true);
    expect(r2.chunks).toHaveLength(4);

    let hangoverFrames = 0;
    let ended = false;
    for (let i = 0; i < 20; i += 1) {
      const step = chunker.pushPcm16(quiet80ms);
      hangoverFrames += step.chunks.filter((c) => !c.dtxSilence).length;
      if (step.speechEnded) {
        ended = true;
        break;
      }
    }
    expect(ended).toBe(true);
    expect(hangoverFrames * 80).toBeGreaterThanOrEqual(1_400);
  });

  it('uses stricter barge-in threshold on watch speaker than on Bluetooth headphones', () => {
    const speakerChunker = new WatchAudioChunker({ route: 'watch_speaker', frameMs: 80 });
    const headphoneChunker = new WatchAudioChunker({ route: 'bluetooth_headphones', frameMs: 80 });
    speakerChunker.setAssistantSpeaking(true);
    headphoneChunker.setAssistantSpeaking(true);

    const medium = makeSinePcm16(1_280, 750);
    let speakerTriggered = false;
    let headphoneTriggered = false;
    for (let i = 0; i < 4; i += 1) {
      if (speakerChunker.pushPcm16(medium).bargeInTriggered) speakerTriggered = true;
      if (headphoneChunker.pushPcm16(medium).bargeInTriggered) headphoneTriggered = true;
    }
    expect(speakerTriggered).toBe(false);
    expect(headphoneTriggered).toBe(true);

    const loud = makeSinePcm16(1_280, 3_500);
    let loudTriggered = false;
    for (let i = 0; i < 4; i += 1) {
      if (speakerChunker.pushPcm16(loud).bargeInTriggered) loudTriggered = true;
    }
    expect(loudTriggered).toBe(true);
  });
});

describe('WatchVoiceSessionMachine wrist posture, iPhone proximity, barge-in, and interruptions', () => {
  it('keeps active call alive on wrist lower, arms muted idle pause, and cancels on wrist raise', () => {
    const machine = new WatchVoiceSessionMachine({ phoneProximity: 'nearby_reachable', phoneAccountReady: true });
    machine.dispatch({ type: 'user_start_call', audioMode: 'watch_audio' });
    machine.dispatch({
      type: 'phone_event',
      event: {
        type: 'call_state',
        call: {
          callId: 'call-1',
          phase: 'listening',
          audioMode: 'watch_audio',
          companionId: 'cindy',
          companionName: 'Cindy',
          muted: false,
          level: 0.4,
          playbackGeneration: 1,
          inputGeneration: 0,
          reconnecting: null,
          exitCountdownSeconds: null,
          speakerFiltered: false,
          error: null,
        },
      },
    });
    expect(machine.shouldStreamUplink()).toBe(true);

    const lower = machine.dispatch({ type: 'wrist_changed', state: 'lowered' });
    expect(lower.state.phase).toBe('listening');
    expect(lower.state.lowPowerUi).toBe(true);
    expect(lower.state.emitLiveLevels).toBe(false);
    expect(machine.shouldStreamUplink()).toBe(true);
    expect(lower.effects).toContainEqual({
      type: 'send_command',
      command: { type: 'wrist_state', state: 'lowered', callId: 'call-1' },
    });

    const mute = machine.dispatch({ type: 'user_toggle_mute' });
    expect(mute.effects).toContainEqual({
      type: 'schedule_timer',
      id: 'wrist_muted_idle',
      delayMs: 60_000,
    });

    const raise = machine.dispatch({ type: 'wrist_changed', state: 'raised' });
    expect(raise.state.lowPowerUi).toBe(false);
    expect(raise.state.emitLiveLevels).toBe(true);
    expect(raise.effects).toContainEqual({ type: 'cancel_timer', id: 'wrist_muted_idle' });

    machine.dispatch({ type: 'wrist_changed', state: 'always_on_dimmed' });
    const expired = machine.dispatch({ type: 'timer_fired', id: 'wrist_muted_idle' });
    expect(expired.state.phase).toBe('paused');
    expect(expired.effects).toContainEqual({ type: 'stop_capture' });
    expect(expired.effects).toContainEqual({
      type: 'send_command',
      command: { type: 'end_call', callId: 'call-1', reason: 'wrist_idle' },
    });
  });

  it('handles iPhone walking away (reconnecting grace -> phone_away pause -> explicit refusal) without faking standalone mode', () => {
    const machine = new WatchVoiceSessionMachine({
      phoneProximity: 'nearby_reachable',
      phoneAccountReady: true,
    });
    machine.dispatch({ type: 'user_start_call', audioMode: 'watch_audio' });
    machine.dispatch({
      type: 'phone_event',
      event: {
        type: 'call_state',
        call: {
          callId: 'call-2',
          phase: 'speaking',
          audioMode: 'watch_audio',
          companionId: 'cindy',
          companionName: 'Cindy',
          muted: false,
          level: 0.6,
          playbackGeneration: 1,
          inputGeneration: 0,
          reconnecting: null,
          exitCountdownSeconds: null,
          speakerFiltered: false,
          error: null,
        },
      },
    });
    machine.dispatch({
      type: 'phone_event',
      event: {
        type: 'transcript',
        callId: 'call-2',
        liveDraft: '',
        items: [{ id: 't1', kind: 'assistant', text: '正在帮你查看任务进展' }],
      },
    });

    const away = machine.dispatch({ type: 'proximity_changed', proximity: 'away_standalone' });
    expect(away.state.phase).toBe('reconnecting');
    expect(away.state.reconnecting?.source).toBe('phone_link');
    expect(away.effects).toContainEqual({
      type: 'schedule_timer',
      id: 'phone_reconnect_grace',
      delayMs: 12_000,
    });
    expect(machine.shouldAcceptDownlinkFrame(1)).toBe(false);

    const expired = machine.dispatch({ type: 'timer_fired', id: 'phone_reconnect_grace' });
    expect(expired.state.phase).toBe('paused');
    expect(expired.state.error).toBe('phone_away');
    expect(expired.state.canResumeWhenPhoneReturns).toBe(true);
    expect(expired.state.transcript).toHaveLength(1);

    const blocked = machine.dispatch({ type: 'user_start_call', audioMode: 'watch_audio' });
    expect(blocked.state.phase).toBe('error');
    expect(blocked.state.error).toBe('phone_away');

    const returned = machine.dispatch({ type: 'proximity_changed', proximity: 'nearby_reachable' });
    expect(returned.state.phase).toBe('idle');
    expect(returned.state.error).toBeNull();
    expect(returned.effects).toContainEqual({
      type: 'send_command',
      command: { type: 'sync_roster' },
    });
  });

  it('recovers smoothly across brief watchOS audio interruptions and orders jitter-buffered downlink audio', () => {
    const machine = new WatchVoiceSessionMachine({
      phoneProximity: 'nearby_reachable',
      phoneAccountReady: true,
    });
    machine.dispatch({ type: 'user_start_call', audioMode: 'watch_audio' });
    machine.dispatch({
      type: 'phone_event',
      event: {
        type: 'call_state',
        call: {
          callId: 'call-3',
          phase: 'listening',
          audioMode: 'watch_audio',
          companionId: 'cindy',
          companionName: 'Cindy',
          muted: false,
          level: 0,
          playbackGeneration: 1,
          inputGeneration: 0,
          reconnecting: null,
          exitCountdownSeconds: null,
          speakerFiltered: false,
          error: null,
        },
      },
    });

    const interrupted = machine.dispatch({ type: 'audio_interrupted_began' });
    expect(interrupted.state.audioInterrupted).toBe(true);
    expect(interrupted.effects).toContainEqual({ type: 'stop_capture' });
    expect(machine.shouldStreamUplink()).toBe(false);

    const resumed = machine.dispatch({ type: 'audio_interrupted_ended', shouldResume: true });
    expect(resumed.state.audioInterrupted).toBe(false);
    expect(resumed.effects).toContainEqual({
      type: 'start_capture',
      sampleRate: 16_000,
      codec: 'ima_adpcm',
      route: 'watch_speaker',
    });
    expect(machine.shouldStreamUplink()).toBe(true);
    expect(machine.shouldAcceptDownlinkFrame(1)).toBe(true);

    const jitter = new WatchPlaybackJitterBuffer({ prebufferMs: 80, maxQueuedMs: 400 });
    const adpcm = encodeImaAdpcmPacket(makeSinePcm16(1_280, 2_500));
    expect(
      jitter.enqueue({
        version: 1,
        direction: 'downlink',
        codec: 'ima_adpcm',
        flags: WATCH_AUDIO_FLAG_DONE,
        sampleRate: 16_000,
        seq: 1,
        generation: 2,
        timestampMs: 180,
        itemId: 'item-1',
        payload: adpcm,
      }),
    ).toBe(true);
    expect(
      jitter.enqueue({
        version: 1,
        direction: 'downlink',
        codec: 'ima_adpcm',
        flags: 0,
        sampleRate: 16_000,
        seq: 0,
        generation: 2,
        timestampMs: 100,
        itemId: 'item-1',
        payload: adpcm,
      }),
    ).toBe(true);
    expect(
      jitter.enqueue({
        version: 1,
        direction: 'downlink',
        codec: 'ima_adpcm',
        flags: 0,
        sampleRate: 16_000,
        seq: 99,
        generation: 1,
        timestampMs: 200,
        itemId: 'item-old',
        payload: adpcm,
      }),
    ).toBe(false);

    const first = jitter.pullNext();
    expect(first?.chunk.seq).toBe(0);
    expect(first?.playedMs).toBe(80);
    const second = jitter.pullNext();
    expect(second?.chunk.seq).toBe(1);
    expect(second?.finished).toBe(true);
  });

  it('builds valid watchOS App, WidgetKit Complication, Entitlements, and EAS appExtensions via with-watch-voice', () => {
    const withWatch = require(resolve(process.cwd(), 'plugins/with-watch-voice.js')) as {
      watchBundleIdOf(config: { ios: { bundleIdentifier: string } }): string;
      watchWidgetsBundleIdOf(config: { ios: { bundleIdentifier: string } }): string;
      watchAppInfo(config: { ios: { bundleIdentifier: string } }): Record<string, unknown>;
      watchWidgetsInfo(config: { ios: { bundleIdentifier: string } }): Record<string, unknown>;
      watchEntitlements(config: { ios: { bundleIdentifier: string } }): Record<string, unknown>;
      registerEasWatchExtensions(config: Record<string, unknown>): Record<string, any>;
    };
    const cfg = { ios: { bundleIdentifier: 'com.xd.cindy' } };
    expect(withWatch.watchBundleIdOf(cfg)).toBe('com.xd.cindy.watchkitapp');
    expect(withWatch.watchWidgetsBundleIdOf(cfg)).toBe('com.xd.cindy.watchkitapp.widgets');
    expect(withWatch.watchAppInfo(cfg)).toMatchObject({
      WKApplication: true,
      WKRunsIndependentlyOfCompanionApp: true,
      WKCompanionAppBundleIdentifier: 'com.xd.cindy',
      WKBackgroundModes: ['audio'],
      CindyAppGroupId: 'group.com.xd.cindy',
      CFBundleURLTypes: [
        { CFBundleURLName: 'com.xd.cindy.watchkitapp', CFBundleURLSchemes: ['cindywatch'] },
      ],
    });
    expect(withWatch.watchWidgetsInfo(cfg)).toMatchObject({
      CindyAppGroupId: 'group.com.xd.cindy',
      NSExtension: { NSExtensionPointIdentifier: 'com.apple.widgetkit-extension' },
    });
    expect(withWatch.watchEntitlements(cfg)).toEqual({
      'com.apple.security.application-groups': ['group.com.xd.cindy'],
    });
    const registered = withWatch.registerEasWatchExtensions(cfg);
    expect(registered.extra.eas.build.experimental.ios.appExtensions).toEqual([
      {
        targetName: 'CindyWatch',
        bundleIdentifier: 'com.xd.cindy.watchkitapp',
        entitlements: {
          'com.apple.security.application-groups': ['group.com.xd.cindy'],
          'com.apple.developer.healthkit': true,
        },
      },
      {
        targetName: 'CindyWatchWidgets',
        bundleIdentifier: 'com.xd.cindy.watchkitapp.widgets',
        entitlements: { 'com.apple.security.application-groups': ['group.com.xd.cindy'] },
      },
    ]);
  });

  it('embeds the complication extension in the watch app instead of the iPhone app', () => {
    const xcode = require('xcode');
    const withWatch = require(resolve(process.cwd(), 'plugins/with-watch-voice.js'));
    const project = xcode.project('unused.pbxproj');
    project.hash = { project: { rootObject: 'ROOT', objects: {
      PBXProject: { ROOT: { isa: 'PBXProject', targets: [{ value: 'APP', comment: 'App' }], mainGroup: 'GROUP', attributes: {} } },
      PBXNativeTarget: { APP: { isa: 'PBXNativeTarget', name: 'App', buildPhases: [], dependencies: [], buildConfigurationList: 'CONFIG' } },
      PBXGroup: { GROUP: { isa: 'PBXGroup', children: [], sourceTree: '"<group>"' } },
      PBXFileReference: {}, PBXBuildFile: {},
      XCConfigurationList: { CONFIG: { buildConfigurations: [{ value: 'DEBUG', comment: 'Debug' }] } },
      XCBuildConfiguration: { DEBUG: { isa: 'XCBuildConfiguration', name: 'Debug', buildSettings: {} } },
    } } };
    const root = mkdtempSync(join(tmpdir(), 'cindy-watch-plugin-'));
    try {
      const config = { version: '1.0.0', ios: { bundleIdentifier: 'com.xd.cindy', buildNumber: '1' } };
      withWatch.configureWatchProject(project, config, root, process.cwd());
      withWatch.configureWatchProject(project, config, root, process.cwd());
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    const { objects } = project.hash.project;
    const targetId = (name: string) => Object.keys(objects.PBXNativeTarget)
      .find((key) => !key.endsWith('_comment') && objects.PBXNativeTarget[key].name.replaceAll('"', '') === name)!;
    const dependencies = (id: string) => objects.PBXNativeTarget[id].dependencies
      .map((entry: { value: string }) => objects.PBXTargetDependency[entry.value].target);
    const embedded = (id: string) => objects.PBXNativeTarget[id].buildPhases
      .flatMap((entry: { value: string }) => objects.PBXCopyFilesBuildPhase?.[entry.value]?.files ?? [])
      .map((file: { comment: string }) => file.comment);
    const watch = targetId('CindyWatch');
    const widgets = targetId('CindyWatchWidgets');

    expect(objects.PBXNativeTarget[watch].productType).toBe('"com.apple.product-type.application"');
    expect(objects.PBXNativeTarget[widgets].productType).toBe('"com.apple.product-type.app-extension"');
    expect(dependencies('APP')).toEqual([watch]);
    expect(dependencies(watch)).toEqual([widgets]);
    expect(embedded(watch).join()).toContain('CindyWatchWidgets.appex');
    expect(embedded('APP').join()).not.toContain('CindyWatchWidgets');
  });

  it('validates V2 commands/events, pauses with one-tap Resume on non-resumable audio interruption, clamps Digital Crown volume, and guards approvals', () => {
    const parsedApproval = parsePhoneToWatchEvent({
      type: 'approval_update',
      approvals: [
        {
          requestId: 'req-danger',
          sessionId: 'sess-1',
          deviceId: 'mac-1',
          sessionTitle: 'Deploy',
          toolName: 'Bash',
          title: 'Run shell',
          detail: 'rm -rf /tmp/x',
          riskSummary: 'Destructive command',
          canAlwaysAllow: true,
          createdAtMs: 1_700_000_000_000,
        },
      ],
    });
    expect(parsedApproval?.type).toBe('approval_update');
    if (parsedApproval?.type === 'approval_update') {
      expect(parsedApproval.approvals[0]?.canAlwaysAllow).toBe(false);
    }

    expect(
      parseWatchToPhoneCommand({
        type: 'set_voice_settings',
        selection: {
          providerId: 'xd',
          modelId: 'cindy/realtime',
          voice: 'marin',
          protocol: 'openai-realtime',
          speed: 3.0,
        },
      }),
    ).toBeNull();

    const parsedSettings = parsePhoneToWatchEvent({
      type: 'voice_settings',
      settings: {
        companionId: 'cindy',
        deviceId: 'mac-1',
        models: [
          {
            id: 'gemini/live',
            name: 'Gemini Live',
            providerId: 'xd',
            providerName: 'Cindy AI',
            protocol: 'gemini-live',
            voices: [{ id: 'puck', name: 'Puck' }],
          },
        ],
        selection: {
          providerId: 'xd',
          modelId: 'gemini/live',
          voice: 'puck',
          protocol: 'gemini-live',
        },
        resolvedDefault: null,
      },
    });
    expect(parsedSettings?.type).toBe('voice_settings');
    if (parsedSettings?.type === 'voice_settings') {
      expect(parsedSettings.settings.models.map((model) => model.protocol)).toEqual(['gemini-live']);
      expect(parsedSettings.settings.selection?.protocol).toBe('gemini-live');
    }

    const machine = new WatchVoiceSessionMachine({
      phoneProximity: 'nearby_reachable',
      phoneAccountReady: true,
    });
    machine.dispatch({ type: 'user_start_call', audioMode: 'watch_audio' });
    machine.dispatch({
      type: 'phone_event',
      event: {
        type: 'call_state',
        call: {
          callId: 'call-v2-1',
          phase: 'listening',
          audioMode: 'watch_audio',
          companionId: 'cindy',
          companionName: 'Cindy',
          muted: false,
          level: 0,
          playbackGeneration: 1,
          inputGeneration: 0,
          reconnecting: null,
          exitCountdownSeconds: null,
          speakerFiltered: false,
          error: null,
        },
      },
    });

    const vol = machine.dispatch({ type: 'user_set_volume', volume: 0.45 });
    expect(vol.state.outputVolume).toBe(0.45);
    expect(vol.effects).toContainEqual({ type: 'set_output_volume', volume: 0.45 });

    machine.dispatch({ type: 'audio_interrupted_began' });
    const paused = machine.dispatch({ type: 'audio_interrupted_ended', shouldResume: false });
    expect(paused.state.phase).toBe('paused');
    expect(paused.state.canResumeAfterInterruption).toBe(true);
    expect(paused.effects).toContainEqual({
      type: 'send_command',
      command: { type: 'end_call', callId: 'call-v2-1', reason: 'audio_interrupted' },
    });

    const resumed = machine.dispatch({ type: 'user_resume_call' });
    expect(resumed.state.phase).toBe('connecting');
    expect(resumed.effects).toContainEqual(
      expect.objectContaining({
        type: 'send_command',
        command: expect.objectContaining({ type: 'resume_call', audioMode: 'watch_audio' }),
      }),
    );

    if (parsedApproval) {
      machine.dispatch({ type: 'phone_event', event: parsedApproval });
    }
    const refusedAllow = machine.dispatch({
      type: 'user_resolve_approval',
      deviceId: 'mac-1',
      sessionId: 'sess-1',
      requestId: 'req-danger',
      decision: 'always_allow',
    });
    expect(refusedAllow.effects).toEqual([]);
    const firstResolve = machine.dispatch({
      type: 'user_resolve_approval',
      deviceId: 'mac-1',
      sessionId: 'sess-1',
      requestId: 'req-danger',
      decision: 'deny',
    });
    expect(firstResolve.effects).toContainEqual({
      type: 'send_command',
      command: {
        type: 'resolve_approval',
        deviceId: 'mac-1',
        sessionId: 'sess-1',
        requestId: 'req-danger',
        decision: 'deny',
      },
    });
    const dupResolve = machine.dispatch({
      type: 'user_resolve_approval',
      deviceId: 'mac-1',
      sessionId: 'sess-1',
      requestId: 'req-danger',
      decision: 'deny',
    });
    expect(dupResolve.effects).toEqual([]);
  });

  it('connects standalone Watch directly over Device-Link v1 WebSocket for sessions, approvals, and voice settings', async () => {
    const {
      WatchStandaloneAuthManager,
      WatchStandaloneRelayClient,
    } = await import('@/watch-voice/standaloneRelay');

    const now = 1_700_000_000_000;
    const auth = new WatchStandaloneAuthManager(undefined, () => now);
    auth.store({
      version: 1,
      accountId: 'user-1',
      realm: 'global',
      relayWsUrl: 'wss://relay.example.com/api/device-link/ws',
      authScheme: 'Bearer',
      accessToken: 'watch-short-token',
      issuedAtMs: now,
      expiresAtMs: now + 30 * 60_000,
      primaryDeviceId: 'mac-1',
      knownHosts: [{ deviceId: 'mac-1', name: 'Studio Mac', online: true }],
      companions: [],
    });

    const receivedInvokes: Array<{ channel: string; args: unknown[] }> = [];
    let authHeaderSeen = '';
    const client = new WatchStandaloneRelayClient(auth, (_url, headers) => {
      authHeaderSeen = headers.Authorization ?? '';
      let onOpenCb: (() => void) | null = null;
      let onMsgCb: ((data: string) => void) | null = null;
      let onCloseCb: ((code: number, reason: string) => void) | null = null;
      const emit = (obj: unknown) => {
        queueMicrotask(() => onMsgCb?.(JSON.stringify(obj)));
      };
      return {
        onOpen(fn) {
          onOpenCb = fn;
          queueMicrotask(() => onOpenCb?.());
        },
        onMessage(fn) {
          onMsgCb = fn;
        },
        onClose(fn) {
          onCloseCb = fn;
        },
        onError() {},
        close(code = 1000, reason = '') {
          onCloseCb?.(code, reason);
        },
        send(raw) {
          const env = JSON.parse(raw) as { kind: string; id?: string; dst?: string; payload?: any };
          if (env.kind === 'hello') {
            emit({
              v: 1,
              kind: 'hello-ack',
              payload: { serverProtocolVersion: 1, deviceId: 'watch-1', userId: 'user-1' },
            });
          } else if (env.kind === 'link-open') {
            emit({
              v: 1,
              kind: 'link-accept',
              id: env.id,
              src: env.dst,
              payload: { appVersion: '1.0.0', allowlistHash: 'h' },
            });
          } else if (env.kind === 'invoke') {
            receivedInvokes.push({ channel: env.payload.channel, args: env.payload.args });
            if (env.payload.channel === 'local-db:sessions:list') {
              emit({
                v: 1,
                kind: 'invoke-result',
                id: env.id,
                src: env.dst,
                payload: {
                  ok: true,
                  result: [{ id: 'sess-standalone-1', title: 'CI Fix', preview: 'Running tests', status: 'active' }],
                },
              });
            } else if (env.payload.channel === 'maker:list-active') {
              emit({
                v: 1, kind: 'invoke-result', id: env.id, src: env.dst,
                payload: { ok: true, result: { format: 'active-sessions-v2', sessions: [] } },
              });
            } else if (env.payload.channel === 'maker:get-pending-interactions') {
              emit({
                v: 1,
                kind: 'invoke-result',
                id: env.id,
                src: env.dst,
                payload: {
                  ok: true,
                  result: [
                    {
                      request: {
                        kind: 'permission',
                        requestId: 'req-standalone-1',
                        toolName: 'Read',
                        input: { file_path: '/work/report.md' },
                      },
                    },
                  ],
                },
              });
            } else if (env.payload.channel === 'maker:resolve-interaction') {
              emit({ v: 1, kind: 'invoke-result', id: env.id, src: env.dst, payload: { ok: true, result: { accepted: true } } });
            } else if (env.payload.channel === 'device-link:voice:call') {
              emit({
                v: 1,
                kind: 'invoke-result',
                id: env.id,
                src: env.dst,
                payload: {
                  ok: true,
                  result: {
                    models: [
                      {
                        id: 'cindy/realtime',
                        name: 'Cindy Realtime',
                        providerId: 'xd',
                        providerName: 'Cindy AI',
                        protocol: 'openai-realtime',
                        systemVoices: [{ id: 'marin', name: 'Marin' }],
                      },
                    ],
                    selection: null,
                    resolvedDefault: {
                      providerId: 'xd',
                      modelId: 'cindy/realtime',
                      voice: 'marin',
                      protocol: 'openai-realtime',
                    },
                  },
                },
              });
            }
          }
        },
      };
    });

    expect(await client.connect()).toBe(true);
    expect(authHeaderSeen).toBe('Bearer watch-short-token');
    const sessions = await client.listSessions('mac-1');
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.id).toBe('sess-standalone-1');

    expect(await client.resolveApproval('mac-1', 'sess-standalone-1', 'req-standalone-1', 'always_allow')).toBe('failed');
    const { projectWatchApprovalItem } = await import('@/watch-voice/projections');
    const item = projectWatchApprovalItem({
      request: { kind: 'permission', requestId: 'req-standalone-1', toolName: 'Read', input: { file_path: '/work/report.md' } },
    }, { deviceId: 'mac-1', sessionId: 'sess-standalone-1', sessionTitle: 'CI Fix' })!;
    const outcome = await client.resolveApproval('mac-1', 'sess-standalone-1', 'req-standalone-1', 'allow_once', item);
    expect(outcome).toBe('resolved');
    const resolveCall = receivedInvokes.find((c) => c.channel === 'maker:resolve-interaction');
    expect(resolveCall?.args[1]).toEqual({
      kind: 'permission',
      behavior: 'allow',
    });

    const settings = await client.getVoiceSettings('mac-1', 'cindy', 'cindy-default');
    expect(settings.models[0]?.id).toBe('cindy/realtime');

    client.disconnect();
    auth.revoke('user-1');
    expect(await client.connect()).toBe(false);
  });
});

const LEGACY_BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function legacyEncodeBytesToBase64(bytes: Uint8Array): string {
  const table = LEGACY_BASE64_ALPHABET;
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    const triple = (a << 16) | (b << 8) | c;
    out += table[(triple >> 18) & 63];
    out += table[(triple >> 12) & 63];
    out += i + 1 < bytes.length ? table[(triple >> 6) & 63] : '=';
    out += i + 2 < bytes.length ? table[triple & 63] : '=';
  }
  return out;
}

function legacyDecodeBase64ToBytes(base64: string): Uint8Array {
  const alphabet = LEGACY_BASE64_ALPHABET;
  const clean = base64.replace(/[\r\n\s]+/g, '').replace(/=+$/, '');
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let buffer = 0;
  let bits = 0;
  let offset = 0;
  for (let i = 0; i < clean.length; i += 1) {
    const value = alphabet.indexOf(clean[i]!);
    if (value < 0) continue;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[offset++] = (buffer >> bits) & 0xff;
    }
  }
  return offset === out.length ? out : out.subarray(0, offset);
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && Buffer.from(a).equals(Buffer.from(b));
}

function makePseudoRandomBytes(length: number, seed: number): Uint8Array {
  const bytes = new Uint8Array(length);
  let state = seed >>> 0;
  for (let i = 0; i < length; i += 1) {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    bytes[i] = (state >>> 16) & 0xff;
  }
  return bytes;
}

function wrapBase64WithLineBreaks(base64: string, every: number): string {
  let out = '';
  for (let i = 0; i < base64.length; i += every) {
    out += base64.slice(i, i + every) + '\n';
  }
  return out;
}

describe('Watch voice base64 codec fast path and legacy equivalence', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('matches the verbatim legacy oracle on RFC 4648 vectors, padding, unpadded, whitespace, and invalid-character inputs', () => {
    const vectors: Array<[string, string]> = [
      ['', ''],
      ['f', 'Zg=='],
      ['fo', 'Zm8='],
      ['foo', 'Zm9v'],
      ['foob', 'Zm9vYg=='],
      ['fooba', 'Zm9vYmE='],
      ['foobar', 'Zm9vYmFy'],
    ];
    for (const [text, expected] of vectors) {
      const bytes = new TextEncoder().encode(text);
      expect(encodeBytesToBase64(bytes)).toBe(expected);
      expect(encodeBytesToBase64(bytes)).toBe(legacyEncodeBytesToBase64(bytes));
      expect(bytesEqual(decodeBase64ToBytes(expected), bytes)).toBe(true);
      expect(bytesEqual(decodeBase64ToBytes(expected), legacyDecodeBase64ToBytes(expected))).toBe(true);
    }
    expect(bytesEqual(decodeBase64ToBytes('Zm9vYg'), legacyDecodeBase64ToBytes('Zm9vYg'))).toBe(true);
    expect(bytesEqual(decodeBase64ToBytes('Zm9vYg'), new TextEncoder().encode('foob'))).toBe(true);
    const wrapped = wrapBase64WithLineBreaks('Zm9vYmFy', 4);
    expect(bytesEqual(decodeBase64ToBytes(wrapped), legacyDecodeBase64ToBytes(wrapped))).toBe(true);
    expect(bytesEqual(decodeBase64ToBytes(wrapped), new TextEncoder().encode('foobar'))).toBe(true);
    expect(bytesEqual(decodeBase64ToBytes('Zm!9v'), legacyDecodeBase64ToBytes('Zm!9v'))).toBe(true);
    expect(bytesEqual(decodeBase64ToBytes('AB==CD'), legacyDecodeBase64ToBytes('AB==CD'))).toBe(true);
  });

  it('round-trips every byte value 0-255 through encode then decode identical to the legacy oracle', () => {
    for (let value = 0; value <= 255; value += 1) {
      const bytes = new Uint8Array([value]);
      const encoded = encodeBytesToBase64(bytes);
      expect(encoded).toBe(legacyEncodeBytesToBase64(bytes));
      const decoded = decodeBase64ToBytes(encoded);
      expect(decoded.length).toBe(1);
      expect(decoded[0]).toBe(value);
    }
    const all = new Uint8Array(256);
    for (let i = 0; i < 256; i += 1) all[i] = i;
    expect(encodeBytesToBase64(all)).toBe(legacyEncodeBytesToBase64(all));
    expect(bytesEqual(decodeBase64ToBytes(encodeBytesToBase64(all)), all)).toBe(true);
  });

  it('decodes and encodes canonical payloads through the atob and btoa fast path', () => {
    const atobSpy = vi.spyOn(globalThis, 'atob');
    const btoaSpy = vi.spyOn(globalThis, 'btoa');
    const bytes = makePseudoRandomBytes(4_096, 7);
    const encoded = encodeBytesToBase64(bytes);
    expect(btoaSpy).toHaveBeenCalled();
    expect(encoded).toBe(legacyEncodeBytesToBase64(bytes));
    const decoded = decodeBase64ToBytes(encoded);
    expect(atobSpy).toHaveBeenCalled();
    expect(bytesEqual(decoded, bytes)).toBe(true);
  });

  it('round-trips buffers above the 64 KB chunk boundary and whitespace-wrapped chunks identical to the legacy oracle', () => {
    for (const length of [65_536, 65_537, 70_003]) {
      const bytes = makePseudoRandomBytes(length, length);
      const encoded = encodeBytesToBase64(bytes);
      expect(encoded).toBe(legacyEncodeBytesToBase64(bytes));
      expect(bytesEqual(decodeBase64ToBytes(encoded), bytes)).toBe(true);
    }
    const chunk = makePseudoRandomBytes(32_768, 99);
    const wrapped = wrapBase64WithLineBreaks(legacyEncodeBytesToBase64(chunk), 76);
    expect(bytesEqual(decodeBase64ToBytes(wrapped), chunk)).toBe(true);
    expect(bytesEqual(decodeBase64ToBytes(wrapped), legacyDecodeBase64ToBytes(wrapped))).toBe(true);
  });
});
