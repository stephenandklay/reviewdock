const appRoot = document.getElementById('app');
const toastRegion = document.getElementById('toast-region');
const desktop = window.reviewDockDesktop || null;
const query = new URLSearchParams(location.search);
let bootstrap;
let desktopState;
let creatorState;
let creatorTab = 'dashboard';
let reviewerState;
let receiverState;
let activeVersionId = null;
let activeFileId = null;
let refreshTimer = null;

const TOKEN_KEY = 'reviewdock.device.token';
const DEVICE_KEY = 'reviewdock.device.info';

function esc(value) {
  return String(value ?? '').replace(/[&<>'"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[char]));
}
function formatBytes(bytes) {
  const value = Number(bytes || 0);
  if (value < 1024) return `${value} B`;
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  return `${(value / 1024 ** 3).toFixed(2)} GB`;
}
function dateTime(value) {
  if (!value) return '—';
  return new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(value));
}
function fullDate(value) {
  if (!value) return '—';
  return new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(value));
}
function statusLabel(status) {
  return ({ in_review: '审核中', changes_requested: '需要修改', approved: '已通过', preparing: '准备中', ready: '待接收', completed: '已完成', failed: '失败' })[status] || status || '未知';
}
function statusClass(status) {
  return ({ in_review: 'review', changes_requested: 'changes', approved: 'approved', preparing: 'review', ready: 'ready', completed: 'completed', failed: 'failed' })[status] || 'neutral';
}
function projectFor(id) { return creatorState?.projects.find((item) => item.id === id); }
function versionFor(id) { return creatorState?.versions.find((item) => item.id === id); }
function token() { return localStorage.getItem(TOKEN_KEY); }
function deviceInfo() { try { return JSON.parse(localStorage.getItem(DEVICE_KEY)); } catch (_) { return null; } }
function authHeaders(extra = {}) { return { ...extra, Authorization: `Bearer ${token()}` }; }
function toast(message, type = 'info') {
  const item = document.createElement('div'); item.className = `toast ${type === 'error' ? 'error' : ''}`; item.textContent = message;
  toastRegion.appendChild(item); setTimeout(() => item.remove(), 4300);
}
async function api(url, options = {}) {
  const response = await fetch(url, options);
  const contentType = response.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await response.json() : null;
  if (!response.ok) {
    const error = new Error(data?.error?.message || `操作失败（${response.status}）`);
    error.code = data?.error?.code; error.details = data?.error?.details; error.status = response.status;
    throw error;
  }
  return data;
}
function setLoading(button, label = '处理中…') {
  if (!button) return () => {};
  const original = button.innerHTML; button.disabled = true; button.textContent = label;
  return () => { button.disabled = false; button.innerHTML = original; };
}
function empty(title, text, mark = '○') {
  return `<div class="empty"><div class="empty-mark">${mark}</div><h3>${esc(title)}</h3><p>${esc(text)}</p></div>`;
}
function closeModal() { document.querySelector('.modal-backdrop')?.remove(); }
function showModal(content) {
  closeModal();
  const node = document.createElement('div'); node.className = 'modal-backdrop';
  node.innerHTML = `<div class="modal">${content}</div>`; appRoot.appendChild(node);
  node.addEventListener('click', (event) => { if (event.target === node || event.target.closest('[data-modal-close]')) closeModal(); });
  return node;
}

async function start() {
  try {
    bootstrap = await api('/api/bootstrap');
    desktopState = desktop ? await desktop.getDesktopState() : null;
    const pairCode = query.get('pair');
    if (pairCode) return renderPair(pairCode);
    if (bootstrap.localCreator && desktop && !desktopState.role) return renderRoleChoice();
    if (bootstrap.localCreator && desktopState?.role === 'receiver') return renderReceiverConnect();
    if (bootstrap.localCreator) return launchCreator();
    const info = deviceInfo();
    if (!token() || !info) return renderRemoteWelcome();
    if (info.role === 'receiver') return launchReceiver();
    return launchReviewer();
  } catch (error) {
    appRoot.innerHTML = `<div class="onboarding"><div class="setup-panel"><p class="eyebrow">STARTUP ERROR</p><h1>审阅坞暂时无法启动</h1><div class="callout danger">${esc(error.message)}</div><div class="button-row" style="margin-top:20px"><button class="btn" onclick="location.reload()">重新尝试</button></div></div></div>`;
  }
}

function renderRoleChoice() {
  appRoot.innerHTML = `<main class="onboarding"><div class="onboarding-wrap">
    <div class="onboarding-brand"><div class="boot-mark" style="display:inline-flex"><span>审</span><span>阅</span><span>坞</span></div><h1>这台电脑做什么？</h1><p>只需选择一次，以后仍可在设置中更改。</p></div>
    <div class="role-grid">
      <button class="role-card" data-role-choice="creator"><span class="role-number">ROLE / 01</span><h2>创作与提审</h2><p>管理工作区、生成版本、查看反馈，并把批准版本正式交付出去。</p><span class="role-arrow">→</span></button>
      <button class="role-card" data-role-choice="receiver"><span class="role-number">ROLE / 02</span><h2>接收正式文件</h2><p>连接创作者电脑，把审核通过的准确版本保存到这台电脑。</p><span class="role-arrow">→</span></button>
    </div></div></main>`;
  appRoot.querySelectorAll('[data-role-choice]').forEach((button) => button.addEventListener('click', async () => {
    await desktop.setRole(button.dataset.roleChoice); location.reload();
  }));
}

function renderReceiverConnect() {
  appRoot.innerHTML = `<main class="onboarding"><div class="setup-panel">
    <p class="eyebrow">RECEIVER DESKTOP</p><h1>连接创作者电脑</h1>
    <p class="page-subtitle">请在创作者页面选择“连接接收电脑”，然后把页面显示的完整连接地址粘贴到这里。</p>
    <form id="connect-form" style="margin-top:26px"><div class="field"><label>完整连接地址</label><input class="input" name="url" value="${esc(desktopState?.creatorUrl || '')}" placeholder="例如 http://192.168.1.23:41733/?pair=123456" required></div>
    <div class="button-row" style="margin-top:16px"><button class="btn primary">连接并继续</button><button type="button" class="btn ghost" id="switch-creator">改为创作者端</button></div></form>
    <div id="connect-error" style="margin-top:16px"></div>
  </div></main>`;
  document.getElementById('connect-form').addEventListener('submit', async (event) => {
    event.preventDefault(); const button = event.submitter; const done = setLoading(button, '正在寻找创作者…');
    try { await desktop.connectToCreator(new FormData(event.target).get('url')); }
    catch (error) { document.getElementById('connect-error').innerHTML = `<div class="callout danger">${esc(error.message)}。请确认两台电脑在同一局域网，且创作者程序仍在运行。</div>`; done(); }
  });
  document.getElementById('switch-creator').addEventListener('click', async () => { await desktop.setRole('creator'); location.reload(); });
}

