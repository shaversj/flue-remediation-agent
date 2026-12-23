import { AsyncLocalStorage } from "node:async_hooks";

const end = new AsyncLocalStorage<number>();
export class RepositoryTimeout extends Error {}

export function expired() {
  return performance.now() >= (end.getStore() ?? Infinity);
}

// Limit the actual operation so a timed-out pass cannot keep writing in the background.
export function remaining(cap = Infinity) {
  const ms = Math.ceil((end.getStore() ?? Infinity) - performance.now());
  if (ms <= 0) throw new RepositoryTimeout();
  return Math.min(ms, cap);
}

export function within<T>(ms: number, work: () => Promise<T>) {
  return end.run(performance.now() + ms, async () => {
    try {
      remaining();
      return await work();
    } finally {
      remaining();
    }
  });
}
