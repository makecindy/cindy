import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MAX_DINGTALK_FILE_BYTES } from "../api.js";
import {
  amrDurationMs,
  DingTalkFileError,
  mp4DurationMs,
  readDingTalkOutboundFile,
  wavDurationMs,
} from "../media.js";

function mp4Bytes(timescale: number, duration: number): Uint8Array {
  const mvhd = Buffer.alloc(32);
  mvhd.writeUInt32BE(32, 0);
  mvhd.write("mvhd", 4, "ascii");
  mvhd.writeUInt32BE(timescale, 20);
  mvhd.writeUInt32BE(duration, 24);
  const moov = Buffer.alloc(8);
  moov.writeUInt32BE(40, 0);
  moov.write("moov", 4, "ascii");
  const ftyp = Buffer.from("\u0000\u0000\u0000\u0010ftypisom\u0000\u0000\u0002\u0000", "latin1");
  return new Uint8Array(Buffer.concat([ftyp, moov, mvhd]));
}

function wavBytes(byteRate: number, dataBytes: number): Uint8Array {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(byteRate / 2, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(dataBytes, 40);
  return new Uint8Array(Buffer.concat([header, Buffer.alloc(dataBytes)]));
}

function amrBytes(frames: number): Uint8Array {
  const frame = Buffer.alloc(32);
  frame[0] = 0x3c;
  return new Uint8Array(Buffer.concat([Buffer.from("#!AMR\n", "ascii"), ...Array.from({ length: frames }, () => frame)]));
}

let dir = "";

beforeEach(async () => {
  dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "dingtalk-media-"));
});

afterEach(async () => {
  await fs.promises.rm(dir, { recursive: true, force: true });
});

async function write(name: string, bytes: Uint8Array): Promise<string> {
  const file = path.join(dir, name);
  await fs.promises.writeFile(file, bytes);
  return file;
}

describe("dingtalk outbound media", () => {
  it("reads container durations", () => {
    expect(mp4DurationMs(mp4Bytes(1_000, 12_345))).toBe(12_345);
    expect(mp4DurationMs(new Uint8Array(64))).toBeNull();
    expect(wavDurationMs(wavBytes(16_000, 48_000))).toBe(3_000);
    expect(wavDurationMs(new Uint8Array(64))).toBeNull();
    expect(amrDurationMs(amrBytes(50))).toBe(1_000);
    expect(amrDurationMs(new Uint8Array(8))).toBeNull();
  });

  it.each([
    ["clip.mp4", mp4Bytes(600, 1_200), { kind: "video", fileType: "mp4", mimeType: "video/mp4", durationMs: 2_000 }],
    ["note.amr", amrBytes(100), { kind: "voice", fileType: "amr", mimeType: "audio/amr", durationMs: 2_000 }],
    ["note.wav", wavBytes(16_000, 16_000), { kind: "voice", fileType: "wav", mimeType: "audio/wav", durationMs: 1_000 }],
    ["long.wav", wavBytes(1_000, 61_000), { kind: "file", fileType: "wav", durationMs: null }],
    ["broken.mp4", new Uint8Array([1, 2, 3]), { kind: "file", fileType: "mp4", durationMs: null }],
    ["report.PDF", new Uint8Array([0x25, 0x50, 0x44, 0x46]), { kind: "file", fileType: "pdf", mimeType: "application/octet-stream" }],
    ["photo.bin", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), { kind: "image", mimeType: "image/png" }],
    ["no-extension", new Uint8Array([1]), { kind: "file", fileType: "file" }],
  ])("classifies %s", async (name, bytes, expected) => {
    const file = await readDingTalkOutboundFile(await write(name, bytes));
    expect(file).toMatchObject({ filename: name, ...expected });
    expect(Buffer.from(file.bytes).equals(Buffer.from(bytes))).toBe(true);
  });

  it("uses a sanitized display name for the recipient", async () => {
    const file = await readDingTalkOutboundFile(await write("a.txt", new Uint8Array([1])), "../re:port?.txt");
    expect(file.filename).toBe("re_port_.txt");
    expect(file.fileType).toBe("txt");
  });

  it("keeps the extension when a long filename is shortened", async () => {
    const pdf = await readDingTalkOutboundFile(await write(`${"r".repeat(150)}.pdf`, new Uint8Array([1])));
    expect(pdf).toMatchObject({ filename: `${"r".repeat(116)}.pdf`, fileType: "pdf", kind: "file" });

    const video = await readDingTalkOutboundFile(await write("clip.mp4", mp4Bytes(600, 1_200)), `${"😀".repeat(130)}.mp4`);
    expect(video).toMatchObject({ filename: `${"😀".repeat(116)}.mp4`, fileType: "mp4", kind: "video" });

    const plain = await readDingTalkOutboundFile(await write("n".repeat(150), new Uint8Array([1])));
    expect(plain).toMatchObject({ filename: "n".repeat(120), fileType: "file" });
  });

  it("does not report a truncated long extension as the file type", async () => {
    const file = await readDingTalkOutboundFile(
      await write("data.bin", new Uint8Array([1])),
      `${"a".repeat(110)}.${"b".repeat(20)}`,
    );
    expect(file).toMatchObject({ filename: `${"a".repeat(110)}.${"b".repeat(9)}`, fileType: "file", kind: "file" });

    const longestType = await readDingTalkOutboundFile(
      await write("data.bin", new Uint8Array([1])),
      `${"a".repeat(130)}.abcdefghijklmnop`,
    );
    expect(longestType).toMatchObject({ filename: `${"a".repeat(103)}.abcdefghijklmnop`, fileType: "abcdefghijklmnop" });
  });

  it("keeps the extension intact when shortening around surrogate pairs and trailing dots", async () => {
    const mixed = await readDingTalkOutboundFile(await write("clip.mp4", mp4Bytes(600, 1_200)), `a${"😀".repeat(130)}.mp4`);
    expect(mixed).toMatchObject({ filename: `a${"😀".repeat(115)}.mp4`, fileType: "mp4", kind: "video" });

    const archive = await readDingTalkOutboundFile(await write("data.bin", new Uint8Array([1])), `${"a".repeat(116)}.tar.gz`);
    expect(archive).toMatchObject({ filename: `${"a".repeat(116)}.gz`, fileType: "gz", kind: "file" });
  });

  it.each([
    ["NOT_FOUND", async () => path.join(dir, "missing.txt")],
    ["NOT_FOUND", async () => dir],
    ["EMPTY", async () => write("empty.txt", new Uint8Array())],
    ["TOO_LARGE", async () => {
      const file = path.join(dir, "large.bin");
      const handle = await fs.promises.open(file, "w");
      await handle.truncate(MAX_DINGTALK_FILE_BYTES + 1);
      await handle.close();
      return file;
    }],
  ] as const)("rejects %s files before upload", async (code, prepare) => {
    const error = await readDingTalkOutboundFile(await prepare()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DingTalkFileError);
    expect((error as DingTalkFileError).code).toBe(code);
  });
});
