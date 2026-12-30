import { BoxesError } from "./errors.js";
import { sh } from "./exec.js";
import { VIRSH, argsForDomain } from "./virsh.js";
import { normalizedCoordinate, requireNameOrUuid } from "./validation.js";

export type QmpButton = "left" | "middle" | "right" | "wheel-up" | "wheel-down" | "wheel-left" | "wheel-right";

export interface QmpInputEvent {
  type: "abs" | "btn";
  data: { axis: "x" | "y"; value: number } | { button: QmpButton; down: boolean };
}

export interface QmpResponse {
  return?: unknown;
  error?: { class?: string; desc?: string };
}

export interface QmpMouseDevice {
  name?: string;
  index?: number;
  absolute?: boolean;
  [key: string]: unknown;
}

export interface QmpCommandInfo {
  name?: string;
  [key: string]: unknown;
}

function parseResponse(stdout: string): QmpResponse {
  const trimmed = stdout.trim();
  if (!trimmed) throw new BoxesError("QMP_UNAVAILABLE", "QMP returned no response");
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)
      || (Object.hasOwn(parsed, "return") === Object.hasOwn(parsed, "error"))) {
      throw new Error("invalid QMP response envelope");
    }
    const response = parsed as QmpResponse;
    if (Object.hasOwn(response, "error") && (!response.error || typeof response.error !== "object" || Array.isArray(response.error))) {
      throw new Error("invalid QMP error envelope");
    }
    return response;
  } catch (error) {
    throw new BoxesError("QMP_UNAVAILABLE", "QMP returned invalid JSON", { cause: error });
  }
}

export async function qmpExecute(
  nameOrUuid: string,
  execute: "query-commands" | "query-mice" | "input-send-event",
  argumentsValue: Record<string, unknown> = {}
): Promise<unknown> {
  const validatedName = requireNameOrUuid({ nameOrUuid });
  if (!["query-commands", "query-mice", "input-send-event"].includes(execute)) {
    throw new BoxesError("INVALID_ARGUMENT", "QMP command is not allowlisted");
  }
  if (execute === "input-send-event") {
    if (Object.keys(argumentsValue).some(key => key !== "events")) throw new BoxesError("INVALID_ARGUMENT", "Unexpected QMP input argument");
    validateQmpEvents(argumentsValue.events);
  } else if (Object.keys(argumentsValue).length !== 0) {
    throw new BoxesError("INVALID_ARGUMENT", "QMP query does not accept arguments");
  }

  const request = JSON.stringify({ execute, arguments: argumentsValue });
  let stdout: string;
  try {
    ({ stdout } = await sh(VIRSH, [
      ...(await argsForDomain(validatedName)),
      "qemu-monitor-command",
      validatedName,
      "--pretty",
      request
    ]));
  } catch (error) {
    throw new BoxesError("QMP_UNAVAILABLE", "Unable to communicate with the QEMU monitor", { cause: error });
  }

  const response = parseResponse(stdout);
  if (response.error) {
    const description = typeof response.error.desc === "string"
      ? response.error.desc.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 512) || "QMP command failed"
      : "QMP command failed";
    const code = response.error.class === "CommandNotFound"
      ? "QMP_COMMAND_UNSUPPORTED"
      : "QMP_UNAVAILABLE";
    throw new BoxesError(code, description);
  }
  return response.return;
}

const QMP_PROBE_TTL_MS = 30_000;

interface CachedQmpProbe {
  device: QmpMouseDevice;
  expiresAt: number;
}

const qmpProbeCache = new Map<string, CachedQmpProbe>();

export function invalidateQmpProbe(nameOrUuid: string): void {
  qmpProbeCache.delete(nameOrUuid);
}

export function resetQmpProbeCacheForTest(): void {
  qmpProbeCache.clear();
}

