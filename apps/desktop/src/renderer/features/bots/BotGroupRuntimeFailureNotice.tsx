import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  isBotGroupRuntimeFailureCode,
  readBotGroupRuntimeFailureReason,
  type BotGroupLocalFailureDiagnostic,
} from '../../../shared/botGroupChat';

function formatLocalDiagnosticText(diagnostic: BotGroupLocalFailureDiagnostic): string {
  const meta = [
    `stage=${diagnostic.stage}`,
    ...(diagnostic.httpStatus !== undefined ? [`http=${diagnostic.httpStatus}`] : []),
    ...(diagnostic.errorCode ? [`code=${diagnostic.errorCode}`] : []),
  ].join(' · ');
  return meta ? `[${meta}]\n${diagnostic.summary}` : diagnostic.summary;
}

export function BotGroupRuntimeFailureNotice({
  name,
  code,
  reason,
  diagnostic,
}: {
  name: string;
  code: unknown;
  reason?: unknown;
  diagnostic?: BotGroupLocalFailureDiagnostic;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  if (!isBotGroupRuntimeFailureCode(code)) return null;
  const publicReason = readBotGroupRuntimeFailureReason(code, reason);
  const detailText = diagnostic ? formatLocalDiagnosticText(diagnostic) : null;

  const handleCopy = async () => {
    if (!detailText || !navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(detailText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Ignore clipboard failures in restricted environments.
    }
  };

  return (
    <div className="mx-auto flex max-w-[560px] flex-col items-center gap-1.5">
      <p className="whitespace-pre-line text-center text-13 leading-5 text-[var(--text-primary)]">
        {t(publicReason ? `bots.groupChat.notice.runtimeFailureReason.${publicReason}` : `bots.groupChat.notice.runtimeFailure.${code}`, { name })}
      </p>
      {detailText ? (
        <>
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="text-12 leading-[1.333] text-[var(--text-tertiary)] underline-offset-2 hover:text-[var(--text-secondary)] hover:underline"
          >
            {t(expanded ? 'bots.groupChat.notice.runtimeFailureDiagnostic.hide' : 'bots.groupChat.notice.runtimeFailureDiagnostic.show')}
          </button>
          {expanded ? (
            <div className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-secondary)] px-3 py-2 text-left text-12 leading-[1.667] text-[var(--text-secondary)]">
              <pre className="whitespace-pre-wrap break-words font-mono text-11 leading-[1.455] text-[var(--text-primary)]">
                {detailText}
              </pre>
              <div className="mt-1.5 flex justify-end">
                <button
                  type="button"
                  onClick={handleCopy}
                  className="text-11 leading-[1.455] text-[var(--text-tertiary)] hover:text-[var(--text-primary)]"
                >
                  {t(copied ? 'bots.groupChat.notice.runtimeFailureDiagnostic.copied' : 'bots.groupChat.notice.runtimeFailureDiagnostic.copy')}
                </button>
              </div>
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
