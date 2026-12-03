import { activityIssue, districtIssue, salaryIssues } from './filters.js';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bossPageUrl, ReviewError, UncertainError, type Adapter, type Config, type Job, type Incoming, type GreetingResult } from './types.js';

export type ExtensionOperation = 'inspect' | 'collect' | 'greet' | 'messages' | 'resume' | 'bind';
export interface ExtensionCommand {
  id: string; operation: ExtensionOperation; url?: string; payload: Record<string, unknown>;
  expiresAt: number;
}
interface Client { extensionId: string; token: string }
interface Pending {
  command: ExtensionCommand; claimed: boolean; phase: string; timer: NodeJS.Timeout;
  resolve: (value: unknown) => void; reject: (error: Error) => void;
}
const sameSecret = (a: string, b: string) => { const left = Buffer.from(a), right = Buffer.from(b); return left.length === right.length && timingSafeEqual(left, right); };
export class ExtensionBridge {
  private client?: Client;
  private code?: { value: string; expiresAt: number };
  private pending?: Pending;
  private lastSeen = 0;
  private lastUrl = '';
  private lastError = '';
  constructor(readonly dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    const path = join(dataDir, 'extension-client.json');
    if (existsSync(path)) {
      const value = JSON.parse(readFileSync(path, 'utf8'));
      if (/^[a-p]{32}$/.test(value.extensionId) && /^[a-f0-9]{64}$/.test(value.token)) this.client = value;
    }
  }
  createPairCode() {
    this.code = { value: randomBytes(10).toString('hex'), expiresAt: Date.now() + 600000 };
    return { code: this.code.value, expiresAt: this.code.expiresAt };
  }
  pair(extensionId: string, code: string) {
    if (!/^[a-p]{32}$/.test(extensionId)) throw new Error('无效扩展 ID');
    if (!this.code || this.code.expiresAt < Date.now() || !sameSecret(this.code.value, code)) throw new Error('配对码无效或已过期，请在面板重新生成');
    this.cancel('扩展重新配对');
    this.client = { extensionId, token: randomBytes(32).toString('hex') }; this.code = undefined;
    this.lastSeen = 0;
    writeFileSync(join(this.dataDir, 'extension-client.json'), JSON.stringify(this.client), { mode: 0o600 });
    return { token: this.client.token };
  }
  authorize(extensionId: string, token: string) {
    return !!this.client && extensionId === this.client.extensionId && sameSecret(this.client.token, token);
  }
  status() {
    return { paired: !!this.client, connected: !!this.client && Date.now() - this.lastSeen < 12000,
      lastSeen: this.lastSeen ? new Date(this.lastSeen).toISOString() : '', url: this.lastUrl.split('?')[0],
      warning: this.lastError, pending: this.pending?.command.operation ?? null };
  }
  poll(url: string, enabled: boolean) {
    this.lastUrl = bossPageUrl(url); this.lastSeen = Date.now();
    if (!enabled) return { enabled: false, command: null };
    if (this.pending && !this.pending.claimed) { this.pending.claimed = true; return { enabled: true, command: this.pending.command }; }
    return { enabled: true, command: null };
  }
  progress(id: string, phase: string) {
    if (!this.pending || id !== this.pending.command.id || this.pending.command.expiresAt <= Date.now()) throw new Error('任务已取消或过期，禁止继续操作');
    this.pending.phase = phase;
  }
  complete(id: string, result: unknown, error?: { message: string; uncertain: boolean }) {
    if (!this.pending || id !== this.pending.command.id) return { accepted: false };
    const pending = this.pending; this.pending = undefined; clearTimeout(pending.timer);
    if (error) { this.lastError = error.message; pending.reject(error.uncertain || !!pending.phase ? new UncertainError(error.message) : new ReviewError(error.message)); }
    else { this.lastError = ''; pending.resolve(result); }
    return { accepted: true };
  }
  request<T>(operation: ExtensionOperation, payload: Record<string, unknown>, url?: string, timeout = 45000): Promise<T> {
    if (!this.status().connected) return Promise.reject(new ReviewError('普通浏览器扩展未连接。请先配对，并在扩展中绑定已登录的 BOSS 标签页。'));
    if (this.pending) return Promise.reject(new ReviewError('扩展有另一项任务未结束'));
    if (url) bossPageUrl(url);
    return new Promise<T>((resolve, reject) => {
      const command: ExtensionCommand = { id: randomUUID(), operation, payload, url, expiresAt: Date.now() + timeout };
      const timer = setTimeout(() => this.cancel('扩展任务超时，请检查 BOSS 页面和扩展状态'), timeout);
      this.pending = { command, claimed: false, phase: '', timer, resolve: value => resolve(value as T), reject };
    });
  }
  cancel(message = '任务已暂停') {
    if (!this.pending) return;
    const pending = this.pending; this.pending = undefined; clearTimeout(pending.timer);
    const uncertain = pending.claimed && ['greet', 'resume'].includes(pending.command.operation);
    pending.reject(uncertain ? new UncertainError(`${message}，请核查是否已发送；不会自动重试`) : new ReviewError(message));
  }
}

export class ExtensionAdapter implements Adapter {
  constructor(readonly bridge: ExtensionBridge, readonly settings: () => Config) {}
  inspect(url?: string) {
    return this.bridge.request<Partial<Job> & { diagnostics?: unknown }>('inspect', { selectors: this.settings().selectors }, url);
  }
  collect(url: string) { return this.bridge.request<Array<Partial<Job> & { url: string }>>('collect', { selectors: this.settings().selectors }, url); }
  async greet(job: Job, config: Config, checkpoint: () => void) {
    checkpoint();
    if (config.maxInactiveDays || config.districts.length || config.maxSalaryK || config.minSalaryK) {
      const details = await this.inspect(job.url);
      const issue = activityIssue(details.recruiterActivity, config.maxInactiveDays)
        || districtIssue({ location: details.location || '', workAddress: details.workAddress }, config.districts)
        || salaryIssues(details.salary || '', config)[0]?.detail;
      if (issue) throw new ReviewError(issue);
      checkpoint();
    }
    return this.bridge.request<GreetingResult>('greet', { job, selectors: config.selectors, greetingMode: config.greetingMode, jdExcludes: config.jdExcludes }, job.url);
  }
  messages(job: Job, config: Config) { return this.bridge.request<Incoming[]>('messages', { job, selectors: config.selectors }, job.chatUrl || 'https://www.zhipin.com/web/geek/chat'); }
  sendResume(job: Job, config: Config, checkpoint: () => void) {
    checkpoint();
    if (!job.resumeRequested || !job.lastIncoming || !job.resumeName || job.resumeName !== config.resumeName) throw new ReviewError('简历请求或附件版本未经核实，请重新检查回复和设置');
    return this.bridge.request<string>('resume', { job, selectors: config.selectors }, job.chatUrl || 'https://www.zhipin.com/web/geek/chat');
  }
  bind(job: Job) { return this.bridge.request<string>('bind', { job, selectors: this.settings().selectors }); }
}
