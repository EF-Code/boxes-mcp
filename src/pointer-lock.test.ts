import { describe, expect, it } from "vitest";
import { withPointerLock } from "./pointer-lock.js";

describe("shared pointer/drag lock", () => {
  it("serializes one VM while allowing another to proceed", async () => {
    const events: string[] = [];
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const a = withPointerLock("vm-a", async () => { events.push("press"); await wait; events.push("release"); });
    const b = withPointerLock("vm-a", async () => { events.push("drag"); });
    const c = withPointerLock("vm-b", async () => { events.push("other"); });
    await c;
    expect(events).toEqual(["press", "other"]);
    release();
    await Promise.all([a,b]);
    expect(events).toEqual(["press", "other", "release", "drag"]);
  });

  it("bounds outstanding operations and releases the queue after failure", async () => {
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const work = Array.from({ length: 64 }, () => withPointerLock("bounded", async () => wait));
    await expect(withPointerLock("bounded", async () => {})).rejects.toMatchObject({ code: "BACKEND_UNAVAILABLE" });
    release();
    await Promise.all(work);
    await expect(withPointerLock("bounded", async () => { throw Error("recoverable"); })).rejects.toThrow("recoverable");
    await expect(withPointerLock("bounded", async () => true)).resolves.toBe(true);
  });
});