function renderRemoteWelcome() {
  appRoot.innerHTML = `<main class="onboarding"><div class="setup-panel"><p class="eyebrow">LOCAL REVIEW ACCESS</p><h1>等待设备连接</h1>
    <p class="page-subtitle">这台设备还没有获得授权。请在创作者电脑的“设备连接”页面生成连接码，再使用包含连接码的地址打开本页。</p>
    <div class="callout" style="margin-top:22px">未连接或已取消授权的设备不能查看审核文件，也不能接收正式交付。</div></div></main>`;
}

async function renderPair(code) {
  try {
    const invite = await api(`/api/pair/${encodeURIComponent(code)}`);
    const receiverNeedsDesktop = invite.role === 'receiver' && !desktop;
    appRoot.innerHTML = `<main class="onboarding"><div class="setup-panel"><p class="eyebrow">PAIRING / ${invite.role === 'receiver' ? 'RECEIVER' : 'REVIEWER'}</p>
      <h1>${invite.role === 'receiver' ? '连接接收电脑' : '连接审核设备'}</h1>
      <p class="page-subtitle">连接码 <span class="mono">${esc(code)}</span>，有效期至 ${esc(dateTime(invite.expiresAt))}。</p>
      ${receiverNeedsDesktop ? `<div class="callout danger" style="margin-top:20px">正式接收需要使用“审阅坞”桌面程序打开。本浏览器不会获得接收文件权限。</div>` : ''}
      <form id="pair-form" style="margin-top:24px"><div class="field"><label>给这台设备起个名字</label><input class="input" name="name" placeholder="例如：小林的手机 / 客户会议室电脑" maxlength="60" required autofocus></div>
      <button class="btn primary" style="width:100%;margin-top:16px" ${receiverNeedsDesktop ? 'disabled' : ''}>确认连接</button></form>
      <div id="pair-error" style="margin-top:16px"></div></div></main>`;
    document.getElementById('pair-form').addEventListener('submit', async (event) => {
      event.preventDefault(); const done = setLoading(event.submitter, '正在授权…');
      try {
        const result = await api(`/api/pair/${encodeURIComponent(code)}/claim`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: new FormData(event.target).get('name'), capabilities: { review: invite.role === 'reviewer', nativeFileReceiver: Boolean(desktop) } }) });
        localStorage.setItem(TOKEN_KEY, result.token); localStorage.setItem(DEVICE_KEY, JSON.stringify(result.device));
        history.replaceState({}, '', invite.role === 'receiver' ? '/?receiver=1' : '/');
        toast('设备已连接');
        if (invite.role === 'receiver') launchReceiver(); else launchReviewer();
      } catch (error) { document.getElementById('pair-error').innerHTML = `<div class="callout danger">${esc(error.message)}</div>`; done(); }
    });
  } catch (error) {
    appRoot.innerHTML = `<main class="onboarding"><div class="setup-panel"><p class="eyebrow">PAIRING FAILED</p><h1>连接码不可用</h1><div class="callout danger">${esc(error.message)}</div><p class="help">请让创作者重新生成连接码。</p></div></main>`;
  }
}

