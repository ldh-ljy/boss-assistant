import { chromium, type BrowserContext, type Page } from 'patchright-core';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { findBrowser } from './browser.js';
import { readPlatformPageState } from './platform-page-state.js';
import { bossPageUrl, ReviewError, type PlatformRestriction, type Selectors } from './types.js';

export class PatchrightManager {
  context?: BrowserContext;
  page?: Page;
  mode: 'closed' | 'visible' | 'headless' = 'closed';
  warning = '';
  restriction: PlatformRestriction | null = null;
  diagnostics: Array<{ at: string; kind: string; detail: string }> = [];
  private pageStatuses = new WeakMap<Page, number>();
  constructor(readonly dataDir: string) {}
  get connected() { return !!this.context; }
  private record(kind: string, detail: string) {
    this.diagnostics.push({ at: new Date().toISOString(), kind, detail });
    this.diagnostics = this.diagnostics.slice(-40);
  }
  async launch(headless = false, executablePath = '') {
    await this.close(); this.diagnostics = []; this.restriction = null;
    mkdirSync(this.dataDir, { recursive: true });
    const context = await chromium.launchPersistentContext(join(this.dataDir, 'patchright-profile'), {
      executablePath: findBrowser(executablePath), headless, viewport: null, chromiumSandbox: true,
      args: ['--start-maximized', '--test-type', '--disable-session-crashed-bubble', '--hide-crash-restore-bubble', '--no-first-run', '--no-default-browser-check'],
      timeout: 30000,
    });
    this.context = context; this.mode = headless ? 'headless' : 'visible';
    context.setDefaultTimeout(8000); context.setDefaultNavigationTimeout(25000);
    context.on('close', () => { if (this.context === context) { this.context = undefined; this.page = undefined; this.mode = 'closed'; } });
    const startup = context.pages();
    context.on('page', page => this.prepare(page));
    this.page = await context.newPage();
    for (const page of startup) await page.close();
    this.record('engine', 'patchright-core 1.62.1 · persistent context · fresh business tab');
    return this.status();
  }
  private prepare(page: Page) {
    let visited = false;
    page.on('framenavigated', frame => {
      if (frame !== page.mainFrame()) return;
      const url = frame.url().split(/[?#]/)[0]; this.record('navigation', url);
      if (url.startsWith('https://www.zhipin.com/')) { visited = true; this.warning = ''; }
      else if (visited && url === 'about:blank') this.warning = 'BOSS 页面跳转到空白页，任务已不可执行，请查看诊断。';
    });
    page.on('response', response => {
      if (response.frame() !== page.mainFrame() || response.request().resourceType() !== 'document') return;
      const status = response.status();
      this.pageStatuses.set(page, status);
      if (status === 403) this.record('http_403', response.url().split(/[?#]/)[0]);
    });
    page.on('requestfailed', request => {
      if (['document', 'script'].includes(request.resourceType())) this.record('load_failed', `${request.url().split(/[?#]/)[0]} · ${request.failure()?.errorText || 'unknown'}`);
    });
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
  async current() {
    if (!this.context) throw new ReviewError('请先打开 Patchright 登录窗口');
    const pages = this.context.pages().filter(page => !page.isClosed());
    const boss = pages.filter(page => page.url().startsWith('https://www.zhipin.com/'));
    let focused: Page | undefined;
    for (const page of boss) if (await page.evaluate(() => document.hasFocus()).catch(() => false)) { focused = page; break; }
    const page = focused || boss.at(-1) || this.page;
    if (!page || page.isClosed()) throw new ReviewError('没有可用的 Patchright 页面');
    this.page = page; return page;
  }
  async navigate(url: string) {
    bossPageUrl(url); const page = await this.current();
    if (page.url() !== url) await page.goto(url, { waitUntil: 'domcontentloaded' });
    return page;
  }
  async waitForContent() {
    const page = await this.current();
    try {
      await page.waitForFunction(() => location.protocol === 'https:' && ((document.body?.innerText.trim().length || 0) > 10 || !!document.querySelector('input,canvas,.job-card-box')), undefined, { timeout: 10000 });
    } catch {
      this.warning ||= page.url() === 'about:blank' ? '登录页面仍然跳转到空白页，尚未验证通过。' : '页面没有加载出可用内容，请检查浏览器窗口。';
      throw new ReviewError(this.warning);
    }
  }
  async openLogin() {
    const page = await this.current(); bossPageUrl(page.url());
    const entry = page.getByText('登录/注册', { exact: true }).filter({ visible: true });
    await entry.or(page.locator('li.nav-figure span.label-text')).first().waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
    if (await entry.count() !== 1 || !await entry.isVisible()) return false;
    await entry.click({ timeout: 8000 });
    await this.waitForContent();
    return true;
  }
  async screenshot() {
    const dir = join(this.dataDir, 'diagnostics'); mkdirSync(dir, { recursive: true });
    const name = `page-${Date.now()}.png`; await (await this.current()).screenshot({ path: join(dir, name) }); return name;
  }
  status() { return { engine: 'patchright', mode: this.mode, connected: this.connected, url: this.page && !this.page.isClosed() ? this.page.url().split(/[?#]/)[0] : '', compatibility: false, warning: this.warning, restriction: this.restriction }; }
  async close() {
    const context = this.context;
    if (context) await context.close();
    this.context = undefined; this.page = undefined; this.mode = 'closed'; this.warning = ''; this.restriction = null;
  }
}
