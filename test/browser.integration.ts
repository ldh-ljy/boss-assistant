import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Runtime } from '../src/runtime.js';
import { createApp } from '../src/server.js';
import puppeteer from 'puppeteer-core';
import { findBrowser, BrowserManager } from '../src/browser.js';
import { removeTestDir } from './helpers.js';

test('real headless browser exercises greeting, HR reply and named attachment using intercepted demo pages', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'boss-browser-')); const runtime = new Runtime(dir);
  try {
    await runtime.switchMode('demo');
    const job = runtime.store.jobs()[0];
    const originalHtml = runtime.site!.html.bind(runtime.site);
    runtime.site!.html = url => originalHtml(url)
      .replace('<div class="job-sec-text">', '<div class="job-sec-text"><span role="alert">诊断访问异常</span>')
      .replace('</main>', '<div class="toast" style="opacity: 0">操作过于频繁</div></main>');
    const inspected = await runtime.adapter.inspect(job.url);
    assert.match(inspected.description || '', /诊断访问异常/);
    await assert.rejects(runtime.runner.sendResume(job.id));
    runtime.runner.queue([job.id]); await runtime.runner.start();
    assert.equal(runtime.store.get(job.id).state, 'waiting_reply', runtime.store.get(job.id).note);
    assert.ok(runtime.store.get(job.id).chatUrl.includes('bossId=demo-'));
    assert.equal(runtime.site!.sent, 1);
    const key = job.url.match(/\/(demo-[\w-]+)\.html/)![1];
    runtime.site!.addReply(key, '请发一份附件简历，谢谢');
    await runtime.manager.page!.reload({ waitUntil: 'domcontentloaded' });
    await runtime.runner.checkReplies(); assert.equal(runtime.store.get(job.id).state, 'resume_ready', runtime.store.get(job.id).note);
    await runtime.runner.sendResume(job.id);
    assert.equal(runtime.store.get(job.id).state, 'resume_sent', runtime.store.get(job.id).note);
    assert.equal(runtime.site!.sent, 2);
    await assert.rejects(runtime.runner.sendResume(job.id));
    assert.equal(runtime.real.jobs().length, 0);
  } finally { await runtime.close(); removeTestDir(dir); }
});

