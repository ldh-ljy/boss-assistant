import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { Runner } from '../src/runner.js';
import { classifyReply, configSchema, jobUrl, ReviewError, UncertainError, type Adapter, type Incoming } from '../src/types.js';
import { AiService } from '../src/ai.js';
import { filterIssues } from '../src/filters.js';
import { createServer } from 'node:http';
import { acquireInstanceLock } from '../src/instance-lock.js';
import { removeTestDir } from './helpers.js';

function fixture() {
  const store = new Store(':memory:');
  store.saveConfig({ profile: '真实个人经历', profileConfirmed: true, resumeName: '简历.pdf' });
  const job = store.add({ url: 'https://www.zhipin.com/job_detail/test.html', title: '工程师', company: '测试公司', recruiter: '张女士', description: 'Python', greeting: '您好', salary: '20-25K' });
  let greetings = 0, resumes = 0;
  let incoming: Incoming[] = [];
  const adapter: Adapter = {
    async inspect() { return {}; }, async collect() { return []; },
    async greet(_job, _config, checkpoint) { checkpoint(); greetings++; return { chatUrl: 'https://www.zhipin.com/web/geek/chat?bossId=test', evidence: '已核实消息' }; },
    async messages() { return incoming; },
    async sendResume(_job, _config, checkpoint) { checkpoint(); resumes++; return '已核实附件'; },
  };
  const runner = new Runner(store, adapter, () => store.config(), fn => fn());
  return { store, job, adapter, runner, setIncoming: (value: Incoming[]) => incoming = value, counts: () => ({ greetings, resumes }) };
}

test('manual batches respect the configured per-run contact cap', async () => {
  const f = fixture();
  try {
    f.store.saveConfig({ ...f.store.config(), batchLimit: 1 });
    const second = f.store.add({ ...f.job, id: 'second', url: 'https://www.zhipin.com/job_detail/second.html', company: '另一公司' });
    f.runner.queue([f.job.id]); f.runner.queue([second.id]);
    await f.runner.start();
    assert.equal(f.counts().greetings, 1);
    assert.equal(f.store.jobs().filter(job => job.state === 'queued').length, 1);
  } finally { f.store.close(); }
});

test('city suffixes and whitespace do not falsely reject matching roles', () => {
  const f = fixture();
  try {
    const config = configSchema.parse({ cities: ['杭州市'], keywords: ['agent开发'] });
    assert.deepEqual(filterIssues({ ...f.job, title: 'Agent 开发', location: '杭州·滨江区' }, config), []);
  } finally { f.store.close(); }
});

test('district filtering uses the actual job address and excludes city-only or similarly named streets', () => {
  const f = fixture();
  try {
    const config = configSchema.parse({ cities: ['杭州'], districts: ['余杭'] });
    const job = { ...f.job, location: '杭州' };
    for (const workAddress of ['杭州余杭区文一西路', '浙江省杭州市余杭区·未来科技城', '余杭区五常街道']) {
      assert.deepEqual(filterIssues({ ...job, workAddress }, config), []);
    }
    for (const workAddress of ['', '杭州西湖区余杭塘路', '杭州滨江区余杭区商会']) {
      assert.match(filterIssues({ ...job, workAddress }, config).join(' '), /工作地址未匹配余杭区|工作地址未匹配 余杭区/);
    }
    assert.deepEqual(filterIssues({ ...job, location: '杭州·余杭区' }, config), []);
    assert.deepEqual(filterIssues(job, configSchema.parse({ cities: ['杭州'] })), []);
  } finally { f.store.close(); }
});

