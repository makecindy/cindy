import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useTranslation } from 'react-i18next';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import {
  ArrowRightLeft,
  Box,
  Check,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Cloud,
  Copy,
  Info,
  Link2,
  Monitor,
  Pencil,
  Plus,
  RefreshCw,
  Server,
  Settings2,
  Share2,
  Smartphone,
  Trash2,
  TriangleAlert,
  UserRound,
  Users,
} from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { presentRelayApproval } from '@/features/relay-share/relayApprovalStore';
import { RelayShareDialog } from '@/features/relay-share/RelayShareDialog';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Input } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Select } from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import {
  DEFAULT_RELAY_PORT,
  DOCKER_SETUP_TOKEN_MAX_LENGTH,
  DOCKER_SETUP_TOKEN_MIN_LENGTH,
  normalizeDockerRelayAddress,
  normalizeRelayAddress,
  normalizeRelayName,
  RELAY_DEPLOY_STEPS,
  RELAY_NAME_MAX_LENGTH,
  RELAY_UNINSTALL_STEPS,
  relayBaseUrlForAddress,
  type SelfHostedRelayAccountRelayView,
  type SelfHostedRelayCommand,
  type SelfHostedRelayCommandResult,
  type SelfHostedRelayDeployJobView,
  type SelfHostedRelayDeploymentStatus,
  type SelfHostedRelayDeploymentView,
  type SelfHostedRelayErrorCode,
  type SelfHostedRelayServerCheck,
  type SelfHostedRelayState,
  type SelfHostedRelayTenantView,
  type RelayDeployLogEntry,
} from '../../../shared/selfHostedRelay';

const STATE_POLL_MS = 3_000;

let relayStateCacheByApi = new WeakMap<object, { owner: DataOwnerGeneration; state: SelfHostedRelayState }>();
subscribeDataOwnerGeneration(() => {
  relayStateCacheByApi = new WeakMap<object, { owner: DataOwnerGeneration; state: SelfHostedRelayState }>();
});

function readCachedRelayState(api: object | undefined): SelfHostedRelayState | null {
  if (!api) return null;
  const cached = relayStateCacheByApi.get(api);
  return cached && isDataOwnerGenerationCurrent(cached.owner) ? cached.state : null;
}

export function useSelfHostedRelayState(enabled: boolean) {
  const owner = useSyncExternalStore(
    subscribeDataOwnerGeneration,
    getDataOwnerGeneration,
    getDataOwnerGeneration,
  );
  const [state, setState] = useState<SelfHostedRelayState | null>(() => {
    const api = typeof window !== 'undefined' ? window.electronAPI?.selfHostedRelay : undefined;
    return readCachedRelayState(api);
  });
  const [error, setError] = useState<SelfHostedRelayErrorCode | null>(null);
  const [errorDetail, setErrorDetail] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const api = window.electronAPI?.selfHostedRelay;
    const cached = readCachedRelayState(api);
    if (!enabled || !api) {
      if (!cached) setState(null);
      return;
    }
    setState(cached);
    let active = true;
    const commit = (next: SelfHostedRelayState) => {
      if (!active || !isDataOwnerGenerationCurrent(owner)) return;
      relayStateCacheByApi.set(api, { owner, state: next });
      setState(next);
    };
    const refresh = () => {
      void api
        .command({ type: 'state' })
        .then((result) => commit(result.state))
        .catch(() => undefined);
    };
    refresh();
    void api
      .command({ type: 'refresh-account-relays' })
      .then((result) => commit(result.state))
      .catch(() => undefined);
    const off = api.onChanged((next) => commit(next));
    const timer = setInterval(refresh, STATE_POLL_MS);
    return () => {
      active = false;
      off();
      clearInterval(timer);
    };
  }, [enabled, owner]);

  const request = useCallback(async (command: SelfHostedRelayCommand): Promise<SelfHostedRelayCommandResult | null> => {
    const api = window.electronAPI?.selfHostedRelay;
    if (!api) return null;
    const ownerAtStart = getDataOwnerGeneration();
    setBusy(true);
    setError(null);
    setErrorDetail(undefined);
    try {
      const result = await api.command(command);
      if (!isDataOwnerGenerationCurrent(ownerAtStart)) return null;
      relayStateCacheByApi.set(api, { owner: ownerAtStart, state: result.state });
      setState(result.state);
      if (result.error) {
        setError(result.error);
        return null;
      }
      return result;
    } catch {
      if (isDataOwnerGenerationCurrent(ownerAtStart)) setError('FAILED');
      return null;
    } finally {
      setBusy(false);
    }
  }, []);

  const run = useCallback(async (command: SelfHostedRelayCommand) => Boolean(await request(command)), [request]);
  const checkServer = useCallback(async (sshHostId: string) => {
    const result = await request({ type: 'check-server', sshHostId });
    if (!result) return null;
    if (result.check?.ok) return result.check;
    setError(result.check?.error ?? 'FAILED');
    setErrorDetail(result.check?.detail);
    return null;
  }, [request]);

  return { state, error, errorDetail, busy, run, checkServer, clearError: () => { setError(null); setErrorDetail(undefined); } };
}

export type SelfHostedRelayController = ReturnType<typeof useSelfHostedRelayState>;

function Card({ children }: { children: React.ReactNode }) {
  return <section className="flex flex-col gap-4 rounded-xl bg-[var(--settings-input-bg)] p-4">{children}</section>;
}

function Hint({ children }: { children: React.ReactNode }) {
  return <p className="text-12 leading-[1.5] text-[var(--text-tertiary)]">{children}</p>;
}

function ErrorText({ children }: { children: React.ReactNode }) {
  return (
    <div role="alert" className="flex items-start gap-2">
      <LineIcon tone="failed" />
      <p className="min-w-0 flex-1 text-12 leading-5 text-[var(--text-secondary)]">{children}</p>
    </div>
  );
}

