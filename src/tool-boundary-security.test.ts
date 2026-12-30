import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleTool, availableTools, TOOL_DEFINITIONS } from "./tools.js";
import { sh } from "./exec.js";
const uid = "12345678-1234-1234-1234-123456789abc";
vi.mock("./exec.js", () => ({ sh: vi.fn(async (_cmd, args) => {
  if (args.includes("domuuid")) {
    if (args.includes("qemu:///session")) throw new Error("not found");
    return { stdout: "12345678-1234-1234-1234-123456789abc\n", stderr: "" };
  }
  return { stdout: "State: running\n", stderr: "" };
}) }));

describe("MCP lifecycle boundary", () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => { delete process.env.BOXES_READ_ONLY; delete process.env.BOXES_ALLOWED_DOMAINS; });
  const cases: [string, unknown][] = [
    ["boxes.shutdown", { nameOrUuid: "vm", force: "false" }],
    ["boxes.shutdown", { nameOrUuid: "vm", force: 1 }],
    ["boxes.shutdown", { nameOrUuid: "vm", force: null }],
    ["boxes.undefine", { nameOrUuid: "vm", keepStorage: "false" }],
    ["boxes.start", { nameOrUuid: "--help" }],
    ["boxes.reboot", { nameOrUuid: "vm\nname" }],
    ["boxes.info", { nameOrUuid: 42 }],
    ["boxes.info", {}],
    ["boxes.info", null],
    ["boxes.snapshots.create", { nameOrUuid: "vm", snapshot: "--disk-only" }],
    ["boxes.snapshots.create", { nameOrUuid: "vm", snapshot: "safe", description: "\0" }],
    ["boxes.snapshots.revert", { nameOrUuid: "vm", snapshot: " --help" }],
    ["boxes.snapshots.delete", { nameOrUuid: "vm", snapshot: "--children" }],
    ["boxes.list", { force: true }],
    ["boxes.mouse", { nameOrUuid: "vm", action: "click", x: 0, y: 0 }],
  ];
  it.each(cases)("rejects invalid %s arguments before any backend call", async (name, args) => {
    expect(await handleTool(name, args)).toMatchObject({ isError: true });
    expect(sh).not.toHaveBeenCalled();
  });
  it("preserves boolean false as graceful rather than forced shutdown", async () => {
    const result = await handleTool("boxes.shutdown", { nameOrUuid: "graceful-vm", force: false });
    expect(result.isError).not.toBe(true);
    expect(vi.mocked(sh).mock.calls.some(([, args]) => args.includes("shutdown") && args.includes(uid))).toBe(true);
    expect(vi.mocked(sh).mock.calls.some(([, args]) => args.includes("destroy"))).toBe(false);
  });
  it("publishes the schema contract that is enforced", () => {
    expect(TOOL_DEFINITIONS.every(t => t.inputSchema.additionalProperties === false && t.annotations)).toBe(true);
    expect(TOOL_DEFINITIONS.find(t => t.name === "boxes.shutdown")?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(TOOL_DEFINITIONS.find(t => t.name === "boxes.screenshot")?.annotations).toMatchObject({ readOnlyHint: true });
  });
  it("fails closed for an ambiguous VM name before a destructive action", async () => {
    vi.mocked(sh).mockImplementationOnce(async () => ({ stdout: uid, stderr: "" }))
      .mockImplementationOnce(async () => ({ stdout: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", stderr: "" }));
    const result = await handleTool("boxes.shutdown", { nameOrUuid: "duplicate", force: true });
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining("DOMAIN_AMBIGUOUS") });
    expect(vi.mocked(sh).mock.calls.every(([, args]) => args.includes("domuuid"))).toBe(true);
  });
  it("never falls back to a default connection for a missing domain", async () => {
    vi.mocked(sh).mockRejectedValueOnce(new Error("not found")).mockRejectedValueOnce(new Error("not found"));
    const result = await handleTool("boxes.shutdown", { nameOrUuid: "missing", force: true });
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining("DOMAIN_NOT_FOUND") });
    expect(vi.mocked(sh).mock.calls.every(([, args]) => args.includes("domuuid"))).toBe(true);
  });

  it("hides and rejects write tools when read-only is configured", async () => {
    process.env.BOXES_READ_ONLY = "true";
    expect(availableTools().map(t => t.name)).not.toContain("boxes.shutdown");
    expect(availableTools().map(t => t.name)).toContain("boxes.screenshot");
    const result = await handleTool("boxes.shutdown", { nameOrUuid: "vm", force: true });
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining("ACCESS_DENIED") });
    expect(sh).not.toHaveBeenCalled();
  });
  it("blocks unauthorized UUIDs even when the user supplies the VM name", async () => {
    process.env.BOXES_ALLOWED_DOMAINS = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const result = await handleTool("boxes.start", { nameOrUuid: "vm" });
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining("ACCESS_DENIED") });
    expect(vi.mocked(sh).mock.calls.every(([, args]) => args.includes("domuuid"))).toBe(true);
  });
  it("fails closed on malformed allowlists without consulting libvirt", async () => {
    process.env.BOXES_ALLOWED_DOMAINS = "not-a-uuid";
    const result = await handleTool("boxes.list", {});
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining("ACCESS_DENIED") });
    expect(sh).not.toHaveBeenCalled();
  });

});
