import { PatchrightAdapter } from '../src/patchright-adapter.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PatchrightManager } from '../src/patchright.js';
import { BrowserManager } from '../src/browser.js';
import { DemoSite, DEMO_JOBS, demoConfig } from '../src/demo.js';
import { Store } from '../src/store.js';
import { Runner } from '../src/runner.js';
import { removeTestDir } from './helpers.js';
import { AutoApply } from '../src/auto-apply.js';
import { AiService } from '../src/ai.js';
import { configSchema } from '../src/types.js';
import { readPlatformReceipt } from '../src/platform-receipt.js';

for (const resumeMode of ['picker', 'immediate', 'changed']) test(`Patchright greeting and resume flow: ${resumeMode}`, { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'boss-patchright-'));
  const manager = new PatchrightManager(dir), store = new Store(':memory:');
  store.saveConfig({ profile: 'Python 真实项目经历', profileConfirmed: true, resumeName: '演示简历.pdf' });
  const config = () => demoConfig(store.config());
  const site = new DemoSite(new BrowserManager(dir), config);
  const adapter = new PatchrightAdapter(manager, config);
  const runner = new Runner(store, adapter, config, fn => fn());
  try {
    await manager.launch(true);
    assert.equal(manager.context!.pages().length, 1, 'startup page is closed');
    await manager.context!.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin !== 'https://www.zhipin.com') { await route.abort(); return; }
      if (url.pathname === '/demo-event') {
        const data = request.postDataJSON(), chat = site.chat(data.key);
        if (data.type === 'greet') { chat.greeting = true; site.sent++; }
        if (data.type === 'resume' && chat.incoming.length) { chat.resumes.push(config().resumeName); site.sent++; }
        await route.fulfill({ json: { ok: true } }); return;
      }
      let body = site.html(url);
      if (resumeMode === 'immediate') body = body.replace("function resume(){document.querySelector('#picker').hidden=false}", "async function resume(){await event('resume');location.reload()}");
      if (resumeMode === 'changed') body = body.replace("function resume(){document.querySelector('#picker').hidden=false}", "function resume(){document.querySelector('#picker').hidden=false;document.querySelector('.received .text').textContent='不用发简历'}");
      await route.fulfill({ contentType: 'text/html; charset=utf-8', body });
    });
    const source = DEMO_JOBS[0], url = `https://www.zhipin.com/job_detail/${source.key}.html`;
    const details = await adapter.inspect(url);
    assert.equal(details.company, source.company);
    const job = store.add({ ...details, url });
    await assert.rejects(runner.sendResume(job.id));
    runner.queue([job.id]); await runner.start();
    assert.equal(store.get(job.id).state, 'waiting_reply', store.get(job.id).note);
    assert.equal(site.sent, 1);
    site.addReply(source.key, '请发一份附件简历，谢谢');
    await manager.page!.reload({ waitUntil: 'domcontentloaded' });
    await runner.checkReplies();
    assert.equal(store.get(job.id).state, 'resume_ready', store.get(job.id).note);
    await runner.sendResume(job.id);
    if (resumeMode === 'changed') { assert.equal(site.sent, 1); assert.equal(store.get(job.id).state, 'uncertain'); return; }
    assert.equal(store.get(job.id).state, 'resume_sent', store.get(job.id).note);
    assert.equal(site.sent, 2);
    await assert.rejects(runner.sendResume(job.id));
    assert.equal(site.sent, 2);
    await manager.page!.goto(url);
    await assert.rejects(adapter.greet({ ...store.get(job.id), company: '错误公司' }, config(), () => {}), /不一致/);
    assert.equal(site.sent, 2, 'identity mismatch cannot send');
    await manager.close(); assert.equal(manager.connected, false);
    await manager.launch(true); assert.equal(manager.connected, true);
  } finally { runner.pause(); await manager.close(); store.close(); removeTestDir(dir); }
});

