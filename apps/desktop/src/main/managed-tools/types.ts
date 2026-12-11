import type { ProgressEvent } from '../downloader/index.js';
import type { DownloadProgress } from '../../shared/downloadProgress.js';

export interface ToolArtifact {
  id: string;
  version: string;
  host: string;
  url: string;
  sha256: string;
  format: 'binary' | 'zip' | 'tar.gz';
  executable: string;
}
export interface ToolInstallProgress {
  status: 'downloading' | 'installing';
  progress?: Pick<ProgressEvent, 'loaded' | 'total' | 'percent'>;
  download: DownloadProgress;
}
