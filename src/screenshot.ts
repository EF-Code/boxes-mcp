import { mkdir, mkdtemp, lstat, open, readdir, rm } from "node:fs/promises";
import { constants } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import { BoxesError } from "./errors.js";
import { requireNameOrUuid, boundedInteger, asRecord, enumValue, parseEnvironmentInteger } from "./validation.js";
import { requireRunningDomain } from "./libvirt.js";
import { sh } from "./exec.js";
import { VIRSH, argsForDomain } from "./virsh.js";

export type ScreenshotBackend = "auto" | "libvirt";

export interface ScreenshotRequest {
  nameOrUuid: string;
  screen: number;
  backend: ScreenshotBackend;
}

export interface ScreenshotResult {
  data: string;
  mimeType: string;
  bytes: number;
  width?: number;
  height?: number;
  screen: number;
  backend: "libvirt";
}

const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
const MAX_SCREENSHOT_PIXELS = 33_554_432; // 8K-class display, decoded memory bound

function validateImageDimensions(width?: number, height?: number): void {
  if ((width !== undefined && (!Number.isSafeInteger(width) || width < 1 || width > MAX_SCREENSHOT_PIXELS))
    || (height !== undefined && (!Number.isSafeInteger(height) || height < 1 || height > MAX_SCREENSHOT_PIXELS))
    || (width !== undefined && height !== undefined && width * height > MAX_SCREENSHOT_PIXELS)) {
    throw new BoxesError("ARTIFACT_TOO_LARGE", "Screenshot dimensions exceed the decoded pixel limit");
  }
}

async function readScreenshotFile(path: string, maxBytes: number): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const metadata = await file.stat();
    if (!metadata.isFile()) throw new BoxesError("BACKEND_UNAVAILABLE", "Screenshot output is not a regular file");
    if (metadata.size > maxBytes) throw new BoxesError("ARTIFACT_TOO_LARGE", `Screenshot exceeds ${maxBytes} bytes`);
    const data = Buffer.alloc(metadata.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
      if (!bytesRead) throw new BoxesError("BACKEND_UNAVAILABLE", "Screenshot output changed while reading");
      offset += bytesRead;
    }
    const final = await file.stat();
    if (final.size > maxBytes) throw new BoxesError("ARTIFACT_TOO_LARGE", `Screenshot exceeds ${maxBytes} bytes`);
    if (final.size !== metadata.size || final.mtimeMs !== metadata.mtimeMs || final.ctimeMs !== metadata.ctimeMs) {
      throw new BoxesError("BACKEND_UNAVAILABLE", "Screenshot output changed while reading");
    }
    return data;
  } finally {
    await file.close();
  }
}

async function screenshotDirectory(): Promise<string> {
  const configured = process.env.BOXES_ARTIFACT_DIR?.trim();
  if (!configured) return await mkdtemp(join(tmpdir(), "boxes-mcp-screenshot-"));
  await mkdir(configured, { recursive: true, mode: 0o700 });
  const info = await lstat(configured);
  if (!info.isDirectory() || (typeof process.getuid === "function" && info.uid !== process.getuid())
    || (info.mode & 0o022) !== 0) {
    throw new BoxesError("BACKEND_UNAVAILABLE", "Artifact directory must be owned by the server user and not group/world writable");
  }
  return await mkdtemp(join(configured, "screenshot-"));
}


export function parseScreenshotRequest(value: unknown): ScreenshotRequest {
  const args = asRecord(value);
  return {
    nameOrUuid: requireNameOrUuid(args),
    screen: boundedInteger(args.screen, "screen", 0, 16, 0),
    backend: enumValue(args.backend, "backend", ["auto", "libvirt"] as const, "INVALID_ARGUMENT", "auto")
  };
}

function parsePpmHeader(data: Buffer) {
  const header = data.subarray(0, 64 * 1024).toString("latin1");
  const tokens: string[] = [];
  let index = 0;
  while (index < header.length && tokens.length < 4) {
    while (index < header.length && /\s/.test(header[index])) index += 1;
    if (header[index] === "#") {
      while (index < header.length && header[index] !== "\n") index += 1;
      continue;
    }
    const start = index;
    while (index < header.length && !/\s/.test(header[index]) && header[index] !== "#") index += 1;
    if (index === start) break;
    tokens.push(header.slice(start, index));
  }
  const magic = tokens[0];
  if (!magic || !/^P[1-6]$/.test(magic) || tokens.length < 3) {
    throw new BoxesError("BACKEND_UNAVAILABLE", "The screenshot contains a malformed PPM header");
  }
  const width = Number(tokens[1]);
  const height = Number(tokens[2]);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1
    || width > 1_000_000 || height > 1_000_000) {
    throw new BoxesError("BACKEND_UNAVAILABLE", "The screenshot contains invalid PPM dimensions");
  }
  if (magic !== "P1" && magic !== "P4" && tokens.length < 4) {
    throw new BoxesError("BACKEND_UNAVAILABLE", "The screenshot contains a malformed PPM max value");
  }
  const maxValue = magic === "P1" || magic === "P4" ? 1 : Number(tokens[3]);
  if (!Number.isInteger(maxValue) || maxValue < 1 || maxValue > 65535) {
    throw new BoxesError("BACKEND_UNAVAILABLE", "The screenshot contains an invalid PPM max value");
  }
  return { width, height, maxValue, headerEnd: index };
}

