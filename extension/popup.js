const $ = id => document.getElementById(id);
async function send(message) { const response = await chrome.runtime.sendMessage(message); if (!response?.ok) throw new Error(response?.error || '扩展连接失败'); return response; }
async function status() {
  const result = await send({ type: 'status' });
  $('server').value = result.server;
  $('status').textContent = result.paired ? result.bound && result.enabled ? '已配对 · 标签页已绑定' : '已配对 · 请绑定 BOSS 标签页' : '尚未配对';
  $('detail').textContent = result.url || '从本地面板「普通浏览器扩展」页获取配对码。';
}
async function action(fn) {
  $('error').textContent = ''; document.querySelectorAll('button').forEach(b => b.disabled = true);
  try { await fn(); await status(); } catch (error) { $('error').textContent = error.message; }
  finally { document.querySelectorAll('button').forEach(b => b.disabled = false); }
}
$('pair-form').addEventListener('submit', event => { event.preventDefault(); void action(async () => { await send({ type: 'pair', server: $('server').value, code: $('code').value }); $('code').value = ''; }); });
$('bind').addEventListener('click', () => void action(() => send({ type: 'bind' })));
$('stop').addEventListener('click', () => void action(() => send({ type: 'stop' })));
status().catch(error => $('error').textContent = error.message);
