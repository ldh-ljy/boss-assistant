const $ = s => document.querySelector(s);
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const token = $('meta[name="session-token"]').content;
let state, view = 'board', selected = '', checked = new Set(), pending = false, toastTimer, reconcileId = '', screenshotUrl, pairing, lastFailureId;
const extensionFolder = () => state.extensionFolder || 'extension';
const labels = { draft: '待审核', filtered: '已过滤', queued: '待打招呼', greeting: '正在打招呼', waiting_reply: '等待 HR 回复', reply_review: '回复待处理', resume_ready: '待发简历', sending_resume: '正在发送简历', resume_sent: '简历已发送', closed: '已结束', review: '需要核对', uncertain: '结果待核查' };
const viewInfo = { board: ['投递工作台', '机会清单', '查看符合筛选条件的岗位，选择要联系的招聘者。'], history: ['操作记录', '每一步，都有迹可循。', '保留实际结果，遇到不确定的发送先核查。'], settings: ['求职与 AI 设置', '让助手先了解真实的你。', '确认经历和求职偏好，AI 才能写出有依据的介绍。'], diagnostics: ['页面适配', '让每一次操作，都落在正确位置。', '检查当前页面元素；BOSS 改版后在这里集中校准。'] };
function badge(job) { const color = ['uncertain', 'review'].includes(job.state) ? 'red' : ['resume_ready', 'reply_review'].includes(job.state) ? 'amber' : ['waiting_reply', 'resume_sent'].includes(job.state) ? 'green' : ''; return `<span class="badge ${color}">${labels[job.state] || esc(job.state)}</span>`; }
viewInfo.submitted = ['已打招呼', '已打招呼', '查看岗位的招呼状态和 HR 回复。'];
viewInfo.extension = ['浏览器连接', '选择浏览器连接方式。', '默认使用 Patchright 可见浏览器，也可切换普通浏览器扩展。'];
function toast(message, error = false) { const box = $('#toast'); box.textContent = message; box.classList.toggle('error', error); box.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => box.hidden = true, error ? 10000 : 4500); }
async function api(path, body) {
  const response = await fetch(`/api${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'X-Session-Token': token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const result = await response.json(); if (!response.ok) throw new Error(result.error || '操作失败'); return result;
}
async function refresh(render = true) {
  state = await api('/state');
  const failure = state.events.find(event => ['blocked', 'uncertain', 'error', 'auto_stopped'].includes(event.kind));
  if (lastFailureId !== undefined && failure && failure.id !== lastFailureId) toast(failure.detail, true);
  lastFailureId = failure?.id || 0;
  $('#connection-status').textContent = state.browser.warning ? '● 浏览器页面异常' : state.auto?.running ? '● 正在筛选岗位' : state.runner.busy ? '● 正在处理任务' : state.runner.monitoring ? '● 正在检查回复' : '● 本地服务已连接';
  $('#nav-count').textContent = state.candidateIds.length;
  $('#submitted-count').textContent = state.submittedIds?.length || 0;
  $('#mode-button').textContent = state.mode === 'demo' ? '返回真实工作区 ↗' : '体验本地演示 ↗';
  $('#mode-notice').classList.toggle('demo', state.mode === 'demo');
  $('#mode-notice').textContent = state.mode === 'demo' ? '本地演示：使用隔离浏览器和虚构岗位，网络请求已拦截，不会向真实 HR 发送消息。演示数据在服务重启后清空。' : '真实工作区：请先登录并验证页面适配。平台默认招呼模式不会额外补发 AI 消息；只对你勾选并提交的岗位打招呼。';
  const useExtension = state.mode === 'real' && state.transport === 'extension';
  const modes = { closed: '浏览器未启动', visible: '可见浏览器 · 可扫码和人工处理', headless: '无头浏览器 · 后台运行中', extension: state.extension.connected ? '普通浏览器扩展 · 已连接' : '普通浏览器扩展 · 等待连接' };
  $('#browser-label').textContent = (state.mode === 'real' && state.transport === 'patchright' ? 'Patchright · ' : '') + modes[state.browser.mode];
  $('#browser-description').textContent = state.browser.warning || state.browser.url || (useExtension ? '安装并配对扩展，在已登录的 BOSS 标签页点击「绑定当前标签页」。' : '独立保存登录状态，不使用你日常浏览器的用户目录。');
  document.querySelectorAll('.browser-strip [data-action]').forEach(button => button.hidden = useExtension);
  if ($('#extension-status')) $('#extension-status').textContent = state.extension.connected ? '已连接到绑定的 BOSS 标签页' : state.extension.paired ? '已配对，等待标签页心跳；请刷新 BOSS 页面并绑定' : '尚未配对';
  checked = new Set([...checked].filter(id => state.candidateIds.includes(id)));
  const editing = document.activeElement?.matches('textarea,input[type=text],input[type=password],input[type=url],select,[contenteditable=true]');
  if (render && ['board', 'submitted', 'history'].includes(view) && !editing) renderContent();
}
function activityLabel(job) {
  let activity = (job.recruiterActivity || '').trim();
  if (job.recruiter && activity.startsWith(job.recruiter)) activity = activity.slice(job.recruiter.length);
  return activity.replace(/^[\s·|：:]+/, '').replace(/\s+/g, ' ').trim();
}
function screenReport(report) {
  const jobs = new Map(state.jobs.map(job => [job.id, job]));
  const columns = new Map();
  for (const { jobId, issues } of report.excluded) {
    const job = jobs.get(jobId);
    if (!job) continue;
    for (const { rule, detail } of issues) {
      if (!columns.has(rule)) columns.set(rule, []);
      columns.get(rule).push({ job, detail });
    }
  }
  const rendered = [...columns].map(([rule, entries]) => `
    <section class="report-column">
      <h3>${esc(rule)} <span>${entries.length}</span></h3>
      <ul class="report-entries" data-report-rule="${esc(rule)}" tabindex="0" aria-label="${esc(rule)}的岗位">
        ${entries.map(({ job, detail }) => {
          const title = esc(job.title || '未读取职位名称');
          const name = state.mode === 'demo' ? title : `<a href="${esc(job.url)}" target="_blank" rel="noreferrer">${title}</a>`;
          return `<li><strong>${name}</strong><small>${esc([job.company, job.salary, job.workAddress || job.location].filter(Boolean).join(' · '))}</small><span>${esc(detail)}</span></li>`;
        }).join('')}
      </ul>
    </section>`).join('');
  return `<section class="panel screen-report" id="screen-report" data-started="${esc(report.startedAt)}">
    <div class="panel-heading"><h2>本次过滤掉的岗位 · ${report.excluded.length} 个</h2><small>${esc(new Date(report.startedAt).toLocaleString('zh-CN'))}</small></div>
    ${rendered ? `<div class="report-grid">${rendered}</div>` : `<div class="empty">${state.auto.running ? '正在筛选岗位' : '本次没有过滤掉岗位'}</div>`}
  </section>`;
}
function salaryRangeLabel({ minSalaryK, maxSalaryK }) {
  if (minSalaryK && maxSalaryK) return `月薪 ${minSalaryK}–${maxSalaryK}K`;
  if (minSalaryK) return `月薪至少 ${minSalaryK}K`;
  if (maxSalaryK) return `月薪最多 ${maxSalaryK}K`;
  return '月薪不限';
}
function board() {
  const candidates = view === 'board';
  const submitted = new Set(state.submittedIds || []);
  const jobs = state.jobs.filter(job => {
    if (view === 'submitted') return submitted.has(job.id);
    return state.candidateIds.includes(job.id);
  });
  const title = candidates ? '符合条件的岗位' : '已打招呼岗位';
  const emptyMessage = candidates ? state.auto.running ? '正在查找本次结果…' : '暂无符合条件的岗位。点击「搜索并筛选」开始查找。'
    : '暂无已打招呼岗位。招呼确认发送后会显示在这里。';
  const busy = state.auto.running || state.runner.running || state.runner.busy;
  const allSelected = jobs.length > 0 && jobs.every(job => checked.has(job.id));
  const aboveLimit = checked.size > state.config.batchLimit;
  const rows = jobs.map(job => `<article class="job-row ${!candidates ? 'reply-row' : ''} ${job.id === selected ? 'selected' : ''}" data-select="${esc(job.id)}" tabindex="0">
    ${!candidates ? '' : `<input type="checkbox" aria-label="选择 ${esc(job.title)}" data-check="${esc(job.id)}" ${checked.has(job.id) ? 'checked' : ''}>`}
    <div><div class="job-title">${esc(job.title)}</div><div class="job-company">${esc([job.company, job.recruiter, job.workAddress || job.location].filter(Boolean).join(' · '))}</div><div class="job-meta"><span class="salary">${esc(job.salary || '薪资未标注')}</span>${!candidates ? '' : `<span class="job-activity">HR 最近活跃：${esc(activityLabel(job) || '未标注')}</span>`}</div></div>
    <div class="job-side">${!candidates ? badge(job) : '<span class="muted">查看详情</span>'}</div>
  </article>${candidates && job.id === selected ? `<div class="candidate-detail" id="job-detail">${detail()}</div>` : ''}`).join('');
  const controls = !candidates
    ? `<div class="button-row"><button class="button secondary small" data-action="check">检查回复</button><button class="button secondary small" data-action="monitor">开启回复监听</button><button class="button ghost small" data-action="pause">暂停</button></div>`
    : `<div class="button-row"><button class="button secondary small" data-action="screen" ${busy ? 'disabled' : ''}>搜索并筛选</button><button class="button primary small" data-action="greet-selected" ${busy || !checked.size || aboveLimit ? 'disabled' : ''}>给选中岗位打招呼</button>${busy ? '<button class="button danger small" data-action="pause">暂停</button>' : ''}</div>`;
  const list = `<section class="panel"><div class="panel-heading"><h2>${title}</h2>${controls}</div>
    ${!candidates ? '' : `<div class="toolbar candidate-summary"><span role="status">${state.auto.phase === 'ready' ? `筛选完成 · 共 ${jobs.length} 个岗位` : state.auto.phase === 'idle' ? `共 ${jobs.length} 个岗位` : esc(state.auto.message)}</span><div class="candidate-actions"><span>${salaryRangeLabel(state.config)}</span>${state.auto.report ? `<a href="#screen-report">本次过滤 ${state.auto.report.excluded.length} 个</a>` : ''}<button type="button" class="button secondary small" data-action="toggle-select-all" ${busy || !jobs.length ? 'disabled' : ''}>${allSelected ? '取消全选' : '全选岗位'}</button><span class="selection-count" role="status">已选 ${checked.size} 个 · 每次最多 ${state.config.batchLimit} 个${aboveLimit ? '，请减少选中数量' : ''}</span></div></div>`}
    ${!candidates ? '' : `<form id="search-filters-form" class="toolbar district-form">
      <div class="filter-field"><label for="districts">区县</label><input id="districts" type="text" value="${esc(state.config.districts.join('，'))}" placeholder="余杭区，西湖区" aria-describedby="district-help"></div>
      <button class="button secondary small" type="submit" ${busy ? 'disabled' : ''}>应用</button>
      <small id="district-help" class="muted filter-help">多个区县用逗号分隔，留空表示不限。</small>
    </form>`}
    <div class="job-list">${rows || `<div class="empty">${emptyMessage}</div>`}</div></section>`;
  return !candidates ? `<div class="work-grid">${list}<section class="panel detail-panel" id="job-detail">${detail()}</section></div>` : list + (state.auto.report ? screenReport(state.auto.report) : '');
}
function detail() {
  const job = state.jobs.find(j => j.id === selected);
  if (!job) return '<div class="panel-heading"><h2>机会详情</h2><small>DETAILS</small></div><div class="empty"><div class="empty-symbol">◫</div><strong>选一个岗位，仔细看看。</strong>匹配依据、招呼草稿和 HR 回复<br>都会出现在这里。</div>';
  const draft = job.state === 'draft';
  return `<div class="panel-heading"><h2>机会详情</h2>${badge(job)}</div><div class="detail-body"><h3 class="detail-title">${esc(job.title || '尚未读取职位')}</h3><div class="detail-company">${esc(job.company)} ${esc(job.recruiter)}</div><a class="text-button" href="${esc(job.url)}" target="_blank" rel="noreferrer">查看原职位 ↗</a><div class="detail-actions"><button class="button secondary small" data-action="inspect-job" data-id="${job.id}">读取详情</button>${draft ? `<button class="button secondary small" data-action="analyze" data-id="${job.id}">生成招呼 / 匹配</button>` : `<button class="button ghost small" data-action="bind" data-id="${job.id}">绑定当前会话</button>`}</div>${job.description ? `<div class="detail-label">职位要求</div><div class="detail-text">${esc(job.description)}</div>` : ''}${job.reasons.length ? `<div class="detail-label">匹配依据</div><ul>${job.reasons.map(r => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}${job.gaps.length ? `<div class="detail-label">待确认条件</div><ul>${job.gaps.map(r => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}<div class="detail-label">招呼草稿</div><textarea id="greeting-editor" aria-label="招呼草稿" ${draft ? '' : 'readonly'}>${esc(job.greeting || '')}</textarea><div class="field-help">${state.config.greetingMode === 'platform' ? '当前为平台默认招呼：只执行开聊，不额外发送这段草稿。' : '当前为自定义模式：只有页面支持编辑且未自动发出消息时才使用草稿。'}</div>${draft ? `<div class="detail-actions"><button class="button secondary small" data-action="save-greeting" data-id="${job.id}">保存草稿</button></div>` : ''}${job.lastMessage ? `<div class="detail-label">HR 最新回复</div><div class="detail-text">${esc(job.lastMessage)}</div><div class="detail-actions"><button class="button secondary small" data-action="reply-draft" data-id="${job.id}">生成回复建议</button></div><div id="reply-draft" class="detail-text"></div>` : ''}${job.state === 'resume_ready' ? `<div class="detail-label">准备发送的附件</div><div class="detail-text">${esc(job.resumeName || '尚未配置，请到设置中填写附件名称')}</div><div class="detail-actions"><button class="button primary small" data-action="resume" data-id="${job.id}">发送这份简历</button></div>` : ''}${job.note ? `<div class="detail-note">${esc(job.note)}</div>` : ''}${['uncertain', 'review', 'reply_review', 'resume_ready', 'waiting_reply'].includes(job.state) ? `<button class="button ghost small" data-action="reconcile" data-id="${job.id}">记录人工核查结果</button>` : ''}${state.mode === 'demo' && ['waiting_reply', 'reply_review', 'resume_ready'].includes(job.state) ? `<div class="divider"></div><div class="detail-label">演示：模拟 HR 回复</div><div class="detail-actions"><button class="button secondary small" data-action="demo-resume" data-id="${job.id}">请发一份简历</button><button class="button secondary small" data-action="demo-question" data-id="${job.id}">询问到岗时间</button></div>` : ''}</div>`;
}
function settings() {
  const c = state.config;
  return `<form id="settings-form"><div class="settings-grid"><section class="panel"><div class="panel-heading"><h2>个人经历与求职偏好</h2><label class="button secondary small" for="profile-file">导入简历</label><input id="profile-file" type="file" accept=".pdf,.docx,.txt" hidden></div><div class="form-body"><label for="profile">简历事实</label><textarea id="profile" rows="11" placeholder="填写真实经历、项目和技能，或导入 PDF／DOCX／TXT 简历。">${esc(c.profile)}</textarea><div class="field-help">资料保存在本机。开启 AI 后，分析岗位时会将这些文字发送给你配置的模型服务。</div><label class="check"><input id="profile-confirmed" type="checkbox" ${c.profileConfirmed ? 'checked' : ''}>我已核对以上内容，确认它们是我的真实经历。</label><label for="keywords">目标岗位关键词</label><input id="keywords" type="text" value="${esc(c.keywords.join('，'))}" placeholder="Python，自动化，内部工具"><label for="excludes">排除词 / 不考虑的公司</label><input id="excludes" type="text" value="${esc(c.excludes.join('，'))}" placeholder="劳务派遣，培训招生，公司名称"><div class="field-help">排除词会在加入队列前再次检查；AI 匹配分仅用于排序。</div><label for="default-greeting">手动招呼模板</label><textarea id="default-greeting" rows="3">${esc(c.defaultGreeting)}</textarea><label for="greeting-mode">打招呼方式</label><select id="greeting-mode"><option value="platform" ${c.greetingMode === 'platform' ? 'selected' : ''}>平台默认招呼：开聊后核实结果，不额外补发</option><option value="compose" ${c.greetingMode === 'compose' ? 'selected' : ''}>自定义草稿：需要验证页面支持编辑</option></select></div></section><div><section class="panel"><div class="panel-heading"><h2>附件与任务</h2></div><div class="form-body"><label for="resume-name">BOSS 已上传的附件简历名称</label><input id="resume-name" type="text" value="${esc(c.resumeName)}" placeholder="张三_自动化工程师_2026.pdf"><div class="field-help">先在 BOSS 上传附件，填写页面显示的完整文件名。发送时必须唯一匹配。</div><div class="form-row"><div><label for="batch-limit">本次联系上限</label><input id="batch-limit" type="number" min="1" max="50" value="${c.batchLimit}"></div><div><label for="poll-seconds">回复检查间隔 / 秒</label><input id="poll-seconds" type="number" min="30" max="3600" value="${c.pollSeconds}"></div></div><label class="check"><input id="auto-resume" type="checkbox" ${c.autoResume ? 'checked' : ''}>开启监听后，HR 明确索要简历时自动发送指定附件。</label><div class="field-help">含糊回复进入待办；发送前再次核对最新消息、接收人及附件名称。</div></div></section><section class="panel"><div class="panel-heading"><h2>AI 服务</h2><span class="badge">自备模型</span></div><div class="form-body"><label class="check"><input id="ai-enabled" type="checkbox" ${c.ai.enabled ? 'checked' : ''}>开启 AI 岗位分析与消息草稿</label><label for="ai-url">兼容接口基础地址</label><input id="ai-url" type="url" value="${esc(c.ai.baseUrl)}" placeholder="https://你的服务地址/v1"><label for="ai-model">模型名称</label><input id="ai-model" type="text" value="${esc(c.ai.model)}" placeholder="服务商提供的模型 ID"><label for="ai-key">API 密钥</label><input id="ai-key" type="password" autocomplete="new-password" placeholder="${state.hasKey ? '已配置；留空保持当前密钥' : '尚未配置'}"><div class="field-help">面板填写的密钥仅存于当前服务进程，重启后需重填；也可设置 BOSS_AI_KEY 环境变量。</div><label class="check"><input id="clear-key" type="checkbox">清除当前密钥</label></div></section></div></div><div class="settings-footer"><button class="button primary" type="submit">保存设置</button><span class="muted">修改设置会暂停回复监听，保存后可重新开启。</span></div></form>`;
}
function diagnostics() {
  return `<div class="settings-grid"><section class="panel"><div class="panel-heading"><h2>当前页面诊断</h2><button class="button secondary small" data-action="inspect-current">检查页面</button></div><div class="form-body"><p class="muted">真实页面选择器仍需登录后验证。公司与招聘者无法唯一核实时，工具会停止发送。</p><div class="button-row"><button class="button secondary small" data-action="screenshot">查看浏览器截图</button></div><pre id="diagnostic-output" class="diagnostic-output">点击「检查页面」读取当前受控页面的元素匹配数量。</pre><label for="collect-url">职位列表页面地址</label><input id="collect-url" type="url" placeholder="https://www.zhipin.com/web/geek/job"><div class="detail-actions"><button class="button secondary small" data-action="collect">收集当前已加载岗位</button></div><div class="field-help">读取页面已加载的职位卡片，不自动翻页。可以在登录窗口浏览后再次收集。</div></div></section><section class="panel"><div class="panel-heading"><h2>浏览器与页面选择器</h2><span class="badge amber">需实测校准</span></div><form class="form-body" id="selectors-form"><label for="browser-path">Chrome／Edge 路径</label><input id="browser-path" type="text" value="${esc(state.config.browserPath)}" placeholder="留空自动查找本机 Chrome 或 Edge"><p class="field-help">所有字段使用 CSS 选择器。简历条目需精确定位到文件名；聊天身份区域必须同时包含公司和招聘者。</p><label for="selectors">页面适配 JSON</label><textarea id="selectors" class="code-area" spellcheck="false">${esc(JSON.stringify(state.config.selectors, null, 2))}</textarea><div class="detail-actions"><button class="button primary" type="submit">保存页面适配</button></div></form></section></div>`;
}
function history() {
  const submitted = new Set(state.submittedIds || []);
  const needReview = state.jobs.filter(job => ['review', 'uncertain'].includes(job.state) && !submitted.has(job.id));
  const review = needReview.length ? `<div class="work-grid"><section class="panel">
    <div class="panel-heading"><h2>待核查的招呼 · ${needReview.length} 个</h2></div>
    <div class="job-list">${needReview.map(job => `<article class="job-row reply-row ${job.id === selected ? 'selected' : ''}" data-select="${esc(job.id)}" tabindex="0"><div><div class="job-title">${esc(job.title)}</div><div class="job-company">${esc(job.company)}</div></div>${badge(job)}</article>`).join('')}</div>
  </section><section class="panel detail-panel" id="job-detail">${detail()}</section></div>` : '';
  const names = { filtered: '规则过滤', auto_started: '开始搜索筛选', auto_finished: '搜索筛选完成', auto_stopped: '搜索筛选停止', created: '加入清单', greeted: '招呼已发送', resume_sent: '简历已发送', reply: '收到回复', blocked: '操作暂停', uncertain: '结果待核查', check_failed: '检查未完成', reconciled: '人工核查', error: '发生异常' };
  return `${review}<section class="panel"><div class="panel-heading"><h2>最近 100 条操作</h2><button class="button secondary small" data-action="export">导出记录</button></div><div class="timeline">${state.events.map(event => `<div class="timeline-row"><time>${new Date(event.at).toLocaleString('zh-CN')}</time><b>${esc(names[event.kind] || event.kind)}</b><span>${esc(event.detail)}</span></div>`).join('') || '<div class="empty">还没有操作记录。</div>'}</div></section>`;
}
function extensionSetup() {
  return `<div class="settings-grid"><section class="panel"><div class="panel-heading"><h2>首次安装</h2><span class="badge">Edge / Chrome</span></div><div class="form-body"><ol class="extension-steps"><li>在你平常使用的浏览器打开 <code>edge://extensions</code> 或 <code>chrome://extensions</code>。</li><li>开启「开发人员模式」，点击「加载解压缩的扩展」，选择下面的文件夹。</li></ol><label for="extension-folder">扩展文件夹</label><input id="extension-folder" type="text" readonly value="${esc(extensionFolder())}"><button class="button secondary small" data-action="copy-extension-folder">复制文件夹路径</button><ol class="extension-steps" start="3"><li>正常登录 BOSS，进入职位页或聊天页；若该页面在安装前已打开，请刷新一次。</li><li>生成配对码，点击浏览器工具栏中的「向前 · BOSS 连接器」，粘贴配对码并连接。</li><li>保持 BOSS 为当前标签页，在扩展弹窗点击「绑定当前标签页」。</li></ol><p class="field-help">不启动调试浏览器，不接管登录页面。当前页面仍需完成「页面适配」检查后再使用真实队列。</p></div></section><section class="panel"><div class="panel-heading"><h2>本地服务配对</h2><span id="extension-status" class="badge">${state.extension.connected ? '已连接到绑定的 BOSS 标签页' : state.extension.paired ? '已配对，等待标签页心跳；请刷新 BOSS 页面并绑定' : '尚未配对'}</span></div><div class="form-body"><p>扩展中的服务地址填 <code>${esc(location.origin)}</code>。</p><button class="button primary" data-action="extension-code">生成一次性配对码</button><label for="pair-code">配对码 · 十分钟有效，仅使用一次</label><input id="pair-code" type="text" readonly value="${esc(pairing?.code || '')}" placeholder="点击上方按钮生成"><button class="button secondary small" data-action="copy-pair-code" ${pairing ? '' : 'disabled'}>复制配对码</button><p class="field-help">重新配对会使旧凭据失效。配对只建立连接；岗位须经你审核加入队列并启动后才会联系 HR。</p><div class="divider"></div><h3>任务执行方式</h3><p>当前：${state.transport === 'extension' ? '普通浏览器扩展' : state.transport === 'patchright' ? 'Patchright · 持久化 Edge' : '独立 Puppeteer 浏览器'}</p><div class="button-row"><button class="button primary small" data-action="select-patchright">使用 Patchright</button><button class="button secondary small" data-action="select-extension">使用普通浏览器扩展</button><button class="button ghost small" data-action="select-puppeteer">使用独立浏览器</button></div><p class="field-help">默认使用 Patchright 可见 Edge；无头模式可手动测试，登录是否有效以实际页面为准。普通浏览器扩展仍可作为另一种连接方式。</p></div></section></div>`;
}
function renderContent() {
  const report = $('#screen-report');
  const reportScroll = new Map();
  if (report?.dataset.started === state.auto.report?.startedAt && report) {
    for (const list of report.querySelectorAll('[data-report-rule]')) reportScroll.set(list.dataset.reportRule, list.scrollTop);
  }
  $('#content').innerHTML = view === 'extension' ? extensionSetup() : view === 'settings' ? settings() : view === 'diagnostics' ? diagnostics() : view === 'history' ? history() : board();
  for (const list of document.querySelectorAll('[data-report-rule]')) list.scrollTop = reportScroll.get(list.dataset.reportRule) || 0;
  if (view === 'settings') {
    $('label[for="default-greeting"]').insertAdjacentHTML('beforebegin', `<label for="jd-excludes">JD 排除关键词</label><input id="jd-excludes" type="text" value="${esc(state.config.jdExcludes.join('，'))}" placeholder="短期，外派，驻场"><div class="field-help">职位 JD 出现任意一个词就不联系；中英文逗号或换行分隔。按字面匹配，“非驻场”也会被排除。手动队列与一键投递都会检查。</div>`);
    $('label[for="batch-limit"]').textContent = '本次自动联系上限';
    $('label[for="resume-name"]').insertAdjacentHTML('beforebegin', `<label for="auto-scan-limit">一键投递：最多读取 JD 数量</label><input id="auto-scan-limit" type="number" min="1" max="200" value="${state.config.autoScanLimit}"><div class="field-help">达到扫描或联系上限后停止找新岗位，继续监听已联系 HR 的回复；不会自动无限翻页。</div>`);

    $('label[for="excludes"]').insertAdjacentHTML('beforebegin', `<label for="cities">目标城市</label><input id="cities" type="text" value="${esc(state.config.cities.join('，'))}" placeholder="上海，杭州；留空不限"><div class="form-row" role="group" aria-label="月薪范围"><div><label for="min-salary">岗位月薪下限 / K</label><input id="min-salary" type="number" min="0" max="500" step="0.5" value="${state.config.minSalaryK}"></div><div><label for="max-salary">岗位月薪上限 / K</label><input id="max-salary" type="number" min="0" max="500" step="0.5" value="${state.config.maxSalaryK}"></div></div><div class="field-help">岗位标注的月薪区间需完整落在设置范围内。填 0 表示该端不限。</div>`);
  }
  if (view === 'settings') {
    $('label[for="jd-excludes"]').insertAdjacentHTML('beforebegin', `<label for="max-inactive-days">招聘者不活跃过滤（天）</label><input id="max-inactive-days" type="number" min="0" max="365" value="${state.config.maxInactiveDays}"><div class="field-help">默认跳过 7 天及以上未活跃的招聘者，0 表示关闭。BOSS 未显示活跃状态时保留岗位。</div>`);
    toggleComposer();
  }
  if (view === 'diagnostics') {
    $('label[for="browser-path"]').insertAdjacentHTML('beforebegin', `<label class="check"><input id="browser-compatibility" type="checkbox" ${state.config.browserCompatibility ? 'checked' : ''}>兼容启动模式</label><div class="field-help">仅用于旧 Puppeteer 通道：省略自动化参数并跳过调试暂停。Patchright 使用自己的驱动机制，不启用此项。</div>`);
    $('[data-action="inspect-current"]').insertAdjacentHTML('beforebegin', '<button class="button secondary small" data-action="load-diagnostics">加载诊断</button>');
  }
  if ($('#job-detail')) {
    if (state.config.greetingMode === 'platform') {
      const editor = $('#greeting-editor');
      if (editor) { editor.hidden = true; editor.previousElementSibling.textContent = 'BOSS 平台招呼'; editor.nextElementSibling.textContent = '使用 BOSS 上已设置的招呼，不需要填写模板或配置 AI。'; }
      document.querySelectorAll('[data-action="save-greeting"],[data-action="analyze"]').forEach(button => button.hidden = true);
    }
    if (state.mode === 'demo') {
      const link = $('#job-detail a');
      if (link) { link.removeAttribute('href'); link.removeAttribute('target'); link.textContent = '虚构岗位 · 不打开外部页面'; }
    }
    const job = state.jobs.find(j => j.id === selected);
    if (job && ['review', 'queued', 'filtered'].includes(job.state)) $('#job-detail .detail-body')?.insertAdjacentHTML('beforeend', `<div class="detail-actions"><button class="button secondary small" data-action="reset-job" data-id="${job.id}">返回草稿重新审核</button></div>`);
  }
}
function toggleComposer() {
  const compose = $('#greeting-mode')?.value === 'compose';
  const input = $('#default-greeting');
  if (input) { input.hidden = !compose; $('label[for="default-greeting"]').hidden = !compose; }
}
function navigate(name) {
  if (view !== name) selected = '';
  view = name; document.querySelectorAll('[data-view]').forEach(button => button.classList.toggle('active', button.dataset.view === name));
  const [label, title, description] = viewInfo[name]; $('#page-label').textContent = label; $('#page-title').textContent = title; $('#page-description').textContent = description; renderContent();
}
async function action(name, id) {
  if (name === 'close-dialog') { document.querySelectorAll('dialog[open]').forEach(d => d.close()); return; }
  if (name === 'import') { $('#import-dialog').showModal(); return; }
  if (name === 'reconcile') { reconcileId = id; $('#reconcile-note').value = ''; $('#reconcile-dialog').showModal(); return; }
  if (name === 'export') {
    const blob = new Blob([JSON.stringify({ exportedAt: new Date().toISOString(), mode: state.mode, jobs: state.jobs, events: state.events }, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob); const link = document.createElement('a'); link.href = url; link.download = `求职记录-${new Date().toISOString().slice(0, 10)}.json`; link.click(); URL.revokeObjectURL(url); return;
  }
  // Pause remains available while another request is waiting for the browser.
  if (name === 'pause') { await api('/pause', {}); toast('已请求暂停；已发出的操作会先核实结果。'); await refresh(); return; }
  if (pending) { toast('上一项操作还在进行，请稍候。'); return; }
  pending = true;
  try {
    if (['visible', 'headless', 'demo', 'inspect-job', 'inspect-current', 'check', 'collect', 'analyze', 'resume'].includes(name)) toast('正在处理，请稍候…');
    switch (name) {
      case 'extension-code': pairing = await api('/extension/code', {}); renderContent(); toast('已生成，请粘贴到浏览器扩展弹窗。'); break;
      case 'copy-extension-folder': await navigator.clipboard.writeText(extensionFolder()); toast('文件夹路径已复制'); break;
      case 'copy-pair-code': if (!pairing) throw new Error('请先生成配对码'); await navigator.clipboard.writeText(pairing.code); toast('配对码已复制'); break;
      case 'select-patchright': case 'select-extension': case 'select-puppeteer': await api('/transport', { transport: name.replace('select-', '') }); await refresh(false); renderContent(); toast('执行方式已切换'); break;
      case 'refresh': await refresh(); break;
      case 'demo': await api('/mode', { mode: state.mode === 'demo' ? 'real' : 'demo' }); selected = ''; checked.clear(); await refresh(); renderContent(); toast(state.mode === 'demo' ? '已进入隔离的本地演示。可以筛选岗位后勾选打招呼。' : '已返回真实工作区'); break;
      case 'visible': await api('/browser', { headless: false }); toast('已打开浏览器窗口，请在窗口内操作登录。'); break;
      case 'headless': await api('/browser', { headless: true }); toast('已使用同一专用用户目录重启为无头模式。'); break;
      case 'close-browser': await api('/browser/close', {}); toast('浏览器已关闭'); break;
      case 'reset-job': await api('/jobs/reset', { id }); toast('已返回草稿，请重新核对。'); break;
      case 'screen':
        state = await api('/jobs/screen', {});
        checked.clear(); selected = ''; renderContent();
        toast('正在搜索并筛选岗位'); break;
      case 'greet-selected': await api('/jobs/greet-selected', { ids: [...checked] }); checked.clear(); selected = ''; toast('正在给选中岗位打招呼，成功后可在「已打招呼」查看'); break;
      case 'monitor': await api('/monitor', {}); toast('回复监听已开启'); break;
      case 'check': await api('/check', {}); toast('回复检查结束，请查看待办或操作记录。'); break;
      case 'inspect-job': await api('/inspect', { id }); toast('岗位详情已更新，请核对公司和招聘者。'); break;
      case 'analyze': await api('/jobs/analyze', { id }); toast('已生成草稿，请核对内容。'); break;
      case 'save-greeting': await api('/jobs/update', { id, greeting: $('#greeting-editor').value }); toast('招呼草稿已保存'); break;
      case 'bind': await api('/jobs/bind', { id }); toast('已核实并绑定当前会话'); break;
      case 'resume': await api('/resume', { id }); toast('简历任务结束，请查看实际结果。'); break;
      case 'reply-draft': { const result = await api('/jobs/reply', { id }); $('#reply-draft').textContent = result.text; toast('仅生成建议，请自行核对后到 BOSS 回复。'); return; }
      case 'demo-resume': case 'demo-question': await api('/demo/reply', { id, message: name === 'demo-resume' ? '您好，请发一份附件简历，谢谢。' : '您好，您最快什么时候可以到岗？' }); await api('/check', {}); toast('模拟回复已加入，已检查处理结果。'); break;
      case 'inspect-current': { const result = await api('/inspect', {}); $('#diagnostic-output').textContent = JSON.stringify(result, null, 2); return; }
      case 'load-diagnostics': { const result = await api('/browser/diagnostics'); $('#diagnostic-output').textContent = JSON.stringify(result, null, 2); return; }
      case 'collect': { const result = await api('/jobs/collect', { url: $('#collect-url').value }); toast(`已收集 ${result.jobs.length} 个岗位，请回工作台读取详情。`); break; }
      case 'screenshot': {
        const { name: file } = await api('/screenshot', {});
        const response = await fetch(`/api/screenshot/${file}`, { headers: { 'X-Session-Token': token } });
        if (!response.ok) throw new Error('截图读取失败');
        if (screenshotUrl) URL.revokeObjectURL(screenshotUrl);
        screenshotUrl = URL.createObjectURL(await response.blob()); $('#page-preview').src = screenshotUrl; $('#preview-dialog').showModal(); break;
      }
    }
    await refresh(false); if (['board', 'submitted', 'history'].includes(view)) renderContent();
  } finally { pending = false; }
}
document.addEventListener('click', event => {
  const nav = event.target.closest('[data-view]'); if (nav) { navigate(nav.dataset.view); return; }
  if (event.target.closest('[data-action="toggle-select-all"]')) {
    if (pending || view !== 'board') return;
    const ids = state.candidateIds;
    checked = ids.every(id => checked.has(id)) ? new Set() : new Set(ids);
    renderContent();
    $('[data-action="toggle-select-all"]')?.focus({ preventScroll: true });
    return;
  }
  const button = event.target.closest('[data-action]'); if (button) { action(button.dataset.action, button.dataset.id).catch(error => toast(error.message, true)); return; }
  const row = event.target.closest('[data-select]');
  if (row && !event.target.matches('input')) { selected = selected === row.dataset.select ? '' : row.dataset.select; renderContent(); }
});
document.addEventListener('keydown', event => { const row = event.target.closest('[data-select]'); if (row && event.target === row && event.key === 'Enter') { selected = selected === row.dataset.select ? '' : row.dataset.select; renderContent(); } });
document.addEventListener('change', async event => {
  const input = event.target;
  if (input.id === 'greeting-mode') toggleComposer();
  if (input.dataset.check) { input.checked ? checked.add(input.dataset.check) : checked.delete(input.dataset.check); renderContent(); }
  if (input.id === 'profile-file' && input.files[0]) {
    const file = input.files[0];
    if (file.size > 10 * 1024 * 1024) { toast('文件超过10MB', true); return; }
    const reader = new FileReader();
    reader.onload = async () => { try { const result = await api('/profile/import', { name: file.name, data: reader.result.split(',')[1] }); $('#profile').value = result.text; $('#profile-confirmed').checked = false; toast(result.truncated ? '已导入前30000字，请核对并保存。' : '已提取文字，请核对后勾选确认并保存。'); } catch (error) { toast(error.message, true); } };
    reader.readAsDataURL(file);
  }
});
document.addEventListener('input', event => { if (event.target.id === 'profile') $('#profile-confirmed').checked = false; });
const listValue = id => $(id).value.split(/[,，\n]/).map(s => s.trim()).filter(Boolean);
document.addEventListener('submit', async event => {
  event.preventDefault(); if (pending) return;
  pending = true;
  try {
    switch (event.target.id) {
      case 'import-form': await api('/jobs/import', { urls: $('#job-urls').value.split(/\s+/).filter(Boolean) }); $('#import-dialog').close(); $('#job-urls').value = ''; await refresh(false); renderContent(); toast('链接已加入清单，请读取详情。'); break;
      case 'search-filters-form': {
        state = await api('/settings/districts', { districts: $('#districts').value });
        checked.clear(); selected = ''; await refresh(false); renderContent();
        toast('筛选条件已应用，可点击「搜索并筛选」查找岗位');
        break;
      }
      case 'settings-form': {
        const config = { ...state.config, profile: $('#profile').value, profileConfirmed: $('#profile-confirmed').checked, keywords: listValue('#keywords'), cities: listValue('#cities'), minSalaryK: Number($('#min-salary').value), maxSalaryK: Number($('#max-salary').value), excludes: listValue('#excludes'), jdExcludes: listValue('#jd-excludes'), maxInactiveDays: Number($('#max-inactive-days').value), autoScanLimit: Number($('#auto-scan-limit').value), defaultGreeting: $('#default-greeting').value, greetingMode: $('#greeting-mode').value, resumeName: $('#resume-name').value.trim(), batchLimit: Number($('#batch-limit').value), pollSeconds: Number($('#poll-seconds').value), autoResume: $('#auto-resume').checked, ai: { enabled: $('#ai-enabled').checked, baseUrl: $('#ai-url').value.trim(), model: $('#ai-model').value.trim() } };
        await api('/settings', { config, apiKey: $('#ai-key').value, clearKey: $('#clear-key').checked }); await refresh(false); renderContent(); toast('设置已保存'); break;
      }
      case 'selectors-form': await api('/settings', { config: { ...state.config, browserPath: $('#browser-path').value.trim(), browserCompatibility: $('#browser-compatibility').checked, selectors: JSON.parse($('#selectors').value) } }); await refresh(false); toast('页面适配已保存，启动参数在重开浏览器后生效。'); break;
      case 'reconcile-form': await api('/reconcile', { id: reconcileId, state: $('#reconcile-state').value, note: $('#reconcile-note').value }); $('#reconcile-dialog').close(); await refresh(false); renderContent(); toast('人工核查结果已记录'); break;
    }
  } catch (error) { toast(error.message, true); } finally { pending = false; }
});
await refresh(false).then(renderContent).catch(error => { $('#connection-status').textContent = '本地服务未连接'; toast(error.message, true); });
setInterval(() => { if (!pending) refresh().catch(() => $('#connection-status').textContent = '连接中断，请检查启动窗口'); }, 2000);