test('default BOSS greeting works with new recruiter heading, whitespace keywords, no profile or message configuration', { timeout: 30000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'boss-platform-receipt-'));
  const manager = new PatchrightManager(dir), store = new Store(':memory:');
  store.saveConfig({ keywords: ['agent开发'], defaultGreeting: '', ai: { enabled: true, baseUrl: '', model: '' } });
  const config = () => { const c = demoConfig(store.config()); return { ...c, selectors: { ...c.selectors, recruiter: configSchema.parse({}).selectors.recruiter } }; };
  const adapter = new PatchrightAdapter(manager, config), runner = new Runner(store, adapter, config, fn => fn());
  let sends = 0;
  try {
    await manager.launch(true);
    await manager.context!.route('**/*', async route => {
      if (new URL(route.request().url()).pathname === '/sent') { sends++; await route.fulfill({ json: { ok: true } }); return; }
      await route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<h1 class="demo-title">Agent 开发</h1><p class="company-name">示例公司</p><div class="job-boss-info"><h2>杨女士\n<span>在线</span></h2></div><div class="job-sec-text">Agent 开发，长期正式岗位</div><span class="salary">20-25K</span><button class="btn-startchat" onclick="greet()">立即沟通</button><script>async function greet(){await fetch('/sent');document.querySelector('button').textContent='继续沟通';document.body.insertAdjacentHTML('beforeend','<section class="dialog-container"><div>杨女士 · 示例公司 · 招聘者</div><span>已发送</span><div class="text">BOSS 中预先设置的招呼</div><textarea></textarea><button>发送</button></section>')}</script>` });
    });
    const url = 'https://www.zhipin.com/job_detail/platform-test.html';
    const fields = await adapter.inspect(url);
    assert.equal(fields.recruiter, '杨女士', 'online status is not part of the recipient name');
    const job = store.add({ ...fields, url });
    runner.queue([job.id]); await runner.start();
    assert.equal(store.get(job.id).state, 'waiting_reply', store.get(job.id).note);
    assert.match(store.get(job.id).note, /BOSS 已确认发送平台招呼/);
    assert.equal(sends, 1);
    assert.equal(await manager.page!.locator('textarea').inputValue(), '', 'no extra message is entered');
    await assert.rejects(adapter.greet(store.get(job.id), config(), () => {}), /不会重复联系/);
    assert.equal(sends, 1);
    assert.equal(await manager.page!.evaluate(readPlatformReceipt, { company: '其他公司', recruiter: '杨女士' }), false);
    await manager.page!.locator('.dialog-container span').evaluate(element => element.textContent = '待发送');
    assert.equal(await manager.page!.evaluate(readPlatformReceipt, { company: '示例公司', recruiter: '杨女士' }), false, 'draft text without a sent receipt is not success');
  } finally { runner.pause(); await manager.close(); store.close(); removeTestDir(dir); }
});

test('Patchright confirms BOSS greetings with and without a sent-message dialog and continues the batch', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'boss-sent-dialog-'));
  const manager = new PatchrightManager(dir), store = new Store(':memory:');
  const config = () => store.config();
  const adapter = new PatchrightAdapter(manager, config);
  const runner = new Runner(store, adapter, config, fn => fn());
  const sends: string[] = [];
  let confirmedReloads = 0;
  try {
    await manager.launch(true);
    await manager.context!.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== 'https://www.zhipin.com') { await route.abort(); return; }
      const key = url.pathname.match(/(first|second)/)?.[1] || '';
      if (url.pathname.startsWith('/sent/')) {
        sends.push(key);
        await route.fulfill({ json: { ok: true } });
        return;
      }
      if (key === 'first' && sends.includes(key)) confirmedReloads++;
      await route.fulfill({ contentType: 'text/html; charset=utf-8', body: `
        <div class="job-banner"><h1>开发工程师 ${key}</h1><span class="salary">20-30K</span>
        <a class="${key === 'first' && sends.includes(key) ? 'after-contact' : 'btn-startchat'}" href="#" onclick="greet();return false">${sends.includes(key) ? '继续沟通' : '立即沟通'}</a></div>
        <div class="company-name">示例公司 ${key}</div><div class="job-boss-info"><h2>招聘者 ${key}</h2></div>
        <div class="job-sec-text">长期开发岗位</div>
        <div class="result-overlay" hidden><div class="result-card"><h3>已向BOSS发送消息</h3><p>BOSS 已设置的打招呼语</p>
        <button onclick="this.closest('.result-overlay').hidden=true">留在此页</button><button onclick="fetch('/unexpected')">继续沟通</button></div></div>
        <script>async function greet(){await fetch('/sent/${key}');const button=document.querySelector('.btn-startchat');button.textContent='继续沟通';if(${key === 'second'})document.querySelector('.result-overlay').hidden=false;else button.className='after-contact';}</script>` });
    });
    const jobs = [];
    for (const key of ['first', 'second']) {
      const url = `https://www.zhipin.com/job_detail/${key}.html`;
      jobs.push(store.add({ ...await adapter.inspect(url), url }));
    }
    const job = jobs[1];
    const recipient = { company: job.company, recruiter: job.recruiter, jobUrl: job.url, startChat: config().selectors.startChat };
    assert.equal(await manager.page!.evaluate(readPlatformReceipt, recipient), false);
    await manager.page!.locator('.result-overlay').evaluate(element => element.removeAttribute('hidden'));
    assert.equal(await manager.page!.evaluate(readPlatformReceipt, recipient), false, 'the job button still says 立即沟通');
    await manager.page!.locator('.result-overlay').evaluate(element => element.setAttribute('hidden', ''));
    const ids = jobs.map(job => job.id);
    runner.queue(ids); await runner.start(ids);
    for (const job of jobs) assert.equal(store.get(job.id).state, 'waiting_reply', store.get(job.id).note);
    assert.deepEqual([...sends].sort(), ['first', 'second']);
    assert.equal(confirmedReloads, 1);
    assert.match(store.get(jobs[0].id).note, /刷新后仍显示/);
    assert.deepEqual([...store.submittedIds()].sort(), [...ids].sort());
    await assert.rejects(adapter.greet(store.get(jobs[1].id), config(), () => {}), /不会重复联系/);
    assert.equal(sends.length, 2);
  } finally { runner.pause(); await manager.close(); store.close(); removeTestDir(dir); }
});

