import { sessionAllowsProjectMove, useSessionProjectMoveSheet } from './SessionProjectMoveSheet';
import { Fragment, useEffect, useState } from 'react';
import { Platform, useWindowDimensions } from 'react-native';
import { useTranslation } from 'react-i18next';
import { Button, HStack, Image, Rectangle, RNHostView, Text, ZStack } from '@expo/ui/swift-ui';
import {
  accessibilityAddTraits,
  accessibilityLabel,
  buttonStyle,
  contentShape,
  disabled,
  foregroundStyle,
  frame,
  listRowInsets,
  shapes,
} from '@expo/ui/swift-ui/modifiers';
import { ComposerSheet } from './ComposerSheet';
import { ComposerNativeSection as Section } from './ComposerNativeSection';
import { ComposerNativeRow } from './ComposerNativeRow';
import { TaskTagsPanel, type TaskTagsCompactState } from './TaskTags';
import { NativeTagSwatch, NativeTaskTagsExpanded } from './TaskTagsNative';
import { TAG_SWATCH, taskTagsPageTitle, useTaskTagsNativePage } from './taskTagsNativePage';
import { SessionActionSheet } from './SessionActionSheet';
import { SessionContextHeader } from './SessionContextHeader';
import { copyMessageText } from './messageActions';
import { sessionMenuCopyLink } from './sessionMenu';
import type { RemoteSession } from './types';
import { buildSessionActionMenu, type SessionSwipeAction } from './swipeRowRegistry';
import { useTheme, iconSize } from '@/theme';

type SessionOptionsProps = {
  session?: RemoteSession | null;
  inboxMode?: boolean;
  allowAiRename?: boolean;
  allowFork?: boolean;
  allowMarkUnread?: boolean;
  allowMarkRead?: boolean;
  onAction(action: SessionSwipeAction): void;
  onMove?(): void;
  onOpenSharing?(): void;
  sharingOnly?: boolean;
  onClose(): void;
  onClosed?(): void;
  pinnedAt: string | null | undefined;
  status?: string | null;
  visible: boolean;
};

type SessionOptionsSheetProps = SessionOptionsProps & {
  copyLink?: { label: string; onPress(): void };
};

export function SessionOptionsPresenter(props: SessionOptionsProps) {
  const { session, sharingOnly, visible } = props;
  const { t } = useTranslation();
  const [copyFeedback, setCopyFeedback] = useState<{ session: RemoteSession; copied: boolean } | null>(null);
  useEffect(() => {
    if (!copyFeedback) return;
    if (!visible || copyFeedback.session !== session) {
      setCopyFeedback(null);
      return;
    }
    const timer = setTimeout(() => setCopyFeedback(null), 1500);
    return () => clearTimeout(timer);
  }, [copyFeedback, session, visible]);

  const copyLink = session && !sharingOnly ? {
    label: copyFeedback?.session === session
      ? t(copyFeedback.copied ? 'session.menu.linkCopied' : 'session.menu.copyFailed')
      : t('session.menu.copyLinkAction'),
    onPress: async () => {
      const result = await copyMessageText(sessionMenuCopyLink(session));
      setCopyFeedback({ session, copied: result === 'copied' });
    },
  } : undefined;
  const move = useSessionProjectMoveSheet();
  const onMove = !props.sharingOnly && sessionAllowsProjectMove(props.session)
    ? () => move.open(props.session!, props.onClose) : undefined;
  const onClosed = () => { props.onClosed?.(); move.parentClosed(); };
  return <>
    {Platform.OS === 'ios' ? (
      <SessionOptionsExpoSheet {...props} copyLink={copyLink} onMove={onMove} onClosed={onClosed} />
    ) : (
      <SessionActionSheet {...props} copyLink={copyLink} onMove={onMove} onClosed={onClosed} />
    )}
    {move.sheet}
  </>;
}

const SWATCH_CELL = 44;

export function NativeTagShortcuts({ state }: { state: TaskTagsCompactState }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const { width } = useWindowDimensions();
  const cells = Math.max(2, Math.min(8, Math.floor((width - 56) / SWATCH_CELL)));
  const count = Math.max(1, Math.min(7, cells - (state.canManage ? 1 : 0)));
  const shown = state.tags.slice(0, count);
  const filler = Math.max(0, cells - shown.length - (state.canManage ? 1 : 0));
  const cell = [frame({ maxWidth: Infinity, minHeight: 52 }), contentShape(shapes.rectangle())];
  return (
    <Section title={t('taskTags.title')}>
      {state.tags.length > 0 || state.canManage ? (
        <HStack
          spacing={0}
          modifiers={[listRowInsets({ leading: 8, trailing: 8, top: 2, bottom: 2 })]}
        >
          {shown.map((tag) => (
            <Button
              key={tag.id}
              onPress={() => state.onToggle(tag.id)}
              modifiers={[
                buttonStyle('plain'),
                frame({ maxWidth: Infinity }),
                disabled(state.disabled),
                accessibilityLabel(tag.name),
                accessibilityAddTraits(tag.selected ? ['isSelected'] : []),
              ]}
            >
              <ZStack modifiers={cell}>
                <NativeTagSwatch {...tag} size={TAG_SWATCH.picker} />
              </ZStack>
            </Button>
          ))}
          {state.canManage ? (
            <Button
              onPress={state.onManage}
              testID="home.sessionActions.tags.manage"
              modifiers={[
                buttonStyle('plain'),
                frame({ maxWidth: Infinity }),
                accessibilityLabel(t('taskTags.more')),
              ]}
            >
              <ZStack modifiers={cell}>
                <NativeTagSwatch
                  color={colors.surfaceChip}
                  checkColor={colors.textSecondary}
                  outlined={false}
                  selected={false}
                  size={TAG_SWATCH.picker}
                />
                <Image systemName="ellipsis" size={iconSize.sm} color={colors.textSecondary} />
              </ZStack>
            </Button>
          ) : null}
          {Array.from({ length: filler }, (_, index) => (
            <Rectangle
              key={`filler-${index}`}
              modifiers={[foregroundStyle('clear'), frame({ maxWidth: Infinity, minHeight: 52 })]}
            />
          ))}
        </HStack>
      ) : null}
      {state.message ? (
        <Text modifiers={[foregroundStyle(colors.textSecondary)]}>{state.message}</Text>
      ) : null}
      {state.canRetry ? (
        <ComposerNativeRow
          title={t('taskTags.retry')}
          onPress={state.onRetry}
          testID="home.sessionActions.tags.retry"
        />
      ) : null}
    </Section>
  );
}

