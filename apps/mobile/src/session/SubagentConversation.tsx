import { useMemo, type ReactNode } from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { buildSubagentConversation, presentSubagentTool } from '@cindy/maker-shared/subagent-conversation';
import type { SubagentTranscriptEntry } from '@cindy/maker-shared/subagent-workspace';
import { Text } from '@/components/AppText';
import { spacing, useThemedStyles, type ThemeColors } from '@/theme';
import { compactMessageBubble, messageBubbleBase, userMessageBubble } from './messageBubbleStyles';
import { TurnTopAnchorReleaseContext } from './disclosureMotion';
import { ToolActivityRow, toolActivityStyles } from './ToolActivityRow';
import { ProcessDisclosureViewport } from './useProcessDisclosureViewport';

type RenderMessage = (text: string, id: string) => ReactNode;

export function SubagentConversation({ entries, assignment, result, renderMessage }: {
  entries: readonly SubagentTranscriptEntry[];
  assignment?: string;
  result?: string;
  renderMessage?: RenderMessage;
}) {
  const { t } = useTranslation();
  const styles = useThemedStyles(makeStyles);
  const { items } = useMemo(() => buildSubagentConversation(entries), [entries]);
  const message = (text: string, id: string, parent: boolean) => (
    <View key={id} style={parent ? [messageBubbleBase, compactMessageBubble, styles.parent] : undefined}>
      {renderMessage?.(text, id) ?? <Text selectable>{text}</Text>}
    </View>
  );
  return <ProcessDisclosureViewport.Provider value={null}><TurnTopAnchorReleaseContext.Provider value={null}><View style={styles.body}>
    {assignment && !items.some(item => item.kind === 'parent') ? message(assignment, 'assignment', true) : null}
    {items.map(item => {
      if (item.kind !== 'tool') return message(item.content, `message:${item.id}`, item.kind === 'parent');
      const tool = presentSubagentTool(item);
      const label = tool.commandLabel ? t('chat.agentActionRow.verb.ranCommand') : tool.summary || t('message.payloadPresentation.viewDetails');
      return <ToolActivityRow key={item.id} label={label} status={item.done ? 'done' : 'running'}
        hasError={item.isError} hasDetails={Boolean(tool.input || item.result)}>
        {tool.input ? <Text selectable style={styles.toolRowDetailText}>{tool.input}</Text> : null}
        {item.result ? <Text selectable style={styles.toolResult}>{item.result}</Text> : null}
      </ToolActivityRow>;
    })}
    {result && !items.some(item => item.kind === 'subagent' && item.content.trim() === result.trim())
      ? message(result, 'returned-result', false) : null}
  </View></TurnTopAnchorReleaseContext.Provider></ProcessDisclosureViewport.Provider>;
}

const makeStyles = (colors: ThemeColors) => ({
  ...toolActivityStyles(colors),
  body: { gap: spacing.md },
  parent: userMessageBubble(colors),
});
