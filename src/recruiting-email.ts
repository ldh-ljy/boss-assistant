import { z } from 'zod';
import type { Store } from './store.js';
import type { Config, Job, RecruitingContact, RecruitingEmailResult } from './types.js';
import { lookupWithClaude } from './claude-recruiting.js';

const domain = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/i;
const contactSchema = z.object({
  email: z.email().max(254),
  sourceUrl: z.url().max(2000),
  evidence: z.string().trim().min(1).max(800),
});
const responseSchema = z.object({
  companies: z.array(z.object({
    ref: z.number().int().nonnegative(),
    officialDomain: z.string().trim().max(253).regex(domain).nullable(),
    companyEmail: contactSchema.nullable(),
    jobEmails: z.array(contactSchema.extend({ ref: z.number().int().nonnegative() })).max(200),
  })).max(200),
});

const normalize = (value: string) => value.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
function lookupKeys(job: Job) {
  const city = job.location.trim().split(/[·•\s]/, 1)[0];
  const company = [normalize(job.company), normalize(city)];
  return { city, companyKey: JSON.stringify(company), jobKey: JSON.stringify([...company, normalize(job.title)]) };
}

export function recruitingAgentEndpoint(value: string) {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new Error('请输入有效的邮箱查询 Agent 地址'); }
  const localHttp = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((!localHttp && url.protocol !== 'https:') || url.username || url.password || url.hash) {
    throw new Error('邮箱查询 Agent 地址须使用 HTTPS，本机可使用 HTTP。鉴权请填写到访问令牌字段。');
  }
  return url;
}

function validateContact(contact: RecruitingContact, officialDomain: string | null): RecruitingContact {
  const url = new URL(contact.sourceUrl);
  const host = url.hostname.toLowerCase();
  const official = officialDomain?.toLowerCase();
  if (!official || !['http:', 'https:'].includes(url.protocol) || url.username || url.password
    || (host !== official && !host.endsWith('.' + official))
    || !contact.evidence.toLowerCase().includes(contact.email.toLowerCase())) {
    throw new Error('Agent 返回的邮箱缺少匹配的官方网址或原文');
  }
  return { email: contact.email, sourceUrl: url.href, evidence: contact.evidence };
}

type CompanyQuery = { ref: number; company: string; city: string; jobs: { ref: number; title: string }[] };
type CompanyBatch = { query: CompanyQuery; keys: string[]; companyKey: string };

export class RecruitingEmailLookup {
  private progress = { running: false, completed: 0, total: 0, error: '' };
  private task: Promise<void> = Promise.resolve();
  private controller?: AbortController;

  constructor(private readonly store: Store, private readonly credentials = { token: process.env.BOSS_RECRUITING_AGENT_TOKEN || '' }) {}
  get token() { return this.credentials.token; }
  set token(value: string) { this.credentials.token = value; }

  status(jobs: Job[]) {
    const cache = this.store.recruitingEmails();
    const matches: Record<string, RecruitingEmailResult> = {};
    for (const job of jobs) {
      const { companyKey, jobKey } = lookupKeys(job);
      const exact = cache.get(jobKey);
      const result = exact?.kind === 'job' ? exact : cache.get(companyKey) ?? exact;
      if (result) matches[job.id] = result;
    }
    return { ...this.progress, hasToken: !!this.token, matches };
  }

