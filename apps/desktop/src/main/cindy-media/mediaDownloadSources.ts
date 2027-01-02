import { getUserDataDir } from '../userDataPath.js';
import { createMediaDownloadSourcesStore } from './mediaDownloadSourcesCore.js';

export const mediaDownloadSources = createMediaDownloadSourcesStore({ getUserDataDir });
