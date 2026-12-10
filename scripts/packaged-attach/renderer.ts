export type Message = { id: string | number; clientId?: string; role: string; content?: unknown };
export type Projection = { pendingQueue: { clientId: string }[] };
export type TaskEvent = { type: string; sessionId?: string };
export type AuthView = { canEnterApp: boolean; dataOwnerId: string | null };
export type HostConnectionSnapshot = { instanceId?: string; status: string; connection: number; reason?: string };
export interface Renderer {
  attachConnection?: HostConnectionSnapshot;
  attachTerminalExit?: string;
  attachEvents: TaskEvent[];
  electronAPI: {
    hostClientMode: boolean;
    hostConnection: { onStateChanged(cb: (state: HostConnectionSnapshot) => void): void };
    authInitialize(): Promise<AuthView>;
    windowClose(action?: 'quit'): void;
    terminal: {
      onExit(cb: (event: { id: string }) => void): void;
      create(input: { id: string; cwd: string; shellPref: string }): Promise<unknown>;
      write(id: string, text: string): Promise<void>;
    };
    maker: {
      memoryEntries: { scopes(): Promise<unknown> };
      createCustomProvider(config: unknown): Promise<{ ok: boolean }>;
      input: {
        enqueue(id: string, item: Record<string, unknown>): Promise<unknown>;
        getProjection(id: string): Promise<Projection>;
      };
    };
    localDb: {
      messages: { onCreated(cb: (value: { sessionId: string }) => void): void; list(id: string, opts: { limit: number }): Promise<Message[]> };
      sessions: { create(options: Record<string, unknown>): Promise<{ id: string }> };
    };
  };
}
