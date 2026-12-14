import { Store } from './store.js';
import { classifyReply, DuplicateRecipientError, PausedError, ReviewError, UncertainError, type Adapter, type Config, type DuplicateRecipientGroup, type Job } from './types.js';
import { filterIssues } from './filters.js';
import type { operationPace } from './operation-pace.js';

export class Runner {
  running = false;
  monitoring = false;
  busy = false;
  stopped = true;
  lastCheck = '';
  private timer?: NodeJS.Timeout;
  private pauseEpoch = 0;
  constructor(readonly store: Store, readonly adapter: Adapter, readonly settings: () => Config,
    readonly exclusive: <T>(fn: () => Promise<T>) => Promise<T>,
    private readonly paceGreeting?: ReturnType<typeof operationPace>) {}
  checkpoint = () => { if (this.stopped) throw new PausedError('任务已暂停'); };
  status() { return { running: this.running, monitoring: this.monitoring, busy: this.busy, lastCheck: this.lastCheck }; }
  candidates() {
    const config = this.settings();
    const jobs = this.store.jobs();
    const submitted = this.store.submittedIds(jobs);
    return jobs.filter(job => ['draft', 'queued'].includes(job.state)
      && !submitted.has(job.id)
      && job.title.trim() && job.company.trim() && job.recruiter.trim() && job.description.trim()
      && !filterIssues(job, config).length
      && !jobs.some(other => other.id !== job.id && other.company === job.company && other.recruiter === job.recruiter
        && !['draft', 'filtered', 'queued'].includes(other.state)));
  }
  queue(ids: string[], allowQueued = false) {
    const config = this.settings();
    if (config.greetingMode === 'compose' && (!config.profileConfirmed || !config.profile.trim())) throw new Error('请先核对并确认个人资料');
    if (!ids.length || ids.length > config.batchLimit) throw new Error(`请选择1至${config.batchLimit}个岗位`);
    const jobs = [...new Set(ids)].map(id => this.store.get(id));
    const submitted = this.store.submittedIds(jobs);
    const recipients = new Map<string, DuplicateRecipientGroup>();
    for (const job of jobs) {
      if (submitted.has(job.id)) throw new Error('该岗位已打招呼，请在「已打招呼」查看');
      if (job.state !== 'draft' && !(allowQueued && job.state === 'queued')) throw new Error('只能选择尚未联系的岗位');
      if (!job.title || !job.company || !job.recruiter || !job.description) throw new Error('岗位信息不完整，请先读取详情并核对公司和招聘者');
      if (config.greetingMode === 'compose' && !job.greeting.trim()) throw new Error('请先填写招呼语');
      const recipient = `${job.company}\0${job.recruiter}`;
      const group = recipients.get(recipient);
      if (group) group.jobIds.push(job.id);
      else recipients.set(recipient, { company: job.company, recruiter: job.recruiter, jobIds: [job.id] });
    }
    const duplicateGroups = [...recipients.values()].filter(group => group.jobIds.length > 1);
    if (duplicateGroups.length) throw new DuplicateRecipientError(duplicateGroups);
    for (const job of jobs) {
      const issues = filterIssues(job, config);
      if (issues.length) throw new Error(issues.join('；'));
      if (this.store.jobs().some(other => other.id !== job.id && other.company === job.company && other.recruiter === job.recruiter && !['draft', 'filtered', ...(allowQueued ? ['queued'] : [])].includes(other.state))) throw new Error('已有同公司、同招聘者的联系记录，请先核查');
    }
    for (const job of jobs) this.store.update(job.id, { state: 'queued', resumeName: config.resumeName, note: '等待执行' });
  }
  async start(ids?: string[]) {
    if (this.running || this.busy) throw new Error('已有任务执行中');
    this.stopped = false; this.running = true;
    try {
      for (const job of this.store.jobs().filter(j => j.state === 'queued' && (!ids || ids.includes(j.id))).slice(0, this.settings().batchLimit)) {
        if (this.stopped) break;
        await this.paceGreeting?.(this.checkpoint);
        try { await this.execute(job, 'greet'); }
        finally { this.paceGreeting?.defer(); }
      }
    } catch (error) {
      if (!(error instanceof PausedError)) throw error;
    } finally { this.running = false; }
  }
  pause() { this.stopped = true; this.monitoring = false; this.pauseEpoch++; if (this.timer) clearTimeout(this.timer); this.timer = undefined; }
  private async execute(job: Job, kind: 'greet' | 'resume') {
    this.busy = true;
    try {
      await this.exclusive(async () => {
        this.checkpoint();
        const config = this.settings();
        if (kind === 'greet') {
          if (config.greetingMode === 'compose' && (!config.profileConfirmed || !config.profile.trim())) throw new ReviewError('个人资料尚未确认，任务已停止');
          const issues = filterIssues(job, config);
          if (issues.length) throw new ReviewError(issues.join('；'));
          if (!this.candidates().some(candidate => candidate.id === job.id)) throw new ReviewError('岗位已不符合筛选条件或已有联系记录，请重新检查');
        }
        if (kind === 'resume') {
          const issues = filterIssues({ ...job, recruiterActivity: undefined }, config);
          if (issues.length) throw new ReviewError(issues.join('；'));
          const latest = (await this.adapter.messages(job, config)).at(-1);
          if (!latest || latest.fingerprint !== job.lastIncoming || classifyReply(latest.text) !== 'resume') throw new ReviewError('HR消息已变化或尚未明确索要简历，请重新检查回复');
        }
        const id = this.store.beginAction(job.id, kind, { state: kind === 'greet' ? 'greeting' : 'sending_resume', note: '正在执行并核实页面结果' });
        try {
          if (kind === 'greet') {
            const result = await this.adapter.greet(job, config, this.checkpoint);
            this.store.update(job.id, { state: 'waiting_reply', chatUrl: result.chatUrl, note: result.evidence });
            this.store.finishAction(id, 'done', result.evidence);
            this.store.event(job.id, 'greeted', result.evidence);
          } else {
            const evidence = await this.adapter.sendResume(job, config, this.checkpoint);
            this.store.update(job.id, { state: 'resume_sent', note: evidence });
            this.store.finishAction(id, 'done', evidence);
            this.store.event(job.id, 'resume_sent', evidence);
          }
        } catch (error) {
          const uncertain = error instanceof UncertainError || !(error instanceof ReviewError || error instanceof PausedError);
          this.store.finishAction(id, uncertain ? 'uncertain' : 'blocked', (error as Error).message);
          this.store.update(job.id, { state: uncertain ? 'uncertain' : 'review', note: (error as Error).message });
          this.store.event(job.id, uncertain ? 'uncertain' : 'blocked', (error as Error).message);
          this.pause();
        }
      });
    } catch (error) {
      if (!(error instanceof PausedError)) {
        this.store.update(job.id, { state: 'review', note: (error as Error).message });
        this.store.event(job.id, 'blocked', (error as Error).message);
        this.pause();
      }
    } finally { this.busy = false; }
  }
  async checkReplies() {
    if (this.busy || this.running) throw new Error('请等当前操作结束再检查回复');
    this.busy = true;
    const epoch = this.pauseEpoch;
    try {
      await this.exclusive(async () => {
        for (const job of this.store.jobs().filter(j => ['waiting_reply', 'reply_review', 'resume_ready'].includes(j.state))) {
          if (epoch !== this.pauseEpoch) break;
          try {
            const messages = await this.adapter.messages(job, this.settings()); const latest = messages.at(-1);
            if (epoch !== this.pauseEpoch) break;
            if (!latest) continue;
            if (latest.fingerprint === job.lastIncoming) {
              const resumeName = this.settings().resumeName;
              if (job.state === 'resume_ready' && job.resumeRequested && job.resumeName !== resumeName) this.store.update(job.id, { resumeName });
              continue;
            }
            const intent = classifyReply(latest.text);
            this.store.update(job.id, {
              lastIncoming: latest.fingerprint, lastMessage: latest.text,
              resumeRequested: intent === 'resume', resumeName: this.settings().resumeName,
              state: intent === 'closed' ? 'closed' : intent === 'resume' ? 'resume_ready' : 'reply_review',
              note: intent === 'closed' ? 'HR 表示不再继续或暂不需要简历' : intent === 'resume' ? 'HR 明确索要简历，等待发送' : '需要阅读并处理 HR 回复',
            });
            this.store.event(job.id, 'reply', `收到新回复，处理类型：${intent}`);
          } catch (error) {
            this.store.update(job.id, { note: (error as Error).message });
            this.store.event(job.id, 'check_failed', (error as Error).message);
            this.pause();
            break;
          }
        }
      });
      this.lastCheck = new Date().toISOString();
    } finally { this.busy = false; }
  }
  async sendResume(id: string) {
    if (this.busy || this.running) throw new Error('已有任务执行中');
    const job = this.store.get(id);
    if (job.state !== 'resume_ready') throw new Error('只有已确认 HR 索要简历的岗位可以发送');
    const resumeName = this.settings().resumeName;
    if (!resumeName.trim()) throw new Error('请先在设置中填写 BOSS 附件简历的完整文件名');
    if (job.resumeName !== resumeName) throw new Error('附件配置已更改，请先点击「检查回复」重新核对');
    this.stopped = false;
    await this.execute(job, 'resume');
  }
  monitor() {
    if (this.monitoring) return;
    this.stopped = false; this.monitoring = true;
    const epoch = this.pauseEpoch;
    const tick = async () => {
      if (!this.monitoring || this.stopped || epoch !== this.pauseEpoch) return;
      if (!this.busy && !this.running) {
        await this.checkReplies().catch(error => { this.store.event(null, 'error', (error as Error).message); this.pause(); });
        if (this.settings().autoResume && this.settings().resumeName.trim() && !this.stopped && epoch === this.pauseEpoch) {
          for (const job of this.store.jobs().filter(j => j.state === 'resume_ready')) {
            if (this.stopped) break;
            await this.sendResume(job.id).catch(error => { this.store.event(job.id, 'error', (error as Error).message); this.pause(); });
          }
        }
      }
      if (this.monitoring && !this.stopped && epoch === this.pauseEpoch) this.timer = setTimeout(tick, this.settings().pollSeconds * 1000);
    };
    this.timer = setTimeout(tick, 0);
  }
}
