export class ModelSwitchFailure extends Error {
  constructor(message: string, readonly detail?: string) {
    super(message);
  }
}
