import { PEER_FILE_DISK_RESERVE_BYTES } from '@/device-link/peerFileRegistry';
import { getRandomBytes } from 'expo-crypto';
import { Directory, File, Paths } from 'expo-file-system';
import native from '../../modules/cindy-html-preview/src/CindyHtmlPreviewModule';
import { HTML_PREVIEW_CSP } from './htmlPreviewCsp';
import { sweepInterruptedSnapshots } from './htmlResourceServer';

export async function startStaticHtmlPreview(file: File, signal: AbortSignal): Promise<string> {
  const server = native;
  if (!server || signal.aborted) throw new Error('HTML_PREVIEW_NATIVE_UNAVAILABLE');
  sweepInterruptedSnapshots();
  if (Paths.availableDiskSpace < file.size + PEER_FILE_DISK_RESERVE_BYTES) throw new Error('PREVIEW_DISK_FULL');
  const token = Array.from(getRandomBytes(24), byte => byte.toString(16).padStart(2, '0')).join('');
  const dir = new Directory(Paths.cache, 'html-previews', token);
  dir.create({ intermediates: true });
  const close = async () => {
    try { await server.stop(token); } finally { try { dir.delete(); } catch {} }
  };
  try {
    const target = new File(dir, '0');
    await file.copy(target);
    if (signal.aborted || target.size !== file.size) throw new Error('PREVIEW_CANCELLED');
    const entry = 'index.html';
    const url = await server.start(
      decodeURIComponent(dir.uri.replace(/^file:\/\//, '')), entry, token,
      HTML_PREVIEW_CSP.replace("script-src 'unsafe-inline' data:", "script-src 'none'"),
      [[entry, '0', 'text/html']],
    );
    if (signal.aborted) throw new Error('PREVIEW_CANCELLED');
    signal.addEventListener('abort', () => { void close().catch(() => {}); }, { once: true });
    return url;
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