async function launchCreator() {
  clearInterval(refreshTimer);
  await refreshCreator(false);
  refreshTimer = setInterval(async () => {
    if (document.querySelector('.modal-backdrop') || ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
    try { await refreshCreator(false); } catch (_) {}
  }, 9000);
}
async function refreshCreator(notify = false) {
  creatorState = await api('/api/creator/state');
  renderCreator(); if (notify) toast('状态已刷新');
}
function creatorProgress() {
  const active = projectFor(creatorState.settings.activeProjectId);
  const staged = creatorState.stagedFiles.some((item) => item.projectId === active?.id);
  const reviewers = creatorState.devices.some((item) => item.capabilities.review && !item.revokedAt);
  const versions = creatorState.versions.some((item) => item.projectId === active?.id);
  const approved = creatorState.versions.some((item) => item.projectId === active?.id && item.status === 'approved');
  const states = [Boolean(creatorState.workspace), Boolean(active), staged || versions, reviewers && versions, approved];
  const labels = [['工作区', '选择保存位置'], ['项目', '创建或继续'], ['待审内容', '选择并成版'], ['审核反馈', '连接并审批'], ['正式交付', '发送批准版本']];
  const current = states.findIndex((value) => !value);
  return `<div class="flow-strip">${labels.map((label, index) => `<div class="flow-step ${states[index] ? 'done' : index === current ? 'current' : ''}"><b>${String(index + 1).padStart(2, '0')}</b><span>${label[0]}</span>${label[1]}</div>`).join('')}</div>`;
}
function creatorShell(content, title, subtitle, eyebrow = 'CREATOR DESK') {
  const active = projectFor(creatorState.settings.activeProjectId);
  const nav = [['dashboard', '总览'], ['project', '项目与提审'], ['review', '反馈与版本'], ['devices', '设备连接'], ['delivery', '正式交付']];
  return `<div class="app-shell"><aside class="sidebar"><div class="brand"><div class="brand-seal">坞</div><div><h1>审阅坞</h1><small>REVIEW DOCK</small></div></div><div class="nav-label">制作流程</div><nav class="nav-list">${nav.map((item, index) => `<button class="nav-item ${creatorTab === item[0] ? 'active' : ''}" data-nav="${item[0]}"><span class="nav-index">${String(index + 1).padStart(2, '0')}</span>${item[1]}</button>`).join('')}</nav><div class="sidebar-foot"><span class="online-pip"></span>局域网服务运行中<br>${esc(creatorState.urls.find((url) => !url.includes('127.0.0.1')) || creatorState.urls[0] || '')}</div></aside>
    <main class="main"><header class="topbar"><div><p class="eyebrow">${eyebrow}</p><h1 class="page-title">${esc(title)}</h1><p class="page-subtitle">${esc(subtitle)}</p></div>${creatorState.workspace ? `<div class="workspace-chip"><strong>${active ? esc(active.name) : '尚未选择项目'}</strong><span title="${esc(creatorState.workspace)}">${esc(creatorState.workspace)}</span><div class="button-row" style="margin-top:9px"><button class="btn ghost small" data-open-workspace>打开</button><button class="btn ghost small" data-change-workspace>更换</button></div></div>` : ''}</header>${creatorState.workspace ? creatorProgress() : ''}${content}</main></div>`;
}
function renderCreator() {
  if (!creatorState.workspace) return renderWorkspaceSetup();
  const renderers = { dashboard: renderDashboard, project: renderProject, review: renderReviewOverview, devices: renderDevices, delivery: renderDelivery };
  appRoot.innerHTML = renderers[creatorTab]();
  wireCreator();
}
function renderWorkspaceSetup() {
  appRoot.innerHTML = `<main class="onboarding"><div class="setup-panel"><p class="eyebrow">FIRST WORKSPACE</p><h1>先选一个工作区</h1><p class="page-subtitle">项目、版本快照、评论和交付记录都会保存在这里。以后可以在页面中查看或更换，不需要了解内部目录。</p><div class="callout" style="margin:22px 0">建议选择空间充足且会定期备份的文件夹。审阅坞不会覆盖已有文件。</div><button class="btn primary" id="choose-workspace">选择工作区</button></div></main>`;
  document.getElementById('choose-workspace').addEventListener('click', chooseWorkspace);
}
async function chooseWorkspace() {
  if (!desktop) return toast('请在审阅坞桌面程序中选择工作区', 'error');
  const selected = await desktop.chooseWorkspace(); if (!selected) return;
  try { await api('/api/workspace', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: selected }) }); await refreshCreator(); toast('工作区已保存'); }
  catch (error) { toast(error.message, 'error'); }
}
function renderDashboard() {
  const active = projectFor(creatorState.settings.activeProjectId);
  const activeVersions = creatorState.versions.filter((item) => item.projectId === active?.id);
  const pending = activeVersions.filter((item) => item.status !== 'approved').length;
  const online = creatorState.devices.filter((item) => item.online).length;
  const recent = [...creatorState.comments].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 5);
  const content = `<div class="grid three"><div class="card metric" data-mark="版"><strong>${activeVersions.length}</strong><span>当前项目版本</span></div><div class="card metric" data-mark="审"><strong>${pending}</strong><span>等待处理的版本</span></div><div class="card metric" data-mark="机"><strong>${online}</strong><span>在线设备</span></div></div>
    <div class="grid two" style="margin-top:20px"><section class="card"><div class="card-head"><h2>下一步</h2></div><div class="card-body">${dashboardNext(active, activeVersions)}</div></section>
    <section class="card"><div class="card-head"><h2>最新反馈</h2><button class="btn ghost small" data-nav="review">查看全部</button></div><div class="card-body">${recent.length ? `<div class="list">${recent.map((comment) => { const version = versionFor(comment.versionId); const file = version?.files.find((item) => item.id === comment.fileId); return `<div class="list-row"><div class="list-main"><strong>${esc(comment.deviceName)} · ${esc(file?.displayName || '文件')}</strong><div class="list-meta">${esc(version?.label)} · ${dateTime(comment.createdAt)}${comment.timecode != null ? ` · ${formatTime(comment.timecode)}` : ''}</div><p style="margin:7px 0 0">${esc(comment.body)}</p></div></div>`; }).join('')}</div>` : empty('还没有反馈', '审核者的评论会及时出现在这里。', '评')}</div></section></div>`;
  return creatorShell(content, active ? `早上好，${active.name} 正在进行` : '从一个清楚的项目开始', '每一步都绑定准确版本；提审与正式交付始终分开。');
}
function dashboardNext(active, versions) {
  if (!active) return `<h3 style="font-family:var(--serif);margin-top:0">创建或选择项目</h3><p class="muted">填写日期、品牌和项目名，系统会在创建前显示保存位置。</p><button class="btn primary" data-nav="project">去创建项目</button>`;
  const staged = creatorState.stagedFiles.filter((item) => item.projectId === active.id);
  if (staged.length) return `<h3 style="font-family:var(--serif);margin-top:0">${staged.length} 个文件等待成版</h3><p class="muted">选择审核设备后，提交为不会被工作文件修改影响的新版本。</p><button class="btn primary" data-nav="project">提交审核</button>`;
  const changes = versions.filter((item) => item.status === 'changes_requested').at(-1);
  if (changes) return `<h3 style="font-family:var(--serif);margin-top:0">${changes.label} 需要修改</h3><p class="muted">旧版与评论已保留。修改工作文件后重新选择，下一次会生成新版本。</p><button class="btn primary" data-nav="review">查看反馈</button>`;
  const approved = versions.filter((item) => item.status === 'approved').at(-1);
  if (approved) return `<h3 style="font-family:var(--serif);margin-top:0">${approved.label} 已批准</h3><p class="muted">它现在可以正式交付。交付前会再次校验快照内容。</p><button class="btn primary" data-nav="delivery">正式交付</button>`;
  return `<h3 style="font-family:var(--serif);margin-top:0">选择下一批待审内容</h3><p class="muted">当前项目已准备好。选择文件或文件夹继续。</p><button class="btn primary" data-nav="project">选择文件</button>`;
}

