import { PhoneInbox } from './PhoneInbox';
import { useEffect, useRef, useState } from 'react';
import { Alert, KeyboardAvoidingView, Platform, Pressable, ScrollView, type ScrollViewInstance, StyleSheet, View } from 'react-native';
import { randomUUID } from 'expo-crypto';
import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ArrowUp, ChevronRight, History, Inbox, Plus, Settings2, Smartphone, Square, Trash2 } from 'lucide-react-native';
import { Text, TextInput } from '@/components/AppText';
import { goBackGuarded } from '@/utils/backGuard';
import { SimpleStackHeader, simpleScrollScreenSafeAreaEdges } from '@/platform/chrome';
import { useTheme, textStyles, spacing, radius, fontWeight, iconSize } from '@/theme';
import { usePhoneHost } from './PhoneHost';
import { readPhoneModel, type PhoneModel } from './runtime';
import { control } from './control';
import type { PhoneTask } from './tasks';

export function PhoneEntry({ onPress }: { onPress(): void }) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  return <Pressable testID="phone.entry" accessibilityRole="button" onPress={onPress}
    style={({ pressed }) => [styles.entry, pressed && { backgroundColor: colors.surfaceChip }]}>
    <Smartphone size={iconSize.xl} color={colors.textSecondary} />
    <Text style={[styles.grow, textStyles.body, { color: colors.textPrimary }]}>{t('home.phone.title')}</Text>
    <ChevronRight size={iconSize.md} color={colors.textTertiary} />
  </Pressable>;
}

const emptyConfig = { baseUrl: '', apiKey: '', model: '' };
function Settings({ config, save }: { config: PhoneModel | null; save(next: PhoneModel | null): Promise<boolean> }) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const [form, setForm] = useState<PhoneModel>(config ?? emptyConfig);
  const [invalid, setInvalid] = useState(false);
  function submit() {
    const next = !form.baseUrl.trim() && !form.apiKey.trim() && form.model.trim()
      ? { ...emptyConfig, model: form.model.trim() } : readPhoneModel(form, __DEV__);
    setInvalid(!next);
    if (next) void save(next);
  }
  return <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
    <Text style={[textStyles.subtitle, { color: colors.textPrimary }]}>Pi · {t('models.picker.title')}</Text>
    <Text style={[textStyles.bodySmall, { color: colors.textSecondary }]}>{t('home.phone.intro')}</Text>
    {(['model', 'baseUrl', 'apiKey'] as const).map(field => {
      const label = field === 'model' ? t('home.phone.model') : field === 'baseUrl' ? t('home.phone.endpoint') : 'API Key';
      return <TextInput key={field} accessibilityLabel={label} testID={'phone.' + field} placeholder={label}
        style={[styles.input, { color: colors.textPrimary, backgroundColor: colors.surfaceChip }]}
        placeholderTextColor={colors.textPlaceholder} value={form[field]} autoCapitalize="none" autoCorrect={false}
        secureTextEntry={field === 'apiKey'} maxLength={field === 'model' ? 128 : 512}
        onChangeText={value => setForm(old => ({ ...old, [field]: value,
          ...(field === 'baseUrl' && value !== old.baseUrl ? { apiKey: '' } : {}) }))} />;
    })}
    {invalid && <Text style={{ color: colors.statusError }}>{t('home.phone.invalid')}</Text>}
    <Pressable accessibilityRole="button" testID="phone.save" onPress={submit} style={[styles.save, { backgroundColor: colors.cta }]}>
      <Text style={[styles.strong, { color: colors.ctaText }]}>{t('devices.common.save')}</Text>
    </Pressable>
    {control?.available && <Pressable accessibilityRole="button" onPress={() => control?.settings()} style={styles.row}>
      <Smartphone size={iconSize.lg} color={colors.textPrimary} />
      <Text style={[styles.grow, { color: colors.textPrimary }]}>{t('home.phone.access')}</Text>
      <ChevronRight size={iconSize.md} color={colors.textTertiary} />
    </Pressable>}
    {config && <Pressable onPress={() => { void save(null); setForm(emptyConfig); }} style={styles.save}>
      <Text style={{ color: colors.statusError }}>{t('shared.clear')}</Text>
    </Pressable>}
  </ScrollView>;
}

