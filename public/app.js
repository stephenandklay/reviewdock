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
  const headers = { ...(options.headers || {}) };
  if (desktopState?.adminToken) headers['X-ReviewDock-Admin'] = desktopState.adminToken;
  const response = await fetch(url, { ...options, headers });
  const contentType = response.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await response.json() : null;
  if (!response.ok) {
    const error = new Error(data?.error?.message || `操作失败（${response.status}）`);
    error.code = data?.error?.code; error.details = data?.error?.details; error.status = response.status;
    throw error;
  }
  return data;
}
// R11：SSE 事件驱动刷新。事件只做“有变化”通知，收到后按端拉取一次；
// 轮询保留为降级路径：SSE 在线时退为 60 秒保底，断开时恢复原节奏。
const sse = { source: null, connected: false, lastRefreshAt: 0, retryTimer: null, generation: 0, retryDelay: 5000 };
function closeEvents() {
  sse.generation += 1;
  clearTimeout(sse.retryTimer);
  sse.source?.close();
  sse.source = null;
  sse.connected = false;
}
async function connectEvents(refreshFn, onEvent) {
  closeEvents();
  const generation = sse.generation;
  let url = '/api/events';
  try {
    if (!bootstrap?.localCreator) {
      const grant = await api('/api/tickets', { method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ scope: 'events' }) });
      url += `?ticket=${encodeURIComponent(grant.ticket)}`;
    }
    if (generation !== sse.generation) return;
    const source = new EventSource(url);
    sse.source = source;
    let queued = false;
    const queueRefresh = () => {
      if (queued) return;
      queued = true;
      const attempt = async () => {
        if (generation !== sse.generation) { queued = false; return; }
        if (userIsInteracting()) { setTimeout(attempt, 1000); return; }
        queued = false;
        try { await refreshFn(); } catch (_) {}
      };
      setTimeout(attempt, 150);
    };
    source.onopen = () => { sse.connected = true; sse.retryDelay = 5000; queueRefresh(); };
    source.onmessage = (message) => {
      let event = null;
      try { event = JSON.parse(message.data); } catch (_) {}
      if (event && onEvent && onEvent(event) === true) return;
      queueRefresh();
    };
    source.onerror = () => {
      sse.connected = false;
      if (source.readyState === EventSource.CLOSED && generation === sse.generation) {
        // 票据过期或服务重启：稍后换新票重连；期间轮询自动恢复原节奏
        source.close();
        clearTimeout(sse.retryTimer);
        sse.retryTimer = setTimeout(() => { if (generation === sse.generation) connectEvents(refreshFn, onEvent).catch(() => {}); }, sse.retryDelay);
        sse.retryDelay = Math.min(sse.retryDelay * 2, 60000);
      }
    };
  } catch (_) { /* 事件通道不可用时静默回退轮询 */ }
}
function pollShouldSkip() {
  return sse.connected && Date.now() - sse.lastRefreshAt < 55000;
}
// 用户正在输入、弹窗打开或媒体播放中时不做整页重渲染，避免清空草稿或打断播放
function userIsInteracting() {
  if (document.querySelector('.modal-backdrop')) return true;
  if (annotateMode) return true; // 标注进行中不重建画布
  const active = document.activeElement;
  if (active?.tagName === 'TEXTAREA' || active?.tagName === 'SELECT') return true;
  if (active?.tagName === 'INPUT' && !['checkbox', 'radio', 'file', 'button', 'submit'].includes(active.type)) return true;
  const media = document.getElementById('review-media');
  if (media && !media.paused && !media.ended) return true;
  return false;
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

let discoveryPollTimer = null;
function renderReceiverConnect() {
  clearInterval(discoveryPollTimer);
  appRoot.innerHTML = `<main class="onboarding"><div class="setup-panel">
    <p class="eyebrow">RECEIVER DESKTOP</p><h1>连接创作者电脑</h1>
    <p class="page-subtitle">同一局域网内的创作者电脑会自动出现在下方；也可以直接粘贴完整连接地址。</p>
    <div class="field" style="margin-top:22px"><label>自动发现（R20）</label><div id="discovered-list"><p class="help" style="margin:4px 0 0">正在搜索同网段的审阅坞…</p></div></div>
    <form id="connect-form" style="margin-top:20px"><div class="field"><label>或粘贴完整连接地址</label><input class="input" name="url" value="${esc(desktopState?.creatorUrl || '')}" placeholder="例如 http://192.168.1.23:41733/?pair=123456"></div>
    <div class="button-row" style="margin-top:16px"><button class="btn primary">连接并继续</button><button type="button" class="btn ghost" id="switch-creator">改为创作者端</button></div></form>
    <div id="connect-error" style="margin-top:16px"></div>
  </div></main>`;
  const connectTo = async (target, button) => {
    const done = setLoading(button, '正在寻找创作者…');
    try { clearInterval(discoveryPollTimer); await desktop.connectToCreator(target); }
    catch (error) { document.getElementById('connect-error').innerHTML = `<div class="callout danger">${esc(error.message)}。请确认两台电脑在同一局域网，且创作者程序仍在运行。</div>`; done(); }
  };
  document.getElementById('connect-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const url = new FormData(event.target).get('url');
    if (!url) return toast('请选择自动发现的电脑，或粘贴连接地址', 'error');
    await connectTo(url, event.submitter);
  });
  document.getElementById('switch-creator').addEventListener('click', async () => { clearInterval(discoveryPollTimer); await desktop.setRole('creator'); location.reload(); });
  const refreshPeers = async () => {
    try {
      const result = await api('/api/discovery/peers');
      const list = document.getElementById('discovered-list');
      if (!list) { clearInterval(discoveryPollTimer); return; }
      if (!result.peers.length) {
        list.innerHTML = `<p class="help" style="margin:4px 0 0">${result.available ? '暂未发现同网段的创作者电脑（对方需开启审阅坞与自动发现广播）。' : '当前网络不支持自动发现，请使用下方地址连接。'}</p>`;
        return;
      }
      list.innerHTML = result.peers.map((peer) => { const lan = peer.urls.find((url) => !url.includes('127.0.0.1')) || peer.urls[0] || `http://${peer.address}:${peer.port}`; return `<div class="list-row" style="margin-top:8px"><div class="file-glyph">坞</div><div class="list-main"><strong>${esc(peer.name || '审阅坞')}</strong><div class="list-meta">${esc(lan)}</div></div><button class="btn primary small" data-connect-peer="${esc(lan)}">连接</button></div>`; }).join('');
      list.querySelectorAll('[data-connect-peer]').forEach((button) => button.addEventListener('click', () => connectTo(button.dataset.connectPeer, button)));
    } catch (_) {}
  };
  refreshPeers();
  discoveryPollTimer = setInterval(refreshPeers, 3000);
}

function renderRemoteWelcome() {
  appRoot.innerHTML = `<main class="onboarding"><div class="setup-panel"><p class="eyebrow">LOCAL REVIEW ACCESS</p><h1>等待设备连接</h1>
    <p class="page-subtitle">请在创作者电脑的“设备连接”页面生成连接码：扫码可直接连接，或在下方输入 6 位连接码（需创作者确认）。</p>
    <form id="manual-code-form" style="margin-top:22px"><div class="field"><label>输入 6 位连接码</label><input class="input mono" name="code" placeholder="000000" maxlength="6" pattern="\\d{6}" inputmode="numeric" autocomplete="off"></div><button class="btn primary" style="width:100%;margin-top:12px">连接</button></form>
    <div class="callout" style="margin-top:18px">未连接或已取消授权的设备不能查看审核文件，也不能接收正式交付。</div></div></main>`;
  document.getElementById('manual-code-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const code = String(new FormData(event.target).get('code') || '').trim();
    if (!/^\d{6}$/.test(code)) return toast('请输入 6 位数字连接码', 'error');
    history.replaceState({}, '', `/?pair=${code}`);
    renderPair(code);
  });
}

