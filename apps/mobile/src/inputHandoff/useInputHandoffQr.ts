import { useEffect, useRef, useState } from "react";
import {
  inputHandoffQrLink,
  type InputHandoffPicture,
  type InputHandoffQrLink,
  type InputHandoffSnapshot,
  type InputHandoffSubmission,
} from "@cindy/device-link";

export type InputHandoffQrState = "idle" | "loading" | "shown" | "sending" | "failed";

export interface InputHandoffQrView {
  state: InputHandoffQrState;
  picture: InputHandoffPicture | null;
  link: InputHandoffQrLink | null;
  text: string | null;
  load(): void;
  tap(x: number, y: number): void;
}

type OpenPicture = (
  snapshot: InputHandoffSnapshot,
  answer: (picture: InputHandoffPicture) => Promise<InputHandoffSubmission>,
) => Promise<void>;

export function useInputHandoffQr({
  snapshot,
  active,
  openPicture,
  onError,
}: {
  snapshot: InputHandoffSnapshot;
  active: boolean;
  openPicture: OpenPicture;
  onError(message: "stale" | "submit" | null): void;
}): InputHandoffQrView {
  const [state, setState] = useState<InputHandoffQrState>("idle");
  const [picture, setPicture] = useState<InputHandoffPicture | null>(null);
  const pending = useRef<{ resolve(submission: InputHandoffSubmission): void; reject(error: Error): void } | null>(null);
  const generation = useRef(0);
  const scan = snapshot.qr === "scan" && snapshot.picture === true && !snapshot.terminal;
  const key = `${snapshot.requestId}:${snapshot.revision}`;
  const revision = useRef(snapshot.revision);
  revision.current = snapshot.revision;

  const drop = () => {
    generation.current++;
    pending.current?.reject(new Error("INPUT_HANDOFF_CLOSED"));
    pending.current = null;
    setPicture(null);
  };

  const load = () => {
    if (!scan || snapshot.remoteInput !== true) return;
    drop();
    const mine = generation.current;
    let answered = false;
    setState("loading");
    onError(null);
    openPicture(snapshot, (next) =>
      new Promise<InputHandoffSubmission>((resolve, reject) => {
        if (generation.current !== mine) {
          reject(new Error("INPUT_HANDOFF_CLOSED"));
          return;
        }
        pending.current = {
          resolve: (submission) => {
            answered = true;
            resolve(submission);
          },
          reject,
        };
        setPicture(next.qr ? next : null);
        setState(next.qr ? "shown" : "failed");
      }),
    )
      .then(() => {
        if (generation.current === mine) setState("sending");
      })
      .catch((e: unknown) => {
        if (generation.current !== mine) return;
        pending.current = null;
        setPicture(null);
        if (answered) onError(e instanceof Error && e.message === "INPUT_HANDOFF_STALE" ? "stale" : "submit");
        setState(answered ? "idle" : "failed");
      });
  };

  useEffect(() => {
    if (active && scan) load();
    else {
      drop();
      setState("idle");
    }
    return drop;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reloads per revision and when the sheet opens
  }, [key, active, scan]);

  const tap = (x: number, y: number) => {
    const reply = pending.current;
    if (!reply || state !== "shown" || snapshot.agentPicture || snapshot.accountVerification) return;
    pending.current = null;
    setState("sending");
    const clamp = (n: number) => Math.min(1, Math.max(0, n));
    reply.resolve({ expectedRevision: revision.current, values: {}, action: { kind: "tap", x: clamp(x), y: clamp(y) } });
  };

  const qr = picture?.qr ?? null;
  return {
    state,
    picture,
    link: qr ? inputHandoffQrLink(qr) : null,
    text: qr?.text ?? null,
    load,
    tap,
  };
}
