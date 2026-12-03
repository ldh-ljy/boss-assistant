(() => {
  if (globalThis.__forwardContentLoaded) return; globalThis.__forwardContentLoaded = true;
  let executing = false;
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id || message.type !== 'execute') return;
    if (executing) { respond({ ok: false, error: { message: '当前标签页已有操作执行中', uncertain: false } }); return; }
    executing = true;
    globalThis.ForwardDom.run(message.command, async phase => {
      const result = await chrome.runtime.sendMessage({ type: 'progress', id: message.command.id, phase });
      if (!result?.ok) throw new Error(result?.error || '任务已暂停');
    }, message.verifyOnly).then(respond).catch(error => respond({ ok: false, error: { message: error.message, uncertain: true } })).finally(() => executing = false);
    return true;
  });
  const heartbeat = () => chrome.runtime.sendMessage({ type: 'heartbeat' }).catch(() => {});
  heartbeat(); setInterval(heartbeat, 2500);
})();
