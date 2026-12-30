import { BoxesError } from "./errors.js";
import { parseCoordinates, asRecord, boundedInteger, enumValue, requireNameOrUuid } from "./validation.js";
import { absoluteCoordinate, pixelCoordinate, probeQmp, sendQmpInput, type QmpButton, type QmpInputEvent } from "./qmp.js";
import { requireRunningDomain } from "./libvirt.js";
import { displayEndpoint, type DisplayEndpoint } from "./display.js";
import { callSpiceHelper, parseSpiceMouseResult, spiceHelperConfigured, spiceHelperStatus } from "./spice.js";

export type MouseAction = "move" | "click" | "scroll";
export type MouseBackend = "auto" | "qmp" | "spice";
export type MouseButton = "left" | "middle" | "right";

export interface MouseRequest {
  nameOrUuid: string;
  action: MouseAction;
  x: number;
  y: number;
  coordinateSpace: "normalized" | "pixels";
  width?: number;
  height?: number;
  button?: MouseButton;
  deltaX?: number;
  deltaY?: number;
  backend: MouseBackend;
}

const buttons = ["left", "middle", "right"] as const;

function configuredBackend(): MouseBackend {
  const value = process.env.BOXES_INPUT_BACKEND?.trim();
  return value === "auto" || value === "qmp" || value === "spice" ? value : "auto";
}

export function parseMouseRequest(value: unknown): MouseRequest {
  const args = asRecord(value);
  const action = enumValue(args.action, "action", ["move", "click", "scroll"] as const);
  const coordinates = parseCoordinates(args);
  const request: MouseRequest = {
    nameOrUuid: requireNameOrUuid(args),
    action,
    ...coordinates,
    backend: enumValue(args.backend, "backend", ["auto", "qmp", "spice"] as const, "INVALID_ARGUMENT", configuredBackend())
  };

  if (action === "click") {
    request.button = enumValue(args.button, "button", buttons);
  }
  if (action === "scroll") {
    request.deltaX = boundedInteger(args.deltaX, "deltaX", -8, 8, 0);
    request.deltaY = boundedInteger(args.deltaY, "deltaY", -8, 8, 0);
    if (request.deltaX === 0 && request.deltaY === 0) {
      throw new BoxesError("INVALID_ARGUMENT", "scroll requires a non-zero deltaX or deltaY");
    }
  }
  return request;
}

function coordinateEvents(request: MouseRequest): QmpInputEvent[] {
  const x = request.coordinateSpace === "normalized"
    ? absoluteCoordinate(request.x)
    : pixelCoordinate(request.x, request.width || 1);
  const y = request.coordinateSpace === "normalized"
    ? absoluteCoordinate(request.y)
    : pixelCoordinate(request.y, request.height || 1);
  return [
    { type: "abs", data: { axis: "x", value: x } },
    { type: "abs", data: { axis: "y", value: y } }
  ];
}

function buttonEvent(button: QmpButton, down: boolean): QmpInputEvent {
  return { type: "btn", data: { button, down } };
}

function batchesForRequest(request: MouseRequest): QmpInputEvent[][] {
  const events = coordinateEvents(request);
  if (request.action === "move") return [events];
  if (request.action === "click") {
    // QEMU synchronizes the USB tablet only once per input-send-event.
    const button = request.button as MouseButton;
    return [[...events, buttonEvent(button, true)], [buttonEvent(button, false)]];
  }

  for (const [delta, positiveButton, negativeButton] of [
    [request.deltaY || 0, "wheel-down", "wheel-up"],
    [request.deltaX || 0, "wheel-right", "wheel-left"]
  ] as const) {
    const button = delta > 0 ? positiveButton : negativeButton;
    for (let index = 0; index < Math.abs(delta); index += 1) {
      events.push(buttonEvent(button, true), buttonEvent(button, false));
    }
  }
  return [events];
}

// A press and its release must be atomic with respect to all other mouse
// requests for the same domain, including requests using a different backend.
const mouseQueues = new Map<string, Promise<void>>();

