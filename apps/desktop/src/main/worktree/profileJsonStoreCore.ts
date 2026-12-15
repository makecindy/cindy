import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class ProfileJsonStore {
  constructor(
    private readonly file: string,
    private readonly clearInvalidConfig: boolean,
    private readonly options: { repairReads?: boolean } = {},
  ) {}

  private read(): Record<string, unknown> {
    const text = readAtomicFileSync(this.file, { repair: this.options.repairReads !== false });
    if (text === null) return {};
    try {
      const value: unknown = JSON.parse(text);
      if (!isObject(value)) throw new Error('invalid JSON store');
      return value;
    } catch (error) {
      if (this.clearInvalidConfig) return {};
      throw error;
    }
  }

  getValue(key: string, defaultValue: unknown): unknown {
    const value = this.read();
    return Object.hasOwn(value, key) ? value[key] : defaultValue;
  }

  setValue(key: string, value: unknown, beforeWrite?: () => void): void {
    const current = this.read();
    current[key] = value;
    atomicWriteFileSync(this.file, `${JSON.stringify(current, null, 2)}\n`, { beforeWrite });
  }
}
