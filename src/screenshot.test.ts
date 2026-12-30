import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile, symlink, chmod } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import * as exec from "./exec.js";
import { captureScreenshot, imageTypeForTest, listArtifactEntriesForTest, parseScreenshotRequest } from "./screenshot.js";

vi.mock("./exec.js");
vi.mock("./libvirt.js", () => ({
  requireRunningDomain: vi.fn().mockResolvedValue({ State: "running" })
}));

describe("screenshot adapter", () => {
  beforeEach(() => vi.resetAllMocks());

  afterEach(() => {
    delete process.env.BOXES_ARTIFACT_DIR;
    delete process.env.BOXES_MAX_SCREENSHOT_BYTES;
  });

  it("detects supported image signatures", () => {
    const png = Buffer.alloc(24);
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png);
    png.writeUInt32BE(640, 16);
    png.writeUInt32BE(480, 20);
    expect(imageTypeForTest(png)).toEqual({ mimeType: "image/png", width: 640, height: 480 });
    expect(imageTypeForTest(Buffer.from("P6\n# test\n2 3\n255\n"))).toEqual({
      mimeType: "image/x-portable-pixmap",
      width: 2,
      height: 3
    });
    expect(() => imageTypeForTest(Buffer.from("P6\n"))).toThrow(/malformed PPM/);
  });

  it("uses a controlled temporary file and returns image data", async () => {
    const base = await mkdtemp(join("/tmp", "boxes-mcp-test-"));
    process.env.BOXES_ARTIFACT_DIR = base;
    const png = Buffer.alloc(24);
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png);
    png.writeUInt32BE(1, 16);
    png.writeUInt32BE(1, 20);
    vi.mocked(exec.sh).mockResolvedValueOnce({ stdout: "", stderr: "" }); // URI resolution probe
    vi.mocked(exec.sh).mockImplementationOnce(async (_cmd, args) => {
      const output = args[args.indexOf("--file") + 1];
      await writeFile(output, png);
      return { stdout: "", stderr: "" };
    });
    const result = await captureScreenshot({ nameOrUuid: "vm", screen: 0 });
    expect(result).toMatchObject({ mimeType: "image/png", bytes: 24, width: 1, height: 1, backend: "libvirt" });
    expect(Buffer.from(result.data, "base64")).toEqual(png);
    expect(await listArtifactEntriesForTest(base)).toEqual([]);
    await rm(base, { recursive: true, force: true });
  });

  it("uses the fixed libvirt screenshot arguments and cleans up on failure", async () => {
    const base = await mkdtemp(join("/tmp", "boxes-mcp-test-"));
    process.env.BOXES_ARTIFACT_DIR = base;
    vi.mocked(exec.sh).mockRejectedValueOnce(new Error("virsh failed"));
    await expect(captureScreenshot({ nameOrUuid: "vm", screen: 2, backend: "libvirt" }))
      .rejects.toMatchObject({ code: "BACKEND_UNAVAILABLE" });
    expect(vi.mocked(exec.sh).mock.calls[0]).toMatchObject([
      "virsh",
      ["-c", "qemu:///system", "screenshot", "vm", "--file", expect.stringContaining(`${base}/screenshot-`), "--screen", "2"]
    ]);
    expect(await listArtifactEntriesForTest(base)).toEqual([]);
    await rm(base, { recursive: true, force: true });
  });

  it("maps timeout and oversized artifacts to stable errors", async () => {
    const base = await mkdtemp(join("/tmp", "boxes-mcp-test-"));
    process.env.BOXES_ARTIFACT_DIR = base;
    vi.mocked(exec.sh).mockRejectedValueOnce(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }));
    await expect(captureScreenshot({ nameOrUuid: "vm" })).rejects.toMatchObject({ code: "OPERATION_TIMEOUT" });

    const png = Buffer.alloc(2048);
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png);
    process.env.BOXES_MAX_SCREENSHOT_BYTES = "1024";
    vi.mocked(exec.sh).mockImplementationOnce(async (_cmd, args) => {
      await writeFile(args[args.indexOf("--file") + 1], png);
      return { stdout: "", stderr: "" };
    });
    await expect(captureScreenshot({ nameOrUuid: "vm" })).rejects.toMatchObject({ code: "ARTIFACT_TOO_LARGE" });
    expect(await listArtifactEntriesForTest(base)).toEqual([]);
    await rm(base, { recursive: true, force: true });
  });

  describe("P6 screenshots", () => {
    let base: string;
    let ppm: Buffer;

    beforeEach(async () => {
      base = await mkdtemp(join(tmpdir(), "boxes-mcp-ppm-test-"));
      process.env.BOXES_ARTIFACT_DIR = base;
      vi.mocked(exec.sh).mockImplementation(async (_cmd, args) => {
        if (args.includes("screenshot")) await writeFile(args[args.indexOf("--file") + 1], ppm);
        return { stdout: "", stderr: "" };
      });
    });

    afterEach(async () => {
      try {
        expect(await listArtifactEntriesForTest(base)).toEqual([]);
      } finally {
        await rm(base, { recursive: true, force: true });
      }
    });

    it.each([
      {
        header: "P6\n# comment\n2 1\n255\n",
        pixels: [10, 32, 9, 255, 0, 128],
        rgba: [10, 32, 9, 255, 255, 0, 128, 255]
      },
      {
        header: "P6\r\n2 1\r\n15\r\n",
        pixels: [0, 7, 15, 15, 8, 1],
        rgba: [0, 119, 255, 255, 255, 136, 17, 255]
      },
      {
        header: "P6\n2 1\n1023\n",
        pixels: [0, 0, 2, 0, 3, 255, 3, 255, 1, 0, 0, 4],
        rgba: [0, 128, 255, 255, 255, 64, 1, 255]
      }
    ])("converts P6 pixels to PNG ($header)", async ({ header, pixels, rgba }) => {
      ppm = Buffer.concat([Buffer.from(header), Buffer.from(pixels)]);
      const result = await captureScreenshot({ nameOrUuid: "ppm-test-vm" });
      const data = Buffer.from(result.data, "base64");
      expect(result).toMatchObject({ mimeType: "image/png", bytes: data.length, width: 2, height: 1, backend: "libvirt" });
      const image = PNG.sync.read(data);
      expect([image.width, image.height]).toEqual([2, 1]);
      expect([...image.data]).toEqual(rgba);
    });

    it.each([
      Buffer.concat([Buffer.from("P6\n1 1\n255\n"), Buffer.from([1, 2])]),
      Buffer.concat([Buffer.from("P6\n1 1\n15\n"), Buffer.from([0, 16, 1])]),
      Buffer.concat([Buffer.from("P6\n1 1\n256\n"), Buffer.from([0, 0, 1, 1, 0, 0])])
    ])("rejects truncated or out-of-range samples", async (input) => {
      ppm = input;
      await expect(captureScreenshot({ nameOrUuid: "ppm-test-vm" }))
        .rejects.toMatchObject({ code: "BACKEND_UNAVAILABLE" });
    });

    it("rejects a converted PNG exceeding the size limit", async () => {
      process.env.BOXES_MAX_SCREENSHOT_BYTES = "1024";
      const pixels = Buffer.concat(Array.from({ length: 31 }, (_, i) =>
        createHash("sha256").update(String(i)).digest())).subarray(0, 18 * 18 * 3);
      ppm = Buffer.concat([Buffer.from("P6\n18 18\n255\n"), pixels]);
      expect(ppm.length).toBeLessThanOrEqual(1024);
      await expect(captureScreenshot({ nameOrUuid: "ppm-test-vm" }))
        .rejects.toMatchObject({ code: "ARTIFACT_TOO_LARGE" });
    });
  });

  it("only parses implemented screenshot backends", () => {
    expect(parseScreenshotRequest({ nameOrUuid: "vm" }).backend).toBe("auto");
    expect(() => parseScreenshotRequest({ nameOrUuid: "vm", backend: "spice" })).toThrow();
    expect(() => parseScreenshotRequest({ nameOrUuid: "vm", screen: 17 })).toThrow();
  });
  it("rejects a symlink output before reading any outside fixture", async () => {
    const base = await mkdtemp(join("/tmp", "boxes-mcp-test-"));
    const outside = await mkdtemp(join("/tmp", "boxes-mcp-test-outside-"));
    try {
      process.env.BOXES_ARTIFACT_DIR = base;
      const secret = join(outside, "dummy.txt");
      await writeFile(secret, "dummy outside file");
      vi.mocked(exec.sh).mockImplementation(async (_cmd, args) => {
        if (args.includes("screenshot")) await symlink(secret, args[args.indexOf("--file") + 1]);
        return { stdout: "", stderr: "" };
      });
      await expect(captureScreenshot({ nameOrUuid: "symlink-vm" })).rejects.toMatchObject({ code: "BACKEND_UNAVAILABLE" });
      expect(await listArtifactEntriesForTest(base)).toEqual([]);
    } finally { await rm(base, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); }
  });

  it("rejects an insecure artifact parent and oversized decoded pixel dimensions", async () => {
    const base = await mkdtemp(join("/tmp", "boxes-mcp-test-"));
    try {
      process.env.BOXES_ARTIFACT_DIR = base;
      await chmod(base, 0o777);
      await expect(captureScreenshot({ nameOrUuid: "artifact-dir-vm" })).rejects.toMatchObject({ code: "BACKEND_UNAVAILABLE" });
      await chmod(base, 0o700);
      const png = Buffer.alloc(24);
      Buffer.from([137,80,78,71,13,10,26,10]).copy(png);
      png.writeUInt32BE(65535,16); png.writeUInt32BE(65535,20);
      vi.mocked(exec.sh).mockImplementation(async (_cmd, args) => {
        if (args.includes("screenshot")) await writeFile(args[args.indexOf("--file")+1], png);
        return { stdout: "", stderr: "" };
      });
      await expect(captureScreenshot({ nameOrUuid: "pixel-limit-vm" })).rejects.toMatchObject({ code: "ARTIFACT_TOO_LARGE" });
      expect(await listArtifactEntriesForTest(base)).toEqual([]);
      const jpeg = Buffer.from([0xff,0xd8,0xff,0xc0,0,8,8,0,2,0,3,1,0xff,0xd9]);
      expect(imageTypeForTest(jpeg)).toEqual({ mimeType: "image/jpeg", width: 3, height: 2 });
    } finally { await rm(base, { recursive: true, force: true }); }
  });

});
