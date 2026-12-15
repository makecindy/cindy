import { useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, View, useWindowDimensions } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { X } from 'lucide-react-native';
import { iconSize, iconStroke, radius, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { computeContextSheetSnapHeights, type ContextSheetSnap } from './contextSheetModel';
import { McpAppCard } from './McpAppCard';
import { buildPluginTaskCindyContext, type PluginTaskViewRequest } from './pluginTaskEntries';
import { SheetModal } from './SheetModal';
import { SheetSurface } from './SheetSurface';

export interface PluginTaskViewSheetProps {
  visible: boolean;
  deviceId?: string;
  sessionId: string;
  request: PluginTaskViewRequest | null;
  onClose(): void;
  onClosed?(): void;
}

export function PluginTaskViewSheet({
  visible,
  deviceId,
  sessionId,
  request,
  onClose,
  onClosed,
}: PluginTaskViewSheetProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const [snap, setSnap] = useState<ContextSheetSnap>('full');
  const heights = useMemo(
    () => computeContextSheetSnapHeights({ safeAreaTopInset: insets.top, screenHeight: height }),
    [height, insets.top],
  );
  const requestKey = request ? `${request.entry.instanceId}:${request.entry.viewId}:${request.messageId ?? ''}` : '';

  useEffect(() => {
    if (visible) setSnap('full');
  }, [visible, requestKey]);

  const cindyContext = useMemo(
    () => (request ? buildPluginTaskCindyContext(request, sessionId) : undefined),
    [request, sessionId],
  );
  const resourceSource = useMemo(
    () => (request ? { instanceId: request.entry.instanceId, viewId: request.entry.viewId } : undefined),
    [request],
  );
  const pluginMeta = useMemo(
    () => (request ? { name: request.entry.pluginName } : undefined),
    [request],
  );

  const title = request?.entry.label || request?.entry.viewTitle || request?.entry.pluginName || t('mcpApps.appName');

  return (
    <SheetModal
      backdropTestID="session.pluginTaskView.backdrop"
      onBackdropPress={onClose}
      onClosed={onClosed}
      onRequestClose={onClose}
      visible={visible}
    >
      <SheetSurface
        bottomInset={insets.bottom}
        headerTrailing={(
          <Pressable
            accessibilityLabel={t('shared.closePanel')}
            accessibilityRole="button"
            hitSlop={8}
            onPress={onClose}
            style={({ pressed }) => [styles.closeButton, pressed && styles.pressed]}
            testID="session.pluginTaskView.close"
          >
            <X color={colors.textPrimary} size={iconSize.md} strokeWidth={iconStroke.regular} />
          </Pressable>
        )}
        heights={heights}
        onClose={onClose}
        onSnapChange={setSnap}
        renderScrollContent={() => (
          <View style={styles.body} testID="session.pluginTaskView.body">
            {visible && request && deviceId && resourceSource ? (
              <McpAppCard
                key={requestKey}
                active={visible}
                cindyContext={cindyContext}
                clientId={`${request.entry.instanceId}:${request.entry.viewId}`}
                deviceId={deviceId}
                plugin={pluginMeta}
                resourceSource={resourceSource}
                sessionId={sessionId}
                title={request.entry.viewTitle}
              />
            ) : null}
          </View>
        )}
        snap={snap}
        testID="session.pluginTaskView.sheet"
        title={title}
      >
        {null}
      </SheetSurface>
    </SheetModal>
  );
}

function makeStyles(colors: ThemeColors) {
  return StyleSheet.create({
    body: {
      backgroundColor: colors.surface,
      borderTopColor: colors.border,
      borderTopWidth: StyleSheet.hairlineWidth,
      flex: 1,
      minHeight: 0,
      overflow: 'hidden',
    },
    closeButton: {
      alignItems: 'center',
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      height: 36,
      justifyContent: 'center',
      width: 36,
    },
    pressed: {
      opacity: 0.72,
    },
  });
}
