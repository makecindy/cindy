import { requireOptionalNativeModule, type EventSubscription } from 'expo-modules-core';
import type { AsrEvent, AsrProvider, AudioTrace } from '@cindy/voice-input-core';

type NativePcmTranscriptEvent = {
  sessionId: string;
  settled: string;
  pending: string;
  text: string;
  isFinal: boolean;
};

type NativePcmErrorEvent = {
  sessionId: string;
  reason: string;
};

export type NativeHoldToTalkModule = {
  supported?: boolean;
  pcmSpeechSupported?: boolean;
  externalOverlaySupported?: boolean;
  availability(locale: string): Promise<string>;
  showComposerKeyboard?(tag: number): Promise<boolean>;
  prepareAssets?(locale: string): Promise<boolean>;
  startPcmTranscription?(
    sessionId: string,
    locale: string,
    sampleRate: number,
    allowDownload: boolean,
  ): Promise<boolean>;
  appendPcm16?(sessionId: string, base64Pcm16: string): void;
  finishPcmTranscription?(sessionId: string, timeoutMs: number): Promise<string>;
  cancelPcmTranscription?(sessionId: string): void;
  updateExternalOverlay?(settled: string, pending: string, level: number, phase: string): void;
  dismissExternalOverlay?(): void;
  addListener?(
    eventName: 'onPcmTranscript',
    listener: (event: NativePcmTranscriptEvent) => void,
  ): EventSubscription;
  addListener?(
    eventName: 'onPcmError',
    listener: (event: NativePcmErrorEvent) => void,
  ): EventSubscription;
};

let cachedNativeModule: NativeHoldToTalkModule | null | undefined;
const availabilityCache = new Map<string, 'ready' | 'needsDownload' | 'unsupported'>();
const assetWarmupRequested = new Set<string>();
let nextPcmSessionId = 0;

function getNativeHoldToTalkModule(): NativeHoldToTalkModule | null {
  if (cachedNativeModule !== undefined) return cachedNativeModule;
  try {
    cachedNativeModule = requireOptionalNativeModule<NativeHoldToTalkModule>('CindyHoldToTalk') ?? null;
  } catch {
    cachedNativeModule = null;
  }
  return cachedNativeModule;
}

export function showVoiceEditKeyboard(tag: unknown): void {
  if (typeof tag !== 'number' || !Number.isSafeInteger(tag) || tag <= 0) return;
  void getNativeHoldToTalkModule()?.showComposerKeyboard?.(tag).catch(() => false);
}

export function isNativeOnDevicePcmSpeechSupported(): boolean {
  const mod = getNativeHoldToTalkModule();
  return Boolean(
    mod
    && mod.pcmSpeechSupported === true
    && typeof mod.startPcmTranscription === 'function'
    && typeof mod.appendPcm16 === 'function'
    && typeof mod.finishPcmTranscription === 'function'
    && typeof mod.cancelPcmTranscription === 'function'
    && typeof mod.addListener === 'function',
  );
}

export function isNativeExternalHoldToTalkOverlaySupported(): boolean {
  const mod = getNativeHoldToTalkModule();
  return Boolean(
    mod
    && mod.externalOverlaySupported === true
    && typeof mod.updateExternalOverlay === 'function'
    && typeof mod.dismissExternalOverlay === 'function',
  );
}

export async function checkOnDeviceSpeechAvailability(
  locale: string,
): Promise<'ready' | 'needsDownload' | 'unsupported'> {
  const normalized = locale.trim() || 'en-US';
  const cached = availabilityCache.get(normalized);
  if (cached === 'ready' || cached === 'unsupported') return cached;
  const mod = getNativeHoldToTalkModule();
  if (!mod || typeof mod.availability !== 'function') return 'unsupported';
  try {
    const raw = await mod.availability(normalized);
    const result = raw === 'ready' || raw === 'needsDownload' ? raw : 'unsupported';
    availabilityCache.set(normalized, result);
    return result;
  } catch {
    return 'unsupported';
  }
}

export function warmOnDeviceSpeechAssets(locale: string): void {
  const normalized = locale.trim();
  if (!normalized || assetWarmupRequested.has(normalized)) return;
  const mod = getNativeHoldToTalkModule();
  if (!mod || mod.pcmSpeechSupported !== true || typeof mod.prepareAssets !== 'function') return;
  assetWarmupRequested.add(normalized);
  void checkOnDeviceSpeechAvailability(normalized).then((status) => {
    if (status !== 'needsDownload') return;
    return mod.prepareAssets?.(normalized).then((installed) => {
      if (installed) {
        availabilityCache.set(normalized, 'ready');
      } else {
        assetWarmupRequested.delete(normalized);
      }
    });
  }).catch(() => {
    assetWarmupRequested.delete(normalized);
  });
}

export function updateNativeHoldToTalkOverlay(input: {
  settled: string;
  pending: string;
  level: number;
  phase: 'preparing' | 'listening' | 'finishing';
}): void {
  const mod = getNativeHoldToTalkModule();
  if (!mod || typeof mod.updateExternalOverlay !== 'function') return;
  mod.updateExternalOverlay(
    input.settled,
    input.pending,
    Number.isFinite(input.level) ? Math.max(0, Math.min(1, input.level)) : 0,
    input.phase,
  );
}

export function dismissNativeHoldToTalkOverlay(): void {
  const mod = getNativeHoldToTalkModule();
  if (!mod || typeof mod.dismissExternalOverlay !== 'function') return;
  mod.dismissExternalOverlay();
}