test('monthly salary must be fully inside the configured range, including the endpoints', () => {
  const f = fixture();
  try {
    const config = configSchema.parse({ minSalaryK: 18, maxSalaryK: 30 });
    for (const salary of ['25-35K·14薪', '32K', '2.5-3.2万元/月', '３０－３１Ｋ']) {
      assert.match(filterIssues({ ...f.job, salary }, config).join(' '), /超过要求的 30K/);
    }
    for (const salary of ['18-30K·14薪', '30K', '18K', '2.5-3万/月', '18000-30000元/月']) {
      assert.deepEqual(filterIssues({ ...f.job, salary }, config), []);
    }
    assert.match(filterIssues({ ...f.job, salary: '15-25K' }, config).join(' '), /低于要求的 18K/);
    for (const salary of ['面议', '500-800元/天', '30K起', '25-18K']) {
      assert.match(filterIssues({ ...f.job, salary }, config).join(' '), /无法核实/);
    }
    assert.deepEqual(filterIssues({ ...f.job, salary: '面议' }, { ...config, minSalaryK: 0, maxSalaryK: 0 }), []);
    assert.throws(() => f.store.saveConfig({ ...config, minSalaryK: 31 }), /下限不能高于上限/);
  } finally { f.store.close(); }
});

test('new exclusion settings block attachment even after an explicit HR request', async () => {
  const f = fixture();
  try {
    f.runner.queue([f.job.id]); await f.runner.start();
    f.setIncoming([{ text: '请发简历', fingerprint: 'request' }]); await f.runner.checkReplies();
    f.store.saveConfig({ ...f.store.config(), jdExcludes: ['Python'] });
    await f.runner.sendResume(f.job.id);
    assert.equal(f.counts().resumes, 0);
    assert.equal(f.store.get(f.job.id).state, 'review');
  } finally { f.store.close(); }
});

