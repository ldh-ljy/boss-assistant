// The BOSS chat redirect can take longer than the usual page-state checks.
export const PLATFORM_GREETING_CONFIRMATION_MS = 25_000;

// Executed inside the page: keep this function self-contained and read-only.
export function readPlatformReceipt(recipient: { company: string; recruiter: string }): string | false {
  if (!recipient.company || !recipient.recruiter) return false;
  let matches = 0;
  for (const dialog of Array.from(document.querySelectorAll('.dialog-container'))) {
    const style = getComputedStyle(dialog);
    if (!dialog.getClientRects().length || style.display === 'none' || style.visibility === 'hidden') continue;
    const text = (dialog.textContent || '').replace(/\s+/g, '');
    if (!text.includes(recipient.company.replace(/\s+/g, '')) || !text.includes(recipient.recruiter.replace(/\s+/g, ''))) continue;
    // A prefilled input or a "send" button is not proof. Require the exact sent receipt.
    for (const element of Array.from(dialog.querySelectorAll('*'))) {
      const childStyle = getComputedStyle(element);
      if (element.getClientRects().length && childStyle.display !== 'none' && childStyle.visibility !== 'hidden' && element.textContent?.trim() === '已发送') { matches++; break; }
    }
  }
  return matches === 1 ? `BOSS 已确认发送平台招呼：${recipient.company} · ${recipient.recruiter}` : false;
}
