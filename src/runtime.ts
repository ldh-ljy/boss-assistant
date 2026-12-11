import { PatchrightAdapter } from './patchright-adapter.js';
import { join } from 'node:path';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { Store } from './store.js';
import { BrowserManager } from './browser.js';
import { BossAdapter } from './adapter.js';
import { DemoSite, DEMO_JOBS, demoConfig } from './demo.js';
import { Runner } from './runner.js';
import { ExtensionAdapter, ExtensionBridge } from './extension-bridge.js';
import type { Adapter, Job } from './types.js';
import { PatchrightManager } from './patchright.js';
import { AutoApply } from './auto-apply.js';
import { RecruitingEmailLookup } from './recruiting-email.js';
import { operationPace } from './operation-pace.js';

type Account = 'primary' | 'secondary';

export class Runtime {
  private readonly accounts = new Map<Account, { store: Store; email: RecruitingEmailLookup }>();
  private activeAccount: Account;
  demo: Store;
  manager: BrowserManager;
  adapter: Adapter & { bind(job: Job): Promise<string> };
  bridge: ExtensionBridge;
  patchright: PatchrightManager;
  transport: 'extension' | 'puppeteer' | 'patchright' = 'patchright';
  runner: Runner;
  auto!: AutoApply;
  site?: DemoSite;
  mode: 'real' | 'demo' = 'real';
  switching = false;
  private demoChats: DemoSite['chats'] = new Map();
  private readonly agentCredentials = { token: process.env.BOSS_RECRUITING_AGENT_TOKEN || '' };
  private readonly paceRead = operationPace(() => this.settingsStore.config().readIntervalSeconds * 1000);
  private readonly paceGreeting = operationPace(() => this.settingsStore.config().greetingIntervalSeconds * 1000);
  constructor(readonly dataDir: string) {
    const selection = join(dataDir, 'active-account');
    this.activeAccount = existsSync(selection) && readFileSync(selection, 'utf8').trim() === 'secondary' ? 'secondary' : 'primary';
    this.openAccount('primary');
    this.openAccount(this.activeAccount);
    this.bridge = new ExtensionBridge(dataDir);
    // Demonstrations are isolated and deliberately reset on process restart.
    this.demo = new Store(':memory:');
    this.demo.saveConfig({ profile: '演示资料：具备 Python、TypeScript、SQL 和业务自动化项目经验。', profileConfirmed: true, resumeName: '演示简历.pdf', keywords: ['Python', 'TypeScript', 'SQL'], autoScanLimit: 3 });
    for (const j of DEMO_JOBS) { const { key, ...fields } = j; this.demo.add({ ...fields, location: '上海·徐汇区', url: `https://www.zhipin.com/job_detail/${key}.html`, greeting: '您好，我有业务自动化项目经验，希望进一步沟通。' }); }
    this.manager = new BrowserManager(this.accountBrowserDir());
    this.patchright = new PatchrightManager(this.accountBrowserDir());
    this.adapter = this.selectAdapter();
    this.runner = this.makeRunner();
  }
  get account() { return this.activeAccount; }
  get real() { return this.accounts.get(this.account)!.store; }
  get recruitingEmail() { return this.accounts.get(this.account)!.email; }
  private openAccount(account: Account) {
    if (this.accounts.has(account)) return;
    const file = account === 'primary' ? join(this.dataDir, 'assistant.sqlite') : join(this.dataDir, 'account-2', 'assistant.sqlite');
    const store = new Store(file);
    this.accounts.set(account, { store, email: new RecruitingEmailLookup(store, this.agentCredentials) });
  }
  private accountBrowserDir() { return this.account === 'primary' ? join(this.dataDir, 'real') : join(this.dataDir, 'account-2', 'real'); }
  async switchAccount(account: Account) {
    if (this.mode !== 'real') throw new Error('请先返回真实工作区');
    if (this.switching || this.runner.busy || this.runner.running || this.auto.running || this.recruitingEmail.status([]).running) throw new Error('请先暂停并等待当前任务结束');
    if (account === this.account) return;
    this.openAccount(account);
    this.switching = true;
    try {
      this.runner.pause();
      this.bridge.cancel();
      await this.manager.exclusive(async () => {
        await this.manager.close();
        await this.patchright.close();
        const selection = join(this.dataDir, 'active-account');
        writeFileSync(selection + '.tmp', account, 'utf8');
        renameSync(selection + '.tmp', selection);
        this.activeAccount = account;
        if (this.transport === 'extension') this.transport = 'patchright';
        this.manager = new BrowserManager(this.accountBrowserDir());
        this.patchright = new PatchrightManager(this.accountBrowserDir());
        this.adapter = this.selectAdapter();
        this.runner = this.makeRunner();
      });
    } finally { this.switching = false; }
  }
  get store() { return this.mode === 'demo' ? this.demo : this.real; }
  get settingsStore() { return this.mode === 'demo' ? this.demo : this.accounts.get('primary')!.store; }
  config() {
    const config = this.settingsStore.config();
    return this.mode === 'demo' ? demoConfig(config) : config;
  }
  ready() { return this.mode === 'real' ? this.transport === 'extension' ? this.bridge.status().connected : this.transport === 'patchright' ? this.patchright.connected : !!this.manager.browser?.connected : !!this.manager.browser?.connected; }
  get activeBrowser() { return this.mode === 'real' && this.transport === 'patchright' ? this.patchright : this.manager; }
  browserStatus() {
    if (this.mode === 'real' && this.transport === 'extension') return { mode: 'extension', ...this.bridge.status(), compatibility: false };
    return this.activeBrowser.status();
  }
  async selectTransport(transport: 'extension' | 'puppeteer' | 'patchright') {
    if (transport === 'extension' && this.account === 'secondary') throw new Error('账号 2 请使用独立的内置浏览器登录');
    if (this.runner.busy || this.runner.running || this.auto.running || this.switching) throw new Error('请先暂停并等待当前操作结束');
    this.runner.pause(); this.bridge.cancel();
    await this.manager.exclusive(async () => {
      await this.manager.close(); await this.patchright.close(); this.transport = transport;
      this.adapter = this.selectAdapter();
      this.runner = this.makeRunner();
    });
  }
  private selectAdapter() {
    if (this.mode === 'demo' || this.transport === 'puppeteer') return new BossAdapter(this.manager, () => this.config(), this.mode === 'real' ? this.paceRead : undefined);
    if (this.transport === 'patchright') return new PatchrightAdapter(this.patchright, () => this.config(), this.paceRead);
    return new ExtensionAdapter(this.bridge, () => this.config());
  }
  private makeRunner() {
    const real = this.mode === 'real';
    const runner = new Runner(this.store, this.adapter, () => this.config(), fn => this.manager.exclusive(fn), real ? this.paceGreeting : undefined);
    this.auto = new AutoApply(this.store, this.adapter, runner, () => this.config(), fn => this.manager.exclusive(fn), real ? this.paceRead : undefined);
    return runner;
  }
  async switchMode(mode: 'real' | 'demo') {
    if (this.switching || this.runner.busy || this.runner.running || this.auto.running) throw new Error('请先暂停并等待当前操作结束');
    this.switching = true;
    try {
      this.runner.pause();
      this.bridge.cancel();
      await this.manager.exclusive(async () => {
        await this.manager.close(); await this.patchright.close();
        this.mode = mode;
        // Never mix real account cookies with the simulated domain.
        this.manager = new BrowserManager(mode === 'demo' ? join(this.dataDir, 'demo') : this.accountBrowserDir());
        this.adapter = this.selectAdapter();
        if (mode === 'demo') {
          this.site = new DemoSite(this.manager, () => this.config());
          this.site.chats = this.demoChats;
          await this.site.launch(true, this.config().browserPath);
        } else this.site = undefined;
        this.runner = this.makeRunner();
      });
    } finally { this.switching = false; }
  }
  async launch(headless: boolean) {
    if (this.mode === 'real' && this.transport === 'extension') throw new Error('当前使用普通浏览器扩展，请在日常浏览器登录 BOSS，再点击扩展绑定标签页');
    if (this.runner.busy || this.runner.running || this.auto.running || this.switching) throw new Error('请先暂停并等待当前操作结束');
    this.runner.pause();
    await this.manager.exclusive(async () => {
      if (this.mode === 'demo') {
        this.site ??= new DemoSite(this.manager, () => this.config());
        this.site.chats = this.demoChats;
        await this.site.launch(headless, this.config().browserPath);
      } else if (this.transport === 'patchright') {
        await this.patchright.launch(headless, this.config().browserPath);
        // Match get_jobs: start at the ordinary jobs page, login only when needed.
        await this.patchright.navigate('https://www.zhipin.com/web/geek/jobs');
        await this.patchright.waitForContent();
        const restriction = await this.patchright.detectRestriction(this.config().selectors);
        if (!restriction) {
          this.auto.clearRestriction();
          if (!headless) await this.patchright.openLogin();
        }
      } else {
        await this.manager.launch(headless, this.config().browserPath, this.config().browserCompatibility);
        await this.manager.navigate(headless ? 'https://www.zhipin.com/web/geek/job' : 'https://www.zhipin.com/web/user/?intent=0');
        await this.manager.waitForContent();
        const restriction = await this.manager.detectRestriction(this.config().selectors);
        if (!restriction) this.auto.clearRestriction();
      }
    });
  }
  async close() {
    this.auto.stop(); this.runner.pause(); this.bridge.cancel('服务正在关闭'); await this.manager.close(); await this.patchright.close();
    await Promise.all([...this.accounts.values()].map(account => account.email.close()));
    await this.auto.done;
    const deadline = Date.now() + 10000;
    while ((this.runner.busy || this.runner.running) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    for (const { store } of this.accounts.values()) store.close();
    this.demo.close();
  }
}
