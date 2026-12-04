import type { ReactNode } from 'react';

/**
 * Composer footer row for companion (bot) chats.
 *
 * Unlike full task sessions, companion chats omit the working directory,
 * worktree progress, project-context icon, and context capacity ring, while
 * keeping the plugin statusbar slot on the left and the native remaining-quota
 * indicator right-aligned beneath the composer card.
 */
export function CompanionComposerFooter({
  hasPluginStatusbar,
  pluginStatusbar,
  quotaIndicator,
}: {
  hasPluginStatusbar: boolean;
  pluginStatusbar?: ReactNode;
  quotaIndicator?: ReactNode;
}) {
  if (!hasPluginStatusbar && !quotaIndicator) return null;

  return (
    <div
      data-testid="companion-composer-footer"
      className="flex w-full items-center justify-between gap-3 px-1 has-[button,a,[role=status]]:mt-1.5"
    >
      <div className="min-w-0 flex-1 overflow-x-auto">
        {hasPluginStatusbar ? <div className="w-max">{pluginStatusbar}</div> : null}
      </div>
      {quotaIndicator ? (
        <div
          data-testid="companion-composer-quota"
          className="flex min-w-0 max-w-full shrink-0 items-center justify-end gap-3"
        >
          {quotaIndicator}
        </div>
      ) : null}
    </div>
  );
}
