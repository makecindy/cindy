/**
 * + 面板的「协同模式」子视图（会话页与新建任务页共用）。
 *
 *  - OrcaWorkerFormView：开启协同 / 新建 Worker 的表单。一张卡片里从上到下是角色、交给它的
 *    第一件事，以及与聊天输入框同序的一行工具（左边只有图标的权限，右边模型）；运行设备等不常改的
 *    收在「更多设置」里。提交按钮由页面放在 ContextSheet 的 footer 槽。
 *  - OrcaTeamPanelView：Lead 任务的 Worker 列表 + 新建 / 结束协同。
 *  - OrcaWorkerManageView：单个 Worker 的状态摘要与编排操作。
 *  - OrcaWorkerDispatchView：以 Lead 身份向指定 Worker 派发任务。
 *  - OrcaWorkerEditView：修改 Worker 角色与团队内标识。
 *
 * 全部只用 ContextSheet 的跨平台原语拼装，iOS 原生面板与 Android 面板共用本文件。团队真身和
 * 角色清单都在被控端，这里只渲染镜像并回调页面。
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Platform, Pressable, View } from 'react-native';
import {
  Archive,
  ChevronDown,
  ChevronUp,
  CirclePause,
  CircleStop,
  Ellipsis,
  MessageSquare,
  Pencil,
  Send,
  UserPlus,
} from 'lucide-react-native';
import {
  ORCA_WORKER_LABEL_MAX_LENGTH,
  ORCA_WORKER_ROLE_MAX_LENGTH,
  orcaWorkerSlotState,
  type OrcaCollaborationSettings,
  type OrcaTeamWorker,
  type OrcaWorkerAgentKind,
  type OrcaWorkerPermissionMode,
} from '@cindy/maker-shared/orca-team';
import { Text } from '@/components/AppText';
import {
  ContextSheetChipRow,
  ContextSheetChoiceRow,
  ContextSheetError,
  ContextSheetGroup,
  ContextSheetInfoCard,
  ContextSheetNote,
  ContextSheetRow,
  ContextSheetSelectRow,
  ContextSheetTextField,
} from '@/session/ContextSheet';
import {
  isAbsoluteOrcaWorkerDir,
  orcaAgentLabel,
  orcaWorkerDisplayName,
  orcaWorkerStatusLabel,
  summarizeOrcaTeamBar,
  type OrcaWorkerFormValue,
} from '@/session/orcaTeam';
import { orcaRoleDisplayName } from '@/session/orcaWorkerRoles';
import { permissionAccentColor, permissionPresentation } from '@/session/permissionPresentation';
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  pluginEngineModelName,
  usePluginEngineFor,
} from '@/session/pluginEngines';
import {
  fontWeight,
  iconSize,
  iconStroke,
  lineHeight,
  radius,
  spacing,
  typeScale,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from '@/theme';
import type { OrcaExecutionDeviceView, OrcaWorkerPermissionPreference } from '@cindy/device-link';
import type { OrcaWorkerEditDraft } from '@/session/useSessionOrcaCollab';

/** iOS 的下拉行(Picker menu)自带行名、分段控件选项自明;Android 的药丸 / 选择行没有行名,要靠分组标题。 */
const ROW_NAMES_ITSELF = Platform.OS === 'ios';

/** 角色名 1–32 个字符；选了其他运行设备并指定目录时，目录必须是绝对路径。 */
export function canSubmitOrcaWorkerForm(form: OrcaWorkerFormValue): boolean {
  const role = form.role.trim();
  return role.length > 0 && role.length <= ORCA_WORKER_ROLE_MAX_LENGTH
    && (!form.executionDeviceId || form.remoteDirMode !== 'path' || isAbsoluteOrcaWorkerDir(form.remoteDir ?? ''));
}

