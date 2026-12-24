import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import {
  MAKER_MEMORY_REMOTE_ACTION,
  MAKER_MEMORY_REMOTE_TYPES,
  type MakerMemoryRemoteActionId,
  type MakerMemoryRemoteScopesResult,
  type MakerMemoryRemoteSummary,
  type MakerMemoryRemoteType,
} from '@cindy/maker-shared/maker-memory-remote';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
} from '@/auth/authOwnerGeneration';
import { Text, TextInput } from '@/components/AppText';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import {
  fontWeight,
  lineHeight,
  radius,
  spacing,
  typeScale,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from '@/theme';
import { CompanionSettingsRow } from './CompanionSettingsRow';
import { CompanionSheet } from './CompanionSheet';
import { MakerMemoryEntrySheet, type MobileMemoryEntryTarget } from './MakerMemoryEntrySheet';
import {
  invokeMakerMemoryRemote,
  RemoteMemoryDomainError,
  UnsupportedRemoteMemoryError,
} from './makerMemoryRemoteTransport';
import { companionMemoryDate } from './useCompanionMemory';

const SEARCH_DEBOUNCE_MS = 300;

type AccountMemoryMode = 'loading' | 'ready' | 'error' | 'unsupported';

interface MakerAccountMemorySheetProps {
  visible: boolean;
  onClose(): void;
  onClosed?(): void;
  deviceId: string;
  online: boolean;
}

export function MakerAccountMemorySheet({ visible, onClose, onClosed, deviceId, online }: MakerAccountMemorySheetProps) {
  if (!visible) return null;
  return <AccountMemorySheet key={deviceId} onClose={onClose} onClosed={onClosed} deviceId={deviceId} online={online} />;
}

function AccountMemorySheet({ onClose, onClosed, deviceId, online }: Omit<MakerAccountMemorySheetProps, 'visible'>) {
  const { t, i18n } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { invoke, openLink } = useDeviceLinkActions();
  const tr = (key: string, values?: Record<string, string>) => t(`devices.companionProfile.${key}`, values);
  const alive = useRef(true);
  const owner = useRef(getMobileAuthOwner());
  const isCurrent = useCallback(() => alive.current && isMobileAuthOwnerCurrent(owner.current), []);
  const [mode, setMode] = useState<AccountMemoryMode>('loading');
  const [entries, setEntries] = useState<MakerMemoryRemoteSummary[]>([]);
  const [query, setQueryState] = useState('');
  const [request, setRequest] = useState(0);
  const [target, setTarget] = useState<MobileMemoryEntryTarget | null>(null);
  const queryRef = useRef('');
  const sequence = useRef(0);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const invokeRemote = useCallback(
    async <T,>(actionId: MakerMemoryRemoteActionId, input: Record<string, unknown>): Promise<T> => {
      await openLink(deviceId);
      if (!isCurrent()) throw new Error('Memory list is no longer active');
      return invokeMakerMemoryRemote<T>(invoke, deviceId, actionId, input);
    },
    [deviceId, invoke, isCurrent, openLink],
  );

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (searchTimer.current) clearTimeout(searchTimer.current);
    };
  }, []);

  useEffect(() => {
    if (!online || target) return;
    const seq = ++sequence.current;
    const current = () => seq === sequence.current && isCurrent();
    setMode((previous) => (previous === 'ready' ? previous : 'loading'));
    void (async () => {
      try {
        const scopes = await invokeRemote<MakerMemoryRemoteScopesResult>(MAKER_MEMORY_REMOTE_ACTION.SCOPES, {});
        const scope = scopes.scopes.find((item) => item.kind === 'user');
        if (!scope) throw new Error('Missing memory scope');
        const query = queryRef.current.trim();
        const next = await invokeRemote<MakerMemoryRemoteSummary[]>(MAKER_MEMORY_REMOTE_ACTION.LIST, {
          scopeKey: scope.scopeKey,
          ...(query ? { query } : {}),
        });
        if (!current()) return;
        setEntries(next);
        setMode('ready');
      } catch (error) {
        if (!current()) return;
        const unsupported = error instanceof UnsupportedRemoteMemoryError
          || (error instanceof RemoteMemoryDomainError
            && (error.code === 'UNSUPPORTED_CAPABILITY' || error.code === 'NOT_FOUND'));
        setEntries([]);
        setMode(unsupported ? 'unsupported' : 'error');
      }
    })();
  }, [invokeRemote, isCurrent, online, request, target]);

  const setQuery = (value: string) => {
    queryRef.current = value;
    setQueryState(value);
    if (searchTimer.current) clearTimeout(searchTimer.current);
    searchTimer.current = setTimeout(() => {
      searchTimer.current = null;
      setRequest((previous) => previous + 1);
    }, SEARCH_DEBOUNCE_MS);
  };

  const typeLabel = (type: MakerMemoryRemoteType) => {
    if (type === 'user') return t('message.learning.memoryScopeUser');
    if (type === 'feedback') return t('message.learning.memoryTypeFeedback');
    if (type === 'project') return t('message.learning.memoryTypeProject');
    return t('message.learning.memoryTypeReference');
  };

  const dateOf = (iso: string) => {
    const timestamp = Date.parse(iso);
    return Number.isFinite(timestamp) ? companionMemoryDate(timestamp, i18n.language, tr('memoryToday')) : '';
  };

  if (target) {
    return (
      <MakerMemoryEntrySheet
        visible
        onClose={() => {
          setTarget(null);
          setRequest((previous) => previous + 1);
        }}
        deviceId={deviceId}
        online={online}
        target={target}
      />
    );
  }

  const groups = MAKER_MEMORY_REMOTE_TYPES.flatMap((type) => {
    const items = entries.filter((item) => item.type === type);
    return items.length ? [{ type, items }] : [];
  });

  return (
    <CompanionSheet
      visible
      title={tr('memoryAboutYou')}
      onClose={onClose}
      onClosed={onClosed}
      initialSnap="full"
      testID="makerAccountMemory.sheet"
    >
      <View style={styles.content}>
        {!online ? (
          <Text selectable style={styles.note}>{t('devices.resources.hostOffline')}</Text>
        ) : mode === 'loading' ? (
          <ActivityIndicator
            accessibilityLabel={t('devices.resources.loading')}
            color={colors.textSecondary}
            style={styles.spinner}
          />
        ) : mode === 'unsupported' ? (
          <Text selectable style={styles.note}>{t('message.learning.memoryHostUnsupported')}</Text>
        ) : mode === 'error' ? (
          <View accessibilityRole="alert" style={styles.stack}>
            <Text selectable style={[styles.note, styles.error]}>{tr('memoryLoadFailed')}</Text>
            <MainWindowActionButton
              action={{
                label: t('devices.resources.retry'),
                onPress: () => setRequest((previous) => previous + 1),
              }}
            />
          </View>
        ) : (
          <>
            {entries.length > 0 || query.trim() ? (
              <TextInput
                accessibilityLabel={tr('memorySearch')}
                value={query}
                onChangeText={setQuery}
                autoCorrect={false}
                autoCapitalize="none"
                placeholder={tr('memorySearch')}
                placeholderTextColor={colors.textPlaceholder}
                returnKeyType="search"
                style={styles.input}
                testID="makerAccountMemory.search"
              />
            ) : null}
            {groups.length ? groups.map((group) => (
              <View key={group.type} style={styles.section}>
                <Text accessibilityRole="header" style={styles.groupTitle}>
                  {`${typeLabel(group.type)}  ${group.items.length}`}
                </Text>
                <View style={styles.group}>
                  {group.items.map((item) => (
                    <CompanionSettingsRow
                      key={item.filename}
                      icon={null}
                      label={item.title}
                      detail={[item.preview, dateOf(item.updatedAt)].filter(Boolean).join(' · ') || undefined}
                      detailLines={2}
                      onPress={() => setTarget({ filename: item.filename, title: item.title, scope: 'user' })}
                      testID={`makerAccountMemory.${item.filename}`}
                    />
                  ))}
                </View>
              </View>
            )) : (
              <Text selectable style={styles.note}>{tr(query.trim() ? 'memoryNoResults' : 'memoryEmpty')}</Text>
            )}
          </>
        )}
      </View>
    </CompanionSheet>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    content: { gap: spacing.lg, paddingBottom: spacing.xl },
    stack: { gap: spacing.sm },
    section: { gap: spacing.xs },
    note: { fontSize: typeScale.footnote, lineHeight: lineHeight.caption, color: colors.textSecondary },
    error: { color: colors.errorText },
    groupTitle: {
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      color: colors.textTertiary,
      fontWeight: fontWeight.semibold,
      paddingHorizontal: spacing.xs,
    },
    group: {
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderWidth: StyleSheet.hairlineWidth,
      borderRadius: radius.container,
      overflow: 'hidden',
    },
    spinner: { paddingVertical: spacing.md },
    input: {
      minHeight: 44,
      borderRadius: radius.pill,
      borderColor: colors.border,
      borderWidth: 1,
      padding: spacing.md,
      color: colors.textPrimary,
      backgroundColor: colors.surfaceElevated,
      fontSize: typeScale.body,
    },
  });