test('local API rejects cross-site requests; UI works at desktop and narrow widths', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'boss-ui-'));
  const { app, runtime, token } = createApp(dir);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const port = (server.address() as { port: number }).port; const url = `http://127.0.0.1:${port}`;
  const browser = await puppeteer.launch({ executablePath: findBrowser(), headless: true });
  try {
    assert.equal((await fetch(`${url}/api/state`)).status, 403);
    assert.equal((await fetch(`${url}/api/state`, { headers: { 'X-Session-Token': token, Origin: 'https://evil.test' } })).status, 403);
    const importText = await fetch(`${url}/api/profile/import`, { method: 'POST', headers: { 'X-Session-Token': token, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'resume.txt', data: Buffer.from('Python 与 SQL 项目经历', 'utf8').toString('base64') }) });
    assert.equal(importText.status, 200); assert.equal((await importText.json() as { text: string }).text, 'Python 与 SQL 项目经历');
    const page = await browser.newPage(); const errors: string[] = [];
    page.on('pageerror', error => errors.push(String(error)));
    await page.setViewport({ width: 1440, height: 1080 });
    await page.goto(url, { waitUntil: 'networkidle0' });
    await page.waitForSelector('[data-action="screen"]');
    assert.equal(await page.$('[data-view="diagnostics"], [data-view="extension"], .browser-strip'), null);
    assert.equal(await page.$eval('#login-button', button => (button as HTMLButtonElement).hidden), false);
    await page.click('[data-action="demo"]');
    await page.waitForFunction(() => document.querySelector('#mode-notice')?.textContent?.includes('本地演示：'), { timeout: 20000 });
    assert.equal(await page.$$('.job-row').then(v => v.length), 3);
    const timelineToggle = '[data-action="toggle-timeline"]';
    await page.click('[data-view="history"]');
    await page.waitForSelector('#history-timeline', { visible: true });
    assert.equal(await page.$(timelineToggle), null, 'short history needs no toggle');
    await page.click('[data-view="board"]');
    runtime.store.saveConfig({ ...runtime.store.config(), batchLimit: 2 });
    const demoHtml = runtime.site!.html.bind(runtime.site);
    const districtByPage: Record<string, string> = {
      '/job_detail/demo-python.html': '杭州·余杭区',
      '/job_detail/demo-tools.html': '杭州·西湖区',
      '/job_detail/demo-data.html': '杭州·滨江区',
    };
    runtime.site!.html = pageUrl => demoHtml(pageUrl).replace('上海·徐汇区', districtByPage[pageUrl.pathname] || '上海·徐汇区');
    await page.type('#districts', '上城区');
    await page.click('#search-filters-form button');
    await page.waitForFunction(() => document.querySelector('.candidate-summary')?.textContent?.includes('共 0 个岗位'));
    assert.deepEqual(runtime.store.config().districts, ['上城区']);
    await page.evaluate(() => {
      const fetchFromPage = window.fetch;
      window.fetch = async (input, init) => {
        if (input === '/api/settings' && init?.method === 'POST') {
          window.fetch = fetchFromPage;
          await new Promise<void>(resolve => window.addEventListener('release-settings-save', () => resolve(), { once: true }));
        }
        return fetchFromPage(input, init);
      };
    });
    await page.click('[data-view="settings"]');
    assert.equal(await page.$eval('#batch-pause-minutes', field => (field as HTMLInputElement).value), '2');
    for (const [selector, value] of [['#auto-scan-limit', '500'], ['#batch-pause-minutes', '3.5']]) {
      await page.$eval(selector, (field, value) => {
        (field as HTMLInputElement).value = value;
        field.dispatchEvent(new Event('input', { bubbles: true }));
      }, value);
    }
    await page.click('[data-view="board"]');
    await page.locator('[data-action="screen"]').click();
    await page.waitForFunction(() => document.querySelector('#toast')?.textContent?.includes('等待筛选设置保存'));
    assert.equal(runtime.store.config().autoScanLimit, 3, 'search waits for the pending settings update');
    assert.equal(runtime.store.config().batchPauseMinutes, 2, 'batch pause waits for the pending settings update');
    assert.equal(runtime.auto.running, false);
    await page.evaluate(() => window.dispatchEvent(new Event('release-settings-save')));
    await page.waitForFunction(() => document.querySelector('.candidate-summary')?.textContent?.includes('筛选完成 · 共 0 个岗位'));
    assert.equal(runtime.store.config().autoScanLimit, 500);
    assert.equal(runtime.store.config().batchPauseMinutes, 3.5);
    assert.equal(runtime.store.events().find(event => event.kind === 'auto_started')?.detail, '搜索筛选：每区县上限 500，共 1 个区县');
    assert.ok(runtime.store.jobs().every(job => job.state === 'filtered'));
    assert.equal(await page.$$eval('[data-report-rule="区县不匹配"] li', rows => rows.length), 3);
    await page.$eval('#districts', el => (el as HTMLInputElement).value = '【余杭区，西湖区】');
    await page.click('#search-filters-form button');
    await page.waitForFunction(() => document.querySelectorAll('.job-row').length === 2);
    assert.deepEqual(runtime.store.config().districts, ['余杭区', '西湖区']);
    const previousScreen = await page.$eval('#screen-report', element => (element as HTMLElement).dataset.started);
    await page.click('[data-view="settings"]');
    await page.$eval('#auto-scan-limit', field => {
      (field as HTMLInputElement).value = '3';
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.click('[data-view="board"]');
    await page.locator('[data-action="screen"]').click();
    await page.waitForFunction(started => (document.querySelector('#screen-report') as HTMLElement)?.dataset.started !== started
      && document.querySelector('.candidate-summary')?.textContent?.includes('筛选完成 · 共 2 个岗位'), {}, previousScreen);
    assert.equal(runtime.store.events().find(event => event.kind === 'auto_started')?.detail, '搜索筛选：每区县上限 3，共 2 个区县');
    assert.match(await page.$eval('#jd-coverage', element => element.textContent || ''), /余杭区 1\/3，西湖区 1\/3/);
    const locations = await page.$$eval('.job-row .job-company', rows => rows.map(row => row.textContent || ''));
    assert.ok(locations.some(location => location.includes('余杭区')));
    assert.ok(locations.some(location => location.includes('西湖区')));
    assert.equal(await page.$$eval('[data-report-rule="区县不匹配"] li', rows => rows.length), 1);
    assert.equal(await page.$('.district-form input[type="number"]'), null);
    await page.click('[data-view="settings"]');
    await page.waitForSelector('#settings-form');
    assert.equal(await page.$('#settings-form button[type="submit"]'), null);
    await page.$eval('#min-salary', el => {
      (el as HTMLInputElement).value = '35';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.waitForFunction(() => document.querySelector('#settings-status')?.textContent?.includes('保存失败'));
    await page.click('[data-view="history"]');
    await page.waitForFunction(() => document.querySelector('#page-title')?.textContent === '操作记录', { timeout: 3000 });
    const timelineRows = '#history-timeline .timeline-row';
    await page.waitForSelector('[data-action="export"]', { visible: true });
    for (let i = 1; i <= 105; i++) runtime.store.event(null, 'screen_test', `测试记录 ${i}`);
    await page.waitForFunction(() => document.querySelector('#history-timeline .timeline-row span')?.textContent === '测试记录 105');
    assert.equal(await page.$eval(timelineToggle, button => button.textContent), '更多');
    assert.deepEqual(await page.$$eval(`${timelineRows} span`, rows => rows.map(row => row.textContent)), Array.from({ length: 10 }, (_, i) => `测试记录 ${105 - i}`));
    const toggleBelowRows = () => page.$eval(timelineToggle, button =>
      button.getBoundingClientRect().top >= document.querySelector('#history-timeline .timeline-row:last-child')!.getBoundingClientRect().bottom);
    assert.equal(await toggleBelowRows(), true);
    await page.click(timelineToggle);
    assert.equal(await page.$eval(timelineToggle, button => button.getAttribute('aria-expanded')), 'true');
    assert.equal(await page.$$(timelineRows).then(rows => rows.length), 100);
    assert.equal(await toggleBelowRows(), true);
    runtime.store.event(null, 'screen_test', '展开期间新增的操作');
    await page.waitForFunction(() => document.querySelector('#history-timeline .timeline-row span')?.textContent === '展开期间新增的操作');
    assert.equal(await page.$$(timelineRows).then(rows => rows.length), 100);
    assert.equal(await page.$eval(timelineToggle, button => button === document.activeElement), true);
    await page.keyboard.press('Enter');
    assert.equal(await page.$eval(timelineToggle, button => button.getAttribute('aria-expanded')), 'false');
    assert.equal(await page.$$(timelineRows).then(rows => rows.length), 10);
    assert.equal(runtime.store.config().minSalaryK, 0, 'invalid range is not saved');
    await page.click('[data-view="settings"]');
    await page.waitForSelector('#min-salary');
    assert.equal(await page.$eval('#min-salary', el => (el as HTMLInputElement).value), '35', 'unsaved edit survives navigation');
    await page.$eval('#min-salary', el => {
      (el as HTMLInputElement).value = '18';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.waitForFunction(() => document.querySelector('#settings-status')?.textContent === '设置已自动保存');
    await page.click('[data-view="board"]');
    await page.waitForFunction(() => document.querySelectorAll('.job-row').length === 1);
    assert.match(await page.$eval('.job-row .salary', el => el.textContent || ''), /18–28K/);
    await page.click('[data-view="settings"]');
    await page.$eval('#min-salary', el => {
      (el as HTMLInputElement).value = '0';
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.click('[data-view="board"]');
    await page.waitForFunction(() => document.querySelectorAll('.job-row').length === 2);
    assert.equal(runtime.store.config().minSalaryK, 0);
    await page.$eval('#districts', el => (el as HTMLInputElement).value = '');
    await page.click('#search-filters-form button');
    await page.waitForFunction(() => document.querySelectorAll('.job-row').length === 3);
    assert.match(await page.$eval('.job-activity', el => el.textContent || ''), /刚刚活跃/);
    assert.equal(runtime.site!.sent, 0, 'screening sends no greetings');
    await page.click('[data-action="toggle-select-all"]');
    assert.equal(await page.$$('input[data-check]:checked').then(rows => rows.length), 3);
    assert.match(await page.$eval('.selection-count', el => el.textContent || ''), /请减少选中数量/);
    assert.equal(await page.$eval('[data-action="greet-selected"]', el => (el as HTMLButtonElement).disabled), true);
    await page.click('[data-action="toggle-select-all"]');
    assert.equal(await page.$$('input[data-check]:checked').then(rows => rows.length), 0);
    assert.equal(runtime.site!.sent, 0, 'selecting and clearing jobs sends no greetings');
    await page.click('.job-row');
    assert.ok(await page.$('#job-detail .detail-text'));
    const chosen = await page.$eval('.job-row input[type="checkbox"]', el => (el as HTMLInputElement).dataset.check!);
    await page.click('.job-row input[type="checkbox"]');
    const other = runtime.store.jobs().find(job => job.id !== chosen)!;
    runtime.runner.queue([other.id]);
    await page.click('[data-action="greet-selected"]');
    await page.waitForFunction(() => document.querySelectorAll('.job-row').length === 2 && !document.querySelector<HTMLButtonElement>('[data-action="screen"]')?.disabled);
    assert.equal(runtime.store.get(chosen).state, 'waiting_reply');
    assert.equal(runtime.site!.sent, 1, 'only the selected job receives a greeting');
    assert.equal(runtime.store.get(other.id).state, 'queued', 'an old queue entry is not implicitly sent');
    await page.click('[data-view="submitted"]');
    assert.equal(await page.$eval('#page-title', element => element.textContent), '已打招呼');
    assert.equal(await page.$eval('.job-row', element => (element as HTMLElement).dataset.select), chosen);
    assert.equal(await page.$eval('.job-row .badge', element => element.textContent), '等待 HR 回复');
    await page.click('[data-view="board"]');
    await page.click('[data-action="screen"]');
    await page.waitForSelector('[data-report-rule="已打招呼"] li');
    assert.equal(await page.$$('[data-report-rule="已打招呼"] li').then(rows => rows.length), 1);
    assert.equal(await page.$(`[data-check="${chosen}"]`), null);
    await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('[data-action="screen"]')?.disabled);
    assert.equal(await page.$('[data-view="replies"]'), null);
    await page.click('[data-view="submitted"]');
    assert.ok(await page.$('[data-action="check"]'));
    await page.click('.job-row');
    await page.waitForSelector('[data-action="demo-resume"]', { timeout: 15000 });
    await page.click('[data-action="demo-resume"]');
    await page.waitForSelector('[data-action="resume"]');
    await page.click('[data-action="resume"]');
    await page.waitForFunction(() => document.querySelector('#job-detail .badge')?.textContent === '简历已发送');
    assert.equal(runtime.store.jobs().filter(j => j.state === 'resume_sent').length, 1);
    const out = resolve('artifacts'); mkdirSync(out, { recursive: true });
    await page.screenshot({ path: join(out, 'desktop.png'), fullPage: true });
    await page.click('[data-view="settings"]');
    await page.waitForSelector('#settings-form');
    assert.equal(await page.$eval('#jd-excludes', el => (el as HTMLInputElement).value), '短期，外派，驻场');
    await page.click('#profile'); await page.type('#profile', '补充真实经历');
    assert.equal(await page.$eval('#profile-confirmed', el => (el as HTMLInputElement).checked), false);
    const profileSaved = page.waitForResponse(response => response.url().endsWith('/api/settings') && response.ok());
    await page.click('[data-view="board"]');
    await page.waitForFunction(() => document.querySelectorAll('.job-row').length === 1);
    await profileSaved;
    assert.match(runtime.store.config().profile, /补充真实经历/);
    await page.reload({ waitUntil: 'networkidle0' });
    await page.click('[data-view="settings"]');
    await page.waitForSelector('#profile');
    assert.match(await page.$eval('#profile', el => (el as HTMLTextAreaElement).value), /补充真实经历/);
    await page.click('[data-view="board"]');
    await page.waitForSelector('.job-row');
    await page.setViewport({ width: 390, height: 844 });
    await page.screenshot({ path: join(out, 'mobile.png'), fullPage: true });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await runtime.close(); await new Promise<void>(resolve => server.close(() => resolve())); removeTestDir(dir); }
});
test('accounts share settings while keeping job history, deduplication and browser profiles separate', { timeout: 30000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'boss-accounts-'));
  const { app, runtime, token } = createApp(dir);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const browser = await puppeteer.launch({ executablePath: findBrowser(), headless: true });
  try {
    const fields = { url: 'https://www.zhipin.com/job_detail/shared-opening.html', title: 'Python 开发', company: '示例公司', recruiter: '招聘者', description: 'Python 长期岗位', salary: '20K' };
    const first = runtime.store.add(fields);
    runtime.settingsStore.saveConfig({ keywords: ['Python'], readIntervalSeconds: 3 });
    const firstProfile = runtime.patchright.dataDir;
    runtime.store.update(first.id, { state: 'waiting_reply' });
    runtime.store.event(first.id, 'greeted', '账号 1 的招呼记录');
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: 'networkidle0' });
    await page.click('[data-view="history"]');
    await page.waitForFunction(() => document.querySelector('#history-timeline')?.textContent?.includes('账号 1 的招呼记录'));
    await page.click('#account-button');
    await page.waitForFunction(() => document.querySelector('#account-button')?.textContent?.startsWith('账号 2'));
    assert.notEqual(runtime.patchright.dataDir, firstProfile);
    assert.equal(runtime.store.jobs().length, 0);
    assert.deepEqual(runtime.store.events(), []);
    assert.equal(await page.$eval('#history-timeline', node => node.textContent?.includes('账号 1 的招呼记录')), false);
    const stale = await fetch(url + '/api/settings/districts', {
      method: 'POST', headers: { 'X-Session-Token': token, 'X-Workspace': 'real:primary', 'Content-Type': 'application/json' },
      body: JSON.stringify({ districts: '西湖区' }),
    });
    assert.equal(stale.status, 409);
    assert.deepEqual(runtime.store.config().districts, []);
    const second = runtime.store.add(fields);
    assert.notEqual(second.id, first.id);
    assert.ok(runtime.auto.candidateIds().includes(second.id));
    assert.equal(runtime.store.submittedIds().size, 0);
    runtime.store.event(second.id, 'created', '账号 2 的操作记录');
    await page.click('[data-view="settings"]');
    await page.waitForSelector('#read-interval');
    assert.equal(await page.$eval('#read-interval', field => (field as HTMLInputElement).value), '3');
    for (const [selector, value] of [['#read-interval', '5'], ['#ai-model', 'fixture-model'], ['#ai-key', 'fixture-ai-key'], ['#recruiting-agent-token', 'fixture-agent-token']]) {
      await page.$eval(selector, (field, value) => {
        (field as HTMLInputElement).value = value;
        field.dispatchEvent(new Event('input', { bubbles: true }));
      }, value);
    }
    await page.waitForFunction(() => document.querySelector('#settings-status')?.textContent === '设置已自动保存');
    await page.click('[data-view="history"]');
    const restarted = new Runtime(dir);
    try {
      assert.equal(restarted.account, 'secondary');
      assert.equal(restarted.real.get(second.id).url, fields.url);
      assert.equal(restarted.config().readIntervalSeconds, 5);
    } finally { await restarted.close(); }
    await page.click('#account-button');
    await page.waitForFunction(() => document.querySelector('#account-button')?.textContent?.startsWith('账号 1'));
    assert.equal(runtime.patchright.dataDir, firstProfile);
    assert.deepEqual([...runtime.store.submittedIds()], [first.id]);
    assert.equal(await page.$eval('#history-timeline', node => node.textContent?.includes('账号 2 的操作记录')), false);
    assert.equal(runtime.config().readIntervalSeconds, 5);
    assert.equal(runtime.config().ai.model, 'fixture-model');
    const snapshot = await (await fetch(url + '/api/state', { headers: { 'X-Session-Token': token } })).json() as { hasKey: boolean; recruitingEmail: { hasToken: boolean } };
    assert.equal(snapshot.hasKey, true);
    assert.equal(snapshot.recruitingEmail.hasToken, true);
  } finally { await browser.close(); await runtime.close(); await new Promise<void>(resolve => server.close(() => resolve())); removeTestDir(dir); }
});