export interface OrcaWorkerFormViewProps {
  deviceId?: string | null;
  form: OrcaWorkerFormValue;
  /** 正在添加角色：加号选中，下面出现角色名输入。 */
  customRoleMode: boolean;
  /** 这一排列出的角色(任务所在电脑上的清单，最近使用在前)。 */
  roles: readonly string[];
  /** 电脑上的清单已读到：可以添加角色、长按移除。读不到时只列内置角色。 */
  rolesEditable: boolean;
  /** 点一个角色；null = 加号。任务、权限和模型的带出由页面处理。 */
  onSelectRole(role: string | null): void;
  /** 长按一个角色：页面确认后移除。 */
  onRemoveRole(role: string): void;
  onChange(patch: Partial<OrcaWorkerFormValue>): void;
  /** 切 Agent 交给页面:带出该 Agent 上次记住的模型 / 推理强度 / Fast。 */
  onAgentChange(agent: OrcaWorkerAgentKind): void;
  /** 权限切换交给页面:进入完全访问前需要确认。 */
  onPermissionChange(mode: OrcaWorkerPermissionMode): void;
  permissionPreference?: OrcaWorkerPermissionPreference | null;
  onRestoreDefaultPermission?(): void;
  agents: readonly OrcaWorkerAgentKind[];
  onPickModel(): void;
  onPickDirectory(): void;
  busy: boolean;
  /** 卡片下方的一句说明(开启协同时介绍 Lead 与 Worker 的分工)。 */
  description?: string | null;
  /** 入口暂不可用等提示；有则替代说明。 */
  notice?: string | null;
  error?: string | null;
  executionDevices?: readonly OrcaExecutionDeviceView[];
  executionDevicesLoading?: boolean;
  executionDevicesError?: string | null;
}

