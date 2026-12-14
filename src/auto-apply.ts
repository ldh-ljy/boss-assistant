import { setTimeout as sleepMs } from 'node:timers/promises';
import { Store } from './store.js';
import { Runner } from './runner.js';
import { districtName, filterDecisions, matchesDistrict } from './filters.js';
import { searchKeywords, searchUrls } from './search.js';
import type { PaceOperation } from './operation-pace.js';
import { PausedError, PlatformRestrictionError, jobUrl, type Adapter, type Config, type FilterIssue, type Job, type ScreenReport } from './types.js';

export const BATCH_PAUSE_EVERY = 100;
export const BATCH_PAUSE_DEFAULT_MINUTES = 2;
export const BATCH_PAUSE_MS = BATCH_PAUSE_DEFAULT_MINUTES * 60_000;
export interface BatchCooldownOptions {
  every: number;
  durationMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

function formatCooldownRemaining(ms: number) {
  const totalSeconds = Math.max(1, Math.ceil(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes} 分 ${seconds} 秒` : `${seconds} 秒`;
}

type Analyze = (job: Job, config: Config) => Promise<Partial<Job>>;
type Coverage = NonNullable<ScreenReport['coverage']>;
type Quota = Coverage[number];
type Candidate = { url: string; title?: string; keywords: Set<string> };
type Placement = { quota: Quota; index: number; candidate: Candidate };

function findPlacement(candidate: Candidate, quotas: Quota[], assigned: Map<Quota, Candidate[]>, visited = new Set<Quota>()): Placement[] | undefined {
  const eligible = quotas.filter(quota => candidate.keywords.has(quota.keyword) && !visited.has(quota));
  for (const quota of eligible) {
    const index = assigned.get(quota)!.length;
    if (index < quota.limit) return [{ quota, index, candidate }];
  }
  // A JD found under several keywords can move to another quota without re-reading it.
  for (const quota of eligible) {
    if (visited.has(quota)) continue;
    visited.add(quota);
    const occupants = assigned.get(quota)!;
    for (const [index, occupant] of occupants.entries()) {
      const moves = findPlacement(occupant, quotas, assigned, visited);
      if (moves) return [...moves, { quota, index, candidate }];
    }
  }
  return undefined;
}
export class AutoApply {
  running = false;
  done: Promise<void> = Promise.resolve();
  private stopped = true;
  private report: ScreenReport | null;
  progress = { phase: 'idle', scanned: 0, skipped: 0, greeted: 0, message: '尚未启动一键投递' };
  constructor(readonly store: Store, readonly adapter: Adapter, readonly runner: Runner, readonly settings: () => Config,
    readonly exclusive: <T>(fn: () => Promise<T>) => Promise<T>,
    private readonly paceRead?: PaceOperation,
    private readonly batchCooldown: BatchCooldownOptions = { every: BATCH_PAUSE_EVERY }) { this.report = store.screenReport(); }
  status() {
    if (!this.running && this.progress.phase === 'monitoring' && !this.runner.monitoring) { this.progress.phase = 'paused'; this.progress.message = '回复监听已停止，请查看操作记录后重新开启'; }
    const report = this.report ? (() => {
      const candidateSet = new Set(this.candidateIds());
      return { ...this.report, excluded: this.report.excluded.filter(entry => !candidateSet.has(entry.jobId)) };
    })() : null;
    return { running: this.running, ...this.progress, report, restriction: report?.restriction ?? null };
  }
  clearRestriction() {
    if (this.report?.restriction) {
      const { restriction: _removed, ...rest } = this.report;
      this.report = rest;
      this.store.saveScreenReport(this.report);
    }
  }
  syncReportFilters(config = this.settings()) {
    if (!this.report || this.running) return;
    const jobs = this.store.jobs();
    const jobsById = new Map(jobs.map(job => [job.id, job]));
    const submitted = this.store.submittedIds(jobs);
    const candidateSet = new Set(this.candidateIds());
    const reviewed = new Set(this.report.reviewedJobIds ?? []);
    const excluded: ScreenReport['excluded'] = [];
    const seen = new Set<string>();
    const runtimeRules = new Set(['已打招呼', '已在队列或已处理', '岗位信息不完整', '重复联系人']);
    for (const entry of this.report.excluded) {
      if (candidateSet.has(entry.jobId) || seen.has(entry.jobId)) continue;
      const job = jobsById.get(entry.jobId);
      if (!job) continue;
      if (!reviewed.has(entry.jobId) || entry.issues.some(issue => runtimeRules.has(issue.rule))) {
        excluded.push(entry);
        seen.add(entry.jobId);
        continue;
      }
      if (!submitted.has(job.id) && ['draft', 'filtered'].includes(job.state)) {
        const issues = filterDecisions(job, config).filter(issue => job.description || issue.rule !== '未命中目标关键词');
        if (issues.length) {
          excluded.push({ jobId: job.id, issues });
          seen.add(job.id);
        }
      }
    }
    for (const jobId of reviewed) {
      if (candidateSet.has(jobId) || submitted.has(jobId) || seen.has(jobId)) continue;
      const job = jobsById.get(jobId);
      if (!job || !['draft', 'filtered'].includes(job.state)) continue;
      const issues = filterDecisions(job, config).filter(issue => job.description || issue.rule !== '未命中目标关键词');
      if (issues.length) {
        excluded.push({ jobId: job.id, issues });
        seen.add(job.id);
      }
    }
    this.report = { ...this.report, excluded };
    this.store.saveScreenReport(this.report);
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
    const keywords = searchKeywords(config);
    const districts = config.districts.length ? [...new Set(config.districts.map(districtName))] : [''];
    const baseLimit = Math.floor(config.autoScanLimit / keywords.length), remainder = config.autoScanLimit % keywords.length;
    const coverage = keywords.flatMap((keyword, index) => districts.map(district => ({
      keyword, district, limit: baseLimit + Number(index < remainder), scanned: 0,
    })));
    this.report = { startedAt: new Date().toISOString(), reviewedJobIds: [], excluded: [], coverage };
    this.store.saveScreenReport(this.report);
    this.runner.pause();
    this.stopped = false; this.running = true;
    this.progress = { phase: 'searching', scanned: 0, skipped: 0, greeted: 0, message: '正在按城市和关键词搜索岗位' };
    const limitLabel = config.districts.length ? `每区县上限 ${config.autoScanLimit}，共 ${districts.length} 个区县` : `最多扫描 ${config.autoScanLimit} 个岗位`;
    this.store.event(null, 'auto_started', `搜索筛选：${limitLabel}`);
    this.done = this.run(config, coverage, analyze); return this.done;
  }
  private batchPauseDurationMs() {
    return this.batchCooldown.durationMs ?? Math.round(this.settings().batchPauseMinutes * 60_000);
  }
  private async pauseForCooldown(processed: number, durationMs: number) {
    const { sleep = (ms: number) => sleepMs(ms) } = this.batchCooldown;
    const minutes = Math.round((durationMs / 60_000) * 10) / 10;
    const durationLabel = minutes >= 1 ? `${minutes} 分钟` : formatCooldownRemaining(durationMs);
    this.store.event(null, 'auto_cooldown', `已连续处理 ${processed} 个岗位，暂停 ${durationLabel}以降低访问频率`);
    let remaining = durationMs;
    const deadline = Date.now() + durationMs;
    const useClock = !this.batchCooldown.sleep;
    while (remaining > 0) {
      this.checkpoint();
      this.progress.phase = 'cooling';
      this.progress.message = `已处理 ${processed} 个岗位，冷却暂停中（剩余 ${formatCooldownRemaining(remaining)}）`;
      const step = Math.min(remaining, 250);
      await sleep(step);
      remaining = useClock ? deadline - Date.now() : remaining - step;
    }
    this.checkpoint();
  }
  private async *readJobs(config: Config, coverage: Coverage, autoContact: boolean) {
    const savedJobs = this.store.jobs();
    const jobsByUrl = new Map(savedJobs.map(job => [job.url, job]));
    const submitted = this.store.submittedIds(savedJobs);
    const matches = new Map<string, Candidate>();
    for (const keyword of searchKeywords(config)) {
      if (!coverage.some(quota => quota.keyword === keyword && quota.limit > 0)) continue;
      this.checkpoint();
      this.progress.phase = 'searching'; this.progress.message = `正在搜索：${keyword}`;
      // Locations may only be visible on detail pages. Keep the available search results
      // so enough candidates remain after district filtering and cross-keyword deduplication.
      const candidates = await this.exclusive(() => this.adapter.discover!({ ...config, keywords: [keyword] }, this.checkpoint, Infinity));
      for (const candidate of candidates) {
        const url = jobUrl(candidate.url);
        const existing = matches.get(url);
        if (existing) existing.keywords.add(keyword);
        else matches.set(url, { ...candidate, url, keywords: new Set([keyword]) });
      }
    }
    const assigned = new Map<Quota, Candidate[]>(coverage.map(quota => [quota, []]));
    const districts = [...new Set(coverage.map(quota => quota.district))];
    const positions = (candidate: Candidate, address: Pick<Job, 'location' | 'workAddress'>) => {
      const district = districts.find(name => !name || matchesDistrict(address, name));
      const moves = district === undefined ? undefined : findPlacement(candidate, coverage.filter(quota => quota.district === district), assigned);
      return { district, moves };
    };
    let processed = 0;
    for (const candidate of matches.values()) {
      this.checkpoint();
      if (coverage.every(quota => quota.scanned >= quota.limit)) break;
      const { url } = candidate;
      let job = jobsByUrl.get(url);
      if (job && submitted.has(job.id)) {
        this.recordExclusion(job.id, [{ rule: '已打招呼', detail: '该岗位已联系，已从机会清单去重' }]);
        continue;
      }
      if (job && job.state !== 'draft' && (autoContact || job.state !== 'filtered')) {
        this.recordExclusion(job.id, [{ rule: '已在队列或已处理', detail: '岗位已有处理记录，本次跳过' }]);
        continue;
      }
      const cooldownMs = this.batchPauseDurationMs();
      if (processed > 0 && this.batchCooldown.every > 0 && cooldownMs > 0 && processed % this.batchCooldown.every === 0) {
        await this.pauseForCooldown(processed, cooldownMs);
      }
      this.progress.phase = 'reading'; this.progress.message = `核对岗位：${job?.title || candidate.title || url}`;
      await this.paceRead?.(this.checkpoint);
      let placement: ReturnType<typeof positions> | undefined;
      const details = await this.exclusive(() => this.adapter.inspect(url, address => {
        placement = positions(candidate, address);
        return !!placement.moves;
      }));
      processed++;
      this.checkpoint();
      const { district, moves } = placement ?? positions(candidate, { location: details.location || '', workAddress: details.workAddress });
      if (district !== undefined && !moves) continue;
      job ??= this.store.add({ url, title: candidate.title });
      // A page cannot overwrite local action/state fields.
      job = this.store.update(job.id, { title: details.title || '', company: details.company || '', recruiter: details.recruiter || '', recruiterActivity: details.recruiterActivity || '', salary: details.salary || '', location: details.location || '', workAddress: details.workAddress || '', description: details.description ?? job.description });
      if (!moves) {
        const issues = filterDecisions(job, config).filter(issue => job.description || issue.rule !== '未命中目标关键词');
        this.skip(job, issues);
        continue;
      }
      for (const move of moves) {
        const occupants = assigned.get(move.quota)!;
        occupants[move.index] = move.candidate;
        move.quota.scanned = occupants.length;
      }
      this.progress.scanned++;
      yield job;
    }
  }
  private async run(config: Config, coverage: Coverage, analyze?: Analyze) {
    let qualified = 0;
    try {
      for await (let job of this.readJobs(config, coverage, !!analyze)) {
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
        if (this.progress.greeted >= config.batchLimit) break;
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
      if (error instanceof PlatformRestrictionError && this.report) this.report.restriction = error.restriction;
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
