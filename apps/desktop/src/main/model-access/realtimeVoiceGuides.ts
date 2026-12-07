import { z } from 'zod';
import { MODEL_ACCESS_INVOCATION_GUIDE_PATH } from '../../shared/mediaInvocation.js';
import type { RealtimeVoiceGuide } from '../../shared/realtimeVoice.js';
import { normalizeSpeechVoiceId } from '../../shared/voiceConversation.js';

const label = z.string().max(128).refine(value => !!value.trim());
const support = z.object({ supported: z.boolean() });
const guideResponse = z.object({
  modelId: z.string(),
  guide: z.object({
    schemaVersion: z.literal(1),
    kind: z.literal('realtime_voice'),
    revision: z.string().max(128).optional(),
    realtimeVoice: z.object({
      voices: z.array(z.object({
        id: label.refine(value => normalizeSpeechVoiceId(value) === value),
        name: label,
        language: label.optional(),
        gender: label.optional(),
      })).min(1).max(1024),
      defaultVoiceId: label,
      speed: z.object({ min: z.number().positive(), max: z.number(), default: z.number() })
        .refine(speed => speed.min <= speed.default && speed.default <= speed.max).optional(),
      tools: support,
      inputTranscription: support,
    }).refine(({ voices, defaultVoiceId }) =>
      new Set(voices.map(voice => voice.id)).size === voices.length &&
      voices.some(voice => voice.id === defaultVoiceId)),
  }),
});

type Scope = { owner: string; catalog: object };

/** One account/catalog generation. Nothing from a retired flight may enter the next one. */
export function createRealtimeVoiceGuides(
  scope: () => Scope | undefined,
  fetch: (path: string, signal: AbortSignal) => Promise<unknown>,
) {
  type Entry = { pending: boolean; flight: Promise<RealtimeVoiceGuide | undefined>; value?: RealtimeVoiceGuide };
  let current: (Scope & { entries: Map<string, Entry>; controller: AbortController }) | undefined;
  function synced() {
    const next = scope();
    if (current?.owner !== next?.owner || current?.catalog !== next?.catalog) {
      current?.controller.abort();
      current = next && { ...next, entries: new Map(), controller: new AbortController() };
    }
    return current;
  }
  return {
    peek: (modelId: string) => synced()?.entries.get(modelId)?.value,
    load(modelId: string, force = false): Promise<RealtimeVoiceGuide | undefined> {
      const active = synced();
      if (!active) return Promise.resolve(undefined);
      const existing = active.entries.get(modelId);
      if (existing && (!force || existing.pending)) return existing.flight;
      const path = `${MODEL_ACCESS_INVOCATION_GUIDE_PATH}?${new URLSearchParams({ modelId })}`;
      const flight = Promise.resolve().then(async () => {
        try {
          if (synced() !== active) return;
          const payload = await fetch(path, active.controller.signal);
          if (synced() !== active) return;
          const parsed = guideResponse.safeParse(payload);
          if (parsed.success && parsed.data.modelId === modelId) {
            const value = parsed.data.guide.realtimeVoice;
            active.entries.get(modelId)!.value = value;
            return value;
          }
        } catch {
          // Unavailable or unsupported guide: keep the model and use service defaults.
        }
      });
      const entry: Entry = { pending: true, flight };
      active.entries.set(modelId, entry);
      void flight.finally(() => { entry.pending = false; });
      return flight;
    },
  };
}