function finishPairing(role, result) {
  localStorage.setItem(TOKEN_KEY, result.token); localStorage.setItem(DEVICE_KEY, JSON.stringify(result.device));
  history.replaceState({}, '', role === 'receiver' ? '/?receiver=1' : '/');
  toast('设备已连接');
  if (role === 'receiver') launchReceiver(); else launchReviewer();
}
function renderPairWaiting(role, claimId) {
  appRoot.innerHTML = `<main class="onboarding"><div class="setup-panel"><p class="eyebrow">PAIRING / CONFIRM</p><h1>等待创作者确认</h1>
    <p class="page-subtitle">手工输入的连接码需要创作者在电脑上确认后才能生效。请提醒对方在「设备连接」页面点击“允许”。</p>
    <div class="callout" style="margin-top:22px">保持本页打开，确认通过后会自动继续。</div><div id="pair-error" style="margin-top:16px"></div></div></main>`;
  const timer = setInterval(async () => {
    try {
      const status = await api(`/api/pair/claims/${encodeURIComponent(claimId)}`);
      if (status.status === 'approved') { clearInterval(timer); finishPairing(role, status); }
      else if (status.status !== 'pending') {
        clearInterval(timer);
        document.getElementById('pair-error').innerHTML = `<div class="callout danger">${status.status === 'rejected' ? '创作者拒绝了这次连接。' : '确认请求已过期，请让创作者重新生成连接码。'}</div>`;
      }
    } catch (_) {}
  }, 2500);
}
async function renderPair(code) {
  const secret = query.get('s') || '';
  try {
    const invite = await api(`/api/pair/${encodeURIComponent(code)}${secret ? `?s=${encodeURIComponent(secret)}` : ''}`);
    const receiverNeedsDesktop = invite.role === 'receiver' && !desktop;
    appRoot.innerHTML = `<main class="onboarding"><div class="setup-panel"><p class="eyebrow">PAIRING / ${invite.role === 'receiver' ? 'RECEIVER' : 'REVIEWER'}</p>
      <h1>${invite.role === 'receiver' ? '连接接收电脑' : '连接审核设备'}</h1>
      <p class="page-subtitle">连接码 <span class="mono">${esc(code)}</span>，有效期至 ${esc(dateTime(invite.expiresAt))}。</p>
      ${receiverNeedsDesktop ? `<div class="callout danger" style="margin-top:20px">正式接收需要使用“审阅坞”桌面程序打开。本浏览器不会获得接收文件权限。</div>` : ''}
      ${invite.requiresApproval ? `<div class="callout" style="margin-top:20px">当前是手工输入的连接码，提交后还需要创作者在电脑上确认一次。扫描二维码连接可跳过确认。</div>` : ''}
      <form id="pair-form" style="margin-top:24px"><div class="field"><label>给这台设备起个名字</label><input class="input" name="name" placeholder="例如：小林的手机 / 客户会议室电脑" maxlength="60" required autofocus></div>
      <button class="btn primary" style="width:100%;margin-top:16px" ${receiverNeedsDesktop ? 'disabled' : ''}>确认连接</button></form>
      <div id="pair-error" style="margin-top:16px"></div></div></main>`;
    document.getElementById('pair-form').addEventListener('submit', async (event) => {
      event.preventDefault(); const done = setLoading(event.submitter, '正在授权…');
      try {
        const result = await api(`/api/pair/${encodeURIComponent(code)}/claim`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: new FormData(event.target).get('name'), secret: secret || undefined, capabilities: { review: invite.role === 'reviewer', nativeFileReceiver: Boolean(desktop) } }) });
        if (result.pending) return renderPairWaiting(invite.role, result.claimId);
        finishPairing(invite.role, result);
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
    if (pollShouldSkip() || userIsInteracting()) return;
    try { await refreshCreator(false); } catch (_) {}
  }, 9000);
  connectEvents(() => refreshCreator(false), handleCreatorEvent);
  hookDesktopNavigate();
}
let mediaStatusCache = null;
let storageUsageCache = null;
async function refreshCreator(notify = false) {
  creatorState = await api('/api/creator/state');
  if (creatorTab === 'devices') {
    try { mediaStatusCache = await api('/api/media/status'); } catch (_) {}
    if (!storageUsageCache && creatorState.workspace) {
      try { storageUsageCache = await api('/api/storage/usage'); } catch (_) {}
    }
  }
  sse.lastRefreshAt = Date.now();
  if (userIsInteracting() && !notify) return;
  renderCreator(); if (notify) toast('状态已刷新');
}
function handleCreatorEvent(event) {
  if (event.type === 'snapshot.progress') return updateSnapshotProgress(event);
  if (event.type === 'media.install') {
    const line = document.getElementById('media-install-progress');
    if (line) line.textContent = event.phase === 'downloading' ? `下载中 ${event.percent ?? 0}%` : event.phase === 'installing' ? '正在校验并安装…' : event.phase === 'completed' ? '安装完成' : '';
    return event.phase !== 'completed';
  }
  if (event.type === 'media.progress' || event.type === 'media.updated') { mediaStatusCache = null; return false; }
  if (event.type === 'snapshot.completed') toast(`${event.label} 已生成并提交审核`);
  else if (event.type === 'snapshot.failed') toast(`版本生成失败：${event.message || '未知原因'}`, 'error');
  else if (event.type === 'snapshot.cancelled') toast('已取消本次版本生成');
  maybeNotify(event);
  return false;
}
// R12：桌面系统通知——仅创作者桌面端、开关开启且窗口不在前台时触发。
function maybeNotify(event) {
  if (!desktop?.notify || creatorState?.settings?.notificationsEnabled === false || document.hasFocus()) return;
  if (event.type === 'review.submitted' && event.versionStatus === 'approved') {
    desktop.notify({ title: '版本全部通过', body: `${event.deviceName || '审核设备'} 完成了最后一项审批`, route: { tab: 'review', versionId: event.versionId } });
  } else if (event.type === 'comment.created') {
    desktop.notify({ title: '收到新评论', body: `${event.deviceName || '审核设备'} 发表了新评论`, route: { tab: 'review', versionId: event.versionId } });
  } else if (event.type === 'delivery.completed') {
    desktop.notify({ title: '交付完成', body: '接收方已完成校验并保存文件', route: { tab: 'delivery' } });
  }
}
let navigateHooked = false;
function hookDesktopNavigate() {
  if (navigateHooked || !desktop?.onNavigate) return;
  navigateHooked = true;
  desktop.onNavigate((route) => {
    creatorTab = route?.tab || 'review';
    if (route?.versionId) activeVersionId = route.versionId;
    renderCreator();
  });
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
    <section class="card"><div class="card-head"><h2>最新反馈</h2><button class="btn ghost small" data-nav="review">查看全部</button></div><div class="card-body">${recent.length ? `<div class="list">${recent.map((comment) => { const version = versionFor(comment.versionId); const file = version?.files.find((item) => item.id === comment.fileId); return `<div class="list-row"><div class="list-main"><strong>${esc(comment.deviceName)} · ${esc(file?.displayName || '文件')}</strong><div class="list-meta">${esc(version?.label)} · ${dateTime(comment.createdAt)}${comment.timecode != null ? ` · ${formatTimecode(comment.timecode, comment.fps)}` : ''}</div><p style="margin:7px 0 0">${esc(comment.body)}</p></div></div>`; }).join('')}</div>` : empty('还没有反馈', '审核者的评论会及时出现在这里。', '评')}</div></section></div>`;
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

function snapshotPercent(job) {
  return job.progress?.totalBytes ? Math.min(100, Math.round((job.progress.doneBytes / job.progress.totalBytes) * 100)) : 0;
}
function snapshotLabelText(job) {
  const progress = job.progress || {};
  const position = Math.min((progress.fileIndex || 0) + 1, progress.fileCount || 1);
  return `${position}/${progress.fileCount || 1} · ${progress.currentFile || '准备中'} · ${snapshotPercent(job)}%`;
}
function updateSnapshotProgress(event) {
  const wrap = document.getElementById('snapshot-progress');
  if (!wrap || wrap.dataset.job !== event.jobId) return false;
  const bar = document.getElementById('snapshot-progress-bar');
  const label = document.getElementById('snapshot-progress-label');
  const fake = { progress: event };
  if (bar) bar.style.width = `${snapshotPercent(fake)}%`;
  if (label) label.textContent = snapshotLabelText(fake);
  return true;
}
function renderProject() {
  const active = projectFor(creatorState.settings.activeProjectId);
  const staged = creatorState.stagedFiles.filter((item) => item.projectId === active?.id);
  const reviewers = creatorState.devices.filter((item) => item.capabilities.review && !item.revokedAt);
  const versions = creatorState.versions.filter((item) => item.projectId === active?.id).sort((a, b) => b.number - a.number);
  const runningJob = (creatorState.snapshotJobs || []).find((item) => item.projectId === active?.id && item.status === 'running');
  const failedJob = (creatorState.snapshotJobs || []).find((item) => item.projectId === active?.id && item.status === 'failed');
  const content = `<section class="card"><div class="card-head"><h2>创建或选择项目</h2><div class="button-row"><button class="btn ghost small" id="import-archive">导入归档</button><button class="btn ghost small" id="import-project">选择已有文件夹</button></div></div><div class="card-body">
    <form id="project-form"><div class="form-grid"><div class="field"><label>日期</label><input class="input" name="date" type="date" value="${new Date().toISOString().slice(0, 10)}" required></div><div class="field"><label>品牌</label><input class="input" name="brand" placeholder="品牌名称" required></div><div class="field"><label>项目名称</label><input class="input" name="name" placeholder="例如：秋季发布会主片" required></div><button class="btn primary">创建项目</button></div><p class="help">保存位置预览：<span class="mono" id="project-path-preview">${esc(creatorState.workspace)}\日期_品牌_项目名称</span></p><div id="project-form-error" style="margin-top:12px"></div></form>
    ${creatorState.projects.length ? `<div class="field" style="margin-top:20px"><label>当前项目</label><select class="select" id="active-project">${creatorState.projects.map((project) => `<option value="${project.id}" ${project.id === active?.id ? 'selected' : ''}>${esc(project.name)} — ${esc(project.folder)}</option>`).join('')}</select>${active ? `<div class="button-row" style="margin-top:10px"><button class="btn ghost small" id="export-project">导出项目归档</button><button class="btn danger small" id="delete-project">删除项目…</button></div>` : ''}</div>` : ''}
    </div></section>
    ${active ? `<section class="card" style="margin-top:20px"><div class="card-head"><div><h2>本次待审内容</h2><p class="help">${esc(active.name)} · ${staged.length} 个文件</p></div><div class="button-row"><button class="btn secondary small" id="upload-files">上传文件</button><button class="btn primary small" id="choose-files">选择文件或文件夹</button></div></div>
      <input type="file" id="browser-files" multiple hidden><div class="card-body">${staged.length ? `<div class="list">${staged.map(fileRow).join('')}</div>` : empty('待审列表还是空的', '选择文件或整个文件夹；提交前会列出类型、大小和版本说明。', '件')}</div>
      ${staged.length || runningJob ? `<div class="card-foot">${runningJob ? `<div id="snapshot-progress" data-job="${runningJob.id}"><strong>正在生成 ${esc(runningJob.label)} 快照，服务保持可用</strong><div class="progress" style="margin-top:10px"><span id="snapshot-progress-bar" style="width:${snapshotPercent(runningJob)}%"></span></div><div class="help" id="snapshot-progress-label" style="margin-top:6px">${esc(snapshotLabelText(runningJob))}</div><div class="button-row" style="margin-top:10px"><button class="btn ghost small" id="cancel-snapshot" data-job-id="${runningJob.id}">取消本次生成</button></div></div>` : `${failedJob ? `<div class="callout danger" style="margin-bottom:14px">上次 ${esc(failedJob.label)} 生成失败：${esc(failedJob.error || '未知原因')}。半成品已清理，可直接重新提交。</div>` : ''}<div class="grid two"><div><span class="field-label">选择审核设备</span>${reviewers.length ? reviewers.map((device) => `<label class="check-row"><input type="checkbox" name="reviewer" value="${device.id}" ${device.online ? 'checked' : ''}><span class="list-main"><strong>${esc(device.name)}</strong><span class="list-meta">${device.online ? '在线' : '离线'} · 审核权限</span></span></label>`).join('') : `<div class="callout">尚无审核设备。请先到“设备连接”生成连接码。</div>`}</div><div class="field"><label>版本说明</label><textarea class="textarea" id="version-notes" placeholder="例如：已替换片尾字幕，请重点确认 00:32 后的内容"></textarea><button class="btn primary" id="submit-version" ${reviewers.length ? '' : 'disabled'}>生成 ${`V${String((versions[0]?.number || 0) + 1).padStart(2, '0')}`} 并提交审核</button></div></div>`}</div>` : ''}</section>
      ${versions.length ? `<section class="card" style="margin-top:20px"><div class="card-head"><h2>项目版本</h2></div><div class="card-body"><div class="version-strip">${versions.map((version) => { const open = creatorState.comments.filter((item) => item.versionId === version.id && !item.parentId && !item.resolvedAt).length; return `<button class="version-tab" data-nav="review"><b>${version.label}</b><small>${statusLabel(version.status)} · ${version.files.length} 文件${open ? ` · 未解决 ${open}` : ''}</small></button>`; }).join('')}</div></div></section>` : ''}` : ''}`;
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
  const content = versions.length ? `<div class="grid" style="grid-template-columns:260px minmax(0,1fr)"><section class="card"><div class="card-head"><h2>版本</h2></div><div class="card-body"><div class="version-strip" style="display:grid">${versions.map((version) => { const open = creatorState.comments.filter((item) => item.versionId === version.id && !item.parentId && !item.resolvedAt).length; return `<button class="version-tab ${selected?.id === version.id ? 'active' : ''}" data-version-view="${version.id}"><b>${version.label}</b><small>${statusLabel(version.status)} · ${dateTime(version.createdAt)}${open ? ` · 未解决 ${open}` : ''}</small></button>`; }).join('')}</div></div></section>${renderCreatorVersionDetail(selected)}</div>` : `<section class="card">${empty('还没有版本', '在“项目与提审”中选择文件并提交，V01 会出现在这里。', '版')}</section>`;
  return creatorShell(content, '反馈与版本', '评论、逐文件审核结果与历史版本都不会被新版覆盖。', 'REVIEWS & HISTORY');
}
function renderCreatorVersionDetail(version) {
  const project = projectFor(version.projectId);
  const comments = creatorState.comments.filter((item) => item.versionId === version.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const reviews = creatorState.reviews.filter((item) => item.versionId === version.id);
  return `<section class="card"><div class="card-head"><div><h2>${esc(version.label)} · ${esc(project?.name)}</h2><p class="help">创建于 ${fullDate(version.createdAt)} · ${version.files.length} 个不可变快照文件</p></div><div class="button-row" style="align-items:center"><a class="btn ghost small" href="/api/versions/${version.id}/report?format=html" download>报告 HTML</a><a class="btn ghost small" href="/api/versions/${version.id}/report?format=csv" download>CSV</a><span class="status ${statusClass(version.status)}">${statusLabel(version.status)}</span></div></div><div class="card-body">
    ${version.notes ? `<div class="callout" style="margin-bottom:18px"><strong>版本说明：</strong>${esc(version.notes)}</div>` : ''}
    <div class="list">${version.files.map((file) => { const fileReviews = reviews.filter((item) => item.fileId === file.id); const latest = fileReviews.at(-1); return `<div class="list-row"><div class="file-glyph">${esc(file.category.slice(0, 4))}</div><div class="list-main"><strong>${esc(file.relativePath)}</strong><div class="list-meta">${formatBytes(file.size)} · SHA-256 ${esc(file.sha256.slice(0, 12))}…</div></div>${latest ? `<span class="status ${latest.status === 'approved' ? 'approved' : 'changes'}">${latest.status === 'approved' ? '通过' : '需修改'} · ${esc(latest.deviceName)}</span>` : '<span class="status neutral">待审核</span>'}</div>`; }).join('')}</div>
    ${creatorVersionDiff(version)}
    ${creatorFeedbackBlock(version, comments)}
  </div></section>`;
}
// R10：创作者版本详情的文件级差异清单
function creatorVersionDiff(version) {
  const previous = previousVersionOf(version, creatorState.versions);
  if (!previous) return '';
  const prevByPath = new Map(previous.files.map((file) => [file.relativePath, file]));
  const currByPath = new Map(version.files.map((file) => [file.relativePath, file]));
  const added = version.files.filter((file) => !prevByPath.has(file.relativePath));
  const removed = previous.files.filter((file) => !currByPath.has(file.relativePath));
  const changed = version.files.filter((file) => { const prev = prevByPath.get(file.relativePath); return prev && prev.sha256 !== file.sha256; });
  const unchanged = version.files.length - added.length - changed.length;
  const rows = [
    ...changed.map((file) => { const prev = prevByPath.get(file.relativePath); return `<div class="list-row"><div class="file-glyph">改</div><div class="list-main"><strong>${esc(file.relativePath)}</strong><div class="list-meta">内容变化 · ${formatBytes(prev.size)} → ${formatBytes(file.size)}</div></div>${file.category === 'image' ? `<button class="btn secondary small" data-diff-compare="${file.id}" data-prev-version="${previous.id}" data-prev-file="${prev.id}" data-title="${esc(file.displayName)}">◨ 对比</button>` : '<span class="status pending">已修改</span>'}</div>`; }),
    ...added.map((file) => `<div class="list-row"><div class="file-glyph">增</div><div class="list-main"><strong>${esc(file.relativePath)}</strong><div class="list-meta">新增文件 · ${formatBytes(file.size)}</div></div><span class="status approved">新增</span></div>`),
    ...removed.map((file) => `<div class="list-row"><div class="file-glyph">删</div><div class="list-main"><strong>${esc(file.relativePath)}</strong><div class="list-meta">仅存在于 ${previous.label} · ${formatBytes(file.size)}</div></div><span class="status changes">已删除</span></div>`)
  ].join('');
  return `<h3 style="font:22px var(--serif);margin:26px 0 10px">与 ${esc(previous.label)} 的差异</h3><p class="help" style="margin:0 0 12px">新增 ${added.length} · 修改 ${changed.length} · 删除 ${removed.length} · 未变 ${unchanged}</p>${rows ? `<div class="list">${rows}</div>` : '<div class="callout">本版文件与上一版完全一致。</div>'}`;
}
function creatorFeedbackBlock(version, all) {
  const tops = all.filter((item) => !item.parentId);
  const unresolved = tops.filter((item) => !item.resolvedAt).length;
  const visible = creatorUnresolvedOnly ? tops.filter((item) => !item.resolvedAt) : tops;
  const card = (comment, isReply) => {
    const file = version.files.find((item) => item.id === comment.fileId);
    return `<div class="timeline-item ${comment.resolvedAt ? 'resolved' : ''}" ${isReply ? 'style="margin-left:26px"' : ''}><div class="timeline-time">${dateTime(comment.createdAt)}</div><div class="timeline-content"><strong>${esc(comment.deviceName)}${isReply ? '（回复）' : ` · ${esc(file?.displayName)}`}</strong>${comment.timecode != null ? `<span class="status ready" style="margin-left:8px">${formatTimecode(comment.timecode, comment.fps)}</span>` : ''}${comment.annotation ? `<button class="btn ghost small" style="margin-left:8px" data-creator-annotation="${comment.id}">◱ 查看标注</button>` : ''}${comment.resolvedAt ? `<span class="status approved" style="margin-left:8px">已解决</span>` : ''}<p>${esc(comment.body)}</p>${!isReply ? `<div class="button-row" style="gap:6px"><button class="btn ghost small" data-creator-reply="${comment.id}" data-file="${comment.fileId}">回复</button><button class="btn ghost small" data-creator-resolve="${comment.id}" data-resolved="${comment.resolvedAt ? '0' : '1'}">${comment.resolvedAt ? '重新打开' : '标记已解决'}</button></div>${creatorReplyTo === comment.id ? `<div class="reply-form"><textarea class="textarea" id="creator-reply-body" placeholder="以创作者身份回复…"></textarea><div class="button-row" style="margin-top:6px"><button class="btn primary small" data-creator-send-reply="${comment.id}" data-file="${comment.fileId}">发送回复</button><button class="btn ghost small" data-creator-cancel-reply>取消</button></div></div>` : ''}` : ''}</div></div>`;
  };
  const thread = visible.map((comment) => card(comment, false) + all.filter((item) => item.parentId === comment.id).sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((reply) => card(reply, true)).join('')).join('');
  return `<div style="display:flex;align-items:baseline;gap:14px;margin:26px 0 16px"><h3 style="font:22px var(--serif);margin:0">反馈记录${unresolved ? `（${unresolved} 条未解决）` : ''}</h3>${tops.length ? `<label class="check-row" style="border:0;padding:0"><input type="checkbox" id="creator-unresolved-filter" ${creatorUnresolvedOnly ? 'checked' : ''}>只看未解决</label>` : ''}</div>${thread || empty(creatorUnresolvedOnly && tops.length ? '没有未解决的评论' : '本版暂无评论', '审核结果和时间码评论会按文件记录。', '评')}`;
}
function showAnnotationModal(comment, version) {
  const file = version.files.find((item) => item.id === comment.fileId);
  if (!file) return;
  const modal = showModal(`<div class="modal-head"><h2>标注位置 · ${esc(file.displayName)}</h2><button class="modal-close" data-modal-close>×</button></div><div class="modal-body"><div class="annotate-wrap"><img id="creator-annotation-image" src="/api/versions/${version.id}/files/${file.id}/content" alt="${esc(file.displayName)}"><canvas id="creator-annotation-canvas"></canvas></div><p class="help" style="margin-top:10px">${esc(comment.deviceName)}：${esc(comment.body)}</p></div>`);
  const image = modal.querySelector('#creator-annotation-image');
  const canvas = modal.querySelector('#creator-annotation-canvas');
  const paint = () => {
    if (!image.clientWidth) return;
    canvas.width = image.clientWidth;
    canvas.height = image.clientHeight;
    drawAnnotationShape(canvas, comment.annotation);
  };
  if (image.complete && image.clientWidth) paint(); else image.addEventListener('load', paint, { once: true });
}

function renderDevices() {
  const devices = creatorState.devices.filter((item) => !item.revokedAt);
  const lanUrls = creatorState.urls.filter((url) => !url.includes('127.0.0.1'));
  let servicePort = '41733';
  try { servicePort = new URL(creatorState.urls[0]).port || servicePort; } catch (_) {}
  const content = `<div class="grid two"><section class="card"><div class="card-head"><h2>连接新设备</h2></div><div class="card-body"><p class="muted" style="line-height:1.7;margin-top:0">生成 15 分钟有效的连接码。审核设备可用手机或电脑浏览器；正式接收电脑必须使用桌面程序。</p><div class="button-row"><button class="btn primary" data-invite-role="reviewer">连接审核设备</button><button class="btn secondary" data-invite-role="receiver">连接接收电脑</button></div></div></section><section class="card"><div class="card-head"><h2>连接地址</h2></div><div class="card-body"><p class="help">其他设备必须与创作者电脑处于同一局域网。</p>${creatorState.urls.filter((url) => !url.includes('127.0.0.1')).map((url) => `<div class="path-box" style="margin-top:8px">${esc(url)}</div>`).join('') || '<div class="callout danger">未检测到局域网地址，请检查 Wi-Fi 或网线连接。</div>'}</div></section></div>
    <section class="card" style="margin-top:20px"><div class="card-head"><h2>已授权设备</h2><span class="status neutral">${devices.length} 台</span></div><div class="card-body">${devices.length ? `<div class="grid three">${devices.map((device) => `<article class="device-card"><div class="device-top"><div class="device-icon">${device.role === 'receiver' ? '▣' : '◉'}</div><div class="list-main"><h3>${esc(device.name)}</h3><div class="list-meta">${device.role === 'receiver' ? '正式接收' : '审核'} · ${dateTime(device.lastSeenAt)}</div></div><span class="status ${device.online ? 'online' : 'offline'}">${device.online ? '在线' : '离线'}</span></div><div class="device-actions"><div class="button-row"><button class="btn secondary small" data-reinvite-role="${device.role}">重新连接</button><button class="btn danger small" data-revoke-device="${device.id}">取消授权</button></div></div></article>`).join('')}</div>` : empty('还没有连接设备', '选择上方设备用途，页面会完整引导连接。', '机')}</div></section>
    ${creatorState.pendingClaims?.length ? `<section class="card" style="margin-top:20px"><div class="card-head"><h2>待确认的连接请求</h2><span class="status pending">${creatorState.pendingClaims.length} 条</span></div><div class="card-body"><p class="help">这些设备使用手工输入的连接码，需要你确认后才能接入。</p><div class="list">${creatorState.pendingClaims.map((claim) => `<div class="list-row"><div class="file-glyph">${claim.role === 'receiver' ? '▣' : '◉'}</div><div class="list-main"><strong>${esc(claim.name)}</strong><div class="list-meta">${claim.role === 'receiver' ? '请求接收权限' : '请求审核权限'} · 连接码 ${esc(claim.code)} · ${dateTime(claim.requestedAt)}</div></div><div class="button-row"><button class="btn primary small" data-claim-approve="${claim.id}">允许</button><button class="btn danger small" data-claim-reject="${claim.id}">拒绝</button></div></div>`).join('')}</div></div></section>` : ''}
    <section class="card" style="margin-top:20px"><div class="card-head"><h2>安全</h2></div><div class="card-body"><div class="grid two"><div class="field"><label>新设备授权有效期</label><select class="select" id="device-ttl"><option value="" ${!creatorState.settings.deviceTokenTtlDays ? 'selected' : ''}>长期有效（默认）</option><option value="7" ${creatorState.settings.deviceTokenTtlDays === 7 ? 'selected' : ''}>7 天</option><option value="30" ${creatorState.settings.deviceTokenTtlDays === 30 ? 'selected' : ''}>30 天</option><option value="90" ${creatorState.settings.deviceTokenTtlDays === 90 ? 'selected' : ''}>90 天</option></select><p class="help" style="margin-top:8px">只影响之后新连接的设备，到期后需重新扫码。</p></div><div class="field"><label>紧急处置</label><button class="btn danger" id="revoke-all-devices" style="width:100%">撤销全部设备授权</button><p class="help" style="margin-top:8px">所有已连接设备立即登出，需重新邀请。</p></div><div class="field"><label>桌面通知</label><label class="check-row"><input type="checkbox" id="notify-toggle" ${creatorState.settings.notificationsEnabled === false ? '' : 'checked'}><span class="list-main"><strong>版本通过、新评论、交付完成时提醒</strong><span class="list-meta">窗口最小化或后台时弹出系统通知</span></span></label></div></div>${creatorState.securityEvents?.length ? `<div style="margin-top:16px"><label style="font-size:12px;color:var(--muted,#8a8578)">最近安全事件</label>${creatorState.securityEvents.slice(0, 5).map((event) => `<div class="callout ${event.type === 'devices_revoked' ? '' : 'danger'}" style="margin-top:8px">${esc(event.message)}<span class="muted" style="float:right">${dateTime(event.createdAt)}</span></div>`).join('')}</div>` : ''}</div></section>
    <section class="card" style="margin-top:20px"><div class="card-head"><h2>存储占用</h2><button class="btn ghost small" id="refresh-storage">重新统计</button></div><div class="card-body">${storageUsageCache ? (() => { const usage = storageUsageCache; const rows = [['工作文件（项目文件夹）', usage.workFiles], ['版本快照（内容寻址对象库）', usage.snapshots], ['预览代理与缩略图', usage.derived], ['交付包', usage.deliveries], ['状态与其他', usage.stateAndOther]]; const total = Math.max(1, usage.workspaceTotal); return `<p class="help" style="margin-top:0">工作区总占用 <strong>${formatBytes(usage.workspaceTotal)}</strong>。相同内容的文件跨版本只保存一份。</p>${rows.map(([label, bytes]) => `<div style="margin-top:10px"><div style="display:flex;justify-content:space-between;font-size:13px"><span>${label}</span><span class="mono">${formatBytes(bytes || 0)}</span></div><div class="progress" style="margin-top:4px"><span style="width:${Math.min(100, Math.round(((bytes || 0) / total) * 100))}%"></span></div></div>`).join('')}`; })() : '<p class="help" style="margin-top:0">正在统计磁盘占用…</p>'}</div></section>
    <section class="card" style="margin-top:20px"><div class="card-head"><h2>媒体组件</h2><span class="status ${mediaStatusCache?.available ? 'online' : 'neutral'}">${mediaStatusCache ? (mediaStatusCache.available ? '已启用' : '未安装') : '检测中…'}</span></div><div class="card-body">${mediaStatusCache?.available ? `<p class="help">已检测到 ffmpeg（${mediaStatusCache.source === 'component' ? '独立组件' : mediaStatusCache.source === 'system' ? '系统安装' : '自定义路径'}）。HEVC/MOV 等格式会自动生成 H.264 预览代理，图片与视频生成缩略图；<strong>正式交付始终使用原始文件，与代理无关。</strong></p>${mediaStatusCache.queue?.length ? `<div class="list" style="margin-top:12px">${mediaStatusCache.queue.map((job) => `<div class="list-row"><div class="file-glyph">${job.kind === 'proxy' ? '转' : '缩'}</div><div class="list-main"><strong>${esc(job.label)}</strong><div class="list-meta">${job.kind === 'proxy' ? '预览代理' : '缩略图'} · ${job.status === 'running' ? `处理中 ${job.progress || 0}%` : '排队中'}</div></div></div>`).join('')}</div>` : '<p class="help" style="margin-top:8px">当前没有转码任务。</p>'}` : `<p class="help">可选组件未安装：HEVC/ProRes/MOV 视频与 HEIC 图片可能无法在部分浏览器预览；<strong>其余格式完全不受影响。</strong></p>${mediaStatusCache?.manifestConfigured ? `<button class="btn primary" id="install-media" style="margin-top:10px">下载并安装组件（自动校验 SHA-256）</button>` : `<div class="callout" style="margin-top:10px">组件下载地址未配置。可手动将 ffmpeg 可执行文件放入以下目录后重启应用：<div class="path-box" style="margin-top:8px">${esc(mediaStatusCache?.componentDir || '')}</div></div>`}<div class="help" id="media-install-progress" style="margin-top:8px"></div>`}</div></section>
    <section class="card" style="margin-top:20px"><div class="card-head"><h2>连接诊断</h2><span class="status neutral">端口 ${esc(servicePort)}</span></div><div class="card-body"><p class="help">设备打不开连接页面时，把下面的自检链接发给对方，用浏览器打开：能看到 ok 字样即网络可达。</p>${lanUrls.map((url) => `<div class="path-box" style="margin-top:8px">${esc(url)}/api/ping</div>`).join('') || '<div class="callout danger">未检测到局域网地址，请检查 Wi-Fi 或网线连接。</div>'}<div class="grid two" style="margin-top:16px"><div class="callout"><strong>自检链接打不开，且确认两台设备连着同一个 Wi-Fi</strong><br>多为本机防火墙拦截：打开「Windows 安全中心 → 防火墙和网络保护 → 允许应用通过防火墙」，为「审阅坞」勾选专用网络；公司网络请联系管理员放行端口 ${esc(servicePort)}。</div><div class="callout"><strong>不确定是否在同一网络</strong><br>让手机关闭移动数据，连接与电脑相同名称的 Wi-Fi 后重试；若路由器开启「访客网络 / AP 隔离」，同名 Wi-Fi 也会互相隔离，需关闭后再连。</div></div>${servicePort !== '41733' ? `<div class="callout" style="margin-top:16px">默认端口 41733 正被其他软件占用，本次已自动改用 ${esc(servicePort)}；二维码与连接地址已同步更新，无需手动处理。</div>` : ''}<label class="check-row" style="margin-top:16px"><input type="checkbox" id="discovery-toggle" ${creatorState.settings.discoveryEnabled === false ? '' : 'checked'}><span class="list-main"><strong>局域网自动发现广播</strong><span class="list-meta">接收电脑可在同网段自动发现本机；关闭后仍可手输地址连接</span></span></label></div></section>`;
  return creatorShell(content, '设备连接', '管理用途、权限和在线状态；取消授权会立即阻止继续访问。', 'DEVICES & ACCESS');
}

function renderDelivery() {
  const approved = creatorState.versions.filter((item) => item.status === 'approved').sort((a, b) => b.approvedAt.localeCompare(a.approvedAt));
  const receivers = creatorState.devices.filter((item) => item.capabilities.receiveFiles && !item.revokedAt);
  const deliveries = [...creatorState.deliveries].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const content = `<section class="card"><div class="card-head"><h2>发起正式交付</h2></div><div class="card-body">${approved.length ? `<div class="grid two"><div class="field"><label>已批准的准确版本</label><select class="select" id="delivery-version">${approved.map((version) => `<option value="${version.id}">${esc(projectFor(version.projectId)?.name)} · ${version.label} · ${version.files.length} 文件</option>`).join('')}</select></div><div class="field"><label>在线接收电脑</label><select class="select" id="delivery-receiver">${receivers.map((device) => `<option value="${device.id}" ${device.online ? '' : 'disabled'}>${esc(device.name)} · ${device.online ? '在线' : '离线'}</option>`).join('')}</select></div></div><div class="callout" style="margin-top:18px">发起前会逐一校验批准快照的 SHA-256；工作文件后续变化不会进入交付。</div><button class="btn primary" id="prepare-delivery" style="margin-top:16px" ${receivers.some((item) => item.online) ? '' : 'disabled'}>核对并正式交付</button>` : empty('没有可交付版本', '只有所有文件审核通过的具体版本才能出现在这里。', '交')}</div></section>
    <section class="card" style="margin-top:20px"><div class="card-head"><h2>交付记录</h2><div class="field" style="margin:0"><select class="select" id="delivery-retention">${[['7', '归档保留 7 天'], ['30', '归档保留 30 天'], ['90', '归档保留 90 天'], ['0', '归档永久保留']].map(([value, label]) => `<option value="${value}" ${(creatorState.settings.deliveryRetentionDays ?? 30) === Number(value) ? 'selected' : ''}>${label}</option>`).join('')}</select></div></div><div class="card-body">${deliveries.length ? `<div class="list">${deliveries.map((delivery) => { const retentionDays = creatorState.settings.deliveryRetentionDays ?? 30; const retention = delivery.archiveCleanedAt ? ' · 归档包已按策略清理（记录与校验值保留）' : delivery.status === 'completed' && retentionDays > 0 && delivery.completedAt ? ` · 归档包保留至 ${fullDate(new Date(new Date(delivery.completedAt).getTime() + retentionDays * 86400000).toISOString())}` : ''; return `<div class="list-row"><div class="file-glyph">${esc(delivery.versionLabel)}</div><div class="list-main"><strong>${esc(projectFor(delivery.projectId)?.name)} → ${esc(delivery.receiverName)}</strong><div class="list-meta">${dateTime(delivery.createdAt)}${delivery.savedPath ? ` · ${esc(delivery.savedPath)}` : ''}${delivery.error ? ` · ${esc(delivery.error)}` : ''}${retention}</div></div><span class="status ${statusClass(delivery.status)}">${statusLabel(delivery.status)}</span></div>`; }).join('')}</div>` : empty('尚无正式交付', '审核文件不会在提审阶段提前进入接收目录。', '录')}</div></section>`;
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
  document.querySelectorAll('[data-claim-approve]').forEach((button) => button.addEventListener('click', async () => {
    const done = setLoading(button, '授权中…');
    try { await api(`/api/pair/claims/${button.dataset.claimApprove}/approve`, { method: 'POST' }); toast('已允许连接'); await refreshCreator(); } catch (error) { toast(error.message, 'error'); done(); }
  }));
  document.querySelectorAll('[data-claim-reject]').forEach((button) => button.addEventListener('click', async () => {
    try { await api(`/api/pair/claims/${button.dataset.claimReject}/reject`, { method: 'POST' }); toast('已拒绝连接'); await refreshCreator(); } catch (error) { toast(error.message, 'error'); }
  }));
  document.getElementById('device-ttl')?.addEventListener('change', async (event) => {
    try { await api('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceTokenTtlDays: event.target.value ? Number(event.target.value) : null }) }); toast('已更新新设备授权有效期'); } catch (error) { toast(error.message, 'error'); }
  });
  document.getElementById('revoke-all-devices')?.addEventListener('click', () => {
    const modal = showModal(`<div class="card-head"><h2>撤销全部设备授权？</h2></div><div class="card-body"><p class="help">所有审核设备与接收电脑将立即登出，进行中的预览与下载会中断，需重新扫码连接。</p><div class="button-row" style="margin-top:16px"><button class="btn danger" id="confirm-revoke-all">确认全部撤销</button><button class="btn ghost" data-modal-close>取消</button></div></div>`);
    modal.querySelector('#confirm-revoke-all').addEventListener('click', async () => {
      try { const result = await api('/api/devices/revoke-all', { method: 'POST' }); closeModal(); toast(`已撤销 ${result.revoked} 台设备`); await refreshCreator(); } catch (error) { toast(error.message, 'error'); }
    });
  });
  document.querySelectorAll('[data-creator-resolve]').forEach((button) => button.addEventListener('click', async () => {
    try { await api(`/api/comments/${button.dataset.creatorResolve}/resolution`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ resolved: button.dataset.resolved === '1' }) }); await refreshCreator(); } catch (error) { toast(error.message, 'error'); }
  }));
  document.querySelectorAll('[data-creator-reply]').forEach((button) => button.addEventListener('click', () => { creatorReplyTo = creatorReplyTo === button.dataset.creatorReply ? null : button.dataset.creatorReply; renderCreator(); document.getElementById('creator-reply-body')?.focus(); }));
  document.querySelector('[data-creator-cancel-reply]')?.addEventListener('click', () => { creatorReplyTo = null; renderCreator(); });
  document.querySelectorAll('[data-creator-send-reply]').forEach((button) => button.addEventListener('click', async () => {
    const body = document.getElementById('creator-reply-body')?.value.trim();
    if (!body) return toast('请输入回复内容', 'error');
    const done = setLoading(button, '发送中…');
    const version = versionFor(activeVersionId);
    try {
      await api(`/api/versions/${version.id}/comments`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fileId: button.dataset.file, body, parentId: button.dataset.creatorSendReply }) });
      creatorReplyTo = null;
      await refreshCreator(); toast('回复已发送');
    } catch (error) { done(); toast(error.message, 'error'); }
  }));
  document.querySelectorAll('[data-creator-annotation]').forEach((button) => button.addEventListener('click', () => {
    const comment = creatorState.comments.find((item) => item.id === button.dataset.creatorAnnotation);
    const version = comment && versionFor(comment.versionId);
    if (comment && version) showAnnotationModal(comment, version);
  }));
  document.querySelectorAll('[data-diff-compare]').forEach((button) => button.addEventListener('click', () => {
    const version = versionFor(activeVersionId);
    const previousVersion = versionFor(button.dataset.prevVersion);
    if (!version || !previousVersion) return;
    showCompareModal({
      title: button.dataset.title || '图片对比', oldLabel: previousVersion.label, newLabel: version.label,
      oldUrl: `/api/versions/${previousVersion.id}/files/${button.dataset.prevFile}/content`,
      newUrl: `/api/versions/${version.id}/files/${button.dataset.diffCompare}/content`
    });
  }));
  document.getElementById('creator-unresolved-filter')?.addEventListener('change', (event) => { creatorUnresolvedOnly = event.target.checked; renderCreator(); });
  document.getElementById('cancel-snapshot')?.addEventListener('click', async (event) => {
    const done = setLoading(event.currentTarget, '正在取消…');
    try { await api(`/api/versions/jobs/${event.currentTarget.dataset.jobId}/cancel`, { method: 'POST' }); } catch (error) { toast(error.message, 'error'); done(); }
  });
  document.getElementById('refresh-storage')?.addEventListener('click', async () => { storageUsageCache = null; await refreshCreator(); });
  document.getElementById('export-project')?.addEventListener('click', async (event) => {
    const active = projectFor(creatorState.settings.activeProjectId);
    if (!active) return;
    if (!desktop?.chooseArchiveSavePath) return toast('导出归档请在桌面程序中操作', 'error');
    const target = await desktop.chooseArchiveSavePath(`${active.name}-审阅坞归档.zip`);
    if (!target) return;
    const done = setLoading(event.target, '正在导出…');
    try {
      const result = await api(`/api/projects/${active.id}/export`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: target }) });
      done(); toast(`归档已导出（${formatBytes(result.size)}）`);
      desktop.revealPath?.(result.path);
    } catch (error) { done(); toast(error.message, 'error'); }
  });
  document.getElementById('import-archive')?.addEventListener('click', async (event) => {
    if (!desktop?.chooseArchiveFile) return toast('导入归档请在桌面程序中操作', 'error');
    const source = await desktop.chooseArchiveFile();
    if (!source) return;
    const done = setLoading(event.target, '正在导入…');
    try {
      const result = await api('/api/projects/import-archive', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: source }) });
      done(); toast(`已还原项目「${result.project.name}」（${result.versions} 个版本）`);
      storageUsageCache = null;
      await refreshCreator();
    } catch (error) { done(); toast(error.message, 'error'); }
  });
  document.getElementById('delete-project')?.addEventListener('click', async () => {
    const active = projectFor(creatorState.settings.activeProjectId);
    if (!active) return;
    let preview = null;
    try { preview = await api(`/api/projects/${active.id}/usage`); } catch (_) {}
    const modal = showModal(`<div class="card-head"><h2>删除项目「${esc(active.name)}」？</h2></div><div class="card-body"><p class="help">将删除该项目的全部版本快照、评论、审批与交付记录${preview ? `，预计释放 <strong>${formatBytes(preview.exclusiveBytes)}</strong>（${preview.versionCount} 个版本、${preview.commentCount} 条评论）` : ''}。</p><div class="callout" style="margin-top:12px">项目工作文件夹中的原始文件<strong>不会被删除</strong>。此操作不可撤销，建议先导出归档。</div><div class="button-row" style="margin-top:16px"><button class="btn danger" id="confirm-delete-project">确认删除</button><button class="btn ghost" data-modal-close>取消</button></div></div>`);
    modal.querySelector('#confirm-delete-project').addEventListener('click', async () => {
      try {
        const result = await api(`/api/projects/${active.id}`, { method: 'DELETE' });
        closeModal(); toast(`项目已删除，释放 ${formatBytes(result.freedBytes)}`);
        storageUsageCache = null;
        await refreshCreator();
      } catch (error) { toast(error.message, 'error'); }
    });
  });
  document.getElementById('install-media')?.addEventListener('click', async (event) => {
    const done = setLoading(event.currentTarget, '正在下载…');
    try { await api('/api/media/install', { method: 'POST' }); toast('媒体组件安装完成'); mediaStatusCache = null; await refreshCreator(); } catch (error) { toast(error.message, 'error'); done(); }
  });
  document.getElementById('notify-toggle')?.addEventListener('change', async (event) => {
    try { await api('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ notificationsEnabled: event.target.checked }) }); toast(event.target.checked ? '已开启桌面通知' : '已关闭全部通知'); } catch (error) { toast(error.message, 'error'); }
  });
  document.getElementById('discovery-toggle')?.addEventListener('change', async (event) => {
    try { await api('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ discoveryEnabled: event.target.checked }) }); toast(event.target.checked ? '已开启自动发现广播' : '已关闭广播，本机将不再被自动发现'); } catch (error) { toast(error.message, 'error'); }
  });
  document.getElementById('delivery-retention')?.addEventListener('change', async (event) => {
    try { await api('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deliveryRetentionDays: Number(event.target.value) }) }); toast('已更新归档保留策略'); await refreshCreator(); } catch (error) { toast(error.message, 'error'); }
  });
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
  const done = setLoading(event.currentTarget, '正在启动快照…');
  try {
    const job = await api('/api/versions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId: creatorState.settings.activeProjectId, deviceIds, notes: document.getElementById('version-notes').value }) });
    toast(`${job.label} 开始生成，进度见下方`);
    await refreshCreator();
  } catch (error) { toast(error.message, 'error'); done(); }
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

let reviewerKeyboardHooked = false;
async function launchReviewer() {
  clearInterval(refreshTimer); await refreshReviewer();
  refreshTimer = setInterval(() => { if (!pollShouldSkip() && !userIsInteracting()) refreshReviewer(true).catch(handleAuthError); }, 6000);
  connectEvents(() => refreshReviewer(true).catch(handleAuthError));
  if (!reviewerKeyboardHooked) {
    reviewerKeyboardHooked = true;
    document.addEventListener('keydown', (event) => {
      if (!reviewerState || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
      if (activeReviewFile()?.category !== 'video') return;
      event.preventDefault();
      frameStep(event.key === 'ArrowRight' ? 1 : -1);
    });
  }
}
async function refreshReviewer(silent = false) {
  reviewerState = await api('/api/review/tasks', { headers: authHeaders() });
  sse.lastRefreshAt = Date.now();
  // R12：待处理任务数量作为页面标题角标
  const pendingCount = reviewerState.versions.filter((version) => version.files.some((file) => !version.reviews.some((review) => review.fileId === file.id && review.deviceId === reviewerState.device.id))).length;
  document.title = pendingCount ? `(${pendingCount}) 审阅坞` : '审阅坞';
  // 拉取期间用户开始了播放或输入：数据已更新，渲染推迟到下一次触发
  if (userIsInteracting()) return;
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
  appRoot.innerHTML = `<div class="review-shell"><aside class="review-side"><div class="review-brand"><b>审阅坞</b><span class="status online">${esc(reviewerState.device.name)}</span></div><div class="review-tasks">${versions.map((item) => { const open = item.comments.filter((comment) => !comment.parentId && !comment.resolvedAt).length; return `<button class="review-task ${item.id === version?.id ? 'active' : ''}" data-review-version="${item.id}"><b>${esc(item.project?.name)} · ${item.label}</b><span>${statusLabel(item.status)} · ${item.files.length} 个文件${open ? ` · 未解决 ${open}` : ''}</span></button>`; }).join('') || `<div class="callout">目前没有分配给你的审核任务。</div>`}</div></aside><main class="review-main">${version ? renderReviewTask(version, file) : empty('等待审核任务', '创作者提交并选择这台设备后，任务会自动出现。', '审')}</main></div>`;
  wireReviewer();
  if (version && file) setupAnnotationCanvas(version, file);
  if (version) ensureVersionTickets(version);
}
function reviewerCommentThread(version, file) {
  const fileComments = version.comments.filter((item) => item.fileId === file.id);
  const tops = fileComments.filter((item) => !item.parentId).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const unresolved = tops.filter((item) => !item.resolvedAt).length;
  const visible = unresolvedOnly ? tops.filter((item) => !item.resolvedAt) : tops;
  const card = (comment, isReply) => `<div class="comment ${comment.resolvedAt ? 'resolved' : ''}${isReply ? ' comment-reply' : ''}"><div class="comment-head"><span>${esc(comment.deviceName)}${comment.resolvedAt ? ' · 已解决' : ''}</span><span>${dateTime(comment.createdAt)}</span></div>${comment.timecode != null ? `<button class="timecode" data-seek="${comment.timecode}" ${comment.fps ? 'data-own-fps="1"' : ''}>▶ ${formatTimecode(comment.timecode, comment.fps || fpsByFile.get(file.id))}</button>` : ''}${comment.annotation ? `<button class="timecode" data-show-annotation="${comment.id}">◱ 查看标注</button>` : ''}<p>${esc(comment.body)}</p>${!isReply ? `<div class="button-row" style="margin-top:7px;gap:6px"><button class="btn ghost small" data-reply-to="${comment.id}">回复</button>${comment.deviceId === reviewerState.device.id ? `<button class="btn ghost small" data-resolve-comment="${comment.id}" data-resolved="${comment.resolvedAt ? '0' : '1'}">${comment.resolvedAt ? '重新打开' : '标记已解决'}</button>` : ''}</div>${replyTo === comment.id ? `<div class="reply-form"><textarea class="textarea" id="reply-body" placeholder="回复 ${esc(comment.deviceName)}…"></textarea><div class="button-row" style="margin-top:6px"><button class="btn primary small" data-send-reply="${comment.id}">发送回复</button><button class="btn ghost small" data-cancel-reply>取消</button></div></div>` : ''}` : ''}</div>`;
  const markup = visible.map((comment) => card(comment, false) + fileComments.filter((item) => item.parentId === comment.id).sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((reply) => card(reply, true)).join('')).join('');
  return { markup: markup || `<p style="color:#8e8d85;font-size:13px">${unresolvedOnly && tops.length ? '没有未解决的评论。' : '这个文件还没有评论。'}</p>`, unresolved, total: tops.length };
}
function renderReviewTask(version, file) {
  const thread = reviewerCommentThread(version, file);
  const ownReview = version.reviews.find((item) => item.fileId === file.id && item.deviceId === reviewerState.device.id);
  return `<header class="review-top"><div><p class="eyebrow">${esc(version.label)} / ${esc(version.project?.brand || '项目审核')}</p><h1>${esc(version.project?.name)} · ${esc(file.displayName)}</h1><p>${formatBytes(file.size)} · ${esc(file.category)}${version.notes ? ` · ${esc(version.notes)}` : ''}</p></div><span class="status ${statusClass(version.status)}">${statusLabel(version.status)}</span></header>
    <div class="review-layout"><section class="preview-panel"><div class="file-tabs">${version.files.map((item) => { const itemTicket = ticketCache.get(`${version.id}/${item.id}`); return `<button class="file-tab ${item.id === file.id ? 'active' : ''}" data-review-file="${item.id}">${item.thumbPath && itemTicket ? `<img class="tab-thumb" src="/api/versions/${version.id}/files/${item.id}/thumb?ticket=${encodeURIComponent(itemTicket)}" alt="" onerror="this.remove()">` : ''}${esc(item.displayName)}</button>`; }).join('')}</div>${file.category === 'image' ? `<div class="annotate-bar"><button class="btn ghost small ${annotateMode === 'rect' ? 'active' : ''}" data-annotate-mode="rect">◻ 框选</button><button class="btn ghost small ${annotateMode === 'path' ? 'active' : ''}" data-annotate-mode="path">✎ 画笔</button>${pendingAnnotation ? `<button class="btn ghost small" data-annotate-clear>清除标注</button><span class="help">发送评论时将附带此标注</span>` : `<span class="help">${annotateMode ? '在图片上拖动完成标注' : '选择工具后可在图片上标注位置'}</span>`}${compareTargetFor(version, file) ? `<button class="btn ghost small" data-compare-image>◨ 对比上一版</button>` : ''}</div>` : ''}${file.category === 'video' ? `<div class="annotate-bar"><button class="btn ghost small" data-frame-step="-1">⏮ 上一帧</button><button class="btn ghost small" data-frame-step="1">下一帧 ⏭</button><select class="select rate-select" id="playback-rate">${[0.5, 0.75, 1, 1.25, 1.5, 2].map((rate) => `<option value="${rate}" ${rate === playbackRateChoice ? 'selected' : ''}>${rate}×</option>`).join('')}</select><input class="input timecode-input" id="timecode-jump" placeholder="如 1:23 或 0:01:23:12" autocomplete="off"><button class="btn ghost small" data-timecode-go>跳转</button><span class="help" id="fps-label">${fpsByFile.get(file.id) ? `${fpsByFile.get(file.id)} fps` : '播放后自动检测 fps'}</span></div>` : ''}<div class="preview-stage">${previewMarkup(version, file)}</div></section>
    <aside class="feedback-panel"><section class="feedback-section"><h3>对这个文件留言</h3><textarea class="textarea" id="comment-body" placeholder="请具体说明需要调整的位置或确认结果"></textarea>${['video', 'audio'].includes(file.category) ? `<label class="check-row" style="border:0;color:#c9c7bf"><input type="checkbox" id="include-timecode" checked>带上当前播放时间 <span id="current-time" class="mono">00:00</span></label>` : ''}<button class="btn primary" id="send-comment" style="width:100%;margin-top:9px">发送评论</button></section>
      <section class="feedback-section"><h3>评论${thread.unresolved ? `（${thread.unresolved} 条未解决）` : ''}</h3>${thread.total ? `<label class="check-row" style="border:0;color:#c9c7bf;padding:2px 0 8px"><input type="checkbox" id="unresolved-filter" ${unresolvedOnly ? 'checked' : ''}>只看未解决</label>` : ''}<div id="comments-list">${thread.markup}</div></section>
      <section class="feedback-section"><h3>审核结论</h3>${ownReview ? `<p class="help" style="color:#aaa99f">你当前标记为：${ownReview.status === 'approved' ? '审核通过' : '需要修改'}，可重新选择覆盖本人的结论。</p>` : ''}<div class="review-choice"><button class="btn danger" data-review-status="needs_changes">需要修改</button><button class="btn success" data-review-status="approved">审核通过</button></div></section></aside></div>`;
}
const ticketCache = new Map();
const ticketRetried = new Set();
// R14：整版文件票据一次取齐，供缩略图列表与预览直用
const batchTicketVersions = new Set();
async function ensureVersionTickets(version) {
  if (!version || batchTicketVersions.has(version.id)) return;
  batchTicketVersions.add(version.id);
  try {
    const result = await api('/api/tickets/batch', { method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ versionId: version.id, fileIds: version.files.map((item) => item.id) }) });
    for (const [fileId, ticket] of Object.entries(result.tickets || {})) {
      if (!ticketCache.has(`${version.id}/${fileId}`)) ticketCache.set(`${version.id}/${fileId}`, ticket);
    }
    if (activeVersionId === version.id && !userIsInteracting()) renderReviewer();
  } catch (_) {
    batchTicketVersions.delete(version.id);
  }
}
function proxyNotice(file) {
  if (file.proxy) return `<div class="proxy-badge">预览代理 · 正式交付仍是原始文件</div>`;
  if (file.proxyStatus === 'pending') return `<div class="proxy-badge pending">正在生成预览代理…此格式在部分浏览器可能暂时无法直接播放</div>`;
  if (file.proxyStatus === 'failed') return `<div class="proxy-badge failed">预览代理生成失败，当前提供原始文件</div>`;
  return '';
}
async function fetchPreviewTicket(version, file) {
  const key = `${version.id}/${file.id}`;
  const result = await api('/api/tickets', { method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ versionId: version.id, fileId: file.id }) });
  ticketCache.set(key, result.ticket);
  return result.ticket;
}
function invalidatePreviewTicket(version, file) {
  const key = `${version.id}/${file.id}`;
  ticketCache.delete(key);
  if (ticketRetried.has(key)) return false;
  ticketRetried.add(key);
  setTimeout(() => ticketRetried.delete(key), 30000);
  return true;
}
// R8/R13：标注与评论工作流的界面状态
let pendingAnnotation = null;
let annotateMode = null;
let shownAnnotationId = null;
let replyTo = null;
let unresolvedOnly = false;
let creatorUnresolvedOnly = false;
let creatorReplyTo = null;
function resetAnnotationState() { pendingAnnotation = null; annotateMode = null; shownAnnotationId = null; replyTo = null; }
function drawAnnotationShape(canvas, annotation, color = '#ef5b32') {
  const ctx = canvas.getContext('2d');
  ctx.lineWidth = Math.max(2, canvas.width / 260);
  ctx.strokeStyle = color;
  ctx.fillStyle = `${color}22`;
  if (annotation.type === 'rect') {
    const x = annotation.x * canvas.width; const y = annotation.y * canvas.height;
    const w = annotation.w * canvas.width; const h = annotation.h * canvas.height;
    ctx.fillRect(x, y, w, h);
    ctx.strokeRect(x, y, w, h);
  } else if (annotation.type === 'path' && annotation.points?.length > 1) {
    ctx.beginPath();
    ctx.moveTo(annotation.points[0][0] * canvas.width, annotation.points[0][1] * canvas.height);
    for (const point of annotation.points.slice(1)) ctx.lineTo(point[0] * canvas.width, point[1] * canvas.height);
    ctx.stroke();
  }
}
function setupAnnotationCanvas(version, file) {
  const canvas = document.getElementById('annotate-canvas');
  const image = document.getElementById('annotate-image');
  if (!canvas || !image) return;
  const repaint = () => {
    if (!image.clientWidth) return;
    canvas.width = image.clientWidth;
    canvas.height = image.clientHeight;
    canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
    const shown = shownAnnotationId ? version.comments.find((item) => item.id === shownAnnotationId)?.annotation : null;
    if (shown) drawAnnotationShape(canvas, shown, '#51715b');
    if (pendingAnnotation) drawAnnotationShape(canvas, pendingAnnotation);
  };
  if (image.complete && image.clientWidth) repaint();
  image.addEventListener('load', repaint); // 缩略图升级为原图时同步重绘
  canvas.style.pointerEvents = annotateMode ? 'auto' : 'none';
  if (!annotateMode) return;
  let drawing = null;
  const normalize = (event) => {
    const rect = canvas.getBoundingClientRect();
    return [Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)), Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height))];
  };
  const paintDraft = () => {
    repaint();
    if (!drawing) return;
    if (drawing.type === 'rect') {
      const [x1, y1] = drawing.start; const [x2, y2] = drawing.end;
      drawAnnotationShape(canvas, { type: 'rect', x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) });
    } else drawAnnotationShape(canvas, { type: 'path', points: drawing.points });
  };
  canvas.onpointerdown = (event) => {
    event.preventDefault();
    canvas.setPointerCapture(event.pointerId);
    const point = normalize(event);
    drawing = annotateMode === 'rect' ? { type: 'rect', start: point, end: point } : { type: 'path', points: [point] };
  };
  canvas.onpointermove = (event) => {
    if (!drawing) return;
    event.preventDefault();
    const point = normalize(event);
    if (drawing.type === 'rect') drawing.end = point;
    else {
      const last = drawing.points[drawing.points.length - 1];
      if (Math.hypot(point[0] - last[0], point[1] - last[1]) > 0.004 && drawing.points.length < 600) drawing.points.push(point);
    }
    paintDraft();
  };
  canvas.onpointerup = () => {
    if (!drawing) return;
    if (drawing.type === 'rect') {
      const [x1, y1] = drawing.start; const [x2, y2] = drawing.end;
      const rect = { type: 'rect', x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) };
      pendingAnnotation = rect.w > 0.01 && rect.h > 0.01 ? rect : pendingAnnotation;
    } else if (drawing.points.length > 2) {
      pendingAnnotation = { type: 'path', points: drawing.points };
    }
    drawing = null;
    shownAnnotationId = null;
    renderReviewer();
  };
}
function previewMarkup(version, file) {
  const key = `${version.id}/${file.id}`;
  const ticket = ticketCache.get(key);
  if (!ticket) {
    fetchPreviewTicket(version, file)
      .then(() => { if (activeVersionId === version.id && activeFileId === file.id) renderReviewer(); })
      .catch(() => { if (activeVersionId === version.id && activeFileId === file.id) document.querySelector('.preview-stage')?.replaceChildren(Object.assign(document.createElement('div'), { className: 'file-fallback', textContent: '预览授权失败，请刷新页面重试。' })); });
    return `<div class="empty"><div class="empty-mark">…</div><h3>正在准备预览</h3></div>`;
  }
  const url = `/api/versions/${version.id}/files/${file.id}/content?ticket=${encodeURIComponent(ticket)}`;
  const thumbUrl = file.thumbPath ? `/api/versions/${version.id}/files/${file.id}/thumb?ticket=${encodeURIComponent(ticket)}` : null;
  const proxyUrl = file.proxy ? `/api/versions/${version.id}/files/${file.id}/proxy?ticket=${encodeURIComponent(ticket)}` : null;
  if (file.category === 'image') {
    // R14：缩略图先行，原图加载完成后无感替换；HEIC 等格式使用 JPEG 代理
    const fullUrl = file.proxy?.kind === 'image' ? proxyUrl : url;
    const startUrl = thumbUrl || fullUrl;
    return `${proxyNotice(file)}<div class="annotate-wrap"><img src="${startUrl}" ${startUrl !== fullUrl ? `data-full-src="${fullUrl}"` : ''} alt="${esc(file.displayName)}" data-preview-media="1" id="annotate-image"><canvas id="annotate-canvas"></canvas></div>`;
  }
  if (file.category === 'video') {
    const playUrl = file.proxy?.kind === 'video' ? proxyUrl : url;
    return `${proxyNotice(file)}<video id="review-media" src="${playUrl}" controls preload="metadata" data-preview-media="1"></video>`;
  }
  if (file.category === 'audio') return `<audio id="review-media" src="${url}" controls preload="metadata" data-preview-media="1"></audio>`;
  if (file.category === 'pdf' || file.category === 'text') return `<iframe src="${url}" title="${esc(file.displayName)}"></iframe>`;
  return `<div class="file-fallback"><div class="big">${file.category === 'document' ? '稿' : '件'}</div><h2>${esc(file.displayName)}</h2><p>此格式不能在浏览器中可靠预览。确认授权后可下载并用本机应用打开。</p><a class="btn secondary" href="${url}&download=1">下载打开</a></div>`;
}
function wireReviewer() {
  document.querySelectorAll('[data-review-version]').forEach((button) => button.addEventListener('click', () => { activeVersionId = button.dataset.reviewVersion; activeFileId = null; renderReviewerAfterSelection(); }));
  document.querySelectorAll('[data-review-file]').forEach((button) => button.addEventListener('click', () => { activeFileId = button.dataset.reviewFile; resetAnnotationState(); renderReviewer(); }));
  document.querySelectorAll('[data-annotate-mode]').forEach((button) => button.addEventListener('click', () => {
    annotateMode = annotateMode === button.dataset.annotateMode ? null : button.dataset.annotateMode;
    shownAnnotationId = null;
    renderReviewer();
  }));
  document.querySelector('[data-annotate-clear]')?.addEventListener('click', () => { pendingAnnotation = null; renderReviewer(); });
  document.querySelector('[data-compare-image]')?.addEventListener('click', openReviewerCompare);
  document.querySelectorAll('[data-show-annotation]').forEach((button) => button.addEventListener('click', () => {
    shownAnnotationId = shownAnnotationId === button.dataset.showAnnotation ? null : button.dataset.showAnnotation;
    annotateMode = null;
    renderReviewer();
  }));
  document.querySelectorAll('[data-reply-to]').forEach((button) => button.addEventListener('click', () => { replyTo = replyTo === button.dataset.replyTo ? null : button.dataset.replyTo; renderReviewer(); document.getElementById('reply-body')?.focus(); }));
  document.querySelector('[data-cancel-reply]')?.addEventListener('click', () => { replyTo = null; renderReviewer(); });
  document.querySelectorAll('[data-send-reply]').forEach((button) => button.addEventListener('click', () => sendReply(button.dataset.sendReply, button)));
  document.querySelectorAll('[data-resolve-comment]').forEach((button) => button.addEventListener('click', async () => {
    try { await api(`/api/comments/${button.dataset.resolveComment}/resolution`, { method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ resolved: button.dataset.resolved === '1' }) }); await refreshReviewer(); } catch (error) { handleAuthError(error); }
  }));
  document.getElementById('unresolved-filter')?.addEventListener('change', (event) => { unresolvedOnly = event.target.checked; renderReviewer(); });
  document.querySelectorAll('[data-preview-media]').forEach((element) => element.addEventListener('error', () => {
    const version = reviewerState.versions.find((item) => item.id === activeVersionId);
    const file = version?.files.find((item) => item.id === activeFileId);
    if (version && file && invalidatePreviewTicket(version, file)) renderReviewer();
  }));
  // R14：缩略图先行，原图在后台加载完成后替换
  document.querySelectorAll('img[data-full-src]').forEach((image) => {
    const full = new Image();
    full.onload = () => { if (document.contains(image)) image.src = image.dataset.fullSrc; };
    full.src = image.dataset.fullSrc;
  });
  const media = document.getElementById('review-media');
  media?.addEventListener('timeupdate', () => {
    const label = document.getElementById('current-time');
    if (label) label.textContent = formatTimecode(media.currentTime, fpsByFile.get(activeFileId));
  });
  if (media) {
    media.playbackRate = playbackRateChoice;
    const file = activeReviewFile();
    if (file?.category === 'video') media.addEventListener('playing', () => estimateFps(media, file.id), { once: true });
  }
  document.querySelectorAll('[data-frame-step]').forEach((button) => button.addEventListener('click', () => frameStep(Number(button.dataset.frameStep))));
  document.getElementById('playback-rate')?.addEventListener('change', (event) => {
    playbackRateChoice = Number(event.target.value) || 1;
    if (media) media.playbackRate = playbackRateChoice;
  });
  const jumpToTimecode = () => {
    const input = document.getElementById('timecode-jump');
    if (!input || !media) return;
    const seconds = parseTimecode(input.value, fpsByFile.get(activeFileId));
    if (seconds === null) return toast('时间码格式无效，示例：1:23 或 0:01:23:12', 'error');
    media.pause();
    media.currentTime = Math.max(0, Number.isFinite(media.duration) ? Math.min(media.duration, seconds) : seconds);
  };
  document.querySelector('[data-timecode-go]')?.addEventListener('click', jumpToTimecode);
  document.getElementById('timecode-jump')?.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); jumpToTimecode(); } });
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
  try {
    await api(`/api/versions/${activeVersionId}/comments`, { method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ fileId: activeFileId, body, timecode: include && media ? media.currentTime : null, fps: include && media ? fpsByFile.get(activeFileId) : undefined, annotation: pendingAnnotation || undefined }) });
    pendingAnnotation = null; annotateMode = null;
    await refreshReviewer(); toast('评论已发送');
  } catch (error) { done(); handleAuthError(error); }
}
async function sendReply(parentId, button) {
  const body = document.getElementById('reply-body')?.value.trim(); if (!body) return toast('请输入回复内容', 'error');
  const done = setLoading(button, '发送中…');
  try {
    await api(`/api/versions/${activeVersionId}/comments`, { method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ fileId: activeFileId, body, parentId }) });
    replyTo = null;
    await refreshReviewer(); toast('回复已发送');
  } catch (error) { done(); handleAuthError(error); }
}
async function submitReview(status, button) {
  const done = setLoading(button, '正在记录…');
  try { await api(`/api/versions/${activeVersionId}/reviews`, { method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ fileId: activeFileId, status }) }); await refreshReviewer(); toast(status === 'approved' ? '已标记审核通过' : '已标记需要修改'); }
  catch (error) { done(); handleAuthError(error); }
}

async function launchReceiver() {
  clearInterval(refreshTimer); await refreshReceiver();
  refreshTimer = setInterval(() => { if (!pollShouldSkip() && !userIsInteracting()) refreshReceiver(true).catch(handleAuthError); }, 5000);
  connectEvents(() => refreshReceiver(true).catch(handleAuthError));
  desktop?.onDeliveryProgress((progress) => {
    const label = document.getElementById('receive-progress-label'); const bar = document.getElementById('receive-progress-bar');
    if (label) label.textContent = progress.phase === 'downloading' ? `正在接收 ${progress.percent ?? '…'}%` : progress.phase === 'extracting' ? '正在校验并展开文件…' : progress.phase === 'completed' ? '接收完成' : progress.error || '';
    if (bar && progress.percent != null) bar.style.width = `${progress.percent}%`;
  });
}
async function refreshReceiver(silent = false) {
  receiverState = await api('/api/receiver/deliveries', { headers: authHeaders() }); sse.lastRefreshAt = Date.now();
  if (userIsInteracting()) return;
  renderReceiver();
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
    const result = await desktop.receiveDelivery({ deliveryId: id, url: `${location.origin}/api/receiver/deliveries/${id}/archive`, token: token(), sha256: delivery.archiveSha256, archiveSize: delivery.archiveSize, projectName: delivery.project?.name, versionLabel: delivery.versionLabel });
    if (result.canceled) { done(); return; }
    await api(`/api/receiver/deliveries/${id}/complete`, { method: 'POST', headers: authHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ sha256: result.sha256, savedPath: result.savedPath }) });
    await refreshReceiver(); toast('正式文件已完整接收并校验');
  } catch (error) { done(); toast(error.message, 'error'); await refreshReceiver().catch(() => {}); }
}
function formatTime(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0)); const h = Math.floor(total / 3600); const m = Math.floor((total % 3600) / 60); const s = total % 60;
  return h ? `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
// R9：已知 fps 时按“时:分:秒:帧”展示，取不到则退化为秒
function formatTimecode(seconds, fps) {
  if (!fps) return formatTime(seconds);
  const safe = Math.max(0, Number(seconds) || 0);
  let whole = Math.floor(safe);
  let frame = Math.round((safe - whole) * fps);
  if (frame >= Math.round(fps)) { frame = 0; whole += 1; }
  const h = Math.floor(whole / 3600); const m = Math.floor((whole % 3600) / 60); const s = whole % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}:${String(frame).padStart(2, '0')}`;
}
function parseTimecode(value, fps) {
  const parts = String(value || '').trim().split(':').map((part) => part.trim());
  if (!parts.length || parts.some((part) => !/^\d+(\.\d+)?$/.test(part))) return null;
  if (parts.length === 4) {
    const [h, m, s, f] = parts.map(Number);
    return h * 3600 + m * 60 + s + (fps ? f / fps : 0);
  }
  return parts.map(Number).reduce((total, part) => total * 60 + part, 0);
}
// R9：通过 requestVideoFrameCallback 采样帧间隔估算 fps（浏览器不直接暴露）
const fpsByFile = new Map();
function estimateFps(media, fileId) {
  if (typeof media.requestVideoFrameCallback !== 'function' || fpsByFile.has(fileId)) return;
  const samples = [];
  let lastMediaTime = null;
  const tick = (_nowTs, meta) => {
    if (fpsByFile.has(fileId) || !document.contains(media)) return;
    if (lastMediaTime !== null) {
      const delta = meta.mediaTime - lastMediaTime;
      if (delta > 0.001 && delta < 1) samples.push(delta);
    }
    lastMediaTime = meta.mediaTime;
    if (samples.length >= 12) {
      const sorted = [...samples].sort((a, b) => a - b);
      const median = sorted[Math.floor(sorted.length / 2)];
      let fps = 1 / median;
      const standard = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 120];
      const near = standard.find((rate) => Math.abs(rate - fps) / rate < 0.06);
      fps = near || Math.round(fps * 100) / 100;
      if (fps >= 1 && fps <= 240) { fpsByFile.set(fileId, fps); applyFpsToUi(fileId); }
      return;
    }
    media.requestVideoFrameCallback(tick);
  };
  media.requestVideoFrameCallback(tick);
}
// 播放中不整页刷新：fps 得出后直接改写界面文本
function applyFpsToUi(fileId) {
  const fps = fpsByFile.get(fileId);
  if (!fps) return;
  const label = document.getElementById('fps-label');
  if (label) label.textContent = `${fps} fps`;
  document.querySelectorAll('[data-seek]:not([data-own-fps])').forEach((button) => {
    button.textContent = `▶ ${formatTimecode(Number(button.dataset.seek), fps)}`;
  });
}
let playbackRateChoice = 1;
// R10：版本对比——基于 sha256 + relativePath 的差异与图片对比
function previousVersionOf(version, versionList) {
  return versionList.filter((item) => item.projectId === version.projectId && item.number < version.number).sort((a, b) => b.number - a.number)[0] || null;
}
function compareTargetFor(version, file) {
  if (file.category !== 'image' || !reviewerState) return null;
  const previous = previousVersionOf(version, reviewerState.versions);
  const prevFile = previous?.files.find((item) => item.relativePath === file.relativePath);
  return prevFile && prevFile.sha256 !== file.sha256 ? { previous, prevFile } : null;
}
let compareMode = 'slider';
function showCompareModal({ title, oldLabel, newLabel, oldUrl, newUrl }) {
  const modal = showModal(`<div class="modal-head"><h2>版本对比 · ${esc(title)}</h2><button class="modal-close" data-modal-close>×</button></div><div class="modal-body"><div class="button-row" style="margin-bottom:12px"><button class="btn ${compareMode === 'slider' ? 'secondary' : 'ghost'} small" data-compare-set="slider">滑动对比</button><button class="btn ${compareMode === 'split' ? 'secondary' : 'ghost'} small" data-compare-set="split">左右分屏</button></div><div id="compare-area"></div></div>`);
  const area = modal.querySelector('#compare-area');
  const renderArea = () => {
    modal.querySelectorAll('[data-compare-set]').forEach((button) => button.classList.toggle('secondary', button.dataset.compareSet === compareMode));
    if (compareMode === 'split') {
      area.innerHTML = `<div class="compare-split"><figure><img src="${oldUrl}" alt="上一版"><figcaption>${esc(oldLabel)} · 上一版</figcaption></figure><figure><img src="${newUrl}" alt="当前版"><figcaption>${esc(newLabel)} · 当前版</figcaption></figure></div>`;
      return;
    }
    area.innerHTML = `<div class="compare-slide"><img class="compare-base" src="${oldUrl}" alt="上一版"><div class="compare-top"><img src="${newUrl}" alt="当前版"></div><span class="compare-tag left">${esc(oldLabel)}</span><span class="compare-tag right">${esc(newLabel)}</span></div><input type="range" class="compare-range" min="0" max="100" value="50"><p class="help" style="margin-top:6px">拖动滑杆对比：左侧为 ${esc(oldLabel)}，右侧为 ${esc(newLabel)}</p>`;
    const top = area.querySelector('.compare-top');
    const baseImage = area.querySelector('.compare-base');
    const topImage = top.querySelector('img');
    const syncWidth = () => { topImage.style.width = `${baseImage.clientWidth}px`; top.style.width = '50%'; };
    if (baseImage.complete && baseImage.clientWidth) syncWidth(); else baseImage.addEventListener('load', syncWidth, { once: true });
    area.querySelector('.compare-range').addEventListener('input', (event) => { top.style.width = `${event.target.value}%`; });
  };
  modal.querySelectorAll('[data-compare-set]').forEach((button) => button.addEventListener('click', () => { compareMode = button.dataset.compareSet; renderArea(); }));
  renderArea();
}
async function openReviewerCompare() {
  const version = reviewerState.versions.find((item) => item.id === activeVersionId);
  const file = version?.files.find((item) => item.id === activeFileId);
  const target = version && file ? compareTargetFor(version, file) : null;
  if (!target) return;
  try {
    const [currentTicket, previousTicket] = await Promise.all([fetchPreviewTicket(version, file), fetchPreviewTicket(target.previous, target.prevFile)]);
    showCompareModal({
      title: file.displayName, oldLabel: target.previous.label, newLabel: version.label,
      oldUrl: `/api/versions/${target.previous.id}/files/${target.prevFile.id}/content?ticket=${encodeURIComponent(previousTicket)}`,
      newUrl: `/api/versions/${version.id}/files/${file.id}/content?ticket=${encodeURIComponent(currentTicket)}`
    });
  } catch (error) { toast(error.message, 'error'); }
}
function activeReviewFile() {
  const version = reviewerState?.versions.find((item) => item.id === activeVersionId);
  return version?.files.find((item) => item.id === activeFileId) || null;
}
function frameStep(direction) {
  const media = document.getElementById('review-media');
  const file = activeReviewFile();
  if (!media || !file || file.category !== 'video') return;
  const fps = fpsByFile.get(file.id) || 25;
  media.pause();
  const target = media.currentTime + direction / fps;
  media.currentTime = Math.max(0, Number.isFinite(media.duration) ? Math.min(media.duration, target) : target);
}

start();