test('settings autosave preserves drafts, ignores inactive Agent fields and retries a busy service', { timeout: 30000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'boss-settings-'));
  const { app, runtime } = createApp(dir);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const browser = await puppeteer.launch({ executablePath: findBrowser(), headless: true });
  try {
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: 'networkidle0' });
    const settings = '[data-view="settings"]';
    const waitSaved = () => page.waitForFunction(() => document.querySelector('#settings-status')?.textContent === '设置已自动保存', { timeout: 5000 });

    await page.click(settings);
    await page.waitForSelector('#max-salary');
    await page.click('#max-salary');
    await page.keyboard.down('Control');
    await page.keyboard.press('A');
    await page.keyboard.up('Control');
    await page.keyboard.press('Backspace');
    assert.equal(await page.$eval('#max-salary', input => (input as HTMLInputElement).value), '');
    await page.waitForFunction(() => /请/.test(document.querySelector('#settings-status')?.textContent || ''), { timeout: 2000 });
    assert.equal(runtime.store.config().maxSalaryK, 30, 'an empty salary field must not disable the filter');
    await page.click('[data-view="board"]');
    await page.click('[data-action="screen"]');
    await page.waitForFunction(() => /月薪上限/.test(document.querySelector('#toast')?.textContent || ''), { timeout: 3000 });
    await page.click(settings);
    assert.match(await page.$eval('#settings-status', el => el.textContent || ''), /月薪上限/);
    await page.type('#max-salary', '28');
    await waitSaved();
    assert.equal(runtime.store.config().maxSalaryK, 28);
    await page.$eval('#batch-limit', field => {
      (field as HTMLInputElement).value = '51';
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.click('[data-view="board"]');
    await page.waitForFunction(() => /单次批量打招呼上限须为 1–50 的整数（当前填写 51）/.test(document.querySelector('#toast')?.textContent || ''));
    assert.equal(runtime.store.config().batchLimit, 5);
    await page.click(settings);
    await page.$eval('#batch-limit', field => {
      (field as HTMLInputElement).value = '50';
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await waitSaved();
    assert.equal(runtime.store.config().batchLimit, 50);

    for (const [field, value] of [['#read-interval', '3.5'], ['#batch-pause-minutes', '2.5'], ['#greeting-interval', '15']]) {
      await page.$eval(field, (element, value) => {
        (element as HTMLInputElement).value = value;
        element.dispatchEvent(new Event('input', { bubbles: true }));
      }, value);
    }
    await waitSaved();
    assert.equal(runtime.store.config().readIntervalSeconds, 3.5);
    assert.equal(runtime.store.config().batchPauseMinutes, 2.5);
    assert.equal(runtime.store.config().greetingIntervalSeconds, 15);

    await page.select('#recruiting-email-provider', 'http');
    await page.type('#recruiting-agent-url', 'invalid-url');
    await page.select('#recruiting-email-provider', 'claude');
    await waitSaved();
    assert.equal(runtime.store.config().recruitingEmailProvider, 'claude');
    assert.equal(runtime.store.config().recruitingEmailAgentUrl, '');

    runtime.runner.busy = true;
    const blocked = page.waitForResponse(response => response.url() === url + '/api/settings');
    await page.type('#keywords', 'TypeScript');
    assert.equal((await blocked).status(), 409);
    await page.waitForFunction(() => document.querySelector('#settings-status')?.textContent?.includes('重试'), { timeout: 2000 });
    await page.click('[data-view="history"]');
    await page.waitForFunction(() => document.querySelector('#page-title')?.textContent === '操作记录');
    await page.click(settings);
    runtime.runner.busy = false;
    await waitSaved();
    assert.ok(runtime.store.config().keywords.some(keyword => keyword.includes('TypeScript')));
    await page.reload({ waitUntil: 'networkidle0' });
    await page.click(settings);
    await page.waitForSelector('#max-salary');
    assert.equal(await page.$eval('#max-salary', input => (input as HTMLInputElement).value), '28');
    assert.equal(await page.$eval('#read-interval', input => (input as HTMLInputElement).value), '3.5');
    assert.equal(await page.$eval('#batch-pause-minutes', input => (input as HTMLInputElement).value), '2.5');
    assert.equal(await page.$eval('#greeting-interval', input => (input as HTMLInputElement).value), '15');
    assert.equal(await page.$eval('#recruiting-email-provider', select => (select as HTMLSelectElement).value), 'claude');
  } finally { await browser.close(); await runtime.close(); await new Promise<void>(resolve => server.close(() => resolve())); removeTestDir(dir); }
});

test('invalid settings show specific alerts and leave the saved config intact', { timeout: 45000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'boss-settings-validation-'));
  const { app, runtime } = createApp(dir);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const browser = await puppeteer.launch({ executablePath: findBrowser(), headless: true });
  try {
    const page = await browser.newPage();
    const saved = runtime.settingsStore.config();
    await page.goto(url, { waitUntil: 'networkidle0' });
    await page.click('[data-view="settings"]');
    await page.waitForSelector('#settings-form');
    const cases: Array<[string, string | boolean, string]> = [
      ['#min-salary', '-1', '月薪下限 / K须为 0–500'],
      ['#max-salary', '501', '月薪上限 / K须为 0–500'],
      ['#min-salary', '31', '月薪下限不能高于上限'],
      ['#max-inactive-days', '366', '不活跃过滤 / 天须为 0–365'],
      ['#auto-scan-limit', '0', '单次筛选读取 JD 上限须为'],
      ['#read-interval', '2.1', '以 0.5 为单位'],
      ['#greeting-interval', '7', '批量打招呼间隔 / 秒须为 8–120'],
      ['#batch-limit', '51', '单次批量打招呼上限须为 1–50'],
      ['#poll-seconds', '3601', '回复检查间隔 / 秒须为 30–3600'],
      ['#cities', '不存在的城市', '目标城市无法识别'],
      ['#jd-excludes', '词'.repeat(101), '每个 JD 排除关键词不能超过 100'],
      ['#profile', '字'.repeat(30001), '简历事实不能超过 30000'],
      ['#profile-confirmed', true, '简历事实为空'],
      ['#default-greeting', '字'.repeat(501), '手动招呼模板不能超过 500'],
      ['#resume-name', '字'.repeat(201), '附件简历名称不能超过 200'],
      ['#auto-resume', true, '开启自动发简历前，请填写'],
      ['#ai-url', 'invalid-url', '兼容接口基础地址」格式无效'],
      ['#ai-url', 'http://example.com/v1', '兼容接口基础地址须使用 HTTPS'],
      ['#ai-enabled', true, '开启 AI 后须填写兼容接口基础地址和模型名称'],
      ['#recruiting-agent-url', 'http://example.com/agent', '邮箱查询 Agent 地址须使用 HTTPS'],
      ['#recruiting-agent-token', 'x'.repeat(4097), '访问令牌不能超过 4096'],
    ];
    for (const [selector, value, message] of cases) {
      const before = await page.$eval(selector, (field, next) => {
        const input = field as HTMLInputElement;
        const previous = typeof next === 'boolean' ? input.checked : input.value;
        if (typeof next === 'boolean') input.checked = next;
        else input.value = next;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return previous;
      }, value);
      await page.waitForFunction(message => {
        const toast = document.querySelector<HTMLElement>('#toast');
        return !toast?.hidden && toast?.textContent?.includes(message) && document.querySelector('#settings-status')?.textContent?.includes(message);
      }, { timeout: 3000 }, message);
      assert.deepEqual(runtime.settingsStore.config(), saved, selector);
      await page.$eval(selector, (field, previous) => {
        const input = field as HTMLInputElement;
        if (typeof previous === 'boolean') input.checked = previous;
        else input.value = previous;
      }, before);
    }
  } finally { await browser.close(); await runtime.close(); await new Promise<void>(resolve => server.close(() => resolve())); removeTestDir(dir); }
});

