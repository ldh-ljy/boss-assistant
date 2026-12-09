import { setTimeout as sleep } from 'node:timers/promises';

export type PaceOperation = (checkpoint: () => void) => Promise<void>;

export function operationPace(intervalMs: () => number) {
  let lastOperation = -Infinity;
  const defer = () => { lastOperation = performance.now(); };
  const wait: PaceOperation = async checkpoint => {
    const next = lastOperation + intervalMs();
    let remaining = next - performance.now();
    while (remaining > 0) {
      checkpoint();
      await sleep(Math.min(remaining, 250));
      remaining = next - performance.now();
    }
    checkpoint();
    defer();
  };
  return Object.assign(wait, { defer });
}
