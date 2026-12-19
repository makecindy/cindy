import { fileURLToPath } from 'node:url';
import { configurePreRunPosixLauncher, configurePreRunWindowsJobAddon } from '../../../scheduler-host/process-scope-paths.js';

const native = new URL('../../../../../native/', import.meta.url);
configurePreRunPosixLauncher(fileURLToPath(new URL(`posix-scope-launcher/dist/${process.platform}-${process.arch}/cindy-posix-scope-launcher`, native)));
configurePreRunWindowsJobAddon(fileURLToPath(new URL(`windows-process-job/dist/${process.arch}/cindy-windows-process-job.node`, native)));
