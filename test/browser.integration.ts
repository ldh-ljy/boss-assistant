import { test } from 'node:test';
import assert from 'node:assert/strict';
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
    await page.click('[data-action="demo"]');
    await page.waitForFunction(() => document.querySelector('#mode-notice')?.textContent?.includes('本地演示：'), { timeout: 20000 });
    assert.equal(await page.$$('.job-row').then(v => v.length), 3);
    const demoHtml = runtime.site!.html.bind(runtime.site);
    const districtByPage: Record<string, string> = {
      '/job_detail/demo-python.html': '杭州·余杭区',
      '/job_detail/demo-tools.html': '杭州·西湖区',
      '/job_detail/demo-data.html': '杭州·滨江区',
    };
    runtime.site!.html = pageUrl => demoHtml(pageUrl).replace('上海·徐汇区', districtByPage[pageUrl.pathname] || '上海·徐汇区');
    await page.type('#districts', '上城区');
    await page.click('#district-form button');
    await page.waitForFunction(() => document.querySelector('.candidate-summary')?.textContent?.includes('共 0 个岗位'));
    assert.deepEqual(runtime.store.config().districts, ['上城区']);
    await page.click('[data-action="screen"]');
    await page.waitForFunction(() => document.querySelector('.candidate-summary')?.textContent?.includes('筛选完成 · 共 0 个岗位'));
    assert.ok(runtime.store.jobs().every(job => job.state === 'filtered'));
    assert.equal(await page.$$eval('[data-report-rule="区县不匹配"] li', rows => rows.length), 3);
    await page.$eval('#districts', el => (el as HTMLInputElement).value = '【余杭区，西湖区】');
    await page.click('#district-form button');
    await page.waitForFunction(() => document.querySelectorAll('.job-row').length === 2);
    assert.deepEqual(runtime.store.config().districts, ['余杭区', '西湖区']);
    const previousScreen = await page.$eval('#screen-report', element => (element as HTMLElement).dataset.started);
    await page.click('[data-action="screen"]');
    await page.waitForFunction(started => (document.querySelector('#screen-report') as HTMLElement)?.dataset.started !== started
      && document.querySelector('.candidate-summary')?.textContent?.includes('筛选完成 · 共 2 个岗位'), {}, previousScreen);
    const locations = await page.$$eval('.job-row .job-company', rows => rows.map(row => row.textContent || ''));
    assert.ok(locations.some(location => location.includes('余杭区')));
    assert.ok(locations.some(location => location.includes('西湖区')));
    assert.equal(await page.$$eval('[data-report-rule="区县不匹配"] li', rows => rows.length), 1);
    await page.$eval('#districts', el => (el as HTMLInputElement).value = '');
    await page.click('#district-form button');
    await page.waitForFunction(() => document.querySelectorAll('.job-row').length === 3);
    assert.match(await page.$eval('.job-activity', el => el.textContent || ''), /刚刚活跃/);
    assert.equal(runtime.site!.sent, 0, 'screening sends no greetings');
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
    await page.click('[data-view="board"]');
    assert.equal(await page.$$('.job-row').then(v => v.length), 2);
    await page.setViewport({ width: 390, height: 844 });
    await page.screenshot({ path: join(out, 'mobile.png'), fullPage: true });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await runtime.close(); await new Promise<void>(resolve => server.close(() => resolve())); removeTestDir(dir); }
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
