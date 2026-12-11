import { useEffect, useState } from 'react';
import { Platform, ScrollView, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import type { MobilePluginPublishRequest, PublisherMember } from '@cindy/device-link';
import { VISIBILITY_AUDIENCE_MAX_ITEMS, VISIBILITY_AUDIENCE_EMAIL_MAX_LENGTH } from '@cindy/plugin-protocol';
import { Text, TextInput } from '@/components/AppText';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { useAuth } from '@/auth/AuthContext';
import { AUTH_API_BASE_URL } from '@/config/env';
import { readPluginPublishDraft, savePluginPublishDraft, type PluginPublishDraft } from './interactionDraftStore';
import { SheetModal } from './SheetModal';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { fontWeight, radius, spacing, textStyles, useTheme } from '@/theme';

type Department = { id: string; name: string; parentId: string | null };
type Group = 'departmentIds' | 'membershipIds' | 'emails' | 'roles';

function memberName(member: PublisherMember) {
  const name = member.displayName || member.email || member.membershipId;
  const detail = member.department?.name || member.email;
  return detail && detail !== name ? `${name} · ${detail}` : name;
}

export function PluginPublishConfirmCard({ sessionId, request, busy, onDecision }: {
  sessionId: string;
  request: MobilePluginPublishRequest;
  busy: boolean;
  onDecision(decision: Record<string, unknown>): void;
}) {
  const { facts, audience } = request;
  const { apiFetch } = useAuth();
  const { t } = useTranslation();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const body = { ...textStyles.bodySmall, color: colors.textSecondary };
  const [open, setOpen] = useState(true);
  const copy = 'interaction.pluginPublish';
  const initial = audience.kind === 'editable' ? audience.initial : undefined;
  const [draft, setDraft] = useState<PluginPublishDraft>(() => readPluginPublishDraft(sessionId, request.requestId) ?? {
    specified: initial?.type === 'matchAny',
    selection: initial?.type === 'matchAny' ? initial : { type: 'matchAny' },
    memberNames: new Map(audience.kind === 'editable' ? audience.members.map(member => [member.membershipId, memberName(member)]) : []),
  });
  const { specified, selection, memberNames } = draft;
  const updateDraft = (next: PluginPublishDraft) => {
    savePluginPublishDraft(sessionId, request.requestId, next);
    setDraft(next);
  };
  const [departments, setDepartments] = useState<Department[]>([]);
  const [matches, setMatches] = useState<PublisherMember[]>([]);
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(25);
  const [retry, setRetry] = useState(0);
  const [departmentError, setDepartmentError] = useState(false);
  const [searchError, setSearchError] = useState(false);
  const search = query.trim();
  useEffect(() => {
    if (!specified) return;
    const controller = new AbortController();
    setDepartmentError(false);
    void apiFetch<{ departments: Department[] }>('/api/me/skill-audience-departments',
      { baseUrl: AUTH_API_BASE_URL, signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) setDepartments(result.departments);
    }).catch(() => { if (!controller.signal.aborted) setDepartmentError(true); });
    return () => controller.abort();
  }, [specified, apiFetch, retry]);
  useEffect(() => {
    setMatches([]);
    setSearchError(false);
    setLimit(25);
    if (!specified || !search || search.length > 254) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void apiFetch<{ members: Array<PublisherMember & { active: boolean }> }>(
        '/api/me/colleagues?q=' + encodeURIComponent(search), { baseUrl: AUTH_API_BASE_URL, signal: controller.signal },
      ).then(result => {
        if (!controller.signal.aborted) setMatches(result.members.filter(member => member.active));
      }).catch(() => { if (!controller.signal.aborted) setSearchError(true); });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [specified, search, apiFetch, retry]);

  const toggle = (group: Group, id: string, name?: string) => {
    const ids = selection[group] ?? [];
    updateDraft({
      ...draft,
      selection: { ...selection, [group]: ids.includes(id) ? ids.filter(value => value !== id) : [...ids, id] },
      memberNames: name ? new Map(memberNames).set(id, name) : memberNames,
    });
  };
  const groups: Group[] = ['departmentIds', 'membershipIds', 'emails', 'roles'];
  const selectedCount = groups.reduce((n, group) => n + (selection[group]?.length ?? 0), 0);
  const overLimit = groups.some(group => (selection[group]?.length ?? 0) > VISIBILITY_AUDIENCE_MAX_ITEMS);
  const canConfirm = audience.kind === 'locked' || (audience.kind === 'editable' && (!specified || (selectedCount > 0 && !overLimit)));
  const action = (label: string, onPress: () => void, active = false, key = label) => (
    <MainWindowActionButton key={key} numberOfLines={2} action={{ label, active, disabled: busy, onPress }} />
  );
  const departmentById = new Map(departments.map(item => [item.id, item]));
  const departmentName = (id: string) => {
    const dept = departmentById.get(id);
    const parent = dept?.parentId ? departmentById.get(dept.parentId) : null;
    return dept ? [dept.name, parent?.name].filter(Boolean).join(' · ') : id;
  };
  const filtered = departments.filter(item => item.name.toLowerCase().includes(search.toLowerCase()));
  const email = search.toLowerCase();
  const title = t(copy + '.confirmTitle', { name: facts.name });
  return <>
    {action(title, () => setOpen(true))}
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
            {action(t(copy + '.all'), () => updateDraft({ ...draft, specified: false }), !specified)}
            {action(t(copy + '.specified'), () => updateDraft({ ...draft, specified: true }), specified)}
            {specified && <View style={{ gap: spacing.xs }}>
              {audience.unresolved.map(item => <Text style={body} key={item.kind + item.text}>{item.text} · {t(copy + '.' + (item.reason === 'ambiguous' ? 'ambiguous' : 'notFound'))}</Text>)}
              <Text style={body}>{t(copy + '.selected', { count: selectedCount })}</Text>
              {groups.flatMap(group => (selection[group] ?? []).map(id => {
                const name = group === 'departmentIds' ? departmentName(id) : group === 'membershipIds' ? memberNames.get(id) || id :
                  group === 'roles' ? t(copy + '.roleLabels.' + id) : id;
                return action(t(copy + '.remove', { name }), () => toggle(group, id), true, group + id);
              }))}
              {overLimit && <Text style={body}>{t(copy + '.tooMany', { kind: t(copy + '.specified'), max: VISIBILITY_AUDIENCE_MAX_ITEMS,
                count: Math.max(...groups.map(group => selection[group]?.length ?? 0)) })}</Text>}
              <TextInput accessibilityLabel={t(copy + '.search')} placeholder={t(copy + '.search')} value={query}
                autoCapitalize="none" onChangeText={setQuery} style={{ color: colors.textPrimary, minHeight: 44 }} />
              {(departmentError || searchError) && <>
                <Text style={body}>{t(copy + '.loadFailed')}</Text>
                {action(t(copy + '.retry'), () => setRetry(value => value + 1))}
              </>}
              {matches.length > 0 && <Text style={body}>{t(copy + '.members')}</Text>}
              {matches.map(member => action(memberName(member), () => toggle('membershipIds', member.membershipId, memberName(member)), selection.membershipIds?.includes(member.membershipId), 'member:' + member.membershipId))}
              {email.length <= VISIBILITY_AUDIENCE_EMAIL_MAX_LENGTH && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && action(t(copy + '.addEmail', { email }),
                () => toggle('emails', email), selection.emails?.includes(email))}
              {filtered.length > 0 && <Text style={body}>{t(copy + '.departments')}</Text>}
              {filtered.slice(0, limit).map(department => action(departmentName(department.id),
                () => toggle('departmentIds', department.id), selection.departmentIds?.includes(department.id), 'department:' + department.id))}
              {filtered.length > limit && action(t(copy + '.loadMore'), () => setLimit(value => value + 25))}
            </View>}
          </>}
        </ScrollView>
        <View style={{ flexDirection: 'row', gap: spacing.sm }}>
          <MainWindowActionButton action={{ label: t(copy + '.cancel'), disabled: busy,
            onPress: () => onDecision({ kind: request.kind, confirmed: false }) }} />
          <MainWindowActionButton action={{ testID: 'interaction.publish.confirm', label: t(copy + '.confirm'), tone: 'primary', disabled: busy || !canConfirm,
            onPress: () => onDecision({ kind: request.kind, confirmed: true,
              ...(audience.kind === 'editable' ? { visibilityAudience: specified ? selection : { type: 'all' } } : {}) }) }} />
        </View>
      </View>
    </SheetModal>
  </>;
}
