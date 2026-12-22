import { pathToFileURL } from 'node:url';

export function esmImportSpecifier(file: string, windows = process.platform === 'win32'): string {
  return pathToFileURL(file, { windows }).href;
}

export function bareAbsoluteImports(args: readonly string[]): string[] {
  return args.filter((arg, index) => index > 0 && args[index - 1] === '--import'
    && (/^[A-Za-z]:[\\/]/.test(arg) || arg.startsWith('\\\\') || arg.startsWith('/')));
}
