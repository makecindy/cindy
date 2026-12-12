export type CompanionCatState =
  | 'idle'
  | 'listening'
  | 'thinking'
  | 'replying'
  | 'voice'
  | 'searching'
  | 'working'
  | 'awaiting'
  | 'error'
  | 'done'
  | 'unread'
  | 'offline';
export type MiniSidebarRow = {
  sessionId: string;
  id: string;
  deviceId?: string;
  current: boolean;
  companion?: string;
  unread?: boolean;
  rowStatus: string;
  cat: CompanionCatState;
  local: boolean;
  title: string;
  preview?: string;
  compactDetail: string;
  lastActivityAt: number;
  phase: 'idle' | 'running' | 'needs-interaction' | 'completed' | 'error';
};
export type MiniTask = MiniSidebarRow;

export function miniTodos(rows: MiniTask[]) {
  const running = rows.filter(
    (row) =>
      row.phase === 'running' ||
      row.rowStatus === 'queued' ||
      row.rowStatus === 'auto-continue' ||
      (!!row.companion && ['thinking', 'searching', 'working', 'replying'].includes(row.cat)),
  );
  const unread = rows.filter((row) => !!row.companion && row.unread === true);
  return {
    running,
    unread,
    count: new Set([...running, ...unread].map((row) => row.sessionId)).size,
  };
}

export type MiniOffset = { dx: number; dy: number };
export const MINI_THEME_TOKENS = [
  'surface-elevated',
  'text-primary',
  'text-secondary',
  'border-default',
  'surface-chip',
  'surface-hover',
  'accent-cta-bg',
  'accent-soft',
  'companion-black-cat-body',
  'shadow-menu',
  'accent-pure-cta-fg',
  'companion-black-cat-collar',
  'companion-black-cat-outline',
  'companion-black-cat-eyes',
] as const;
export type MiniTheme = Partial<Record<(typeof MINI_THEME_TOKENS)[number], string>>;
export type MiniView = {
  theme?: MiniTheme;
  catKey?: string | null;
  petX?: number;
  dark?: boolean;
  listenOffset?: MiniOffset | null;
  owner: number;
  available: boolean;
  tasks: MiniTask[];
};
export type MiniFlightPoint = { x: number; y: number; size: number };
export type MiniFlight = {
  id: number;
  direction: 'out' | 'home';
  from: MiniFlightPoint | null;
  to: MiniFlightPoint | null;
};
export const MINI_LAYOUT = {
  width: 380,
  height: 380,
  petY: 84,
  petSize: 76,
  hitWidth: 126,
} as const;
export const MINI_EDGE = 26;
export const MINI_EVENT = 'cat-mini:action';
export const MINI_SWITCH = 'cat-mini:switch';
export type MiniHomeReply = {
  key: string | null;
  rect: { x: number; y: number; size: number } | null;
};
export type MiniDeliverFile = {
  id: string;
  name: string;
  path: string;
  url?: string;
  ext: string;
  size: number;
  mimeType: string;
};
export type MiniDeliverRequest = {
  local?: boolean;
  owner: number;
  sessionId: string;
  deviceId: string | null;
  text: string;
  file?: MiniDeliverFile;
};
export type MiniDeliverResult = { ok: true } | { ok: false; error: string };

export interface MiniBridge {
  onFlight(listener: (flight: MiniFlight) => void): () => void;
  onCursor(listener: (dx: number, dy: number) => void): () => void;
  onListenOffset(listener: (offset: MiniOffset | null) => void): () => void;
  fly(id: number, x: number, y: number): void;
  landed(id: number): Promise<void>;
  pendingFlight(): Promise<MiniFlight | null>;
  view(): Promise<MiniView>;
  subscribe(listener: (view: MiniView) => void): () => void;
  focus(): Promise<void>;
  onBlur(listener: () => void): () => void;
  ready(): Promise<void>;
  shape(rects: { x: number; y: number; width: number; height: number }[]): Promise<void>;
  voice(owner: number, id: string, audio: ArrayBuffer): Promise<string>;
  listening(owner: number, id: string | null): Promise<void>;
  drag(phase: 'start' | 'move' | 'end', x: number, y: number): void;
  disable(): Promise<void>;
  open(owner: number, id: string): Promise<void>;
  send(owner: number, id: string | null, text: string): Promise<string>;
}

const ANCHOR_HALF = 61;
const ANCHOR_WIDTH = ANCHOR_HALF * 2;
const clampInt = (v: number, min: number, max: number) =>
  Math.round(Math.min(max, Math.max(min, v)));
export function layoutCatMini(
  anchorIn: { x: number; y: number } | undefined,
  area: { x: number; y: number; width: number; height: number },
) {
  const width = Math.min(MINI_LAYOUT.width, area.width);
  const height = Math.min(MINI_LAYOUT.height, area.height);
  const p = anchorIn ?? { x: area.x + area.width - 242, y: area.y + area.height - height - 22 };
  const anchor = {
    x: clampInt(p.x, area.x, area.x + area.width - ANCHOR_WIDTH),
    y: clampInt(p.y, area.y, area.y + area.height - height),
  };
  const x = clampInt(anchor.x + ANCHOR_HALF - width / 2, area.x, area.x + area.width - width);
  const petX = anchor.x + ANCHOR_HALF - x;
  return { anchor, petX, bounds: { x, y: anchor.y, width, height } };
}
