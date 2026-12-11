import type { Selectors } from './types.js';

// Runs inside either browser engine. Inspect platform notices without reading user content.
export function readPlatformPageState(s: Pick<Selectors, 'challenge' | 'description' | 'jobCard' | 'jobTitle' | 'incoming' | 'outgoing' | 'chatIdentity'>) {
  const content = [s.description, s.jobCard, s.jobTitle, s.incoming, s.outgoing, s.chatIdentity, '.job-banner', '.company-intro', '.company-info', '.message-item'].join(',');
  const dom = {
    visible(el: Element) {
      const style = getComputedStyle(el);
      return el.getClientRects().length > 0 && style.display !== 'none' && style.visibility === 'visible'
        && el.checkVisibility?.({ opacityProperty: true }) !== false;
    },
    outsideContent(el: Element) { return !el.closest(content); },
    restriction(text: string) {
      const normalized = text.replace(/\s+/g, '');
      if (/操作(?:过于|太)?频繁|访问过于频繁/.test(normalized)) return '操作过于频繁';
      if (/今日沟通.{0,24}上限/.test(normalized)) return '今日沟通已达上限';
      if (/(?:账号|帐号)异常/.test(normalized)) return '账号异常';
      if (normalized.includes('访问异常')) return '访问异常';
      return undefined;
    },
  };
  if (Array.from(document.querySelectorAll(s.challenge)).some(dom.visible)) {
    return { kind: 'challenge' as const };
  }
  const groups = [
    ['弹窗', 'dialog[open], [role="dialog"], [role="alertdialog"], .dialog-container, .boss-popup'],
    ['提示条', '[role="alert"], .toast, .toast-wrap, .boss-toast, .message-toast, .error-banner'],
    ['错误页', '.error-page, .exception-page, .http-error, .access-denied'],
  ] as const;
  for (const [source, selector] of groups) {
    for (const panel of Array.from(document.querySelectorAll<HTMLElement>(selector))) {
      if (!dom.visible(panel) || !dom.outsideContent(panel) || panel.querySelector(content)) continue;
      const reason = dom.restriction(panel.innerText || '');
      if (reason) return { kind: 'restriction' as const, source, reason };
    }
  }
  // A standalone error document may render only a heading and no platform shell.
  if (!Array.from(document.querySelectorAll(content)).some(dom.visible)) {
    for (const heading of Array.from(document.querySelectorAll<HTMLElement>('h1, h2'))) {
      if (!dom.visible(heading) || !dom.outsideContent(heading)) continue;
      const label = heading.innerText.replace(/\s+/g, '').replace(/[！!。]$/, '');
      if (/^(操作(?:过于|太)?频繁|访问过于频繁|访问异常|账号异常|帐号异常|今日沟通已达上限)$/.test(label)) {
        const reason = dom.restriction(label);
        if (reason) return { kind: 'restriction' as const, source: '错误页', reason };
      }
    }
  }
  return null;
}
