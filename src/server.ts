import express from 'express';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname, join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { Runtime } from './runtime.js';
import { AiService, aiBaseUrl } from './ai.js';
import { jobUrl, bossPageUrl, configSchema, districtsSchema, DuplicateRecipientError, type Config } from './types.js';
import { searchCityCodes } from './search.js';
import { acquireInstanceLock } from './instance-lock.js';
import { filterIssues } from './filters.js';
import { recruitingAgentEndpoint } from './recruiting-email.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
class BusyError extends Error {}
class ConflictError extends Error { readonly code = 'settings_conflict'; }
const configVersion = (config: Config) => createHash('sha256').update(JSON.stringify(config)).digest('hex').slice(0, 16);
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export function createApp(dataDir = resolve(root, 'data')) {
  const runtime = new Runtime(dataDir);
  const realAi = new AiService(), demoAi = new AiService();
  const ai = () => runtime.mode === 'demo' ? demoAi : realAi;
  const token = randomBytes(32).toString('hex');
  const app = express(); let mutating = false;
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    const host = req.headers.host || '';
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) { res.status(403).json({ error: '只允许本机访问' }); return; }
    const origin = req.headers.origin;
    if (req.path.startsWith('/bridge/')) {
      if (origin && !/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) { res.status(403).json({ error: '仅允许配对扩展连接' }); return; }
      if (origin) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin'); }
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Extension-Id');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Cache-Control', 'no-store');
      if (req.method === 'OPTIONS') { res.sendStatus(origin ? 204 : 403); return; }
      next(); return;
    }
    if (origin && origin !== `http://${host}`) { res.status(403).json({ error: '拒绝跨站请求' }); return; }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    next();
  });
  app.use(express.json({ limit: '15mb' }));
  app.post('/bridge/pair', (req, res) => {
    try {
      const input = z.object({ extensionId: z.string().regex(/^[a-p]{32}$/), code: z.string().length(20) }).parse(req.body);
      if (req.headers.origin && req.headers.origin !== `chrome-extension://${input.extensionId}`) throw new Error('扩展来源不匹配');
      res.json(runtime.bridge.pair(input.extensionId, input.code));
    } catch { res.status(403).json({ error: '配对失败，请检查配对码、有效期和扩展来源' }); }
  });
  app.use('/bridge', (req, res, next) => {
    const id = String(req.headers['x-extension-id'] || ''); const authorization = req.headers.authorization || '';
    if (!authorization.startsWith('Bearer ') || !runtime.bridge.authorize(id, authorization.slice(7)) || (req.headers.origin && req.headers.origin !== `chrome-extension://${id}`)) { res.status(403).json({ error: '扩展尚未配对或凭据已失效' }); return; }
    next();
  });
  app.post('/bridge/poll', (req, res) => {
    try { res.json(runtime.bridge.poll(z.string().parse(req.body.url), runtime.mode === 'real' && runtime.transport === 'extension')); }
    catch { res.status(400).json({ error: '请绑定有效的 BOSS 官网标签页' }); }
  });
  app.post('/bridge/progress', (req, res) => {
    try { const value = z.object({ id: z.string(), phase: z.enum(['greet_clicked', 'text_clicked', 'resume_clicked', 'resume_confirmed']) }).parse(req.body); runtime.bridge.progress(value.id, value.phase); res.json({ ok: true }); }
    catch { res.status(409).json({ error: '任务已取消或过期，请停止操作' }); }
  });
  app.post('/bridge/result', (req, res) => {
    const value = z.object({ id: z.string(), result: z.unknown().optional(), error: z.object({ message: z.string().max(1000), uncertain: z.boolean() }).optional() }).safeParse(req.body);
    if (!value.success) { res.status(400).json({ error: '无效扩展结果' }); return; }
    res.json(runtime.bridge.complete(value.data.id, value.data.result, value.data.error));
  });
  app.get('/', (_req, res) => { res.type('html').send(readFileSync(join(root, 'public/index.html'), 'utf8').replace('__SESSION_TOKEN__', token)); });
  app.use(express.static(join(root, 'public'), { index: false }));
  app.use('/api', (req, res, next) => {
    if (req.headers['x-session-token'] !== token) { res.status(403).json({ code: 'session_expired', error: '会话已失效，请刷新本地面板' }); return; }
    next();
  });
  const snapshot = () => {
    const jobs = runtime.store.jobs(), candidateIds = runtime.auto.candidateIds();
    const visible = new Set(candidateIds);
    const config = runtime.settingsStore.config();
    return {
      mode: runtime.mode, account: runtime.account, transport: runtime.transport, extension: runtime.bridge.status(),
      extensionFolder: join(root, 'extension'), switching: runtime.switching, config, configVersion: configVersion(config),
      hasKey: !!ai().key, browser: runtime.browserStatus(), runner: runtime.runner.status(), auto: runtime.auto.status(),
      jobs, candidateIds, submittedIds: [...runtime.store.submittedIds(jobs)], events: runtime.store.events(),
      recruitingEmail: runtime.mode === 'real' ? runtime.recruitingEmail.status(jobs.filter(job => visible.has(job.id))) : null,
    };
  };
  const idle = () => { if (runtime.runner.busy || runtime.runner.running || runtime.auto.running || runtime.switching) throw new BusyError('请先暂停并等待当前操作结束'); };
  function post(path: string, action: (body: any) => Promise<unknown> | unknown, concurrent = false) {
    app.post(`/api${path}`, async (req, res) => {
      const workspace = req.headers['x-workspace'];
      if (workspace && workspace !== `${runtime.mode}:${runtime.account}`) {
        res.status(409).json({ code: 'workspace_changed', error: '工作区已切换，请确认当前账号后再操作' });
        return;
      }
      if (!concurrent && mutating) { res.status(409).json({ error: '另一项操作正在进行，请稍候' }); return; }
      if (!concurrent) mutating = true;
      try { if (runtime.switching && path !== '/pause') throw new BusyError('正在切换浏览器，请稍候'); res.json(await action(req.body ?? {})); }
      catch (error) {
        if (error instanceof ConflictError) { res.status(409).json({ code: error.code, error: error.message }); return; }
        if (error instanceof DuplicateRecipientError) { res.status(400).json({ code: error.code, error: error.message, groups: error.groups }); return; }
        const message = error instanceof z.ZodError ? error.issues.map(i => /[\u4e00-\u9fff]/.test(i.message) ? i.message : `${i.path.join('.')}: ${i.message}`).join('；') : (error as Error).message;
        res.status(error instanceof BusyError && path === '/settings' ? 409 : 400).json({ error: message });
      } finally { if (!concurrent) mutating = false; }
    });
  }
  app.get('/api/state', (_req, res) => res.json(snapshot()));
  app.get('/api/browser/diagnostics', (_req, res) => res.json({ browser: runtime.browserStatus(), events: runtime.mode === 'real' && runtime.transport === 'extension' ? [] : runtime.activeBrowser.diagnostics }));
  post('/extension/code', () => { idle(); return runtime.bridge.createPairCode(); });
  post('/transport', async body => { idle(); await runtime.selectTransport(z.enum(['extension', 'puppeteer', 'patchright']).parse(body.transport)); return snapshot(); });
  post('/mode', async body => { idle(); await runtime.switchMode(z.enum(['real', 'demo']).parse(body.mode)); return snapshot(); });
  post('/account', async body => {
    idle();
    await runtime.switchAccount(z.enum(['primary', 'secondary']).parse(body.account));
    restoreJobsMatchingFilters(runtime.settingsStore.config());
    return snapshot();
  });
  post('/browser', async body => { idle(); await runtime.launch(z.boolean().parse(body.headless)); return snapshot(); });
  post('/browser/close', async () => { idle(); runtime.runner.pause(); await runtime.manager.exclusive(() => runtime.activeBrowser.close()); return snapshot(); });
  post('/settings', body => {
    if (body.mode !== undefined && body.mode !== runtime.mode) throw new Error('工作区已切换，请刷新本地面板后再修改设置');
    if (body.account !== undefined && body.account !== runtime.account) throw new Error('账号已切换，请切回原账号后再保存设置');
    idle();
    const current = runtime.settingsStore.config();
    const currentVersion = configVersion(current);
    const input = z.object({}).passthrough().parse(body.config);
    const submitted = configSchema.parse({ recruitingEmailAgentUrl: current.recruitingEmailAgentUrl, recruitingEmailProvider: current.recruitingEmailProvider, ...input });
    let config = submitted;
    if (typeof body.baseVersion === 'string' && body.baseVersion !== currentVersion) {
      if (!body.baseConfig || typeof body.baseConfig !== 'object') throw new ConflictError('其他标签页已修改设置，请刷新后再保存');
      const base = configSchema.parse(body.baseConfig);
      if (configVersion(base) !== body.baseVersion) throw new ConflictError('其他标签页已修改设置，请刷新后再保存');
      const merged: Record<string, unknown> = { ...current };
      for (const key of Object.keys(current) as Array<keyof Config>) {
        if (key === 'ai') {
          const nextAi = { ...current.ai };
          for (const aiKey of ['enabled', 'baseUrl', 'model'] as const) {
            const changedHere = !sameJson(submitted.ai[aiKey], base.ai[aiKey]);
            const changedThere = !sameJson(current.ai[aiKey], base.ai[aiKey]);
            if (changedHere && changedThere && !sameJson(submitted.ai[aiKey], current.ai[aiKey])) {
              throw new ConflictError('其他标签页已修改同一设置项，已阻止覆盖，请刷新后核对');
            }
            if (changedHere) nextAi[aiKey] = submitted.ai[aiKey] as never;
          }
          merged.ai = nextAi;
          continue;
        }
        const changedHere = !sameJson(submitted[key], base[key]);
        const changedThere = !sameJson(current[key], base[key]);
        if (changedHere && changedThere && !sameJson(submitted[key], current[key])) {
          throw new ConflictError('其他标签页已修改同一设置项，已阻止覆盖，请刷新后核对');
        }
        if (changedHere) merged[key] = submitted[key];
      }
      config = configSchema.parse(merged);
    }
    searchCityCodes(config.cities);
    if (config.ai.baseUrl) aiBaseUrl(config.ai.baseUrl);
    if (config.ai.enabled && (!config.ai.baseUrl.trim() || !config.ai.model.trim())) {
      throw new Error('开启 AI 后须填写兼容接口基础地址和模型名称。');
    }
    const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
    if (config.ai.enabled && (body.clearKey === true || (!current.ai.enabled && !apiKey && !ai().key))) {
      throw new Error('开启 AI 需要 API 密钥。请填写密钥，或关闭 AI 后再清除密钥。');
    }
    if (config.profileConfirmed && !config.profile.trim()) throw new Error('简历事实为空，请填写真实经历后再勾选确认。');
    if (config.autoResume && !config.resumeName.trim()) throw new Error('开启自动发简历前，请填写 BOSS 已上传的附件简历名称。');
    const agentUrl = config.recruitingEmailAgentUrl;
    if (config.recruitingEmailProvider === 'http' && agentUrl) recruitingAgentEndpoint(agentUrl);
    const agentToken = z.string().trim().max(4096, '访问令牌不能超过 4096 个字符。').optional().parse(body.recruitingAgentToken);
    runtime.settingsStore.saveConfig(config);
    runtime.runner.pause();
    restoreJobsMatchingFilters(config);
    if (apiKey) ai().key = apiKey;
    if (body.clearKey === true) ai().key = '';
    if (runtime.mode === 'real') {
      if (agentToken) runtime.recruitingEmail.token = agentToken;
      else if (current.recruitingEmailAgentUrl && agentUrl !== current.recruitingEmailAgentUrl) runtime.recruitingEmail.token = '';
      if (body.clearRecruitingAgentToken === true) runtime.recruitingEmail.token = '';
    }
    return { config, configVersion: configVersion(config), hasKey: !!ai().key, hasRecruitingAgentToken: runtime.mode === 'real' && !!runtime.recruitingEmail.token };
  });
  function restoreJobsMatchingFilters(config: Config) {
    for (const job of runtime.store.jobs()) {
      const hasDetails = job.title.trim() && job.company.trim() && job.recruiter.trim() && job.description.trim();
      if (job.state === 'filtered' && hasDetails && !filterIssues(job, config).length) {
        runtime.store.update(job.id, { state: 'draft', gaps: [], note: '符合更新后的筛选条件，待选择' });
      }
    }
    runtime.auto.syncReportFilters(config);
  }
  function saveSearchFilters(patch: Partial<Pick<Config, 'districts' | 'minSalaryK' | 'maxSalaryK'>>) {
    idle();
    const config = runtime.settingsStore.saveConfig({ ...runtime.settingsStore.config(), ...patch });
    restoreJobsMatchingFilters(config);
    return snapshot();
  }
  post('/settings/districts', body => saveSearchFilters(z.object({ districts: districtsSchema }).parse(body)));
  post('/settings/search-filters', body => saveSearchFilters(z.object({
    districts: districtsSchema, minSalaryK: z.number(), maxSalaryK: z.number(),
  }).parse(body)));
  post('/profile/import', async body => {
    idle();
    const input = z.object({ name: z.string().max(200), data: z.string().max(14_000_000) }).parse(body);
    const buffer = Buffer.from(input.data, 'base64');
    if (buffer.byteLength > 10 * 1024 * 1024) throw new Error('文件超过10MB');
    let text: string;
    if (/\.pdf$/i.test(input.name)) {
      const { PDFParse } = await import('pdf-parse');
      const parser = new PDFParse({ data: buffer });
      try { text = (await parser.getText()).text; } finally { await parser.destroy(); }
    } else if (/\.docx$/i.test(input.name)) {
      const mammoth = await import('mammoth');
      text = (await mammoth.extractRawText({ buffer })).value;
    } else if (/\.txt$/i.test(input.name)) text = buffer.toString('utf8');
    else throw new Error('支持 PDF、DOCX 和 UTF-8 TXT 文件');
    if (!text.trim()) throw new Error('没有提取到文字；扫描版 PDF 请先转成可复制文字');
    return { text: text.slice(0, 30000), truncated: text.length > 30000 };
  });
  post('/jobs/import', body => {
    idle();
    const input = z.object({ urls: z.array(z.string()).min(1).max(100) }).parse(body);
    const urls = input.urls.map(jobUrl);
    const jobs = urls.map(url => runtime.store.add({ url }));
    return { jobs };
  });
  post('/jobs/collect', async body => {
    idle(); const url = bossPageUrl(z.string().parse(body.url));
    const jobs = await runtime.manager.exclusive(() => runtime.adapter.collect(url));
    return { jobs: jobs.slice(0, 100).map(job => runtime.store.add(job)) };
  });
  post('/inspect', async body => {
    idle();
    const job = body.id ? runtime.store.get(z.string().parse(body.id)) : undefined;
    return runtime.manager.exclusive(async () => {
      const result = await runtime.adapter.inspect(job?.url);
      if (job && job.state === 'draft') {
        const fields = z.object({ title: z.string().optional(), company: z.string().optional(), recruiter: z.string().optional(), recruiterActivity: z.string().optional(), salary: z.string().optional(), location: z.string().optional(), workAddress: z.string().optional(), description: z.string().optional() }).parse(result);
        runtime.store.update(job.id, fields);
        return { ...result, id: job.id };
      }
      return result;
    });
  });
  post('/screenshot', async () => {
    if (runtime.mode === 'real' && runtime.transport === 'extension') throw new Error('扩展模式请直接查看普通浏览器窗口；面板不截取你的其他标签页');
    idle(); const name = await runtime.manager.exclusive(() => runtime.activeBrowser.screenshot());
    return { name };
  });
  app.get('/api/screenshot/:name', (req, res) => {
    const name = basename(req.params.name);
    if (!/^page-\d+\.png$/.test(name)) { res.sendStatus(404); return; }
    const path = join(runtime.activeBrowser.dataDir, 'diagnostics', name);
    if (!existsSync(path)) { res.sendStatus(404); return; }
    res.sendFile(path);
  });
  post('/jobs/update', body => {
    idle();
    const input = z.object({ id: z.string(), greeting: z.string().max(500).optional() }).parse(body);
    const job = runtime.store.get(input.id);
    if (job.state !== 'draft') throw new Error('只允许修改草稿岗位');
    return runtime.store.update(input.id, { greeting: input.greeting ?? job.greeting });
  });
  post('/jobs/analyze', async body => {
    idle(); const job = runtime.store.get(z.string().parse(body.id));
    if (job.state !== 'draft') throw new Error('只允许分析草稿岗位');
    if (!job.description) throw new Error('请先读取岗位详情');
    const result = await ai().analyze(job, runtime.config());
    return runtime.store.update(job.id, result);
  });
  post('/jobs/reply', async body => { idle(); const job = runtime.store.get(z.string().parse(body.id)); if (!job.lastMessage) throw new Error('没有可供处理的 HR 回复'); return { text: await ai().reply(job, runtime.config()) }; });
  post('/jobs/bind', async body => {
    idle(); const job = runtime.store.get(z.string().parse(body.id));
    const chatUrl = await runtime.manager.exclusive(() => runtime.adapter.bind(job));
    return runtime.store.update(job.id, { chatUrl, note: '已核实并绑定当前会话' });
  });
  post('/queue', body => { idle(); runtime.runner.queue(z.array(z.string()).parse(body.ids)); return snapshot(); });
  post('/jobs/reset', body => { idle(); runtime.store.resetDraft(z.string().parse(body.id)); runtime.auto.syncReportFilters(runtime.settingsStore.config()); return snapshot(); });
  post('/start', () => {
    idle(); if (!runtime.ready()) throw new Error('浏览器未连接，请先打开登录窗口或绑定扩展，或打开自动化浏览器');
    if (!runtime.store.jobs().some(j => j.state === 'queued')) throw new Error('队列为空，请先选择草稿岗位加入队列');
    void runtime.runner.start().catch(error => { runtime.store.event(null, 'error', (error as Error).message); runtime.runner.pause(); });
    return snapshot();
  });
  post('/jobs/screen', () => {
    idle(); if (!runtime.ready()) throw new Error('请先打开并登录浏览器，或进入本地演示');
    void runtime.auto.screen(); return snapshot();
  });
  post('/jobs/greet-selected', body => {
    idle(); if (!runtime.ready()) throw new Error('请先打开并登录浏览器，或进入本地演示');
    const ids = z.array(z.string()).min(1).max(50).parse(body.ids);
    const visible = new Set(runtime.auto.candidateIds());
    if (ids.some(id => !visible.has(id))) throw new Error('部分岗位已不在本次机会清单，请重新选择');
    runtime.runner.queue(ids, true);
    void runtime.runner.start(ids).catch(error => { runtime.store.event(null, 'error', (error as Error).message); runtime.runner.pause(); });
    return snapshot();
  });
  post('/jobs/recruiting-email', body => {
    if (runtime.mode !== 'real') throw new Error('请在真实工作区查询招聘邮箱');
    if (runtime.auto.running) throw new Error('请等本次岗位筛选完成');
    const input = z.object({ ids: z.array(z.string()).max(200, '一次最多查询 200 个岗位，请缩小勾选范围').optional() }).parse(body);
    const visible = new Set(runtime.auto.candidateIds());
    const ids = [...new Set(input.ids ?? visible)];
    if (!ids.length) throw new Error('机会清单没有可查询的岗位');
    if (ids.length > 200) throw new Error('一次最多查询 200 个岗位，请缩小勾选范围');
    if (ids.some(id => !visible.has(id))) throw new Error('部分岗位已不在本次机会清单，请重新选择');
    runtime.recruitingEmail.start(runtime.settingsStore.config(), ids.map(id => runtime.store.get(id)));
    return snapshot();
  });
  post('/pause', () => { runtime.auto.stop(); runtime.runner.pause(); runtime.bridge.cancel(); return snapshot(); }, true);
  post('/monitor', () => { idle(); if (!runtime.ready()) throw new Error('浏览器未连接，请先打开登录窗口或绑定扩展'); runtime.runner.monitor(); return snapshot(); });
  post('/check', async () => { idle(); await runtime.runner.checkReplies(); return snapshot(); });
  post('/resume', async body => { idle(); await runtime.runner.sendResume(z.string().parse(body.id)); return snapshot(); });
  post('/reconcile', body => {
    idle(); const input = z.object({ id: z.string(), state: z.enum(['waiting_reply', 'resume_sent', 'closed']), note: z.string().min(1).max(1000) }).parse(body);
    runtime.store.reconcile(input.id, input.state, input.note); return snapshot();
  });
  post('/demo/reply', async body => {
    idle(); if (runtime.mode !== 'demo' || !runtime.site) throw new Error('仅演示模式支持模拟回复');
    const job = runtime.store.get(z.string().parse(body.id));
    const key = job.url.match(/\/(demo-[\w-]+)\.html/)?.[1];
    if (!key) throw new Error('不是演示岗位');
    runtime.site.addReply(key, z.string().min(1).max(1000).parse(body.message));
    await runtime.manager.exclusive(async () => {
      const page = await runtime.manager.current();
      if (page.url().includes(`bossId=${key}`)) await page.reload({ waitUntil: 'domcontentloaded' });
    });
    return { ok: true };
  });
  app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(400).json({ error: error.message }); });
  return { app, runtime, token };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.BOSS_PORT || 3789);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('BOSS_PORT 必须为1024至65535的整数');
  const dataDir = resolve(process.env.BOSS_DATA_DIR || join(root, 'data'));
  const releaseLock = acquireInstanceLock(dataDir);
  const { app, runtime } = createApp(dataDir);
  const server = app.listen(port, '127.0.0.1', () => console.log(`BOSS 求职助手已启动：http://127.0.0.1:${port}\n先打开面板进入「本地演示」，或打开登录浏览器。`));
  server.on('error', async error => { console.error(`启动失败：${error.message}`); await runtime.close(); releaseLock(); process.exitCode = 1; });
  const close = async () => { server.close(); await runtime.close(); releaseLock(); process.exit(0); };
  process.once('exit', releaseLock);
  process.once('SIGINT', close); process.once('SIGTERM', close);
}