export function OrcaWorkerFormView({
  deviceId,
  form,
  customRoleMode,
  roles,
  rolesEditable,
  onSelectRole,
  onRemoveRole,
  onChange,
  onAgentChange,
  onPermissionChange,
  permissionPreference,
  onRestoreDefaultPermission,
  agents,
  onPickModel,
  onPickDirectory,
  busy,
  description,
  notice,
  error,
  executionDevices = [],
  executionDevicesLoading = false,
  executionDevicesError,
}: OrcaWorkerFormViewProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const [moreOpen, setMoreOpen] = useState(false);
  const selectedPluginEngine = usePluginEngineFor(
    form.agent === 'acp' ? deviceId : null,
    form.agent === 'acp' ? form.model?.providerId : null,
    form.agentDeviceId,
  );
  const modelLabel = form.modelGroup?.name
    ?? (form.agent === 'acp'
      ? [
          selectedPluginEngine?.name ?? t('models.pluginEngines.genericName'),
          form.model?.id && form.model.id !== PLUGIN_ENGINE_DEFAULT_MODEL
            ? (pluginEngineModelName(selectedPluginEngine, form.model.id) ?? form.model.id)
            : t('models.pluginEngines.defaultModel'),
        ].filter(Boolean).join(' · ')
      : form.model?.id)
    ?? `${orcaAgentLabel(form.agent)} · ${t('session.collab.modelDefault')}`;
  const permission = permissionPresentation(form.permissionMode);
  const defaultModeLabel = permissionPreference
    ? t(permissionPreference.defaultMode === 'auto' ? 'session.collab.permissionAuto' : 'session.collab.permissionFull')
    : null;
  const remoteDirInvalid = form.remoteDirMode === 'path' && !!form.remoteDir && !isAbsoluteOrcaWorkerDir(form.remoteDir);
  const executionDeviceMissing = !!form.executionDeviceId
    && !executionDevices.some((device) => device.deviceId === form.executionDeviceId && device.supported);
  // 收起的设置里有需要处理的问题时展开，不让提交按钮无故点不了。
  const showMore = moreOpen || remoteDirInvalid || executionDeviceMissing || !!executionDevicesError;
  const supportedRemoteCount = executionDevices.filter((device) => device.supported).length;
  const executionDeviceName = form.executionDeviceId
    ? executionDevices.find((device) => device.deviceId === form.executionDeviceId)?.name ?? t('session.collab.deviceUnavailable')
    : supportedRemoteCount > 0
      ? t('session.collab.moreSettingsRemoteHint', { count: supportedRemoteCount })
      : undefined;
  const MoreIcon = showMore ? ChevronUp : ChevronDown;
  const title = (label: string) => (ROW_NAMES_ITSELF ? '' : label);
  return (
    <>
      <ContextSheetGroup footer={notice ?? description} label="">
        <ContextSheetChipRow
          add={rolesEditable ? {
            label: t('session.collab.addRole'),
            onPress: () => onSelectRole(null),
            selected: customRoleMode,
          } : undefined}
          chips={roles.map((role) => ({ id: role, label: orcaRoleDisplayName(role) }))}
          disabled={busy}
          label={t('session.collab.roleLabel')}
          longPressHint={t('session.collab.removeRoleHint')}
          onChange={onSelectRole}
          onLongPress={rolesEditable ? onRemoveRole : undefined}
          testID="collab.roleOptions"
          value={customRoleMode ? null : form.role}
        />
        {customRoleMode ? (
          <ContextSheetTextField
            accessibilityLabel={t('session.collab.roleLabel')}
            autoFocus
            disabled={busy}
            maxLength={ORCA_WORKER_ROLE_MAX_LENGTH}
            onChange={(role) => onChange({ role })}
            placeholder={t('session.collab.roleLabel')}
            testID="collab.customRoleInput"
            value={form.role}
          />
        ) : null}
        <ContextSheetTextField
          accessibilityLabel={t('session.collab.initialTaskLabel')}
          disabled={busy}
          multiline
          onChange={(initialTask) => onChange({ initialTask })}
          placeholder={t('session.collab.initialTaskPlaceholder')}
          testID="collab.initialTaskInput"
          // 与聊天输入框同序：左边是只有图标的权限，右边是模型。
          toolbar={{
            action: {
              accessibilityLabel: t('session.new.modelAccessibility', { model: modelLabel }),
              // iOS 原生 sheet 不能叠开:先收起 + 面板再打开模型选择器。
              dismissBeforePress: true,
              label: modelLabel,
              onPress: onPickModel,
              testID: 'collab.modelRow',
            },
            menu: {
              accessibilityLabel: t('models.picker.permissionModeAccessibility', {
                mode: form.followPermissionDefault && defaultModeLabel
                  ? t('session.collab.permissionFollowingDefault', { mode: defaultModeLabel }) : permission.label,
              }),
              icon: (
                <permission.Icon
                  color={permissionAccentColor(permission.accent, colors)}
                  size={iconSize.sm}
                  strokeWidth={iconStroke.regular}
                />
              ),
              onChange: (mode) => {
                if (mode === 'followDefault') onRestoreDefaultPermission?.();
                else onPermissionChange(mode as OrcaWorkerPermissionMode);
              },
              options: [
                { id: 'auto', label: t('session.collab.permissionAuto') },
                { id: 'bypassPermissions', label: t('session.collab.permissionFull') },
                ...(defaultModeLabel && onRestoreDefaultPermission ? [{
                  id: 'followDefault',
                  label: t(form.followPermissionDefault
                    ? 'session.collab.permissionFollowingDefault' : 'session.collab.permissionRestoreDefault', { mode: defaultModeLabel }),
                }] : []),
              ],
              testID: 'collab.permissionOptions',
              value: form.followPermissionDefault ? 'followDefault' : form.permissionMode,
            },
          }}
          value={form.initialTask}
        />
      </ContextSheetGroup>
      <ContextSheetGroup label="">
        <ContextSheetRow
          label={t('session.collab.moreSettings')}
          onPress={() => setMoreOpen(!showMore)}
          testID="collab.moreSettings"
          trailing={<MoreIcon color={colors.textTertiary} size={iconSize.lg} strokeWidth={iconStroke.regular} />}
          trailingSize={iconSize.lg}
          value={showMore ? undefined : executionDeviceName}
        />
      </ContextSheetGroup>
      {showMore ? (
        <>
          <ContextSheetGroup label={title(t('session.collab.agentLabel'))}>
            <ContextSheetChoiceRow
              disabled={busy || agents.length < 2}
              label={t('session.collab.agentLabel')}
              onChange={onAgentChange}
              options={agents.map((agent) => ({ id: agent, label: orcaAgentLabel(agent) }))}
              testID="collab.agentOptions"
              value={form.agent === 'acp' ? ('' as OrcaWorkerAgentKind) : form.agent}
            />
          </ContextSheetGroup>
          {/* 工作电脑与模型电脑独立选择。 */}
          {(executionDevices.length > 0 || form.executionDeviceId) ? (
            <ContextSheetGroup label={title(t('session.collab.executionDeviceLabel'))}>
              <ContextSheetSelectRow
                disabled={busy || executionDevicesLoading}
                label={t('session.collab.executionDeviceLabel')}
                options={[
                  { id: '__lead__', label: t('session.collab.leadComputer') },
                  ...(form.executionDeviceId && !executionDevices.some((device) => device.deviceId === form.executionDeviceId)
                    ? [{ id: form.executionDeviceId, label: t('session.collab.deviceUnavailable'), disabled: true }]
                    : []),
                  ...executionDevices.map((device) => ({
                    id: device.deviceId,
                    label: device.name,
                    detail: t(device.supported ? 'session.collab.deviceOnline' : 'session.collab.deviceNeedsUpdate'),
                    disabled: !device.supported,
                  })),
                ]}
                value={form.executionDeviceId ?? '__lead__'}
                onChange={(id) => onChange({ executionDeviceId: id === '__lead__' ? undefined : id })}
                testID="collab.executionDevice"
              />
            </ContextSheetGroup>
          ) : null}
          {form.executionDeviceId ? (
            <ContextSheetGroup
              footer={form.remoteDirMode === 'path'
                ? t(remoteDirInvalid ? 'session.collab.remoteDirInvalid' : 'session.collab.remoteDirPathHint')
                : undefined}
              footerTone={remoteDirInvalid ? 'error' : 'secondary'}
              label={title(t('session.collab.remoteDirLabel'))}
            >
              <ContextSheetChoiceRow
                disabled={busy}
                label={t('session.collab.remoteDirLabel')}
                options={[
                  { id: 'dialogue', label: t('session.collab.remoteDirChat') },
                  { id: 'path', label: t('session.collab.remoteDirPath') },
                ]}
                value={form.remoteDirMode ?? 'dialogue'}
                onChange={(remoteDirMode) => onChange({ remoteDirMode })}
                testID="collab.remoteDirMode"
              />
              {form.remoteDirMode === 'path' ? (
                <ContextSheetRow
                  label={t('session.new.selectWorkspace')}
                  value={form.remoteDir || t('session.new.chooseOtherFolder')}
                  dismissBeforePress
                  disabled={busy}
                  onPress={onPickDirectory}
                  trailing="chevron"
                  testID="collab.remoteDirPicker"
                />
              ) : null}
            </ContextSheetGroup>
          ) : null}
          {executionDevicesError ? (
            <ContextSheetGroup label={t('session.collab.executionDeviceLabel')}>
              <ContextSheetError text={executionDevicesError} />
            </ContextSheetGroup>
          ) : null}
        </>
      ) : null}
      {error ? (
        <ContextSheetGroup label="">
          <ContextSheetError text={error} testID="collab.formError" />
        </ContextSheetGroup>
      ) : null}
    </>
  );
}