test('Patchright verifies a delivered platform greeting after a slow chat redirect', { timeout: 35000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'boss-slow-greeting-'));
  const manager = new PatchrightManager(dir), store = new Store(':memory:');
  const config = () => store.config();
  const adapter = new PatchrightAdapter(manager, config);
  const runner = new Runner(store, adapter, config, fn => fn());
  const url = 'https://www.zhipin.com/job_detail/slow-greeting.html';
  let sends = 0;
  try {
    await manager.launch(true);
    await manager.context!.route('**/*', async route => {
      if (new URL(route.request().url()).origin !== 'https://www.zhipin.com') {
        await route.abort();
        return;
      }
      const path = new URL(route.request().url()).pathname;
      if (path === '/sent') { sends++; await route.fulfill({ json: { ok: true } }); return; }
      const body = path === '/web/geek/chat'
        ? `<div class="chat-conversation"><div class="base-info">杨女士 · 示例公司</div>
          <div class="message-item item-myself"><div class="message-content"><span class="text">平台默认招呼</span></div><span>送达</span></div></div>`
        : `<div class="job-banner"><h1>Agent 开发</h1><span class="salary">20-25K</span></div><p class="company-name">示例公司</p>
          <div class="job-boss-info"><h2>杨女士
          <span>在线</span></h2></div><div class="job-sec-text">Agent 开发，长期正式岗位</div>
          <a class="btn-startchat" href="#" onclick="greet();return false">立即沟通</a>
          <script>async function greet(){await fetch('/sent');setTimeout(() => location.href='/web/geek/chat', 13500)}</script>`;
      await route.fulfill({ contentType: 'text/html; charset=utf-8', body });
    });
    const job = store.add({ ...await adapter.inspect(url), url });
    runner.queue([job.id]); await runner.start();
    assert.equal(store.get(job.id).state, 'waiting_reply', store.get(job.id).note);
    assert.equal(store.get(job.id).chatUrl, 'https://www.zhipin.com/web/geek/chat');
    assert.equal(sends, 1);
  } finally { runner.pause(); await manager.close(); store.close(); removeTestDir(dir); }
});

