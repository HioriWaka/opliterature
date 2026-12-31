/* OP 文学社 · archive 综合后台。数据全部来自与主站 /admin 相同的只读/审批接口。 */
(function () {
  'use strict';
  var API = '/api/admin-panel';
  var state = { denied: false, overview: null, ratings: null, users: null, logs: null, requests: null, subusers: null,
    logOffset: 0, logLimit: 200, showHashes: false, resetUser: '', requestId: null, requestUser: '' };
  function $(id) { return document.getElementById(id); }
  function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  }); }
  function toast(text) {
    var el = $('consoleToast'); el.textContent = text; el.classList.add('is-visible');
    clearTimeout(toast.timer); toast.timer = setTimeout(function () { el.classList.remove('is-visible'); }, 2000);
  }
  function get(path) {
    return fetch(path, { cache: 'no-store', credentials: 'same-origin' }).then(function (r) {
      if (r.status === 403) throw new Error('forbidden');
      return r.json();
    });
  }
  function post(path, body) {
    return fetch(path, { method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Admin-Panel': '1' },
      body: JSON.stringify(body || {}) }).then(function (r) {
        return r.json().then(function (d) { return { status: r.status, data: d || {} }; });
      });
  }
  function denied() {
    if (state.denied) return;
    state.denied = true;
    document.body.innerHTML = '<main style="padding:60px;font-family:system-ui"><h1>403</h1><p>仅初始管理员可访问。</p><p><a href="/archive/">返回作品档案</a></p></main>';
  }
  function copy(text) {
    if (navigator.clipboard) navigator.clipboard.writeText(text).then(function () { toast('已复制'); }, function () {});
  }
  var roleNames = { initial: '初始管理员', certified: '认证管理员', regular: '普通用户' };
  var actionNames = { login: '登录', 'login-failed': '登录失败', logout: '退出', register: '注册',
    rate: '评分', 'rate-clear': '清空评分', comment: '评论', 'comment-delete': '删评论',
    create: '新建作品', edit: '编辑作品', delete: '删除作品', announcement: '公告',
    'account-role': '权限变更', 'pen-name': '改笔名', 'profile-featured': '主页精选',
    agreement: '签协议', 'data-replace': '整份替换', 'admin-reset-password': '后台重置密码',
    'pw-request-submit': '提交找回', 'pw-request-approve': '同意找回', 'pw-request-reject': '拒绝找回',
    'password-change': '本人改密' };

  function loadOverview() {
    return get(API + '/overview').then(function (d) {
      if (state.denied) return;
      state.overview = d;
      $('consoleTime').textContent = d.generated_at || '—';
      var br = d.accounts.by_role || {};
      var sub = 0; Object.keys(d.subusers || {}).forEach(function (k) { sub += d.subusers[k]; });
      var cards = [
        ['注册账号', d.accounts.total, '初始 ' + (br.initial || 0) + ' · 认证 ' + (br.certified || 0) + ' · 普通 ' + (br.regular || 0)],
        ['作品', d.works, '有评分 ' + d.rated_works + ' 部'],
        ['评分记录', d.rating_records, '全站均分 ' + d.rating_avg],
        ['操作记录', d.audit_total, (d.audit_actions || []).length + ' 类动作'],
        ['待审批', d.pw_requests.pending, '找回密码请求'],
        ['子站账号', sub, '评论 ' + d.comments + ' 条']
      ];
      $('consoleCards').innerHTML = cards.map(function (c) {
        return '<div class="console-card"><span>' + esc(c[0]) + '</span><b>' + esc(c[1]) + '</b><small>' + esc(c[2]) + '</small></div>';
      }).join('');
      $('countRatings').textContent = d.rating_records;
      $('countLogs').textContent = d.audit_total;
      $('countUsers').textContent = d.accounts.total;
      $('countRequests').textContent = d.pw_requests.pending;
      $('countSubusers').textContent = sub;
    });
  }
  function loadRatings() { return get(API + '/ratings').then(function (d) { if (state.denied) return; state.ratings = d; renderRatings(); }); }
  function renderRatings() {
    if (!state.ratings) return;
    var q = $('ratingQ').value.trim().toLowerCase();
    var rows = state.ratings.works.filter(function (w) {
      return !q || (w.title + ' ' + (w.author || '') + ' ' + w.raters.map(function (r) { return r.label; }).join(' ')).toLowerCase().indexOf(q) >= 0;
    });
    $('ratingBody').innerHTML = rows.length ? rows.map(function (w) {
      return '<tr><td class="title">《' + esc(w.title) + '》</td><td>' + esc(w.author || '—') + '</td>' +
        '<td class="num">' + esc(w.count ? w.avg.toFixed(1) : '—') + '</td><td class="num">' + w.count + '</td>' +
        '<td>' + (w.raters.length ? w.raters.map(function (r) {
          return '<span class="console-badge ' + (r.kind === 'user' ? 'ok' : '') + '" style="margin:2px">' + esc(r.label) + ' · ' + esc(r.score) + ' 分</span>';
        }).join('') : '<span class="console-muted">暂无评分</span>') + '</td></tr>';
    }).join('') : '<tr><td colspan="5" class="console-empty">没有匹配的评分记录</td></tr>';
  }
  function loadUsers() { return get(API + '/users').then(function (d) { if (state.denied) return; state.users = d; renderUsers(); }); }
  function hashCell(pw) {
    if (!pw || !pw.raw) return '<span class="console-muted">无独立密码</span>';
    return '<div class="console-hash' + (state.showHashes ? ' is-open' : '') + '"><button class="mini" data-hash-toggle type="button">' +
      (state.showHashes ? '隐藏' : '显示') + '</button> <button class="mini" data-copy="' + esc(pw.raw) + '" type="button">复制</button>' +
      '<div class="console-hash__value mono">' + esc(pw.raw) + '</div></div>';
  }
  function renderUsers() {
    if (!state.users) return;
    var q = $('userQ').value.trim().toLowerCase(), role = $('userRole').value;
    var rows = state.users.accounts.filter(function (u) {
      return (!role || u.role === role) && (!q || (u.username + ' ' + u.uid + ' ' + (u.author || '')).toLowerCase().indexOf(q) >= 0);
    });
    $('userBody').innerHTML = rows.length ? rows.map(function (u) {
      var cls = u.role === 'initial' ? 'warn' : (u.role === 'certified' ? 'ok' : '');
      return '<tr><td><b>' + esc(u.username) + '</b></td><td class="mono">' + esc(u.uid || '—') + '</td>' +
        '<td><span class="console-badge ' + cls + '">' + esc(roleNames[u.role] || u.role) + '</span></td>' +
        '<td class="mono">' + esc(u.created_at || '—') + '</td><td>' + esc(u.author || '—') + '</td>' +
        '<td class="num">' + u.works + ' / ' + u.ratings + ' / ' + u.comments + '</td>' +
        '<td>' + (u.agreement_ok ? '<span class="console-badge ok">已签</span>' : '<span class="console-badge">未签</span>') + '</td>' +
        '<td>' + hashCell(u.pw) + '</td><td>' + (u.role === 'initial' ? '<span class="console-muted">不可重置</span>' :
          '<button class="mini" data-reset="' + esc(u.username) + '" type="button">重置密码</button>') + '</td></tr>';
    }).join('') : '<tr><td colspan="9" class="console-empty">没有匹配的账号</td></tr>';
  }
  function loadSubusers() { return get(API + '/subusers').then(function (d) { if (state.denied) return; state.subusers = d; renderSubusers(); }); }
  function renderSubusers() {
    if (!state.subusers) return;
    var q = $('subuserQ').value.trim().toLowerCase(), rows = [];
    state.subusers.sources.forEach(function (s) {
      s.users.forEach(function (u) {
        if (!q || (u.username + ' ' + (u.display || '')).toLowerCase().indexOf(q) >= 0) rows.push({ source: s, user: u });
      });
    });
    $('subuserBody').innerHTML = rows.length ? rows.map(function (r) {
      var s = r.source, u = r.user;
      return '<tr><td>' + esc(s.name) + '</td><td>' + esc(u.id) + '</td><td><b>' + esc(u.username) + '</b></td><td>' + esc(u.display || '—') + '</td>' +
        '<td class="mono">' + esc(u.created_at || '—') + '</td><td>' + esc(u.extra || '—') + '</td><td>' + hashCell(u.pw) + '</td></tr>';
    }).join('') : '<tr><td colspan="7" class="console-empty">没有匹配的子站账号</td></tr>';
  }
  function loadRequests() {
    var st = $('requestStatus').value;
    return get(API + '/pw-requests' + (st ? '?status=' + encodeURIComponent(st) : '')).then(function (d) {
      if (state.denied) return;
      state.requests = d; renderRequests();
    });
  }
  function renderRequests() {
    if (!state.requests) return;
    $('requestBody').innerHTML = state.requests.requests.length ? state.requests.requests.map(function (r) {
      var badge = r.status === 'pending' ? 'warn' : (r.status === 'approved' ? 'ok' : '');
      var label = r.status === 'pending' ? '待处理' : (r.status === 'approved' ? '已同意' : '已拒绝');
      return '<tr><td>' + esc(r.id) + '</td><td><b>' + esc(r.username) + '</b><br><span class="console-muted mono">' + esc(r.uid || '—') + '</span></td>' +
        '<td class="mono">' + esc(r.ts) + '<br><span class="console-muted">' + esc(r.ip || '—') + '</span></td><td>' + esc(r.note || '（无）') + '</td>' +
        '<td><span class="console-badge ' + badge + '">' + label + '</span></td><td>' +
        (r.status === 'pending' ? '<button class="mini" data-request="' + esc(r.id) + '" data-user="' + esc(r.username) + '" type="button">处理</button>' :
          '<span class="console-muted">' + esc(r.handled_at || '') + '<br>' + esc(r.handled_by || '') + (r.reply ? ' · ' + esc(r.reply) : '') + '</span>') + '</td></tr>';
    }).join('') : '<tr><td colspan="6" class="console-empty">没有符合条件的请求</td></tr>';
  }
  function loadLogs() {
    var parts = ['?limit=' + state.logLimit, '&offset=' + state.logOffset];
    ['Action', 'User', 'Q'].forEach(function (suffix) {
      var v = $('log' + suffix).value.trim(); if (v) parts.push('&' + suffix.toLowerCase() + '=' + encodeURIComponent(v));
    });
    return get(API + '/logs' + parts.join('')).then(function (d) {
      if (state.denied) return;
      state.logs = d;
      var select = $('logAction');
      if (select.options.length <= 1) (d.actions || []).forEach(function (a) {
        var option = document.createElement('option'); option.value = a; option.textContent = actionNames[a] || a; select.appendChild(option);
      });
      renderLogs();
    });
  }
  function renderLogs() {
    if (!state.logs) return;
    $('logBody').innerHTML = state.logs.entries.length ? state.logs.entries.map(function (e) {
      return '<tr><td class="mono">' + esc(e.ts) + '</td><td>' + esc(e.user) + '<br><span class="console-muted mono">' + esc(e.ip || '—') + '</span></td>' +
        '<td>' + esc(actionNames[e.action] || e.action) + '</td><td>' + esc(e.target || '—') + '</td><td>' + esc(e.detail || '—') + '</td>' +
        '<td><span class="console-badge ' + (e.ok === false ? 'err' : 'ok') + '">' + (e.ok === false ? '失败' : '成功') + '</span>' +
        (e.src === 'changelog' ? ' <span class="console-badge">历史</span>' : '') + '</td></tr>';
    }).join('') : '<tr><td colspan="6" class="console-empty">没有匹配的操作记录</td></tr>';
    $('logInfo').textContent = '第 ' + (state.logs.matched ? state.logOffset + 1 : 0) + '–' +
      Math.min(state.logOffset + state.logs.entries.length, state.logs.matched) + ' 条 / 共 ' + state.logs.matched + ' 条';
    $('logPrev').disabled = state.logOffset <= 0;
    $('logNext').disabled = state.logOffset + state.logLimit >= state.logs.matched;
  }

  function openModal(id) { $(id).classList.add('is-open'); }
  function closeModal(id) { $(id).classList.remove('is-open'); }
  function submitReset() {
    var password = $('resetPassword').value;
    if (password.length < 6 || password.length > 128) { $('resetError').textContent = '密码需为 6–128 位'; return; }
    $('resetSubmit').disabled = true;
    post(API + '/reset-password', { target: state.resetUser, password: password }).then(function (r) {
      $('resetSubmit').disabled = false;
      if (r.status !== 200 || !r.data.ok) { $('resetError').textContent = r.data.error || '重置失败'; return; }
      closeModal('resetModal'); toast('已重置 ' + state.resetUser + ' 的密码'); loadUsers();
    }).catch(function () { $('resetSubmit').disabled = false; $('resetError').textContent = '网络错误'; });
  }
  function handleRequest(action) {
    $('requestApprove').disabled = $('requestReject').disabled = true;
    post(API + '/pw-request-handle', { id: state.requestId, action: action, reply: $('requestReply').value.trim() }).then(function (r) {
      $('requestApprove').disabled = $('requestReject').disabled = false;
      if (r.status !== 200 || !r.data.ok) { $('requestError').textContent = r.data.error || '处理失败'; return; }
      closeModal('requestModal');
      if (action === 'approve' && r.data.temp_password) {
        $('tempUser').textContent = state.requestUser; $('tempPassword').value = r.data.temp_password; openModal('tempModal');
      } else toast('已拒绝这条请求');
      loadRequests(); loadOverview();
    }).catch(function () { $('requestApprove').disabled = $('requestReject').disabled = false; $('requestError').textContent = '网络错误'; });
  }
  function switchPanel(name) {
    document.querySelectorAll('[data-panel]').forEach(function (b) { b.classList.toggle('is-active', b.dataset.panel === name); });
    document.querySelectorAll('[data-console-panel]').forEach(function (p) { p.hidden = p.dataset.consolePanel !== name; });
    if (name === 'requests') loadRequests().catch(function () {});
    history.replaceState(null, '', '#' + name);
  }
  function refreshAll() {
    $('consoleRefresh').disabled = true;
    Promise.all([loadOverview(), loadRatings(), loadUsers(), loadRequests(), loadSubusers(), loadLogs()])
      .catch(function (e) { if (e.message === 'forbidden') denied(); else toast('部分数据读取失败'); })
      .then(function () { if (!state.denied && $('consoleRefresh')) $('consoleRefresh').disabled = false; });
  }
  function debounce(fn) { var timer = 0; return function () { clearTimeout(timer); timer = setTimeout(fn, 220); }; }
  function bind() {
    $('consoleTabs').addEventListener('click', function (e) { var b = e.target.closest('[data-panel]'); if (b) switchPanel(b.dataset.panel); });
    $('consoleRefresh').addEventListener('click', refreshAll);
    $('consoleTheme').addEventListener('click', function () {
      var next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
      document.documentElement.setAttribute('data-theme', next); try { localStorage.setItem('skd_theme', next); } catch (e) {}
    });
    $('ratingQ').addEventListener('input', renderRatings);
    $('userQ').addEventListener('input', renderUsers); $('userRole').addEventListener('change', renderUsers);
    $('subuserQ').addEventListener('input', renderSubusers);
    $('hashAll').addEventListener('click', function () { state.showHashes = !state.showHashes; $('hashAll').textContent = state.showHashes ? '全部隐藏哈希' : '全部显示哈希'; renderUsers(); renderSubusers(); });
    var reloadLogs = debounce(function () { state.logOffset = 0; loadLogs().catch(function () {}); });
    $('logAction').addEventListener('change', reloadLogs); $('logUser').addEventListener('input', reloadLogs); $('logQ').addEventListener('input', reloadLogs);
    $('logPrev').addEventListener('click', function () { state.logOffset = Math.max(0, state.logOffset - state.logLimit); loadLogs().catch(function () {}); });
    $('logNext').addEventListener('click', function () { state.logOffset += state.logLimit; loadLogs().catch(function () {}); });
    $('requestStatus').addEventListener('change', function () { loadRequests().catch(function () {}); });
    $('requestReload').addEventListener('click', function () { loadRequests().catch(function () {}); });
    $('resetSubmit').addEventListener('click', submitReset);
    $('requestApprove').addEventListener('click', function () { handleRequest('approve'); });
    $('requestReject').addEventListener('click', function () { handleRequest('reject'); });
    $('tempCopy').addEventListener('click', function () { copy($('tempPassword').value); });
    $('tempClose').addEventListener('click', function () { $('tempPassword').value = ''; closeModal('tempModal'); });
    document.addEventListener('click', function (e) {
      var target = e.target.closest('button'); if (!target) return;
      if (target.dataset.export) location.href = API + '/export?what=' + encodeURIComponent(target.dataset.export);
      if (target.hasAttribute('data-close-modal')) closeModal(target.dataset.closeModal);
      if (target.hasAttribute('data-hash-toggle')) { target.closest('.console-hash').classList.toggle('is-open'); target.textContent = target.closest('.console-hash').classList.contains('is-open') ? '隐藏' : '显示'; }
      if (target.dataset.copy) copy(target.dataset.copy);
      if (target.dataset.reset) { state.resetUser = target.dataset.reset; $('resetUser').textContent = state.resetUser; $('resetPassword').value = ''; $('resetError').textContent = ''; openModal('resetModal'); }
      if (target.dataset.request) { state.requestId = target.dataset.request; state.requestUser = target.dataset.user; $('requestUser').textContent = state.requestUser; $('requestReply').value = ''; $('requestError').textContent = ''; openModal('requestModal'); }
    });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') document.querySelectorAll('.console-modal.is-open').forEach(function (m) { if (m.id === 'tempModal') $('tempPassword').value = ''; m.classList.remove('is-open'); }); });
  }
  function boot() {
    fetch('/api/me', { cache: 'no-store', credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (me) {
      if (!me || me.role !== 'initial') { denied(); return; }
      $('consoleWho').textContent = me.username || '';
      bind(); refreshAll();
      var name = (location.hash || '').slice(1); if (name && document.querySelector('[data-console-panel="' + name + '"]')) switchPanel(name);
    }).catch(denied);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
