// The BOSS chat redirect can take longer than the usual page-state checks.
export const PLATFORM_GREETING_CONFIRMATION_MS = 25_000;
export const PLATFORM_CONTACT_SETTLING_MS = 1_500;

// Run on the detail page. The caller must verify the job and recipient separately.
export function readPlatformContactState({ jobUrl, startChat }: { jobUrl: string; startChat: string }): boolean {
  if (location.origin + location.pathname !== jobUrl) return false;
  const controls = `${startChat}, :is(.job-banner,.info-primary) :is(a,button,[role="button"])`;
  const labels = Array.from(document.querySelectorAll(controls)).filter(element => {
    const style = getComputedStyle(element);
    return element.getClientRects().length > 0 && style.display !== 'none' && style.visibility !== 'hidden';
  }).map(element => (element.textContent || '').replace(/\s+/g, ''));
  return !labels.includes('立即沟通') && labels.filter(label => label === '继续沟通').length === 1;
}

// Executed inside the page: keep this function self-contained and read-only.
export function readPlatformReceipt(recipient: { company: string; recruiter: string; jobUrl?: string; startChat?: string }): string | false {
  if (!recipient.company || !recipient.recruiter) return false;
  const dom = {
    visible(element: Element) {
      const style = getComputedStyle(element);
      return element.getClientRects().length > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    },
    normalize(element: Element) { return (element.textContent || '').replace(/\s+/g, '').toUpperCase(); },
  };
  const evidence = `BOSS 已确认发送平台招呼：${recipient.company} · ${recipient.recruiter}`;
  let matches = 0;
  for (const dialog of Array.from(document.querySelectorAll('.dialog-container'))) {
    if (!dom.visible(dialog)) continue;
    const text = (dialog.textContent || '').replace(/\s+/g, '');
    if (!text.includes(recipient.company.replace(/\s+/g, '')) || !text.includes(recipient.recruiter.replace(/\s+/g, ''))) continue;
    // A prefilled input or a "send" button is not proof. Require the exact sent receipt.
    for (const element of Array.from(dialog.querySelectorAll('*'))) {
      if (dom.visible(element) && element.textContent?.trim() === '已发送') { matches++; break; }
    }
  }
  if (matches) return matches === 1 ? evidence : false;
  // Some platform receipts omit the recipient. This form is valid only on the job
  // verified before clicking, with its own contact button now showing an existing chat.
  if (!recipient.startChat || location.origin + location.pathname !== recipient.jobUrl) return false;
  const contactButtons = Array.from(document.querySelectorAll(recipient.startChat))
    .filter(button => dom.visible(button) && dom.normalize(button) === '继续沟通');
  if (!contactButtons.length) return false;
  for (const heading of Array.from(document.querySelectorAll('h1,h2,h3,h4,[role="heading"],div,p,span,strong,b'))) {
    if (dom.normalize(heading) !== '已向BOSS发送消息' || !dom.visible(heading)) continue;
    for (let panel = heading.parentElement; panel && panel !== document.body; panel = panel.parentElement) {
      const outsideContactButtons = contactButtons.filter(button => !panel!.contains(button));
      if (!outsideContactButtons.length) break;
      if (outsideContactButtons.length !== 1) continue;
      const actions = Array.from(panel.querySelectorAll('button,a,[role="button"]')).filter(dom.visible).map(dom.normalize);
      if (actions.includes('留在此页') && actions.includes('继续沟通')) return evidence;
    }
  }
  return false;
}
