const $ = s => document.querySelector(s);
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let token = $('meta[name="session-token"]').content;
let state, view = 'board', selected = '', checked = new Set(), pending = false, toastTimer, reconcileId = '', lastFailureId;
let settingsTimer, settingsDirty = false, settingsSave, settingsForm, settingsBaseConfig;
let districtDraft = null, lastSnapshotJson = '', highlightDuplicateRecipients = false;
const replyDrafts = new Map();
const EMAIL_LOOKUP_LIMIT = 200;
const timelinePreviewSize = 10;
let timelineExpanded = false;
const labels = { draft: '待审核', filtered: '已过滤', queued: '待打招呼', greeting: '正在打招呼', waiting_reply: '等待 HR 回复', reply_review: '回复待处理', resume_ready: '待发简历', sending_resume: '正在发送简历', resume_sent: '简历已发送', closed: '已结束', review: '需要核对', uncertain: '结果待核查' };
const viewInfo = { board: ['投递工作台', '机会清单', '筛选岗位，查看详情并选择要联系的招聘者。'], history: ['操作记录', '操作记录', '查看筛选、联系和发送结果。'], settings: ['求职与 AI 设置', '求职与 AI 设置', '管理筛选条件、求职资料和服务配置。'] };
function badge(job) { const color = ['uncertain', 'review'].includes(job.state) ? 'red' : ['resume_ready', 'reply_review'].includes(job.state) ? 'amber' : ['waiting_reply', 'resume_sent'].includes(job.state) ? 'green' : ''; return `<span class="badge ${color}">${labels[job.state] || esc(job.state)}</span>`; }
viewInfo.submitted = ['已打招呼', '已打招呼', '查看岗位的招呼状态和 HR 回复。'];
function toast(message, error = false) { const box = $('#toast'); box.textContent = message; box.classList.toggle('error', error); box.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => box.hidden = true, error ? 10000 : 4500); }
function browserNeedsVerification() { return state.browser.url === 'https://www.zhipin.com/web/passport/zp/verify.html'; }
function activeRestriction() { return state.browser?.restriction || state.auto?.restriction || state.auto?.report?.restriction || null; }
function formatRestrictionNotice(restriction) {
  const title = restriction.status === 403 || restriction.reason === '访问受限'
    ? `BOSS ${restriction.status === 403 ? '403 ' : ''}访问受限`
    : `BOSS 提示「${restriction.reason}」`;
  const recovery = restriction.recoveryAt ? `预计恢复时间：${restriction.recoveryAt}` : '请稍后再试';
  return `${title}（${recovery}）。请勿频繁刷新，等待恢复后再继续操作。`;
}
function formatRestrictionSummary(restriction) {
  const title = restriction.status === 403 || restriction.reason === '访问受限'
    ? `BOSS ${restriction.status === 403 ? '403 ' : ''}访问受限`
    : `BOSS 提示「${restriction.reason}」`;
  return restriction.recoveryAt ? `${title} · 恢复时间 ${restriction.recoveryAt}` : title;
}
async function api(path, body, sessionToken = token) {
  const headers = { 'X-Session-Token': sessionToken };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    if (state?.account) headers['X-Workspace'] = path === '/settings' ? `${body.mode}:${body.account}` : `${state.mode}:${state.account}`;
  }
  const response = await fetch(`/api${path}`, { method: body === undefined ? 'GET' : 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error || '操作失败'), { status: response.status, code: result.code, groups: result.groups });
  return result;
}
async function renewSettingsSession(mode, account) {
  const response = await fetch('/', { cache: 'no-store' });
  if (!response.ok) throw new Error('暂时无法恢复会话，请稍后再修改设置');
  const page = new DOMParser().parseFromString(await response.text(), 'text/html');
  const newToken = page.querySelector('meta[name="session-token"]')?.content;
  if (!newToken) throw new Error('暂时无法恢复会话，请稍后再修改设置');
  const workspace = await api('/state', undefined, newToken);
  if (workspace.mode !== mode || workspace.account !== account) throw new Error('工作区已切换，请切回原账号后再保存设置');
  token = newToken;
}
async function refresh(render = true, fromPoll = false) {
  const previous = state;
  state = await api('/state');
  const nextSnapshotJson = JSON.stringify(state);
  const stateChanged = nextSnapshotJson !== lastSnapshotJson;
  lastSnapshotJson = nextSnapshotJson;
  const workspaceChanged = previous && (state.mode !== previous.mode || state.account !== previous.account);
  if (workspaceChanged) {
    checked.clear(); selected = ''; lastFailureId = undefined; districtDraft = null; replyDrafts.clear(); highlightDuplicateRecipients = false;
    if (!settingsDirty && !settingsSave) { settingsForm = undefined; settingsBaseConfig = undefined; }
  }
  const failure = state.events.find(event => ['blocked', 'uncertain', 'error', 'auto_stopped'].includes(event.kind));
  if (lastFailureId !== undefined && failure && failure.id !== lastFailureId) toast(failure.detail, true);
  lastFailureId = failure?.id || 0;
  const restriction = activeRestriction();
  $('#connection-status').textContent = browserNeedsVerification() ? '● BOSS 待验证'
    : state.browser?.restriction ? '● BOSS 访问受限'
    : state.browser.warning ? '● 浏览器页面异常'
    : state.auto?.phase === 'cooling' ? '● 冷却暂停中'
    : state.auto?.running ? '● 正在筛选岗位'
    : state.runner.busy ? '● 正在处理任务'
    : state.runner.monitoring ? '● 正在检查回复'
    : restriction ? '● 上次访问受限'
    : '● 本地服务已连接';
  $('#nav-count').textContent = state.candidateIds.length;
  $('#submitted-count').textContent = state.submittedIds?.length || 0;
  $('#mode-button').textContent = state.mode === 'demo' ? '返回真实工作区' : '体验本地演示';
  const accountButton = $('#account-button');
  accountButton.hidden = state.mode !== 'real';
  accountButton.textContent = state.account === 'secondary' ? '账号 2 · 切换到账号 1' : '账号 1 · 切换到账号 2';
  const notice = $('#mode-notice');
  if (state.mode === 'demo') {
    notice.classList.add('demo');
    notice.hidden = false;
    notice.textContent = '本地演示：使用隔离浏览器和虚构岗位，网络请求已拦截。演示数据在服务重启后清空。';
  } else if (restriction) {
    notice.classList.remove('demo');
    notice.hidden = false;
    notice.textContent = formatRestrictionNotice(restriction);
  } else {
    notice.classList.remove('demo');
    notice.hidden = true;
    notice.textContent = '';
  }
  checked = new Set([...checked].filter(id => state.candidateIds.includes(id)));
  if (view === 'settings' && settingsForm && !settingsDirty && !settingsSave
    && (workspaceChanged || settingsForm.dataset.version !== (state.configVersion || ''))) {
    syncSettingsForm(settingsForm, state);
  }
  const editing = document.activeElement?.matches('textarea,input:not([type=checkbox]):not([type=file]),select,[contenteditable=true]');
  if (render && (workspaceChanged || (['board', 'submitted', 'history'].includes(view) && !editing && (!fromPoll || stateChanged)))) renderContent();
}
function activityLabel(job) {
  let activity = (job.recruiterActivity || '').trim();
  if (job.recruiter && activity.startsWith(job.recruiter)) activity = activity.slice(job.recruiter.length);
  return activity.replace(/^[\s·|：:]+/, '').replace(/\s+/g, ' ').trim();
}
function screenReport(report) {
  const jobs = new Map(state.jobs.map(job => [job.id, job]));
  const candidateSet = new Set(state.candidateIds);
  const excluded = report.excluded.filter(entry => !candidateSet.has(entry.jobId));
  const columns = new Map();
  for (const { jobId, issues } of excluded) {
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
    <div class="panel-heading"><h2>本次过滤掉的岗位 · ${excluded.length} 个</h2><small>${esc(new Date(report.startedAt).toLocaleString('zh-CN'))}</small></div>
    ${rendered ? `<div class="report-grid">${rendered}</div>` : `<div class="empty">${state.auto.running ? '正在筛选岗位' : '本次没有过滤掉岗位'}</div>`}
  </section>`;
}
function salaryRangeLabel({ minSalaryK, maxSalaryK }) {
  if (minSalaryK && maxSalaryK) return `月薪 ${minSalaryK}–${maxSalaryK}K`;
  if (minSalaryK) return `月薪至少 ${minSalaryK}K`;
  if (maxSalaryK) return `月薪最多 ${maxSalaryK}K`;
  return '月薪不限';
}
function recruitingEmailCard(id, showEvidence = false) {
  const result = state.recruitingEmail?.matches[id];
  if (!result) return '';
  if (result.kind === 'not_found') return '<div class="recruiting-email muted">未找到公开招聘邮箱</div>';
  const { email, sourceUrl, evidence } = result.contact;
  const label = result.kind === 'job' ? '岗位投递邮箱' : '公司通用招聘邮箱';
  return `<div class="recruiting-email"><span>${label} · <strong>${esc(email)}</strong></span>
    <a href="${esc(sourceUrl)}" target="_blank" rel="noopener noreferrer">查看来源 ↗</a>
    ${showEvidence ? `<div class="field-help">${esc(evidence)}</div>` : ''}</div>`;
}
function recruitingEmailControls(busy) {
  const lookup = state.recruitingEmail;
  if (!lookup) return '';
  const count = checked.size || state.candidateIds.length;
  const aboveEmailLimit = count > EMAIL_LOOKUP_LIMIT;
  const label = checked.size ? '查询选中岗位邮箱' : '查询招聘邮箱';
  const limitNotice = aboveEmailLimit
    ? (checked.size > EMAIL_LOOKUP_LIMIT
      ? `已选 ${checked.size} 个，一次最多查询 ${EMAIL_LOOKUP_LIMIT} 个岗位，请缩小勾选范围`
      : `共 ${count} 个岗位，一次最多查询 ${EMAIL_LOOKUP_LIMIT} 个，请先勾选不超过 ${EMAIL_LOOKUP_LIMIT} 个岗位`)
    : '';
  const status = lookup.running
    ? (lookup.total ? `邮箱查询 ${lookup.completed}/${lookup.total}` : '')
    : (limitNotice || lookup.error || (lookup.total ? `邮箱查询 ${lookup.completed}/${lookup.total}` : ''));
  return `<button class="button secondary small" data-action="lookup-recruiting-email" ${busy || !count || aboveEmailLimit || lookup.running ? 'disabled' : ''}>${lookup.running ? '正在查询邮箱…' : label}</button>${status ? `<span class="email-lookup-status" role="status">${esc(status)}</span>` : ''}`;
}
function findDuplicateRecipientGroups(jobs) {
  const byRecipient = new Map();
  for (const job of jobs) {
    if (!checked.has(job.id) || !job.company || !job.recruiter) continue;
    const key = `${job.company}\0${job.recruiter}`;
    const group = byRecipient.get(key);
    if (group) group.jobIds.push(job.id);
    else byRecipient.set(key, { company: job.company, recruiter: job.recruiter, jobIds: [job.id] });
  }
  return [...byRecipient.values()]
    .filter(group => group.jobIds.length > 1)
    .map((group, index) => ({ ...group, index: index + 1 }));
}
function scrollToDuplicateJob(id, focusCheckbox = false) {
  if (!id) return;
  const row = document.querySelector(`[data-select="${CSS.escape(id)}"]`);
  row?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  if (focusCheckbox) row?.querySelector('input[data-check]')?.focus({ preventScroll: true });
}
function board() {
  const candidates = view === 'board';
  const submitted = new Set(state.submittedIds || []);
  const candidateSet = new Set(state.candidateIds);
  const restriction = activeRestriction();
  const jobs = state.jobs.filter(job => {
    if (view === 'submitted') return submitted.has(job.id);
    return candidateSet.has(job.id);
  });
  const duplicateGroups = candidates && highlightDuplicateRecipients ? findDuplicateRecipientGroups(jobs) : [];
  if (candidates && highlightDuplicateRecipients && !duplicateGroups.length) highlightDuplicateRecipients = false;
  const duplicateByJobId = new Map();
  for (const group of duplicateGroups) {
    for (const jobId of group.jobIds) duplicateByJobId.set(jobId, group);
  }
  const title = candidates ? '符合条件的岗位' : '已打招呼岗位';
  const emptyMessage = candidates ? state.auto.running ? '正在查找本次结果…'
    : restriction ? formatRestrictionNotice(restriction)
    : ['error', 'paused'].includes(state.auto.phase)
    ? '本次搜索提前结束，当前没有已筛出的岗位。' : '暂无符合条件的岗位。点击「搜索并筛选」开始查找。'
    : '暂无已打招呼岗位。招呼确认发送后会显示在这里。';
  const busy = state.auto.running || state.runner.running || state.runner.busy;
  const allSelected = jobs.length > 0 && jobs.every(job => checked.has(job.id));
  const aboveLimit = checked.size > state.config.batchLimit;
  const rows = jobs.map(job => {
    const dup = candidates ? duplicateByJobId.get(job.id) : null;
    return `<article class="job-row ${!candidates ? 'reply-row' : ''} ${job.id === selected ? 'selected' : ''} ${dup ? 'duplicate-recipient' : ''}" data-select="${esc(job.id)}" ${dup ? `data-duplicate-group="${dup.index}"` : ''} tabindex="0">
    ${!candidates ? '' : `<input type="checkbox" aria-label="选择 ${esc(job.title)}" data-check="${esc(job.id)}" ${checked.has(job.id) ? 'checked' : ''}>`}
    <div><div class="job-heading"><div class="job-title">${esc(job.title)}</div>${dup ? `<span class="badge amber duplicate-badge" data-duplicate-group="${dup.index}">同公司/招聘者 · 第 ${dup.index} 组（已选 ${dup.jobIds.length} 个）</span>` : ''}${candidates ? `<span class="job-detail-hint">${job.id === selected ? '收起详情' : '查看详情'}</span>` : ''}</div><div class="job-company">${esc([job.company, job.recruiter, job.workAddress || job.location].filter(Boolean).join(' · '))}</div><div class="job-meta"><span class="salary">${esc(job.salary || '薪资未标注')}</span>${!candidates ? '' : `<span class="job-activity">HR 最近活跃：${esc(activityLabel(job) || '未标注')}</span>`}</div>${candidates ? recruitingEmailCard(job.id) : ''}</div>
    ${candidates ? '' : `<div class="job-side">${badge(job)}</div>`}
  </article>${candidates && job.id === selected ? `<div class="candidate-detail" id="job-detail">${detail()}${recruitingEmailCard(job.id, true)}</div>` : ''}`;
  }).join('');
  const duplicateBanner = duplicateGroups.length ? `<div class="duplicate-banner" role="alert">
    <div class="duplicate-banner-text">
      <strong>本次选择中有同公司、同招聘者岗位</strong>，每组请只保留 1 个（已在下方标注）：
      <span class="duplicate-groups">${duplicateGroups.map(group => `<button type="button" class="duplicate-group-chip" data-action="focus-duplicate" data-id="${esc(group.jobIds[0])}">第 ${group.index} 组：${esc(group.company)} · ${esc(group.recruiter)}（${group.jobIds.length} 个）</button>`).join('')}</span>
    </div>
    <button type="button" class="button secondary small" data-action="dedupe-selected">每组仅保留第 1 个</button>
  </div>` : '';
  const jobList = `<div class="job-list">${rows || `<div class="empty">${emptyMessage}</div>`}</div>`;
  if (!candidates) return `<div class="work-grid">
    <section class="panel"><div class="panel-heading"><h2>${title}</h2><div class="button-row"><button class="button secondary small" data-action="check">检查回复</button><button class="button secondary small" data-action="monitor">开启回复监听</button><button class="button ghost small" data-action="pause">暂停</button></div></div>${jobList}</section>
    <section class="panel detail-panel" id="job-detail">${detail()}</section>
  </div>`;
  const report = state.auto.report;
  const coverage = new Map();
  for (const row of report?.coverage || []) {
    const district = row.district || '不限区县';
    const totals = coverage.get(district) || { scanned: 0, limit: 0 };
    totals.scanned += row.scanned;
    totals.limit += row.limit;
    coverage.set(district, totals);
  }
  const coverageSummary = [...coverage].map(([district, { scanned, limit }]) => `${district} ${scanned}/${limit}`).join('，');
  const excludedCount = report ? report.excluded.filter(entry => !candidateSet.has(entry.jobId)).length : 0;
  const summary = browserNeedsVerification() ? '请在 BOSS 浏览器窗口完成安全验证后重新搜索'
    : !state.auto.running && restriction ? esc(formatRestrictionSummary(restriction))
    : state.auto.phase === 'ready' ? `筛选完成 · 共 ${jobs.length} 个岗位` : state.auto.phase === 'idle' ? `共 ${jobs.length} 个岗位` : esc(state.auto.message);
  return `<section class="panel filter-panel" aria-labelledby="search-title">
    <div class="panel-heading"><h2 id="search-title">筛选岗位</h2><button type="button" class="button primary" data-action="screen" ${busy ? 'disabled' : ''}>搜索并筛选</button></div>
    <div class="search-options">
      <form id="search-filters-form" class="district-form">
        <label for="districts">区县</label><input id="districts" type="text" value="${esc(districtDraft ?? state.config.districts.join('，'))}" placeholder="余杭区，西湖区" aria-describedby="district-help">
        <button class="button secondary small" type="submit" ${busy ? 'disabled' : ''}>应用</button>
        <small id="district-help" class="muted filter-help">逗号分隔，各区县单独计算 JD 额度。留空不限区县。</small>
      </form>
      <div class="search-summary"><span>${salaryRangeLabel(state.config)}</span>${report ? `<a href="#screen-report">本次过滤 ${excludedCount} 个</a>` : ''}
        ${coverageSummary ? `<span class="muted" id="jd-coverage">本次 JD 读取 ${esc(coverageSummary)}</span>` : ''}
      </div>
    </div>
  </section>
  <section class="panel candidate-panel" aria-labelledby="candidate-title">
    <div class="panel-heading candidate-summary"><h2 id="candidate-title">${title}</h2><span role="status">${summary}</span></div>
    <div class="selection-toolbar">
      <div class="selection-tools">
        <button type="button" class="button secondary small" data-action="toggle-select-all" ${busy || !jobs.length ? 'disabled' : ''}>${allSelected ? '取消全选' : '全选岗位'}</button>
        <span class="selection-count" role="status">已选 ${checked.size} 个 · 每次最多 ${state.config.batchLimit} 个${aboveLimit ? '，请减少选中数量' : ''}</span>
      </div>
      <div class="selection-actions">
        ${recruitingEmailControls(state.auto.running)}
        <button class="button ${checked.size && !aboveLimit ? 'primary' : 'secondary'} small" data-action="greet-selected" ${busy || !checked.size || aboveLimit ? 'disabled' : ''}>给选中岗位打招呼</button>
        ${busy ? '<button class="button danger small" data-action="pause">暂停</button>' : ''}
      </div>
    </div>
    ${duplicateBanner}
    ${jobList}
  </section>${report ? screenReport(report) : ''}`;
}
function detail() {
  const job = state.jobs.find(j => j.id === selected);
  if (!job) return '<div class="panel-heading"><h2>机会详情</h2></div><div class="empty"><div class="empty-symbol">◫</div><strong>选一个岗位，仔细看看。</strong>匹配依据、招呼草稿和 HR 回复<br>都会出现在这里。</div>';
  const draft = job.state === 'draft';
  const savedReply = replyDrafts.get(job.id);
  const replySuggestion = savedReply && savedReply.lastIncoming === job.lastIncoming ? savedReply.text : '';
  return `<div class="panel-heading"><h2>机会详情</h2>${badge(job)}</div><div class="detail-body"><h3 class="detail-title">${esc(job.title || '尚未读取职位')}</h3><div class="detail-company">${esc(job.company)} ${esc(job.recruiter)}</div><a class="text-button" href="${esc(job.url)}" target="_blank" rel="noreferrer">查看原职位 ↗</a><div class="detail-actions"><button class="button secondary small" data-action="inspect-job" data-id="${job.id}">读取详情</button>${draft ? `<button class="button secondary small" data-action="analyze" data-id="${job.id}">生成招呼 / 匹配</button>` : `<button class="button ghost small" data-action="bind" data-id="${job.id}">绑定当前会话</button>`}</div>${job.description ? `<div class="detail-label">职位要求</div><div class="detail-text">${esc(job.description)}</div>` : ''}${job.reasons.length ? `<div class="detail-label">匹配依据</div><ul>${job.reasons.map(r => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}${job.gaps.length ? `<div class="detail-label">待确认条件</div><ul>${job.gaps.map(r => `<li>${esc(r)}</li>`).join('')}</ul>` : ''}<div class="detail-label">招呼草稿</div><textarea id="greeting-editor" aria-label="招呼草稿" ${draft ? '' : 'readonly'}>${esc(job.greeting || '')}</textarea><div class="field-help">${state.config.greetingMode === 'platform' ? '当前为平台默认招呼：只执行开聊，不额外发送这段草稿。' : '当前为自定义模式：只有页面支持编辑且未自动发出消息时才使用草稿。'}</div>${draft ? `<div class="detail-actions"><button class="button secondary small" data-action="save-greeting" data-id="${job.id}">保存草稿</button></div>` : ''}${job.lastMessage ? `<div class="detail-label">HR 最新回复</div><div class="detail-text">${esc(job.lastMessage)}</div><div class="detail-actions"><button class="button secondary small" data-action="reply-draft" data-id="${job.id}">生成回复建议</button></div><div id="reply-draft" class="detail-text">${esc(replySuggestion)}</div>` : ''}${job.state === 'resume_ready' ? `<div class="detail-label">准备发送的附件</div><div class="detail-text">${esc(job.resumeName || '尚未配置，请到设置中填写附件名称')}</div><div class="detail-actions"><button class="button primary small" data-action="resume" data-id="${job.id}">发送这份简历</button></div>` : ''}${job.note ? `<div class="detail-note">${esc(job.note)}</div>` : ''}${['uncertain', 'review', 'reply_review', 'resume_ready', 'waiting_reply'].includes(job.state) ? `<button class="button ghost small" data-action="reconcile" data-id="${job.id}">记录人工核查结果</button>` : ''}${state.mode === 'demo' && ['waiting_reply', 'reply_review', 'resume_ready'].includes(job.state) ? `<div class="divider"></div><div class="detail-label">演示：模拟 HR 回复</div><div class="detail-actions"><button class="button secondary small" data-action="demo-resume" data-id="${job.id}">请发一份简历</button><button class="button secondary small" data-action="demo-question" data-id="${job.id}">询问到岗时间</button></div>` : ''}</div>`;
}
function settings() {
  const c = state.config;
  const useHttpAgent = c.recruitingEmailProvider === 'http';
  return `<form id="settings-form" data-mode="${esc(state.mode)}" data-account="${esc(state.account)}" data-version="${esc(state.configVersion || '')}">
    <div class="settings-feedback"><span id="settings-status" role="status">${state.mode === 'real' ? '账号 1 和账号 2 共用设置，修改后自动保存' : '修改后自动保存'}</span></div>
    <div class="settings-grid">
      <section class="panel" aria-labelledby="filter-settings-title">
        <div class="panel-heading"><h2 id="filter-settings-title">岗位筛选</h2></div>
        <div class="form-body">
          <label for="keywords">目标岗位关键词</label>
          <input id="keywords" type="text" value="${esc(c.keywords.join('，'))}" placeholder="Python，自动化，内部工具">
          <label for="cities">目标城市</label>
          <input id="cities" type="text" value="${esc(c.cities.join('，'))}" placeholder="上海，杭州；留空不限">
          <div class="form-row" role="group" aria-label="月薪范围">
            <div><label for="min-salary">月薪下限 / K</label><input id="min-salary" type="number" min="0" max="500" step="0.5" value="${c.minSalaryK}" required></div>
            <div><label for="max-salary">月薪上限 / K</label><input id="max-salary" type="number" min="0" max="500" step="0.5" value="${c.maxSalaryK}" required></div>
          </div>
          <div class="field-help">岗位月薪区间需完整落在设置范围内，填 0 表示该端不限。</div>
          <label for="excludes">排除词 / 公司</label>
          <input id="excludes" type="text" value="${esc(c.excludes.join('，'))}" placeholder="劳务派遣，培训招生，公司名称">
          <label for="jd-excludes">JD 排除关键词</label>
          <input id="jd-excludes" type="text" value="${esc(c.jdExcludes.join('，'))}" placeholder="短期，外派，驻场">
          <div class="field-help">按字面匹配，“非驻场”也会命中“驻场”。多个词用逗号分隔。</div>
          <div class="form-row">
            <div><label for="max-inactive-days">招聘者不活跃过滤 / 天</label><input id="max-inactive-days" type="number" min="0" max="365" value="${c.maxInactiveDays}" required></div>
            <div><label for="auto-scan-limit">单次筛选读取 JD 上限</label><input id="auto-scan-limit" type="number" min="1" max="${Number.MAX_SAFE_INTEGER}" step="1" value="${c.autoScanLimit}" aria-describedby="auto-scan-limit-help" required><div id="auto-scan-limit-help" class="field-help">每个区县各用此额度，按关键词平分。留空区县时全体岗位共用一份额度。保存后从下一次搜索生效。</div></div>
          </div>
          <div class="field-help">不活跃天数填 0 关闭，BOSS 未显示活跃状态时保留岗位。</div>
          <div class="form-row">
            <div><label for="read-interval">搜索与读取岗位间隔 / 秒</label><input id="read-interval" type="number" min="1.5" max="60" step="0.5" value="${c.readIntervalSeconds}" required></div>
            <div><label for="batch-pause-minutes">每 100 个岗位停顿 / 分钟</label><input id="batch-pause-minutes" type="number" min="0" max="60" step="0.5" value="${c.batchPauseMinutes}" aria-describedby="batch-pause-help" required></div>
          </div>
          <div id="batch-pause-help" class="field-help">连续处理满 100 个岗位后自动暂停设定时长再继续，填 0 关闭。</div>
        </div>
      </section>
      <section class="panel" aria-labelledby="profile-settings-title">
        <div class="panel-heading"><h2 id="profile-settings-title">简历资料</h2><label class="button secondary small" for="profile-file">导入简历</label><input id="profile-file" type="file" accept=".pdf,.docx,.txt" hidden></div>
        <div class="form-body">
          <label for="profile">简历事实</label>
          <textarea id="profile" rows="7" placeholder="填写真实经历、项目和技能，或导入 PDF／DOCX／TXT 简历。">${esc(c.profile)}</textarea>
          <div class="field-help">资料保存在本机。开启 AI 岗位分析时，会发送给你配置的模型服务。</div>
          <label class="check"><input id="profile-confirmed" type="checkbox" ${c.profileConfirmed ? 'checked' : ''}>我已核对以上内容，确认是我的真实经历。</label>
        </div>
      </section>
      <section class="panel" aria-labelledby="contact-settings-title">
        <div class="panel-heading"><h2 id="contact-settings-title">联系与附件</h2></div>
        <div class="form-body">
          <label for="greeting-mode">打招呼方式</label>
          <select id="greeting-mode">
            <option value="platform" ${c.greetingMode === 'platform' ? 'selected' : ''}>平台默认招呼</option>
            <option value="compose" ${c.greetingMode === 'compose' ? 'selected' : ''}>自定义草稿</option>
          </select>
          <label for="default-greeting">手动招呼模板</label>
          <textarea id="default-greeting" rows="3">${esc(c.defaultGreeting)}</textarea>
          <label for="resume-name">BOSS 已上传的附件简历名称</label>
          <input id="resume-name" type="text" value="${esc(c.resumeName)}" placeholder="张三_自动化工程师_2026.pdf">
          <div class="field-help">填写 BOSS 中显示的完整文件名。</div>
          <div class="form-row">
            <div><label for="batch-limit">单次批量打招呼上限</label><input id="batch-limit" type="number" min="1" max="50" step="1" value="${c.batchLimit}" aria-describedby="batch-limit-help" required><div id="batch-limit-help" class="field-help">每次批量操作最多联系的岗位数，可填 1 到 50。</div></div>
            <div><label for="poll-seconds">回复检查间隔 / 秒</label><input id="poll-seconds" type="number" min="30" max="3600" value="${c.pollSeconds}" required></div>
          </div>
          <label class="check"><input id="auto-resume" type="checkbox" ${c.autoResume ? 'checked' : ''}>监听期间，HR 明确索要简历时自动发送指定附件。</label>
          <label for="greeting-interval">批量打招呼间隔 / 秒</label>
          <input id="greeting-interval" type="number" min="8" max="120" step="1" value="${c.greetingIntervalSeconds}" required>
          <div class="field-help">每个招呼处理结束后，至少等待设定时间再处理下一项。</div>
        </div>
      </section>
      <section class="panel" aria-labelledby="ai-settings-title">
        <div class="panel-heading"><h2 id="ai-settings-title">AI 与邮箱查询</h2></div>
        <div class="form-body">
          <label class="check"><input id="ai-enabled" type="checkbox" ${c.ai.enabled ? 'checked' : ''}>开启 AI 岗位分析与消息草稿</label>
          <div class="form-row">
            <div><label for="ai-url">兼容接口基础地址</label><input id="ai-url" type="url" value="${esc(c.ai.baseUrl)}" placeholder="https://你的服务地址/v1"></div>
            <div><label for="ai-model">模型名称</label><input id="ai-model" type="text" value="${esc(c.ai.model)}" placeholder="服务商提供的模型 ID"></div>
          </div>
          <label for="ai-key">API 密钥</label>
          <input id="ai-key" type="password" autocomplete="new-password" placeholder="${state.hasKey ? '已配置；留空保持当前密钥' : '尚未配置'}">
          <div class="field-help">面板填写的密钥在当前进程内有效，也可设置 BOSS_AI_KEY。</div>
          <label class="check"><input id="clear-key" type="checkbox">清除当前密钥</label>
          ${state.recruitingEmail ? `
            <div class="settings-group">
              <h3>招聘邮箱查询 Agent</h3>
              <label for="recruiting-email-provider">查询方式</label>
              <select id="recruiting-email-provider">
                <option value="claude" ${c.recruitingEmailProvider === 'claude' ? 'selected' : ''}>本机 Claude Code</option>
                <option value="http" ${c.recruitingEmailProvider === 'http' ? 'selected' : ''}>外部 HTTP Agent</option>
              </select>
              <div id="recruiting-agent-http" ${c.recruitingEmailProvider === 'claude' ? 'hidden' : ''}>
                <fieldset id="recruiting-agent-fields" ${useHttpAgent ? '' : 'disabled'} style="display:contents">
                <label for="recruiting-agent-url">Agent 接口地址</label>
                <input id="recruiting-agent-url" type="url" placeholder="http://127.0.0.1:8787/recruiting-email" value="${esc(c.recruitingEmailAgentUrl)}">
                <label for="recruiting-agent-token">访问令牌（可选）</label>
                <input id="recruiting-agent-token" type="password" autocomplete="new-password" placeholder="${state.recruitingEmail.hasToken ? '已配置；留空保持当前令牌' : 'Agent 要求鉴权时填写'}">
                <label class="check"><input id="clear-recruiting-agent-token" type="checkbox">清除当前令牌</label>
                </fieldset>
              </div>
              <div class="field-help">查询只传送公司、城市和岗位名称。外部令牌在当前进程内有效。</div>
            </div>` : ''}
        </div>
      </section>
    </div>
  </form>`;
}
function history() {
  const submitted = new Set(state.submittedIds || []);
  const needReview = state.jobs.filter(job => ['review', 'uncertain'].includes(job.state) && !submitted.has(job.id));
  const review = needReview.length ? `<div class="work-grid"><section class="panel">
    <div class="panel-heading"><h2>待核查的招呼 · ${needReview.length} 个</h2></div>
    <div class="job-list">${needReview.map(job => `<article class="job-row reply-row ${job.id === selected ? 'selected' : ''}" data-select="${esc(job.id)}" tabindex="0"><div><div class="job-title">${esc(job.title)}</div><div class="job-company">${esc(job.company)}</div></div>${badge(job)}</article>`).join('')}</div>
  </section><section class="panel detail-panel" id="job-detail">${detail()}</section></div>` : '';
  const names = { filtered: '规则过滤', auto_started: '开始搜索筛选', auto_cooldown: '冷却暂停', auto_finished: '搜索筛选完成', auto_stopped: '搜索筛选停止', created: '加入清单', greeted: '招呼已发送', resume_sent: '简历已发送', reply: '收到回复', blocked: '操作暂停', uncertain: '结果待核查', check_failed: '检查未完成', reconciled: '人工核查', error: '发生异常' };
  const events = timelineExpanded ? state.events : state.events.slice(0, timelinePreviewSize);
  return `${review}<section class="panel" aria-labelledby="history-timeline-title">
    <div class="panel-heading">
      <h2 id="history-timeline-title">最近 100 条操作</h2>
      <button type="button" class="button secondary small" data-action="export">导出记录</button>
    </div>
    <div id="history-timeline" class="timeline">${events.map(event => `<div class="timeline-row"><time>${new Date(event.at).toLocaleString('zh-CN')}</time><b>${esc(names[event.kind] || event.kind)}</b><span>${esc(event.detail)}</span></div>`).join('') || '<div class="empty">还没有操作记录。</div>'}</div>
    ${state.events.length > timelinePreviewSize ? `<div class="timeline-footer"><button type="button" class="button secondary small" data-action="toggle-timeline" aria-controls="history-timeline" aria-expanded="${timelineExpanded}">${timelineExpanded ? '收起' : '更多'}</button></div>` : ''}
  </section>`;
}
function captureFocus(root) {
  const el = document.activeElement;
  if (!el || !root.contains(el)) return null;
  const selection = 'selectionStart' in el && typeof el.selectionStart === 'number'
    ? { start: el.selectionStart, end: el.selectionEnd } : null;
  if (el.id) return { selector: `#${CSS.escape(el.id)}`, selection };
  if (el.dataset?.check) return { selector: `input[data-check="${CSS.escape(el.dataset.check)}"]` };
  if (el.dataset?.select) return { selector: `[data-select="${CSS.escape(el.dataset.select)}"]` };
  if (el.dataset?.action) {
    const id = el.dataset.id ? `[data-id="${CSS.escape(el.dataset.id)}"]` : '';
    return { selector: `[data-action="${CSS.escape(el.dataset.action)}"]${id}` };
  }
  if (el.dataset?.reportRule) return { selector: `[data-report-rule="${CSS.escape(el.dataset.reportRule)}"]` };
  if (el.matches('button[type="submit"]') && el.closest('form')?.id) {
    return { selector: `#${CSS.escape(el.closest('form').id)} button[type="submit"]` };
  }
  if (el.tagName === 'A' && el.getAttribute('href')) {
    const href = `a[href="${CSS.escape(el.getAttribute('href'))}"]`;
    const row = el.closest('[data-select]');
    if (row) return { selector: `[data-select="${CSS.escape(row.dataset.select)}"] ${href}` };
    const reportList = el.closest('[data-report-rule]');
    if (reportList) return { selector: `[data-report-rule="${CSS.escape(reportList.dataset.reportRule)}"] ${href}` };
    if (el.closest('#job-detail')) return { selector: `#job-detail ${href}` };
    if (el.closest('.search-summary')) return { selector: `.search-summary ${href}` };
    return { selector: href };
  }
  return null;
}
function restoreFocus(root, snapshot) {
  if (!snapshot) return;
  const target = root.querySelector(snapshot.selector);
  if (!target || target.disabled || target.hidden) return;
  target.focus({ preventScroll: true });
  if (snapshot.selection && typeof target.setSelectionRange === 'function') {
    try { target.setSelectionRange(snapshot.selection.start, snapshot.selection.end); } catch { /* Non-selectable input type. */ }
  }
}
function syncSettingsForm(form, nextState, preserveStatus = false) {
  const f = selector => form.querySelector(selector);
  const c = nextState.config;
  const setValue = (selector, value) => { const el = f(selector); if (el && el.value !== String(value)) el.value = String(value); };
  const setChecked = (selector, value) => { const el = f(selector); if (el && el.checked !== !!value) el.checked = !!value; };
  setValue('#keywords', c.keywords.join('，'));
  setValue('#cities', c.cities.join('，'));
  setValue('#min-salary', c.minSalaryK);
  setValue('#max-salary', c.maxSalaryK);
  setValue('#excludes', c.excludes.join('，'));
  setValue('#jd-excludes', c.jdExcludes.join('，'));
  setValue('#max-inactive-days', c.maxInactiveDays);
  setValue('#auto-scan-limit', c.autoScanLimit);
  setValue('#read-interval', c.readIntervalSeconds);
  setValue('#batch-pause-minutes', c.batchPauseMinutes);
  setValue('#profile', c.profile);
  setChecked('#profile-confirmed', c.profileConfirmed);
  setValue('#greeting-mode', c.greetingMode);
  setValue('#default-greeting', c.defaultGreeting);
  setValue('#resume-name', c.resumeName);
  setValue('#batch-limit', c.batchLimit);
  setValue('#poll-seconds', c.pollSeconds);
  setChecked('#auto-resume', c.autoResume);
  setValue('#greeting-interval', c.greetingIntervalSeconds);
  setChecked('#ai-enabled', c.ai.enabled);
  setValue('#ai-url', c.ai.baseUrl);
  setValue('#ai-model', c.ai.model);
  const aiKey = f('#ai-key');
  if (aiKey) aiKey.placeholder = nextState.hasKey ? '已配置；留空保持当前密钥' : '尚未配置';
  const provider = f('#recruiting-email-provider');
  if (provider) {
    setValue('#recruiting-email-provider', c.recruitingEmailProvider);
    const hidden = c.recruitingEmailProvider !== 'http';
    const httpWrap = f('#recruiting-agent-http');
    const fields = f('#recruiting-agent-fields');
    if (httpWrap) httpWrap.hidden = hidden;
    if (fields) fields.disabled = hidden;
    setValue('#recruiting-agent-url', c.recruitingEmailAgentUrl);
    const agentToken = f('#recruiting-agent-token');
    if (agentToken) agentToken.placeholder = nextState.recruitingEmail?.hasToken ? '已配置；留空保持当前令牌' : 'Agent 要求鉴权时填写';
  }
  form.dataset.mode = nextState.mode;
  form.dataset.account = nextState.account;
  form.dataset.version = nextState.configVersion || '';
  settingsBaseConfig = structuredClone(c);
  if (!preserveStatus) {
    const status = f('#settings-status');
    if (status) status.textContent = nextState.mode === 'real' ? '账号 1 和账号 2 共用设置，修改后自动保存' : '修改后自动保存';
  }
  toggleComposer();
}
function renderContent() {
  $('#login-button').hidden = view !== 'board' || state.mode !== 'real' || (state.browser.connected && !state.browser.warning);
  $('#login-button').textContent = state.account === 'secondary' ? '登录 BOSS 账号 2' : '登录 BOSS';
  const report = $('#screen-report');
  const reportScroll = new Map();
  if (report?.dataset.started === state.auto.report?.startedAt && report) {
    for (const list of report.querySelectorAll('[data-report-rule]')) reportScroll.set(list.dataset.reportRule, list.scrollTop);
  }
  const content = $('#content');
  const focusSnapshot = view === 'settings' ? null : captureFocus(content);
  const detailScroll = [...content.querySelectorAll('#job-detail .detail-text')].map(el => el.scrollTop);
  if (view === 'settings') {
    if (settingsForm && (settingsDirty || settingsSave)) content.replaceChildren(settingsForm);
    else {
      content.innerHTML = settings();
      settingsForm = $('#settings-form');
      settingsBaseConfig = structuredClone(state.config);
    }
  } else {
    content.innerHTML = view === 'history' ? history() : board();
  }
  for (const list of document.querySelectorAll('[data-report-rule]')) list.scrollTop = reportScroll.get(list.dataset.reportRule) || 0;
  [...content.querySelectorAll('#job-detail .detail-text')].forEach((el, index) => { if (detailScroll[index]) el.scrollTop = detailScroll[index]; });
  if (view === 'settings') toggleComposer();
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
  restoreFocus(content, focusSnapshot);
}
function toggleComposer() {
  const compose = $('#greeting-mode')?.value === 'compose';
  const input = $('#default-greeting');
  if (input) { input.hidden = !compose; $('label[for="default-greeting"]').hidden = !compose; }
}
async function navigate(name) {
  if (view === name) return;
  const saving = view === 'settings' && (settingsDirty || settingsSave) ? flushSettings() : null;
  selected = '';
  view = name; document.querySelectorAll('[data-view]').forEach(button => button.classList.toggle('active', button.dataset.view === name));
  const [label, title, description] = viewInfo[name]; $('#page-label').textContent = label; $('#page-title').textContent = title; $('#page-description').textContent = description; renderContent();
  if (saving) {
    if (await saving) await refresh();
    else if (view !== 'settings') showSettingsFailure();
  }
}
async function action(name, id) {
  if (view === 'settings' && name === 'demo' && !(await flushSettings())) { showSettingsFailure(); return; }
  if (name === 'toggle-timeline') {
    timelineExpanded = !timelineExpanded;
    renderContent();
    if (!timelineExpanded) $('[data-action="toggle-timeline"]').scrollIntoView({ block: 'nearest' });
    return;
  }
  if (name === 'close-dialog') { document.querySelectorAll('dialog[open]').forEach(d => d.close()); return; }
  if (name === 'import') { $('#import-dialog').showModal(); return; }
  if (name === 'reconcile') { reconcileId = id; $('#reconcile-note').value = ''; $('#reconcile-dialog').showModal(); return; }
  if (name === 'export') {
    const account = state.mode === 'demo' ? '演示' : state.account === 'secondary' ? '账号2' : '账号1';
    const blob = new Blob([JSON.stringify({ exportedAt: new Date().toISOString(), mode: state.mode, account, jobs: state.jobs, events: state.events }, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob); const link = document.createElement('a'); link.href = url; link.download = `求职记录-${account}-${new Date().toISOString().slice(0, 10)}.json`; link.click(); URL.revokeObjectURL(url); return;
  }
  // Pause remains available while another request is waiting for the browser.
  if (name === 'pause') { await api('/pause', {}); toast('已请求暂停；已发出的操作会先核实结果。'); await refresh(); return; }
  if (pending) { toast('上一项操作还在进行，请稍候。'); return; }
  pending = true;
  try {
    if (['screen', 'greet-selected'].includes(name) && (settingsDirty || settingsSave)) {
      toast(name === 'screen' ? '正在等待筛选设置保存…' : '正在等待设置保存…');
      if (!(await flushSettings())) {
        showSettingsFailure();
        return;
      }
    }
    if (['visible', 'demo', 'inspect-job', 'check', 'analyze', 'resume'].includes(name)) toast('正在处理，请稍候…');
    switch (name) {
      case 'refresh': await refresh(); break;
      case 'account': {
        if (settingsForm?.dataset.account === state.account && !(await flushSettings())) {
          showSettingsFailure();
          return;
        }
        await api('/account', { account: state.account === 'primary' ? 'secondary' : 'primary' });
        await refresh();
        toast(state.account === 'secondary' ? '已切换到账号 2，请打开独立浏览器登录。' : '已切换到账号 1。');
        return;
      }
      case 'demo': await api('/mode', { mode: state.mode === 'demo' ? 'real' : 'demo' }); selected = ''; checked.clear(); highlightDuplicateRecipients = false; await refresh(); renderContent(); toast(state.mode === 'demo' ? '已进入隔离的本地演示。可以筛选岗位后勾选打招呼。' : '已返回真实工作区'); break;
      case 'visible': await api('/browser', { headless: false }); toast('已打开浏览器窗口，请在窗口内操作登录。'); break;
      case 'reset-job': await api('/jobs/reset', { id }); toast('已返回草稿，请重新核对。'); break;
      case 'screen': {
        const pendingDistricts = districtDraft ?? $('#districts')?.value;
        if (pendingDistricts !== undefined && pendingDistricts !== state.config.districts.join('，')) {
          state = await api('/settings/districts', { districts: pendingDistricts });
          districtDraft = null;
        }
        state = await api('/jobs/screen', {});
        checked.clear(); selected = ''; highlightDuplicateRecipients = false; renderContent();
        toast('正在搜索并筛选岗位'); break;
      }
      case 'greet-selected': {
        const candidateSet = new Set(state.candidateIds);
        const duplicateGroups = findDuplicateRecipientGroups(state.jobs.filter(job => candidateSet.has(job.id)));
        if (duplicateGroups.length) {
          highlightDuplicateRecipients = true;
          renderContent();
          scrollToDuplicateJob(duplicateGroups[0].jobIds[0]);
          const labels = duplicateGroups.slice(0, 3).map(g => `${g.company} · ${g.recruiter}（${g.jobIds.length} 个）`).join('、');
          const more = duplicateGroups.length > 3 ? ` 等 ${duplicateGroups.length} 组` : '';
          toast(`本次选择中有同公司、同招聘者（${labels}${more}），已在列表中标注，请每组只保留 1 个`, true);
          return;
        }
        try {
          await api('/jobs/greet-selected', { ids: [...checked] });
        } catch (error) {
          if (error.code === 'duplicate_recipient') {
            highlightDuplicateRecipients = true;
            renderContent();
            scrollToDuplicateJob(error.groups?.[0]?.jobIds?.[0]);
          }
          throw error;
        }
        highlightDuplicateRecipients = false; checked.clear(); selected = ''; toast('正在给选中岗位打招呼，成功后可在「已打招呼」查看'); break;
      }
      case 'lookup-recruiting-email': {
        const targetCount = checked.size || state.candidateIds.length;
        if (targetCount > EMAIL_LOOKUP_LIMIT) { toast(`一次最多查询 ${EMAIL_LOOKUP_LIMIT} 个岗位，请缩小勾选范围`, true); return; }
        if (state.config.recruitingEmailProvider === 'http' && !state.config.recruitingEmailAgentUrl) { await navigate('settings'); $('#recruiting-agent-url')?.focus(); toast('请填写邮箱查询 Agent 地址并保存'); return; }
        state = await api('/jobs/recruiting-email', checked.size ? { ids: [...checked] } : {});
        renderContent();
        return;
      }
      case 'monitor': await api('/monitor', {}); toast('回复监听已开启'); break;
      case 'check': await api('/check', {}); toast('回复检查结束，请查看待办或操作记录。'); break;
      case 'inspect-job': await api('/inspect', { id }); toast('岗位详情已更新，请核对公司和招聘者。'); break;
      case 'analyze': await api('/jobs/analyze', { id }); toast('已生成草稿，请核对内容。'); break;
      case 'save-greeting': await api('/jobs/update', { id, greeting: $('#greeting-editor').value }); toast('招呼草稿已保存'); break;
      case 'bind': await api('/jobs/bind', { id }); toast('已核实并绑定当前会话'); break;
      case 'resume': await api('/resume', { id }); toast('简历任务结束，请查看实际结果。'); break;
      case 'reply-draft': {
        const result = await api('/jobs/reply', { id });
        const job = state.jobs.find(j => j.id === id);
        replyDrafts.set(id, { lastIncoming: job?.lastIncoming || '', text: result.text });
        const box = $('#reply-draft');
        if (box) box.textContent = result.text;
        else renderContent();
        toast('仅生成建议，请自行核对后到 BOSS 回复。'); return;
      }
      case 'demo-resume': case 'demo-question': await api('/demo/reply', { id, message: name === 'demo-resume' ? '您好，请发一份附件简历，谢谢。' : '您好，您最快什么时候可以到岗？' }); await api('/check', {}); toast('模拟回复已加入，已检查处理结果。'); break;
    }
    await refresh(false); if (['board', 'submitted', 'history'].includes(view)) renderContent();
  } finally { pending = false; }
}
document.addEventListener('click', event => {
  const nav = event.target.closest('[data-view]'); if (nav) { navigate(nav.dataset.view).catch(error => toast(error.message, true)); return; }
  if (event.target.closest('[data-action="toggle-select-all"]')) {
    if (pending || view !== 'board') return;
    const ids = state.candidateIds;
    const clearing = ids.every(id => checked.has(id));
    checked = clearing ? new Set() : new Set(ids);
    if (clearing) highlightDuplicateRecipients = false;
    renderContent();
    $('[data-action="toggle-select-all"]')?.focus({ preventScroll: true });
    return;
  }
  const focusDup = event.target.closest('[data-action="focus-duplicate"]');
  if (focusDup) { scrollToDuplicateJob(focusDup.dataset.id, true); return; }
  if (event.target.closest('[data-action="dedupe-selected"]')) {
    if (pending || view !== 'board') return;
    const candidateSet = new Set(state.candidateIds);
    const groups = findDuplicateRecipientGroups(state.jobs.filter(job => candidateSet.has(job.id)));
    let removed = 0;
    for (const group of groups) {
      for (const extraId of group.jobIds.slice(1)) if (checked.delete(extraId)) removed++;
    }
    highlightDuplicateRecipients = false;
    renderContent();
    toast(removed ? `已取消勾选 ${removed} 个重复岗位，每组保留第 1 个` : '当前已无重复岗位');
    return;
  }
  const button = event.target.closest('[data-action]'); if (button) { action(button.dataset.action, button.dataset.id).catch(error => toast(error.message, true)); return; }
  const row = event.target.closest('[data-select]');
  if (row && !event.target.closest('input,a')) { selected = selected === row.dataset.select ? '' : row.dataset.select; renderContent(); }
});
document.addEventListener('keydown', event => { const row = event.target.closest('[data-select]'); if (row && event.target === row && event.key === 'Enter') { selected = selected === row.dataset.select ? '' : row.dataset.select; renderContent(); } });
document.addEventListener('change', async event => {
  const input = event.target;
  if (input.id === 'recruiting-email-provider') {
    const hidden = input.value !== 'http';
    $('#recruiting-agent-http').hidden = hidden;
    $('#recruiting-agent-fields').disabled = hidden;
  }
  if (input.id === 'greeting-mode') toggleComposer();
  if (input.dataset.check) { input.checked ? checked.add(input.dataset.check) : checked.delete(input.dataset.check); renderContent(); }
  if (input.id === 'profile-file' && input.files[0]) {
    const file = input.files[0];
    if (file.size > 10 * 1024 * 1024) { toast('文件超过10MB', true); return; }
    const reader = new FileReader();
    reader.onerror = () => toast('无法读取所选简历，请重新选择 PDF、DOCX 或 TXT 文件。', true);
    reader.onload = async () => { try { if (!(await flushSettings())) return; const result = await api('/profile/import', { name: file.name, data: reader.result.split(',')[1] }); if (view !== 'settings') return; $('#profile').value = result.text; $('#profile-confirmed').checked = false; scheduleSettings(); toast(result.truncated ? '已导入前30000字，请核对。' : '已提取文字，请核对后勾选确认。'); } catch (error) { toast(error.message, true); } };
    reader.readAsDataURL(file);
  }
});
document.addEventListener('input', event => {
  if (event.target.id === 'districts') { districtDraft = event.target.value; return; }
  if (!event.target.closest('#settings-form') || event.target.type === 'file') return;
  if (event.target.id === 'profile') $('#profile-confirmed').checked = false;
  scheduleSettings();
});
function settingsRequest(form) {
  const $ = selector => form.querySelector(selector);
  const listValue = id => $(id).value.split(/[,，\n]/).map(s => s.trim()).filter(Boolean);
  const base = settingsBaseConfig || state.config;
  const config = { ...base, profile: $('#profile').value, profileConfirmed: $('#profile-confirmed').checked, keywords: listValue('#keywords'), cities: listValue('#cities'), minSalaryK: Number($('#min-salary').value), maxSalaryK: Number($('#max-salary').value), excludes: listValue('#excludes'), jdExcludes: listValue('#jd-excludes'), maxInactiveDays: Number($('#max-inactive-days').value), autoScanLimit: Number($('#auto-scan-limit').value), defaultGreeting: $('#default-greeting').value, greetingMode: $('#greeting-mode').value, resumeName: $('#resume-name').value.trim(), batchLimit: Number($('#batch-limit').value), pollSeconds: Number($('#poll-seconds').value), autoResume: $('#auto-resume').checked, ai: { enabled: $('#ai-enabled').checked, baseUrl: $('#ai-url').value.trim(), model: $('#ai-model').value.trim() } };
  if ($('#recruiting-email-provider')) config.recruitingEmailProvider = $('#recruiting-email-provider').value;
  config.readIntervalSeconds = Number($('#read-interval').value);
  config.batchPauseMinutes = Number($('#batch-pause-minutes').value);
  config.greetingIntervalSeconds = Number($('#greeting-interval').value);
  if (config.recruitingEmailProvider === 'http' && $('#recruiting-agent-url')) config.recruitingEmailAgentUrl = $('#recruiting-agent-url').value.trim();
  return { mode: form.dataset.mode, account: form.dataset.account, baseVersion: form.dataset.version || '', baseConfig: base, config, apiKey: $('#ai-key').value, clearKey: $('#clear-key').checked,
    recruitingAgentToken: config.recruitingEmailProvider === 'http' ? $('#recruiting-agent-token')?.value : undefined,
    clearRecruitingAgentToken: config.recruitingEmailProvider === 'http' && $('#clear-recruiting-agent-token')?.checked };
}
function scheduleSettings() {
  settingsDirty = true;
  settingsForm.querySelector('#settings-status').textContent = '等待自动保存…';
  clearTimeout(settingsTimer);
  settingsTimer = setTimeout(flushSettings, 450);
}
function showSettingsFailure() {
  const message = settingsForm?.querySelector('#settings-status')?.textContent || '设置尚未保存，请返回设置页检查。';
  if ($('#toast').hidden || $('#toast').textContent !== message) toast(message, true);
}
function invalidFieldMessage(form, field) {
  const label = form.querySelector(`label[for="${CSS.escape(field.id)}"]`)?.textContent?.trim()
    || field.labels?.[0]?.textContent?.trim() || '设置项';
  if (field.validity.valueMissing) return `请填写「${label}」。`;
  if (field.type === 'url') return `「${label}」格式无效，请填写完整网址，例如 https://example.com。`;
  if (field.type === 'number') {
    const unit = field.step === '0.5' ? '数字，以 0.5 为单位' : '整数';
    const range = field.max ? `${field.min}–${field.max} 的` : `大于等于 ${field.min} 的`;
    const entered = field.value ? `（当前填写 ${field.value}）` : '';
    return `设置未保存：${label}须为 ${range}${unit}${entered}。`;
  }
  return `请检查「${label}」：${field.validationMessage}`;
}
async function flushSettings() {
  clearTimeout(settingsTimer);
  if (settingsSave) return settingsSave;
  if (!settingsDirty) return true;
  const form = settingsForm, status = form.querySelector('#settings-status');
  settingsSave = (async () => {
    let retries = 0;
    let renewedSession = false;
    while (settingsDirty) {
      const invalid = form.querySelector('input:invalid');
      if (invalid) {
        status.textContent = invalidFieldMessage(form, invalid);
        if (view === 'settings') showSettingsFailure();
        return false;
      }
      const body = settingsRequest(form);
      settingsDirty = false;
      status.textContent = '正在保存…';
      try {
        const saved = await api('/settings', body);
        retries = 0;
        state.config = saved.config;
        state.configVersion = saved.configVersion;
        state.hasKey = saved.hasKey;
        if (state.recruitingEmail) state.recruitingEmail.hasToken = saved.hasRecruitingAgentToken;
        form.dataset.version = saved.configVersion || '';
        settingsBaseConfig = structuredClone(saved.config);
        const aiKey = form.querySelector('#ai-key'), agentToken = form.querySelector('#recruiting-agent-token');
        if (aiKey.value === body.apiKey) aiKey.value = '';
        aiKey.placeholder = saved.hasKey ? '已配置；留空保持当前密钥' : '尚未配置';
        if (body.clearKey) form.querySelector('#clear-key').checked = false;
        if (agentToken) {
          if (agentToken.value === body.recruitingAgentToken) agentToken.value = '';
          agentToken.placeholder = saved.hasRecruitingAgentToken ? '已配置；留空保持当前令牌' : 'Agent 要求鉴权时填写';
          if (body.clearRecruitingAgentToken) form.querySelector('#clear-recruiting-agent-token').checked = false;
        }
        if (!settingsDirty) syncSettingsForm(form, state, true);
        status.textContent = '设置已自动保存';
      } catch (error) {
        const hasNewEdits = settingsDirty;
        settingsDirty = true;
        if (error.code === 'session_expired' && !renewedSession) {
          renewedSession = true;
          status.textContent = '正在恢复会话…';
          try {
            await renewSettingsSession(body.mode, body.account);
            continue;
          } catch (renewalError) {
            status.textContent = '保存失败：' + renewalError.message;
            if (view === 'settings') showSettingsFailure();
            return false;
          }
        }
        if (error.status === 409 && !['workspace_changed', 'settings_conflict'].includes(error.code) && retries < 3) {
          status.textContent = '服务暂时忙碌，正在等待重试…';
          await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** retries++));
          continue;
        }
        if (hasNewEdits) continue;
        status.textContent = '保存失败：' + error.message;
        if (view === 'settings') showSettingsFailure();
        return false;
      }
    }
    return true;
  })();
  try { return await settingsSave; } finally { settingsSave = undefined; }
}
window.addEventListener('beforeunload', event => {
  if (settingsDirty || settingsSave) event.preventDefault();
});
document.addEventListener('submit', async event => {
  event.preventDefault();
  if (event.target.id === 'settings-form') { await flushSettings(); return; }
  if (pending) return;
  pending = true;
  try {
    switch (event.target.id) {
      case 'import-form': await api('/jobs/import', { urls: $('#job-urls').value.split(/\s+/).filter(Boolean) }); $('#import-dialog').close(); $('#job-urls').value = ''; await refresh(false); renderContent(); toast('链接已加入清单，请读取详情。'); break;
      case 'search-filters-form': {
        state = await api('/settings/districts', { districts: $('#districts').value });
        districtDraft = null;
        checked.clear(); selected = ''; await refresh(false); renderContent();
        toast('筛选条件已应用，可点击「搜索并筛选」查找岗位');
        break;
      }
      case 'reconcile-form': await api('/reconcile', { id: reconcileId, state: $('#reconcile-state').value, note: $('#reconcile-note').value }); $('#reconcile-dialog').close(); await refresh(false); renderContent(); toast('人工核查结果已记录'); break;
    }
  } catch (error) { toast(error.message, true); } finally { pending = false; }
});
await refresh(false).then(renderContent).catch(error => { $('#connection-status').textContent = '本地服务未连接'; toast(error.message, true); });
setInterval(() => { if (!pending && !settingsSave) refresh(true, true).catch(() => $('#connection-status').textContent = '连接中断，请检查启动窗口'); }, 2000);
