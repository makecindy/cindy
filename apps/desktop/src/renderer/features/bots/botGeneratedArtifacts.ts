import type { GeneratedFileRef } from '@/lib/generatedFiles';
import {
  deliverableFileExtension,
  isBotDeliverableFile,
  isBotSupportingFile,
} from '@cindy/maker-shared/bot-deliverable';

export const generatedFileExtension = (file: GeneratedFileRef): string => deliverableFileExtension(file);

export const isBotSupportingGeneratedFile = (file: GeneratedFileRef, workingDir?: string): boolean =>
  isBotSupportingFile(file, workingDir);

export const isBotPrimaryGeneratedFile = (file: GeneratedFileRef, workingDir?: string): boolean =>
  file.delivered === true || isBotDeliverableFile(file, workingDir);

export function partitionBotGeneratedFiles(files: readonly GeneratedFileRef[], workingDir?: string): {
  primary: GeneratedFileRef[];
  related: GeneratedFileRef[];
} {
  const primary: GeneratedFileRef[] = [];
  const related: GeneratedFileRef[] = [];
  for (const file of files) {
    (isBotPrimaryGeneratedFile(file, workingDir) ? primary : related).push(file);
  }
  return { primary, related };
}
