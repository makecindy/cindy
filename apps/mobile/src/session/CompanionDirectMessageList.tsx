import type { BotDirectMessageItem } from '@cindy/maker-shared/botDirectMessage';
import { LegendList, type LegendListProps } from '@legendapp/list/react-native';
import type { ReactNode } from 'react';

type CompanionDirectMessageListProps = Omit<LegendListProps<BotDirectMessageItem>, 'data' | 'renderItem' | 'keyExtractor'> & {
  messages: readonly BotDirectMessageItem[];
  renderMessage: (message: BotDirectMessageItem) => ReactNode;
};

export function CompanionDirectMessageList({ messages, renderMessage, contentContainerStyle, ...props }: CompanionDirectMessageListProps) {
  return <LegendList
    {...props}
    contentContainerStyle={[contentContainerStyle, { gap: 0 }]}
    data={messages}
    keyExtractor={(message) => message.id}
    renderItem={({ item }) => renderMessage(item)}
    estimatedItemSize={96}
    drawDistance={360}
    recycleItems={false}
  />;
}
