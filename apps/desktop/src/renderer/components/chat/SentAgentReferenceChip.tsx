import { Bot, CornerDownRight, FolderOpen, Globe2, ListTodo, Monitor, Plug } from 'lucide-react';

import { visibleAgentReferenceLabel } from '@cindy/maker-shared/agent-input-projection';
import { i18n } from '@/i18n';

import type { AgentInputReference } from '../../../shared/agentInputQueue';
import { InlineReferenceChip } from './InlineReferenceChip';
import { ProjectLinkChip } from './ProjectLinkChip';
import { QuoteChip } from './QuoteChip';
import { SessionLinkChip } from './SessionLinkChip';

export function sentAgentReferenceDisplayLabel(reference: AgentInputReference): string {
  return visibleAgentReferenceLabel(reference, i18n.t('chat.userMessage.messageLinkFallback'), i18n.t('chat.userMessage.sessionLinkFallback'));
}

/** Render one persisted Composer reference with the same visual shell as the input chip. */
export function SentAgentReferenceChip({
  interactive = true,
  reference,
}: {
  interactive?: boolean;
  reference: AgentInputReference;
}) {
  if (!interactive) {
    const label = sentAgentReferenceDisplayLabel(reference);
    if (reference.kind === 'message') {
      return (
        <span className="relative top-[-1px] -my-px inline-flex max-w-[min(240px,55vw)] align-middle">
          <QuoteChip quote={{ text: label }} />
        </span>
      );
    }
    const icon =
      reference.kind === 'session' ? (
        <CornerDownRight aria-hidden />
      ) : reference.kind === 'project' ? (
        <FolderOpen aria-hidden />
      ) : reference.kind === 'browser-tab' ? (
        <Globe2 aria-hidden />
      ) : reference.kind === 'desktop-window' ? (
        <Monitor aria-hidden />
      ) : reference.kind === 'bot' ? (
        <Bot aria-hidden />
      ) : reference.kind === 'todo' ? (
        <ListTodo aria-hidden />
      ) : (
        <Plug aria-hidden />
      );

    return (
      <InlineReferenceChip
        ariaLabel={label}
        className="relative top-[-1px] -my-px max-w-[min(240px,55vw)] align-middle"
        icon={icon}
        label={label}
        tooltip={label}
      />
    );
  }

  if (reference.kind === 'message') {
    return (
      <SessionLinkChip
        href={reference.href}
        {...(reference.text?.trim() ? { label: reference.text } : {})}
      />
    );
  }
  if (reference.kind === 'session') {
    return (
      <SessionLinkChip
        href={reference.href}
        {...(reference.title?.trim() ? { label: reference.title } : {})}
      />
    );
  }
  if (reference.kind === 'project') {
    return <ProjectLinkChip href={reference.href} label={reference.name} />;
  }

  const label = sentAgentReferenceDisplayLabel(reference);
  const icon =
    reference.kind === 'browser-tab' ? (
      <Globe2 aria-hidden />
    ) : reference.kind === 'desktop-window' ? (
      <Monitor aria-hidden />
    ) : reference.kind === 'bot' ? (
      <Bot aria-hidden />
    ) : reference.kind === 'todo' ? (
      <ListTodo aria-hidden />
    ) : (
      <Plug aria-hidden />
    );

  return (
    <InlineReferenceChip
      label={label}
      icon={icon}
      tooltip={label}
      ariaLabel={label}
      className="relative top-[-1px] -my-px max-w-[min(240px,55vw)] align-middle"
    />
  );
}