test('Patchright stops JD screening when a detail page redirects to security verification', { timeout: 30000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'boss-verify-browser-'));
  const manager = new PatchrightManager(dir), store = new Store(':memory:');
  store.saveConfig({ keywords: ['Python'] });
  const config = () => demoConfig(store.config());
  const adapter = new PatchrightAdapter(manager, config);
  const runner = new Runner(store, adapter, config, fn => fn());
  const auto = new AutoApply(store, adapter, runner, config, fn => fn());
  let detailRequests = 0;
  try {
    await manager.launch(true);
    await manager.context!.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== 'https://www.zhipin.com') { await route.abort(); return; }
      if (url.pathname === '/web/geek/jobs') {
        await route.fulfill({ contentType: 'text/html', body: '<li class="job-card-box"><a class="job-name" href="/job_detail/verify-test.html">Python</a></li>' });
      } else if (url.pathname === '/job_detail/verify-test.html') {
        detailRequests++;
        await route.fulfill({ status: 302, headers: { Location: '/web/passport/zp/verify.html' } });
      } else {
        await route.fulfill({ contentType: 'text/html', body: '<h1>Security verification</h1>' });
      }
    });
    await auto.screen();
    assert.equal(detailRequests, 1, auto.status().message);
    assert.equal(auto.status().phase, 'error');
    assert.match(auto.status().message, /在浏览器窗口完成验证后重试/);
    assert.equal(auto.status().scanned, 0);
  } finally { auto.stop(); await auto.done; await manager.close(); store.close(); removeTestDir(dir); }
});

test('JD screening ignores restriction words in content and stops for a visible platform notice', { timeout: 30000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'boss-restriction-browser-'));
  const manager = new PatchrightManager(dir), store = new Store(':memory:');
  store.saveConfig({ keywords: ['Python'], autoScanLimit: 5, jdExcludedKeywords: [] });
  const config = () => store.config();
  const adapter = new PatchrightAdapter(manager, config);
  const runner = new Runner(store, adapter, config, fn => fn());
  const auto = new AutoApply(store, adapter, runner, config, fn => fn());
  const requested: string[] = [];
  const browse = (name: string) => 'https://www.zhipin.com/job_detail/' + name + '.html';
  const details = (name: string) => `<div class="job-banner"><h1>Python ${name}</h1><span class="salary">20-25K</span></div>
    <div class="company-name">示例公司</div><div class="boss-info"><span class="name">示例招聘者</span></div>
    <div class="job-sec-text"><span role="alert">处理访问异常、账号异常与操作过于频繁的告警</span></div>
    <div class="toast" hidden>今日沟通已达上限</div>`;
  try {
    await manager.launch(true);
    await manager.context!.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== 'https://www.zhipin.com') { await route.abort(); return; }
      const name = url.pathname.split('/').at(-1)!.replace(/\.html$/, '');
      if (url.pathname.startsWith('/job_detail/')) requested.push(name);
      const body = url.pathname === '/web/geek/jobs'
        ? ['first', 'second', 'limited', 'unvisited'].map(job => `<li class="job-card-box"><a href="${browse(job)}">Python</a></li>`).join('')
        : name === 'limited' ? details(name) + '<div role="alertdialog">操作过于频繁，请稍后再试</div>'
        : name === 'notice' ? details(name) + '<div role="alert">今日沟通次数已达上限</div>'
        : name === 'error' ? '<main><h1>访问异常</h1></main>'
        : name === 'captcha' ? '<div class="verify-wrap">安全验证</div>'
        : name === 'missing' ? '<main>暂时无法加载页面</main>'
        : details(name);
      await route.fulfill({ contentType: 'text/html; charset=utf-8', body });
    });
    await auto.screen();
    assert.deepEqual(requested, ['first', 'second', 'limited'], auto.status().message);
    assert.equal(auto.status().scanned, 2);
    assert.equal(auto.status().phase, 'error');
    assert.match(auto.status().message, /BOSS 弹窗提示「操作过于频繁」/);
    assert.match(String(store.events().find(event => event.kind === 'auto_stopped')?.detail), /操作过于频繁/);
    await assert.rejects(adapter.inspect(browse('notice')), /提示条提示「今日沟通已达上限」/);
    await assert.rejects(adapter.inspect(browse('error')), /错误页提示「访问异常」/);
    await assert.rejects(adapter.inspect(browse('captcha')), /安全验证/);
    await assert.rejects(adapter.inspect(browse('missing')), /页面无法识别.*未找到岗位标题/);
  } finally { auto.stop(); await auto.done; await manager.close(); store.close(); removeTestDir(dir); }
});

