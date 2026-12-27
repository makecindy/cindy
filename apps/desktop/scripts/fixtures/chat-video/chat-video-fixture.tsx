import { mountPage } from '../../ui-page/harness';
import { ChatVideoView } from '../../../src/renderer/components/chat/ChatVideoView';
import { VideoLightbox } from '../../../src/renderer/components/chat/VideoLightbox';
import { useEffect, useLayoutEffect } from 'react';
import '../../../src/renderer/components/chat/rich-answer.css';

const src =
  'data:video/webm;base64,GkXfowEAAAAAAAAfQoaBAUL3gQFC8oEEQvOBCEKChHdlYm1Ch4ECQoWBAhhTgGcB/////////xFNm3RALE27i1OrhBVJqWZTrIHlTbuMU6uEFlSua1OsggEjTbuMU6uEElTDZ1OsggFs7AEAAAAAAACqAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmAQAAAAAAADIq17GDD0JATYCNTGF2ZjU4LjI0LjEwMVdBjUxhdmY1OC4yNC4xMDFEiYhAj0AAAAAAABZUrmsBAAAAAAAAPa4BAAAAAAAANNeBAXPFgQGcgQAitZyDdW5khoVWX1ZQOIOBASPjg4QL68IA4AEAAAAAAAAIsIICgLqCAWgSVMNnAQAAAAAAAHtzcwEAAAAAAAAuY8ABAAAAAAAAAGfIAQAAAAAAABpFo4dFTkNPREVSRIeNTGF2ZjU4LjI0LjEwMXNzAQAAAAAAADljwAEAAAAAAAAEY8WBAWfIAQAAAAAAACFFo4dFTkNPREVSRIeUTGF2YzU4LjQyLjEwMiBsaWJ2cHgfQ7Z1AQAAAAAABXzngQCjQayBAACAcDMAnQEqgAJoAQBHCIWFiIWEiAICAAYWBh17c2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2TnD2RQAP5oAKO0gQDIAJEFAAEQEAAYABhYL/QX+gYGC/0DAAiABAAAhtBZjovcpNfnKsZFZkJPsxRhoLKgAKNBrIEBkIBwMwCdASqAAmgBAEcIhYWIhYSIAgIABhYGHXtzZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZOcPZFAA/mgAo7SBAlgAkQUAARAQABgAGFgv9Bf6BgYL/QMACIAEAACG0FmOi9yk1+cqxkVmQk+zFGGgsqAAo0GsgQMggHAzAJ0BKoACaAEARwiFhYiFhIgCAgAGFgYde3Nk5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9k5w9kUAD+aAA=';

function MenuSample({ lightbox }: { lightbox: boolean }) {
  useLayoutEffect(() => {
    if (!lightbox) document.querySelector('video')!.src = src;
  }, [lightbox]);
  useEffect(() => {
    if (lightbox) document.querySelector('video')!.src = src;
  }, [lightbox]);
  const localSrc = 'cindy-media://blobs/ui-video.webm';
  return (
    <>
      {lightbox ? (
        <VideoLightbox src={localSrc} onClose={() => { document.body.dataset.videoLightboxClosed = 'true'; }} />
      ) : (
        <ChatVideoView src={localSrc} filename="Menu sample" variant="tool-output" />
      )}
    </>
  );
}

mountPage({
  host: {
    copyMediaToClipboard: async () => {
      document.body.dataset.videoMenuAction = 'copy';
      return { success: true };
    },
    showItemInFolder: async () => {
      document.body.dataset.videoMenuAction = 'reveal';
      return { success: true };
    },
  },
  render: (ctx) =>
    ctx.case.startsWith('menu-') ? (
      <MenuSample lightbox={ctx.case === 'menu-lightbox'} />
    ) : (
      <div className="rich-answer p-6">
        <div className="rich-answer-media">
          <ChatVideoView src={src} filename="Playback sample" variant="tool-output" />
        </div>
      </div>
    ),
});
