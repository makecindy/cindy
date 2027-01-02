import { BrowserWindow, type Session, type WebContents } from 'electron';
import { isTrustedAppRendererWindow, isTrustedCindyRendererWindow } from '../security/trustedAppRenderer';

const playbackFullscreenWindows = new WeakSet<BrowserWindow>();

const LOCAL_FONTS_PERMISSION = 'local-fonts';

export function markPlaybackFullscreenWindow(window: BrowserWindow): void {
  playbackFullscreenWindows.add(window);
}

export function denyAppDesktopCapture(
  ses: Session,
  isVoiceInputOwner: (owner: WebContents) => boolean = () => false,
): void {
  const trusted = (owner: WebContents | null, details: { isMainFrame: boolean; requestingUrl?: string }, permission: string) => {
    if (!owner || owner.isDestroyed() || !details.isMainFrame || details.requestingUrl !== owner.mainFrame.url)
      return false;
    const win = BrowserWindow.fromWebContents(owner);
    if (permission === LOCAL_FONTS_PERMISSION) return isTrustedAppRendererWindow(win);
    return isTrustedAppRendererWindow(win) || (isTrustedCindyRendererWindow(win) && (
      permission === 'fullscreen'
        ? !!win && playbackFullscreenWindows.has(win)
        : isVoiceInputOwner(owner)
    ));
  };
  ses.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  ses.setPermissionCheckHandler((owner, permission, _origin, details) => {
    if (!trusted(owner, details, permission)) return false;
    if (permission === 'media')
      return details.mediaType === 'audio' || details.mediaType === 'video';
    if ((permission as string) === LOCAL_FONTS_PERMISSION) return true;
    return permission === 'clipboard-sanitized-write' || permission === 'fullscreen';
  });
  ses.setPermissionRequestHandler((owner, permission, callback, details) => {
    if (!trusted(owner, details, permission)) return callback(false);
    if (permission === 'media') {
      const types = 'mediaTypes' in details ? details.mediaTypes : undefined;
      return callback(
        Boolean(types?.length && types.every((type) => type === 'audio' || type === 'video')),
      );
    }
    callback(
      permission === 'clipboard-sanitized-write' ||
        permission === 'fullscreen' ||
        (permission as string) === LOCAL_FONTS_PERMISSION,
    );
  });
}