export default function PhoneScreen() {
  const router = useRouter();
  const { t } = useTranslation();
  const { colors } = useTheme();
  const host = usePhoneHost();
  const [mode, setMode] = useState<'chat' | 'list' | 'settings' | 'inbox'>('chat');
  const [id, setId] = useState(() => host?.running || randomUUID());
  const [text, setText] = useState('');
  const scroll = useRef<ScrollViewInstance>(null);
  const task = host?.tasks.find(item => item.id === id);
  const running = !!host?.running;
  const settings = !host?.config || mode === 'settings';
  const title = t('home.phone.title');
  const muted = { color: colors.textSecondary };
  const normal = { color: colors.textPrimary };
  function open(next?: PhoneTask) {
    setId(next?.id ?? randomUUID());
    setMode('chat');
    setText('');
  }
  useEffect(() => {
    if (host?.running === id) scroll.current?.scrollToEnd({ animated: false });
  }, [task, host?.running, id]);
  function send() {
    if (running || !text.trim() || !host || host.sendingReceipt) return;
    const question = text.trim();
    setText('');
    void host.send(task ?? { id, turns: [] }, question);
  }
  const back = () => mode === 'chat' ? goBackGuarded(router) : setMode('chat');
  return <SafeAreaView edges={simpleScrollScreenSafeAreaEdges()} style={[styles.grow, { backgroundColor: colors.surface }]}>
    <SimpleStackHeader title={title} onBack={back} />
    {host?.error && <Text style={[styles.error, { color: colors.statusError }]}>{t('home.phone.failed')}</Text>}
    {!host?.ready ? null : <KeyboardAvoidingView style={styles.grow} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      {settings ? <Settings config={host.config} save={async next => {
        const ok = await host.save(next);
        if (ok) open();
        return ok;
      }} /> : <>
        <View style={styles.toolbar}>
          <Pressable style={[styles.row, styles.grow]} disabled={running || host.sendingReceipt} testID="phone.settings"
            accessibilityLabel={t('settings.title')} accessibilityRole="button" onPress={() => setMode('settings')}>
            <Settings2 size={iconSize.lg} color={colors.textSecondary} />
            <Text numberOfLines={1} style={[styles.grow, textStyles.bodySmall, muted]}>{'Pi · ' + host.config?.model}</Text>
          </Pressable>
          <Pressable hitSlop={8} testID="phone.inbox" accessibilityRole="button" accessibilityLabel={t('home.phone.inbox')} onPress={() => setMode('inbox')}>
            <Inbox size={iconSize.xl} color={colors.textPrimary} />
          </Pressable>
          <Pressable hitSlop={8} accessibilityRole="button" accessibilityLabel={t('home.drawer.openA11y')} onPress={() => setMode('list')}>
            <History size={iconSize.xl} color={colors.textPrimary} />
          </Pressable>
          <Pressable hitSlop={8} accessibilityRole="button" accessibilityLabel={t('composer.incomingShare.newTask')} onPress={() => open()}>
            <Plus size={iconSize.xl} color={colors.textPrimary} />
          </Pressable>
        </View>
        {mode === 'inbox' ? <PhoneInbox onOpen={open} /> : mode === 'list' ? <ScrollView contentContainerStyle={styles.content}>
          {!host.tasks.length && <Text style={muted}>{t('home.drawer.empty')}</Text>}
          {host.tasks.map(item => <View key={item.id} style={styles.row}>
            <Pressable style={styles.grow} onPress={() => open(item)}>
              <Text numberOfLines={2} style={[textStyles.body, normal]}>{item.turns[0]?.question}</Text>
              <Text style={[textStyles.caption, muted]}>{item.source && !item.source.acknowledged
                ? t('home.phone.pending') : new Date(item.turns[0].time).toLocaleString()}</Text>
            </Pressable>
            <Pressable disabled={running || host.sendingReceipt} accessibilityLabel={t('session.common.delete')} hitSlop={10} onPress={() =>
              Alert.alert(t('session.common.delete'), item.turns[0].question, [{ text: t('shared.cancel') },
                { text: t('session.common.delete'), style: 'destructive', onPress: () => void host.remove(item.id) }])}>
              <Trash2 size={iconSize.lg} color={colors.textSecondary} />
            </Pressable>
          </View>)}
        </ScrollView> : <>
          <ScrollView style={styles.grow} ref={scroll} contentContainerStyle={styles.content}>
            {!task && <View style={styles.empty}><Smartphone size={iconSize.display} color={colors.textSecondary} />
              <Text style={[textStyles.title, normal]}>{t('home.phone.input')}</Text>
              <Text style={[textStyles.bodySmall, styles.center, muted]}>{t('home.phone.intro')}</Text>
            </View>}
            {task?.source && !task.source.acknowledged && !running &&
              <Pressable disabled={host.sendingReceipt} onPress={() => void host.retryReceipt(task).then(ok => {
                if (!ok) Alert.alert(t('home.phone.offline'));
              })}><Text style={muted}>
                {t('home.phone.pending')} · {t('home.phone.sync')}</Text></Pressable>}
            {task?.turns.map(turn => <View key={turn.time} style={styles.turn}>
              <Text selectable style={[styles.question, normal, { backgroundColor: colors.surfaceChip }]}>{turn.question}</Text>
              {!!turn.tools.length && <Text style={[textStyles.caption, muted]}>{turn.tools.join(' · ')}</Text>}
              {!!turn.answer && <Text testID="phone.answer" selectable style={[textStyles.bodyRelaxed, normal]}>{turn.answer}</Text>}
              {turn.state !== 'done' && <Text style={[textStyles.bodySmall, muted]}>{turn.state === 'running' ? t('home.phone.run')
                : turn.state === 'interrupted' ? t('home.phone.interrupted') : turn.state === 'stopped' ? t('home.phone.stopped') : t('home.phone.failed')}</Text>}
            </View>)}
          </ScrollView>
          <View style={[styles.composer, { backgroundColor: colors.surfaceChip }]}>
            <TextInput testID="phone.question" style={[styles.grow, textStyles.body, styles.questionInput, normal]}
              value={text} onChangeText={setText} maxLength={12000} placeholder={t('home.phone.input')}
              placeholderTextColor={colors.textPlaceholder} multiline />
            <Pressable accessibilityRole="button" testID="phone.send" disabled={host.sendingReceipt || (!running && !text.trim())}
              accessibilityLabel={running ? t('session.common.stopRun') : t('composer.holdToTalk.send')}
              onPress={running ? host.stop : send} style={[styles.send, { backgroundColor: colors.cta }]}>
              {running ? <Square size={iconSize.lg} color={colors.ctaText} /> : <ArrowUp size={iconSize.xl} color={colors.ctaText} />}
            </Pressable>
          </View>
        </>}
      </>}
    </KeyboardAvoidingView>}
  </SafeAreaView>;
}

