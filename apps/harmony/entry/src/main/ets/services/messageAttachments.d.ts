import { MediaInfo, Row, TaskMediaSource } from './workspace';
export function fileVisual(file: MediaInfo): string;
export function prefersInline(file: MediaInfo): boolean;
export function messageAttachments(row: Row, room?: boolean): MediaInfo[];
export function resolvedAttachment(file: MediaInfo, details: MediaInfo | TaskMediaSource): MediaInfo;
export function galleryItems(rows: Row[], room?: boolean): MediaInfo[];
export interface ImageFrame { width: number; height: number }
export class AttachmentSizes {
  get(file: MediaInfo): ImageFrame | undefined;
  remember(file: MediaInfo, width: number, height: number): void;
}
