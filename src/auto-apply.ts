import { Store } from './store.js';
import { Runner } from './runner.js';
import { filterDecisions } from './filters.js';
import { searchUrls } from './search.js';
import { PausedError, jobUrl, type Adapter, type Config, type FilterIssue, type Job, type ScreenReport } from './types.js';

type Analyze = (job: Job, config: Config) => Promise<Partial<Job>>;
export class AutoApply {
  running = false;
  done: Promise<void> = Promise.resolve();
  private stopped = true;
  private report: ScreenReport | null;
  progress = { phase: 'idle', scanned: 0, skipped: 0, greeted: 0, message: '尚未启动一键投递' };
  constructor(readonly store: Store, readonly adapter: Adapter, readonly runner: Runner, readonly settings: () => Config,
    readonly exclusive: <T>(fn: () => Promise<T>) => Promise<T>) { this.report = store.screenReport(); }
  status() {
    if (!this.running && this.progress.phase === 'monitoring' && !this.runner.monitoring) { this.progress.phase = 'paused'; this.progress.message = '回复监听已停止，请查看操作记录后重新开启'; }
    return { running: this.running, ...this.progress, report: this.report };
  }
  candidateIds() {
    const reviewed = this.report?.reviewedJobIds;
    const jobs = this.runner.candidates();
    if (!reviewed) return jobs.map(job => job.id);
    const reviewedIds = new Set(reviewed);
    return jobs.filter(job => reviewedIds.has(job.id)).map(job => job.id);
  }
  stop() { this.stopped = true; this.runner.pause(); if (this.running || this.progress.phase === 'monitoring') { this.progress.phase = 'paused'; this.progress.message = this.running ? '已请求暂停，正在结束当前操作' : '一键投递与回复监听已暂停'; } }
  private checkpoint = () => { if (this.stopped) throw new PausedError('一键投递已暂停'); };
  start(analyze: Analyze) { return this.begin(analyze); }
  screen() { return this.begin(); }
  private begin(analyze?: Analyze) {
    if (this.running || this.runner.running || this.runner.busy) throw new Error('已有任务执行中');
    const config = this.settings();
    if (analyze && config.greetingMode === 'compose' && (!config.profileConfirmed || !config.profile.trim())) throw new Error('请先保存并确认简历事实');
    if (!this.adapter.discover) throw new Error('当前通道不支持一键搜索，请切换 Patchright');
    searchUrls(config); // Validate all search inputs before any external action.
    if (analyze && config.autoResume && !config.resumeName.trim()) throw new Error('已开启自动发简历，请先填写附件完整文件名');
    this.report = { startedAt: new Date().toISOString(), reviewedJobIds: [], excluded: [] };
    this.store.saveScreenReport(this.report);
    this.runner.pause();
    this.stopped = false; this.running = true;
    this.progress = { phase: 'searching', scanned: 0, skipped: 0, greeted: 0, message: '正在按城市和关键词搜索岗位' };
    this.store.event(null, 'auto_started', `搜索筛选：最多扫描 ${config.autoScanLimit} 个岗位`);
    this.done = this.run(config, analyze); return this.done;
  }
  private async run(config: Config, analyze?: Analyze) {
    let qualified = 0;
    try {
      const candidates = await this.exclusive(() => this.adapter.discover!(config, this.checkpoint));
      const savedJobs = this.store.jobs();
      const jobsByUrl = new Map(savedJobs.map(job => [job.url, job]));
      const submitted = this.store.submittedIds(savedJobs);
      const seen = new Set<string>();
      for (const candidate of candidates) {
        this.checkpoint();
        if (this.progress.scanned >= config.autoScanLimit || this.progress.greeted >= config.batchLimit) break;
        const url = jobUrl(candidate.url); if (seen.has(url)) continue; seen.add(url);
        let job = jobsByUrl.get(url);
        if (job && submitted.has(job.id)) {
          this.recordExclusion(job.id, [{ rule: '已打招呼', detail: '该岗位已联系，已从机会清单去重' }]);
          continue;
        }
        if (job && job.state !== 'draft' && (analyze || job.state !== 'filtered')) {
          this.recordExclusion(job.id, [{ rule: '已在队列或已处理', detail: '岗位已有处理记录，本次跳过' }]);
          continue;
        }
        job ??= this.store.add({ url, title: candidate.title });
        this.progress.scanned++; this.progress.phase = 'reading'; this.progress.message = `读取 JD：${job.title || url}`;
        const details = await this.exclusive(() => this.adapter.inspect(url)); this.checkpoint();
        // A page cannot overwrite local action/state fields.
        job = this.store.update(job.id, { title: details.title || '', company: details.company || '', recruiter: details.recruiter || '', recruiterActivity: details.recruiterActivity || '', salary: details.salary || '', location: details.location || '', workAddress: details.workAddress || '', description: details.description || '' });
        if (!job.title || !job.company || !job.recruiter || !job.description.trim()) {
          if (analyze) throw new Error('岗位详情未完整读取，已暂停，请检查页面适配');
          this.skip(job, [{ rule: '岗位信息不完整', detail: '岗位详情未完整读取' }]); continue;
        }
        const issues = filterDecisions(job, config);
        if (issues.length) { this.skip(job, issues); continue; }
        const duplicate = this.store.jobs().some(other => other.id !== job!.id && other.company === job!.company && other.recruiter === job!.recruiter && !['draft', 'filtered'].includes(other.state));
        if (duplicate) { this.skip(job, [{ rule: '重复联系人', detail: '已有同公司、同招聘者联系记录' }]); continue; }
        if (!analyze) {
          this.store.update(job.id, { state: 'draft', gaps: [], note: '符合筛选条件，待选择' });
          this.report?.reviewedJobIds?.push(job.id);
          qualified++;
          continue;
        }
        this.progress.phase = 'analyzing'; this.progress.message = `准备招呼：${job.title}`;
        const analysis = config.greetingMode === 'platform' ? { greeting: '', reasons: ['使用 BOSS 已配置的招呼'], note: '平台默认招呼，无需配置文案' } : await analyze(job, this.settings()); this.checkpoint();
        job = this.store.update(job.id, { greeting: config.greetingMode === 'platform' ? '' : analysis.greeting || config.defaultGreeting, score: analysis.score ?? null, reasons: analysis.reasons || [], gaps: analysis.gaps || [], note: analysis.note || '' });
        this.runner.queue([job.id]); this.checkpoint();
        this.progress.phase = 'greeting'; this.progress.message = `正在联系：${job.company} · ${job.title}`;
        await this.runner.start([job.id]);
        const result = this.store.get(job.id);
        if (result.state !== 'waiting_reply') throw new Error(result.note || '发送未完成，请人工核查');
        this.progress.greeted++;
      }
      this.checkpoint();
      if (!analyze) {
        this.progress.phase = 'ready';
        this.progress.message = `筛选完成，本次找到 ${qualified} 个符合条件的岗位`;
        this.store.event(null, 'auto_finished', this.progress.message);
        return;
      }
      this.progress.phase = 'monitoring';
      this.progress.message = `本次已联系 ${this.progress.greeted} 个，跳过 ${this.progress.skipped} 个；正在监听 HR 回复`;
      this.store.event(null, 'auto_finished', this.progress.message);
      this.runner.monitor();
    } catch (error) {
      if (analyze) this.runner.pause();
      this.progress.phase = this.stopped || error instanceof PausedError ? 'paused' : 'error';
      this.progress.message = (error as Error).message;
      this.store.event(null, 'auto_stopped', this.progress.message);
    } finally {
      this.running = false;
      if (this.report) this.store.saveScreenReport(this.report);
    }
  }
  private recordExclusion(jobId: string, issues: FilterIssue[]) {
    this.progress.skipped++;
    this.report?.excluded.push({ jobId, issues });
  }
  private skip(job: Job, issues: FilterIssue[]) {
    this.report?.reviewedJobIds?.push(job.id);
    this.recordExclusion(job.id, issues);
    const gaps = issues.map(issue => issue.detail);
    const note = gaps.join('；');
    this.store.update(job.id, { state: 'filtered', note, gaps });
    this.store.event(job.id, 'filtered', note);
  }
}