function FormDialog({
  open,
  onClose,
  title,
  description,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description: string;
  children: React.ReactNode;
}) {
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          onPointerDownOutside={(event) => event.preventDefault()}
          className="modal-panel fixed left-1/2 top-1/2 z-modal-raised flex max-h-[88vh] w-[min(480px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 flex-col outline-none"
        >
          <div className="flex flex-col gap-1 px-4 pb-4 pt-4">
            <Dialog.Title className="text-16 font-medium text-[var(--confirm-title)]">{title}</Dialog.Title>
            <Dialog.Description className="text-12 leading-[1.5] text-[var(--text-tertiary)]">{description}</Dialog.Description>
          </div>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function CommandError({ error, port, detail = '' }: { error: SelfHostedRelayErrorCode | null; port: number; detail?: string }) {
  const { t } = useTranslation();
  if (!error || error === 'CANCELLED') return null;
  return <ErrorText>{t(`settings.remoteControl.relay.errors.${error}`, { port, detail })}</ErrorText>;
}

function HostForm({
  state,
  controller,
  notice,
  onDone,
}: {
  state: SelfHostedRelayState;
  controller: SelfHostedRelayController;
  notice: string | null;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const [port, setPort] = useState(String(state.host.port || DEFAULT_RELAY_PORT));
  const [scope, setScope] = useState<'local' | 'all'>(state.host.listenAll ? 'all' : 'local');
  const [externalUrl, setExternalUrl] = useState(state.host.externalUrl ?? '');
  const portNumber = Number(port);
  const portValid = Number.isInteger(portNumber) && portNumber >= 1024 && portNumber <= 65535;
  const k = 'settings.remoteControl.relay.host';
  return (
    <>
      <div className="flex flex-col gap-4 overflow-y-auto px-4 pb-4">
        <label className="flex items-center justify-between gap-4">
          <span className="text-13 text-[var(--text-primary)]">{t(`${k}.port`)}</span>
          <Input
            value={port}
            onChange={setPort}
            inputMode="numeric"
            size="sm"
            className="w-28"
            error={!portValid}
            ariaLabel={t(`${k}.port`)}
          />
        </label>
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-4">
            <span className="text-13 text-[var(--text-primary)]">{t(`${k}.scope`)}</span>
            <SegmentedControl
              aria-label={t(`${k}.scope`)}
              value={scope}
              onValueChange={setScope}
              options={[
                { value: 'local', label: t(`${k}.scopeLocal`) },
                { value: 'all', label: t(`${k}.scopeAll`) },
              ]}
            />
          </div>
          <Hint>{t(scope === 'all' ? `${k}.scopeAllHint` : `${k}.scopeLocalHint`)}</Hint>
        </div>
        <div className="flex flex-col gap-2">
          <span className="text-13 text-[var(--text-primary)]">{t(`${k}.externalUrl`)}</span>
          <Input
            value={externalUrl}
            onChange={setExternalUrl}
            placeholder={t(`${k}.externalUrlPlaceholder`)}
            size="sm"
            mono
            ariaLabel={t(`${k}.externalUrl`)}
          />
          <Hint>{t(scope === 'all' ? `${k}.externalUrlHintAll` : `${k}.externalUrlHintLocal`)}</Hint>
          {state.host.suggestedUrls.length > 0 ? (
            <Hint>
              {t(`${k}.suggested`)} <span className="font-mono">{state.host.suggestedUrls.join('  ')}</span>
            </Hint>
          ) : null}
        </div>
        {notice ? (
          <p className="flex items-start gap-2 text-12 leading-[1.5] text-[var(--text-secondary)]">
            <Info aria-hidden size={13} className="mt-0.5 shrink-0 text-[var(--text-tertiary)]" />
            {notice}
          </p>
        ) : null}
        <CommandError error={controller.error} port={portValid ? portNumber : state.host.port} />
      </div>
      <DialogFooter>
        <Button variant="secondary" size="sm" onClick={onDone} disabled={controller.busy}>
          {t(`${k}.cancel`)}
        </Button>
        <Button
          variant="cta"
          size="sm"
          loading={controller.busy}
          disabled={!portValid || controller.busy}
          onClick={() => {
            void controller
              .run({
                type: 'enable-host',
                port: portNumber,
                listenAll: scope === 'all',
                externalUrl: externalUrl.trim() || null,
              })
              .then((ok) => {
                if (ok) onDone();
              });
          }}
        >
          {t(state.host.enabled ? `${k}.save` : `${k}.start`)}
        </Button>
      </DialogFooter>
    </>
  );
}

function PendingRequests({ state, bare = false }: { state: SelfHostedRelayState; bare?: boolean }) {
  const { t } = useTranslation();
  const k = 'settings.remoteControl.relay.requests';
  if (state.pendingRequests.length === 0) return null;
  return (
    <div className={cn('flex flex-col gap-2', !bare && 'border-t border-[var(--border-default)] px-3 py-3')}>
      <p className="text-11 text-[var(--text-tertiary)]">{t(`${k}.title`, { count: state.pendingRequests.length })}</p>
      {state.pendingRequests.map((request) => (
        <div key={request.requestId} className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <span
              aria-hidden
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-[var(--border-default)] text-[var(--text-secondary)]"
            >
              {request.accountName ? (
                <UserRound size={14} />
              ) : request.platform === 'ios' || request.platform === 'android' ? (
                <Smartphone size={14} />
              ) : (
                <Monitor size={14} />
              )}
            </span>
            <div className="flex min-w-0 flex-col">
              <span className="truncate text-13 text-[var(--text-primary)]">{request.accountName ?? request.deviceName}</span>
              <span className="text-11 text-[var(--text-tertiary)]">
                {request.accountName ? t(`${k}.waitingAccount`, { device: request.deviceName }) : t(`${k}.waiting`)}
              </span>
            </div>
          </div>
          <Button
            variant="secondary"
            size="sm"
            compact
            data-settings-search-action="Open this relay join request for approval"
            onClick={(event) => presentRelayApproval(request.requestId, event.currentTarget)}
          >
            {t(`${k}.open`)}
          </Button>
        </div>
      ))}
    </div>
  );
}

function JoinForm({
  state,
  controller,
  onClose,
}: {
  state: SelfHostedRelayState;
  controller: SelfHostedRelayController;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [link, setLink] = useState('');
  const k = 'settings.remoteControl.relay.join';
  const join = state.join;
  const inProgress = join.status === 'connecting' || join.status === 'waiting';
  return (
    <>
      <div className="flex flex-col gap-4 overflow-y-auto px-4 pb-4">
        {join.status === 'waiting' ? (
          <div className="flex flex-col gap-2">
            <p className="text-13 text-[var(--text-primary)]">{t(`${k}.waiting`, { name: join.relayName })}</p>
            <p className="font-mono text-24 font-medium tracking-[0.3em] text-[var(--text-primary)]">{join.verifyCode}</p>
          </div>
        ) : join.status === 'connecting' ? (
          <p className="inline-flex items-center gap-2 text-13 text-[var(--text-secondary)]">
            <Spinner size={12} />
            {t(`${k}.connecting`)}
          </p>
        ) : (
          <Input
            value={link}
            onChange={setLink}
            placeholder={t(`${k}.placeholder`)}
            size="sm"
            mono
            ariaLabel={t(`${k}.placeholder`)}
          />
        )}
        {join.status === 'failed' ? (
          <ErrorText>{t(`settings.remoteControl.relay.errors.${join.error}`)}</ErrorText>
        ) : (
          <CommandError error={controller.error} port={state.host.port} />
        )}
      </div>
      <DialogFooter>
        <Button variant="secondary" size="sm" onClick={onClose}>
          {t(`${k}.cancel`)}
        </Button>
        {!inProgress ? (
          <Button
            variant="cta"
            size="sm"
            disabled={!link.trim() || controller.busy}
            onClick={() => void controller.run({ type: 'join', link: link.trim() })}
          >
            {t(`${k}.submit`)}
          </Button>
        ) : null}
      </DialogFooter>
    </>
  );
}

function generateDockerSetupToken(): string {
  const bytes = new Uint8Array(24);
  globalThis.crypto.getRandomValues(bytes);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function buildDockerComposeSnippet(publicUrl: string, setupToken: string | null): string {
  const tokenLine = setupToken
    ? `      SETUP_TOKEN: "${setupToken}"`
    : '      SETUP_TOKEN: "${SETUP_TOKEN:?set a random SETUP_TOKEN (>= 16 chars)}"';
  return `services:
  cindy-relay:
    image: ghcr.io/makecindy/cindy-relay:latest
    restart: unless-stopped
    environment:
      PUBLIC_URL: ${publicUrl}
${tokenLine}
      TRUSTED_PROXIES: "127.0.0.0/8,::1,172.16.0.0/12,192.168.0.0/16,10.0.0.0/8"
      UDP_PORT: "3479"
    volumes:
      - cindy-relay-data:/var/lib/cindy-relay
    ports:
      - "127.0.0.1:18080:8080"
      - "3479:3479/udp"

volumes:
  cindy-relay-data:`;
}

/** 连接并认领用户以 Docker / 1Panel 启动的自建中转容器(只上传公开材料,私钥留在本地钥匙串)。 */
function DockerForm({
  controller,
  initial,
  onRemove,
  onClose,
}: {
  controller: SelfHostedRelayController;
  initial: SelfHostedRelayDeploymentView | null;
  onRemove?: () => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const dk = 'settings.remoteControl.relay.docker';
  const [address, setAddress] = useState(initial?.address ?? '');
  const [name, setName] = useState(() => initial?.name || t(`${dk}.defaultName`));
  const [generatedToken] = useState<string | null>(() => (initial ? null : generateDockerSetupToken()));
  const [setupToken, setSetupToken] = useState(() => generatedToken ?? '');
  const [copied, setCopied] = useState(false);

  const normalizedAddress = normalizeDockerRelayAddress(address);
  const normalizedName = normalizeRelayName(name);
  const trimmedToken = setupToken.trim();
  const tokenValid = trimmedToken.length >= DOCKER_SETUP_TOKEN_MIN_LENGTH && trimmedToken.length <= DOCKER_SETUP_TOKEN_MAX_LENGTH;
  const canSubmit = Boolean(normalizedAddress && normalizedName && tokenValid) && !controller.busy;
  const composeSnippet = buildDockerComposeSnippet(
    normalizedAddress ? relayBaseUrlForAddress(normalizedAddress) : '${PUBLIC_URL:?set PUBLIC_URL, e.g. https://relay.example.com}',
    tokenValid ? trimmedToken : generatedToken,
  );

  const copyCompose = async () => {
    try {
      await navigator.clipboard.writeText(composeSnippet);
      setCopied(true);
      setTimeout(() => setCopied(false), 2_000);
    } catch {
      toast.error(t('settings.remoteControl.relay.share.copyFailed'));
    }
  };

  const submit = async () => {
    if (!canSubmit) return;
    const ok = await controller.run({
      type: 'claim-docker',
      address: normalizedAddress!,
      name: normalizedName!,
      setupToken: trimmedToken,
    });
    if (ok) {
      toast.success(t(`${dk}.done`));
      onClose();
    }
  };

  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div className="flex flex-col gap-4 overflow-y-auto px-4 pb-4">
        <Disclosure label={t(`${dk}.composeToggle`)}>
          <div className="flex flex-col gap-2">
            <Hint>{t(`${dk}.composeHint`)}</Hint>
            <div className="relative">
              <pre className="select-text overflow-x-auto rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] p-2.5 font-mono text-11 leading-[1.5] text-[var(--text-secondary)]">
                {composeSnippet}
              </pre>
              <Button
                type="button"
                variant="secondary"
                size="xs"
                compact
                className="mt-1.5"
                data-settings-search-action="Copy the self-hosted relay docker-compose example"
                onClick={() => void copyCompose()}
              >
                {copied ? <Check aria-hidden size={12} /> : <Copy aria-hidden size={12} />}
                {t(copied ? `${dk}.copied` : `${dk}.copyCompose`)}
              </Button>
            </div>
          </div>
        </Disclosure>
        <FieldRow label={t(`${dk}.address`)} hint={<Hint>{t(`${dk}.addressHint`)}</Hint>}>
          <Input
            value={address}
            onChange={setAddress}
            placeholder={t(`${dk}.addressPlaceholder`)}
            size="sm"
            mono
            className="w-full"
            error={Boolean(address.trim()) && !normalizedAddress}
            ariaLabel={t(`${dk}.address`)}
            data-settings-search-action="Enter HTTPS domain for claiming a Docker relay"
          />
        </FieldRow>
        <FieldRow label={t(`${dk}.token`)} hint={<Hint>{t(`${dk}.tokenHint`)}</Hint>}>
          <Input
            value={setupToken}
            onChange={setSetupToken}
            placeholder={t(`${dk}.tokenPlaceholder`)}
            size="sm"
            mono
            className="w-full"
            error={Boolean(trimmedToken) && !tokenValid}
            ariaLabel={t(`${dk}.token`)}
            data-settings-search-action="Enter one-time setup token for claiming a Docker relay"
          />
        </FieldRow>
        <FieldRow label={t(`${DEPLOY}.name`)}>
          <Input
            value={name}
            onChange={setName}
            size="sm"
            maxLength={RELAY_NAME_MAX_LENGTH}
            className="w-full"
            error={!normalizedName}
            ariaLabel={t(`${DEPLOY}.name`)}
            data-settings-search-action="Enter display name for claiming a Docker relay"
          />
        </FieldRow>
        <CommandError error={controller.error} port={0} detail={controller.errorDetail} />
      </div>
      <DialogFooter
        start={
          initial && onRemove ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={controller.busy}
              data-settings-search-action="Remove incomplete Docker relay deployment"
              onClick={() => void onRemove()}
            >
              {t(`${MANAGE}.remove`)}
            </Button>
          ) : undefined
        }
      >
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={controller.busy}
          data-settings-search-action="Cancel connecting a Docker relay"
          onClick={onClose}
        >
          {t(`${DEPLOY}.cancel`)}
        </Button>
        <Button
          type="submit"
          variant="cta"
          size="sm"
          loading={controller.busy}
          disabled={!canSubmit}
          data-settings-search-action="Claim and initialize the Docker relay"
        >
          {t(`${dk}.submit`)}
        </Button>
      </DialogFooter>
    </form>
  );
}

type SshHostOption = { id: string; label: string; hostname: string; user: string };

function hostOptionLabel(host: SshHostOption): string {
  const account = `${host.user}@${host.hostname}`;
  return host.label === host.hostname ? account : `${host.label} · ${account}`;
}

function useSshHosts(enabled: boolean, refreshKey: unknown): SshHostOption[] | null {
  const [hosts, setHosts] = useState<SshHostOption[] | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    void window.electronAPI.remoteSsh
      .list()
      .then((res) => {
        if (!active) return;
        setHosts(
          res.hosts.map((host) => ({
            id: host.config.id,
            label: host.config.displayName || host.config.id,
            hostname: host.config.hostname,
            user: host.config.user,
          })),
        );
      })
      .catch(() => {
        if (active) setHosts([]);
      });
    return () => {
      active = false;
    };
  }, [enabled, refreshKey]);
  return hosts;
}

type DeployTarget = { sshHostId: string; address: string; name: string; relayId?: string };

const DEPLOY = 'settings.remoteControl.relay.deploy';
const SERVER = 'settings.remoteControl.relay.server';
const DETAIL_IN_MESSAGE = new Set<SelfHostedRelayErrorCode>(['PORT_BUSY', 'PORT_BUSY_CONTAINER']);

function hostLabel(hosts: SshHostOption[] | null, id: string): string {
  return hosts?.find((host) => host.id === id)?.label ?? id;
}

function formatDuration(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function useConfirm() {
  const confirmDialog = useOptionalConfirmDialog();
  return useCallback(
    async (title: string, description: string, confirmText: string) =>
      !confirmDialog || (await confirmDialog.confirm({ title, description, confirmText, confirmVariant: 'destructive' })),
    [confirmDialog],
  );
}

function useElapsed(job: SelfHostedRelayDeployJobView | null): number | null {
  const running = job?.status === 'running';
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [running, job?.startedAt]);
  if (job?.startedAt === undefined) return null;
  const end = running ? now : job.finishedAt;
  return end === undefined ? null : Math.max(0, Math.floor((end - job.startedAt) / 1_000));
}

type LineTone = 'progress' | 'done' | 'ok' | 'warning' | 'failed' | 'pending';

function LineIcon({ tone }: { tone: LineTone }) {
  return (
    <span aria-hidden className="flex h-5 w-4 shrink-0 items-center justify-center">
      {tone === 'progress' ? (
        <Spinner size={14} className="text-[var(--text-primary)]" />
      ) : tone === 'failed' ? (
        <CircleAlert size={14} className="text-[var(--error-fg)]" />
      ) : tone === 'warning' ? (
        <TriangleAlert size={14} className="text-[var(--warning-fg)]" />
      ) : tone === 'ok' ? (
        <CircleCheck size={14} className="text-[var(--status-success)]" />
      ) : tone === 'done' ? (
        <Check size={14} className="text-[var(--text-secondary)]" />
      ) : (
        <span className="h-1.5 w-1.5 rounded-full bg-[var(--border-default)]" />
      )}
    </span>
  );
}

function Disclosure({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <details className="group text-12 text-[var(--text-tertiary)]">
      <summary className="flex min-h-6 w-fit cursor-pointer list-none items-center gap-1 hover:text-[var(--text-secondary)] [&::-webkit-details-marker]:hidden">
        <ChevronRight
          size={12}
          aria-hidden
          className="transition-transform group-open:rotate-90 motion-reduce:transition-none"
        />
        {label}
      </summary>
      <div className="mt-1 pl-4">{children}</div>
    </details>
  );
}

function FailureReason({ error, detail }: { error: SelfHostedRelayErrorCode; detail?: string }) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-0.5">
      <p className="text-12 leading-[1.6] text-[var(--text-secondary)]">
        {t(`settings.remoteControl.relay.errors.${error}`, { detail: detail ?? '' })}
      </p>
      {detail && !DETAIL_IN_MESSAGE.has(error) ? (
        <Disclosure label={t(`${DEPLOY}.showDetails`)}>
          <p className="select-text break-words font-mono leading-[1.5]">{detail}</p>
        </Disclosure>
      ) : null}
    </div>
  );
}