export interface OrcaTeamPanelViewProps {
  readOnly?: boolean;
  deviceId?: string | null;
  workers: readonly OrcaTeamWorker[];
  /** null = 还没读到被控端设置:不在手机上判名额,由被控端裁决。 */
  settings: OrcaCollaborationSettings | null;
  loading: boolean;
  busy: boolean;
  error?: string | null;
  /** 点按:直接打开 Worker 任务。 */
  onWorkerPress(worker: OrcaTeamWorker): void;
  /** 长按或点管理按钮:打开该 Worker 的编排管理视图。 */
  onWorkerLongPress(worker: OrcaTeamWorker): void;
  onCreateWorker(): void;
  onEndTeam(): void;
}

function WorkerStatusDot({
  status,
  compact = false,
  unreachable = false,
}: {
  status: OrcaTeamWorker['status'];
  compact?: boolean;
  unreachable?: boolean;
}) {
  const { colors } = useTheme();
  const color = unreachable
    ? colors.textTertiary
    : status === 'running'
      ? colors.statusAccent
      : status === 'done'
        ? colors.statusDone
        : status === 'error'
          ? colors.statusError
          : colors.textTertiary;
  const dot = (
    <View style={{ width: 8, height: 8, borderRadius: radius.pill, backgroundColor: color }} />
  );
  if (compact) return dot;
  return (
    <View style={{ width: iconSize.lg, alignItems: 'center' }}>
      {dot}
    </View>
  );
}