test('Patchright classifies 403 access restriction pages and navigation redirects with recovery time', { timeout: 30000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'boss-403-browser-'));
  const manager = new PatchrightManager(dir), store = new Store(':memory:');
  store.saveConfig({ keywords: ['Python'], autoScanLimit: 5, jdExcludes: [] });
  const config = () => store.config();
  const adapter = new PatchrightAdapter(manager, config);
  const runner = new Runner(store, adapter, config, fn => fn());
  const auto = new AutoApply(store, adapter, runner, config, fn => fn());
  const restrictedCard = `<main><div class="card"><div class="title">访问受限</div><p>抱歉，您暂时无法访问此页面</p>
    <p>您的账户存在异常行为，已暂时被限制访问！</p><p>将于 2026-12-11 13:35 恢复正常</p></div></main>`;
  try {
    await manager.launch(true);
    await manager.context!.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== 'https://www.zhipin.com') { await route.abort(); return; }
      if (url.pathname === '/web/geek/jobs') {
        await route.fulfill({ contentType: 'text/html; charset=utf-8', body: ['ok', 'redirect403'].map(k => `<li class="job-card-box"><a href="https://www.zhipin.com/job_detail/${k}.html">Python</a></li>`).join('') });
        return;
      }
      if (url.pathname === '/job_detail/ok.html') {
        await route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<div class="job-banner"><h1>Python 风控</h1><span class="salary">20-25K</span></div>
          <div class="company-name">示例公司</div><div class="boss-info"><span class="name">招聘者</span></div>
          <div class="job-sec-text">负责排查 403 访问受限与将于 2026-12-11 13:35 恢复正常的限流规则</div>` });
        return;
      }
      if (url.pathname === '/job_detail/redirect403.html') {
        await route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<script>setTimeout(() => location.replace('/web/common/403.html'), 20)</script>` });
        return;
      }
      if (url.pathname === '/web/common/403.html') {
        await route.fulfill({ status: 403, contentType: 'text/html; charset=utf-8', body: restrictedCard });
        return;
      }
      if (url.pathname === '/job_detail/direct403.html') {
        await route.fulfill({ status: 403, contentType: 'text/html; charset=utf-8', body: restrictedCard });
        return;
      }
      await route.fulfill({ status: 404, body: 'not found' });
    });
    await auto.screen();
    assert.equal(auto.status().scanned, 1, 'JD containing 403 words is not falsely rejected');
    assert.equal(auto.status().phase, 'error');
    assert.match(auto.status().message, /BOSS 403 访问受限.*将于 2026-12-11 13:35 恢复正常/);
    assert.doesNotMatch(auto.status().message, /Execution context/);
    assert.deepEqual(auto.status().restriction, { reason: '访问受限', source: '错误页', status: 403, recoveryAt: '2026-12-11 13:35' });
    assert.deepEqual(manager.status().restriction, { reason: '访问受限', source: '错误页', status: 403, recoveryAt: '2026-12-11 13:35' });
    await assert.rejects(adapter.inspect('https://www.zhipin.com/job_detail/direct403.html'), /BOSS 403 访问受限.*2026-12-11 13:35/);
  } finally { auto.stop(); await auto.done; await manager.close(); store.close(); removeTestDir(dir); }
});

