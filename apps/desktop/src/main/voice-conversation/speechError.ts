export class SpeechError extends Error {
  constructor(
    readonly code:
      | 'unavailable'
      | 'request'
      | 'format'
      | 'cancelled'
      | 'timeout'
      | 'quota'
      | 'realtime_guide_outdated'
      | 'realtime_guide_reconnect',
  ) {
    super(code);
  }
}
