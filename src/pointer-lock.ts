import { BoxesError } from "./errors.js";

interface Queue { tail: Promise<void>; pending: number }
const queues = new Map<string, Queue>();
const MAX_PENDING_PER_VM = 64;

/** Shared by both QMP/SPICE mouse operations and gestures embedded in drag/drop. */
export async function withPointerLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const queue = queues.get(key) ?? { tail: Promise.resolve(), pending: 0 };
  if (queue.pending >= MAX_PENDING_PER_VM) throw new BoxesError("BACKEND_UNAVAILABLE", "Too many pending pointer operations for this VM");
  queue.pending++;
  const result = queue.tail.then(operation);
  const tail = result.then(() => undefined, () => undefined);
  queue.tail = tail;
  queues.set(key, queue);
  try {
    return await result;
  } finally {
    queue.pending--;
    if (queue.pending === 0 && queues.get(key) === queue) queues.delete(key);
  }
}