test('one-click Patchright searches and reads full JD before filtering and greeting', { timeout: 60000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'boss-auto-browser-'));
  const manager = new PatchrightManager(dir), store = new Store(':memory:');
  store.saveConfig({ profile: 'Python TypeScript SQL 项目经验', profileConfirmed: true, keywords: ['Python', 'TypeScript', 'SQL'], districts: ['余杭区'], autoScanLimit: 3, batchLimit: 1 });
  const config = () => demoConfig(store.config()), ai = new AiService();
  const site = new DemoSite(new BrowserManager(dir), config);
  const adapter = new PatchrightAdapter(manager, config), runner = new Runner(store, adapter, config, fn => fn());
  const auto = new AutoApply(store, adapter, runner, config, fn => fn());
  const searches: string[] = [];
  try {
    await manager.launch(true);
    await manager.context!.route('**/*', async route => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin !== 'https://www.zhipin.com') { await route.abort(); return; }
      if (url.pathname === '/demo-event') {
        const data = request.postDataJSON();
        assert.equal(data.key, 'demo-data', 'excluded JD must never contact its HR');
        assert.equal(data.type, 'greet', 'no attachment before HR reply');
        site.chat(data.key).greeting = true; site.sent++;
        await route.fulfill({ json: { ok: true } }); return;
      }
      if (url.pathname === '/web/geek/jobs') searches.push(url.searchParams.get('query') || '');
      let body = site.html(url);
      if (url.pathname === '/web/geek/jobs') {
        body = body.replace(/<a class="job-name" href="([^"]+)">([^<]+)<\/a>/g, (_match, href, title) => `<span class="job-name" onclick="event.stopPropagation();document.querySelector('a.more-job-btn').href='${href}'">${title}</span>`);
        if (url.searchParams.get('query') === 'SQL') {
          body = body.replace('<ul>', `<ul><li class="job-card-box"><span class="job-name" onclick="event.stopPropagation();document.querySelector('a.more-job-btn').href='/job_detail/unavailable/'">失效的详情链接</span></li>`);
        }
        body = body.replace('</main>', '<a class="more-job-btn" href="/job_detail/demo-python.html">查看更多信息</a><script>document.querySelectorAll(".job-card-box").forEach(card=>card.onclick=()=>card.querySelector(".job-name").click())</script></main>');
      }
      if (url.pathname.startsWith('/job_detail/')) {
        body = body.replace('上海·徐汇区', '杭州').replace('</main>', '<div class="job-location"><div class="location-address">杭州余杭区文一西路</div></div></main>');
      }
      if (url.pathname.includes('/job_detail/demo-python')) body = body.replace(DEMO_JOBS[0].description, DEMO_JOBS[0].description + '工作要求。'.repeat(5000) + '驻场开发');
      if (url.pathname.includes('/job_detail/demo-tools')) body = body.replace(DEMO_JOBS[1].description, DEMO_JOBS[1].description + '短期外派项目');
      await route.fulfill({ contentType: 'text/html; charset=utf-8', body });
    });
    await auto.start((job, c) => ai.analyze(job, c)); auto.stop();
    assert.deepEqual(searches, ['Python', 'TypeScript', 'SQL']);
    assert.equal(site.sent, 1);
    assert.equal(store.jobs().filter(job => job.state === 'filtered').length, 2);
    assert.ok(store.jobs().find(job => job.url.includes('demo-python'))!.note.includes('驻场'), 'words past 20,000 characters still block contact');
    assert.equal(store.jobs().find(job => job.url.includes('demo-data'))!.state, 'waiting_reply');
    assert.equal(store.jobs().find(job => job.url.includes('demo-data'))!.workAddress, '杭州余杭区文一西路');
    assert.equal(auto.progress.greeted, 1);
    // Re-reading a JD immediately before click also protects manually approved jobs.
    const blocked = store.jobs().find(job => job.url.includes('demo-tools'))!;
    await assert.rejects(adapter.greet({ ...blocked, description: 'TypeScript 开发' }, config(), () => {}), /JD 命中排除词/);
    assert.equal(site.sent, 1);
  } finally { auto.stop(); await auto.done; await manager.close(); store.close(); removeTestDir(dir); }
});
