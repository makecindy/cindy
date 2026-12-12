import { useMemo } from 'react';
import { FolderOpen } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { parseProjectDeepLinkHref, projectDisplayName } from '@/lib/deepLink';
import { useSessionNavigationMode } from '@/features/cc-agent/embeddedSessionNavigation';
import { requestProjectFocus } from '@/state/pendingProjectFocus';
import { InlineReferenceChip } from './InlineReferenceChip';
import { useLinkContextMenu } from './useLinkContextMenu';

export interface ProjectLinkChipProps {
  href: string;
  label?: string;
}

export function ProjectLinkChip({ href, label }: ProjectLinkChipProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const navigationMode = useSessionNavigationMode();
  const target = useMemo(() => parseProjectDeepLinkHref(href), [href]);

  const handleClick = () => {
    if (!target || navigationMode === 'sidebar-embedded') return;
    requestProjectFocus(target.workingDir);
    const path = location.pathname;
    const inExpandedView = path.startsWith('/cc-agent') && !path.startsWith('/cc-agent/files/');
    if (!inExpandedView) navigate('/cc-agent');
  };
  const linkMenu = useLinkContextMenu(
    href,
    navigationMode === 'sidebar-embedded'
      ? []
      : [
          {
            label: t('chat.markdownRenderer.locateProject'),
            icon: <FolderOpen className="mr-2 h-4 w-4" />,
            run: handleClick,
          },
        ],
  );
  if (!target) return <span>{label ?? href}</span>;
  const display = label?.trim() || projectDisplayName(target.workingDir);

  return (
    <>
      <InlineReferenceChip
        label={display}
        icon={<FolderOpen aria-hidden />}
        tooltip={display}
        ariaLabel={display}
        onClick={navigationMode === 'sidebar-embedded' ? undefined : handleClick}
        onContextMenu={linkMenu.onContextMenu}
        className="relative top-[-1px] -my-px max-w-[min(240px,55vw)] align-middle"
      />
      {linkMenu.menu}
    </>
  );
}
