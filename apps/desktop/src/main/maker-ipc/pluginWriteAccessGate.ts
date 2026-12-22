import { PluginWriteAccessGate as RecoveryGate } from './pluginWriteRecoveryCore.js';
import { desktopTaskWriter } from './pluginTaskWriterCore.js';

export class PluginWriteAccessGate extends RecoveryGate {
  constructor(readonly writer = desktopTaskWriter) {
    super();
  }
}
