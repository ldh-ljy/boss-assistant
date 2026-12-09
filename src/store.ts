import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { configSchema, jobUrl, type Config, type Job, type RecruitingEmailResult, type ScreenReport } from './types.js';

const contactedStates = new Set<Job['state']>(['waiting_reply', 'reply_review', 'resume_ready', 'sending_resume', 'resume_sent']);

export class Store {
  db: DatabaseSync;
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS screen_report (id INTEGER PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS recruiting_email_cache (key TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, url TEXT UNIQUE NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, at TEXT NOT NULL, job_id TEXT, kind TEXT NOT NULL, detail TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS actions (id TEXT PRIMARY KEY, job_id TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL, at TEXT NOT NULL, evidence TEXT NOT NULL DEFAULT '');`);
    // A crash may have occurred after the external side effect. Never retry it automatically.
    for (const job of this.jobs()) {
      if (job.state === 'greeting' || job.state === 'sending_resume') this.update(job.id, { state: 'uncertain', note: '上次执行中断，请核查 BOSS 聊天记录；不会自动重试。' });
    }
    this.db.prepare("UPDATE actions SET state='uncertain' WHERE state='running'").run();
  }
  config(): Config {
    const row = this.db.prepare('SELECT json FROM settings WHERE id=1').get() as { json: string } | undefined;
    return configSchema.parse(row ? JSON.parse(row.json) : {});
  }
  saveConfig(value: unknown): Config {
    const result = configSchema.parse(value);
    if (result.maxSalaryK > 0 && result.minSalaryK > result.maxSalaryK) throw new Error('月薪下限不能高于上限');
    this.db.prepare('INSERT INTO settings VALUES (1,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json').run(JSON.stringify(result));
    return result;
  }
  screenReport(): ScreenReport | null {
    const row = this.db.prepare('SELECT json FROM screen_report WHERE id=1').get() as { json: string } | undefined;
    return row ? JSON.parse(row.json, (key, value) => key === 'rule' && value === '已投递' ? '已打招呼' : value) : null;
  }
  saveScreenReport(report: ScreenReport) {
    this.db.prepare('INSERT INTO screen_report VALUES (1,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json').run(JSON.stringify(report));
  }
  recruitingEmails() {
    const rows = this.db.prepare('SELECT key, json FROM recruiting_email_cache WHERE expires_at > ?').all(Date.now()) as { key: string; json: string }[];
    return new Map(rows.map(row => [row.key, JSON.parse(row.json) as RecruitingEmailResult]));
  }
  saveRecruitingEmails(results: Map<string, RecruitingEmailResult>) {
    const now = Date.now();
    const save = this.db.prepare('INSERT OR REPLACE INTO recruiting_email_cache VALUES (?,?,?)');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM recruiting_email_cache WHERE expires_at <= ?').run(now);
      for (const [key, result] of results) {
        const days = result.kind === 'not_found' ? 1 : 7;
        save.run(key, now + days * 86400_000, JSON.stringify(result));
      }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  jobs(): Job[] { return (this.db.prepare('SELECT json FROM jobs ORDER BY rowid DESC').all() as { json: string }[]).map(r => JSON.parse(r.json)); }
  submittedIds(jobs = this.jobs()): Set<string> {
    const rows = this.db.prepare(`SELECT job_id FROM actions WHERE state='done' AND kind IN ('greet', 'resume')
      UNION SELECT job_id FROM events WHERE kind IN ('greeted', 'resume_sent') AND job_id IS NOT NULL`).all() as Array<{ job_id: string }>;
    const confirmed = new Set(rows.map(row => row.job_id));
    return new Set(jobs.filter(job => confirmed.has(job.id) || job.contactConfirmed || contactedStates.has(job.state)
      || (job.state === 'closed' && job.lastIncoming)).map(job => job.id));
  }
  get(id: string): Job {
    const row = this.db.prepare('SELECT json FROM jobs WHERE id=?').get(id) as { json: string } | undefined;
    if (!row) throw new Error('找不到岗位');
    return JSON.parse(row.json);
  }
  add(input: Partial<Job> & { url: string }): Job {
    const url = jobUrl(input.url);
    const old = this.jobs().find(j => j.url === url);
    if (old) return old;
    const now = new Date().toISOString();
    const job: Job = { id: randomUUID(), title: '', company: '', recruiter: '', salary: '', location: '', description: '', greeting: '', score: null, reasons: [], gaps: [], state: 'draft', note: '', chatUrl: '', lastIncoming: '', lastMessage: '', resumeRequested: false, resumeName: '', createdAt: now, updatedAt: now, ...input, url };
    this.db.prepare('INSERT INTO jobs VALUES (?,?,?)').run(job.id, job.url, JSON.stringify(job));
    this.event(job.id, 'created', '已加入候选清单');
    return job;
  }
  update(id: string, patch: Partial<Job>): Job {
    const previous = this.get(id);
    const job = { ...previous, ...patch, id, url: previous.url, updatedAt: new Date().toISOString() };
    if (previous.contactConfirmed || contactedStates.has(previous.state) || contactedStates.has(job.state)) job.contactConfirmed = true;
    this.db.prepare('UPDATE jobs SET json=? WHERE id=?').run(JSON.stringify(job), id);
    return job;
  }
  event(jobId: string | null, kind: string, detail: string) {
    this.db.prepare('INSERT INTO events(at,job_id,kind,detail) VALUES (?,?,?,?)').run(new Date().toISOString(), jobId, kind, detail.slice(0, 1500));
  }
  events() { return this.db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT 100').all(); }
  beginAction(jobId: string, kind: string, jobPatch: Partial<Job>): string {
    const id = randomUUID();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const pending = this.db.prepare("SELECT id FROM actions WHERE job_id=? AND kind=? AND state IN ('running','uncertain','done')").get(jobId, kind);
      if (pending) throw new Error('该操作已执行或结果待核查，禁止重复提交');
      this.db.prepare('INSERT INTO actions(id,job_id,kind,state,at) VALUES (?,?,?,?,?)').run(id, jobId, kind, 'running', new Date().toISOString());
      this.update(jobId, jobPatch);
      this.db.exec('COMMIT');
      return id;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  finishAction(id: string, state: 'done' | 'blocked' | 'uncertain', evidence: string) {
    this.db.prepare('UPDATE actions SET state=?,evidence=? WHERE id=?').run(state, evidence, id);
  }
  // Manual reconciliation is evidence-based and never creates a retryable send.
  reconcile(id: string, state: 'waiting_reply' | 'resume_sent' | 'closed', note: string) {
    if (!note.trim()) throw new Error('请填写在 BOSS 页面核查到的结果');
    const job = this.get(id);
    if (!['uncertain', 'review', 'reply_review', 'resume_ready', 'waiting_reply'].includes(job.state)) throw new Error('当前状态不允许人工核查');
    this.update(id, { state, note });
    if (state === 'waiting_reply' || state === 'resume_sent') {
      this.db.prepare("UPDATE actions SET state='done',evidence=? WHERE job_id=? AND kind=? AND state='uncertain'").run(note, id, state === 'resume_sent' ? 'resume' : 'greet');
    }
    this.event(id, 'reconciled', note);
  }
  close() { this.db.close(); }
  resetDraft(id: string) {
    const job = this.get(id);
    if (job.state !== 'review' && job.state !== 'queued' && job.state !== 'filtered') throw new Error('只允许重审尚未发送的任务');
    const sent = this.submittedIds([job]).has(id) || this.db.prepare("SELECT id FROM actions WHERE job_id=? AND state IN ('running','uncertain','done')").get(id);
    if (sent) throw new Error('已有发送记录或结果不确定，请使用人工核查，不能重新联系');
    this.update(id, { state: 'draft', note: '已返回草稿，请重新核对后加入队列' });
    this.event(id, 'reset', '未发生发送的任务已返回草稿');
  }
}