test('settings autosave recovers after a local service restart without discarding the draft', { timeout: 30000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'boss-settings-session-'));
  let current = createApp(dir);
  const server = createServer((req, res) => current.app(req, res));
  server.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const browser = await puppeteer.launch({ executablePath: findBrowser(), headless: true });
  try {
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: 'networkidle0' });
    await page.click('[data-view="settings"]');
    await page.waitForSelector('#auto-scan-limit');
    const oldToken = current.token;
    await current.runtime.close();
    current = createApp(dir);
    assert.notEqual(current.token, oldToken);

    const expired = page.waitForResponse(response => response.url() === url + '/api/settings' && response.status() === 403);
    await page.click('#auto-scan-limit');
    await page.keyboard.down('Control');
    await page.keyboard.press('A');
    await page.keyboard.up('Control');
    await page.keyboard.press('Backspace');
    await page.type('#auto-scan-limit', '500');
    await expired;
    await page.waitForFunction(() => document.querySelector('#settings-status')?.textContent === '设置已自动保存', { timeout: 5000 });
    assert.equal(current.runtime.store.config().autoScanLimit, 500);
    assert.equal(await page.$eval('#auto-scan-limit', field => (field as HTMLInputElement).value), '500');

    const wrongMode = await fetch(url + '/api/settings', {
      method: 'POST', headers: { 'X-Session-Token': current.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'demo', config: { ...current.runtime.store.config(), autoScanLimit: 99 } }),
    });
    assert.equal(wrongMode.ok, false);
    assert.equal(current.runtime.store.config().autoScanLimit, 500);
  } finally {
    await browser.close();
    await current.runtime.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    removeTestDir(dir);
  }
});

