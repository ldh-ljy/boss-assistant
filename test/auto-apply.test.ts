import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.js';
import { Runner } from '../src/runner.js';
import { AutoApply, BATCH_PAUSE_EVERY, BATCH_PAUSE_MS } from '../src/auto-apply.js';
import { activityIssue, filterIssues } from '../src/filters.js';
import { searchUrls } from '../src/search.js';
import { configSchema, UncertainError, type Adapter, type Job } from '../src/types.js';

function fixture() {
  const store = new Store(':memory:');
  store.saveConfig({ profile: 'Python 项目经历', profileConfirmed: true, keywords: ['Python'], batchLimit: 1, autoScanLimit: 10 });
  const calls = { greeted: [] as string[], analyzed: [] as string[] };
  const detail = (key: string): Partial<Job> => ({ title: 'Python 工程师', company: `公司-${key}`, recruiter: '王女士', salary: '20-28K', description: `Python 开发 ${['短期', '外派', '驻场'][Number(key)] || '长期正式岗位'}` });
  const adapter: Adapter = {
    async discover() { return ['0', '1', '2', '3', '4'].map(key => ({ url: `https://www.zhipin.com/job_detail/${key}.html` })); },
    async inspect(url) { return detail(url!.match(/\/(\w+)\.html/)![1]); },
    async collect() { return []; }, async messages() { return []; }, async sendResume() { throw new Error('unexpected attachment'); },
    async greet(job, _config, checkpoint) { checkpoint(); calls.greeted.push(job.url); return { chatUrl: 'https://www.zhipin.com/web/geek/chat', evidence: '已核实' }; },
  };
  const runner = new Runner(store, adapter, () => store.config(), fn => fn());
  const auto = new AutoApply(store, adapter, runner, () => store.config(), fn => fn());
  const analyze = async (job: Job) => { calls.analyzed.push(job.url); return { greeting: '您好' }; };
  return { store, adapter, runner, auto, calls, analyze, close() { auto.stop(); store.close(); } };
}

test('recruiter activity filters known stale roles and keeps unknown or recent activity', async () => {
  for (const status of ['7天前活跃', '一周前在线', '两个月前活跃', '7天以上未活跃', '长期未登录']) assert.match(activityIssue(status, 7), /不活跃/);
  for (const status of ['6天前活跃', '刚刚活跃', '本周活跃', '在线', '招聘者姓名', '']) assert.equal(activityIssue(status, 7), '');
  assert.equal(activityIssue('一个月前活跃', 0), '');
  const f = fixture();
  try {
    const inspect = f.adapter.inspect;
    f.adapter.inspect = async url => ({ ...await inspect(url), recruiterActivity: url?.endsWith('/3.html') ? '一周前活跃' : '今日活跃' });
    await f.auto.start(f.analyze);
    const inactive = f.store.jobs().find(job => job.url.endsWith('/3.html'))!;
    assert.equal(inactive.state, 'filtered');
    assert.match(inactive.note, /近期不活跃/);
    f.store.resetDraft(inactive.id);
    assert.throws(() => f.runner.queue([inactive.id]), /近期不活跃/);
    assert.deepEqual(f.calls.greeted, ['https://www.zhipin.com/job_detail/4.html']);
  } finally { f.close(); }
});

test('each screening reports only the exclusions from that run and keeps every matching rule', async () => {
  const f = fixture();
  try {
    f.store.saveConfig({ ...f.store.config(), districts: ['余杭区'] });
    const inspect = f.adapter.inspect;
    f.adapter.inspect = async url => ({ ...await inspect(url), location: '杭州', workAddress: '杭州滨江区', salary: '25-35K' });
    await f.auto.screen();
    const report = f.store.screenReport()!;
    assert.equal(report.excluded.length, 5);
    assert.deepEqual(report.excluded[0].issues.map(issue => issue.rule), ['JD 排除词', '区县不匹配', '超过薪资上限']);
    assert.equal(f.auto.status().skipped, report.excluded.length);
    f.adapter.discover = async () => [{ url: 'https://www.zhipin.com/job_detail/4.html' }];
    await f.auto.screen();
    assert.equal(f.auto.status().report?.excluded.length, 1);
    assert.equal(f.store.get(f.auto.status().report!.excluded[0].jobId).url, 'https://www.zhipin.com/job_detail/4.html');
    assert.deepEqual(f.calls.greeted, []);
  } finally { f.close(); }
});