/** 提炼 Worker 的紧凑模型/引擎摘要（最多 1–2 个短词，避免与 Agent 名重复）。 */
function useWorkerModelSummary(deviceId: string | null | undefined, worker: OrcaTeamWorker): string {
  const { t } = useTranslation();
  const pluginEngine = usePluginEngineFor(
    worker.pluginEngineProviderId ? deviceId : null,
    worker.pluginEngineProviderId ?? null,
    worker.agentDeviceId,
  );
  if (worker.pluginEngineProviderId) {
    const engineName = pluginEngine?.name ?? t('models.pluginEngines.genericName');
    const resolvedModel = worker.model && worker.model !== PLUGIN_ENGINE_DEFAULT_MODEL
      ? (pluginEngineModelName(pluginEngine, worker.model) ?? worker.model)
      : null;
    return [engineName, resolvedModel].filter(Boolean).join(' · ');
  }
  return worker.model?.trim() || orcaAgentLabel(worker.agentKind);
}

function OrcaTeamWorkerRow({
  deviceId,
  worker,
  busy,
  onWorkerPress,
  onWorkerLongPress,
}: {
  deviceId?: string | null;
  worker: OrcaTeamWorker;
  busy: boolean;
  onWorkerPress(worker: OrcaTeamWorker): void;
  onWorkerLongPress?(worker: OrcaTeamWorker): void;
}) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeCollabViewStyles);
  const modelSummary = useWorkerModelSummary(deviceId, worker);
  const unreachable = worker.executionDevice?.reachable === false;
  const detailText = worker.executionDevice
    ? [
        worker.executionDevice.deviceName ?? t('session.collab.otherComputer'),
        unreachable ? t('session.collab.deviceUnreachable') : modelSummary,
      ].filter(Boolean).join(' · ')
    : modelSummary;
  // 不可达时状态未知不显示「空闲」；空闲态用灰色圆点表达，仅活跃/完成/出错显示状态词。
  const showStatusWord = !unreachable && worker.status !== 'idle';
  return (
    <ContextSheetRow
      detail={detailText}
      disabled={busy}
      icon={<WorkerStatusDot status={worker.status} unreachable={unreachable} />}
      label={orcaWorkerDisplayName(worker)}
      onLongPress={onWorkerLongPress && (() => onWorkerLongPress(worker))}
      onPress={() => onWorkerPress(worker)}
      testID={`collab.worker.${worker.workerId}`}
      trailing={(
        <View style={styles.workerTrailing}>
          {showStatusWord ? (
            <Text
              style={[
                styles.workerStatusText,
                worker.status === 'error' ? styles.workerStatusError : undefined,
              ]}
              testID={`collab.workerStatus.${worker.workerId}`}
            >
              {orcaWorkerStatusLabel(worker.status)}
            </Text>
          ) : null}
          {onWorkerLongPress ? (
            <Pressable
              accessibilityLabel={t('session.collab.manageWorkerAccessibility', { name: orcaWorkerDisplayName(worker) })}
              accessibilityRole="button"
              disabled={busy}
              hitSlop={10}
              onPress={(event) => {
                event.stopPropagation?.();
                onWorkerLongPress(worker);
              }}
              style={({ pressed }) => [styles.workerManageBtn, pressed && styles.workerManageBtnPressed]}
              testID={`collab.workerManage.${worker.workerId}`}
            >
              <Ellipsis color={colors.textTertiary} size={iconSize.md} strokeWidth={iconStroke.regular} />
            </Pressable>
          ) : null}
        </View>
      )}
    />
  );
}

