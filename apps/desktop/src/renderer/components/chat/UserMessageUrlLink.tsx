import { useMemo, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useSidebarTargetSessionId } from '@/features/cc-agent/embeddedSessionNavigation';
import { parsePrLinkUrl } from '@/features/cc-agent/PrSummaryPopoverContent';
import { PrLinkHoverPopover, type PrLinkHoverTriggerProps } from './PrLinkHoverPopover';
import { useOpenWithMenu } from './useOpenWithMenu';
import { useChatSessionFile } from './ChatSessionFileContext';
import { activateMessageUrl } from './messageLinkActions';
import { activateInlineLinkFromKeyboard } from './linkInteraction';

export function UserMessageUrlLink({ url, sessionId }: { url: string; sessionId?: string }) {
  const { t } = useTranslation();
  const sidebarTargetSessionId = useSidebarTargetSessionId(sessionId);
  const openWith = useOpenWithMenu({ sessionId });
  const { origin } = useChatSessionFile();
  const prLink = useMemo(() => parsePrLinkUrl(url), [url]);

  async function handleClick(event: MouseEvent<HTMLAnchorElement>): Promise<void> {
    await activateMessageUrl(event, sidebarTargetSessionId, url, t, { origin, sessionId });
  }

  const renderAnchor = (prHoverProps?: PrLinkHoverTriggerProps) => (
    <a
      href={url}
      className="underline underline-offset-2 cursor-pointer"
      onPointerEnter={prHoverProps?.onPointerEnter}
      onPointerLeave={prHoverProps?.onPointerLeave}
      onPointerDown={prHoverProps?.onPointerDown}
      onClick={(event) => {
        prHoverProps?.onDismiss();
        void handleClick(event);
      }}
      onKeyDown={activateInlineLinkFromKeyboard}
      onAuxClick={(event) => {
        if (event.button === 1) {
          prHoverProps?.onDismiss();
          void handleClick(event);
        }
      }}
      onContextMenu={(event) => {
        prHoverProps?.onDismiss();
        openWith.onContextMenu(event, url);
      }}
    >
      {url}
    </a>
  );

  return (
    <>
      {prLink ? (
        <PrLinkHoverPopover prRef={prLink} sessionId={sessionId}>
          {(prHoverProps) => renderAnchor(prHoverProps)}
        </PrLinkHoverPopover>
      ) : (
        renderAnchor()
      )}
      {openWith.menu}
    </>
  );
}