test('starting a new search clears the earlier candidate list before the browser returns results', async () => {
  const f = fixture();
  try {
    await f.auto.screen();
    assert.equal(f.auto.candidateIds().length, 2);
    const url = 'https://www.zhipin.com/job_detail/4.html';
    let release!: () => void;
    f.adapter.discover = async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return [{ url }];
    };
    const scan = f.auto.screen();
    assert.deepEqual(f.auto.candidateIds(), []);
    assert.deepEqual(f.store.screenReport()?.reviewedJobIds, []);
    release(); await scan;
    const reloaded = new AutoApply(f.store, f.adapter, f.runner, () => f.store.config(), fn => fn());
    assert.deepEqual(reloaded.candidateIds().map(id => f.store.get(id).url), [url]);
    assert.ok(f.store.jobs().some(job => job.url.endsWith('/3.html')));
  } finally { f.close(); }
});

test('screening deduplicates confirmed submissions even when a URL has new tracking parameters', async () => {
  const f = fixture();
  try {
    await f.auto.start(f.analyze);
    const contacted = f.store.jobs().find(job => job.state === 'waiting_reply')!;
    f.store.reconcile(contacted.id, 'closed', '结束沟通');
    assert.ok(f.store.submittedIds().has(contacted.id));
    const duplicateUrl = contacted.url + '?from=another-search#detail';
    assert.equal(f.store.add({ url: duplicateUrl }).id, contacted.id);
    f.adapter.discover = async () => [{ url: duplicateUrl }, { url: contacted.url }];
    f.adapter.inspect = async () => { throw new Error('已打招呼岗位不应重新读取详情'); };
    await f.auto.screen();
    assert.deepEqual(f.auto.status().report?.excluded.map(row => [row.jobId, row.issues[0].rule]), [[contacted.id, '已打招呼']]);
    assert.equal(f.auto.status().scanned, 0);
    assert.equal(f.calls.greeted.length, 1);
  } finally { f.close(); }
});

test('JD screening splits the limit per keyword and independently fills each district', async () => {
  const f = fixture();
  try {
    f.store.saveConfig({ ...f.store.config(), keywords: ['Python', 'SQL', 'Python'], districts: ['余杭区', '西湖区', '余杭'], autoScanLimit: 5 });
    const queried: string[] = [], descriptionsRead: string[] = [];
    const python = ['other', 'y1', 'y2', 'y3', 'y4', 'y5', 'y6', 'w1', 'w2', 'w3', 'w4', 'w5', 'w6'];
    const sql = ['y1', 'y4', 'w1', 'w4'];
    f.adapter.discover = async config => {
      assert.equal(config.keywords.length, 1);
      queried.push(config.keywords[0]);
      return (config.keywords[0] === 'Python' ? python : sql).map(key => ({ url: `https://www.zhipin.com/job_detail/${key}.html` }));
    };
    f.adapter.inspect = async (url, readDescription) => {
      const key = url!.match(/\/(\w+)\.html/)![1];
      const district = key.startsWith('y') ? '余杭区' : key.startsWith('w') ? '西湖区' : '滨江区';
      const location = { location: `杭州·${district}` };
      const read = readDescription?.(location);
      if (read) descriptionsRead.push(key);
      return { ...location, title: 'Python / SQL 工程师', company: `公司-${key}`, recruiter: 'HR', salary: '20K',
        description: read ? (key === 'y2' ? 'Python 教程，短期岗位' : 'Python / SQL 长期岗位') : undefined };
    };
    await f.auto.screen();
    assert.deepEqual(queried, ['Python', 'SQL']);
    assert.deepEqual(descriptionsRead, ['y1', 'y2', 'y3', 'y4', 'y5', 'w1', 'w2', 'w3', 'w4', 'w5'],
      'shared results fill the SQL quota while the remaining Python results fill its quota');
    assert.equal(f.auto.status().scanned, 10);
    assert.deepEqual(f.store.screenReport()?.coverage, [
      { keyword: 'Python', district: '余杭区', limit: 3, scanned: 3 },
      { keyword: 'Python', district: '西湖区', limit: 3, scanned: 3 },
      { keyword: 'SQL', district: '余杭区', limit: 2, scanned: 2 },
      { keyword: 'SQL', district: '西湖区', limit: 2, scanned: 2 },
    ]);
    assert.equal(f.auto.candidateIds().length, 9, 'JD exclusions still count against the reading quota');
    assert.deepEqual(f.auto.status().report?.excluded.map(row => row.issues[0].rule), ['区县不匹配', 'JD 排除词']);
    assert.deepEqual(f.calls.greeted, []);
  } finally { f.close(); }
});

