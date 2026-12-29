import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, Alert, Pressable } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Download } from 'lucide-react-native';
import { useIsFocused } from 'expo-router';
import { peerVideoDownload } from '@/device-link/peerVideoDownload';
import { useAuth } from '@/auth/AuthContext';
import { Text } from '@/components/AppText';
import { useTheme } from '@/theme';
import { fontWeight, iconSize, iconStroke, lineHeight, spacing, typeScale } from '@/theme/tokens';
import { shareMimeForFileName } from './fileBrowserActions';
import { extOfMime } from './remoteMediaDiskCache';
import { downloadRemoteMediaShareTemp } from './remoteMediaDiskCacheExpo';
import { createTransferProgressMeter, formatTransferProgress } from './transferProgress';

type ResolveOriginal = (signal: AbortSignal) => Promise<{ url: string; release?: () => void }>;
type DownloadPhase = 'idle' | 'transferring' | 'presenting';

export function useVideoDownload({ source, mimeType, active = true, resolveOriginal }: {
  source: string | null;
  resolveOriginal?: ResolveOriginal;
  mimeType?: string;
  active?: boolean;
}) {
  const { t } = useTranslation();
  const { accountGeneration } = useAuth();
  const focused = useIsFocused();
  const enabled = active && focused;
  const pending = useRef<AbortController | null>(null);
  const [phase, setPhase] = useState<DownloadPhase>('idle');
  const [progress, setProgress] = useState('');
  useEffect(() => {
    setPhase('idle');
    setProgress('');
    return () => { pending.current?.abort(); pending.current = null; };
  }, [source, enabled, accountGeneration]);

  const download = async () => {
    if (!source || !enabled || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setPhase('transferring');
    setProgress('');
    const meter = createTransferProgressMeter();
    const sourcePath = source.split(/[?#]/, 1)[0];
    const inferred = shareMimeForFileName(sourcePath);
    const inlineMime = /^data:(video\/[\w.+-]+);/i.exec(source)?.[1].toLowerCase();
    const mime = mimeType?.split(';', 1)[0].trim().toLowerCase()
      || inlineMime
      || (inferred.startsWith('video/') ? inferred : 'video/mp4');
    const ext = mime === 'video/x-m4v' ? 'm4v' : extOfMime(mime);
    let release: (() => void) | undefined;
    let presenting = false;
    try {
      const original = resolveOriginal ? await resolveOriginal(controller.signal) : undefined;
      release = original?.release;
      if (controller.signal.aborted) return;
      const downloadUrl = original?.url ?? source;
      if (/\.(?:m3u8?|mpd)$/i.test(downloadUrl.split(/[?#]/, 1)[0])
        || /^(?:(?:application|audio|video)\/(?:vnd\.apple\.mpegurl|x-mpegurl|mpegurl)|application\/dash\+xml)$/.test(mime)) {
        throw new Error('STREAMING_MANIFEST_NOT_DOWNLOADABLE');
      }
      const progress = (loaded: number, total: number) => {
        if (controller.signal.aborted || pending.current !== controller || presenting) return;
        const sample = meter(loaded, total);
        if (total > 0) setProgress(formatTransferProgress(sample));
      };
      const copy = (uri: string) => downloadRemoteMediaShareTemp(uri, mime, `video.${ext === 'img' ? 'mp4' : ext}`,
        controller.signal, progress);
      const shared = peerVideoDownload(downloadUrl);
      const local = await (shared ? shared(controller.signal, progress, copy) : copy(downloadUrl));
      if (controller.signal.aborted) return;
      if (!local) throw new Error('DOWNLOAD_FAILED');
      const Sharing = await import('expo-sharing');
      if (controller.signal.aborted) return;
      presenting = true;
      setPhase('presenting');
      setProgress('');
      await Sharing.shareAsync(local, { mimeType: mime });
    } catch {
      if (!controller.signal.aborted) Alert.alert(t('files.preview.downloadFailed'));
    } finally {
      release?.();
      if (pending.current === controller) { pending.current = null; setPhase('idle'); setProgress(''); }
    }
  };
  return {
    busy: phase === 'transferring',
    progress: phase === 'transferring' ? progress : '',
    disabled: !source || !enabled || phase !== 'idle',
    download,
  };
}

export type VideoDownloadState = ReturnType<typeof useVideoDownload>;

export function VideoDownloadButton({ source, mimeType, active = true, immersive = false, render, resolveOriginal }: {
  source: string | null;
  resolveOriginal?: ResolveOriginal;
  mimeType?: string;
  active?: boolean;
  immersive?: boolean;
  render?: (download: VideoDownloadState) => ReactNode;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const state = useVideoDownload({ source, mimeType, active, resolveOriginal });
  if (render) return render(state);
  const { busy, progress, disabled, download } = state;
  const color = immersive ? '#ffffff' : colors.textPrimary;
  return <Pressable accessibilityRole="button" accessibilityLabel={t('message.richAnswer.downloadVideo')}
    accessibilityState={{ busy, disabled }}
    disabled={disabled} onPress={() => { void download(); }} testID="message.videoDownload"
    style={{ minHeight: 44, paddingHorizontal: spacing.md, flexDirection: 'row', alignItems: 'center',
      justifyContent: 'center', gap: spacing.sm, opacity: source ? 1 : 0.5 }}>
    {busy && !progress ? <ActivityIndicator color={color} /> : <Download color={color} size={iconSize.action} strokeWidth={iconStroke.regular} />}
    <Text style={{ color, fontSize: typeScale.bodySmall, lineHeight: lineHeight.bodySmall, fontWeight: fontWeight.medium }}>
      {busy ? progress || t('message.renderer.loading') : t('message.richAnswer.downloadVideo')}
    </Text>
  </Pressable>;
}
