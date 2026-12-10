import path from 'node:path';
import {
  openOrCreateFixedDirectory,
  type OpenFixedDirectoryOptions,
} from '../cindy-media/fixedDirectory.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export async function openMakeToolsDirectory(
  userData: string,
  options: OpenFixedDirectoryOptions,
): Promise<{ success: boolean }> {
  try {
    const opened = await openOrCreateFixedDirectory(
      path.join(userData, 'cindy-make', 'tools'),
      options,
    );
    if (opened) return { success: true };
  } catch {
  }
  throwIpcError('INTERNAL', 'Unable to open Cindy Make tools directory');
}

export async function openMakeSourceDirectory(
  userData: string,
  options: OpenFixedDirectoryOptions,
): Promise<{ success: boolean }> {
  try {
    const opened = await openOrCreateFixedDirectory(
      path.join(userData, 'cindy-make', 'source'),
      options,
    );
    if (opened) return { success: true };
  } catch {
  }
  throwIpcError('INTERNAL', 'Unable to open Cindy Make source directory');
}
