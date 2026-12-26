import { HostSettingsError } from '../host-settings/operations.js';

export class ShortcutReservationError extends HostSettingsError {
  constructor() { super('APP_SHORTCUT_UNAVAILABLE'); }
}
