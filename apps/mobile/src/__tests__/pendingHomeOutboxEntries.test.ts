import { afterEach, describe, expect, it } from "vitest";
import type { DurableOutboxRecord } from "../session/durableOutbox";
import { selectPendingHomeOutboxEntries } from "../session/pendingHomeOutboxEntries";
import { remoteSessionStore } from "../session/remoteSessionStore";
import {
  cacheHomeListSnapshot,
  clearCachedHomeListSnapshot,
  getCachedHomeListSnapshot,
} from "../session/mobileHomeListCache";

const ACCOUNT_A = "acct-a";
const ACCOUNT_B = "acct-b";
const DEVICE_1 = "dev-win-1";
const DEVICE_2 = "dev-mac-2";
const SESSION_ID = "sess-30034-new";
const NOW_MS = Date.parse("2027-01-02T09:30:00.000Z");
const NOW_ISO = new Date(NOW_MS).toISOString();

function makeCreationRecord(overrides: Partial<DurableOutboxRecord> = {}): DurableOutboxRecord {
  return {
    version: 1,
    accountId: ACCOUNT_A,
    deviceId: DEVICE_1,
    createdAt: NOW_MS,
    state: "queued",
    uploads: [],
    item: {
      clientId: "client-1",
      sessionId: SESSION_ID,
      text: "Hello with 14.82MB mp4",
      attachmentSlots: [],
      waitingIds: [],
      failedIds: [],
      slotByLocalId: {},
      createdAt: NOW_ISO,
    } as unknown as DurableOutboxRecord["item"],
    creation: {
      draft: { firstMessage: "Hello with 14.82MB mp4" } as NonNullable<DurableOutboxRecord["creation"]>["draft"],
      deviceName: "Windows Desktop",
      planModeArm: false,
      restorePermissionMode: null,
    },
    ...overrides,
  };
}

describe("selectPendingHomeOutboxEntries (issue #30034)", () => {
  afterEach(async () => {
    remoteSessionStore.setDeviceSessions(DEVICE_1, "Windows Desktop", [], { status: "active", subscription: null });
    await clearCachedHomeListSnapshot();
  });

  it("keeps formal visibleSessions and home cache at 0 while exposing 1 pending entry across 2 refreshes", async () => {
    remoteSessionStore.upsertDeviceSession(DEVICE_1, "Windows Desktop", {
      id: SESSION_ID,
      userId: ACCOUNT_A,
      title: "Hello with 14.82MB mp4",
      status: "active",
      source: null,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
      pendingLocalCreation: true,
      creationPreviewOnly: true,
    } as unknown as Parameters<typeof remoteSessionStore.upsertDeviceSession>[2]);

    const record = makeCreationRecord({
      state: "sending",
      uploads: [{
        slot: 0,
        fileName: "clip.mp4",
        name: "clip.mp4",
        kind: "file",
        size: 14_820_000,
      }],
    });

    // Two list refreshes while host still has no confirmed session.
    remoteSessionStore.setDeviceSessions(DEVICE_1, "Windows Desktop", [], { status: "active", subscription: null });
    remoteSessionStore.setDeviceSessions(DEVICE_1, "Windows Desktop", [], { status: "active", subscription: null });

    const formalVisible = remoteSessionStore.getVisibleSessions();
    cacheHomeListSnapshot(ACCOUNT_A, [{
      deviceId: DEVICE_1,
      deviceName: "Windows Desktop",
      sessions: remoteSessionStore.getSessions(),
      updatedAt: NOW_ISO,
    }] as unknown as Parameters<typeof cacheHomeListSnapshot>[1]);
    const cached = (await getCachedHomeListSnapshot(ACCOUNT_A)).flatMap((d) => d.sessions);
    const pending = selectPendingHomeOutboxEntries({
      records: [record],
      accountKey: ACCOUNT_A,
      formalSessionIds: new Set(formalVisible.map((s) => s.id)),
    });

    expect(formalVisible.filter((s) => s.id === SESSION_ID)).toHaveLength(0);
    expect(cached.filter((s) => s.id === SESSION_ID)).toHaveLength(0);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      sessionId: SESSION_ID,
      deviceId: DEVICE_1,
      deviceName: "Windows Desktop",
      phase: "uploading",
    });
  });

  it("maps phases accurately: pending, uploading, creating (no attachments), and retryable failed", () => {
    const pending = selectPendingHomeOutboxEntries({
      records: [makeCreationRecord({ state: "queued" })],
      accountKey: ACCOUNT_A,
      formalSessionIds: new Set(),
    });
    expect(pending[0]?.phase).toBe("pending");

    const creating = selectPendingHomeOutboxEntries({
      records: [makeCreationRecord({
        state: "sending",
        creation: {
          draft: { firstMessage: "No attachment" } as NonNullable<DurableOutboxRecord["creation"]>["draft"],
          deviceName: "Windows Desktop",
          planModeArm: false,
          restorePermissionMode: null,
          hostCreateStarted: true,
        },
      })],
      accountKey: ACCOUNT_A,
      formalSessionIds: new Set(),
    });
    expect(creating[0]?.phase).toBe("creating");

    const failed = selectPendingHomeOutboxEntries({
      records: [makeCreationRecord({ state: "failed", retrySafe: true, error: "timeout" })],
      accountKey: ACCOUNT_A,
      formalSessionIds: new Set(),
    });
    expect(failed[0]).toMatchObject({ phase: "failed", retryable: true, error: "timeout" });
  });

  it("deduplicates when host confirms session and hides cancelled, editReady, or suspended drafts", () => {
    const record = makeCreationRecord({ state: "sending" });
    expect(selectPendingHomeOutboxEntries({
      records: [record],
      accountKey: ACCOUNT_A,
      formalSessionIds: new Set([SESSION_ID]),
    })).toHaveLength(0);

    expect(selectPendingHomeOutboxEntries({
      records: [makeCreationRecord({ cancelRequested: true })],
      accountKey: ACCOUNT_A,
      formalSessionIds: new Set(),
    })).toHaveLength(0);

    expect(selectPendingHomeOutboxEntries({
      records: [makeCreationRecord({
        creation: {
          draft: { firstMessage: "edit" } as NonNullable<DurableOutboxRecord["creation"]>["draft"],
          deviceName: "Windows Desktop",
          planModeArm: false,
          restorePermissionMode: null,
          editReady: true,
        },
      })],
      accountKey: ACCOUNT_A,
      formalSessionIds: new Set(),
    })).toHaveLength(0);

    expect(selectPendingHomeOutboxEntries({
      records: [makeCreationRecord({ suspended: true })],
      accountKey: ACCOUNT_A,
      formalSessionIds: new Set(),
    })).toHaveLength(0);
  });

  it("isolates by account, device, and excludes non-creation follow-up messages", () => {
    const wrongAccount = makeCreationRecord({ accountId: ACCOUNT_B });
    const wrongDevice = makeCreationRecord({ deviceId: DEVICE_2 });
    const followUp = makeCreationRecord({ creation: undefined });

    expect(selectPendingHomeOutboxEntries({
      records: [wrongAccount, wrongDevice, followUp],
      accountKey: ACCOUNT_A,
      formalSessionIds: new Set(),
      deviceIdFilter: DEVICE_1,
    })).toHaveLength(0);
  });
});