export function OrcaTeamPanelView({
  deviceId,
  workers,
  settings,
  loading,
  busy,
  error,
  onWorkerPress,
  onWorkerLongPress,
  onCreateWorker,
  onEndTeam,
  readOnly = false,
}: OrcaTeamPanelViewProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const summary = summarizeOrcaTeamBar(workers);
  const slot = settings ? orcaWorkerSlotState(workers, settings) : 'ok';
  const limitHint = settings && slot === 'hard'
    ? t('session.collab.hardLimitHint', { limit: settings.workerHardLimit })
    : settings && slot === 'soft'
      ? t('session.collab.softLimitHint', { limit: settings.workerSoftLimit })
      : null;
  const workerGroupTitle = summary.running > 0
    ? t('session.collab.workerCountSummary', { count: summary.total, running: summary.running })
    : t('session.collab.workerCountIdle', { count: summary.total });
  return (
    <>
      <ContextSheetGroup label={workerGroupTitle}>
        {workers.map((worker) => (
          <OrcaTeamWorkerRow
            busy={busy}
            deviceId={deviceId}
            key={worker.workerId}
            onWorkerLongPress={readOnly ? undefined : onWorkerLongPress}
            onWorkerPress={onWorkerPress}
            worker={worker}
          />
        ))}
        {workers.length === 0 ? (
          <ContextSheetNote text={loading ? t('session.collab.loading') : t('session.collab.noWorkers')} />
        ) : null}
      </ContextSheetGroup>
      {!readOnly ? (
        <ContextSheetGroup footer={limitHint} label="">
          <ContextSheetRow
            accessibilityHint={limitHint ?? undefined}
            disabled={busy || slot === 'hard'}
            icon={<UserPlus color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.regular} />}
            label={t('session.collab.createWorkerTitle')}
            onPress={onCreateWorker}
            testID="collab.createWorkerRow"
            trailing="chevron"
          />
          <ContextSheetRow
            destructive
            disabled={busy}
            icon={<CircleStop color={colors.destructive} size={iconSize.lg} strokeWidth={iconStroke.regular} />}
            label={t('session.collab.stop')}
            onPress={onEndTeam}
            testID="collab.stopRow"
          />
        </ContextSheetGroup>
      ) : null}
      {error ? (
        <ContextSheetGroup label="">
          <ContextSheetError text={error} testID="collab.teamError" />
        </ContextSheetGroup>
      ) : null}
    </>
  );
}

export interface OrcaWorkerManageViewProps {
  deviceId?: string | null;
  worker: OrcaTeamWorker;
  canUpdateWorker: boolean;
  busy: boolean;
  error?: string | null;
  onOpen(): void;
  onDispatch(): void;
  onEdit(): void;
  onIdle(): void;
  onArchive(): void;
}

