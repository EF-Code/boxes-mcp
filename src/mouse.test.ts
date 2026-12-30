import { beforeEach, describe, expect, it, vi } from "vitest";
import * as exec from "./exec.js";
import { qmpEventsForTest, sendMouse } from "./mouse.js";
import { resetQmpProbeCacheForTest } from "./qmp.js";
import * as display from "./display.js";
import { requireRunningDomain } from "./libvirt.js";

vi.mock("./exec.js");
vi.mock("./display.js", () => ({ displayEndpoint: vi.fn() }));
vi.mock("./libvirt.js", () => ({
  requireRunningDomain: vi.fn().mockResolvedValue({ State: "running" })
}));

describe("mouse actions", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(requireRunningDomain).mockResolvedValue({ State: "running" });
    resetQmpProbeCacheForTest();
  });

  it("builds a bounded absolute click sequence", () => {
    expect(qmpEventsForTest({
      nameOrUuid: "vm",
      action: "click",
      x: 0.5,
      y: 0.25,
      button: "left"
    })).toEqual([
      { type: "abs", data: { axis: "x", value: 16384 } },
      { type: "abs", data: { axis: "y", value: 8192 } },
      { type: "btn", data: { button: "left", down: true } },
      { type: "btn", data: { button: "left", down: false } }
    ]);
  });

  it("sends QMP probe and typed input event without raw passthrough", async () => {
    vi.mocked(exec.sh)
      .mockResolvedValueOnce({ stdout: "", stderr: "" }) // URI resolution probe
      .mockResolvedValueOnce({ stdout: '{"return":[{"name":"input-send-event"}]}', stderr: "" })
      .mockResolvedValueOnce({ stdout: '{"return":[{"name":"QEMU USB Tablet","absolute":true}]}', stderr: "" })
      .mockResolvedValueOnce({ stdout: '{"return":{}}', stderr: "" });
    const result = await sendMouse({ nameOrUuid: "vm-move", action: "move", x: 0.1, y: 0.2, backend: "qmp" });
    expect(result).toMatchObject({ ok: true, backend: "qmp", action: "move", head: 0, display: undefined });
    expect(display.displayEndpoint).not.toHaveBeenCalled();
    expect(vi.mocked(exec.sh).mock.calls).toHaveLength(4);
    const request = JSON.parse(vi.mocked(exec.sh).mock.calls[3][1][5]);
    expect(request.execute).toBe("input-send-event");
    expect(request.arguments.events).toHaveLength(2);
  });

  it.each(["left", "middle", "right"] as const)("sends a %s click in two QMP batches", async button => {
    vi.mocked(exec.sh)
      .mockResolvedValueOnce({ stdout: "", stderr: "" })
      .mockResolvedValueOnce({ stdout: '{"return":[{"name":"input-send-event"}]}', stderr: "" })
      .mockResolvedValueOnce({ stdout: '{"return":[{"name":"tablet","absolute":true}]}', stderr: "" })
      .mockResolvedValueOnce({ stdout: '{"return":{}}', stderr: "" })
      .mockResolvedValueOnce({ stdout: '{"return":{}}', stderr: "" });

    await expect(sendMouse({
      nameOrUuid: `vm-click-${button}`, action: "click", x: 0.5, y: 0.25, button, backend: "qmp"
    })).resolves.toMatchObject({ ok: true, backend: "qmp", action: "click", button });

    const calls = vi.mocked(exec.sh).mock.calls;
    expect(calls).toHaveLength(5);
    expect(JSON.parse(calls[3][1][5])).toEqual({
      execute: "input-send-event",
      arguments: { events: [
        { type: "abs", data: { axis: "x", value: 16384 } },
        { type: "abs", data: { axis: "y", value: 8192 } },
        { type: "btn", data: { button, down: true } }
      ] }
    });
    expect(JSON.parse(calls[4][1][5])).toEqual({
      execute: "input-send-event",
      arguments: { events: [{ type: "btn", data: { button, down: false } }] }
    });
  });

  it("attempts a release without replaying a press when the first reply is lost", async () => {
    vi.mocked(exec.sh)
      .mockResolvedValueOnce({ stdout: "", stderr: "" })
      .mockResolvedValueOnce({ stdout: '{"return":[{"name":"input-send-event"}]}', stderr: "" })
      .mockResolvedValueOnce({ stdout: '{"return":[{"name":"tablet","absolute":true}]}', stderr: "" })
      .mockRejectedValueOnce(new Error("reply lost"))
      .mockResolvedValueOnce({ stdout: '{"return":{}}', stderr: "" });

    await expect(sendMouse({
      nameOrUuid: "vm-lost-reply", action: "click", x: 0.5, y: 0.25, button: "right", backend: "qmp"
    })).rejects.toThrow();

    const calls = vi.mocked(exec.sh).mock.calls;
    expect(calls).toHaveLength(5);
    expect(JSON.parse(calls[4][1][5]).arguments.events).toEqual([
      { type: "btn", data: { button: "right", down: false } }
    ]);
  });

  it("retries only the release once and propagates the original release error", async () => {
    vi.mocked(exec.sh)
      .mockResolvedValueOnce({ stdout: "", stderr: "" })
      .mockResolvedValueOnce({ stdout: '{"return":[{"name":"input-send-event"}]}', stderr: "" })
      .mockResolvedValueOnce({ stdout: '{"return":[{"name":"tablet","absolute":true}]}', stderr: "" })
      .mockResolvedValueOnce({ stdout: '{"return":{}}', stderr: "" })
      .mockResolvedValueOnce({ stdout: '{"error":{"desc":"original release error"}}', stderr: "" })
      .mockResolvedValueOnce({ stdout: '{"error":{"desc":"retry release error"}}', stderr: "" });

    await expect(sendMouse({
      nameOrUuid: "vm-release-error", action: "click", x: 0.5, y: 0.25, button: "left", backend: "qmp"
    })).rejects.toMatchObject({ code: "QMP_UNAVAILABLE", message: "original release error" });

    const calls = vi.mocked(exec.sh).mock.calls;
    expect(calls).toHaveLength(6);
    expect(JSON.parse(calls[3][1][5])).toEqual({
      execute: "input-send-event",
      arguments: { events: [
        { type: "abs", data: { axis: "x", value: 16384 } },
        { type: "abs", data: { axis: "y", value: 8192 } },
        { type: "btn", data: { button: "left", down: true } }
      ] }
    });
    const release = {
      execute: "input-send-event",
      arguments: { events: [{ type: "btn", data: { button: "left", down: false } }] }
    };
    expect(JSON.parse(calls[4][1][5])).toEqual(release);
    expect(JSON.parse(calls[5][1][5])).toEqual(release);
  });

  it("rejects invalid buttons and scrolls", () => {
    expect(() => qmpEventsForTest({ nameOrUuid: "vm", action: "click", x: 0, y: 0, button: "middle-ish" })).toThrow();
    expect(() => qmpEventsForTest({ nameOrUuid: "vm", action: "scroll", x: 0, y: 0 })).toThrow();
    expect(() => qmpEventsForTest({ nameOrUuid: "vm", action: "buttonDown", x: 0, y: 0, button: "left" })).toThrow();
    expect(() => qmpEventsForTest({ nameOrUuid: "vm", action: "move", x: Number.NaN, y: 0 })).toThrow();
    expect(() => qmpEventsForTest({ nameOrUuid: "vm", action: "move", x: Number.POSITIVE_INFINITY, y: 0 })).toThrow();
  });
});