function renderProject() {
  const active = projectFor(creatorState.settings.activeProjectId);
  const staged = creatorState.stagedFiles.filter((item) => item.projectId === active?.id);
  const reviewers = creatorState.devices.filter((item) => item.capabilities.review && !item.revokedAt);
  const versions = creatorState.versions.filter((item) => item.projectId === active?.id).sort((a, b) => b.number - a.number);
  const content = `<section class="card"><div class="card-head"><h2>创建或选择项目</h2><button class="btn ghost small" id="import-project">选择已有文件夹</button></div><div class="card-body">
    <form id="project-form"><div class="form-grid"><div class="field"><label>日期</label><input class="input" name="date" type="date" value="${new Date().toISOString().slice(0, 10)}" required></div><div class="field"><label>品牌</label><input class="input" name="brand" placeholder="品牌名称" required></div><div class="field"><label>项目名称</label><input class="input" name="name" placeholder="例如：秋季发布会主片" required></div><button class="btn primary">创建项目</button></div><p class="help">保存位置预览：<span class="mono" id="project-path-preview">${esc(creatorState.workspace)}\日期_品牌_项目名称</span></p><div id="project-form-error" style="margin-top:12px"></div></form>
    ${creatorState.projects.length ? `<div class="field" style="margin-top:20px"><label>当前项目</label><select class="select" id="active-project">${creatorState.projects.map((project) => `<option value="${project.id}" ${project.id === active?.id ? 'selected' : ''}>${esc(project.name)} — ${esc(project.folder)}</option>`).join('')}</select></div>` : ''}
    </div></section>
    ${active ? `<section class="card" style="margin-top:20px"><div class="card-head"><div><h2>本次待审内容</h2><p class="help">${esc(active.name)} · ${staged.length} 个文件</p></div><div class="button-row"><button class="btn secondary small" id="upload-files">上传文件</button><button class="btn primary small" id="choose-files">选择文件或文件夹</button></div></div>
      <input type="file" id="browser-files" multiple hidden><div class="card-body">${staged.length ? `<div class="list">${staged.map(fileRow).join('')}</div>` : empty('待审列表还是空的', '选择文件或整个文件夹；提交前会列出类型、大小和版本说明。', '件')}</div>
      ${staged.length ? `<div class="card-foot"><div class="grid two"><div><span class="field-label">选择审核设备</span>${reviewers.length ? reviewers.map((device) => `<label class="check-row"><input type="checkbox" name="reviewer" value="${device.id}" ${device.online ? 'checked' : ''}><span class="list-main"><strong>${esc(device.name)}</strong><span class="list-meta">${device.online ? '在线' : '离线'} · 审核权限</span></span></label>`).join('') : `<div class="callout">尚无审核设备。请先到“设备连接”生成连接码。</div>`}</div><div class="field"><label>版本说明</label><textarea class="textarea" id="version-notes" placeholder="例如：已替换片尾字幕，请重点确认 00:32 后的内容"></textarea><button class="btn primary" id="submit-version" ${reviewers.length ? '' : 'disabled'}>生成 ${`V${String((versions[0]?.number || 0) + 1).padStart(2, '0')}`} 并提交审核</button></div></div></div>` : ''}</section>
      ${versions.length ? `<section class="card" style="margin-top:20px"><div class="card-head"><h2>项目版本</h2></div><div class="card-body"><div class="version-strip">${versions.map((version) => `<button class="version-tab" data-nav="review"><b>${version.label}</b><small>${statusLabel(version.status)} · ${version.files.length} 文件</small></button>`).join('')}</div></div></section>` : ''}` : ''}`;
  return creatorShell(content, '项目与提审', '创建项目、确认待审清单，再生成不可变版本。', 'PROJECT & SUBMISSION');
}
function fileRow(file) {
  const ext = (file.displayName.split('.').pop() || 'file').slice(0, 5);
  return `<div class="list-row"><div class="file-glyph">${esc(ext)}</div><div class="list-main"><strong title="${esc(file.sourcePath)}">${esc(file.relativePath || file.displayName)}</strong><div class="list-meta">${esc(file.category || '文件')} · ${formatBytes(file.size)} · ${dateTime(file.modifiedAt)}</div></div><button class="btn danger small" data-remove-staged="${file.id}">移除</button></div>`;
}