  start(config: Pick<Config, 'recruitingEmailProvider' | 'recruitingEmailAgentUrl'>, jobs: Job[]) {
    if (this.progress.running) throw new Error('招聘邮箱查询正在进行');
    const url = config.recruitingEmailAgentUrl;
    if (config.recruitingEmailProvider === 'http' && !url) throw new Error('请先在「求职与 AI 设置」填写邮箱查询 Agent 地址');
    const endpoint = config.recruitingEmailProvider === 'claude' ? undefined : recruitingAgentEndpoint(url);
    const cache = this.store.recruitingEmails();
    const companies = new Map<string, CompanyBatch>();
    let completed = 0;
    for (const job of jobs) {
      const { city, companyKey, jobKey } = lookupKeys(job);
      if (cache.has(jobKey)) { completed++; continue; }
      let batch = companies.get(companyKey);
      if (!batch) {
        batch = { query: { ref: companies.size, company: job.company, city, jobs: [] }, keys: [], companyKey };
        companies.set(companyKey, batch);
      }
      if (batch.keys.includes(jobKey)) continue;
      batch.query.jobs.push({ ref: batch.keys.length, title: job.title });
      batch.keys.push(jobKey);
    }
    this.progress = { running: companies.size > 0, completed, total: jobs.length, error: '' };
    if (!companies.size) return;
    const controller = new AbortController();
    this.controller = controller;
    this.task = this.run(endpoint, [...companies.values()], jobs, controller.signal)
      .then(() => { this.progress.completed = jobs.length; })
      .catch((error: Error) => { this.progress.error = error.message; })
      .finally(() => { this.progress.running = false; this.controller = undefined; });
  }

  async close() {
    this.controller?.abort();
    await this.task;
  }

  private async run(endpoint: URL | undefined, batches: CompanyBatch[], jobs: Job[], signal: AbortSignal) {
    const limit = endpoint ? batches.length : 3;
    for (let offset = 0; offset < batches.length; offset += limit) {
      signal.throwIfAborted();
      const group = batches.slice(offset, offset + limit);
      const input = { companies: group.map((batch, ref) => ({ ...batch.query, ref })) };
      const result = endpoint ? await this.lookupHttp(endpoint, input, signal) : await lookupWithClaude(input, signal);
      this.saveResults(result, group, signal);
      const cache = this.store.recruitingEmails();
      this.progress.completed = jobs.filter(job => cache.has(lookupKeys(job).jobKey)).length;
    }
  }

  private async lookupHttp(endpoint: URL, input: unknown, signal: AbortSignal) {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    const timeout = AbortSignal.timeout(90_000);
    const response = await fetch(endpoint, {
      method: 'POST', redirect: 'error', headers, signal: AbortSignal.any([signal, timeout]),
      body: JSON.stringify(input),
    }).catch(() => { throw new Error(timeout.aborted ? '邮箱查询 Agent 响应超时，请稍后重试' : '无法连接邮箱查询 Agent，请检查服务地址'); });
    if (!response.ok) throw new Error(`邮箱查询 Agent 返回 HTTP ${response.status}`);
    const value: unknown = await response.json().catch(() => null);
    if (timeout.aborted) throw new Error('邮箱查询 Agent 响应超时，请稍后重试');
    return value;
  }

  private saveResults(value: unknown, batches: CompanyBatch[], signal: AbortSignal) {
    const parsed = responseSchema.safeParse(value);
    if (!parsed.success) throw new Error('邮箱查询 Agent 返回的数据格式不符合接口约定');
    const checkedAt = new Date().toISOString();
    const result = new Map<string, RecruitingEmailResult>();
    const seenCompanies = new Set<number>();
    for (const company of parsed.data.companies) {
      const batch = batches[company.ref];
      if (!batch || seenCompanies.has(company.ref)) throw new Error('邮箱查询 Agent 返回了未知或重复的公司');
      seenCompanies.add(company.ref);
      const companyContact = company.companyEmail && validateContact(company.companyEmail, company.officialDomain);
      const fallback: RecruitingEmailResult = companyContact
        ? { kind: 'company', contact: companyContact, checkedAt }
        : { kind: 'not_found', checkedAt };
      if (companyContact) result.set(batch.companyKey, fallback);
      for (const job of company.jobEmails) {
        const key = batch.keys[job.ref];
        if (!key || result.has(key)) throw new Error('邮箱查询 Agent 返回了未知或重复的岗位');
        result.set(key, { kind: 'job', contact: validateContact(job, company.officialDomain), checkedAt });
      }
      for (const key of batch.keys) if (!result.has(key)) result.set(key, fallback);
    }
    if (seenCompanies.size !== batches.length) throw new Error('邮箱查询 Agent 遗漏了待查询的公司');
    signal.throwIfAborted();
    this.store.saveRecruitingEmails(result);
  }
}
