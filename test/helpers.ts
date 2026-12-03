import assert from 'node:assert/strict';
import { realpathSync, rmSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { tmpdir } from 'node:os';

export function removeTestDir(dir: string) {
  const target = realpathSync(dir);
  assert.equal(dirname(target).toLowerCase(), realpathSync(tmpdir()).toLowerCase());
  assert.ok(basename(target).startsWith('boss-'));
  rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
