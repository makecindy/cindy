interface CloudGuest {
  protocol?: "tencent-init-key-v1";
  requestId: string;
  receipt: string;
  membershipId: string;
  organizationId: string;
}
interface CloudGuestCredentialStore {
  read(key: string): string | null;
  write(key: string, value: string): void;
  remove(key: string): void;
  withLock<T>(task: () => Promise<T>): Promise<T>;
}
export function readCloudGuest(): Promise<CloudGuest | null>;
export function readCloudGuestSync(): CloudGuest | null;
export function cloudGuestSaved(guest: CloudGuest): Promise<boolean>;
export function hasCloudGuestStateSync(guest: CloudGuest, homeDir?: string): boolean;
export function cloudGuestVerifierKey(guest: CloudGuest): string;
export function markCloudGuestSaved(guest: CloudGuest, store: CloudGuestCredentialStore): Promise<void>;
export function cloudGuestAuthorization(
  guest: CloudGuest,
  deviceId: string,
  authBase: string,
  store: CloudGuestCredentialStore,
  serviceFetch?: typeof fetch,
  options?: {
    persistent?: boolean;
    stopped?: () => boolean;
    onRetrying?: (reason: CloudGuestFailureReason) => void;
  },
): Promise<{ code: string; verifier: string }>;
export function watchCloudGuestReconnect(
  guest: CloudGuest,
  deviceId: string,
  authBase: string,
  store: CloudGuestCredentialStore,
  serviceFetch?: typeof fetch,
  options?: {
    prepare?: () => ((grant: { code: string; verifier: string }) => Promise<void>) | null | undefined;
    stopped?: () => boolean;
    onRetrying?: (reason: CloudGuestFailureReason) => void;
    sleep?: (ms: number) => Promise<void>;
    random?: () => number;
  },
): Promise<void>;
export interface CloudGuestFailureReason {
  reason: "refused" | "unavailable" | "stopped" | "exchange" | "timeout" | "failed";
  status?: number;
  code?: string;
}
export function cloudGuestFailureReason(error: unknown): CloudGuestFailureReason;
export function confirmCloudGuestWhenOnline(
  modelBase: () => string,
  token: () => string | null | undefined,
  serviceFetch?: typeof fetch,
  signal?: AbortSignal,
): void;

export function initializeCloudHostAccess(userDataDir: string): Promise<void>;
