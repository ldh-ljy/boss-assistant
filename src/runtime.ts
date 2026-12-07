import { PatchrightAdapter } from './patchright-adapter.js';
import { join } from 'node:path';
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

export class Runtime {
  real: Store;
  recruitingEmail: RecruitingEmailLookup;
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
  constructor(readonly dataDir: string) {
    this.real = new Store(join(dataDir, 'assistant.sqlite'));
    this.recruitingEmail = new RecruitingEmailLookup(this.real);
    this.bridge = new ExtensionBridge(dataDir);
    // Demonstrations are isolated and deliberately reset on process restart.
    this.demo = new Store(':memory:');
    this.demo.saveConfig({ profile: '演示资料：具备 Python、TypeScript、SQL 和业务自动化项目经验。', profileConfirmed: true, resumeName: '演示简历.pdf', keywords: ['Python', 'TypeScript', 'SQL'], autoScanLimit: 3 });
    for (const j of DEMO_JOBS) { const { key, ...fields } = j; this.demo.add({ ...fields, location: '上海·徐汇区', url: `https://www.zhipin.com/job_detail/${key}.html`, greeting: '您好，我有业务自动化项目经验，希望进一步沟通。' }); }
    this.manager = new BrowserManager(join(dataDir, 'real'));
    this.patchright = new PatchrightManager(join(dataDir, 'real'));
    this.adapter = new PatchrightAdapter(this.patchright, () => this.config());
    this.runner = this.makeRunner();
  }
  get store() { return this.mode === 'demo' ? this.demo : this.real; }
  config() { return this.mode === 'demo' ? demoConfig(this.demo.config()) : this.real.config(); }
  ready() { return this.mode === 'real' ? this.transport === 'extension' ? this.bridge.status().connected : this.transport === 'patchright' ? this.patchright.connected : !!this.manager.browser?.connected : !!this.manager.browser?.connected; }
  get activeBrowser() { return this.mode === 'real' && this.transport === 'patchright' ? this.patchright : this.manager; }
  browserStatus() {
    if (this.mode === 'real' && this.transport === 'extension') return { mode: 'extension', ...this.bridge.status(), compatibility: false };
    return this.activeBrowser.status();
  }
  async selectTransport(transport: 'extension' | 'puppeteer' | 'patchright') {
    if (this.runner.busy || this.runner.running || this.auto.running || this.switching) throw new Error('请先暂停并等待当前操作结束');
    this.runner.pause(); this.bridge.cancel();
    await this.manager.exclusive(async () => {
      await this.manager.close(); await this.patchright.close(); this.transport = transport;
      this.adapter = this.selectAdapter();
      this.runner = this.makeRunner();
    });
  }
  private selectAdapter() {
    if (this.mode === 'demo' || this.transport === 'puppeteer') return new BossAdapter(this.manager, () => this.config());
    if (this.transport === 'patchright') return new PatchrightAdapter(this.patchright, () => this.config());
    return new ExtensionAdapter(this.bridge, () => this.config());
  }
  private makeRunner() {
    const runner = new Runner(this.store, this.adapter, () => this.config(), fn => this.manager.exclusive(fn));
    this.auto = new AutoApply(this.store, this.adapter, runner, () => this.config(), fn => this.manager.exclusive(fn));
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
        this.manager = new BrowserManager(join(this.dataDir, mode === 'demo' ? 'demo' : 'real'));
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
        if (!headless) await this.patchright.openLogin();
      } else {
        await this.manager.launch(headless, this.config().browserPath, this.config().browserCompatibility);
        await this.manager.navigate(headless ? 'https://www.zhipin.com/web/geek/job' : 'https://www.zhipin.com/web/user/?intent=0');
        await this.manager.waitForContent();
      }
    });
  }
  async close() {
    this.auto.stop(); this.runner.pause(); this.bridge.cancel('服务正在关闭'); await this.manager.close(); await this.patchright.close();
    await this.recruitingEmail.close();
    await this.auto.done;
    const deadline = Date.now() + 10000;
    while ((this.runner.busy || this.runner.running) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    this.real.close(); this.demo.close();
  }
}
