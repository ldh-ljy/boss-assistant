import { PLATFORM_CONTACT_SETTLING_MS, PLATFORM_GREETING_CONFIRMATION_MS, readPlatformContactState, readPlatformReceipt } from './platform-receipt.js';
import { readPlatformPageState } from './platform-page-state.js';
import { searchUrls } from './search.js';
import type { PaceOperation } from './operation-pace.js';
import { filterIssues } from './filters.js';
import type { Page, ElementHandle } from 'patchright-core';
import { createHash } from 'node:crypto';
import { PatchrightManager } from './patchright.js';
import { bossPageUrl, jobUrl, PlatformRestrictionError, ReviewError, UncertainError, type Adapter, type Config, type Job, type PlatformRestriction, type Selectors, type Incoming } from './types.js';

const compact = (s: string) => s.replace(/\s+/g, '').trim();
const navigationInterrupted = /Execution context was destroyed|Cannot find context|Cannot find execution context|net::ERR_ABORTED|frame was detached/i;
async function countVisible(page: Page, selector: string): Promise<number> {
  return page.$$eval(selector, elements => elements.filter(e => {
    const style = getComputedStyle(e);
    return !!e.getClientRects().length && style.display !== 'none' && style.visibility !== 'hidden';
  }).length);
}
async function visible(page: Page, selector: string): Promise<ElementHandle<Element>[]> {
  const result: ElementHandle<Element>[] = [];
  for (const element of await page.$$(selector)) {
    if (await element.evaluate(e => {
      const style = getComputedStyle(e);
      return !!e.getClientRects().length && style.display !== 'none' && style.visibility !== 'hidden';
    })) result.push(element);
    else await element.dispose();
  }
  return result;
}
async function unique(page: Page, selector: string, label: string) {
  const elements = await visible(page, selector);
  if (elements.length !== 1) throw new ReviewError(`${label}匹配到 ${elements.length} 个可见元素，需要校准选择器`);
  return elements[0];
}
async function text(page: Page, selector: string) {
  return page.$eval(selector, e => e.textContent?.trim() ?? '').catch(() => '');
}
async function texts(page: Page, selector: string): Promise<string[]> {
  return page.$$eval(selector, elements => elements.filter(e => !!e.getClientRects().length).map(e => e.textContent?.trim() ?? '').filter(Boolean));
}
class PageStateTimeoutError extends Error {}

