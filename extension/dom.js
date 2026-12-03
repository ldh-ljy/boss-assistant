/* Isolated-world DOM adapter. No remote code, debugger access, or page API calls. */
(() => {
  const norm = value => String(value || '').replace(/\s+/g, '').trim();
  const shown = element => {
    const style = getComputedStyle(element);
    return !!element.getClientRects().length && style.display !== 'none' && style.visibility !== 'hidden';
  };
  const all = selector => [...document.querySelectorAll(selector)].filter(shown);
  const values = selector => all(selector).map(e => e.textContent?.trim() || '').filter(Boolean);
  const firstText = selector => all(selector)[0]?.textContent?.trim() || '';
  function unique(selector, label) {
    const list = all(selector);
    if (list.length !== 1) throw new Error(`${label}匹配 ${list.length} 个可见元素，请校准页面选择器`);
    return list[0];
  }
  async function wait(check, timeout = 8000) {
    const deadline = Date.now() + timeout;
    do {
      const value = await check(); if (value) return value;
      await new Promise(done => setTimeout(done, 150));
    } while (Date.now() < deadline);
    throw new Error('未核实到预期页面结果；请查看 BOSS 页面后人工核查');
  }
  function guard(selectors) {
    if (location.origin !== 'https://www.zhipin.com') throw new Error('当前不是 BOSS 官网页面');
    if (location.pathname.startsWith('/web/user/')) throw new Error('请先在普通浏览器完成登录');
    if (all(selectors.challenge).length || /操作过于频繁|账号异常|今日沟通.*上限|访问异常/.test(document.body.innerText)) throw new Error('页面要求验证或存在操作限制，请人工处理');
  }
  function verifyIdentity(job, selectors) {
    guard(selectors);
    if (!job.company || !job.recruiter) throw new Error('缺少公司或招聘者，不能核实接收人');
    const matches = values(selectors.chatIdentity).filter(value => norm(value).includes(norm(job.company)) && norm(value).includes(norm(job.recruiter)));
    if (matches.length !== 1) throw new Error('聊天头部未唯一匹配公司和招聘者，请先绑定正确会话或校准 chatIdentity');
  }
  async function openChat(job, selectors) {
    try { verifyIdentity(job, selectors); return; } catch { /* Select the known recipient from the list. */ }
    guard(selectors);
    const matches = all(selectors.chatListItem).filter(e => norm(e.textContent).includes(norm(job.company)) && norm(e.textContent).includes(norm(job.recruiter)));
    if (matches.length !== 1) throw new Error('聊天列表不能唯一定位该公司和招聘者，请在浏览器手动选中对应会话');
    matches[0].click();
    await wait(() => { try { verifyIdentity(job, selectors); return true; } catch { return false; } });
  }
  async function incoming(selectors) {
    const occurrences = new Map();
    return Promise.all(values(selectors.incoming).map(async text => {
      const count = (occurrences.get(text) || 0) + 1; occurrences.set(text, count);
      const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${text}\0${count}`));
      return { text, fingerprint: [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('') };
    }));
  }
  function greetingEvidence(selectors, job) {
    guard(selectors);
    const receipts = all('.dialog-container').filter(dialog => norm(dialog.textContent).includes(norm(job.company)) && norm(dialog.textContent).includes(norm(job.recruiter)) && [...dialog.querySelectorAll('*')].some(element => shown(element) && element.textContent?.trim() === '已发送'));
    if (job.company && job.recruiter && receipts.length === 1) return { chatUrl: 'https://www.zhipin.com/web/geek/chat', evidence: 'BOSS 弹层确认平台招呼已发送' };
    const platform = firstText(selectors.greetingSent);
    if (/已.*发送|打招呼成功/.test(platform)) return { chatUrl: 'https://www.zhipin.com/web/geek/chat', evidence: `平台确认：${platform}` };
    try { verifyIdentity(job, selectors); } catch { return false; }
    const outgoing = values(selectors.outgoing);
    if (outgoing.length) return { chatUrl: location.pathname.startsWith('/web/geek/chat') ? location.href : 'https://www.zhipin.com/web/geek/chat', evidence: `已显示发出消息：${outgoing.at(-1)}` };
    return false;
  }
  function resumeEvidence(selectors, job) {
    verifyIdentity(job, selectors);
    return values(selectors.sentResume).some(text => text.includes(job.resumeName)) ? `聊天记录中已出现附件：${job.resumeName}` : false;
  }
  async function run(command, progress, verifyOnly = false) {
    const { selectors: s, job, greetingMode } = command.payload;
    let mutated = verifyOnly;
    const checkpoint = async phase => {
      if (Date.now() >= command.expiresAt) throw new Error('任务已过期，请停止操作');
      await progress(phase); mutated = true;
    };
    try {
      guard(s);
      if (verifyOnly) {
        if (command.operation === 'greet') return { ok: true, result: await wait(() => greetingEvidence(s, job)) };
        if (command.operation === 'resume') return { ok: true, result: await wait(() => resumeEvidence(s, job)) };
        throw new Error('此任务不支持发送后的恢复核查');
      }
      if (command.operation === 'inspect') {
        if (location.pathname.startsWith('/job_detail/')) await wait(() => all(s.jobTitle).length);
        const counts = {}; for (const [key, selector] of Object.entries(s)) { try { counts[key] = all(selector).length; } catch { counts[key] = '无效 CSS'; } }
        return { ok: true, result: { url: location.href, title: firstText(s.jobTitle), company: firstText(s.company), recruiter: firstText(s.recruiter).split(/\n/)[0].trim(), recruiterActivity: firstText(s.recruiterActivity), description: firstText(s.description), salary: firstText(s.salary), location: firstText(s.location), workAddress: firstText(s.workAddress || '.job-location .location-address'), diagnostics: { counts, chatIdentity: values(s.chatIdentity), incomingPreview: values(s.incoming).slice(-3) } } };
      }
      if (command.operation === 'collect') {
        await wait(() => all(s.jobCard).length);
        const result = all(s.jobCard).flatMap(card => {
          const a = card.querySelector(s.jobLink); if (!a?.href) return [];
          const url = new URL(a.href);
          return url.origin === location.origin && /^\/job_detail\/[\w-]+\.html$/.test(url.pathname) ? [{ url: url.origin + url.pathname, title: a.textContent?.trim() || '' }] : [];
        });
        return { ok: true, result };
      }
      if (command.operation === 'bind') { verifyIdentity(job, s); return { ok: true, result: location.href }; }
      if (command.operation === 'messages') { await openChat(job, s); return { ok: true, result: await incoming(s) }; }
      if (command.operation === 'greet') {
        await wait(() => all(s.jobTitle).length);
        if (location.origin + location.pathname !== job.url || norm(firstText(s.jobTitle)) !== norm(job.title) || norm(firstText(s.company)) !== norm(job.company) || norm(firstText(s.recruiter).split(/\n/)[0]) !== norm(job.recruiter)) throw new Error('当前职位、公司或招聘者与队列不一致');
        const jd = norm(firstText(s.description)).normalize('NFKC').toLowerCase();
        if (!jd) throw new Error('未读取到完整 JD，停止联系');
        const blocked = (command.payload.jdExcludes || []).find(word => jd.includes(norm(word).normalize('NFKC').toLowerCase()));
        if (blocked) throw new Error(`JD 命中排除词：${blocked}`);
        const button = unique(s.startChat, '沟通入口');
        if (button.textContent.trim() !== '立即沟通') throw new Error('当前并非首次沟通入口，不重复联系');
        await checkpoint('greet_clicked'); button.click();
        const result = await wait(async () => {
          const evidence = greetingEvidence(s, job); if (evidence) return evidence;
          if (greetingMode !== 'compose' || !all(s.input).length) return false;
          verifyIdentity(job, s);
          if (!job.greeting?.trim()) throw new Error('没有已审核的招呼草稿');
          const input = unique(s.input, '消息输入框'); const send = unique(s.send, '发送按钮');
          if (input instanceof HTMLTextAreaElement || input instanceof HTMLInputElement) {
            const prototype = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            Object.getOwnPropertyDescriptor(prototype, 'value').set.call(input, job.greeting);
          } else input.innerText = job.greeting;
          input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: job.greeting }));
          if (norm(input.value ?? input.textContent) !== norm(job.greeting)) throw new Error('输入内容与草稿不一致');
          if (values(s.outgoing).length) throw new Error('发现平台已自动发出消息，请核查，停止补发');
          verifyIdentity(job, s); await checkpoint('text_clicked'); send.click();
          return wait(() => values(s.outgoing).some(value => norm(value) === norm(job.greeting)) && greetingEvidence(s, job));
        }, 10000);
        return { ok: true, result };
      }
      if (command.operation === 'resume') {
        await openChat(job, s);
        if (!job.resumeRequested || !job.resumeName) throw new Error('尚未确认简历请求或文件版本');
        const verifyReply = async () => {
          const latest = (await incoming(s)).at(-1);
          if (!latest || latest.fingerprint !== job.lastIncoming) throw new Error('HR 最新消息已变化，请重新检查回复');
        };
        await verifyReply();
        if (values(s.sentResume).some(text => text.includes(job.resumeName))) throw new Error('聊天已有同名简历，不重复发送');
        const button = unique(s.resumeButton, '简历发送入口');
        if (button.disabled || button.getAttribute('aria-disabled') === 'true' || button.classList.contains('disabled')) throw new Error('当前会话不允许发送简历');
        await checkpoint('resume_clicked'); button.click();
        await wait(() => all(s.resumeDialog).length || resumeEvidence(s, job));
        const already = resumeEvidence(s, job); if (already) return { ok: true, result: already };
        const dialog = unique(s.resumeDialog, '简历弹窗');
        const matches = [...dialog.querySelectorAll(s.resumeItem)].filter(e => shown(e) && norm(e.textContent) === norm(job.resumeName));
        if (matches.length !== 1) throw new Error(`无法唯一匹配附件“${job.resumeName}”，请检查文件名和 resumeItem`);
        matches[0].click();
        const buttons = [...dialog.querySelectorAll(s.resumeConfirm)].filter(e => shown(e) && /^(发送|确认发送|确定)$/.test(e.textContent.trim()) && !e.disabled);
        if (buttons.length !== 1) throw new Error('不能唯一定位附件确认按钮');
        verifyIdentity(job, s); await verifyReply(); await checkpoint('resume_confirmed'); buttons[0].click();
        return { ok: true, result: await wait(() => resumeEvidence(s, job)) };
      }
      throw new Error('不支持的扩展操作');
    } catch (error) { return { ok: false, error: { message: error.message || '扩展页面操作失败', uncertain: mutated } }; }
  }
  globalThis.ForwardDom = { run };
})();