test('a missing or changed attachment can be configured and rechecked without a new HR message', async () => {
  const f = fixture();
  try {
    f.store.saveConfig({ ...f.store.config(), resumeName: '' });
    f.runner.queue([f.job.id]); await f.runner.start();
    f.setIncoming([{ text: '请发简历', fingerprint: 'request' }]); await f.runner.checkReplies();
    await assert.rejects(f.runner.sendResume(f.job.id), /完整文件名/);
    assert.equal(f.store.get(f.job.id).state, 'resume_ready');
    f.store.saveConfig({ ...f.store.config(), resumeName: '新简历.pdf' });
    await assert.rejects(f.runner.sendResume(f.job.id), /检查回复/);
    await f.runner.checkReplies(); await f.runner.sendResume(f.job.id);
    assert.equal(f.store.get(f.job.id).state, 'resume_sent');
    assert.equal(f.counts().resumes, 1);
  } finally { f.store.close(); }
});
test('reply intent is conservative about negatives, past sends and delayed requests', () => {
  for (const value of ['您好，请发一份附件简历，谢谢。', '麻烦发一下简历', '你好，发份简历看看', '简历发我一下']) assert.equal(classifyReply(value), 'resume', value);
  for (const value of ['不用发简历', '先不要发简历', '简历发了吗？', '有简历吗？', '等通知再发简历', '请稍后发简历', '可以什么时候到岗', '我已经收到你的简历']) assert.equal(classifyReply(value), 'question', value);
  assert.equal(classifyReply('岗位招满了'), 'closed');
});
test('job URL validation normalizes queries and rejects external and deceptive domains', () => {
  assert.equal(jobUrl('https://www.zhipin.com/job_detail/abc-123.html?x=y'), 'https://www.zhipin.com/job_detail/abc-123.html');
  for (const url of ['http://www.zhipin.com/job_detail/abc.html', 'https://www.zhipin.com.evil.test/job_detail/abc.html', 'file:///tmp/test', 'https://example.com/']) assert.throws(() => jobUrl(url));
});
test('greeting and attachment are separate; only a new explicit request enables attachment', async () => {
  const f = fixture();
  try {
    f.runner.queue([f.job.id]); await f.runner.start();
    assert.equal(f.store.get(f.job.id).state, 'waiting_reply');
    await assert.rejects(f.runner.sendResume(f.job.id));
    assert.deepEqual(f.counts(), { greetings: 1, resumes: 0 });
    f.setIncoming([{ fingerprint: 'a', text: '最快什么时候到岗？' }]);
    await f.runner.checkReplies(); assert.equal(f.store.get(f.job.id).state, 'reply_review');
    f.setIncoming([{ fingerprint: 'a', text: '最快什么时候到岗？' }, { fingerprint: 'b', text: '请发一份简历' }]);
    await f.runner.checkReplies(); assert.equal(f.store.get(f.job.id).state, 'resume_ready');
    await f.runner.sendResume(f.job.id);
    assert.equal(f.store.get(f.job.id).state, 'resume_sent');
    await assert.rejects(f.runner.sendResume(f.job.id));
    assert.deepEqual(f.counts(), { greetings: 1, resumes: 1 });
  } finally { f.runner.pause(); f.store.close(); }
});
test('new refusal arriving before send cancels attachment', async () => {
  const f = fixture();
  try {
    f.runner.queue([f.job.id]); await f.runner.start();
    f.setIncoming([{ fingerprint: 'a', text: '请发简历' }]); await f.runner.checkReplies();
    f.setIncoming([{ fingerprint: 'b', text: '先不要发简历' }]); await f.runner.sendResume(f.job.id);
    assert.equal(f.counts().resumes, 0); assert.equal(f.store.get(f.job.id).state, 'review');
  } finally { f.store.close(); }
});
test('uncertain external send is never retried; restart retains uncertainty', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'boss-recovery-'));
  try {
    let store = new Store(join(dir, 'test.sqlite'));
    const job = store.add({ url: 'https://www.zhipin.com/job_detail/a.html' });
    store.beginAction(job.id, 'greet', { state: 'greeting' }); store.close();
    store = new Store(join(dir, 'test.sqlite'));
    assert.equal(store.get(job.id).state, 'uncertain');
    assert.throws(() => store.beginAction(job.id, 'greet', { state: 'greeting' }), /重复/);
    assert.throws(() => store.reconcile(job.id, 'waiting_reply', ''), /填写/);
    store.reconcile(job.id, 'waiting_reply', '聊天记录显示已发送');
    assert.equal(store.get(job.id).state, 'waiting_reply'); store.close();
  } finally { removeTestDir(dir); }
});
test('errors after side effect pause the queue and preserve remaining jobs', async () => {
  const f = fixture();
  try {
    const next = f.store.add({ ...f.job, id: 'next', url: 'https://www.zhipin.com/job_detail/next.html', recruiter: '李女士' });
    f.adapter.greet = async () => { throw new UncertainError('发送后网络中断'); };
    f.runner.queue([f.job.id, next.id]); await f.runner.start();
    const states = f.store.jobs().map(j => j.state);
    assert.ok(states.includes('uncertain')); assert.ok(states.includes('queued')); assert.equal(f.runner.stopped, true);
  } finally { f.store.close(); }
});
test('same recipient is rejected within a batch; exclusion rules are checked before mutation', () => {
  const f = fixture();
  try {
    const other = f.store.add({ ...f.job, id: 'other', url: 'https://www.zhipin.com/job_detail/other.html' });
    let duplicateError: unknown;
    try { f.runner.queue([f.job.id, other.id]); } catch (error) { duplicateError = error; }
    assert.ok(duplicateError instanceof Error);
    assert.match(duplicateError.message, /招聘者/);
    assert.deepEqual((duplicateError as { code?: string; groups?: unknown }).code, 'duplicate_recipient');
    assert.deepEqual((duplicateError as { groups?: unknown }).groups, [{ company: f.job.company, recruiter: f.job.recruiter, jobIds: [f.job.id, other.id] }]);
    assert.ok(f.store.jobs().every(j => j.state === 'draft'));
    f.store.saveConfig({ ...f.store.config(), excludes: ['测试公司'] });
    assert.throws(() => f.runner.queue([f.job.id]), /排除/);
  } finally { f.store.close(); }
});
test('AI-off fallback uses confirmed profile and supplied template without a network call', async () => {
  const f = fixture();
  try {
    const ai = new AiService(); const result = await ai.analyze(f.job, f.store.config());
    assert.equal(result.score, null); assert.equal(result.greeting, f.store.config().defaultGreeting);
    await assert.rejects(ai.analyze(f.job, configSchema.parse({})), /确认/);
  } finally { f.store.close(); }
});
test('a preflight failure does not claim success or continue the queue', async () => {
  const f = fixture();
  try {
    f.adapter.greet = async () => { throw new ReviewError('账号需要重新登录'); };
    f.runner.queue([f.job.id]); await f.runner.start();
    assert.equal(f.store.get(f.job.id).state, 'review'); assert.equal(f.runner.stopped, true);
  } finally { f.store.close(); }
});
test('filters check keyword case, location and the advertised salary floor', () => {
  const f = fixture();
  try {
    const config = configSchema.parse({ keywords: ['python'], cities: ['上海'], minSalaryK: 15 });
    const job = { ...f.job, location: '上海·徐汇区', salary: '15-25K·13薪' };
    assert.deepEqual(filterIssues(job, config), []);
    assert.ok(filterIssues({ ...job, salary: '10-30K' }, config).some(r => r.includes('低于')));
    assert.ok(filterIssues({ ...job, location: '' }, config).some(r => r.includes('地点')));
    assert.ok(filterIssues({ ...job, salary: '面议' }, config).some(r => r.includes('无法核实')));
    assert.ok(filterIssues(job, { ...config, excludes: ['PYTHON'] }).some(r => r.includes('排除')));
  } finally { f.store.close(); }
});
test('only a task known to have no external effect can return to draft', async () => {
  const f = fixture();
  try {
    f.adapter.greet = async () => { throw new ReviewError('未找到按钮'); };
    f.runner.queue([f.job.id]); await f.runner.start();
    f.store.resetDraft(f.job.id); assert.equal(f.store.get(f.job.id).state, 'draft');
    f.adapter.greet = async () => { throw new UncertainError('点击后超时'); };
    f.runner.queue([f.job.id]); await f.runner.start();
    assert.throws(() => f.store.resetDraft(f.job.id));
    assert.equal(f.store.get(f.job.id).state, 'uncertain');
  } finally { f.store.close(); }
});
test('queue execution rechecks settings changed after approval', async () => {
  const f = fixture();
  try {
    f.runner.queue([f.job.id]);
    f.store.saveConfig({ ...f.store.config(), excludes: ['测试公司'] });
    await f.runner.start();
    assert.equal(f.counts().greetings, 0);
    assert.equal(f.store.get(f.job.id).state, 'review');
  } finally { f.store.close(); }
});
test('AI provider adapter sends facts to the configured endpoint and validates structured output', async () => {
  const f = fixture(); let requestedPath = ''; let payload: any;
  const server = createServer(async (req, res) => {
    requestedPath = req.url || '';
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    assert.equal(req.headers.authorization, 'Bearer test-only-secret');
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ score: 75, reasons: ['简历具有相关经历'], gaps: ['经验年限需确认'], greeting: '您好，希望进一步沟通。' }) } }] }));
  });
  server.listen(0, '127.0.0.1'); await new Promise<void>(resolve => server.once('listening', resolve));
  try {
    const port = (server.address() as { port: number }).port;
    const ai = new AiService(); ai.key = 'test-only-secret';
    const config = configSchema.parse({ ...f.store.config(), ai: { enabled: true, baseUrl: `http://127.0.0.1:${port}/v1`, model: 'test-model' } });
    const result = await ai.analyze(f.job, config);
    assert.equal(result.score, 75); assert.equal(requestedPath, '/v1/chat/completions');
    assert.equal(payload.model, 'test-model');
    assert.equal(JSON.parse(payload.messages[1].content).profileFacts, '真实个人经历');
  } finally { f.store.close(); await new Promise<void>(resolve => server.close(() => resolve())); }
});
test('a second service cannot open and recover the same live data directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'boss-instance-'));
  try {
    const release = acquireInstanceLock(dir);
    assert.throws(() => acquireInstanceLock(dir), /已有/);
    release(); const releaseAgain = acquireInstanceLock(dir); releaseAgain();
  } finally { removeTestDir(dir); }
});
