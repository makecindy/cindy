import type { IMAttachment, IMMessageEvent } from '@cindy/im';
import {
  projectAutoReviewUserReferences,
  type AutoReviewQuotedMessage,
  type AutoReviewUserReferences,
} from '@cindy/maker-shared/auto-review-intent';
import type { TaskSource } from '@cindy/slack-hook-protocol';

export function imAutoReviewReferences(
  event: Pick<IMMessageEvent, 'attachments' | 'replyContext'> & {
    contextAttachments?: readonly (Pick<IMAttachment, 'absPath'> & Partial<IMAttachment>)[];
  },
): AutoReviewUserReferences | undefined {
  const reply = event.replyContext;
  const readOnlyAttachmentPaths = [
    ...event.attachments.map((attachment) => attachment.absPath),
    ...(event.contextAttachments ?? []).map((attachment) => attachment.absPath),
  ];
  return projectAutoReviewUserReferences({
    attachments: countAttachments(event.attachments),
    quotedMessages: reply
      ? [
          {
            author: reply.author,
            text: reply.text,
            isBot: reply.isBot,
            attachmentCount: reply.attachmentCount,
          },
        ]
      : [],
    ...(readOnlyAttachmentPaths.length > 0 ? { readOnlyAttachmentPaths } : {}),
  });
}

export function hookReplyTarget(
  source: Pick<TaskSource, 'threadContext' | 'triggerMessageId'> | undefined,
): AutoReviewQuotedMessage | undefined {
  const chain = source?.threadContext ?? [];
  const trigger = source?.triggerMessageId;
  const parentId = trigger
    ? chain.find((entry) => entry.messageId === trigger)?.replyToMessageId
    : undefined;
  const nearest = parentId
    ? chain.find((entry) => entry.messageId === parentId)
    : chain.filter((entry) => !trigger || entry.messageId !== trigger).at(-1);
  return nearest
    ? projectAutoReviewUserReferences({
        quotedMessages: [{ author: nearest.author, text: nearest.text, isBot: nearest.isBot }],
      })?.quotedMessages?.[0]
    : undefined;
}

export function hookAutoReviewReferences(
  replyTarget: AutoReviewQuotedMessage | undefined,
  delivered: { images: number; files: number },
  readOnlyAttachmentPaths?: readonly string[],
): AutoReviewUserReferences | undefined {
  return projectAutoReviewUserReferences({
    attachments: delivered,
    quotedMessages: replyTarget ? [replyTarget] : [],
    ...(readOnlyAttachmentPaths?.length ? { readOnlyAttachmentPaths } : {}),
  });
}

function countAttachments(attachments: readonly { kind: 'image' | 'file' }[]): {
  images: number;
  files: number;
} {
  const images = attachments.filter((attachment) => attachment.kind === 'image').length;
  return { images, files: attachments.length - images };
}