/** 单个 Worker 的编排管理视图：顶部紧凑信息卡 + 单行操作组 + 独立归档组。 */
export function OrcaWorkerManageView({
  deviceId,
  worker,
  canUpdateWorker,
  busy,
  error,
  onOpen,
  onDispatch,
  onEdit,
  onIdle,
  onArchive,
}: OrcaWorkerManageViewProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const modelText = useWorkerModelSummary(deviceId, worker);
  const remoteDevice = worker.executionDevice;
  const remoteUnreachable = remoteDevice?.reachable === false;
  const deviceLabel = remoteDevice
    ? remoteDevice.deviceName ?? t('session.collab.otherComputer')
    : t('session.collab.leadComputer');
  const statusDetail = remoteUnreachable
    ? t('session.collab.deviceUnreachable')
    : orcaWorkerStatusLabel(worker.status);
  return (
    <>
      <ContextSheetGroup label="">
        <ContextSheetInfoCard
          badge={statusDetail}
          badgeTone={remoteUnreachable || worker.status === 'error' ? 'error' : 'secondary'}
          icon={<WorkerStatusDot compact status={worker.status} unreachable={remoteUnreachable} />}
          path={remoteDevice?.workingDir}
          subtitle={modelText}
          testID="collab.workerInfoCard"
          title={deviceLabel}
        />
      </ContextSheetGroup>
      <ContextSheetGroup
        footer={remoteUnreachable ? t('session.collab.remoteUnreachableManageHint') : undefined}
        label=""
      >
        <ContextSheetRow
          disabled={busy}
          icon={<MessageSquare color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.regular} />}
          label={t('session.collab.openConversation')}
          onPress={onOpen}
          testID="collab.workerAction.open"
          trailing="chevron"
        />
        <ContextSheetRow
          disabled={busy || remoteUnreachable}
          icon={<Send color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.regular} />}
          label={t('session.collab.dispatchAction')}
          onPress={onDispatch}
          testID="collab.workerAction.dispatch"
          trailing="chevron"
        />
        {canUpdateWorker ? (
          <ContextSheetRow
            disabled={busy}
            icon={<Pencil color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.regular} />}
            label={t('session.collab.editAction')}
            onPress={onEdit}
            testID="collab.workerAction.edit"
            trailing="chevron"
          />
        ) : null}
        {worker.status !== 'idle' ? (
          <ContextSheetRow
            disabled={busy || remoteUnreachable}
            icon={<CirclePause color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.regular} />}
            label={t('session.collab.idleAction')}
            onPress={onIdle}
            testID="collab.workerAction.idle"
          />
        ) : null}
      </ContextSheetGroup>
      <ContextSheetGroup label="">
        <ContextSheetRow
          destructive
          disabled={busy}
          icon={<Archive color={colors.destructive} size={iconSize.lg} strokeWidth={iconStroke.regular} />}
          label={t('session.collab.archiveConfirm')}
          onPress={onArchive}
          testID="collab.workerAction.archive"
        />
      </ContextSheetGroup>
      {error ? (
        <ContextSheetGroup label="">
          <ContextSheetError text={error} testID="collab.workerManageError" />
        </ContextSheetGroup>
      ) : null}
    </>
  );
}

export interface OrcaWorkerDispatchViewProps {
  worker: OrcaTeamWorker;
  task: string;
  onChangeTask(value: string): void;
  busy: boolean;
  error?: string | null;
}

/** 直接以 Lead 身份向指定 Worker 派发任务（自动回报 Lead）。 */
export function OrcaWorkerDispatchView({
  worker,
  task,
  onChangeTask,
  busy,
  error,
}: OrcaWorkerDispatchViewProps) {
  const { t } = useTranslation();
  const remoteName = worker.executionDevice
    ? worker.executionDevice.deviceName ?? t('session.collab.otherComputer')
    : null;
  return (
    <>
      <ContextSheetGroup label="">
        <ContextSheetInfoCard
          badge={remoteName ?? orcaWorkerStatusLabel(worker.status)}
          badgeTone={!remoteName && worker.status === 'error' ? 'error' : 'secondary'}
          icon={<WorkerStatusDot compact status={worker.status} />}
          testID="collab.dispatchTargetCard"
          title={orcaWorkerDisplayName(worker)}
        />
      </ContextSheetGroup>
      <ContextSheetGroup footer={t('session.collab.dispatchTaskHint')} label="">
        <ContextSheetTextField
          accessibilityLabel={t('session.collab.dispatchTaskLabel')}
          autoFocus
          disabled={busy}
          multiline
          onChange={onChangeTask}
          placeholder={t('session.collab.dispatchTaskPlaceholder')}
          testID="collab.dispatchTaskInput"
          value={task}
        />
      </ContextSheetGroup>
      {error ? (
        <ContextSheetGroup label="">
          <ContextSheetError text={error} testID="collab.dispatchError" />
        </ContextSheetGroup>
      ) : null}
    </>
  );
}

