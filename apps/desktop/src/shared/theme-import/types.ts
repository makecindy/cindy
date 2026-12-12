import type { ThemeTypeName } from './palette';

export type ThemeImportSource = 'vscode' | 'obsidian';

export interface ConvertedTheme {
  name: string;
  type: ThemeTypeName;
  colors: Record<string, string>;
}

export interface ThemeConversionReport {
  source: ThemeImportSource;
  resolvedRoles: number;
  derivedRoles: string[];
  unresolved: string[];
  skippedProtected: number;
}

export interface ThemeConversionResult {
  themes: ConvertedTheme[];
  report: ThemeConversionReport;
}

export interface ImportedThemeFile {
  id: string;
  name: string;
  type: ThemeTypeName;
}

export interface ImportedThemeFileInternal extends ImportedThemeFile {
  path: string;
}

export type LocalThemeImportResult =
  | {
      canceled: true;
    }
  | {
      canceled: false;
      written: ImportedThemeFile[];
      report: ThemeConversionReport;
    };
