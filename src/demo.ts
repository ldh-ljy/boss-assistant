import type { HTTPRequest, Page } from 'puppeteer-core';
import { BrowserManager } from './browser.js';
import { configSchema, type Config } from './types.js';

export const DEMO_JOBS = [
  { key: 'demo-python', title: 'Python 自动化工程师', company: '示例科技（演示）', recruiter: '陈女士', salary: '15–25K', description: '使用 Python、浏览器自动化与 SQL 完成业务流程自动化。重视代码质量与需求沟通。' },
  { key: 'demo-tools', title: '内部工具开发工程师', company: '示例软件（演示）', recruiter: '李先生', salary: '18–28K', description: '使用 TypeScript、Node.js 和数据库开发内部工具，理解 AI 接入和异步任务。' },
  { key: 'demo-data', title: '数据运营专员', company: '示例数据（演示）', recruiter: '周女士', salary: '10–15K', description: '整理业务数据并使用 Excel 和 SQL 分析运营指标，推动跨部门协作。' },
];
interface DemoChat { greeting: boolean; incoming: string[]; resumes: string[] }
const escape = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
export function demoConfig(config: Config): Config {
  return configSchema.parse({ ...config, selectors: {
    jobCard: '.job-card-box', jobLink: 'a.job-name', jobTitle: '.demo-title', company: '.company-name', recruiter: '.boss-name', recruiterActivity: '.demo-activity', description: '.job-sec-text', salary: '.salary', location: '.demo-location',
    startChat: '.btn-startchat', input: '#chat-input', send: '.send-message', chatIdentity: '.chat-header', chatListItem: '.chat-list-item',
    incoming: '.received .text', outgoing: '.sent .text', sentResume: '.sent .resume-card', resumeButton: '[aria-label="发送简历"]',
    resumeDialog: '[role="dialog"]', resumeItem: '.resume-item', resumeConfirm: '.confirm-resume', challenge: '.never-challenge', greetingSent: '.greet-confirm',
  } });
}
export class DemoSite {
  chats = new Map<string, DemoChat>();
  sent = 0;
  constructor(readonly manager: BrowserManager, readonly config: () => Config) {}
  chat(key: string) { if (!this.chats.has(key)) this.chats.set(key, { greeting: false, incoming: [], resumes: [] }); return this.chats.get(key)!; }
  addReply(key: string, message: string) {
    if (!DEMO_JOBS.some(j => j.key === key) || !this.chat(key).greeting) throw new Error('请先执行该演示岗位的打招呼');
    this.chat(key).incoming.push(message);
  }
  private async intercept(request: HTTPRequest) {
    const url = new URL(request.url());
    if (url.hostname !== 'www.zhipin.com') { await request.abort(); return; }
    if (url.pathname === '/demo-event') {
      const data = JSON.parse(request.postData() || '{}');
      const job = DEMO_JOBS.find(j => j.key === data.key);
      if (!job) { await request.respond({ status: 400, body: '{}' }); return; }
      const chat = this.chat(job.key);
      if (data.type === 'greet') { chat.greeting = true; this.sent++; }
      if (data.type === 'resume' && chat.incoming.length) { chat.resumes.push(this.config().resumeName); this.sent++; }
      await request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
      return;
    }
    await request.respond({ status: 200, contentType: 'text/html; charset=utf-8', body: this.html(url) });
  }
  async install(page: Page) {
    await page.setRequestInterception(true);
    page.on('request', request => { void this.intercept(request).catch(() => request.abort().catch(() => {})); });
  }
  async launch(headless = true, browserPath = '') {
    await this.manager.launch(headless, browserPath);
    await this.install(this.manager.page!);
    await this.manager.page!.goto('https://www.zhipin.com/demo-jobs', { waitUntil: 'domcontentloaded' });
  }
  html(url: URL) {
    const key = url.searchParams.get('bossId') || url.pathname.match(/\/job_detail\/(demo-[\w-]+)\.html/)?.[1];
    const job = DEMO_JOBS.find(j => j.key === key);
    const shell = (content: string) => `<!doctype html><html lang="zh-CN"><meta charset="UTF-8"><title>BOSS 流程演示</title><style>body{background:#f3f6f5;font:16px system-ui;color:#20382e;margin:40px auto;max-width:900px}main{padding:32px;background:white;border-radius:18px}button,a{padding:12px;margin:8px;cursor:pointer}header{color:#26795e}.chat-header{padding:16px;border-bottom:1px solid #ddd}.sent{text-align:right;padding:12px}.received{padding:12px;background:#eaf4ef}.resume-card{display:inline-block;background:#e1f1ee;padding:16px} [role=dialog]{padding:30px;border:2px solid #26795e}textarea{width:80%;height:60px}</style><header>本地演示 · 网络请求已拦截，不连接招聘平台</header><main>${content}</main></html>`;
    if (!job) {
      const query = (url.searchParams.get('query') || '').trim().toLowerCase();
      const jobs = DEMO_JOBS.filter(j => `${j.title} ${j.description}`.toLowerCase().includes(query));
      return shell(`<h1>演示职位</h1>${jobs.length ? `<ul>${jobs.map(j => `<li class="job-card-box"><a class="job-name" href="/job_detail/${j.key}.html">${escape(j.title)}</a><span>${escape(j.company)}</span></li>`).join('')}</ul>` : '<p>暂无相关职位</p>'}`);
    }
    const chat = this.chat(job.key);
    const script = `<script>const key=${JSON.stringify(job.key)};async function event(type){await fetch('/demo-event',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({key,type})})}async function greet(){await event('greet');location.href='/web/geek/chat?bossId='+key}function resume(){document.querySelector('#picker').hidden=false}async function sendResume(){if(!document.querySelector('#choose').checked)return;await event('resume');location.reload()}</script>`;
    if (url.pathname.startsWith('/job_detail/')) return shell(`<h1 class="demo-title">${escape(job.title)}</h1><p class="company-name">${escape(job.company)}</p><p class="boss-name">${escape(job.recruiter)}</p><span class="demo-activity">刚刚活跃</span><p class="salary">${escape(job.salary)}</p><p class="demo-location">上海·徐汇区</p><div class="job-sec-text">${escape(job.description)}</div><button class="btn-startchat" onclick="greet()">${chat.greeting ? '继续沟通' : '立即沟通'}</button>${script}`);
    return shell(`<div class="chat-header">${escape(job.company)} · ${escape(job.recruiter)} · ${escape(job.title)}</div>
      <div id="messages">${chat.greeting ? '<div class="sent"><div class="text">您好，我对这个职位很感兴趣，希望进一步沟通。</div></div>' : ''}
      ${chat.incoming.map(v => `<div class="received"><div class="text">${escape(v)}</div></div>`).join('')}
      ${chat.resumes.map(v => `<div class="sent"><div class="resume-card">${escape(v)}</div></div>`).join('')}</div>
      <textarea id="chat-input"></textarea><button class="send-message">发送</button><button aria-label="发送简历" onclick="resume()" ${chat.incoming.length ? '' : 'disabled'}>发送简历</button>
      <section role="dialog" id="picker" hidden><label><input type="radio" id="choose" name="resume"><span class="resume-item">${escape(this.config().resumeName)}</span></label><button class="confirm-resume" onclick="sendResume()">确认发送</button></section>${script}`);
  }
}