function renderReviewOverview() {
  const active = projectFor(creatorState.settings.activeProjectId);
  const versions = creatorState.versions.filter((item) => !active || item.projectId === active.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const selected = versionFor(activeVersionId) || versions[0]; activeVersionId = selected?.id || null;
  const content = versions.length ? `<div class="grid" style="grid-template-columns:260px minmax(0,1fr)"><section class="card"><div class="card-head"><h2>版本</h2></div><div class="card-body"><div class="version-strip" style="display:grid">${versions.map((version) => `<button class="version-tab ${selected?.id === version.id ? 'active' : ''}" data-version-view="${version.id}"><b>${version.label}</b><small>${statusLabel(version.status)} · ${dateTime(version.createdAt)}</small></button>`).join('')}</div></div></section>${renderCreatorVersionDetail(selected)}</div>` : `<section class="card">${empty('还没有版本', '在“项目与提审”中选择文件并提交，V01 会出现在这里。', '版')}</section>`;
  return creatorShell(content, '反馈与版本', '评论、逐文件审核结果与历史版本都不会被新版覆盖。', 'REVIEWS & HISTORY');
}
function renderCreatorVersionDetail(version) {
  const project = projectFor(version.projectId);
  const comments = creatorState.comments.filter((item) => item.versionId === version.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const reviews = creatorState.reviews.filter((item) => item.versionId === version.id);
  return `<section class="card"><div class="card-head"><div><h2>${esc(version.label)} · ${esc(project?.name)}</h2><p class="help">创建于 ${fullDate(version.createdAt)} · ${version.files.length} 个不可变快照文件</p></div><span class="status ${statusClass(version.status)}">${statusLabel(version.status)}</span></div><div class="card-body">
    ${version.notes ? `<div class="callout" style="margin-bottom:18px"><strong>版本说明：</strong>${esc(version.notes)}</div>` : ''}
    <div class="list">${version.files.map((file) => { const fileReviews = reviews.filter((item) => item.fileId === file.id); const latest = fileReviews.at(-1); return `<div class="list-row"><div class="file-glyph">${esc(file.category.slice(0, 4))}</div><div class="list-main"><strong>${esc(file.relativePath)}</strong><div class="list-meta">${formatBytes(file.size)} · SHA-256 ${esc(file.sha256.slice(0, 12))}…</div></div>${latest ? `<span class="status ${latest.status === 'approved' ? 'approved' : 'changes'}">${latest.status === 'approved' ? '通过' : '需修改'} · ${esc(latest.deviceName)}</span>` : '<span class="status neutral">待审核</span>'}</div>`; }).join('')}</div>
    <h3 style="font:22px var(--serif);margin:26px 0 16px">反馈记录</h3>${comments.length ? comments.map((comment) => { const file = version.files.find((item) => item.id === comment.fileId); return `<div class="timeline-item"><div class="timeline-time">${dateTime(comment.createdAt)}</div><div class="timeline-content"><strong>${esc(comment.deviceName)} · ${esc(file?.displayName)}</strong>${comment.timecode != null ? `<span class="status ready" style="margin-left:8px">${formatTime(comment.timecode)}</span>` : ''}<p>${esc(comment.body)}</p></div></div>`; }).join('') : empty('本版暂无评论', '审核结果和时间码评论会按文件记录。', '评')}
  </div></section>`;
}

function renderDevices() {
  const devices = creatorState.devices.filter((item) => !item.revokedAt);
  const content = `<div class="grid two"><section class="card"><div class="card-head"><h2>连接新设备</h2></div><div class="card-body"><p class="muted" style="line-height:1.7;margin-top:0">生成 15 分钟有效的连接码。审核设备可用手机或电脑浏览器；正式接收电脑必须使用桌面程序。</p><div class="button-row"><button class="btn primary" data-invite-role="reviewer">连接审核设备</button><button class="btn secondary" data-invite-role="receiver">连接接收电脑</button></div></div></section><section class="card"><div class="card-head"><h2>连接地址</h2></div><div class="card-body"><p class="help">其他设备必须与创作者电脑处于同一局域网。</p>${creatorState.urls.filter((url) => !url.includes('127.0.0.1')).map((url) => `<div class="path-box" style="margin-top:8px">${esc(url)}</div>`).join('') || '<div class="callout danger">未检测到局域网地址，请检查 Wi-Fi 或网线连接。</div>'}</div></section></div>
    <section class="card" style="margin-top:20px"><div class="card-head"><h2>已授权设备</h2><span class="status neutral">${devices.length} 台</span></div><div class="card-body">${devices.length ? `<div class="grid three">${devices.map((device) => `<article class="device-card"><div class="device-top"><div class="device-icon">${device.role === 'receiver' ? '▣' : '◉'}</div><div class="list-main"><h3>${esc(device.name)}</h3><div class="list-meta">${device.role === 'receiver' ? '正式接收' : '审核'} · ${dateTime(device.lastSeenAt)}</div></div><span class="status ${device.online ? 'online' : 'offline'}">${device.online ? '在线' : '离线'}</span></div><div class="device-actions"><div class="button-row"><button class="btn secondary small" data-reinvite-role="${device.role}">重新连接</button><button class="btn danger small" data-revoke-device="${device.id}">取消授权</button></div></div></article>`).join('')}</div>` : empty('还没有连接设备', '选择上方设备用途，页面会完整引导连接。', '机')}</div></section>`;
  return creatorShell(content, '设备连接', '管理用途、权限和在线状态；取消授权会立即阻止继续访问。', 'DEVICES & ACCESS');
}

function renderDelivery() {
  const approved = creatorState.versions.filter((item) => item.status === 'approved').sort((a, b) => b.approvedAt.localeCompare(a.approvedAt));
  const receivers = creatorState.devices.filter((item) => item.capabilities.receiveFiles && !item.revokedAt);
  const deliveries = [...creatorState.deliveries].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const content = `<section class="card"><div class="card-head"><h2>发起正式交付</h2></div><div class="card-body">${approved.length ? `<div class="grid two"><div class="field"><label>已批准的准确版本</label><select class="select" id="delivery-version">${approved.map((version) => `<option value="${version.id}">${esc(projectFor(version.projectId)?.name)} · ${version.label} · ${version.files.length} 文件</option>`).join('')}</select></div><div class="field"><label>在线接收电脑</label><select class="select" id="delivery-receiver">${receivers.map((device) => `<option value="${device.id}" ${device.online ? '' : 'disabled'}>${esc(device.name)} · ${device.online ? '在线' : '离线'}</option>`).join('')}</select></div></div><div class="callout" style="margin-top:18px">发起前会逐一校验批准快照的 SHA-256；工作文件后续变化不会进入交付。</div><button class="btn primary" id="prepare-delivery" style="margin-top:16px" ${receivers.some((item) => item.online) ? '' : 'disabled'}>核对并正式交付</button>` : empty('没有可交付版本', '只有所有文件审核通过的具体版本才能出现在这里。', '交')}</div></section>
    <section class="card" style="margin-top:20px"><div class="card-head"><h2>交付记录</h2></div><div class="card-body">${deliveries.length ? `<div class="list">${deliveries.map((delivery) => `<div class="list-row"><div class="file-glyph">${esc(delivery.versionLabel)}</div><div class="list-main"><strong>${esc(projectFor(delivery.projectId)?.name)} → ${esc(delivery.receiverName)}</strong><div class="list-meta">${dateTime(delivery.createdAt)}${delivery.savedPath ? ` · ${esc(delivery.savedPath)}` : ''}${delivery.error ? ` · ${esc(delivery.error)}` : ''}</div></div><span class="status ${statusClass(delivery.status)}">${statusLabel(delivery.status)}</span></div>`).join('')}</div>` : empty('尚无正式交付', '审核文件不会在提审阶段提前进入接收目录。', '录')}</div></section>`;
  return creatorShell(content, '正式交付', '只发送被批准的准确版本；过程、位置和失败原因都有记录。', 'APPROVED DELIVERY');
}

function wireCreator() {
  document.querySelectorAll('[data-nav]').forEach((button) => button.addEventListener('click', () => { creatorTab = button.dataset.nav; renderCreator(); }));
  document.querySelector('[data-open-workspace]')?.addEventListener('click', () => { if (desktop) desktop.revealPath(creatorState.workspace); else toast('请在桌面程序中打开工作区', 'error'); });
  document.querySelector('[data-change-workspace]')?.addEventListener('click', chooseWorkspace);
  document.querySelectorAll('[data-version-view]').forEach((button) => button.addEventListener('click', () => { activeVersionId = button.dataset.versionView; renderCreator(); }));
  document.getElementById('project-form')?.addEventListener('input', updateProjectPreview);
  document.getElementById('project-form')?.addEventListener('submit', createProject);
  document.getElementById('active-project')?.addEventListener('change', async (event) => { await api(`/api/projects/${event.target.value}/activate`, { method: 'POST' }); await refreshCreator(); });
  document.getElementById('import-project')?.addEventListener('click', importProject);
  document.getElementById('choose-files')?.addEventListener('click', chooseFiles);
  document.getElementById('upload-files')?.addEventListener('click', () => document.getElementById('browser-files').click());
  document.getElementById('browser-files')?.addEventListener('change', uploadFiles);
  document.querySelectorAll('[data-remove-staged]').forEach((button) => button.addEventListener('click', () => removeStaged(button.dataset.removeStaged)));
  document.getElementById('submit-version')?.addEventListener('click', submitVersion);
  document.querySelectorAll('[data-invite-role]').forEach((button) => button.addEventListener('click', () => createInvite(button.dataset.inviteRole, button)));
  document.querySelectorAll('[data-reinvite-role]').forEach((button) => button.addEventListener('click', () => createInvite(button.dataset.reinviteRole, button)));
  document.querySelectorAll('[data-revoke-device]').forEach((button) => button.addEventListener('click', () => confirmRevoke(button.dataset.revokeDevice)));
  document.getElementById('prepare-delivery')?.addEventListener('click', confirmDelivery);
}
function updateProjectPreview(event) {
  const form = event.currentTarget; const values = new FormData(form);
  document.getElementById('project-path-preview').textContent = `${creatorState.workspace}\\${values.get('date') || '日期'}_${values.get('brand') || '品牌'}_${values.get('name') || '项目名称'}`;
}
async function createProject(event) {
  event.preventDefault(); const done = setLoading(event.submitter, '正在创建…'); const values = Object.fromEntries(new FormData(event.target));
  try { await api('/api/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(values) }); await refreshCreator(); toast('项目已创建'); }
  catch (error) {
    const extra = error.code === 'PROJECT_EXISTS' ? `<p style="margin:8px 0 0">已存在位置：<span class="mono">${esc(error.details?.folder)}</span></p><button class="btn ghost small" type="button" id="use-existing-folder" style="margin-top:10px">选择这个现有项目</button>` : '';
    document.getElementById('project-form-error').innerHTML = `<div class="callout danger">${esc(error.message)}${extra}</div>`;
    document.getElementById('use-existing-folder')?.addEventListener('click', () => importKnownFolder(error.details.folder)); done();
  }
}
async function importKnownFolder(pathValue) {
  try { await api('/api/projects/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: pathValue }) }); await refreshCreator(); toast('已选择现有项目'); } catch (error) { toast(error.message, 'error'); }
}
async function importProject() {
  if (!desktop) return toast('请在桌面程序中选择项目文件夹', 'error');
  const selected = await desktop.chooseProjectFolder(); if (selected) importKnownFolder(selected);
}
async function chooseFiles() {
  if (!desktop) return document.getElementById('browser-files').click();
  const paths = await desktop.chooseReviewFiles(); if (!paths.length) return;
  try { await api('/api/staging/native', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId: creatorState.settings.activeProjectId, paths }) }); await refreshCreator(); toast(`已加入 ${paths.length} 个选择项`); } catch (error) { toast(error.message, 'error'); }
}
async function uploadFiles(event) {
  const files = [...event.target.files]; if (!files.length) return;
  const form = new FormData(); form.append('projectId', creatorState.settings.activeProjectId); files.forEach((file) => form.append('files', file));
  try { await api('/api/staging/upload', { method: 'POST', body: form }); await refreshCreator(); toast(`已加入 ${files.length} 个文件`); } catch (error) { toast(error.message, 'error'); }
}
async function removeStaged(id) { try { await api(`/api/staging/${id}`, { method: 'DELETE' }); await refreshCreator(); } catch (error) { toast(error.message, 'error'); } }
async function submitVersion(event) {
  const deviceIds = [...document.querySelectorAll('input[name="reviewer"]:checked')].map((input) => input.value);
  if (!deviceIds.length) return toast('请选择至少一台审核设备', 'error');
  const done = setLoading(event.currentTarget, '正在复制并校验快照…');
  try { const version = await api('/api/versions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId: creatorState.settings.activeProjectId, deviceIds, notes: document.getElementById('version-notes').value }) }); activeVersionId = version.id; creatorTab = 'review'; await refreshCreator(); toast(`${version.label} 已提交审核`); }
  catch (error) { toast(error.message, 'error'); done(); }
}
async function createInvite(role, button) {
  const done = setLoading(button, '正在生成…');
  try {
    const invite = await api('/api/invites', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role }) }); done();
    showModal(`<div class="modal-head"><h2>${role === 'receiver' ? '连接接收电脑' : '连接审核设备'}</h2><button class="modal-close" data-modal-close>×</button></div><div class="modal-body"><div class="qr-panel"><img src="${invite.qrDataUrl}" alt="连接二维码"><div><p class="help">${role === 'receiver' ? '在接收电脑的审阅坞桌面程序中打开地址。' : '用手机或电脑浏览器扫描二维码。'}</p><div class="pair-code">${invite.code}</div><p class="help">15 分钟内有效，仅能连接一台设备。</p></div></div><div class="path-box" style="margin-top:18px">${esc(invite.connectUrl)}</div><button class="btn secondary" id="copy-link" style="margin-top:12px">复制连接地址</button></div>`);
    document.getElementById('copy-link').addEventListener('click', async () => { await navigator.clipboard.writeText(invite.connectUrl); toast('连接地址已复制'); });
  } catch (error) { done(); toast(error.message, 'error'); }
}
function confirmRevoke(id) {
  const device = creatorState.devices.find((item) => item.id === id);
  const modal = showModal(`<div class="modal-head"><h2>取消设备授权？</h2><button class="modal-close" data-modal-close>×</button></div><div class="modal-body"><p>“${esc(device?.name)}”将立即无法查看任务或接收文件。历史评论和记录会保留。</p><div class="button-row"><button class="btn danger" id="do-revoke">确认取消授权</button><button class="btn ghost" data-modal-close>保留设备</button></div></div>`);
  modal.querySelector('#do-revoke').addEventListener('click', async () => { try { await api(`/api/devices/${id}`, { method: 'DELETE' }); closeModal(); await refreshCreator(); toast('设备授权已取消'); } catch (error) { toast(error.message, 'error'); } });
}
function confirmDelivery() {
  const version = versionFor(document.getElementById('delivery-version').value); const receiver = creatorState.devices.find((item) => item.id === document.getElementById('delivery-receiver').value); const project = projectFor(version.projectId);
  const modal = showModal(`<div class="modal-head"><h2>确认正式交付</h2><button class="modal-close" data-modal-close>×</button></div><div class="modal-body"><div class="callout success"><strong>${esc(project.name)} · ${version.label}</strong><br>${version.files.length} 个文件 · 审核通过于 ${fullDate(version.approvedAt)}</div><p>接收设备：<strong>${esc(receiver.name)}</strong></p><p class="help">系统将校验批准快照、生成交付清单并通知接收电脑。不会读取当前工作文件。</p><div class="button-row" style="margin-top:18px"><button class="btn primary" id="do-delivery">校验并发送</button><button class="btn ghost" data-modal-close>返回核对</button></div></div>`);
  modal.querySelector('#do-delivery').addEventListener('click', async (event) => {
    const done = setLoading(event.currentTarget, '正在校验并准备…');
    try { await api('/api/deliveries', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ versionId: version.id, deviceId: receiver.id }) }); closeModal(); await refreshCreator(); toast('交付任务已发送，等待接收电脑保存'); }
    catch (error) { done(); toast(error.message, 'error'); }
  });
}

