import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export function acquireInstanceLock(dataDir: string): () => void {
  mkdirSync(dataDir, { recursive: true });
  const path = join(dataDir, '.server.lock'); const nonce = randomUUID();
  const record = JSON.stringify({ pid: process.pid, nonce });
  try { writeFileSync(path, record, { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    let previous: { pid: number; nonce: string };
    try { previous = JSON.parse(readFileSync(path, 'utf8')); } catch { throw new Error('数据目录存在无法读取的服务锁，请先确认没有其他助手服务运行'); }
    if (!Number.isInteger(previous.pid) || previous.pid <= 0) throw new Error('数据目录服务锁无效，请先确认没有其他助手服务运行');
    let alive = true;
    try { process.kill(previous.pid, 0); } catch (e) { alive = (e as NodeJS.ErrnoException).code !== 'ESRCH'; }
    if (alive) throw new Error('此数据目录已有求职助手运行，请打开现有面板；不会重复启动或修改进行中的任务');
    // Remove only the known stale lock file, never the profile or database.
    unlinkSync(path);
    writeFileSync(path, record, { flag: 'wx', mode: 0o600 });
  }
  return () => {
    try { if (JSON.parse(readFileSync(path, 'utf8')).nonce === nonce) unlinkSync(path); } catch { /* Already released. */ }
  };
}
