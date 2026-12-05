import { connection } from '@kit.NetworkKit';

// Only observe while the home ability is visible. Recheck the default network on a
// loss event: another transport may already have replaced the one that disappeared.
export class HomeNetwork {
  private monitor?: connection.NetConnection;
  private registered: boolean = false;
  private revision: number = 0;

  start(report: (unavailable: boolean) => void): void {
    if (this.monitor) return;
    try {
      const monitor = connection.createNetConnection();
      this.monitor = monitor;
      const read = (): void => {
        const revision = ++this.revision;
        connection.hasDefaultNet().then((online: boolean) => {
          if (this.monitor === monitor && revision === this.revision) report(!online);
        }).catch(() => {
          if (this.monitor === monitor && revision === this.revision) report(false);
        });
      };
      monitor.register(error => {
        if (error) {
          if (this.monitor === monitor) { report(false); this.monitor = undefined; }
          return;
        }
        if (this.monitor !== monitor) { monitor.unregister(() => {}); return; }
        this.registered = true;
        monitor.on('netAvailable', read);
        monitor.on('netLost', read);
        monitor.on('netUnavailable', read);
        read();
      });
    } catch { this.monitor = undefined; report(false); }
  }

  stop(): void {
    const monitor = this.monitor;
    this.monitor = undefined;
    ++this.revision;
    if (this.registered) monitor?.unregister(() => {});
    this.registered = false;
  }
}