async function launchReviewer() {
  clearInterval(refreshTimer); await refreshReviewer();
  refreshTimer = setInterval(() => refreshReviewer(true).catch(handleAuthError), 6000);
}
async function refreshReviewer(silent = false) {
  reviewerState = await api('/api/review/tasks', { headers: authHeaders() });
  const versions = reviewerState.versions.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  if (!versions.some((item) => item.id === activeVersionId)) activeVersionId = versions[0]?.id || null;
  const version = versions.find((item) => item.id === activeVersionId);
  if (!version?.files.some((item) => item.id === activeFileId)) activeFileId = version?.files[0]?.id || null;
  renderReviewer();
}
function handleAuthError(error) {
  if (error.status === 401 || error.status === 403) { localStorage.removeItem(TOKEN_KEY); localStorage.removeItem(DEVICE_KEY); clearInterval(refreshTimer); renderRemoteWelcome(); }
  else toast(error.message, 'error');
}
function renderReviewer() {
  const versions = reviewerState.versions;
  const version = versions.find((item) => item.id === activeVersionId);
  const file = version?.files.find((item) => item.id === activeFileId);
  appRoot.innerHTML = `<div class="review-shell"><aside class="review-side"><div class="review-brand"><b>审阅坞</b><span class="status online">${esc(reviewerState.device.name)}</span></div><div class="review-tasks">${versions.map((item) => `<button class="review-task ${item.id === version?.id ? 'active' : ''}" data-review-version="${item.id}"><b>${esc(item.project?.name)} · ${item.label}</b><span>${statusLabel(item.status)} · ${item.files.length} 个文件</span></button>`).join('') || `<div class="callout">目前没有分配给你的审核任务。</div>`}</div></aside><main class="review-main">${version ? renderReviewTask(version, file) : empty('等待审核任务', '创作者提交并选择这台设备后，任务会自动出现。', '审')}</main></div>`;
  wireReviewer();
}
function renderReviewTask(version, file) {
  const comments = version.comments.filter((item) => item.fileId === file.id).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const ownReview = version.reviews.find((item) => item.fileId === file.id && item.deviceId === reviewerState.device.id);
  return `<header class="review-top"><div><p class="eyebrow">${esc(version.label)} / ${esc(version.project?.brand || '项目审核')}</p><h1>${esc(version.project?.name)} · ${esc(file.displayName)}</h1><p>${formatBytes(file.size)} · ${esc(file.category)}${version.notes ? ` · ${esc(version.notes)}` : ''}</p></div><span class="status ${statusClass(version.status)}">${statusLabel(version.status)}</span></header>
    <div class="review-layout"><section class="preview-panel"><div class="file-tabs">${version.files.map((item) => `<button class="file-tab ${item.id === file.id ? 'active' : ''}" data-review-file="${item.id}">${esc(item.displayName)}</button>`).join('')}</div><div class="preview-stage">${previewMarkup(version, file)}</div></section>
    <aside class="feedback-panel"><section class="feedback-section"><h3>对这个文件留言</h3><textarea class="textarea" id="comment-body" placeholder="请具体说明需要调整的位置或确认结果"></textarea>${['video', 'audio'].includes(file.category) ? `<label class="check-row" style="border:0;color:#c9c7bf"><input type="checkbox" id="include-timecode" checked>带上当前播放时间 <span id="current-time" class="mono">00:00</span></label>` : ''}<button class="btn primary" id="send-comment" style="width:100%;margin-top:9px">发送评论</button></section>
      <section class="feedback-section"><h3>历史评论</h3><div id="comments-list">${comments.length ? comments.map((comment) => `<div class="comment"><div class="comment-head"><span>${esc(comment.deviceName)}</span><span>${dateTime(comment.createdAt)}</span></div>${comment.timecode != null ? `<button class="timecode" data-seek="${comment.timecode}">▶ ${formatTime(comment.timecode)}</button>` : ''}<p>${esc(comment.body)}</p></div>`).join('') : '<p style="color:#8e8d85;font-size:13px">这个文件还没有评论。</p>'}</div></section>
      <section class="feedback-section"><h3>审核结论</h3>${ownReview ? `<p class="help" style="color:#aaa99f">你当前标记为：${ownReview.status === 'approved' ? '审核通过' : '需要修改'}，可重新选择覆盖本人的结论。</p>` : ''}<div class="review-choice"><button class="btn danger" data-review-status="needs_changes">需要修改</button><button class="btn success" data-review-status="approved">审核通过</button></div></section></aside></div>`;
}
function previewMarkup(version, file) {
  const url = `/api/versions/${version.id}/files/${file.id}/content?access_token=${encodeURIComponent(token())}`;
  if (file.category === 'image') return `<img src="${url}" alt="${esc(file.displayName)}" onerror="this.outerHTML='<div class=&quot;file-fallback&quot;>图片无法预览，请尝试下载。</div>'">`;
  if (file.category === 'video') return `<video id="review-media" src="${url}" controls preload="metadata"></video>`;
  if (file.category === 'audio') return `<audio id="review-media" src="${url}" controls preload="metadata"></audio>`;
  if (file.category === 'pdf' || file.category === 'text') return `<iframe src="${url}" title="${esc(file.displayName)}"></iframe>`;
  return `<div class="file-fallback"><div class="big">${file.category === 'document' ? '稿' : '件'}</div><h2>${esc(file.displayName)}</h2><p>此格式不能在浏览器中可靠预览。确认授权后可下载并用本机应用打开。</p><a class="btn secondary" href="${url}&download=1">下载打开</a></div>`;
}
function wireReviewer() {
  document.querySelectorAll('[data-review-version]').forEach((button) => button.addEventListener('click', () => { activeVersionId = button.dataset.reviewVersion; activeFileId = null; renderReviewerAfterSelection(); }));
  document.querySelectorAll('[data-review-file]').forEach((button) => button.addEventListener('click', () => { activeFileId = button.dataset.reviewFile; renderReviewer(); }));
  const media = document.getElementById('review-media');
  media?.addEventListener('timeupdate', () => { const label = document.getElementById('current-time'); if (label) label.textContent = formatTime(media.currentTime); });
  document.querySelectorAll('[data-seek]').forEach((button) => button.addEventListener('click', () => { if (media) { media.currentTime = Number(button.dataset.seek); media.play().catch(() => {}); } }));
  document.getElementById('send-comment')?.addEventListener('click', sendComment);
  document.querySelectorAll('[data-review-status]').forEach((button) => button.addEventListener('click', () => submitReview(button.dataset.reviewStatus, button)));
}
function renderReviewerAfterSelection() {
  const version = reviewerState.versions.find((item) => item.id === activeVersionId); activeFileId = version?.files[0]?.id || null; renderReviewer();
}
async function sendComment(event) {
  const body = document.getElementById('comment-body').value.trim(); if (!body) return toast('请输入评论内容', 'error');
  const media = document.getElementById('review-media'); const include = document.getElementById('include-timecode')?.checked;
  const done = setLoading(event.currentTarget, '正在发送…');
  try { await api(`/api/versions/${activeVersionId}/comments`, { method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ fileId: activeFileId, body, timecode: include && media ? media.currentTime : null }) }); await refreshReviewer(); toast('评论已发送'); }
  catch (error) { done(); handleAuthError(error); }
}
async function submitReview(status, button) {
  const done = setLoading(button, '正在记录…');
  try { await api(`/api/versions/${activeVersionId}/reviews`, { method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ fileId: activeFileId, status }) }); await refreshReviewer(); toast(status === 'approved' ? '已标记审核通过' : '已标记需要修改'); }
  catch (error) { done(); handleAuthError(error); }
}

