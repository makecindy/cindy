import { addBotImConnection, assertBotImConnectionAddable, findBotImConnectionByIdentity } from '../im/shared/botImConnectionRuntime.js';
import * as core from './imBotConnectionsCore.js';

export type { ImportedImBotTarget } from './imBotConnectionsCore.js';

type Credential = { format: string; value: unknown };

const ports: core.ImportedImBotPorts = {
  find: (channel, identity) => findBotImConnectionByIdentity(channel, identity),
  assertAddable: input => assertBotImConnectionAddable(input),
  add: (input, options) => addBotImConnection(input, options),
};

export const importedImBotTarget = (botId: string, credential: Credential) => core.importedImBotTarget(ports, botId, credential);
export const connectImportedImBot = (botId: string, credential: Credential) => core.connectImportedImBot(ports, botId, credential);
