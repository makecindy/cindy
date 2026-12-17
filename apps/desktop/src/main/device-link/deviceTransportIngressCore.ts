type TransportKind = 'agent-net' | 'device-link';
type RecordTraffic = (kind: TransportKind, sent: number, received: number) => void;

function cumulativeRecorder(kind: TransportKind, record: RecordTraffic) {
  let sent = 0;
  let received = 0;
  return (nextSent: unknown, nextReceived: unknown) => {
    if (typeof nextSent !== 'number' || !Number.isSafeInteger(nextSent) || nextSent < sent ||
        typeof nextReceived !== 'number' || !Number.isSafeInteger(nextReceived) || nextReceived < received) return;
    record(kind, nextSent - sent, nextReceived - received);
    sent = nextSent;
    received = nextReceived;
  };
}

export function createTransportIngress<Sender extends object>() {
  function bind(check: () => void, record: RecordTraffic) {
    return {
      check,
      deviceLink: cumulativeRecorder('device-link', record),
      agentNet: cumulativeRecorder('agent-net', record),
    };
  }
  const reporters = new WeakMap<Sender, ReturnType<typeof bind>>();
  return {
    register(sender: Sender, capture: () => { check(): void; record: RecordTraffic }) {
      const prior = reporters.get(sender);
      if (prior) { prior.check(); return; }
      const { check, record } = capture();
      check();
      reporters.set(sender, bind(check, record));
    },
    receive(sender: Sender, deliver: () => void) {
      const reporter = reporters.get(sender);
      if (!reporter) throw new Error('TRANSPORT_NOT_REGISTERED');
      reporter.check();
      deliver();
    },
    traffic(sender: Sender, kind: 'deviceLink' | 'agentNet', sent: unknown, received: unknown) {
      const reporter = reporters.get(sender);
      if (!reporter) return;
      reporter.check();
      reporter[kind](sent, received);
    },
    takeFinal(sender: Sender) {
      const reporter = reporters.get(sender);
      reporters.delete(sender);
      return reporter;
    },
  };
}
