import type { VoiceTimelineEvent } from './types';

export type VoiceTimelineSink = (event: VoiceTimelineEvent) => void;

export class VoiceTimelineLogger {
  private events: VoiceTimelineEvent[] = [];
  private readonly sink?: VoiceTimelineSink;

  constructor(sink?: VoiceTimelineSink) {
    this.sink = sink;
  }

  record(event: VoiceTimelineEvent): void {
    this.events.push(event);
    this.sink?.(event);
  }

  all(): VoiceTimelineEvent[] {
    return [...this.events];
  }

  clear(): void {
    this.events = [];
  }

  exportJson(): string {
    return JSON.stringify(this.events, null, 2);
  }

  eventsForRun(runId: string): VoiceTimelineEvent[] {
    return this.events.filter((event) => event.runId === runId);
  }
}