export async function probeQmp(nameOrUuid: string): Promise<QmpMouseDevice> {
  const cached = qmpProbeCache.get(nameOrUuid);
  if (cached && cached.expiresAt > Date.now()) return cached.device;
  qmpProbeCache.delete(nameOrUuid);

  try {
    const commands = await queryQmpCommands(nameOrUuid);
    if (!commands.some(command => command.name === "input-send-event")) {
      throw new BoxesError("QMP_COMMAND_UNSUPPORTED", "QMP does not support input-send-event");
    }
    const devices = await queryQmpMice(nameOrUuid);
    const device = devices.find(candidate => candidate.absolute === true);
    if (!device) {
      throw new BoxesError("QMP_COMMAND_UNSUPPORTED", "QMP has no absolute pointer device");
    }
    qmpProbeCache.set(nameOrUuid, { device, expiresAt: Date.now() + QMP_PROBE_TTL_MS });
    return device;
  } catch (error) {
    qmpProbeCache.delete(nameOrUuid);
    throw error;
  }
}

export async function queryQmpCommands(nameOrUuid: string): Promise<QmpCommandInfo[]> {
  const result = await qmpExecute(nameOrUuid, "query-commands");
  if (!Array.isArray(result)) throw new BoxesError("QMP_UNAVAILABLE", "QMP returned invalid command metadata");
  return result.filter((value): value is QmpCommandInfo => value !== null && typeof value === "object")
    .map(value => value as QmpCommandInfo);
}

export async function queryQmpMice(nameOrUuid: string): Promise<QmpMouseDevice[]> {
  const result = await qmpExecute(nameOrUuid, "query-mice");
  if (!Array.isArray(result)) throw new BoxesError("QMP_UNAVAILABLE", "QMP returned invalid mouse metadata");
  return result.filter((value): value is QmpMouseDevice => value !== null && typeof value === "object")
    .map(value => value as QmpMouseDevice);
}

export function absoluteCoordinate(value: number, maximum = 0x7fff): number {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new BoxesError("INVALID_COORDINATES", "Normalized coordinates must be finite and between 0 and 1");
  }
  return normalizedCoordinate(value, maximum);
}

export function pixelCoordinate(value: number, size: number, maximum = 0x7fff): number {
  if (!Number.isInteger(value) || !Number.isInteger(size) || size <= 0 || value < 0 || value > size) {
    throw new BoxesError("INVALID_COORDINATES", "Pixel coordinates must be integers within their dimensions");
  }
  return Math.round(value / size * maximum);
}

export function qmpButton(button: QmpButton): QmpButton {
  return button;
}

function validateQmpEvents(value: unknown): asserts value is QmpInputEvent[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 64) {
    throw new BoxesError("INVALID_ARGUMENT", "QMP input event batches must contain between 1 and 64 events");
  }
  for (const event of value) {
    if (!event || typeof event !== "object" || Object.keys(event).some(k => k !== "type" && k !== "data")
      || !event.data || typeof event.data !== "object" || Array.isArray(event.data)) {
      throw new BoxesError("INVALID_ARGUMENT", "Invalid QMP input event");
    }
    const data = event.data;
    if (event.type === "abs" && Object.keys(data).every(k => k === "axis" || k === "value")
      && ["x", "y"].includes(data.axis) && Number.isInteger(data.value) && data.value >= 0 && data.value <= 0x7fff) continue;
    if (event.type === "btn" && Object.keys(data).every(k => k === "button" || k === "down")
      && ["left", "middle", "right", "wheel-up", "wheel-down", "wheel-left", "wheel-right"].includes(data.button)
      && typeof data.down === "boolean") continue;
    throw new BoxesError("INVALID_ARGUMENT", "Invalid QMP input event");
  }
}

export async function sendQmpInput(nameOrUuid: string, events: QmpInputEvent[]): Promise<void> {
  if (events.length === 0 || events.length > 64) {
    throw new BoxesError("INVALID_ARGUMENT", "QMP input event batches must contain between 1 and 64 events");
  }
  try {
    await qmpExecute(nameOrUuid, "input-send-event", { events });
  } catch (error) {
    invalidateQmpProbe(nameOrUuid);
    throw error;
  }
}