function ppmToPng(data: Buffer): Buffer {
  const { width, height, maxValue, headerEnd } = parsePpmHeader(data);
  validateImageDimensions(width, height);
  const samples = width * height * 3;
  const stride = maxValue > 255 ? 2 : 1;
  const rasterBytes = samples * stride;
  // A comment can precede the single whitespace separator after maxval.
  let separator = headerEnd;
  if (data[separator] === 35) {
    while (separator < data.length && data[separator] !== 13 && data[separator] !== 10) separator++;
  }
  if (separator >= data.length || !/[ \t\r\n\v\f]/.test(String.fromCharCode(data[separator]))) {
    throw new BoxesError("BACKEND_UNAVAILABLE", "Missing PPM pixel separator");
  }
  // A libvirt screenshot is a single image. Accept CRLF only when the exact
  // raster length needs both bytes; otherwise an LF can be the first sample.
  let offset = separator + 1;
  if (data[separator] === 13 && data[offset] === 10 && data.length - offset === rasterBytes + 1) offset++;
  if (data.length - offset !== rasterBytes) {
    throw new BoxesError("BACKEND_UNAVAILABLE", "The screenshot contains an invalid PPM raster length");
  }
  const rgb = data.subarray(offset, offset + samples);
  if (maxValue !== 255) {
    // Scale in place: the 16-bit source is always read ahead of the 8-bit output.
    for (let i = 0; i < samples; i++) {
      const sample = data.readUIntBE(offset + i * stride, stride);
      if (sample > maxValue) throw new BoxesError("BACKEND_UNAVAILABLE", "PPM sample exceeds max value");
      rgb[i] = Math.round(sample * 255 / maxValue);
    }
  }
  const png = Object.assign(new PNG(), { width, height, data: rgb });
  return PNG.sync.write(png, { colorType: 2, inputColorType: 2, inputHasAlpha: false });
}

function jpegDimensions(data: Buffer): { width: number; height: number } {
  // Read dimensions from a Start Of Frame marker without decompressing.
  // Stop at scan data; never interpret compressed bytes as marker lengths.
  let offset = 2;
  while (offset + 1 < data.length && data[offset] === 0xff) {
    while (offset < data.length && data[offset] === 0xff) offset++;
    if (offset >= data.length) break;
    const marker = data[offset++];
    if (marker === 0xda || marker === 0xd9 || offset + 2 > data.length) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    const length = data.readUInt16BE(offset);
    if (length < 2 || offset + length > data.length) break;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length < 8) break;
      return { height: data.readUInt16BE(offset + 3), width: data.readUInt16BE(offset + 5) };
    }
    offset += length;
  }
  throw new BoxesError("BACKEND_UNAVAILABLE", "The screenshot contains no valid JPEG frame dimensions");
}

function imageType(data: Buffer): { mimeType: string; width?: number; height?: number } {
  if (data.length >= 24 && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return { mimeType: "image/png", width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  }
  if (data.length >= 10 && data.subarray(0, 3).toString("ascii") === "GIF") {
    return { mimeType: "image/gif", width: data.readUInt16LE(6), height: data.readUInt16LE(8) };
  }
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xd8) {
    return { mimeType: "image/jpeg", ...jpegDimensions(data) };
  }
  if (data.length >= 2 && data.subarray(0, 2).toString("ascii") === "BM") {
    return {
      mimeType: "image/bmp",
      width: data.length >= 22 ? Math.abs(data.readInt32LE(18)) : undefined,
      height: data.length >= 26 ? Math.abs(data.readInt32LE(22)) : undefined
    };
  }
  const header = data.subarray(0, 2).toString("ascii");
  if (/^P[123456]$/.test(header)) {
    const { width, height } = parsePpmHeader(data);
    return { mimeType: "image/x-portable-pixmap", width, height };
  }
  throw new BoxesError("BACKEND_UNAVAILABLE", "The screenshot format is not supported by MCP");
}

function isTimeout(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; killed?: unknown };
  return candidate.code === "ETIMEDOUT" || candidate.killed === true;
}

export async function captureScreenshot(value: unknown): Promise<ScreenshotResult> {
  const request = parseScreenshotRequest(value);
  await requireRunningDomain(request.nameOrUuid);
  const maxBytes = parseEnvironmentInteger(
    "BOXES_MAX_SCREENSHOT_BYTES",
    DEFAULT_MAX_BYTES,
    1024,
    200 * 1024 * 1024
  );
  const tempDir = await screenshotDirectory();
  const outputPath = join(tempDir, "screen");

  try {
    await sh(VIRSH, [
      ...(await argsForDomain(request.nameOrUuid)),
      "screenshot",
      request.nameOrUuid,
      "--file",
      outputPath,
      "--screen",
      String(request.screen)
    ]);
    let data = await readScreenshotFile(outputPath, maxBytes);
    if (data.toString("latin1", 0, 2) === "P6") {
      data = ppmToPng(data);
      if (data.length > maxBytes) {
        throw new BoxesError("ARTIFACT_TOO_LARGE", `Screenshot exceeds ${maxBytes} bytes`);
      }
    }
    const type = imageType(data);
    validateImageDimensions(type.width, type.height);
    return {
      data: data.toString("base64"),
      mimeType: type.mimeType,
      bytes: data.length,
      width: type.width,
      height: type.height,
      screen: request.screen,
      backend: "libvirt"
    };
  } catch (error) {
    if (error instanceof BoxesError) throw error;
    if (isTimeout(error)) {
      throw new BoxesError("OPERATION_TIMEOUT", "Screenshot capture timed out", { cause: error });
    }
    throw new BoxesError("BACKEND_UNAVAILABLE", "Unable to capture the domain screenshot", { cause: error });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

export function imageTypeForTest(data: Buffer): { mimeType: string; width?: number; height?: number } {
  return imageType(data);
}

export async function listArtifactEntriesForTest(base: string): Promise<string[]> {
  try {
    return await readdir(base);
  } catch {
    return [];
  }
}