test('JD rules default to all three requested words and also protect manual queues', () => {
  const f = fixture();
  try {
    for (const word of ['短期', '外派', '驻 场', '非驻场']) {
      const job = f.store.add({ url: `https://www.zhipin.com/job_detail/j${f.store.jobs().length}.html`, title: 'Python', company: '公司', recruiter: 'HR', description: `正式岗位，${word}` });
      assert.match(filterIssues(job, f.store.config()).join(''), /JD 命中排除词/);
      assert.throws(() => f.runner.queue([job.id]), /JD 命中排除词/);
    }
    assert.deepEqual(configSchema.parse({}).jdExcludes, ['短期', '外派', '驻场']);
  } finally { f.close(); }
});

test('automatic apply filters before AI and greeting, respects cap, and leaves unrelated queued jobs alone', async () => {
  const f = fixture();
  try {
    const unrelated = f.store.add({ url: 'https://www.zhipin.com/job_detail/unrelated.html', state: 'queued', title: 'Python', company: '其他公司', recruiter: 'HR', description: 'Python' });
    await f.auto.start(f.analyze);
    assert.deepEqual(f.calls.greeted, ['https://www.zhipin.com/job_detail/3.html']);
    assert.deepEqual(f.calls.analyzed, [], 'platform greetings do not call AI');
    assert.equal(f.store.jobs().filter(job => job.state === 'filtered').length, 3);
    assert.equal(f.store.get(unrelated.id).state, 'queued');
    assert.equal(f.auto.progress.greeted, 1); assert.equal(f.auto.progress.scanned, 4);
    assert.equal(f.runner.monitoring, true);
    await f.auto.start(f.analyze);
    assert.equal(f.calls.greeted.length, 2, 'the second run only contacts the next fresh job');
    assert.equal(new Set(f.calls.greeted).size, 2);
    const filtered = f.store.jobs().find(job => job.state === 'filtered')!;
    f.store.resetDraft(filtered.id); assert.equal(f.store.get(filtered.id).state, 'draft');
  } finally { f.close(); }
});

test('pause during discovery prevents all later contact and uncertainty stops the automatic loop', async () => {
  const f = fixture();
  try {
    let release!: () => void;
    f.adapter.discover = async () => { await new Promise<void>(done => release = done); return [{ url: 'https://www.zhipin.com/job_detail/3.html' }]; };
    const done = f.auto.start(f.analyze); f.auto.stop(); release(); await done;
    assert.equal(f.calls.greeted.length, 0); assert.equal(f.auto.progress.phase, 'paused');
    f.adapter.discover = async () => [{ url: 'https://www.zhipin.com/job_detail/3.html' }, { url: 'https://www.zhipin.com/job_detail/4.html' }];
    f.adapter.greet = async () => { throw new UncertainError('点击后失联'); };
    await f.auto.start(f.analyze);
    assert.equal(f.store.jobs().filter(job => job.state === 'uncertain').length, 1);
    assert.equal(f.auto.progress.phase, 'error'); assert.equal(f.runner.monitoring, false);
    assert.equal(f.store.jobs().length, 1, 'later candidates are not sent after uncertainty');
  } finally { f.close(); }
});

test('automatic search encodes cities and keywords, rejects unknown cities before sending', () => {
  const urls = searchUrls(configSchema.parse({ keywords: ['C++', 'Python'], cities: ['上海', '杭州'] }));
  assert.equal(urls.length, 4);
  assert.equal(new URL(urls[0]).searchParams.get('query'), 'C++');
  assert.equal(new URL(urls[0]).searchParams.get('city'), '101020100');
  assert.equal(new URL(urls[2]).searchParams.get('city'), '101210100');
  assert.throws(() => searchUrls(configSchema.parse({ keywords: ['Python'], cities: ['不存在的城市'] })), /无法识别/);
  assert.throws(() => searchUrls(configSchema.parse({})), /关键词/);
});

