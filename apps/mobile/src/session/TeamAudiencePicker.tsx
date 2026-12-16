import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';
import {
  audienceEmailCandidate, audienceOverLimit, departmentParentName, draftItemCount, indexDepartments, isDepartmentCovered, isMemberCovered,
  memberDetail, memberLabel, removeRole, toggleDepartment, toggleEmail, toggleMember,
  type AudienceDepartment, type AudienceDraft, type AudienceMember,
} from '@cindy/plugin-protocol/audience-draft';
import { Text, TextInput } from '@/components/AppText';
import { MainWindowActionButton } from '@/components/MobilePrimitives';
import { useAuth } from '@/auth/AuthContext';
import { AUTH_API_BASE_URL } from '@/config/env';
import { spacing, textStyles, useTheme } from '@/theme';

function memberName(member: AudienceMember) {
  const parts = new Set([memberLabel(member), memberDetail(member), member.email]);
  return [...parts].filter(Boolean).join(' · ');
}

export function TeamAudiencePicker({ draft, onChange, disabled }: {
  draft: AudienceDraft;
  onChange(draft: AudienceDraft): void;
  disabled: boolean;
}) {
  const { apiFetch } = useAuth();
  const { t } = useTranslation();
  const { colors } = useTheme();
  const body = { ...textStyles.bodySmall, color: colors.textSecondary };
  const copy = 'interaction.pluginPublish';
  const specified = draft.mode === 'matchAny';
  const [departments, setDepartments] = useState<AudienceDepartment[]>([]);
  const [matches, setMatches] = useState<AudienceMember[] | null>(null);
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
    void apiFetch<{ departments: AudienceDepartment[] }>('/api/me/skill-audience-departments',
      { baseUrl: AUTH_API_BASE_URL, signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) setDepartments(result.departments);
    }).catch(() => { if (!controller.signal.aborted) setDepartmentError(true); });
    return () => controller.abort();
  }, [specified, apiFetch, retry]);
  useEffect(() => {
    setMatches(null);
    setSearchError(false);
    setLimit(25);
    if (!specified || !search) return;
    if (search.length > 254) {
      setMatches([]);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void apiFetch<{ members: Array<AudienceMember & { active: boolean }> }>(
        '/api/me/colleagues?q=' + encodeURIComponent(search), { baseUrl: AUTH_API_BASE_URL, signal: controller.signal },
      ).then(result => {
        if (!controller.signal.aborted) setMatches(result.members.filter(member => member.active));
      }).catch(() => { if (!controller.signal.aborted) setSearchError(true); });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [specified, search, apiFetch, retry]);

  const byId = indexDepartments(departments);
  const selected = new Set(draft.departmentIds);
  const limitError = audienceOverLimit(draft);
  const departmentName = (id: string) =>
    [byId.get(id)?.name ?? id, departmentParentName(id, byId)].filter(Boolean).join(' · ');
  const filtered = departments.filter(item => item.name.toLowerCase().includes(search.toLowerCase()));
  const email = audienceEmailCandidate(search, matches, searchError);
  const results = [...new Map(matches?.map(member => [member.membershipId, member])).values()];
  const labelOwners = new Map<string, string | null>();
  for (const member of [...draft.members, ...results]) {
    const label = memberName(member);
    const owner = labelOwners.get(label);
    labelOwners.set(label, owner === undefined || owner === member.membershipId ? member.membershipId : null);
  }
  const memberButton = (member: AudienceMember, removing: boolean) => {
    const name = memberName(member);
    const picked = removing || draft.members.some(item => item.membershipId === member.membershipId);
    const covered = !removing && isMemberCovered(member, selected, byId);
    const ambiguous = !picked && labelOwners.get(name) === null;
    return <MainWindowActionButton key={(removing ? 'remove-member:' : 'member:') + member.membershipId} numberOfLines={0}
      action={{ label: removing ? t(copy + '.remove', { name }) : name, active: picked || covered,
        disabled: disabled || covered || ambiguous, onPress: () => onChange(toggleMember(draft, member, !picked)) }} />;
  };
  const action = (label: string, onPress: () => void, active = false, key = label, covered = false) => (
    <MainWindowActionButton key={key} numberOfLines={2} action={{ label, active: active || covered, disabled: disabled || covered, onPress }} />
  );
  const remove = (name: string, key: string, next: () => AudienceDraft) =>
    action(t(copy + '.remove', { name }), () => onChange(next()), true, key);
  return <>
    {action(t(copy + '.all'), () => onChange({ ...draft, mode: 'all' }), !specified)}
    {action(t(copy + '.specified'), () => onChange({ ...draft, mode: 'matchAny' }), specified)}
    {specified && <View style={{ gap: spacing.xs }}>
      <Text style={body}>{t(copy + '.selected', { count: draftItemCount(draft) })}</Text>
      {draft.departmentIds.map(id => remove(departmentName(id), 'remove-dept:' + id, () => toggleDepartment(draft, id, false, byId)))}
      {draft.members.map(member => memberButton(member, true))}
      {draft.emails.map(value => remove(value, 'remove-email:' + value, () => toggleEmail(draft, value, false)))}
      {draft.roles.map(role => remove(t(copy + '.roleLabels.' + role), 'remove-role:' + role, () => removeRole(draft, role)))}
      {limitError && <Text style={body}>{t(copy + '.tooMany', { ...limitError, kind: t(copy + '.specified') })}</Text>}
      <TextInput accessibilityLabel={t(copy + '.search')} placeholder={t(copy + '.search')} value={query}
        autoCapitalize="none" onChangeText={setQuery} style={{ color: colors.textPrimary, minHeight: 44 }} />
      {(departmentError || searchError) && <>
        <Text style={body}>{t(copy + '.loadFailed')}</Text>
        {action(t(copy + '.retry'), () => setRetry(value => value + 1))}
      </>}
      {!!matches?.length && <Text style={body}>{t(copy + '.members')}</Text>}
      {results.map(member => memberButton(member, false))}
      {email &&
        action(t(copy + '.addEmail', { email }), () => onChange(toggleEmail(draft, email, !draft.emails.includes(email))), draft.emails.includes(email))}
      {filtered.length > 0 && <Text style={body}>{t(copy + '.departments')}</Text>}
      {filtered.slice(0, limit).map(({ id }) => action(departmentName(id),
        () => onChange(toggleDepartment(draft, id, !selected.has(id), byId)), selected.has(id), 'department:' + id,
        isDepartmentCovered(id, selected, byId)))}
      {filtered.length > limit && action(t(copy + '.loadMore'), () => setLimit(value => value + 25))}
    </View>}
  </>;
}
