import type { LiziMcpLogger } from '../../types.js';
import type { NpmInstaller } from '../installer/npm-installer.js';
import { LspServerProcess } from '../server/lsp-server-process.js';
import type { LanguageServerLauncher } from './base.js';

export class TypescriptLauncher implements LanguageServerLauncher {
  readonly language = 'typescript';

  constructor(private readonly logger: LiziMcpLogger) {}

  async launch(workdir: string, installer: NpmInstaller): Promise<LspServerProcess> {
    const cliPath = await installer.ensureTypescriptLanguageServer(workdir);
    const env = {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
    };
    const proc = new LspServerProcess({
      command: process.execPath,
      args: [cliPath, '--stdio'],
      cwd: workdir,
      env,
      logger: this.logger,
    });
    proc.spawn();
    return proc;
  }
}
