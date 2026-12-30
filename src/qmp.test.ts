import { beforeEach, describe, expect, it, vi } from "vitest";
import * as exec from "./exec.js";
import { absoluteCoordinate, pixelCoordinate, probeQmp, qmpExecute, resetQmpProbeCacheForTest, sendQmpInput } from "./qmp.js";

vi.mock("./exec.js");

describe("QMP adapter", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    resetQmpProbeCacheForTest();
  });

  it("normalizes coordinates and builds a fixed monitor command", async () => {
    vi.mocked(exec.sh)
      .mockResolvedValueOnce({ stdout: "", stderr: "" }) // URI resolution probe
      .mockResolvedValueOnce({ stdout: '{"return":[]}', stderr: "" });
    expect(absoluteCoordinate(0.5)).toBe(16384);
    expect(pixelCoordinate(50, 100)).toBe(16384);
    await qmpExecute("vm-coordinate", "query-mice");
    const args = vi.mocked(exec.sh).mock.calls[1][1];
    expect(args.slice(0, 5)).toEqual(["-c", "qemu:///system", "qemu-monitor-command", "vm-coordinate", "--pretty"]);
    expect(JSON.parse(args[5])).toEqual({ execute: "query-mice", arguments: {} });
  });

  it("probes the supported command and absolute pointer device", async () => {
    vi.mocked(exec.sh)
      .mockResolvedValueOnce({ stdout: "", stderr: "" }) // URI resolution probe
      .mockResolvedValueOnce({ stdout: '{"return":[{"name":"input-send-event"}]}', stderr: "" })
      .mockResolvedValueOnce({ stdout: '{"return":[{"name":"tablet","absolute":true}]}', stderr: "" });
    await expect(probeQmp("vm-probe")).resolves.toMatchObject({ absolute: true });
    expect(vi.mocked(exec.sh)).toHaveBeenCalledTimes(3);
  });

  it("caches probes per VM and refreshes them at 30 seconds", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    vi.mocked(exec.sh).mockImplementation(async (_command, args) => {
      if (args.includes("dominfo")) return { stdout: "", stderr: "" };
      const request = JSON.parse(args[args.length - 1]);
      const result = request.execute === "query-commands"
        ? [{ name: "input-send-event" }]
        : [{ name: args[3], absolute: true }];
      return { stdout: JSON.stringify({ return: result }), stderr: "" };
    });
    const monitorCalls = () => vi.mocked(exec.sh).mock.calls.filter(([, args]) => args.includes("qemu-monitor-command"));

    try {
      await expect(probeQmp("vm-cache-a")).resolves.toMatchObject({ name: "vm-cache-a" });
      clock.mockReturnValue(30_999);
      await expect(probeQmp("vm-cache-a")).resolves.toMatchObject({ name: "vm-cache-a" });
      expect(monitorCalls()).toHaveLength(2);
      await expect(probeQmp("vm-cache-b")).resolves.toMatchObject({ name: "vm-cache-b" });
      expect(monitorCalls()).toHaveLength(4);
      clock.mockReturnValue(31_000);
      await probeQmp("vm-cache-a");
      expect(monitorCalls()).toHaveLength(6);
      expect(monitorCalls().map(([, args]) => JSON.parse(args[args.length - 1]).execute))
        .toEqual(["query-commands", "query-mice", "query-commands", "query-mice", "query-commands", "query-mice"]);
    } finally {
      clock.mockRestore();
    }
  });

  it("invalidates a cached probe when sending input fails", async () => {
    vi.mocked(exec.sh).mockImplementation(async (_command, args) => {
      if (args.includes("dominfo")) return { stdout: "", stderr: "" };
      const request = JSON.parse(args[args.length - 1]);
      if (request.execute === "input-send-event") throw new Error("monitor unavailable");
      const result = request.execute === "query-commands"
        ? [{ name: "input-send-event" }]
        : [{ absolute: true }];
      return { stdout: JSON.stringify({ return: result }), stderr: "" };
    });

    await probeQmp("vm-cache-input");
    await expect(sendQmpInput("vm-cache-input", [{ type: "abs", data: { axis: "x", value: 1 } }]))
      .rejects.toMatchObject({ code: "QMP_UNAVAILABLE" });
    await probeQmp("vm-cache-input");
    const monitorCalls = vi.mocked(exec.sh).mock.calls.filter(([, args]) => args.includes("qemu-monitor-command"));
    expect(monitorCalls.map(([, args]) => JSON.parse(args[args.length - 1]).execute))
      .toEqual(["query-commands", "query-mice", "input-send-event", "query-commands", "query-mice"]);
  });

  it("maps QMP command errors to stable codes", async () => {
    vi.mocked(exec.sh).mockResolvedValueOnce({ stdout: "", stderr: "" }).mockResolvedValueOnce({
      stdout: '{"error":{"class":"CommandNotFound","desc":"unknown command"}}',
      stderr: ""
    });
    await expect(qmpExecute("vm-command-error", "query-mice")).rejects.toMatchObject({ code: "QMP_COMMAND_UNSUPPORTED" });
  });

  it("rejects malformed QMP output", async () => {
    vi.mocked(exec.sh)
      .mockResolvedValueOnce({ stdout: "", stderr: "" })
      .mockResolvedValueOnce({ stdout: "not-json", stderr: "" });
    await expect(qmpExecute("vm-malformed", "query-mice")).rejects.toMatchObject({ code: "QMP_UNAVAILABLE" });
  });

  it("rejects monitor domain names that could become virsh options", async () => {
    await expect(qmpExecute("-vm", "query-mice")).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(vi.mocked(exec.sh)).not.toHaveBeenCalled();
  });

  it("requires an absolute pointer and bounds event batches", async () => {
    vi.mocked(exec.sh)
      .mockResolvedValueOnce({ stdout: "", stderr: "" }) // URI resolution probe
      .mockResolvedValueOnce({ stdout: '{"return":[{"name":"input-send-event"}]}', stderr: "" })
      .mockResolvedValueOnce({ stdout: '{"return":[{"name":"relative","absolute":false}]}', stderr: "" });
    await expect(probeQmp("vm-relative")).rejects.toMatchObject({ code: "QMP_COMMAND_UNSUPPORTED" });
    expect(() => pixelCoordinate(1.5, 2)).toThrow();
    await expect(sendQmpInput("vm", Array(65).fill({ type: "abs", data: { axis: "x", value: 1 } })))
      .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });
  it.each(["null", "[]", "{}", '{"error":null}', '{"error":{},"return":{}}'])("rejects invalid QMP success envelopes: %s", async stdout => {
    vi.mocked(exec.sh).mockImplementation(async (_command, args) => ({
      stdout: args.includes("dominfo") ? "" : stdout, stderr: ""
    }));
    await expect(qmpExecute("vm-envelope", "query-mice")).rejects.toMatchObject({ code: "QMP_UNAVAILABLE" });
  });

  it("rejects unallowlisted runtime commands and malformed events before backend access", async () => {
    await expect(qmpExecute("vm", "invalid-command" as any)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(qmpExecute("vm", "query-mice", { arbitrary: true })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(qmpExecute("vm", "input-send-event", { events: [{ type: "btn", data: { button: "left", down: "false" } }] })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(vi.mocked(exec.sh)).not.toHaveBeenCalled();
  });

});
