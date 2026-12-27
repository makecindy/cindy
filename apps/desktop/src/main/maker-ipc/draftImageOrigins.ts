type DownloadedDraftImageReader = () => ReadonlySet<string>;

let reader: DownloadedDraftImageReader | null = null;

export function setDownloadedDraftImageReader(next: DownloadedDraftImageReader | null): void {
  reader = next;
}

export function readDownloadedDraftImages(): ReadonlySet<string> {
  return reader?.() ?? new Set();
}
