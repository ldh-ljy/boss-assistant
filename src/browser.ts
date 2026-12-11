import puppeteer, { type Browser, type Page, type CDPSession } from 'puppeteer-core';
import { existsSync, mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { readPlatformPageState } from './platform-page-state.js';
import { bossPageUrl, ReviewError, type PlatformRestriction, type Selectors } from './types.js';
import { createServer } from 'node:net';

async function reserveDebugPort(): Promise<number> {
  const server = createServer(); server.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  const port = (server.address() as { port: number }).port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

export function findBrowser(custom = ''): string {
  const candidates = [custom, process.env.BOSS_BROWSER_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
  const result = candidates.find(p => p && existsSync(p));
  if (!result) throw new Error('没有找到 Chrome／Edge，请在设置中填写浏览器可执行文件路径');
  return result;
}
export class BrowserManager {
  browser?: Browser;
  page?: Page;
  mode: 'closed' | 'visible' | 'headless' = 'closed';
  compatibility = false;
  warning = '';
  restriction: PlatformRestriction | null = null;
  diagnostics: Array<{ at: string; kind: string; detail: string }> = [];
  private sessions = new Map<Page, CDPSession>();
  private prepared = new WeakSet<Page>();
  private pageStatuses = new WeakMap<Page, number>();
  private tail: Promise<unknown> = Promise.resolve();
  constructor(readonly dataDir: string) {}
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn, fn);
    this.tail = result.catch(() => {});
    return result;
  }
  async launch(headless: boolean, executablePath = '', compatibility = false) {
    await this.close();
    this.compatibility = compatibility; this.warning = ''; this.restriction = null; this.diagnostics = []; this.prepared = new WeakSet();
    mkdirSync(this.dataDir, { recursive: true });
    const debuggingPort = compatibility ? await reserveDebugPort() : 0;
    this.browser = await puppeteer.launch({
      executablePath: findBrowser(executablePath),
      headless,
      userDataDir: resolve(this.dataDir, 'browser-profile'),
      defaultViewport: compatibility ? null : { width: 1440, height: 960 },
      ...(compatibility ? { ignoreDefaultArgs: ['--enable-automation'], debuggingPort } : {}),
      args: ['--no-first-run', '--no-default-browser-check'],
    });
    const instance = this.browser;
    instance.on('disconnected', () => {
      if (this.browser === instance) { this.browser = undefined; this.page = undefined; this.mode = 'closed'; }
    });
    this.mode = headless ? 'headless' : 'visible';
    this.page = (await instance.pages())[0] ?? await instance.newPage();
    await this.prepare(this.page);
    instance.on('targetcreated', target => {
      if (target.type() !== 'page') return;
      void target.page().then(page => page ? this.prepare(page) : undefined).catch(error => this.record('page_setup_error', (error as Error).name));
    });
    return this.status();
  }
  private record(kind: string, detail: string) {
    this.diagnostics.push({ at: new Date().toISOString(), kind, detail });
    this.diagnostics = this.diagnostics.slice(-40);
  }
  private async prepare(page: Page) {
    if (this.prepared.has(page)) return; this.prepared.add(page);
    page.setDefaultTimeout(8000); page.setDefaultNavigationTimeout(25000);
    let visitedBoss = page.url().startsWith('https://www.zhipin.com/');
    page.on('framenavigated', frame => {
      if (frame !== page.mainFrame()) return;
      const url = frame.url().split('?')[0].split('#')[0]; this.record('navigation', url);
      if (url.startsWith('https://www.zhipin.com/')) { visitedBoss = true; this.warning = ''; }
      else if (visitedBoss && url === 'about:blank') this.warning = 'BOSS 页面已跳转到空白页，当前不能执行任务。请重新打开登录窗口并检查页面适配诊断。';
    });
    page.on('response', response => {
      if (response.frame() !== page.mainFrame() || response.request().resourceType() !== 'document') return;
      const status = response.status();
      this.pageStatuses.set(page, status);
      if (status === 403) this.record('http_403', response.url().split('?')[0]);
    });
    page.on('pageerror', error => this.record('script_error', (error as Error).name || 'Error'));
    page.on('requestfailed', request => {
      if (['document', 'script'].includes(request.resourceType())) this.record('load_failed', `${request.url().split('?')[0]} · ${request.failure()?.errorText || 'unknown'}`);
    });
    page.on('close', () => this.sessions.delete(page));
    if (this.compatibility) {
      const session = await page.createCDPSession();
      await session.send('Debugger.enable');
      await session.send('Debugger.setSkipAllPauses', { skip: true });
      this.sessions.set(page, session);
    }
  }
  async waitForContent() {
    const page = await this.current();
    try {
      await page.waitForFunction(() => location.protocol === 'https:' && ((document.body?.innerText.trim().length ?? 0) > 10 || document.querySelector('input,canvas,.job-card-box')), { timeout: 10000 });
    } catch {
      if (page.url() === 'about:blank') { this.warning ||= '登录页面跳转到空白页，尚未建立可用的登录会话。'; throw new ReviewError(this.warning); }
      throw new ReviewError('页面没有加载出可用内容，请查看截图和加载诊断');
    }
  }
  async current(): Promise<Page> {
    if (!this.browser?.connected) throw new ReviewError('请先打开登录浏览器或启动无头模式');
    const pages = (await this.browser.pages()).filter(p => !p.isClosed() && /https:\/\/www\.zhipin\.com\//.test(p.url()));
    const focused: Page[] = [];
    for (const p of pages) { if (await p.evaluate(() => document.hasFocus()).catch(() => false)) focused.push(p); }
    const candidate = focused[0] ?? pages.at(-1) ?? this.page;
    if (!candidate || candidate.isClosed()) throw new ReviewError('没有可用的浏览器页面');
    this.page = candidate;
    await this.prepare(candidate);
    return candidate;
  }
  async navigate(url: string): Promise<Page> {
    bossPageUrl(url);
    const page = await this.current();
    if (page.url() !== url) await page.goto(url, { waitUntil: 'domcontentloaded' });
    return page;
  }
  async screenshot(): Promise<string> {
    const page = await this.current();
    const dir = join(this.dataDir, 'diagnostics'); mkdirSync(dir, { recursive: true });
    const name = `page-${Date.now()}.png`;
    await page.screenshot({ path: join(dir, name), fullPage: false });
    return name;
  }
  pageStatus(page: Page) { return this.pageStatuses.get(page); }
  setRestriction(restriction: PlatformRestriction | null) { this.restriction = restriction; }
  async detectRestriction(selectors: Selectors): Promise<PlatformRestriction | null> {
    const page = await this.current();
    const { pathname } = new URL(bossPageUrl(page.url()));
    const status = this.pageStatus(page);
    const url403 = !pathname.startsWith('/job_detail/') && /(?:^|[/_-])403(?:[._/-]|$)/i.test(pathname);
    const state = await page.evaluate(readPlatformPageState, selectors).catch(() => null);
    if (state?.kind === 'restriction') {
      const restriction: PlatformRestriction = {
        reason: state.reason, source: state.source,
        ...(status === 403 || url403 || ('status' in state && state.status === 403) ? { status: 403 } : {}),
        ...('recoveryAt' in state && state.recoveryAt ? { recoveryAt: state.recoveryAt } : {}),
      };
      this.restriction = restriction;
      return restriction;
    }
    if (status === 403 || url403) {
      const restriction: PlatformRestriction = { reason: '访问受限', source: '错误页', status: 403 };
      this.restriction = restriction;
      return restriction;
    }
    this.restriction = null;
    return null;
  }
  status() { return { mode: this.mode, connected: !!this.browser?.connected, url: this.page && !this.page.isClosed() ? this.page.url().split('?')[0] : '', compatibility: this.compatibility, warning: this.warning, restriction: this.restriction }; }
  async close() {
    const old = this.browser;
    if (old) await old.close();
    this.browser = undefined; this.page = undefined; this.mode = 'closed';
    this.sessions.clear(); this.warning = ''; this.restriction = null;
  }
}
