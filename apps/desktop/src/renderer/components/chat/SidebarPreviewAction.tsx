import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { PanelRightOpen } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { sidebarTabLimitMessageKey } from '@/features/right-sidebar/lib/sidebarTabLimit';
import {
  consumeMediaPreviewSidebarTip,
  openMediaPreviewOpenSettings,
} from '@/hooks/useMediaPreviewOpenPreference';
import { toast } from '@/lib/toast';
import { PreviewButton } from './PreviewChrome';

const SIDEBAR_SETTING_HINT_DURATION_MS = 6000;

type SidebarPreviewErrorKey =
  | 'rightSidebar.tabs.addFailed'
  | 'chat.markdownRenderer.openInSidebarFileBrowserFailed';

const AutoSidebarPreviewDisabledContext = createContext(false);

export function DisableAutoSidebarPreviewProvider({ children }: { children: ReactNode }) {
  return (
    <AutoSidebarPreviewDisabledContext.Provider value={true}>
      {children}
    </AutoSidebarPreviewDisabledContext.Provider>
  );
}

export function useAutoSidebarPreviewDisabled(): boolean {
  return useContext(AutoSidebarPreviewDisabledContext);
}

export function useAutoOpenInSidebar({
  enabled,
  open,
  onOpened,
  errorKey = 'rightSidebar.tabs.addFailed',
}: {
  enabled: boolean;
  open: (isCurrent: () => boolean) => Promise<boolean | undefined>;
  onOpened: () => void;
  errorKey?: SidebarPreviewErrorKey;
}): boolean {
  const { t } = useTranslation();
  const [fallbackModal, setFallbackModal] = useState(false);
  const openRef = useRef(open);
  openRef.current = open;
  const onOpenedRef = useRef(onOpened);
  onOpenedRef.current = onOpened;
  const tRef = useRef(t);
  tRef.current = t;
  const startedRef = useRef(false);

  useEffect(() => {
    if (!enabled || fallbackModal || startedRef.current) return;
    startedRef.current = true;
    let cancelled = false;
    const owner = getDataOwnerGeneration();
    const isCurrent = () => !cancelled && isDataOwnerGenerationCurrent(owner);
    void (async () => {
      try {
        const opened = await openRef.current(isCurrent);
        if (!isCurrent()) return;
        if (opened) {
          onOpenedRef.current();
          return;
        }
        if (opened === false) toast.error(tRef.current(errorKey));
        setFallbackModal(true);
      } catch (error) {
        if (!isCurrent()) return;
        toast.error(tRef.current(sidebarTabLimitMessageKey(error) ?? errorKey));
        setFallbackModal(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [enabled, fallbackModal, errorKey]);

  return enabled && !fallbackModal;
}

export function SidebarPreviewAction({ menuItem, open, onOpened, errorKey = 'rightSidebar.tabs.addFailed' }: {
  menuItem?: boolean;
  open: (isCurrent: () => boolean) => Promise<boolean | undefined>;
  onOpened?: () => void;
  errorKey?: SidebarPreviewErrorKey;
}) {
  const { t } = useTranslation();
  const disabled = useAutoSidebarPreviewDisabled();
  const [pending, setPending] = useState(false);
  const opening = useRef(false);
  const activate = async () => {
    if (opening.current) return;
    opening.current = true;
    setPending(true);
    const owner = getDataOwnerGeneration();
    const isCurrent = () => isDataOwnerGenerationCurrent(owner);
    try {
      const opened = await open(isCurrent);
      if (!isCurrent() || opened === undefined) return;
      if (opened) {
        onOpened?.();
        if (!disabled && consumeMediaPreviewSidebarTip()) {
          toast.info(t('chat.markdownRenderer.sidebarPreviewSettingHint'), {
            duration: SIDEBAR_SETTING_HINT_DURATION_MS,
            pauseOnHover: true,
            action: {
              label: t('chat.markdownRenderer.openPreviewSettings'),
              onClick: openMediaPreviewOpenSettings,
            },
          });
        }
      } else {
        toast.error(t(errorKey));
      }
    } catch (error) {
      if (isCurrent()) toast.error(t(sidebarTabLimitMessageKey(error) ?? errorKey));
    } finally {
      opening.current = false;
      setPending(false);
    }
  };

  const label = t('chat.markdownRenderer.openInSidebarBrowser');
  return menuItem ? (
    <DropdownMenuItem disabled={pending} onSelect={() => void activate()}>
      <PanelRightOpen className="mr-2 h-4 w-4" />
      {label}
    </DropdownMenuItem>
  ) : (
    <PreviewButton
      label={label}
      tip={t('chat.markdownRenderer.openInSidebarBrowserTip')}
      disabled={pending}
      onClick={() => void activate()}
    >
      <PanelRightOpen className="h-4 w-4" />
    </PreviewButton>
  );
}