export function createMobileOnDeviceAsrProvider(options: {
  locale: string;
  sampleRate?: number;
  allowDownload?: boolean;
  finishTimeoutMs?: number;
}): AsrProvider | null {
  if (!isNativeOnDevicePcmSpeechSupported()) return null;
  const mod = getNativeHoldToTalkModule();
  if (!mod) return null;
  return new MobileOnDeviceAsrProvider(mod, options);
}

class MobileOnDeviceAsrProvider implements AsrProvider {
  private readonly mod: NativeHoldToTalkModule;
  private readonly locale: string;
  private readonly sampleRate: number;
  private readonly allowDownload: boolean;
  private readonly finishTimeoutMs: number;
  private readonly listeners: Array<(event: AsrEvent) => void> = [];
  private subscriptions: EventSubscription[] = [];
  private sessionId: string | null = null;
  private active = false;
  private stopped = false;
  private lastEmittedStable = '';

  constructor(
    mod: NativeHoldToTalkModule,
    options: {
      locale: string;
      sampleRate?: number;
      allowDownload?: boolean;
      finishTimeoutMs?: number;
    },
  ) {
    this.mod = mod;
    this.locale = options.locale.trim() || 'en-US';
    this.sampleRate = options.sampleRate ?? 16_000;
    this.allowDownload = options.allowDownload ?? false;
    this.finishTimeoutMs = options.finishTimeoutMs ?? 1_200;
  }

  onEvent(callback: (event: AsrEvent) => void): void {
    this.listeners.push(callback);
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.active = false;
    this.lastEmittedStable = '';
    this.cleanupSubscriptions();
    const id = `pcm-${++nextPcmSessionId}-${Date.now()}`;
    this.sessionId = id;

    const addListener = this.mod.addListener?.bind(this.mod);
    if (addListener) {
      this.subscriptions.push(
        addListener('onPcmTranscript', (event: NativePcmTranscriptEvent) => {
          if (!this.active || this.stopped || event.sessionId !== this.sessionId) return;
          const text = typeof event.text === 'string' ? event.text : '';
          if (!text.trim() && !event.isFinal) return;
          if (event.isFinal) {
            const trimmed = text.trim();
            if (!trimmed || trimmed === this.lastEmittedStable) return;
            this.lastEmittedStable = trimmed;
          }
          this.emit({
            type: event.isFinal ? 'stable' : 'partial',
            text,
            at: Date.now(),
          });
        }),
        addListener('onPcmError', (event: NativePcmErrorEvent) => {
          if (!this.active || this.stopped || event.sessionId !== this.sessionId) return;
          if (event.reason === 'unsupported') {
            availabilityCache.set(this.locale, 'unsupported');
          }
          this.emit({
            type: 'error',
            message: event.reason || 'recognition',
            at: Date.now(),
          });
        }),
      );
    }

    let started: boolean | undefined;
    try {
      started = await this.mod.startPcmTranscription?.(
        id,
        this.locale,
        this.sampleRate,
        this.allowDownload,
      );
    } catch (error) {
      this.cleanupSubscriptions();
      if (this.sessionId === id) {
        this.sessionId = null;
      }
      throw error;
    }
    if (this.stopped || this.sessionId !== id) {
      this.mod.cancelPcmTranscription?.(id);
      this.cleanupSubscriptions();
      return;
    }
    if (!started) {
      this.cleanupSubscriptions();
      this.sessionId = null;
      warmOnDeviceSpeechAssets(this.locale);
      throw new Error('On-device speech recognition is not ready for this locale.');
    }
    this.active = true;
    this.emit({ type: 'connected', at: Date.now() });
  }

  appendAudio(chunk: ArrayBuffer, _trace?: AudioTrace): void {
    if (!this.active || this.stopped || !this.sessionId || chunk.byteLength === 0) return;
    this.mod.appendPcm16?.(this.sessionId, encodeArrayBufferToBase64(chunk));
  }

  async flushAudio(): Promise<void> {
    if (!this.active || this.stopped || !this.sessionId) return;
    const id = this.sessionId;
    const finalText = await this.mod.finishPcmTranscription?.(id, this.finishTimeoutMs) ?? '';
    if (this.stopped || this.sessionId !== id) return;
    const trimmed = finalText.trim();
    if (trimmed && trimmed !== this.lastEmittedStable) {
      this.lastEmittedStable = trimmed;
      this.emit({ type: 'stable', text: finalText, at: Date.now() });
    }
    this.active = false;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.active = false;
    const id = this.sessionId;
    this.sessionId = null;
    this.cleanupSubscriptions();
    if (id) {
      this.mod.cancelPcmTranscription?.(id);
    }
  }

  private emit(event: AsrEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  private cleanupSubscriptions(): void {
    for (const sub of this.subscriptions.splice(0)) {
      sub.remove();
    }
  }
}

export function encodeArrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let output = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const b0 = bytes[index] ?? 0;
    const b1 = bytes[index + 1] ?? 0;
    const b2 = bytes[index + 2] ?? 0;
    const triplet = (b0 << 16) | (b1 << 8) | b2;
    output += alphabet[(triplet >> 18) & 0x3f];
    output += alphabet[(triplet >> 12) & 0x3f];
    output += index + 1 < bytes.length ? alphabet[(triplet >> 6) & 0x3f] : '=';
    output += index + 2 < bytes.length ? alphabet[triplet & 0x3f] : '=';
  }
  return output;
}

export const __testing = {
  resetNativeModule: (override?: NativeHoldToTalkModule | null) => {
    cachedNativeModule = override;
    availabilityCache.clear();
    assetWarmupRequested.clear();
  },
  encodeArrayBufferToBase64,
};