async function launchReceiver() {
  clearInterval(refreshTimer); await refreshReceiver();
  refreshTimer = setInterval(() => refreshReceiver(true).catch(handleAuthError), 5000);
  desktop?.onDeliveryProgress((progress) => {
    const label = document.getElementById('receive-progress-label'); const bar = document.getElementById('receive-progress-bar');
    if (label) label.textContent = progress.phase === 'downloading' ? `正在接收 ${progress.percent ?? '…'}%` : progress.phase === 'extracting' ? '正在校验并展开文件…' : progress.phase === 'completed' ? '接收完成' : progress.error || '';
    if (bar && progress.percent != null) bar.style.width = `${progress.percent}%`;
  });
}
async function refreshReceiver(silent = false) {
  receiverState = await api('/api/receiver/deliveries', { headers: authHeaders() }); renderReceiver();
}
function renderReceiver() {
  const deliveries = [...receiverState.deliveries].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  appRoot.innerHTML = `<main class="receiver-shell"><header class="receiver-header"><div><p class="eyebrow">RECEIVING DESK</p><h1>正式文件接收台</h1><p class="page-subtitle">${esc(receiverState.device.name)} · 只接收经过审核批准的准确版本</p></div><span class="status online">已连接</span></header>
    ${deliveries.length ? deliveries.map((delivery) => `<article class="delivery-ticket"><div class="ticket-version">${esc(delivery.versionLabel)}</div><div class="ticket-main"><h3>${esc(delivery.project?.name || '项目交付')}</h3><div class="list-meta">来自创作者电脑 · ${formatBytes(delivery.archiveSize)} · ${dateTime(delivery.createdAt)}</div>${delivery.status === 'completed' ? `<div class="callout success" style="margin-top:12px">已保存到：${esc(delivery.savedPath)}</div>` : delivery.status === 'failed' ? `<div class="callout danger" style="margin-top:12px">${esc(delivery.error || '接收失败，可以重新尝试。')}</div>` : `<div class="progress"><span id="receive-progress-bar" style="width:0"></span></div><div class="help" id="receive-progress-label">${delivery.status === 'ready' ? '文件已准备好，等待保存' : statusLabel(delivery.status)}</div>`}</div>${delivery.status === 'ready' ? `<button class="btn primary" data-receive-delivery="${delivery.id}" ${desktop ? '' : 'disabled'}>${desktop ? '选择位置并接收' : '请使用桌面程序'}</button>` : delivery.status === 'completed' && desktop ? `<button class="btn ghost" data-reveal-path="${esc(delivery.savedPath)}">打开位置</button>` : `<span class="status ${statusClass(delivery.status)}">${statusLabel(delivery.status)}</span>`}</article>`).join('') : `<section class="card">${empty('等待正式交付', '创作者选择这台电脑并发起交付后，批准版本会出现在这里。', '收')}</section>`}
    ${desktop ? `<button class="btn ghost" id="receiver-home" style="margin-top:24px">返回设备连接页</button>` : ''}</main>`;
  document.querySelectorAll('[data-receive-delivery]').forEach((button) => button.addEventListener('click', () => receiveDelivery(button.dataset.receiveDelivery, button)));
  document.querySelectorAll('[data-reveal-path]').forEach((button) => button.addEventListener('click', () => desktop.revealPath(button.dataset.revealPath)));
  document.getElementById('receiver-home')?.addEventListener('click', () => desktop.returnHome());
}
async function receiveDelivery(id, button) {
  const delivery = receiverState.deliveries.find((item) => item.id === id); const done = setLoading(button, '准备接收…');
  try {
    const result = await desktop.receiveDelivery({ url: `${location.origin}/api/receiver/deliveries/${id}/archive`, token: token(), sha256: delivery.archiveSha256, archiveSize: delivery.archiveSize, projectName: delivery.project?.name, versionLabel: delivery.versionLabel });
    if (result.canceled) { done(); return; }
    await api(`/api/receiver/deliveries/${id}/complete`, { method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ sha256: result.sha256, savedPath: result.savedPath }) });
    await refreshReceiver(); toast('正式文件已完整接收并校验');
  } catch (error) { done(); toast(error.message, 'error'); await refreshReceiver().catch(() => {}); }
}
function formatTime(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0)); const h = Math.floor(total / 3600); const m = Math.floor((total % 3600) / 60); const s = total % 60;
  return h ? `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

start();