async function sendMouseRequest(request: MouseRequest): Promise<Record<string, unknown>> {
  let endpoint: DisplayEndpoint | undefined;
  if (request.backend === "spice" || (request.backend === "auto" && spiceHelperConfigured())) {
    try {
      endpoint = await displayEndpoint(request.nameOrUuid);
    } catch (error) {
      if (request.backend === "spice" || !(error instanceof BoxesError) || error.code !== "UNSUPPORTED_DISPLAY") throw error;
    }
  }

  if (request.backend === "spice" || (request.backend === "auto" && endpoint?.protocol === "spice" && spiceHelperConfigured())) {
    let spiceReady = false;
    let spiceStatus;
    if (endpoint) {
      try {
        spiceStatus = await spiceHelperStatus(request.nameOrUuid, endpoint);
        spiceReady = spiceStatus.mainChannel === "connected"
          && spiceStatus.inputsChannel === "connected"
          && spiceStatus.displayChannel === "connected"
          && spiceStatus.geometryKnown
          && spiceStatus.mouseMode >= 1
          && spiceStatus.mouseMode <= 3;
      } catch (error) {
        if (request.backend === "spice") throw error;
      }
    }
    if (spiceReady && endpoint?.protocol === "spice" && spiceHelperConfigured()) {
      const result = await callSpiceHelper({
        operation: "mouse",
        domain: request.nameOrUuid,
        display: endpoint,
        arguments: {
          action: request.action,
          x: request.x,
          y: request.y,
          coordinateSpace: request.coordinateSpace,
          width: request.width,
          height: request.height,
          button: request.button,
          deltaX: request.deltaX,
          deltaY: request.deltaY
        }
      });
      const completion = parseSpiceMouseResult(result);
      return {
        ok: true,
        backend: "spice",
        action: request.action,
        x: request.x,
        y: request.y,
        coordinateSpace: request.coordinateSpace,
        display: completion.display,
        head: completion.display,
        geometry: { width: completion.width, height: completion.height },
        button: request.button,
        deltaX: request.deltaX,
        deltaY: request.deltaY
      };
    }
    if (request.backend === "spice") {
      if (endpoint?.protocol !== "spice") throw new BoxesError("UNSUPPORTED_DISPLAY", "SPICE mouse input requires a SPICE display");
      if (spiceStatus && !spiceStatus.geometryKnown) throw new BoxesError("SPICE_CAPABILITY_MISSING", "SPICE display geometry is not available");
      throw new BoxesError("SPICE_UNAVAILABLE", "SPICE inputs channel is not connected");
    }
  }

  // Auto remains QMP until the persistent helper can prove an active SPICE inputs channel.
  const qmpDevice = await probeQmp(request.nameOrUuid);
  const [input, release] = batchesForRequest(request);
  try {
    await sendQmpInput(request.nameOrUuid, input);
    if (release) await sendQmpInput(request.nameOrUuid, release);
  } catch (error) {
    // A lost reply may leave the button held. Never replay the press.
    if (release) await sendQmpInput(request.nameOrUuid, release).catch(() => {});
    throw error;
  }
  return {
    ok: true,
    backend: "qmp",
    action: request.action,
    x: request.x,
    y: request.y,
    coordinateSpace: request.coordinateSpace,
    display: endpoint?.display,
    head: 0,
    qmpDevice: qmpDevice.name || qmpDevice.index,
    button: request.button,
    deltaX: request.deltaX,
    deltaY: request.deltaY
  };
}

export async function sendMouse(value: unknown): Promise<Record<string, unknown>> {
  const request = parseMouseRequest(value);
  const domain = await requireRunningDomain(request.nameOrUuid);
  const key = domain.UUID?.trim().toLowerCase() || request.nameOrUuid;
  const previous = mouseQueues.get(key) ?? Promise.resolve();
  const operation = previous.then(() => sendMouseRequest(request));
  // Keep a settled tail even when a request fails, so later requests can proceed.
  const tail = operation.then(() => undefined, () => undefined);
  mouseQueues.set(key, tail);
  try {
    return await operation;
  } finally {
    if (mouseQueues.get(key) === tail) mouseQueues.delete(key);
  }
}

export function qmpEventsForTest(value: unknown): QmpInputEvent[] {
  return batchesForRequest(parseMouseRequest(value)).flat();
}
