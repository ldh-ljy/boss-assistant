const ready = Promise.all([
  chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }),
  chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }),
]);
let busy = false;
async function config() { await ready; return chrome.storage.local.get(['server', 'token', 'boundTab', 'enabled']); }
function serverAddress(value) {
  const url = new URL(value || 'http://127.0.0.1:3789');
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.pathname !== '/' || url.search || url.hash || url.username || url.password) throw new Error('服务地址必须是本机 http://127.0.0.1:端口');
  return url.origin;
}
function bossUrl(value) { try { const url = new URL(value); return url.protocol === 'https:' && url.hostname === 'www.zhipin.com'; } catch { return false; } }
async function post(path, body, override) {
  const c = override || await config(); const base = serverAddress(c.server);
  const response = await fetch(base + path, {
    method: 'POST', signal: AbortSignal.timeout(7000),
    headers: { 'Content-Type': 'application/json', 'X-Extension-Id': chrome.runtime.id, ...(c.token ? { Authorization: `Bearer ${c.token}` } : {}) },
    body: JSON.stringify(body),
  });
  const data = await response.json(); if (!response.ok) throw new Error(data.error || `本地服务 HTTP ${response.status}`); return data;
}
const currentCommand = async () => (await chrome.storage.session.get('activeCommand')).activeCommand;
async function save(value) { await chrome.storage.session.set({ activeCommand: value }); }
async function deliver(active, response) {
  // Retrying this result acknowledgment never re-executes a page interaction.
  await save({ ...active, stage: 'reported', response });
  await post('/bridge/result', { id: active.command.id, ...(response.ok ? { result: response.result } : { error: response.error }) });
  await chrome.storage.session.remove('activeCommand');
}
function sameDestination(current, target) {
  const a = new URL(current); const b = new URL(target);
  return a.origin === b.origin && a.pathname === b.pathname && (!b.search || a.search === b.search);
}
async function execute(active, tab) {
  if (active.command.expiresAt <= Date.now()) {
    await deliver(active, { ok: false, error: { message: '任务已过期，请到面板核查', uncertain: !!active.phase } }); return;
  }
  if (active.stage === 'reported') { await deliver(active, active.response); return; }
  if (active.stage === 'prepare' && active.command.url && !sameDestination(tab.url, active.command.url)) {
    if (active.navigated) { await deliver(active, { ok: false, error: { message: '页面未进入任务指定地址，请检查是否要求登录或验证', uncertain: false } }); return; }
    await save({ ...active, navigated: true });
    await chrome.tabs.update(tab.id, { url: active.command.url }); return;
  }
  const verifyOnly = active.stage === 'verify' || (active.stage === 'executing' && !!active.phase);
  if (active.stage === 'executing' && !active.phase) {
    await deliver(active, { ok: false, error: { message: '扩展工作进程已重启，任务不会自动重放，请核查', uncertain: ['greet', 'resume'].includes(active.command.operation) } }); return;
  }
  await save({ ...active, stage: 'executing' });
  try {
    const response = await chrome.tabs.sendMessage(tab.id, { type: 'execute', command: active.command, verifyOnly });
    if (!response || typeof response.ok !== 'boolean') throw new Error('页面没有返回有效结果');
    await deliver(await currentCommand() || active, response);
  } catch (error) {
    const latest = await currentCommand(); if (!latest || latest.command.id !== active.command.id) return;
    if (latest.phase && !verifyOnly) {
      // Navigation can destroy the old content script. Only verification is resumed.
      await save({ ...latest, stage: 'verify' });
    } else await deliver(latest, { ok: false, error: { message: `${error.message}。请刷新或核查 BOSS 页面。`, uncertain: !!latest.phase } });
  }
}
async function heartbeat(tab) {
  const c = await config();
  if (!c.token || !c.enabled || c.boundTab !== tab.id || !bossUrl(tab.url)) return { ok: true, bound: false };
  if (busy) return { ok: true, bound: true };
  const result = await post('/bridge/poll', { url: tab.url });
  if (!result.enabled || busy) return { ok: true, bound: true };
  busy = true;
  try {
    let active = await currentCommand();
    if (!active && result.command) {
      active = { command: result.command, phase: '', stage: 'prepare', navigated: false };
      await save(active);
    }
    if (active) await execute(active, tab);
  } finally { busy = false; }
  return { ok: true, bound: true };
}
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id) return;
  const handle = async () => {
    if (message.type === 'heartbeat') {
      if (!sender.tab || sender.frameId !== 0 || !bossUrl(sender.url)) throw new Error('无效页面来源');
      return heartbeat(sender.tab);
    }
    if (message.type === 'progress') {
      const c = await config(); const active = await currentCommand();
      if (!sender.tab || sender.frameId !== 0 || sender.tab.id !== c.boundTab || !active || active.command.id !== message.id) throw new Error('任务已停止或标签页不匹配');
      await post('/bridge/progress', { id: message.id, phase: message.phase });
      await save({ ...active, phase: message.phase }); return { ok: true };
    }
    // Configuration is only accepted from this extension's popup, never a webpage.
    if (sender.tab || !sender.url?.startsWith(chrome.runtime.getURL(''))) throw new Error('仅扩展弹窗可以修改连接设置');
    if (message.type === 'status') {
      const c = await config(); const tab = c.boundTab ? await chrome.tabs.get(c.boundTab).catch(() => null) : null;
      return { ok: true, paired: !!c.token, enabled: !!c.enabled, server: c.server || 'http://127.0.0.1:3789', bound: !!tab && bossUrl(tab.url), url: tab?.url?.split('?')[0] || '' };
    }
    if (message.type === 'pair') {
      const server = serverAddress(message.server);
      const result = await post('/bridge/pair', { extensionId: chrome.runtime.id, code: String(message.code).trim() }, { server });
      await chrome.storage.local.set({ server, token: result.token, enabled: false }); return { ok: true };
    }
    if (message.type === 'bind') {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || !bossUrl(tab.url) || new URL(tab.url).pathname.startsWith('/web/user/')) throw new Error('先在普通浏览器完成 BOSS 登录，打开职位或聊天页后再绑定');
      if ((await currentCommand())) throw new Error('请先在面板暂停并等待当前任务结束');
      await chrome.storage.local.set({ boundTab: tab.id, enabled: true });
      await heartbeat(tab); return { ok: true };
    }
    if (message.type === 'stop') {
      await chrome.storage.local.set({ enabled: false });
      const active = await currentCommand();
      if (active) await deliver(active, { ok: false, error: { message: '扩展已由用户暂停，请核查当前操作结果', uncertain: !!active.phase } });
      return { ok: true };
    }
    throw new Error('未知扩展消息');
  };
  handle().then(respond).catch(error => respond({ ok: false, error: error.message }));
  return true;
});
chrome.tabs.onCreated.addListener(tab => {
  void (async () => {
    const c = await config(); const active = await currentCommand();
    if (tab.openerTabId === c.boundTab && active?.phase && bossUrl(tab.url || tab.pendingUrl)) await chrome.storage.local.set({ boundTab: tab.id });
  })().catch(() => {});
});