test('recruiting email Agent looks up visible jobs, validates evidence and reuses cached results', { timeout: 30000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'boss-recruiting-agent-'));
  const { app, runtime, token } = createApp(dir);
  const submitted: unknown[] = [];
  const auth: Array<string | undefined> = [];
  const agent = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString()) as {
      companies: { ref: number; company: string; jobs: { ref: number; title: string }[] }[];
    };
    submitted.push(body);
    auth.push(request.headers.authorization);
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ companies: body.companies.map(company => ({
      ref: company.ref,
      officialDomain: company.company === '示例科技' ? 'example.com' : null,
      companyEmail: company.company === '示例科技'
        ? { email: 'careers@example.com', sourceUrl: 'https://example.com/careers', evidence: '人才招聘：careers@example.com' }
        : null,
      jobEmails: company.jobs.filter(job => job.title === '后端工程师').map(job => ({
        ref: job.ref, email: 'engineering@example.com',
        sourceUrl: submitted.length === 1 ? 'https://example.com.invalid/backend' : 'https://jobs.example.com/backend',
        evidence: '后端工程师投递：engineering@example.com',
      })),
    })) }));
  });
  agent.listen(0, '127.0.0.1');
  const server = app.listen(0, '127.0.0.1');
  await Promise.all([agent, server].map(instance => new Promise<void>(resolve => instance.once('listening', resolve))));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const agentUrl = `http://127.0.0.1:${(agent.address() as { port: number }).port}/recruiting-email`;
  const browser = await puppeteer.launch({ executablePath: findBrowser(), headless: true });
  try {
    const common = { company: '示例科技', recruiter: '仅限本地', description: '长期岗位内部详情', location: '杭州·余杭区', salary: '20-25K' };
    const add = (key: string, title: string, fields = {}) => runtime.real.add({ ...common, ...fields, title, url: `https://www.zhipin.com/job_detail/${key}.html` });
    const backend = add('backend', '后端工程师');
    const qa = add('qa', '测试工程师');
    const missing = add('missing', '数据工程师', { company: '另一家公司' });
    const excluded = add('excluded', '超出薪资', { salary: '35K' });
    const headers = { 'X-Session-Token': token, 'Content-Type': 'application/json' };
    const assertExcluded = await fetch(url + '/api/jobs/recruiting-email', {
      method: 'POST', headers, body: JSON.stringify({ ids: [excluded.id] }),
    });
    assert.equal(assertExcluded.status, 400);
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: 'networkidle0' });
    await page.click('[data-action="lookup-recruiting-email"]');
    await page.waitForSelector('#recruiting-agent-url');
    await page.type('#recruiting-agent-url', agentUrl);
    await page.type('#recruiting-agent-token', 'fixture-agent-token');
    await page.waitForFunction(() => document.querySelector('#settings-status')?.textContent === '设置已自动保存');
    await page.click('[data-view="board"]');
    await page.waitForSelector('[data-action="lookup-recruiting-email"]');
    await page.click('[data-action="lookup-recruiting-email"]');
    await page.waitForFunction(() => document.querySelector('.email-lookup-status')?.textContent?.includes('缺少匹配的官方网址'));
    assert.equal(runtime.real.recruitingEmails().size, 0);
    await page.click('[data-action="lookup-recruiting-email"]');
    await page.waitForFunction(() => document.querySelector('.email-lookup-status')?.textContent?.includes('3/3'));
    assert.equal(auth[1], 'Bearer fixture-agent-token');
    assert.deepEqual(submitted[1], { companies: [
      { ref: 0, company: '另一家公司', city: '杭州', jobs: [{ ref: 0, title: '数据工程师' }] },
      { ref: 1, company: '示例科技', city: '杭州', jobs: [{ ref: 0, title: '测试工程师' }, { ref: 1, title: '后端工程师' }] },
    ] });
    assert.match(await page.$eval(`[data-select="${backend.id}"] .recruiting-email`, el => el.textContent || ''), /岗位投递邮箱.*engineering@example\.com/s);
    assert.match(await page.$eval(`[data-select="${qa.id}"] .recruiting-email`, el => el.textContent || ''), /公司通用招聘邮箱.*careers@example\.com/s);
    assert.match(await page.$eval(`[data-select="${missing.id}"] .recruiting-email`, el => el.textContent || ''), /未找到/);
    await page.$eval(`[data-select="${backend.id}"] .job-title`, element => (element as HTMLElement).click());
    await page.waitForSelector('#job-detail .recruiting-email', { timeout: 5000 });
    assert.match(await page.$eval('#job-detail .recruiting-email', el => el.textContent || ''), /后端工程师投递/);
    const again = page.waitForResponse(response => response.url().endsWith('/api/jobs/recruiting-email') && response.ok(), { timeout: 5000 });
    await page.$eval('[data-action="lookup-recruiting-email"]', button => (button as HTMLButtonElement).click());
    await again;
    assert.equal(submitted.length, 2);
    assert.equal(runtime.real.events().filter(event => ['greeted', 'resume_sent'].includes(String(event.kind))).length, 0);
    const snapshot = await (await fetch(url + '/api/state', { headers })).text();
    assert.equal(snapshot.includes('fixture-agent-token'), false);
    await page.setViewport({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  } finally {
    await browser.close();
    await runtime.close();
    await Promise.all([agent, server].map(instance => new Promise<void>(resolve => instance.close(() => resolve()))));
    removeTestDir(dir);
  }
});
test('compatible browser mode runs through debugger statements and reports a top-level blank redirect', { timeout: 30000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'boss-compatible-')); const manager = new BrowserManager(dir);
  try {
    await manager.launch(true, '', true);
    const page = await manager.current();
    await page.setRequestInterception(true);
    page.on('request', request => { void request.respond({ status: 200, contentType: 'text/html', body: '<html><body><script>debugger;document.body.setAttribute("data-ready","yes")</script><h1>Login fixture ready</h1></body></html>' }); });
    await page.goto('https://www.zhipin.com/test', { waitUntil: 'domcontentloaded' });
    await manager.waitForContent();
    assert.equal(await page.$eval('body', body => body.getAttribute('data-ready')), 'yes');
    assert.equal(manager.status().compatibility, true);
    await page.goto('about:blank');
    assert.match(manager.status().warning, /空白/);
    assert.ok(manager.diagnostics.some(event => event.kind === 'navigation' && event.detail === 'about:blank'));
  } finally { await manager.close(); removeTestDir(dir); }
});

