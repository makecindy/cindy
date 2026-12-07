import { expect, it } from "vitest";
import {
  createRtcDiagnosticThrottle,
  rtcDiagnosticSummary,
  RTC_DIAGNOSTIC_REVISION,
} from "../rtcDiagnostics";

it("projects only allowed counters and enums, excluding remote text and credentials", () => {
  expect(
    rtcDiagnosticSummary({
      stage: "config-applied",
      attemptId: "ABCDEF12-1234",
      elapsedMs: 3100,
      source: "native-deadline",
      serverCount: 2,
      turnUrlCount: 0,
      local_host: 3,
      credential: "private",
      urls: ["turn:private:3478"],
      sdp: "private",
      address: "1.2.3.4",
      reason: "secret error",
      localKind: "arbitrary remote text",
      remote_relay: NaN,
    }),
  ).toEqual({
    revision: RTC_DIAGNOSTIC_REVISION,
    stage: "config-applied",
    attempt: "ABCDEF12",
    elapsedMs: 3100,
    source: "native-deadline",
    serverCount: 2,
    turnUrlCount: 0,
    local_host: 3,
    reason: "other",
  });
  expect(rtcDiagnosticSummary({ stage: "unknown private event" })).toBeNull();
});

it("keeps candidate types and native gathering failure codes without their URLs or text", () => {
  expect(
    rtcDiagnosticSummary({
      stage: "ice-error",
      errorCode: 701,
      errorText: "private",
      url: "private",
    }),
  ).toEqual({
    revision: RTC_DIAGNOSTIC_REVISION,
    stage: "ice-error",
    errorCode: 701,
  });
  expect(
    rtcDiagnosticSummary({
      stage: "selected-pair",
      localKind: "relay",
      remoteKind: "host",
      localNetwork: "cellular",
      protocol: "udp",
      relayProtocol: "tls",
      transportPolicy: "relay",
      local_link_local: 12,
      local_capped: 0,
      ip: "100.64.1.2",
    }),
  ).toMatchObject({
    localKind: "relay",
    remoteKind: "host",
    localNetwork: "cellular",
    protocol: "udp",
    relayProtocol: "tls",
    transportPolicy: "relay",
    local_link_local: 12,
    local_capped: 0,
  });
  expect(
    rtcDiagnosticSummary({
      stage: "selected-pair",
      localKind: "relay",
      remoteKind: "host",
      localNetwork: "192.168.1.1",
      protocol: "turn:secret",
      relayProtocol: "arbitrary",
      transportPolicy: "custom",
    }),
  ).toEqual({
    revision: RTC_DIAGNOSTIC_REVISION,
    stage: "selected-pair",
    localKind: "relay",
    remoteKind: "host",
  });
});

it("collapses bursts of identical ice-error diagnostics per attempt while keeping distinct errors and post-window summaries", () => {
  let now = 10_000;
  const filter = createRtcDiagnosticThrottle({ now: () => now, windowMs: 5_000 });
  const stunError = rtcDiagnosticSummary({
    stage: "ice-error",
    attemptId: "ATTEMPT1-AAAA",
    errorCode: 701,
    serverKind: "stun",
    transportKind: "udp",
  });
  const turnError = rtcDiagnosticSummary({
    stage: "ice-error",
    attemptId: "ATTEMPT1-AAAA",
    errorCode: 701,
    serverKind: "turn",
    transportKind: "tcp",
  });
  // First STUN error passes; 59 immediate duplicates are suppressed.
  expect(filter(stunError)).toEqual(stunError);
  for (let i = 0; i < 59; i += 1) {
    now += 1;
    expect(filter(stunError)).toBeNull();
  }
  // Distinct server/transport passes immediately.
  expect(filter(turnError)).toEqual(turnError);
  // After the cooldown window, one summary passes with the suppressed count.
  now += 5_000;
  expect(filter(stunError)).toEqual({ ...stunError, suppressed: 59 });
  // A new attempt resets dedup state immediately.
  const nextAttempt = rtcDiagnosticSummary({
    stage: "ice-error",
    attemptId: "ATTEMPT2-BBBB",
    errorCode: 701,
    serverKind: "stun",
    transportKind: "udp",
  });
  expect(filter(nextAttempt)).toEqual(nextAttempt);
  // Non-ice-error stages are never throttled.
  const firstFrame = rtcDiagnosticSummary({ stage: "first-frame", attemptId: "ATTEMPT2-BBBB" });
  expect(filter(firstFrame)).toEqual(firstFrame);
  expect(filter(firstFrame)).toEqual(firstFrame);
});
