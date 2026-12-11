import { SpeechSynthesisSession } from './speech.js';
import { SpeechError } from './speechError.js';
import type { SpeechAudioResult } from '../../shared/voiceConversation.js';

export class SpeechSynthesisQueue {
  private sessions = new Map<string, SpeechSynthesisSession>();

  constructor(private readonly create: () => SpeechSynthesisSession) {}

  async start(
    input: Parameters<SpeechSynthesisSession['start']>[0],
  ): Promise<SpeechAudioResult> {
    if (this.sessions.has(input.requestId) || this.sessions.size >= 2)
      throw new SpeechError('request');
    const session = this.create();
    this.sessions.set(input.requestId, session);
    try {
      const result = await session.start(input);
      if ('format' in result && this.sessions.get(input.requestId) === session) {
        this.sessions.delete(input.requestId);
        session.cancel();
      }
      return result;
    } catch (error) {
      if (this.sessions.get(input.requestId) === session) this.sessions.delete(input.requestId);
      session.cancel();
      throw error;
    }
  }

  async read(requestId: string): Promise<{ pcm: ArrayBuffer; done: boolean }> {
    const session = this.sessions.get(requestId);
    if (!session) throw new SpeechError('cancelled');
    try {
      const chunk = await session.read(requestId);
      if (chunk.done && this.sessions.get(requestId) === session) this.sessions.delete(requestId);
      return chunk;
    } catch (error) {
      if (this.sessions.get(requestId) === session) this.cancel();
      throw error;
    }
  }

  cancel(): void {
    for (const session of this.sessions.values()) session.cancel();
    this.sessions.clear();
  }
}
