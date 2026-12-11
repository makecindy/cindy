export class ScheduledModelSelectionBusyError extends Error {}

export class BotRouteWaitingForIdleError extends ScheduledModelSelectionBusyError {
  constructor(readonly isIdle: () => boolean) {
    super('Saved companion route is still pending');
  }
}
