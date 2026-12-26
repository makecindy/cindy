interface MemoryDisk { files: Map<string, Uint8Array>; downloads: string[]; seq: number }

export function memoryFileSystem(disk: MemoryDisk) {
  type Part = string | { uri: string };
  const join = (parts: Part[]) => parts.map(part => typeof part === 'string' ? part : part.uri).join('/');
  class File {
    uri: string;
    constructor(...parts: Part[]) { this.uri = join(parts); }
    static async downloadFileAsync(url: string, target: File) {
      disk.downloads.push(url);
      disk.files.set(target.uri, disk.files.get(url)!.slice());
      return target;
    }
    get name() { return this.uri.split('/').at(-1)!; }
    get exists() { return disk.files.has(this.uri); }
    get size() { return disk.files.get(this.uri)?.length ?? 0; }
    delete() { disk.files.delete(this.uri); }
    async text() { return new TextDecoder().decode(disk.files.get(this.uri)); }
    writeSync(value: string) { disk.files.set(this.uri, new TextEncoder().encode(value)); }
    moveSync(target: File) { disk.files.set(target.uri, disk.files.get(this.uri)!); this.delete(); }
    async copy(target: File) {
      await new Promise(resolve => setTimeout(resolve, 0));
      const bytes = disk.files.get(this.uri);
      if (!bytes) throw new Error('missing');
      disk.files.set(target.uri, bytes.slice());
    }
  }
  class Directory {
    uri: string;
    constructor(...parts: Part[]) { this.uri = join(parts); }
    create() {}
    private get files() { return [...disk.files.keys()].filter(uri => uri.startsWith(this.uri + '/')); }
    get exists() { return this.files.length > 0; }
    delete() { for (const uri of this.files) disk.files.delete(uri); }
    list() { return this.files.map(uri => new File(uri)); }
  }
  return { File, Directory, Paths: { cache: 'file:///cache', availableDiskSpace: 1e12 } };
}

export function memoryLegacyFileSystem(disk: MemoryDisk) {
  return {
    createDownloadResumable: (url: string, uri: string, _options: unknown,
      onProgress: (event: { totalBytesWritten: number; totalBytesExpectedToWrite: number }) => void) => ({
      downloadAsync: async () => {
        disk.downloads.push(url);
        const bytes = disk.files.get(url)!;
        onProgress({ totalBytesWritten: bytes.length / 2, totalBytesExpectedToWrite: bytes.length });
        disk.files.set(uri, bytes.slice());
        return { uri, status: 200 };
      },
      cancelAsync: async () => {},
    }),
    deleteAsync: async (uri: string) => { disk.files.delete(uri); },
  };
}
