import { useState } from 'react';
import { Platform, ScrollView, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import type { MobilePluginPublishRequest } from '@cindy/device-link';
import { audienceOf, audienceOverLimit, draftOf, type AudienceDraft } from '@cindy/plugin-protocol/audience-draft';
import { TeamAudiencePicker } from './TeamAudiencePicker';
import { Text } from '@/components/AppText';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { readPluginPublishDraft, savePluginPublishDraft } from './interactionDraftStore';
import { SheetModal } from './SheetModal';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { fontWeight, radius, spacing, textStyles, useTheme } from '@/theme';

export function PluginPublishConfirmCard({ sessionId, request, busy, onDecision }: {
  sessionId: string;
  request: MobilePluginPublishRequest;
  busy: boolean;
  onDecision(decision: Record<string, unknown>): void;
}) {
  const { facts, audience } = request;
  const { t } = useTranslation();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const body = { ...textStyles.bodySmall, color: colors.textSecondary };
  const [open, setOpen] = useState(true);
  const copy = 'interaction.pluginPublish';
  const [draft, setDraft] = useState<AudienceDraft>(() => readPluginPublishDraft(sessionId, request.requestId) ??
    draftOf(audience.kind === 'editable' ? audience.initial : undefined, audience.kind === 'editable' ? audience.members : []));
  const updateDraft = (next: AudienceDraft) => {
    savePluginPublishDraft(sessionId, request.requestId, next);
    setDraft(next);
  };
  const selection = audienceOf(draft);
  const limitError = audience.kind === 'editable'
    ? audienceOverLimit(draft, { sizeBytes: facts.sizeBytes, current: audience.current, ...audience.write }) : null;
  const canConfirm = audience.kind === 'locked' || (audience.kind === 'editable' && selection !== null && !limitError);
  const title = t(copy + '.confirmTitle', { name: facts.name });
  return <>
    <MainWindowActionButton action={{ label: title, disabled: busy, onPress: () => setOpen(true) }} />
    <SheetModal visible={open} keyboardAvoiding keyboardAvoidingBehavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      onRequestClose={() => setOpen(false)} onBackdropPress={() => setOpen(false)}>
      <View style={{ gap: spacing.sm, maxHeight: '90%', padding: spacing.lg, paddingBottom: Math.max(insets.bottom, spacing.lg),
        borderTopLeftRadius: radius.container, borderTopRightRadius: radius.container, backgroundColor: colors.surfaceElevated }}>
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: spacing.sm }}>
          <Text accessibilityRole="header" style={{ ...textStyles.title, fontWeight: fontWeight.semibold, color: colors.textPrimary }}>{title}</Text>
          <Text style={body}>{facts.orgName || facts.orgSlug} · {facts.ghostId} · {facts.version} · {facts.sizeBytes.toLocaleString()} B</Text>
          {audience.kind === 'locked' && <Text style={body}>{t(copy + '.keepCurrent')}</Text>}
          {audience.kind === 'denied' && <Text style={body}>{t(copy + '.denied.' + audience.reason)}</Text>}
          {audience.kind === 'blocked' && <Text style={body}>{t(copy + (audience.reason === 'locked' ? '.blockedLocked' : '.blockedLegacyRoles'))}</Text>}
          {audience.kind === 'editable' && <>
            {draft.mode === 'matchAny' && audience.unresolved.map(item => <Text style={body} key={item.kind + item.text}>
              {item.text} · {t(copy + '.' + (item.reason === 'ambiguous' ? 'ambiguous' : 'notFound'))}
            </Text>)}
            <TeamAudiencePicker draft={draft} limitError={limitError} onChange={updateDraft} disabled={busy} />
          </>}
        </ScrollView>
        <View style={{ flexDirection: 'row', gap: spacing.sm }}>
          <MainWindowActionButton action={{ label: t(copy + '.cancel'), disabled: busy,
            onPress: () => onDecision({ kind: request.kind, confirmed: false }) }} />
          <MainWindowActionButton action={{ testID: 'interaction.publish.confirm', label: t(copy + '.confirm'), tone: 'primary', disabled: busy || !canConfirm,
            onPress: () => onDecision({ kind: request.kind, confirmed: true,
              ...(audience.kind === 'editable' ? { visibilityAudience: selection } : {}) }) }} />
        </View>
      </View>
    </SheetModal>
  </>;
}