export interface OrcaWorkerEditViewProps {
  draft: OrcaWorkerEditDraft;
  roles: readonly string[];
  roleError: string | null;
  labelError: string | null;
  onChange(patch: Partial<Pick<OrcaWorkerEditDraft, 'role' | 'customRoleMode' | 'label'>>): void;
  busy: boolean;
  error?: string | null;
}

/** 修改 Worker 身份元数据（角色与团队内标识），不改动底层 Agent 与模型。 */
export function OrcaWorkerEditView({
  draft,
  roles,
  roleError,
  labelError,
  onChange,
  busy,
  error,
}: OrcaWorkerEditViewProps) {
  const { t } = useTranslation();
  return (
    <>
      <ContextSheetGroup
        footer={roleError ?? undefined}
        footerTone={roleError ? 'error' : 'secondary'}
        label={t('session.collab.roleShortLabel')}
      >
        <ContextSheetChipRow
          add={{
            label: t('session.collab.addRole'),
            onPress: () => onChange({ customRoleMode: true, role: '' }),
            selected: draft.customRoleMode,
          }}
          chips={roles.map((role) => ({ id: role, label: orcaRoleDisplayName(role) }))}
          disabled={busy}
          label={t('session.collab.roleLabel')}
          onChange={(role) => onChange({ role, customRoleMode: false })}
          testID="collab.editRoleOptions"
          value={draft.customRoleMode ? null : draft.role}
        />
        {draft.customRoleMode ? (
          <ContextSheetTextField
            accessibilityLabel={t('session.collab.roleLabel')}
            autoFocus
            disabled={busy}
            maxLength={ORCA_WORKER_ROLE_MAX_LENGTH}
            onChange={(role) => onChange({ role })}
            placeholder={t('session.collab.roleLabel')}
            testID="collab.editRoleInput"
            value={draft.role}
          />
        ) : null}
      </ContextSheetGroup>
      <ContextSheetGroup
        footer={labelError ?? t('session.collab.editLabelHint')}
        footerTone={labelError ? 'error' : 'secondary'}
        label={t('session.collab.editLabelTitle')}
      >
        <ContextSheetTextField
          accessibilityLabel={t('session.collab.editLabelTitle')}
          disabled={busy}
          maxLength={ORCA_WORKER_LABEL_MAX_LENGTH}
          onChange={(label) => onChange({ label })}
          placeholder={t('session.collab.editLabelPlaceholder')}
          testID="collab.editLabelInput"
          value={draft.label}
        />
      </ContextSheetGroup>
      {error ? (
        <ContextSheetGroup label="">
          <ContextSheetError text={error} testID="collab.editError" />
        </ContextSheetGroup>
      ) : null}
    </>
  );
}

function makeCollabViewStyles(colors: ThemeColors) {
  return {
    workerTrailing: {
      flexDirection: 'row' as const,
      alignItems: 'center' as const,
      flexShrink: 0,
      gap: spacing.xs,
    },
    workerStatusText: {
      color: colors.textSecondary,
      flexShrink: 0,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    workerStatusError: {
      color: colors.errorText,
    },
    workerManageBtn: {
      width: 32,
      height: 32,
      flexShrink: 0,
      borderRadius: radius.pill,
      alignItems: 'center' as const,
      justifyContent: 'center' as const,
    },
    workerManageBtnPressed: {
      backgroundColor: colors.surfaceChip,
    },
  };
}
