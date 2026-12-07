import { randomUUID } from 'node:crypto';

export interface OneShotTicketStore<T> {
  issue(value: T): string;
  consume(token: string): T | null;
}

export function createOneShotTicketStore<T>(options: {
  ttlMs: number;
  maxEntries: number;
  now?: () => number;
}): OneShotTicketStore<T> {
  const now = options.now ?? Date.now;
  const tickets = new Map<string, { value: T; expiresAt: number }>();
  return {
    issue(value: T): string {
      const current = now();
      for (const [token, entry] of tickets) {
        if (entry.expiresAt <= current) tickets.delete(token);
      }
      while (tickets.size >= options.maxEntries) {
        const oldest = tickets.keys().next().value;
        if (oldest === undefined) break;
        tickets.delete(oldest);
      }
      const token = randomUUID();
      tickets.set(token, { value, expiresAt: current + options.ttlMs });
      return token;
    },
    consume(token: string): T | null {
      const entry = tickets.get(token);
      tickets.delete(token);
      if (!entry || entry.expiresAt <= now()) return null;
      return entry.value;
    },
  };
}