async function waitUntil<T>(fn: () => Promise<T | false>, timeout = 8000): Promise<T> {
  const start = Date.now();
  do {
    try { const value = await fn(); if (value !== false) return value; }
    catch (error) {
      if (!navigationInterrupted.test((error as Error).message)) throw error;
    }
    await new Promise(r => setTimeout(r, 180));
  } while (Date.now() - start < timeout);
  throw new PageStateTimeoutError('页面状态核实超时');
}
export class PatchrightAdapter implements Adapter {
  constructor(readonly manager: PatchrightManager, readonly settings: () => Config, private readonly paceRead?: PaceOperation) {}
  private async waitForPageNotice(page: Page, selectors: Selectors) {
    await page.waitForFunction(
      challenge => (document.body?.innerText.trim().length || 0) > 0 || !!document.querySelector(challenge),
      selectors.challenge,
      { timeout: 2500 },
    ).catch(() => {});
  }
  private async guard(page: Page, selectors: Selectors) {
    const { pathname } = new URL(bossPageUrl(page.url()));
    if (pathname === '/web/passport/zp/verify.html') throw new ReviewError('BOSS 要求安全验证，请在浏览器窗口完成验证后重试');
    if (pathname.startsWith('/web/user/')) throw new ReviewError('登录已失效，请切换到可见浏览器重新登录');
    const httpStatus = this.manager.pageStatus(page);
    const url403 = !pathname.startsWith('/job_detail/') && /(?:^|[/_-])403(?:[._/-]|$)/i.test(pathname);
    let state = await page.evaluate(readPlatformPageState, selectors);
    if (!state && (httpStatus === 403 || url403)) {
      await this.waitForPageNotice(page, selectors);
      state = await page.evaluate(readPlatformPageState, selectors);
    }
    if (state?.kind === 'challenge') throw new ReviewError('BOSS 要求安全验证，请在浏览器窗口完成验证后重试');
    if (state?.kind === 'restriction') {
      const is403 = httpStatus === 403 || url403 || ('status' in state && state.status === 403);
      const restriction: PlatformRestriction = {
        reason: state.reason,
        source: state.source,
        ...(is403 ? { status: 403 } : {}),
        ...('recoveryAt' in state && state.recoveryAt ? { recoveryAt: state.recoveryAt } : {}),
      };
      this.manager.setRestriction(restriction);
      throw new PlatformRestrictionError(restriction);
    }
    if (httpStatus === 403 || url403) {
      const restriction: PlatformRestriction = { reason: '访问受限', source: '错误页', status: 403 };
      this.manager.setRestriction(restriction);
      throw new PlatformRestrictionError(restriction);
    }
    this.manager.setRestriction(null);
  }
  private async recoverNavigation(error: unknown, s: Selectors, fallbackMessage: string): Promise<never> {
    const page = this.manager.page;
    if (page && !page.isClosed() && navigationInterrupted.test((error as Error).message)) {
      await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
      await this.waitForPageNotice(page, s);
      await this.guard(page, s);
      throw new ReviewError(fallbackMessage);
    }
    throw error;
  }
  private async waitForJobTitle(page: Page, s: Selectors) {
    try { await page.waitForSelector(s.jobTitle, { timeout: 8000 }); }
    catch (error) {
      if (!(error instanceof Error) || error.name !== 'TimeoutError') throw error;
      await this.guard(page, s);
      throw new ReviewError('岗位详情加载失败或页面无法识别，请查看 BOSS 窗口（未找到岗位标题）');
    }
    await this.guard(page, s);
  }
  async inspect(url?: string, readDescription?: (address: Pick<Job, 'location' | 'workAddress'>) => boolean) {
    const s = this.settings().selectors;
    try {
      const page = url ? await this.manager.navigate(bossPageUrl(url)) : await this.manager.current();
      return await this.readJobDetails(page, s, readDescription, !!url);
    } catch (error) {
      return await this.recoverNavigation(error, s, 'BOSS 页面发生意外跳转，岗位详情读取中断，请查看 BOSS 窗口');
    }
  }
  private async readJobDetails(page: Page, s: Selectors, readDescription: ((address: Pick<Job, 'location' | 'workAddress'>) => boolean) | undefined, expectDetail: boolean) {
    await this.guard(page, s);
    // Wait for the actual content, not networkidle or a fixed multi-second delay.
    const isDetail = /\/job_detail\//.test(new URL(page.url()).pathname);
    if (expectDetail && !isDetail) {
      await this.waitForPageNotice(page, s);
      await this.guard(page, s);
      throw new ReviewError('岗位详情加载失败，页面跳转到了其他位置，请查看 BOSS 窗口');
    }
    if (isDetail) await this.waitForJobTitle(page, s);
    const address = { location: await text(page, s.location), workAddress: (await texts(page, s.workAddress))[0] || '' };
    const details = {
      url: page.url(), title: await text(page, s.jobTitle), company: await text(page, s.company),
      recruiter: (await text(page, s.recruiter)).split(/\n/)[0].trim(), recruiterActivity: await text(page, s.recruiterActivity), salary: await text(page, s.salary), ...address,
      description: !readDescription || readDescription(address) ? (await texts(page, s.description)).join('\n') : undefined,
    };
    if (readDescription) return details;
    const counts: Record<string, number | string> = {};
    for (const [name, selector] of Object.entries(s)) {
      try { counts[name] = await countVisible(page, selector); } catch { counts[name] = '无效 CSS 选择器'; }
    }
    return {
      ...details,
      diagnostics: { url: page.url().split('?')[0], counts, chatIdentity: await texts(page, s.chatIdentity), incomingPreview: (await texts(page, s.incoming)).slice(-3) },
    };
  }
  async collect(url: string) {
    const s = this.settings().selectors;
    try {
      const page = await this.manager.navigate(bossPageUrl(url));
      await this.guard(page, s);
      await page.waitForSelector(s.jobCard, { timeout: 8000 });
      const links = await page.$$eval(s.jobCard, (cards, linkSelector) => cards.flatMap(card => {
        const a = card.querySelector<HTMLAnchorElement>(linkSelector);
        return a?.href ? [{ url: a.href, title: a.textContent?.trim() ?? '' }] : [];
      }), s.jobLink);
      return links.flatMap(value => { try { return [{ ...value, url: jobUrl(value.url) }]; } catch { return []; } });
    } catch (error) {
      return await this.recoverNavigation(error, s, 'BOSS 页面发生意外跳转，岗位列表读取中断，请查看 BOSS 窗口');
    }
  }
  async discover(config: Config, checkpoint: () => void, candidateLimit = config.autoScanLimit) {
    const found = new Map<string, { url: string; title: string }>();
    const s = config.selectors;
    try {
    for (const url of searchUrls(config)) {
      checkpoint();
      await this.paceRead?.(checkpoint);
      const page = await this.manager.navigate(url);
      await this.guard(page, s);
      try { await page.waitForSelector(s.jobCard, { timeout: 10000 }); }
      catch (error) {
        if (!(error instanceof Error) || error.name !== 'TimeoutError') throw error;
        await this.guard(page, s);
        if (await page.evaluate(() => /没有找到|暂无相关|暂无职位|没有相关职位/.test(document.body.innerText))) continue;
        throw new ReviewError('搜索结果加载失败或页面无法识别，请查看 BOSS 窗口（未找到岗位列表）');
      }
      let stable = 0;
      const visitedCards = new Set<string>();
      for (let turn = 0; turn < 12 && found.size < candidateLimit; turn++) {
        checkpoint(); await this.guard(page, s);
        const links = await page.$$eval(s.jobCard, (cards, selector) => cards.flatMap(card => {
          const link = card.querySelector<HTMLAnchorElement>(selector);
          return link?.href ? [{ url: link.href, title: link.textContent?.trim() || '' }] : [];
        }), s.jobLink);
        const before = found.size;
        for (const link of links) { try { const clean = jobUrl(link.url); found.set(clean, { ...link, url: clean }); } catch { /* Ignore non-job links. */ } }
        // Current BOSS lists may open an inline detail pane instead of linking from cards.
        // Like get_jobs, select the card first, then read its "more details" link.
        const cards = await page.$$(s.jobCard);
        for (let index = 0; index < cards.length && found.size < candidateLimit; index++) {
          checkpoint();
          const info = await cards[index].evaluate((card, selector) => ({ key: card.textContent?.trim() || '', href: card.querySelector<HTMLAnchorElement>(selector)?.href || '' }), s.jobLink);
          try { jobUrl(info.href); continue; } catch { /* Inline card. */ }
          if (!info.key || visitedCards.has(info.key)) continue;
          visitedCards.add(info.key);
          const more = 'a.more-job-btn[href*="/job_detail/"]';
          await this.paceRead?.(checkpoint);
          const previous = await page.$eval(more, e => (e as HTMLAnchorElement).href).catch(() => '');
          await cards[index].click();
          try {
            const clean = await waitUntil(async () => {
              checkpoint();
              await this.guard(page, s);
              const value = await page.$eval(more, e => (e as HTMLAnchorElement).href).catch(() => '');
              if (!value || (value === previous && (turn !== 0 || index !== 0))) return false;
              try { return jobUrl(value); } catch { return false; }
            }, 5000);
            found.set(clean, { url: clean, title: info.key.split('\n')[0] });
          } catch (error) {
            if (!(error instanceof PageStateTimeoutError)) throw error;
            // This card has no usable detail link. Keep checking the other results.
            await this.guard(page, s);
          }
        }
        stable = found.size === before ? stable + 1 : 0;
        if (stable >= 2 || found.size >= candidateLimit) break;
        const count = links.length;
        await this.paceRead?.(checkpoint);
        await page.evaluate(selector => {
          const cards = document.querySelectorAll(selector), last = cards[cards.length - 1];
          last?.scrollIntoView({ block: 'end' }); window.scrollBy(0, innerHeight);
        }, s.jobCard);
        await waitUntil(async () => (await page.$$(s.jobCard)).length > count || false, 1500).catch(() => {});
      }
      if (found.size >= candidateLimit) break;
    }
    checkpoint(); return [...found.values()].slice(0, candidateLimit);
    } catch (error) {
      return await this.recoverNavigation(error, s, 'BOSS 页面发生意外跳转，搜索中断，请查看 BOSS 窗口');
    }
  }
  private async verifyJobIdentity(page: Page, job: Job, s: Selectors) {
    await this.guard(page, s);
    if (jobUrl(page.url()) !== job.url) throw new ReviewError('当前页面与待联系职位不一致');
    await this.waitForJobTitle(page, s);
    const title = await text(page, s.jobTitle); const company = await text(page, s.company);
    if (!job.title || !job.company || compact(title) !== compact(job.title) || compact(company) !== compact(job.company)) throw new ReviewError('职位或公司与清单不一致，请重新读取并核对岗位');
    const recruiter = (await text(page, s.recruiter)).split(/\n/)[0].trim();
    if (job.recruiter && compact(recruiter) !== compact(job.recruiter)) throw new ReviewError('招聘者已变化，请人工核对');
  }
  private async verifyJob(page: Page, job: Job, s: Selectors) {
    await this.verifyJobIdentity(page, job, s);
    const description = (await texts(page, s.description)).join('\n');
    if (!description.trim()) throw new ReviewError('未读取到完整 JD，停止联系');
    const issues = filterIssues({ ...job, description, salary: await text(page, s.salary), location: await text(page, s.location), workAddress: (await texts(page, s.workAddress))[0] || '', recruiterActivity: await text(page, s.recruiterActivity) }, this.settings());
    if (issues.length) throw new ReviewError(issues.join('；'));
  }
  private async verifyChat(page: Page, job: Job, s: Selectors) {
    await this.guard(page, s);
    if (!job.company || !job.recruiter) throw new ReviewError('缺少公司或招聘者，无法核对简历接收人');
    const identities = await texts(page, s.chatIdentity);
    const match = identities.filter(value => compact(value).includes(compact(job.company)) && compact(value).includes(compact(job.recruiter)));
    if (match.length !== 1) throw new ReviewError('未能唯一核实聊天窗口的公司及招聘者，请校准 chatIdentity 选择器');
  }
  private async openChat(job: Job, s: Selectors) {
    const page = await this.manager.navigate(bossPageUrl(job.chatUrl || 'https://www.zhipin.com/web/geek/chat'));
    await this.guard(page, s);
    await waitUntil(async () => await countVisible(page, s.chatIdentity) > 0 || await countVisible(page, s.chatListItem) > 0 || false);
    try { await this.verifyChat(page, job, s); return page; } catch (error) {
      if (!job.company || !job.recruiter) throw error;
      const matchText = (value: string) => new RegExp(Array.from(compact(value), character => character.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*'));
      const row = page.locator(s.chatListItem).filter({ visible: true, hasText: matchText(job.company) }).filter({ hasText: matchText(job.recruiter) });
      await row.waitFor({ state: 'visible', timeout: 5000 }).catch(() => { throw new ReviewError('聊天列表无法唯一定位该公司和招聘者，请在可见浏览器核对会话'); });
      // The list is virtualized. A pointer click may scroll and recycle the row before dispatch.
      await row.evaluate((element, recipient) => {
        const value = (element.textContent || '').replace(/\s+/g, '');
        if (!(element instanceof HTMLElement) || !value.includes(recipient.company) || !value.includes(recipient.recruiter)) throw new Error('联系人行已更新，请重新检查回复');
        element.click();
      }, { company: compact(job.company), recruiter: compact(job.recruiter) }, { timeout: 5000 });
      await waitUntil(async () => { try { await this.verifyChat(page, job, s); return true; } catch { return false; } })
        .catch(() => { throw new ReviewError('打开聊天后未能核实公司与招聘者，请人工核对会话'); });
      return page;
    }
  }
  async greet(job: Job, config: Config, checkpoint: () => void) {
    let page = await this.manager.navigate(job.url); const s = config.selectors;
    await this.verifyJob(page, job, s);
    const button = await unique(page, s.startChat, '沟通按钮');
    const label = await button.evaluate(e => e.textContent?.trim() ?? '');
    if (label !== '立即沟通') throw new ReviewError(`当前按钮为“${label}”，不会重复联系已有会话`);
    if (config.greetingMode === 'compose' && !job.greeting.trim()) throw new ReviewError('请先填写或生成招呼语');
    checkpoint();
    // Crossing the external side-effect boundary: all subsequent failures are uncertain.
    try {
      const browser = this.manager.context!;
      const existing = new Set(browser.pages());
      const contact = { jobUrl: job.url, startChat: s.startChat };
      let contactChangedAt: number | undefined;
      let reloadedContact = false;
      await button.click();
      const result = await waitUntil(async () => {
        checkpoint();
        const pages = await browser.pages();
        const popup = pages.find(p => !existing.has(p) && p.url().startsWith('https://www.zhipin.com/'));
        if (popup) { page = popup; this.manager.page = page; }
        await this.guard(page, s);
        const receipt = await page.evaluate(readPlatformReceipt, { company: job.company, recruiter: job.recruiter, jobUrl: job.url, startChat: s.startChat });
        if (receipt) return { chatUrl: 'https://www.zhipin.com/web/geek/chat', evidence: receipt };
        const sentText = await text(page, s.greetingSent);
        if (/已.*发送|打招呼成功/.test(sentText)) return { chatUrl: '', evidence: `平台确认：${sentText}` };
        const outgoing = await texts(page, s.outgoing);
        if (outgoing.length) { await this.verifyChat(page, job, s); return { chatUrl: page.url().includes('/web/geek/chat') ? page.url() : '', evidence: `已显示发出消息：${outgoing.at(-1)}` }; }
        if (config.greetingMode === 'platform' && job.recruiter) {
          const changed = await page.evaluate(readPlatformContactState, contact);
          if (!changed) contactChangedAt = undefined;
          else if (reloadedContact) {
            await this.verifyJobIdentity(page, job, s);
            if (await page.evaluate(readPlatformContactState, contact)) {
              return { chatUrl: '', evidence: 'BOSS 岗位刷新后仍显示“继续沟通”，已核对该岗位与招聘者' };
            }
          } else {
            contactChangedAt ??= Date.now();
            if (Date.now() - contactChangedAt >= PLATFORM_CONTACT_SETTLING_MS) {
              checkpoint();
              await page.reload({ waitUntil: 'domcontentloaded', timeout: 8000 });
              reloadedContact = true;
              return false;
            }
          }
        }
        if (await countVisible(page, s.input)) {
          if (config.greetingMode === 'platform') return false;
          await this.verifyChat(page, job, s);
          const input = await unique(page, s.input, '消息输入框');
          const send = await unique(page, s.send, '发送按钮');
          await input.click(); await page.keyboard.insertText(job.greeting);
          const draft = await input.evaluate(e => (e as HTMLInputElement).value ?? e.textContent ?? '');
          if (compact(draft) !== compact(job.greeting)) throw new Error('输入框内容与预览不一致');
          if ((await texts(page, s.outgoing)).length) throw new Error('发现平台已自动发送消息，停止补发并等待核查');
          await this.verifyChat(page, job, s); checkpoint();
          await send.click();
          await waitUntil(async () => (await texts(page, s.outgoing)).some(t => compact(t) === compact(job.greeting)) || false);
          return { chatUrl: page.url().includes('/web/geek/chat') ? page.url() : '', evidence: '聊天记录中已出现与预览一致的发出消息' };
        }
        return false;
      }, config.greetingMode === 'platform' ? PLATFORM_GREETING_CONFIRMATION_MS : 12_000);
      // Recipient identity is re-verified every time, including generic chat landing URLs.
      return { ...result, chatUrl: result.chatUrl || 'https://www.zhipin.com/web/geek/chat' };
    } catch (error) { throw new UncertainError(`开聊后需核查：${(error as Error).message}`); }
  }
  async messages(job: Job, config: Config): Promise<Incoming[]> {
    const s = config.selectors; const page = await this.openChat(job, s);
    // Fingerprints use occurrence index, so two identical consecutive messages remain distinct.
    const values = await texts(page, s.incoming);
    const occurrences = new Map<string, number>();
    return values.map(value => {
      const n = (occurrences.get(value) ?? 0) + 1; occurrences.set(value, n);
      return { text: value, fingerprint: createHash('sha256').update(`${value}\0${n}`).digest('hex') };
    });
  }
  async bind(job: Job) {
    const page = await this.manager.current(); const s = this.settings().selectors;
    await this.verifyChat(page, job, s);
    const url = bossPageUrl(page.url());
    return url;
  }
  private async verifyLatestReply(page: Page, job: Job, s: Selectors) {
    const values = await texts(page, s.incoming), latest = values.at(-1);
    const count = values.filter(value => value === latest).length;
    if (!latest || createHash('sha256').update(`${latest}\0${count}`).digest('hex') !== job.lastIncoming) throw new ReviewError('HR 最新消息已变化，请重新检查回复');
  }
  async sendResume(job: Job, config: Config, checkpoint: () => void) {
    if (!job.resumeRequested || !job.lastIncoming || !job.chatUrl) throw new ReviewError('尚未确认收到 HR 的简历请求');
    if (!job.resumeName.trim() || job.resumeName !== config.resumeName) throw new ReviewError('待发送简历版本与当前配置不一致，请重新确认');
    const s = config.selectors; const page = await this.openChat(job, s);
    if ((await texts(page, s.sentResume)).some(t => t.includes(job.resumeName))) throw new ReviewError('当前聊天已有同名简历记录，请人工核查，不会重复发送');
    await this.verifyLatestReply(page, job, s);
    const button = await unique(page, s.resumeButton, '发送简历入口');
    const disabled = await button.evaluate(e => e.getAttribute('aria-disabled') === 'true' || (e as HTMLButtonElement).disabled || e.classList.contains('disabled'));
    if (disabled) throw new ReviewError('当前会话尚不允许发送简历');
    checkpoint();
    // Some UI versions send immediately on the first click; treat it as a side effect.
    try {
      await button.click();
      await waitUntil(async () => (await texts(page, s.sentResume)).some(value => value.includes(job.resumeName)) || await countVisible(page, s.resumeDialog) > 0 || false, 5000);
      if ((await texts(page, s.sentResume)).some(value => value.includes(job.resumeName))) return `聊天记录中已出现附件：${job.resumeName}`;
      const dialog = await unique(page, s.resumeDialog, '简历弹窗');
      const items = await dialog.$$(s.resumeItem);
      const matches: ElementHandle<Element>[] = [];
      for (const item of items) {
        const value = await item.evaluate(e => e.textContent?.trim() ?? '');
        if (compact(value) === compact(job.resumeName)) matches.push(item);
      }
      if (matches.length !== 1) throw new Error(`附件名称未唯一匹配“${job.resumeName}”，请校准 resumeItem 到文件名元素`);
      await matches[0].click();
      const candidates = await dialog.$$(s.resumeConfirm); const confirms: ElementHandle<Element>[] = [];
      for (const candidate of candidates) {
        if (await candidate.evaluate(e => !!e.getClientRects().length && /^(发送|确认发送|确定)$/.test(e.textContent?.trim() ?? '') && !(e as HTMLButtonElement).disabled)) confirms.push(candidate);
      }
      if (confirms.length !== 1) throw new Error('无法唯一确定简历确认按钮');
      await this.verifyChat(page, job, s); await this.verifyLatestReply(page, job, s); checkpoint();
      await confirms[0].click();
      await waitUntil(async () => (await texts(page, s.sentResume)).some(t => t.includes(job.resumeName)) || false);
      return `聊天记录中已出现附件：${job.resumeName}`;
    } catch (error) { throw new UncertainError(`简历操作后需核查：${(error as Error).message}`); }
  }
}