const styles = StyleSheet.create({
  grow: { flex: 1 }, center: { textAlign: 'center' },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, minHeight: 44 },
  entry: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, paddingHorizontal: spacing.lg, minHeight: 48 },
  content: { padding: spacing.lg, gap: spacing.lg, flexGrow: 1 },
  turn: { gap: spacing.sm }, error: { padding: spacing.md },
  strong: { ...textStyles.body, fontWeight: fontWeight.semibold },
  save: { alignItems: 'center', borderRadius: radius.container, padding: spacing.md },
  input: { ...textStyles.body, padding: spacing.md, borderRadius: radius.container, minHeight: 48 },
  empty: { flex: 1, justifyContent: 'center', alignItems: 'center', gap: spacing.md, paddingHorizontal: spacing.xl },
  toolbar: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: spacing.lg, gap: spacing.xl, minHeight: 48 },
  question: { ...textStyles.body, alignSelf: 'flex-end', padding: spacing.md, borderRadius: radius.container, maxWidth: '90%' },
  questionInput: { maxHeight: 140, minHeight: 40, paddingHorizontal: spacing.sm },
  composer: { margin: spacing.md, padding: spacing.sm, borderRadius: radius.container, gap: spacing.md,
    flexDirection: 'row', alignItems: 'center' },
  send: { width: 40, height: 40, borderRadius: radius.pill, justifyContent: 'center', alignItems: 'center' },
});