function CardHeader({ eyebrow, title, subtitle, trailing }: {
  eyebrow?: string;
  title: string;
  subtitle?: React.ReactNode;
  trailing?: React.ReactNode;
}) {
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="flex min-w-0 flex-col gap-0.5">
        {eyebrow ? <p className="text-12 leading-5 text-[var(--text-tertiary)]">{eyebrow}</p> : null}
        <p className="truncate text-13 font-medium leading-5 text-[var(--text-primary)]">{title}</p>
        {subtitle ? <p className="truncate text-12 leading-5 text-[var(--text-tertiary)]">{subtitle}</p> : null}
      </div>
      {trailing ? <div className="shrink-0 text-12 leading-5 tabular-nums text-[var(--text-tertiary)]">{trailing}</div> : null}
    </div>
  );
}

function Actions({ start, children }: { start?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      {start}
      <div className="ml-auto flex flex-wrap justify-end gap-2">{children}</div>
    </div>
  );
}

function stepLabel(t: (key: string) => string, step: RelayDeployLogEntry['step']) {
  return t(`${DEPLOY}.steps.${step}`);
}

function JobSteps({ job, liveDetail = true }: { job: SelfHostedRelayDeployJobView; liveDetail?: boolean }) {
  const { t } = useTranslation();
  const steps = job.steps ?? (job.action === 'uninstall' ? RELAY_UNINSTALL_STEPS : RELAY_DEPLOY_STEPS);
  const found = steps.indexOf(job.step);
  const current = job.status === 'done' ? steps.length : found >= 0 ? found : job.step === 'finish' ? steps.length - 1 : 0;
  const failed = job.status === 'failed';
  const latest = job.logs?.at(-1);
  const visible = failed ? steps.slice(0, current + 1) : steps;
  return (
    <ol className="flex flex-col gap-2">
      {visible.map((step, index) => {
        const tone: LineTone = index < current ? 'done' : index > current ? 'pending' : failed ? 'failed' : 'progress';
        return (
          <li key={step} aria-current={tone === 'progress' ? 'step' : undefined} className="flex items-start gap-2">
            <LineIcon tone={tone} />
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <span
                className={cn(
                  'text-13 leading-5',
                  tone === 'pending' ? 'text-[var(--text-tertiary)]' : 'text-[var(--text-primary)]',
                  (tone === 'progress' || tone === 'failed') && 'font-medium',
                )}
              >
                {stepLabel(t, step)}
              </span>
              {liveDetail && tone === 'progress' && latest?.message && latest.step === step ? (
                <p role="status" className="text-12 leading-[1.5] text-[var(--text-secondary)]">
                  {t(`${DEPLOY}.progress.${latest.message}`)}
                </p>
              ) : null}
              {tone === 'failed' && job.error ? <FailureReason error={job.error} detail={job.detail} /> : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function JobLog({ job }: { job: SelfHostedRelayDeployJobView }) {
  const { t } = useTranslation();
  const logs = job.logs ?? [];
  if (logs.length === 0) return null;
  return (
    <Disclosure label={t(`${DEPLOY}.logs`)}>
      <ol className="flex max-h-40 select-text flex-col gap-1 overflow-y-auto text-[var(--text-secondary)]" aria-label={t(`${DEPLOY}.logs`)}>
        {logs.map((entry, index) => (
          <li key={`${entry.at}-${index}`} className="flex items-start gap-3 leading-[1.5]">
            <span className="shrink-0 tabular-nums text-[var(--text-tertiary)]">
              {formatDuration(Math.max(0, Math.floor((entry.at - (job.startedAt ?? entry.at)) / 1_000)))}
            </span>
            <span className="min-w-0 break-words">
              {entry.message ? t(`${DEPLOY}.progress.${entry.message}`) : stepLabel(t, entry.step)}
            </span>
          </li>
        ))}
      </ol>
    </Disclosure>
  );
}

function RemovalFallback({ controller, relayId }: { controller: SelfHostedRelayController; relayId: string }) {
  const { t } = useTranslation();
  const confirm = useConfirm();
  return (
    <Actions
      start={
        <Button
          variant="secondary"
          size="sm"
          disabled={controller.busy}
          onClick={() => {
            void confirm(t(`${SERVER}.forgetTitle`), t(`${SERVER}.forgetDescription`), t(`${SERVER}.forget`)).then((ok) => {
              if (ok) void controller.run({ type: 'forget-deployment', relayId });
            });
          }}
        >
          {t(`${SERVER}.forget`)}
        </Button>
      }
    >
      <Button size="sm" disabled={controller.busy} onClick={() => void controller.run({ type: 'uninstall-deployment', relayId, removeData: true })}>
        {t(`${DEPLOY}.retry`)}
      </Button>
    </Actions>
  );
}

function useServerCheck(sshHostId: string) {
  const [result, setResult] = useState<SelfHostedRelayServerCheck | null>(null);
  const [checking, setChecking] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const api = window.electronAPI?.selfHostedRelay;
    if (!sshHostId || !api) return;
    let active = true;
    setChecking(true);
    setResult(null);
    void api
      .command({ type: 'check-server', sshHostId })
      .then((res) => {
        if (active) setResult(res.check ?? { sshHostId, ok: false, error: res.error ?? 'FAILED' });
      })
      .catch(() => {
        if (active) setResult({ sshHostId, ok: false, error: 'FAILED' });
      })
      .finally(() => {
        if (active) setChecking(false);
      });
    return () => {
      active = false;
    };
  }, [sshHostId, attempt]);
  return { result, checking, recheck: () => setAttempt((value) => value + 1) };
}

function ServerCheckLine({
  idle,
  check,
  checking,
  onRecheck,
}: {
  idle: boolean;
  check: SelfHostedRelayServerCheck | null;
  checking: boolean;
  onRecheck: () => void;
}) {
  const { t } = useTranslation();
  const k = `${DEPLOY}.check`;
  let tone: LineTone = 'progress';
  let title = t(`${k}.checking`);
  let meta: string | null = null;
  let body: React.ReactNode = <p className="text-12 leading-[1.6] text-[var(--text-tertiary)]">{t(`${k}.checkingHint`)}</p>;
  if (idle) {
    tone = 'pending';
    title = t(`${k}.idle`);
    body = null;
  } else if (!checking && check && !check.ok) {
    tone = 'failed';
    title = t(`${k}.blocked`);
    body = <FailureReason error={check.error} detail={check.detail} />;
  } else if (!checking && check?.ok) {
    tone = check.existing === 'other' ? 'warning' : 'ok';
    title = t(`${k}.ready`);
    meta = check.system;
    const notes = [t(`${k}.${check.plan}`)];
    if (check.existing !== 'none') notes.push(t(`${k}.${check.existing}`));
    body = <p className="text-12 leading-[1.6] text-[var(--text-secondary)]">{notes.join(' ')}</p>;
  }
  return (
    <div role="status" className="flex items-start gap-2">
      <LineIcon tone={tone} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <p className={cn('text-13 leading-5', idle ? 'text-[var(--text-tertiary)]' : 'text-[var(--text-primary)]')}>
          {title}
          {meta ? <span className="ml-2 text-12 leading-none text-[var(--text-tertiary)]">{meta}</span> : null}
        </p>
        <div className="min-h-[3.2em] text-12">{body}</div>
      </div>
      {tone === 'failed' ? (
        <Button variant="secondary" size="xs" compact onClick={onRecheck}>
          {t(`${k}.recheck`)}
        </Button>
      ) : null}
    </div>
  );
}

function FieldRow({ label, hint, children }: { label: string; hint?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-4">
        <span className="text-13 text-[var(--text-primary)]">{label}</span>
        <div className="w-60 min-w-0 shrink">{children}</div>
      </div>
      {hint}
    </div>
  );
}

const ROUTE = 'settings.remoteControl.relay.route';
const DIALOG = 'settings.remoteControl.relay.dialog';
const MANAGE = 'settings.remoteControl.relay.manage';

function RouteSide({ switchAction, actions = [] }: { switchAction?: React.ReactNode; actions?: React.ReactNode[] }) {
  return (
    <>
      {[switchAction, ...actions].map((item, index) =>
        item ? <span key={index} className="flex w-7 shrink-0 justify-center">{item}</span> : null,
      )}
    </>
  );
}

function InUse() {
  const { t } = useTranslation();
  const label = t(`${SERVER}.inUse`);
  return (
    <Tip text={label}>
      <span role="img" aria-label={label} className="inline-flex h-4 w-4 shrink-0 items-center justify-center">
        <span aria-hidden className="h-2 w-2 rounded-full bg-[var(--status-success)]" />
      </span>
    </Tip>
  );
}

function DialogSteps({ current }: { current: 0 | 1 | 2 }) {
  const { t } = useTranslation();
  const labels = [t(`${DIALOG}.steps.form`), t(`${DIALOG}.steps.deploy`), t(`${DIALOG}.steps.done`)];
  return (
    <ol className="flex flex-wrap items-center gap-1.5" aria-label={t(`${DIALOG}.steps.label`)}>
      {labels.map((label, index) => (
        <li key={label} className="flex items-center gap-1.5" aria-current={index === current ? 'step' : undefined}>
          {index > 0 ? <span aria-hidden className="h-px w-3 bg-[var(--border-default)]" /> : null}
          <span
            aria-hidden
            className={cn(
              'flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-11 font-medium',
              index < current && 'bg-[var(--surface-chip)] text-[var(--text-primary)]',
              index === current && 'bg-[var(--accent-cta-bg)] text-[var(--surface-on-card)]',
              index > current && 'border border-[var(--border-default)] text-[var(--text-tertiary)]',
            )}
          >
            {index < current ? <Check size={11} /> : index + 1}
          </span>
          <span className={cn('text-12', index === current ? 'text-[var(--text-primary)]' : 'text-[var(--text-tertiary)]')}>
            {label}
          </span>
        </li>
      ))}
    </ol>
  );
}

function DeployProgressBar({ job }: { job: SelfHostedRelayDeployJobView }) {
  const steps = job.steps ?? RELAY_DEPLOY_STEPS;
  const index = Math.max(0, steps.indexOf(job.step));
  const percent = Math.round(((index + 0.5) / steps.length) * 100);
  return (
    <div
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      className="h-1 overflow-hidden rounded-full bg-[var(--surface-chip)]"
    >
      <div
        className="h-full rounded-full bg-[var(--text-primary)] transition-[width] duration-300 motion-reduce:transition-none"
        style={{ width: `${percent}%` }}
      />
    </div>
  );
}

function LiveProgress({ job }: { job: SelfHostedRelayDeployJobView }) {
  const { t } = useTranslation();
  const latest = job.logs?.at(-1);
  const text = latest?.message && latest.step === job.step ? t(`${DEPLOY}.progress.${latest.message}`) : '';
  return (
    <p role="status" title={text || undefined} className="min-h-[1.5em] truncate text-12 leading-[1.5] text-[var(--text-secondary)]">
      {text}
    </p>
  );
}

function DeployFormStep({
  state,
  controller,
  hosts,
  initial,
  onCancel,
  onAbandon,
  onStarted,
  onSwitchToDocker,
}: {
  state: SelfHostedRelayState;
  controller: SelfHostedRelayController;
  hosts: SshHostOption[] | null;
  initial: DeployTarget | null;
  onCancel: () => void;
  onAbandon: (() => void) | null;
  onStarted: () => void;
  onSwitchToDocker?: () => void;
}) {
  const { t } = useTranslation();
  const [hostId, setHostId] = useState(initial?.sshHostId ?? '');
  const [address, setAddress] = useState(initial?.address ?? '');
  const [name, setName] = useState(initial?.name ?? t(`${DEPLOY}.defaultName`));
  const [addressTouched, setAddressTouched] = useState(Boolean(initial));
  const { result: check, checking, recheck } = useServerCheck(hostId);

  useEffect(() => {
    const selected = hosts?.find((host) => host.id === hostId);
    if (selected && !addressTouched) setAddress(normalizeRelayAddress(selected.hostname) ?? '');
  }, [hosts, hostId, addressTouched]);

  const normalized = normalizeRelayAddress(address);
  const ready = Boolean(!checking && check?.ok && check.sshHostId === hostId);
  const replacing = Boolean(ready && check?.ok && check.existing === 'other');
  const canSubmit = ready && Boolean(normalized && name.trim() && state.bundledRelayVersion) && !controller.busy;

  const submit = async () => {
    const ok = await controller.run({
      type: 'deploy',
      sshHostId: hostId,
      address: normalized!,
      name: name.trim(),
      replaceExisting: replacing,
    });
    if (ok) onStarted();
  };

  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pb-4">
        {hosts && hosts.length === 0 ? (
          <Hint>{t(`${DEPLOY}.noHosts`)}</Hint>
        ) : (
          <>
            <div className="flex flex-col gap-2">
              <FieldRow label={t(`${DEPLOY}.server`)}>
                <Select
                  label={t(`${DEPLOY}.serverPlaceholder`)}
                  value={hostId}
                  className="w-full"
                  truncateOptions
                  disabled={!hosts}
                  onValueChange={(value) => {
                    setHostId(value);
                    setAddressTouched(false);
                  }}
                  options={(hosts ?? []).map((host) => ({ value: host.id, label: hostOptionLabel(host) }))}
                />
              </FieldRow>
              <div className="rounded-lg border border-[var(--border-default)] px-3 py-2.5">
                <ServerCheckLine idle={!hostId} check={check} checking={checking} onRecheck={recheck} />
                {!checking && check && !check.ok && (check.error === 'PORT_BUSY_CONTAINER' || check.error === 'UNSUPPORTED_SYSTEM') && onSwitchToDocker ? (
                  <div className="mt-2 flex items-center justify-between gap-2 border-t border-[var(--border-default)] pt-2">
                    <span className="text-12 text-[var(--text-secondary)]">{t('settings.remoteControl.relay.docker.blockedTip')}</span>
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      compact
                      data-settings-search-action="Switch from blocked SSH deploy check to Docker relay setup"
                      onClick={onSwitchToDocker}
                    >
                      <Box aria-hidden size={12} />
                      {t('settings.remoteControl.relay.actions.docker')}
                    </Button>
                  </div>
                ) : null}
              </div>
            </div>
            <FieldRow label={t(`${DEPLOY}.address`)} hint={<Hint>{t(`${DEPLOY}.addressHint`)}</Hint>}>
              <Input
                value={address}
                onChange={(value) => {
                  setAddress(value);
                  setAddressTouched(true);
                }}
                placeholder={t(`${DEPLOY}.addressPlaceholder`)}
                size="sm"
                mono
                className="w-full"
                error={Boolean(address.trim()) && !normalized}
                ariaLabel={t(`${DEPLOY}.address`)}
              />
            </FieldRow>
            <FieldRow label={t(`${DEPLOY}.name`)}>
              <Input value={name} onChange={setName} size="sm" className="w-full" ariaLabel={t(`${DEPLOY}.name`)} />
            </FieldRow>
          </>
        )}
      </div>
      <DialogFooter
        start={
          onAbandon ? (
            <Button variant="secondary" size="sm" disabled={controller.busy} onClick={onAbandon}>
              {t(`${DEPLOY}.abandon`)}
            </Button>
          ) : null
        }
      >
        <Button variant="secondary" size="sm" disabled={controller.busy} onClick={onCancel}>
          {t(`${DEPLOY}.cancel`)}
        </Button>
        <Button variant="cta" size="sm" disabled={!canSubmit} onClick={() => void submit()}>
          {t(replacing ? `${DEPLOY}.submitReplace` : `${DEPLOY}.submit`)}
        </Button>
      </DialogFooter>
    </>
  );
}

function DialogFooter({ start, children }: { start?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-[var(--border-default)] px-4 py-3">
      {start}
      <div className="ml-auto flex flex-wrap justify-end gap-2">{children}</div>
    </div>
  );
}

function DeployDialog({
  open,
  onOpenChange,
  state,
  controller,
  hosts,
  initial,
  startInForm,
  openKey,
  onUse,
  onOpenDocker,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  state: SelfHostedRelayState;
  controller: SelfHostedRelayController;
  hosts: SshHostOption[] | null;
  initial: DeployTarget | null;
  startInForm: boolean;
  openKey: number;
  onUse: (relayId: string) => void;
  onOpenDocker?: () => void;
}) {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const [editing, setEditing] = useState<DeployTarget | null | undefined>(undefined);
  const [backToJob, setBackToJob] = useState(false);
  const job = state.deployJob?.action === 'deploy' ? state.deployJob : null;
  const elapsed = useElapsed(job);
  useEffect(() => {
    setEditing(startInForm ? initial : undefined);
    setBackToJob(false);
  }, [openKey]);

  const view = editing !== undefined ? 'form' : job?.status === 'done' ? 'done' : job ? 'progress' : 'form';
  const recordId = view === 'form' ? (editing ?? initial)?.relayId : job?.relayId;
  const record = state.deployments.find((deployment) => deployment.relayId === recordId) ?? null;
  const incomplete = Boolean(record && !record.relayVersion);
  const target = job?.target ?? record;
  const close = () => onOpenChange(false);
  const abandon = () => {
    if (!record) return;
    const relayId = record.relayId;
    close();
    void confirm(t(`${DEPLOY}.abandonTitle`), t(`${DEPLOY}.abandonDescription`), t(`${DEPLOY}.abandon`)).then((ok) => {
      if (ok) void controller.run({ type: 'uninstall-deployment', relayId, removeData: true });
    });
  };
  const finish = () => {
    close();
    void controller.run({ type: 'dismiss-deploy-job' });
  };
  const done = view === 'done' && record?.relayVersion ? record : null;
  const canUse = Boolean(done && !done.active);
  const use = () => {
    if (!done) return;
    finish();
    onUse(done.relayId);
  };
  const retry = async () => {
    if (!target) return;
    const retryTarget = { sshHostId: target.sshHostId, address: target.address, name: target.name };
    const check = await controller.checkServer(retryTarget.sshHostId);
    if (!check) return;
    const replaceExisting = check.existing === 'other';
    if (replaceExisting) {
      close();
      const approved = await confirm(t(`${DEPLOY}.replaceTitle`), t(`${DEPLOY}.replaceDescription`), t(`${DEPLOY}.submitReplace`));
      onOpenChange(true);
      if (!approved) return;
    }
    await controller.run({ type: 'deploy', ...retryTarget, replaceExisting });
  };
  const description =
    view === 'form'
      ? t(`${DEPLOY}.hint`)
      : view === 'done' && canUse
        ? t(`${DIALOG}.doneHint`)
        : target
          ? `${hostLabel(hosts, target.sshHostId)} · ${target.baseUrl}`
          : '';

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          onPointerDownOutside={(event) => event.preventDefault()}
          className="modal-panel fixed left-1/2 top-1/2 z-modal-raised flex h-[min(560px,88vh)] w-[min(600px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 flex-col outline-none"
        >
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 pb-3 pt-4">
            <Dialog.Title className="text-16 font-medium text-[var(--confirm-title)]">{t(`${DEPLOY}.title`)}</Dialog.Title>
            <DialogSteps current={view === 'form' ? 0 : view === 'progress' ? 1 : 2} />
          </div>
          {controller.error ? (
            <div className="shrink-0 px-4 pb-3">
              <CommandError error={controller.error} port={state.host.port} detail={controller.errorDetail} />
            </div>
          ) : null}
          {view === 'form' ? (
            <>
              <Dialog.Description className="shrink-0 px-4 pb-4 text-12 leading-[1.5] text-[var(--text-tertiary)]">
                {description}
              </Dialog.Description>
              <DeployFormStep
                state={state}
                controller={controller}
                hosts={hosts}
                initial={editing !== undefined ? editing : initial}
                onCancel={() => (backToJob && job ? setEditing(undefined) : close())}
                onAbandon={incomplete ? abandon : null}
                onStarted={() => setEditing(undefined)}
                onSwitchToDocker={onOpenDocker}
              />
            </>
          ) : view === 'progress' && job ? (
            <>
              <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pb-4">
                <div className="flex flex-col gap-2">
                  <div className="flex items-baseline justify-between gap-3">
                    <p className="min-w-0 truncate text-13 font-medium text-[var(--text-primary)]">
                      {job.status === 'running'
                        ? t(`${DIALOG}.running`, { server: target ? hostLabel(hosts, target.sshHostId) : '' })
                        : t(`${DEPLOY}.failed.deploy`)}
                    </p>
                    {elapsed !== null ? (
                      <span className="shrink-0 text-12 tabular-nums text-[var(--text-tertiary)]">
                        {t(`${DEPLOY}.elapsed`, { time: formatDuration(elapsed) })}
                      </span>
                    ) : null}
                  </div>
                  <Dialog.Description className="truncate text-12 text-[var(--text-tertiary)]">{description}</Dialog.Description>
                  {job.status === 'running' ? (
                    <>
                      <DeployProgressBar job={job} />
                      <LiveProgress job={job} />
                    </>
                  ) : null}
                </div>
                <JobSteps job={job} liveDetail={false} />
                <JobLog job={job} />
              </div>
              {job.status === 'running' ? (
                <DialogFooter start={<span className="text-12 text-[var(--text-tertiary)]">{t(`${DIALOG}.backgroundHint`)}</span>}>
                  <Button variant="secondary" size="sm" onClick={close}>
                    {t(`${DIALOG}.background`)}
                  </Button>
                </DialogFooter>
              ) : (
                <DialogFooter
                  start={
                    record ? (
                      <Button variant="secondary" size="sm" disabled={controller.busy} onClick={abandon}>
                        {t(`${DEPLOY}.abandon`)}
                      </Button>
                    ) : (
                      <Button variant="secondary" size="sm" disabled={controller.busy} onClick={finish}>
                        {t(`${DEPLOY}.cancel`)}
                      </Button>
                    )
                  }
                >
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={controller.busy || !target}
                    onClick={() => {
                      if (!target) return;
                      setBackToJob(true);
                      setEditing({ sshHostId: target.sshHostId, address: target.address, name: target.name, relayId: job.relayId });
                    }}
                  >
                    {t(`${DEPLOY}.edit`)}
                  </Button>
                  <Button
                    variant="cta"
                    size="sm"
                    disabled={controller.busy || !target || !state.bundledRelayVersion}
                    onClick={() => void retry()}
                  >
                    {t(`${DEPLOY}.retry`)}
                  </Button>
                </DialogFooter>
              )}
            </>
          ) : (
            <>
              <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pb-4">
                <div className="flex items-center gap-3">
                  <span
                    aria-hidden
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[color-mix(in_srgb,var(--status-success)_14%,transparent)] text-[var(--status-success)]"
                  >
                    <Check size={18} />
                  </span>
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <p className="truncate text-14 font-medium text-[var(--text-primary)]">
                      {t(`${DIALOG}.doneTitle`, { name: done?.name ?? target?.name ?? '' })}
                    </p>
                    <Dialog.Description className="text-12 leading-[1.5] text-[var(--text-secondary)]">
                      {description}
                    </Dialog.Description>
                  </div>
                </div>
                {done ? (
                  <dl className="flex flex-col divide-y divide-[var(--border-default)] rounded-lg border border-[var(--border-default)]">
                    {[
                      [t(`${DEPLOY}.server`), hostLabel(hosts, done.sshHostId)],
                      [t(`${DEPLOY}.address`), done.baseUrl],
                      [t(`${MANAGE}.version`), done.relayVersion],
                    ].map(([label, value]) => (
                      <div key={label} className="flex items-center justify-between gap-4 px-3 py-2.5 text-12">
                        <dt className="shrink-0 text-[var(--text-tertiary)]">{label}</dt>
                        <dd className="min-w-0 truncate font-mono text-[var(--text-primary)]">{value}</dd>
                      </div>
                    ))}
                  </dl>
                ) : null}
              </div>
              <DialogFooter start={canUse ? <span className="text-12 text-[var(--text-tertiary)]">{t(`${DIALOG}.doneLater`)}</span> : null}>
                <Button variant={canUse ? 'secondary' : 'cta'} size="sm" onClick={finish}>
                  {t(`${DIALOG}.finish`)}
                </Button>
                {canUse ? (
                  <Button variant="cta" size="sm" disabled={controller.busy} onClick={use}>
                    {t(`${DIALOG}.use`)}
                  </Button>
                ) : null}
              </DialogFooter>
            </>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function RenameForm({
  deployment,
  controller,
  onClose,
}: {
  deployment: SelfHostedRelayDeploymentView;
  controller: SelfHostedRelayController;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState(deployment.name);
  const normalized = normalizeRelayName(name);
  const canSave = Boolean(normalized && normalized !== deployment.name) && !controller.busy;
  const save = async () => {
    if (!normalized) return;
    if (await controller.run({ type: 'rename-deployment', relayId: deployment.relayId, name: normalized })) onClose();
  };
  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        if (canSave) void save();
      }}
    >
      <div className="flex flex-col gap-3 px-4 pb-4">
        <Input
          value={name}
          onChange={setName}
          size="sm"
          maxLength={RELAY_NAME_MAX_LENGTH}
          autoFocus
          error={!normalized}
          ariaLabel={t(`${DEPLOY}.name`)}
        />
        <CommandError error={controller.error} port={0} detail={controller.errorDetail} />
      </div>
      <DialogFooter>
        <Button type="button" variant="secondary" size="sm" disabled={controller.busy} onClick={onClose}>
          {t(`${ROUTE}.renameCancel`)}
        </Button>
        <Button type="submit" variant="cta" size="sm" disabled={!canSave}>
          {t(`${ROUTE}.renameSave`)}
        </Button>
      </DialogFooter>
    </form>
  );
}

function useDeploymentStatus(relayId: string | null) {
  const [status, setStatus] = useState<SelfHostedRelayDeploymentStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setStatus(null);
  }, [relayId]);
  useEffect(() => {
    const api = window.electronAPI?.selfHostedRelay;
    if (!relayId || !api) return;
    let active = true;
    setChecking(true);
    void api
      .command({ type: 'deployment-status', relayId })
      .then((res) => {
        if (active && res.deploymentStatus) setStatus(res.deploymentStatus);
      })
      .catch(() => undefined)
      .finally(() => {
        if (active) setChecking(false);
      });
    return () => {
      active = false;
    };
  }, [relayId, attempt]);
  useEffect(() => {
    if (!relayId) return;
    const timer = setInterval(() => setAttempt((value) => value + 1), DEPLOYMENT_STATUS_POLL_MS);
    return () => clearInterval(timer);
  }, [relayId]);
  return { status, checking, refresh: () => setAttempt((value) => value + 1) };
}

const DEPLOYMENT_STATUS_POLL_MS = 60_000;

function StatusLabel({ status, checking }: { status: SelfHostedRelayDeploymentStatus | null; checking: boolean }) {
  const { t } = useTranslation();
  if (!status) return checking ? <span className="text-[var(--text-tertiary)]">{t(`${ROUTE}.statusChecking`)}</span> : null;
  return (
    <span className={cn('inline-flex items-center gap-1.5', checking && 'opacity-70')}>
      <span
        aria-hidden
        className={cn('h-1.5 w-1.5 rounded-full', status.online ? 'bg-[var(--status-success)]' : 'bg-[var(--error-fg)]')}
      />
      {t(status.online ? `${ROUTE}.statusOnline` : `${ROUTE}.statusOffline`)}
    </span>
  );
}

function RouteRow({
  selected,
  icon,
  title,
  tag,
  hint,
  side,
  children,
}: {
  selected: boolean;
  icon: React.ReactNode;
  title: string;
  tag?: string | null;
  hint?: React.ReactNode;
  side?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <li
      aria-current={selected ? 'true' : undefined}
      className={cn('flex items-start gap-3 px-4 py-3', selected && 'bg-[color-mix(in_srgb,var(--text-primary)_3%,transparent)]')}
    >
      <span
        aria-hidden
        className={cn(
          'mt-1.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border-[1.5px]',
          selected ? 'border-[var(--text-primary)]' : 'border-[var(--text-tertiary)]',
        )}
      >
        {selected ? <span className="h-2 w-2 rounded-full bg-[var(--text-primary)]" /> : null}
      </span>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex min-h-7 items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2">
            <span aria-hidden className="shrink-0 text-[var(--text-tertiary)]">{icon}</span>
            <span className="truncate text-13 font-medium text-[var(--text-primary)]">{title}</span>
            {tag ? (
              <Badge tone="outline">
                {tag}
              </Badge>
            ) : null}
            {selected ? <InUse /> : null}
          </div>
          {side ? <div className="flex h-7 shrink-0 items-center gap-1">{side}</div> : null}
        </div>
        {hint ? <div className="min-w-0 text-12 leading-[1.5] text-[var(--text-secondary)]">{hint}</div> : null}
        {children ? <div className="mt-3">{children}</div> : null}
      </div>
    </li>
  );
}

function TaskPanel({ job, controller }: { job: SelfHostedRelayDeployJobView; controller: SelfHostedRelayController }) {
  const { t } = useTranslation();
  const elapsed = useElapsed(job);
  const running = job.status === 'running';
  return (
    <div className="flex flex-col gap-3">
      <CardHeader
        title={t(`${DEPLOY}.${running ? 'running' : 'failed'}.${job.action}`)}
        trailing={elapsed !== null ? t(`${DEPLOY}.elapsed`, { time: formatDuration(elapsed) }) : null}
      />
      <JobSteps job={job} />
      <JobLog job={job} />
      {running || !job.relayId ? null : job.action === 'uninstall' ? (
        <RemovalFallback controller={controller} relayId={job.relayId} />
      ) : (
        <Actions>
          <Button size="sm" disabled={controller.busy} onClick={() => void controller.run({ type: 'upgrade-deployment', relayId: job.relayId! })}>
            {t(`${DEPLOY}.retry`)}
          </Button>
        </Actions>
      )}
    </div>
  );
}

function Stat({ label, value, sub }: { label: string; value: React.ReactNode; sub?: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 px-3 py-2.5">
      <dt className="text-11 text-[var(--text-tertiary)]">{label}</dt>
      <dd className="break-words text-13 font-medium text-[var(--text-primary)]">{value}</dd>
      {sub ? <dd className="break-words text-11 text-[var(--text-tertiary)]">{sub}</dd> : null}
    </div>
  );
}

const DAY_MS = 24 * 60 * 60 * 1000;
const keepName = (text: string) => text.replace(/Agent-Net/g, 'Agent‑Net');

function IconAction({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <Tip text={label}>
      <Button
        variant="secondary"
        tone="quiet"
        size="sm"
        className="w-7 px-0"
        aria-label={label}
        disabled={disabled}
        onClick={onClick}
      >
        {children}
      </Button>
    </Tip>
  );
}

function ServerDetails({
  state,
  deployment,
  controller,
  status,
}: {
  state: SelfHostedRelayState;
  deployment: SelfHostedRelayDeploymentView;
  controller: SelfHostedRelayController;
  status: SelfHostedRelayDeploymentStatus | null;
}) {
  const { t } = useTranslation();
  const job = state.deployJob;
  const task = job && job.relayId === deployment.relayId && job.action !== 'deploy' && job.status !== 'done' ? job : null;
  const busy = controller.busy || job?.status === 'running' || Boolean(state.dockerClaiming);
  const expiresAt = status?.certificateExpiresAt ? Date.parse(status.certificateExpiresAt) : NaN;
  const daysLeft = Number.isFinite(expiresAt) ? Math.max(0, Math.ceil((expiresAt - Date.now()) / DAY_MS)) : null;
  return (
    <div className="overflow-hidden rounded-lg border border-[var(--border-default)]">
      {status && !status.online ? (
        <div className="border-b border-[var(--border-default)] px-3 py-2.5">
          <ErrorText>{t(`${MANAGE}.offline`)}</ErrorText>
        </div>
      ) : null}
      <dl className="grid grid-cols-2 border-[var(--border-default)] sm:grid-cols-4 [&>*]:border-[var(--border-default)] [&>*:nth-child(even)]:border-l [&>*:nth-child(n+3)]:border-t sm:[&>*:nth-child(n+3)]:border-t-0 sm:[&>*+*]:border-l">
        <Stat
          label={t(`${MANAGE}.devices`)}
          value={status?.devices !== undefined ? t(`${MANAGE}.deviceCount`, { count: status.devices }) : '—'}
          sub={status?.onlineDevices !== undefined ? t(`${MANAGE}.onlineCount`, { count: status.onlineDevices }) : null}
        />
        <Stat
          label={t(`${MANAGE}.certificate`)}
          value={
            !status?.online
              ? '—'
              : daysLeft !== null
                ? t(`${MANAGE}.certificateDays`, { count: daysLeft })
                : t(`${MANAGE}.certificateSite`)
          }
          sub={status?.online && daysLeft !== null ? t(`${MANAGE}.certificateRenew`) : null}
        />
        <Stat
          label={t(`${MANAGE}.version`)}
          value={deployment.relayVersion}
          sub={
            <>
              {status?.agentNet !== undefined ? (
                <span className="block">{keepName(t(status.agentNet ? `${MANAGE}.protocolsBoth` : `${MANAGE}.protocolsLegacy`))}</span>
              ) : null}
              {deployment.kind === 'docker' ? (
                <span className="block">{t(`${MANAGE}.dockerUpgradeHint`)}</span>
              ) : deployment.upgradeAvailable ? (
                <>
                  {status?.online && !status.tenants ? <span className="block">{t(`${MANAGE}.upgradeForSharing`)}</span> : null}
                  <Button
                    variant="secondary"
                    size="xs"
                    compact
                    className="mt-1"
                    disabled={busy}
                    onClick={() => void controller.run({ type: 'upgrade-deployment', relayId: deployment.relayId })}
                  >
                    {t(`${SERVER}.upgrade`, { version: state.bundledRelayVersion ?? '' })}
                  </Button>
                </>
              ) : (
                <span className="block">{t(`${MANAGE}.latest`)}</span>
              )}
            </>
          }
        />
        <Stat
          label={t(`${MANAGE}.connection`)}
          value={state.connection === 'agent-net' ? 'Agent-Net' : 'Device Link'}
          sub={keepName(t(state.connection === 'agent-net' ? `${MANAGE}.connectionEncrypted` : `${MANAGE}.connectionLegacy`))}
        />
      </dl>
      {task ? (
        <div className="border-t border-[var(--border-default)] px-3 py-3">
          <TaskPanel job={task} controller={controller} />
        </div>
      ) : (
        <PendingRequests state={state} />
      )}
    </div>
  );
}

function TenantList({ tenants, controller }: { tenants: SelfHostedRelayTenantView[]; controller: SelfHostedRelayController }) {
  const { t } = useTranslation();
  const confirm = useConfirm();
  const k = 'settings.remoteControl.relay.tenants';
  if (tenants.length === 0) return null;
  const revoke = (tenant: SelfHostedRelayTenantView) => {
    void confirm(
      t(`${k}.revokeTitle`, { account: tenant.accountName }),
      t(`${k}.revokeDescription`, { account: tenant.accountName }),
      t(`${k}.revoke`),
    ).then((ok) => {
      if (ok) void controller.run({ type: 'revoke-tenant', tenantId: tenant.tenantId });
    });
  };
  return (
    <div className="flex flex-col gap-2" data-testid="relay-tenants">
      <p className="px-1 text-12 font-medium text-[var(--text-secondary)]">{t(`${k}.title`)}</p>
      <ul className="flex flex-col divide-y divide-[var(--border-default)] overflow-hidden rounded-xl bg-[var(--settings-input-bg)]">
        {tenants.map((tenant) => (
          <li key={tenant.tenantId} className="flex items-center justify-between gap-3 px-4 py-2.5">
            <div className="flex min-w-0 items-center gap-2.5">
              <UserRound aria-hidden size={15} className="shrink-0 text-[var(--text-tertiary)]" />
              <div className="flex min-w-0 flex-col">
                <span className="truncate text-13 font-medium text-[var(--text-primary)]">{tenant.accountName}</span>
                <span className="text-12 text-[var(--text-secondary)]">
                  {t(`${k}.devices`, { count: tenant.devices })} · {t(tenant.online ? `${k}.online` : `${k}.offline`)}
                </span>
              </div>
            </div>
            <IconAction label={t(`${k}.revoke`)} disabled={controller.busy} onClick={() => revoke(tenant)}>
              <Trash2 aria-hidden size={14} />
            </IconAction>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function RelayServicePanel({ controller }: { controller: SelfHostedRelayController }) {
  const { t } = useTranslation();
  const confirmDialog = useOptionalConfirmDialog();
  const confirm = useConfirm();
  const [form, setForm] = useState<'none' | 'host' | 'join' | 'docker'>('none');
  const [dockerInitial, setDockerInitial] = useState<SelfHostedRelayDeploymentView | null>(null);
  const [dockerOpenKey, setDockerOpenKey] = useState(0);
  const [deployOpen, setDeployOpen] = useState(false);
  const [deployInitial, setDeployInitial] = useState<DeployTarget | null>(null);
  const [deployInForm, setDeployInForm] = useState(false);
  const [deployOpenKey, setDeployOpenKey] = useState(0);
  const [renaming, setRenaming] = useState<SelfHostedRelayDeploymentView | null>(null);
  const [sharing, setSharing] = useState(false);
  const { state, error } = controller;
  const hosts = useSshHosts(Boolean(state?.available), deployOpen);
  const k = 'settings.remoteControl.relay';
  const job = state?.deployJob ?? null;
  const previousJobStatus = useRef(job?.status);
  const activeServer = state?.deployments.find((deployment) => deployment.active && deployment.relayVersion) ?? null;
  const deploymentStatus = useDeploymentStatus(state?.available ? activeServer?.relayId ?? null : null);

  useEffect(() => {
    if (previousJobStatus.current === 'running' && job?.status === 'done' && job.action === 'uninstall') {
      toast.success(t(`${DEPLOY}.done.uninstall`));
    }
    previousJobStatus.current = job?.status;
  }, [job?.status, job?.action, t]);

  useEffect(() => {
    if (state?.join.status === 'joined' && form === 'join') setForm('none');
  }, [state?.join.status, form]);

  if (!state) return null;
  if (!state.available) {
    return (
      <Card>
        <Hint>{t(`${k}.unavailable`)}</Hint>
      </Card>
    );
  }

  const relay = state.relay;
  const isHost = relay?.origin === 'host';
  const isServer = relay?.origin === 'server';
  const isMember = relay?.origin === 'join';
  const shared = isMember ? relay?.shared ?? null : null;
  const isSharedOwner = Boolean(shared && relay?.role === 'owner');
  const confirmKey = isHost ? 'owner' : isServer ? 'server' : isSharedOwner ? 'sharedOwner' : 'member';
  const leavingMember = (name: string) => t(isSharedOwner ? `${ROUTE}.switchFromShared` : `${ROUTE}.switchFromMember`, { name });
  const busy = controller.busy || job?.status === 'running' || Boolean(state.dockerClaiming);

  const switchToOfficial = async () => {
    const ok = !confirmDialog || (await confirmDialog.confirm({
      title: t(`${k}.confirm.${confirmKey}Title`),
      description: t(`${k}.confirm.${confirmKey}Description`, { name: relay?.name ?? '' }),
      confirmText: t(`${k}.actions.useOfficial`),
      confirmVariant: isHost ? 'destructive' : 'default',
    }));
    if (ok) {
      setForm('none');
      await controller.run({ type: 'use-official' });
    }
  };
  const switchToDeployment = async (deployment: SelfHostedRelayDeploymentView) => {
    const ok = !confirmDialog || (await confirmDialog.confirm({
      title: t(`${ROUTE}.switchTitle`, { name: deployment.name }),
      description: isMember
        ? leavingMember(relay?.name ?? '')
        : t(isHost ? `${ROUTE}.switchFromHost` : `${ROUTE}.switchFromOfficial`, { name: deployment.name }),
      confirmText: t(`${ROUTE}.switchConfirm`),
      confirmVariant: isHost ? 'destructive' : 'default',
    }));
    if (!ok) return;
    setForm('none');
    await controller.run({ type: 'use-deployment', relayId: deployment.relayId });
  };
  const switchToDeploymentById = (relayId: string) => {
    const deployment = state.deployments.find((item) => item.relayId === relayId);
    if (deployment) void switchToDeployment(deployment);
  };
  const switchToAccountRelay = async (offer: SelfHostedRelayAccountRelayView) => {
    const leaving = isHost ? t(`${ROUTE}.switchFromHost`) : isMember ? leavingMember(relay?.name ?? '') : '';
    const ok = !confirmDialog || (await confirmDialog.confirm({
      title: t(`${ROUTE}.switchTitle`, { name: offer.name }),
      description: [t(`${ROUTE}.switchToAccount`, { device: offer.ownerDeviceName }), leaving].filter(Boolean).join(' '),
      confirmText: t(`${ROUTE}.switchConfirm`),
      confirmVariant: isHost ? 'destructive' : 'default',
    }));
    if (!ok) return;
    setForm('none');
    await controller.run({ type: 'join-account-relay', ownerDeviceId: offer.ownerDeviceId, relayId: offer.relayId });
  };
  const removeDeployment = async (deployment: SelfHostedRelayDeploymentView): Promise<boolean> => {
    if (deployment.kind === 'docker') {
      const ok = await confirm(t(`${SERVER}.forgetTitle`), t(`${k}.docker.removeDescription`), t(`${SERVER}.remove`));
      if (!ok) return false;
      return controller.run({ type: 'forget-deployment', relayId: deployment.relayId });
    }
    const ok = await confirm(t(`${SERVER}.removeTitle`), t(`${SERVER}.removeDescription`), t(`${SERVER}.remove`));
    if (!ok) return false;
    return controller.run({ type: 'uninstall-deployment', relayId: deployment.relayId, removeData: true });
  };
  const openDeploy = (initial: DeployTarget | null, inForm: boolean) => {
    controller.clearError();
    setForm('none');
    setDeployInitial(initial);
    setDeployInForm(inForm);
    setDeployOpenKey((value) => value + 1);
    setDeployOpen(true);
  };
  const openForm = (next: 'host' | 'join' | 'docker') => {
    controller.clearError();
    if (next !== 'docker') setDockerInitial(null);
    setForm(next);
  };
  const openDockerForm = (initial: SelfHostedRelayDeploymentView | null) => {
    controller.clearError();
    setDockerInitial(initial);
    setDockerOpenKey((value) => value + 1);
    setForm('docker');
  };
  const closeForm = () => {
    controller.clearError();
    setDockerInitial(null);
    setForm('none');
  };
  const openRename = (deployment: SelfHostedRelayDeploymentView) => {
    controller.clearError();
    setRenaming(deployment);
  };
  const closeRename = () => {
    controller.clearError();
    setRenaming(null);
  };
  const closeJoin = () => {
    if (state.join.status === 'connecting' || state.join.status === 'waiting') void controller.run({ type: 'cancel-join' });
    closeForm();
  };
  const switchAction = (name: string, onClick: () => void) => (
    <IconAction label={t(`${ROUTE}.useNamed`, { name })} disabled={busy} onClick={onClick}>
      <ArrowRightLeft aria-hidden size={14} />
    </IconAction>
  );
  const shareAction = (
    <IconAction
      label={t(`${k}.share.action`)}
      disabled={busy}
      onClick={() => {
        controller.clearError();
        setSharing(true);
      }}
    >
      <Share2 aria-hidden size={14} />
    </IconAction>
  );
  const runningHint = (text: string) => (
    <span className="inline-flex items-center gap-1.5">
      <Spinner size={12} />
      {text}
    </span>
  );

  const serverRow = (deployment: SelfHostedRelayDeploymentView) => {
    const isDocker = deployment.kind === 'docker';
    const rowJob = job?.relayId === deployment.relayId ? job : null;
    const running = rowJob?.status === 'running';
    const deploying = running && rowJob.action === 'deploy';
    const removing = running && rowJob.action === 'uninstall';
    const complete = Boolean(deployment.relayVersion);
    const needsResume = !complete || (rowJob?.action === 'deploy' && rowJob.status === 'failed');
    const inUse = Boolean(isServer && deployment.active);
    const showStatus = inUse && complete && (deploymentStatus.status || deploymentStatus.checking);
    const hint = deploying ? (
      runningHint(t(`${ROUTE}.deployingStep`, { step: stepLabel(t, rowJob.step) }))
    ) : removing ? (
      runningHint(t(`${DEPLOY}.running.uninstall`))
    ) : needsResume ? (
      t(`${DEPLOY}.failed.deploy`)
    ) : (
      <span className="flex min-w-0 flex-wrap items-center gap-x-1.5">
        <span className="truncate">
          {isDocker ? (
            <span className="font-mono">{deployment.address}</span>
          ) : (
            <>
              {hostLabel(hosts, deployment.sshHostId)} · <span className="font-mono">{deployment.address}</span>
            </>
          )}
        </span>
        {showStatus ? (
          <>
            <span aria-hidden>·</span>
            <StatusLabel status={deploymentStatus.status} checking={deploymentStatus.checking} />
            <IconAction label={t(`${MANAGE}.check`)} disabled={deploymentStatus.checking} onClick={deploymentStatus.refresh}>
              <span className={cn('inline-flex shrink-0', deploymentStatus.checking && 'animate-spinner motion-reduce:animate-none')}>
                <RefreshCw aria-hidden size={12} />
              </span>
            </IconAction>
          </>
        ) : null}
      </span>
    );
    const side = deploying ? (
      <Button variant="secondary" size="sm" onClick={() => openDeploy(null, false)}>
        {t(`${ROUTE}.viewProgress`)}
      </Button>
    ) : removing ? null : needsResume ? (
      <div className="flex shrink-0 items-center gap-1">
        <Button
          variant="secondary"
          size="sm"
          disabled={busy}
          data-settings-search-action="Resume incomplete server or Docker relay deployment"
          onClick={() =>
            isDocker
              ? openDockerForm(deployment)
              : rowJob?.action === 'deploy'
                ? openDeploy(null, false)
                : openDeploy({ sshHostId: deployment.sshHostId, address: deployment.address, name: deployment.name, relayId: deployment.relayId }, true)
          }
        >
          {t(`${ROUTE}.resume`)}
        </Button>
        {isDocker ? (
          <IconAction label={t(`${MANAGE}.remove`)} disabled={busy} onClick={() => void removeDeployment(deployment)}>
            <Trash2 aria-hidden size={14} />
          </IconAction>
        ) : null}
      </div>
    ) : (
      <RouteSide
        switchAction={deployment.active ? null : switchAction(deployment.name, () => void switchToDeployment(deployment))}
        actions={[
          inUse && complete ? shareAction : null,
          <IconAction key="rename" label={t(`${ROUTE}.rename`)} disabled={busy} onClick={() => openRename(deployment)}>
            <Pencil aria-hidden size={14} />
          </IconAction>,
          <IconAction key="remove" label={t(`${MANAGE}.remove`)} disabled={busy} onClick={() => removeDeployment(deployment)}>
            <Trash2 aria-hidden size={14} />
          </IconAction>,
        ]}
      />
    );
    const failedTask = rowJob && rowJob.action !== 'deploy' && rowJob.status === 'failed' ? rowJob : null;
    return (
      <RouteRow
        key={deployment.relayId}
        selected={inUse}
        icon={isDocker ? <Box size={15} /> : <Server size={15} />}
        title={deploying && rowJob.target ? rowJob.target.name : deployment.name}
        tag={t(isDocker ? `${ROUTE}.kindDocker` : `${ROUTE}.kindServer`)}
        hint={hint}
        side={side}
      >
        {inUse && complete && !removing ? (
          <ServerDetails state={state} deployment={deployment} controller={controller} status={deploymentStatus.status} />
        ) : failedTask ? (
          <div className="rounded-lg border border-[var(--border-default)] px-3 py-3">
            <TaskPanel job={failedTask} controller={controller} />
          </div>
        ) : null}
      </RouteRow>
    );
  };
  const pendingDeploy =
    job?.action === 'deploy' && job.status !== 'done' && !state.deployments.some((deployment) => deployment.relayId === job.relayId)
      ? job
      : null;

  const accountRelays = state.accountRelays ?? [];
  const accountJoin = 'accountRelayId' in state.join ? state.join : null;
  const accountRow = (offer: SelfHostedRelayAccountRelayView) => {
    const inUse = Boolean(isMember && relay?.relayId === offer.relayId);
    const joining = accountJoin?.accountRelayId === offer.relayId && (accountJoin.status === 'connecting' || accountJoin.status === 'waiting');
    const failed = accountJoin?.accountRelayId === offer.relayId && accountJoin.status === 'failed' ? accountJoin.error : null;
    const address = offer.baseUrl.replace(/^https?:\/\//, '');
    const kindTag = offer.kind === 'host' ? `${ROUTE}.kindComputer` : offer.kind === 'shared' ? `${ROUTE}.kindShared` : `${ROUTE}.kindServer`;
    return (
      <RouteRow
        key={`${offer.ownerDeviceId}:${offer.relayId}`}
        selected={inUse}
        icon={offer.kind === 'host' ? <Monitor size={15} /> : offer.kind === 'shared' ? <Users size={15} /> : <Server size={15} />}
        title={offer.name}
        tag={t(kindTag)}
        hint={
          joining ? (
            runningHint(t(`${ROUTE}.accountJoining`, { device: offer.ownerDeviceName }))
          ) : (
            <span className="flex min-w-0 flex-wrap items-center gap-x-1.5">
              <span className="truncate font-mono">{address}</span>
              {offer.kind === 'shared' && offer.sharedBy ? (
                <>
                  <span aria-hidden>·</span>
                  <span>{t(`${ROUTE}.sharedBy`, { name: offer.sharedBy })}</span>
                </>
              ) : null}
              <span aria-hidden>·</span>
              <span>
                {t(offer.kind === 'shared' ? `${ROUTE}.accountJoinedOn` : `${ROUTE}.accountManagedOn`, { device: offer.ownerDeviceName })}
              </span>
            </span>
          )
        }
        side={<RouteSide switchAction={inUse || joining ? null : switchAction(offer.name, () => void switchToAccountRelay(offer))} />}
      >
        {failed ? <ErrorText>{t(`${k}.errors.${failed}`, { device: offer.ownerDeviceName })}</ErrorText> : null}
      </RouteRow>
    );
  };
  const joinedAccountRelay = Boolean(isMember && relay && accountRelays.some((offer) => offer.relayId === relay.relayId));

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        <ul className="flex flex-col divide-y divide-[var(--border-default)] overflow-hidden rounded-xl bg-[var(--settings-input-bg)]">
          <RouteRow
            selected={!relay}
            icon={<Cloud size={15} />}
            title={t(`${k}.summary.official`)}
            tag={t(`${ROUTE}.defaultTag`)}
            hint={t(`${ROUTE}.officialHint`)}
            side={<RouteSide switchAction={relay ? switchAction(t(`${k}.summary.official`), () => void switchToOfficial()) : null} />}
          />
          {state.deployments.map(serverRow)}
          {pendingDeploy ? (
            <RouteRow
              selected={false}
              icon={<Server size={15} />}
              title={pendingDeploy.target?.name ?? ''}
              tag={t(`${ROUTE}.kindServer`)}
              hint={
                pendingDeploy.status === 'running'
                  ? runningHint(t(`${ROUTE}.deployingStep`, { step: stepLabel(t, pendingDeploy.step) }))
                  : t(`${DEPLOY}.failed.deploy`)
              }
              side={
                <Button variant="secondary" size="sm" onClick={() => openDeploy(null, false)}>
                  {t(pendingDeploy.status === 'running' ? `${ROUTE}.viewProgress` : `${ROUTE}.resume`)}
                </Button>
              }
            />
          ) : null}
          {accountRelays.map(accountRow)}
          <RouteRow
            selected={isHost}
            icon={<Monitor size={15} />}
            title={t(`${ROUTE}.hostTitle`)}
            hint={
              isHost && state.host.running
                ? t(`${k}.host.running`, {
                    address: state.host.externalUrl ?? state.host.suggestedUrls[0] ?? `127.0.0.1:${state.host.port}`,
                  })
                : t(`${ROUTE}.hostHint`)
            }
            side={
              <RouteSide
                switchAction={isHost ? null : switchAction(t(`${ROUTE}.hostTitle`), () => openForm('host'))}
                actions={[
                  isHost && state.host.running ? shareAction : null,
                  isHost ? (
                    <IconAction key="settings" label={t(`${k}.actions.editHost`)} onClick={() => openForm('host')}>
                      <Settings2 aria-hidden size={14} />
                    </IconAction>
                  ) : null,
                ]}
              />
            }
          >
            {isHost && state.host.running && state.pendingRequests.length > 0 ? (
              <div className="rounded-lg border border-[var(--border-default)] px-3 py-3">
                <PendingRequests state={state} bare />
              </div>
            ) : null}
          </RouteRow>
          {isMember && relay && !joinedAccountRelay ? (
            <RouteRow
              selected
              icon={shared ? <Users size={15} /> : <Link2 size={15} />}
              title={relay.name}
              tag={t(shared ? `${ROUTE}.kindShared` : `${ROUTE}.kindJoined`)}
              hint={
                <span className="flex min-w-0 flex-wrap items-center gap-x-1.5">
                  <span className="truncate font-mono">{relay.baseUrl}</span>
                  {shared ? (
                    <>
                      <span aria-hidden>·</span>
                      <span>{shared.ownerName ? t(`${ROUTE}.sharedBy`, { name: shared.ownerName }) : t(`${ROUTE}.sharedByOther`)}</span>
                    </>
                  ) : null}
                </span>
              }
              side={<RouteSide />}
            />
          ) : null}
          <li className="px-4 py-2">
            <div className="-mx-3 flex flex-wrap items-center gap-1">
              <Button
                variant="secondary"
                size="sm"
                tone="quiet"
                compact
                disabled={!state.bundledRelayVersion || busy}
                onClick={() => openDeploy(null, true)}
              >
                <Plus aria-hidden size={13} />
                {t(`${k}.actions.deploy`)}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                tone="quiet"
                compact
                disabled={busy}
                data-settings-search-action="Open dialog to deploy and claim a Docker self-hosted relay"
                onClick={() => openDockerForm(null)}
              >
                <Box aria-hidden size={13} />
                {t(`${k}.actions.docker`)}
              </Button>
              {!relay ? (
                <Button variant="secondary" size="sm" tone="quiet" compact disabled={busy} onClick={() => openForm('join')}>
                  <Link2 aria-hidden size={13} />
                  {t(`${k}.actions.join`)}
                </Button>
              ) : null}
            </div>
          </li>
        </ul>
        {state.issue ? (
          <ErrorText>
            {t(`${k}.issue.${state.issue}`)} {t(`${k}.issue.next`)}
          </ErrorText>
        ) : null}
        {isHost && state.host.error ? (
          <ErrorText>{t(`${k}.errors.${state.host.error}`, { port: state.host.port })}</ErrorText>
        ) : null}
        {isServer || (isHost && state.host.running) || isSharedOwner ? (
          <p className="flex items-start gap-2 text-12 leading-[1.5] text-[var(--text-tertiary)]">
            <Info aria-hidden size={13} className="mt-0.5 shrink-0" />
            {t(isSharedOwner ? `${ROUTE}.sharedOwnDevicesHint` : `${ROUTE}.ownDevicesHint`)}
          </p>
        ) : null}
        <p className="flex items-start gap-2 text-12 leading-[1.5] text-[var(--text-tertiary)]">
          <Info aria-hidden size={13} className="mt-0.5 shrink-0" />
          {t(`${k}.limits`)}
        </p>
      </div>
      {state.tenants && (isServer || isHost) ? <TenantList tenants={state.tenants} controller={controller} /> : null}
      {!deployOpen && form === 'none' && !renaming && error && error !== 'CANCELLED' ? (
        <CommandError error={error} port={state.host.port} detail={controller.errorDetail} />
      ) : null}
      <FormDialog
        open={form === 'host'}
        onClose={closeForm}
        title={isHost ? t(`${ROUTE}.hostTitle`) : t(`${k}.host.title`)}
        description={t(`${k}.host.hint`)}
      >
        <HostForm
          state={state}
          controller={controller}
          notice={!isHost && isMember ? leavingMember(relay?.name ?? '') : null}
          onDone={closeForm}
        />
      </FormDialog>
      <FormDialog open={form === 'join'} onClose={closeJoin} title={t(`${k}.join.title`)} description={t(`${k}.join.hint`)}>
        <JoinForm state={state} controller={controller} onClose={closeJoin} />
      </FormDialog>
      <FormDialog open={form === 'docker'} onClose={closeForm} title={t(`${k}.docker.title`)} description={t(`${k}.docker.hint`)}>
        <DockerForm
          key={dockerInitial ? dockerInitial.relayId : `new-${dockerOpenKey}`}
          controller={controller}
          initial={dockerInitial}
          onRemove={
            dockerInitial
              ? async () => {
                  if (await removeDeployment(dockerInitial)) closeForm();
                }
              : undefined
          }
          onClose={closeForm}
        />
      </FormDialog>
      {sharing && relay && relay.role === 'owner' ? (
        <RelayShareDialog relayName={relay.name} onClose={() => setSharing(false)} />
      ) : null}
      <FormDialog open={Boolean(renaming)} onClose={closeRename} title={t(`${ROUTE}.rename`)} description={t(`${ROUTE}.renameHint`)}>
        {renaming ? <RenameForm key={renaming.relayId} deployment={renaming} controller={controller} onClose={closeRename} /> : null}
      </FormDialog>
      <DeployDialog
        open={deployOpen}
        onOpenChange={setDeployOpen}
        state={state}
        controller={controller}
        hosts={hosts}
        initial={deployInitial}
        startInForm={deployInForm}
        openKey={deployOpenKey}
        onUse={switchToDeploymentById}
        onOpenDocker={() => {
          setDeployOpen(false);
          openDockerForm(null);
        }}
      />
    </div>
  );
}