test('automatic progress does not claim listening after the listener stops', async () => {
  const f = fixture();
  try {
    await f.auto.start(f.analyze); f.runner.pause();
    assert.equal(f.auto.status().phase, 'paused');
    assert.match(f.auto.status().message, /监听已停止/);
  } finally { f.close(); }
});

test('screening pauses configured minutes (default 2) after every 100 processed jobs and stops immediately when paused during cooldown', async () => {
  const store = new Store(':memory:');
  store.saveConfig({ keywords: ['Python'], autoScanLimit: 250, jdExcludes: [] });
  const inspected: string[] = [];
  const adapter: Adapter = {
    async discover() { return Array.from({ length: 205 }, (_, i) => ({ url: `https://www.zhipin.com/job_detail/job-${i + 1}.html` })); },
    async inspect(url) {
      inspected.push(url!);
      return { title: 'Python 工程师', company: `公司-${inspected.length}`, recruiter: '王女士', salary: '20-25K', description: 'Python 长期岗位' };
    },
    async collect() { return []; }, async messages() { return []; },
    async sendResume() { throw new Error('unexpected'); },
    async greet() { throw new Error('unexpected'); },
  };
  const runner = new Runner(store, adapter, () => store.config(), fn => fn());
  const phases: string[] = [];
  let sleptMs = 0;
  let cooldownPauses = 0;
  let lastInspectedAtSleep = -1;
  const auto = new AutoApply(store, adapter, runner, () => store.config(), fn => fn(), undefined, {
    every: BATCH_PAUSE_EVERY,
    async sleep(ms) {
      if (lastInspectedAtSleep !== inspected.length) {
        cooldownPauses++;
        lastInspectedAtSleep = inspected.length;
        phases.push(auto.status().phase);
      }
      sleptMs += ms;
    },
  });
  try {
    assert.equal(BATCH_PAUSE_EVERY, 100);
    assert.equal(BATCH_PAUSE_MS, 2 * 60_000);
    assert.equal(store.config().batchPauseMinutes, 2);
    await auto.screen();
    assert.equal(inspected.length, 205);
    assert.equal(cooldownPauses, 2, 'pauses after job 100 and job 200, not after 205');
    assert.equal(sleptMs, 2 * BATCH_PAUSE_MS);
    assert.deepEqual(phases, ['cooling', 'cooling']);
    assert.equal((store.db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind='auto_cooldown'").get() as { n: number }).n, 2);

    // Changing batchPauseMinutes in settings takes effect on the next run (including 0 to disable).
    store.saveConfig({ ...store.config(), batchPauseMinutes: 3.5 });
    inspected.length = 0;
    sleptMs = 0;
    cooldownPauses = 0;
    lastInspectedAtSleep = -1;
    await auto.screen();
    assert.equal(cooldownPauses, 2);
    assert.equal(sleptMs, 2 * 3.5 * 60_000);

    store.saveConfig({ ...store.config(), batchPauseMinutes: 0 });
    inspected.length = 0;
    sleptMs = 0;
    cooldownPauses = 0;
    lastInspectedAtSleep = -1;
    await auto.screen();
    assert.equal(inspected.length, 205);
    assert.equal(cooldownPauses, 0);
    assert.equal(sleptMs, 0);

    // Stopping during cooldown terminates immediately before inspecting job 101.
    const store2 = new Store(':memory:');
    store2.saveConfig({ keywords: ['Python'], autoScanLimit: 150, jdExcludes: [] });
    let inspected2 = 0;
    const adapter2: Adapter = {
      ...adapter,
      async discover() { return Array.from({ length: 120 }, (_, i) => ({ url: `https://www.zhipin.com/job_detail/p-${i + 1}.html` })); },
      async inspect() {
        inspected2++;
        return { title: 'Python 工程师', company: `公司-${inspected2}`, recruiter: '李女士', salary: '20-25K', description: 'Python 长期岗位' };
      },
    };
    const runner2 = new Runner(store2, adapter2, () => store2.config(), fn => fn());
    const auto2 = new AutoApply(store2, adapter2, runner2, () => store2.config(), fn => fn(), undefined, {
      every: BATCH_PAUSE_EVERY,
      async sleep() { auto2.stop(); },
    });
    try {
      await auto2.screen();
      assert.equal(inspected2, 100);
      assert.equal(auto2.status().phase, 'paused');
    } finally { auto2.stop(); store2.close(); }
  } finally { auto.stop(); store.close(); }
});