test('workbench handles 403 notice, multi-tab settings, district search, report dedupe, reply draft, focus and 200-email cap', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'boss-ux-fixes-'));
  const { app, runtime, token } = createApp(dir);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const browser = await puppeteer.launch({ executablePath: findBrowser(), headless: true });
  try {
    // 1. 403 access restriction & recovery time banner + >200 email lookup frontend intercept
    for (let i = 1; i <= 205; i++) {
      runtime.real.add({
        url: `https://www.zhipin.com/job_detail/bulk-${i}.html`,
        title: `Python 工程师 ${i}`, company: `公司 ${i}`, recruiter: `招聘者 ${i}`,
        salary: '20-25K', location: '杭州·余杭区', description: 'Python 长期岗位',
      });
    }
    runtime.real.saveScreenReport({
      startedAt: new Date().toISOString(),
      reviewedJobIds: runtime.real.jobs().map(j => j.id),
      excluded: [],
      restriction: { reason: '访问受限', source: '错误页', status: 403, recoveryAt: '2026-12-11 13:35' },
    });
    // Reload AutoApply so it picks up the saved restriction report as on startup.
    await runtime.switchAccount('secondary');
    await runtime.switchAccount('primary');

    const page1 = await browser.newPage();
    page1.setDefaultTimeout(15000);
    let emailRequests = 0;
    page1.on('request', req => { if (req.url().endsWith('/api/jobs/recruiting-email')) emailRequests++; });
    await page1.goto(url, { waitUntil: 'networkidle0' });
    await page1.waitForSelector('[data-action="lookup-recruiting-email"]');
    assert.equal(await page1.$eval('#mode-notice', el => (el as HTMLElement).hidden), false);
    assert.match(await page1.$eval('#mode-notice', el => el.textContent || ''), /BOSS 403 访问受限.*2026-12-11 13:35/);
    assert.match(await page1.$eval('#connection-status', el => el.textContent || ''), /访问受限/);
    assert.equal(await page1.$eval('[data-action="lookup-recruiting-email"]', btn => (btn as HTMLButtonElement).disabled), true);
    assert.match(await page1.$eval('.email-lookup-status', el => el.textContent || ''), /一次最多查询 200 个/);
    assert.equal(emailRequests, 0);
    // Selecting 1 job re-enables email lookup for that 1 job.
    await page1.click('.job-row input[type="checkbox"]');
    assert.equal(await page1.$eval('[data-action="lookup-recruiting-email"]', btn => (btn as HTMLButtonElement).disabled), false);

    // 2. Multi-tab settings: disjoint edits merge instead of overwriting; same-field stale write gets 409 conflict
    const page2 = await browser.newPage();
    page2.setDefaultTimeout(15000);
    await page2.goto(url, { waitUntil: 'networkidle0' });
    await page2.click('[data-view="settings"]');
    await page2.waitForSelector('#batch-limit');
    await page1.bringToFront();
    await page1.click('[data-view="settings"]');
    await page1.waitForSelector('#keywords');
    await page1.$eval('#keywords', el => { (el as HTMLInputElement).value = 'Rust'; el.dispatchEvent(new Event('input', { bubbles: true })); });
    await page1.waitForFunction(() => document.querySelector('#settings-status')?.textContent === '设置已自动保存', { polling: 100 });
    // Immediately edit a different field in Tab 2 before Tab 2 polls.
    await page2.bringToFront();
    await page2.$eval('#batch-limit', el => { (el as HTMLInputElement).value = '12'; el.dispatchEvent(new Event('input', { bubbles: true })); });
    await page2.waitForFunction(() => document.querySelector('#settings-status')?.textContent === '设置已自动保存', { polling: 100 });
    assert.deepEqual(runtime.settingsStore.config().keywords, ['Rust'], 'Tab 2 must not overwrite Tab 1 keywords');
    assert.equal(runtime.settingsStore.config().batchLimit, 12, 'Tab 2 batchLimit is saved');
    assert.equal(await page2.$eval('#keywords', el => (el as HTMLInputElement).value), 'Rust', 'Tab 2 syncs Tab 1 change');
    const staleVersion = (await (await fetch(`${url}/api/state`, { headers: { 'X-Session-Token': token } })).json() as { configVersion: string; config: unknown });
    runtime.settingsStore.saveConfig({ ...runtime.settingsStore.config(), keywords: ['Go'] });
    const conflict = await fetch(`${url}/api/settings`, {
      method: 'POST',
      headers: { 'X-Session-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'real', account: 'primary', baseVersion: staleVersion.configVersion, baseConfig: staleVersion.config, config: { ...(staleVersion.config as object), keywords: ['Java'] } }),
    });
    assert.equal(conflict.status, 409);
    assert.deepEqual(runtime.settingsStore.config().keywords, ['Go']);
    await page2.close();
    await page1.bringToFront();

    // 3. Demo mode: district direct search, no duplicate in candidate & report, AI reply draft survives polling, focus survives refresh
    await page1.click('[data-view="board"]');
    await page1.click('[data-action="demo"]');
    await page1.waitForFunction(() => document.querySelector('#mode-notice')?.textContent?.includes('本地演示：'), { timeout: 20000 });
    await page1.waitForSelector('#districts');
    const demoHtml = runtime.site!.html.bind(runtime.site);
    const districtByPage: Record<string, string> = {
      '/job_detail/demo-python.html': '杭州·余杭区',
      '/job_detail/demo-tools.html': '杭州·西湖区',
      '/job_detail/demo-data.html': '杭州·滨江区',
    };
    runtime.site!.html = pageUrl => demoHtml(pageUrl).replace('上海·徐汇区', districtByPage[pageUrl.pathname] || '上海·徐汇区');
    // Type district and directly click 搜索并筛选 without clicking 应用.
    await page1.type('#districts', '上城区');
    await page1.click('#page-title'); // blur input so polling runs while not editing
    await new Promise(resolve => setTimeout(resolve, 2300));
    assert.equal(await page1.$eval('#districts', el => (el as HTMLInputElement).value), '上城区', 'polling keeps unapplied district draft');
    await page1.click('[data-action="screen"]');
    await page1.waitForFunction(() => document.querySelector('.candidate-summary')?.textContent?.includes('筛选完成 · 共 0 个岗位'));
    assert.deepEqual(runtime.store.config().districts, ['上城区']);
    assert.equal(await page1.$$eval('[data-report-rule="区县不匹配"] li', rows => rows.length), 3);

    // Relax districts to 余杭区，西湖区: 2 jobs move to candidates and MUST leave #screen-report (0 overlap).
    await page1.$eval('#districts', el => { (el as HTMLInputElement).value = '余杭区，西湖区'; el.dispatchEvent(new Event('input', { bubbles: true })); });
    await page1.click('#search-filters-form button');
    await page1.waitForFunction(() => document.querySelectorAll('.job-row').length === 2);
    assert.equal(await page1.$$eval('#screen-report li', rows => rows.length), 1, 'restored candidates are removed from the exclusion report');

    // Focus preservation during auto-refresh when server state mutates.
    const firstCheck = await page1.$eval('.job-row input[data-check]', el => (el as HTMLInputElement).dataset.check!);
    await page1.$eval(`input[data-check="${firstCheck}"]`, el => (el as HTMLElement).focus());
    runtime.store.event(null, 'screen_test', '触发轮询重绘');
    await new Promise(resolve => setTimeout(resolve, 2300));
    assert.equal(await page1.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset?.check), firstCheck, 'polling preserves keyboard focus');

    // AI reply draft survives 2-second auto-refresh polling.
    const aiMock = createServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: '您好，到岗时间【待确认】，方便先电话沟通。' } }] }));
    });
    aiMock.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => aiMock.once('listening', resolve));
    const aiUrl = `http://127.0.0.1:${(aiMock.address() as { port: number }).port}/v1`;
    try {
      const saveAi = await fetch(`${url}/api/settings`, {
        method: 'POST',
        headers: { 'X-Session-Token': token, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'demo', account: 'primary',
          config: { ...runtime.settingsStore.config(), ai: { enabled: true, baseUrl: aiUrl, model: 'mock-model' } },
          apiKey: 'mock-key',
        }),
      });
      assert.equal(saveAi.status, 200);
      const job = runtime.store.get(firstCheck);
      runtime.store.update(job.id, { state: 'reply_review', contactConfirmed: true, lastIncoming: 'fp-1', lastMessage: '请问什么时候可以到岗？' });
      await page1.click('[data-view="submitted"]');
      await page1.waitForSelector(`[data-select="${job.id}"]`);
      await page1.click(`[data-select="${job.id}"]`);
      await page1.waitForSelector('[data-action="reply-draft"]');
      await page1.click('[data-action="reply-draft"]');
      await page1.waitForFunction(() => (document.querySelector('#reply-draft')?.textContent?.trim().length || 0) > 0);
      const suggestion = await page1.$eval('#reply-draft', el => el.textContent || '');
      assert.match(suggestion, /到岗时间【待确认】/);
      runtime.store.event(null, 'screen_test', '回复页轮询重绘');
      await new Promise(resolve => setTimeout(resolve, 2300));
      assert.equal(await page1.$eval('#reply-draft', el => el.textContent || ''), suggestion, 'reply draft survives polling re-render');
    } finally {
      aiMock.closeAllConnections?.();
      await new Promise<void>(resolve => aiMock.close(() => resolve()));
    }

    // 4. Duplicate recipient highlighting on greet-selected: marks matching groups, clears live on uncheck, and supports one-click dedupe
    const d1 = runtime.store.add({ url: 'https://www.zhipin.com/job_detail/dup-a1.html', title: 'Agent 架构师 A1', company: '同心科技', recruiter: '赵女士', salary: '20-28K', location: '杭州·余杭区', description: 'Python Agent 长期岗位' });
    const d2 = runtime.store.add({ url: 'https://www.zhipin.com/job_detail/dup-a2.html', title: 'Agent 开发 A2', company: '同心科技', recruiter: '赵女士', salary: '20-28K', location: '杭州·余杭区', description: 'Python Agent 长期岗位' });
    const d3 = runtime.store.add({ url: 'https://www.zhipin.com/job_detail/dup-b1.html', title: 'AI 工程师 B1', company: '星河智能', recruiter: '钱先生', salary: '20-28K', location: '杭州·西湖区', description: 'Python AI 长期岗位' });
    const d4 = runtime.store.add({ url: 'https://www.zhipin.com/job_detail/dup-b2.html', title: 'AI 研发 B2', company: '星河智能', recruiter: '钱先生', salary: '20-28K', location: '杭州·西湖区', description: 'Python AI 长期岗位' });
    runtime.store.saveScreenReport({ startedAt: new Date().toISOString(), reviewedJobIds: [d1.id, d2.id, d3.id, d4.id], excluded: [] });
    runtime.store.saveConfig({ ...runtime.store.config(), districts: [], batchLimit: 10 });
    await runtime.switchMode('demo');
    await page1.click('[data-view="board"]');
    await page1.click('[data-action="refresh"]');
    await page1.waitForSelector(`input[data-check="${d1.id}"]`);
    for (const id of [d1.id, d2.id, d3.id, d4.id]) await page1.click(`input[data-check="${id}"]`);
    await page1.click('[data-action="greet-selected"]');
    await page1.waitForSelector('.duplicate-banner');
    assert.equal(await page1.$$eval('.job-row.duplicate-recipient', rows => rows.length), 4, 'all 4 duplicate rows are highlighted');
    assert.equal(await page1.$$eval('.duplicate-group-chip', chips => chips.length), 2, '2 duplicate recipient groups are shown');
    assert.match(await page1.$eval('#toast', el => el.textContent || ''), /同心科技 · 赵女士/);
    // Unchecking one job in Group 1 immediately clears Group 1 highlights while keeping Group 2 highlighted.
    await page1.click(`input[data-check="${d2.id}"]`);
    assert.equal(await page1.$$eval('.job-row.duplicate-recipient', rows => rows.length), 2);
    assert.equal(await page1.$$eval('.duplicate-group-chip', chips => chips.length), 1);
    // One-click dedupe removes the remaining duplicate and clears the banner.
    await page1.click('[data-action="dedupe-selected"]');
    assert.equal(await page1.$('.duplicate-banner'), null);
    assert.equal(await page1.$$eval('.job-row.duplicate-recipient', rows => rows.length), 0);
    assert.equal(await page1.$$eval('input[data-check]:checked', boxes => boxes.length), 2);
  } finally {
    await browser.close();
    await runtime.close();
    server.closeAllConnections?.();
    await new Promise<void>(resolve => server.close(() => resolve()));
    removeTestDir(dir);
  }
});
