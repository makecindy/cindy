import { StringDecoder } from 'node:string_decoder';

export class ScriptLineBuffer {
  private readonly decoder = new StringDecoder('utf8');
  pending = '';

  write(chunk: Buffer, onLine: (line: string) => void): void {
    this.pending += this.decoder.write(chunk);
    let newline: number;
    while ((newline = this.pending.indexOf('\n')) >= 0) {
      const line = this.pending.slice(0, newline);
      this.pending = this.pending.slice(newline + 1);
      onLine(line);
    }
  }

  end(): void {
    this.pending += this.decoder.end();
  }
}

export function trackCall(calls: Set<Promise<void>>, task: Promise<void>): void {
  calls.add(task);
  const remove = () => calls.delete(task);
  void task.then(remove, remove);
}

export function callFailure(id: string, code: string, message: string) {
  return { type: 'call_result', id, ok: false, error: { code, message } };
}
