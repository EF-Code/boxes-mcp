import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import { join, dirname } from "node:path";
import { withStagedTransfer } from "./transfer.js";

vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open) };
});

describe("confined transfer snapshots", () => {
  const roots: string[] = [];
  async function root() {
    const dir = await fs.mkdtemp("/tmp/boxes-staging-test-");
    roots.push(dir);
    return dir;
  }
  afterEach(async () => {
    vi.mocked(fs.open).mockReset();
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(fs.open).mockImplementation(actual.open);
    delete process.env.BOXES_TRANSFER_ROOT;
    for (const dir of roots.splice(0)) await fs.rm(dir, { recursive: true, force: true });
  });

  it("keeps a private immutable snapshot and original name through backend use", async () => {
    const dir = await root(), file = join(dir, "report.txt");
    await fs.writeFile(file, "trusted");
    process.env.BOXES_TRANSFER_ROOT = dir;
    let stage = "";
    await withStagedTransfer(file, async (source, path) => {
      stage = dirname(path);
      expect(source.bytes).toBe(7);
      expect(path.endsWith("/report.txt")).toBe(true);
      expect((await fs.stat(stage)).mode & 0o777).toBe(0o700);
      expect((await fs.stat(path)).mode & 0o777).toBe(0o600);
      await fs.writeFile(file, "changed after authorization");
      expect(await fs.readFile(path, "utf8")).toBe("trusted");
    });
    await expect(fs.stat(stage)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects an intermediate-directory swap to an outside synthetic file before transfer", async () => {
    const dir = await root(), other = await root(), nested = join(dir, "nested");
    await fs.mkdir(nested);
    await fs.writeFile(join(nested, "file.txt"), "safe");
    await fs.writeFile(join(other, "file.txt"), "dummy outside fixture");
    process.env.BOXES_TRANSFER_ROOT = dir;
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(fs.open).mockImplementationOnce(async (...args) => {
      await fs.rename(nested, join(dir, "old"));
      await fs.symlink(other, nested);
      return await actual.open(...args);
    });
    const callback = vi.fn();
    await expect(withStagedTransfer(join(nested, "file.txt"), callback)).rejects.toMatchObject({ code: "TRANSFER_PATH_DENIED" });
    expect(callback).not.toHaveBeenCalled();
  });
});