function SessionOptionsExpoSheet({
  session,
  inboxMode = false,
  allowAiRename,
  allowFork,
  allowMarkUnread,
  allowMarkRead,
  copyLink,
  onAction,
  onMove,
  onOpenSharing,
  sharingOnly = false,
  onClose,
  onClosed,
  pinnedAt,
  status,
  visible,
}: SessionOptionsSheetProps) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  const [tagsExpanded, setTagsExpanded] = useState(false);
  const tagPage = useTaskTagsNativePage();
  useEffect(() => {
    if (!visible) setTagsExpanded(false);
  }, [visible]);
  const menu = sharingOnly ? [] : buildSessionActionMenu(pinnedAt, status, inboxMode ? session ?? undefined : undefined, allowAiRename, allowFork, allowMarkUnread, allowMarkRead);
  const regular = menu.filter(
    (item) => !item.destructive && item.action !== 'archive' && item.action !== 'restore',
  );
  const destructive = menu.filter(
    (item) => item.destructive || item.action === 'archive' || item.action === 'restore',
  );
  const page = tagsExpanded ? (tagPage.page ?? 'list') : null;

  return (
    <ComposerSheet
      visible={visible}
      title={page ? taskTagsPageTitle(page, t) : ''}
      onBack={page ? tagPage.back : undefined}
      backDisabled={page ? tagPage.backDisabled : false}
      backLabel={t('taskTags.back')}
      onClose={onClose}
      onClosed={onClosed}
      nativeContent
      nativeEditMode={page === 'list' && tagPage.sorting}
      testID="home.sessionActions"
    >
      {!tagsExpanded && session ? (
        <Section>
          <RNHostView matchContents={{ vertical: true }}>
            <SessionContextHeader session={session} compact />
          </RNHostView>
        </Section>
      ) : null}
      {!tagsExpanded ? (
        <Section>
          {regular.map((item) => (
            <Fragment key={item.action}>
              {copyLink && (item.action === 'pin' || item.action === 'unpin') ? (
                <ComposerNativeRow title={copyLink.label}
                  onPress={copyLink.onPress} testID="home.sessionActions.copyLink" />
              ) : null}
              <ComposerNativeRow
                title={item.label}
                onPress={() => onAction(item.action)}
                testID={`home.sessionActions.${item.action}`}
              />
            </Fragment>
          ))}
          {onMove ? <ComposerNativeRow title={t('session.menu.moveToProject')}
            onPress={onMove} testID="home.sessionActions.move" /> : null}
          {onOpenSharing ? <ComposerNativeRow title={t('sharedTask.title')}
            onPress={onOpenSharing} testID="session.sharingButton" /> : null}
        </Section>
      ) : null}
      {visible && session && !sharingOnly ? (
        <TaskTagsPanel
          key={`${session.canonicalDeviceId ?? session.deviceLinkDeviceId}:${session.id}`}
          session={session}
          expanded={tagsExpanded}
          onExpandedChange={setTagsExpanded}
          renderCompact={(state) => <NativeTagShortcuts state={state} />}
          renderExpanded={(state) => (
            <NativeTaskTagsExpanded state={state} onSortingChange={tagPage.onSortingChange} />
          )}
          onPageChange={tagPage.onPageChange}
        />
      ) : null}
      {!tagsExpanded && destructive.length > 0 ? (
        <Section>
          {destructive.map((item) => (
            <Button
              key={item.action}
              role={item.destructive ? 'destructive' : undefined}
              onPress={() => onAction(item.action)}
              testID={`home.sessionActions.${item.action}`}
              modifiers={[buttonStyle('plain')]}
            >
              <Text
                modifiers={[
                  foregroundStyle(item.destructive ? colors.destructive : colors.textPrimary),
                  frame({
                    maxWidth: Infinity,
                    minHeight: 44,
                    alignment: 'leading',
                  }),
                  contentShape(shapes.rectangle()),
                ]}
              >
                {item.label}
              </Text>
            </Button>
          ))}
        </Section>
      ) : null}
    </ComposerSheet>
  );
}
