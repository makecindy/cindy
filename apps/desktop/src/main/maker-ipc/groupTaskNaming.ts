import { formatTaskTopicTitle } from '@cindy/maker-shared/session-title';
import { refineCreatedTaskTitle } from './createdTaskTitles.js';

export interface GroupTaskTopic {
  text: string;
  participant: string;
  channel: string;
}

export function formatGroupTaskName(room: string, participant: string, channel: string, subject?: string) {
  if (subject === undefined) return { title: formatTaskTopicTitle(room, channel, { participant }) };
  const topic: GroupTaskTopic = { text: subject, participant, channel };
  return { title: formatTaskTopicTitle(subject || room, channel, { participant }), topic };
}

export function refineGroupTopic(id: string, initialTitle: string | undefined, topic: GroupTaskTopic): void {
  void refineCreatedTaskTitle(id, topic.text, initialTitle ? {
    initialTitle, format: value => formatTaskTopicTitle(value, topic.channel, { participant: topic.participant }),
  } : undefined);
}
