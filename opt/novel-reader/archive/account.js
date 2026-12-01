/* =====================================================================
   OP 文学社 · 账号界面层
   把 OPAuth 的账号 / 角色 / 笔名 / 协议 / 评分 / 评论 / 主页 / 修改记录
   接到页面上。所有数据都在本地，纯前端。
   ===================================================================== */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const OP = () => window.OP;
  const A = () => window.OPAuth;

  const ui = {
    mode: 'login',
    ready: false,
    els: {},
    workId: null,
    commentWorkId: null,
    profilePen: null,
    dashRole: null
  };

  /* ---------------- 工具 ---------------- */
  function esc(text) {
    return OP() && OP().escapeHtml ? OP().escapeHtml(text) : String(text == null ? '' : text);
  }

  function toast(message) {
    if (OP() && OP().toast) OP().toast(message);
  }

  function openModal(id) {
    const el = $(id);
    if (!el) return;
    el.classList.add('is-open');
    el.setAttribute('aria-hidden', 'false');
    document.body.classList.add('has-modal');
    const focusable = el.querySelector('input, textarea, button');
    if (focusable) window.setTimeout(() => focusable.focus(), 60);
  }

  function closeModal(id) {
    const el = $(id);
    if (!el) return;
    el.classList.remove('is-open');
    el.setAttribute('aria-hidden', 'true');
    if (!document.querySelector('.modal.is-open')) document.body.classList.remove('has-modal');
  }

  function closeAllModals() {
    Array.prototype.forEach.call(document.querySelectorAll('.modal.is-open'), (el) => {
      el.classList.remove('is-open');
      el.setAttribute('aria-hidden', 'true');
    });
    document.body.classList.remove('has-modal');
  }

  /* ---------------- 登录 / 注册 ---------------- */
  function setAuthMode(mode) {
    ui.mode = mode === 'register' ? 'register' : 'login';
    Array.prototype.forEach.call(ui.els.authSeg.children, (button) => {
      const active = button.dataset.authMode === ui.mode;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    ui.els.authTitle.textContent = ui.mode === 'register' ? '注册' : '登录';
    ui.els.authSubmit.textContent = ui.mode === 'register' ? '注册并登录' : '登录';
    ui.els.authPwd.setAttribute('autocomplete', ui.mode === 'register' ? 'new-password' : 'current-password');
    ui.els.authErr.textContent = '';
    ui.els.authUser.value = '';
    ui.els.authPwd.value = '';
    ui.els.authHint.textContent = '';
  }

  function openAuth(mode) {
    setAuthMode(mode || 'login');
    openModal('authModal');
  }

  async function submitAuth() {
    const username = ui.els.authUser.value.trim();
    const password = ui.els.authPwd.value;
    ui.els.authErr.textContent = '';
    ui.els.authSubmit.disabled = true;
    const api = A();
    try {
      if (ui.mode === 'register') {
        const res = await api.register(username, password);
        if (!res.ok) { ui.els.authErr.textContent = res.error; return; }
        const login = await api.login(username, password);
        if (!login.ok) { ui.els.authErr.textContent = login.error; return; }
        toast('注册成功，已自动登录：' + username);
      } else {
        const res = await api.login(username, password);
        if (!res.ok) { ui.els.authErr.textContent = res.error; return; }
        toast('欢迎回来，' + username);
      }
      closeModal('authModal');
      refresh();
    } finally {
      ui.els.authSubmit.disabled = false;
    }
  }

  /* ---------------- 协议 ---------------- */
  function renderAgreement() {
    const ag = A().currentAgreement();
    ui.els.agreementTitle.textContent = ag.title || '创作者内容责任协议';
    ui.els.agreementSub.textContent = ag.subtitle || ('版本 ' + (ag.version || ''));
    const parts = [];
    if (ag.preamble) parts.push('<p class="agreement-pre">' + esc(ag.preamble) + '</p>');
    (ag.sections || []).forEach((section) => {
      parts.push('<section class="agreement-sec"><h3>' + esc(section.h) + '</h3>');
      (section.p || []).forEach((p) => { parts.push('<p>' + esc(p) + '</p>'); });
      parts.push('</section>');
    });
    if (!parts.length) parts.push('<p>协议内容尚未载入。</p>');
    ui.els.agreementBody.innerHTML = parts.join('');
  }

  function openAgreement(acceptMode) {
    renderAgreement();
    const auth = A().auth;
    const canSign = !!auth.username;
    ui.els.agreementAccept.hidden = !(acceptMode && canSign);
    ui.els.agreementErr.textContent = canSign ? '' : '登录后即可签署协议';
    openModal('agreementModal');
  }

  async function acceptAgreement() {
    const res = await A().acceptAgreement();
    if (!res.ok) { ui.els.agreementErr.textContent = res.error; return; }
    ui.els.agreementErr.textContent = '';
    closeModal('agreementModal');
    toast('已签署创作者协议');
    refresh();
  }

  /* ---------------- 账号中心 ---------------- */
  function roleLabel(role) {
    return A().ROLE_LABEL[role] || role || '普通用户';
  }

  function renderAccountInfo() {
    const auth = A().auth;
    const rows = [
      ['用户名', auth.username || '—'],
      ['UID', auth.uid || '—'],
      ['角色', roleLabel(auth.role)],
      ['笔名', auth.author || '未设置'],
      ['注册于', auth.createdAt || '—']
    ];
    if (auth.role === 'initial' || auth.allWorks) rows.push(['权限', '全站作品可编辑']);
    ui.els.acctInfo.innerHTML = rows.map((row) =>
      '<div><dt>' + esc(row[0]) + '</dt><dd>' + esc(row[1]) + '</dd></div>').join('');
  }

  function renderAgreementState() {
    const auth = A().auth;
    const label = ui.els.acctAgreementState;
    const hint = ui.els.acctAgreementHint;
    const readBtn = ui.els.acctReadAgreement;
    const acceptBtn = ui.els.acctAcceptAgreement;
    const writer = auth.role === 'initial' || (auth.role === 'certified' && !!auth.author);

    ui.els.acctAgreementWrap.hidden = !writer;
    if (!writer) return;

    if (auth.agreementOk) {
      const at = (auth.agreement && (auth.agreement.accepted_at || auth.agreement.at)) || '';
      label.textContent = '已签署';
      label.className = 'acct-badge is-ok';
      hint.textContent = '当前版本 ' + (auth.agreementVersion || '') + (at ? ' · 签署于 ' + at : '');
      acceptBtn.hidden = true;
      readBtn.textContent = '查看协议';
    } else {
      label.textContent = '待签署';
      label.className = 'acct-badge is-warn';
      hint.textContent = '签署创作者内容责任协议后才能编辑作品。';
      acceptBtn.hidden = false;
      readBtn.textContent = '阅读协议';
    }
  }

  function renderPen() {
    const auth = A().auth;
    const visible = auth.role === 'initial' || auth.role === 'certified';
    ui.els.acctPenWrap.hidden = !visible;
    if (!visible) return;
    ui.els.acctPenInput.value = auth.author || '';
    ui.els.acctPenErr.textContent = '';
    ui.els.acctPenInput.placeholder = auth.role === 'initial'
      ? '初始管理员可不设笔名' : '设置笔名后才能编辑作品';
  }

  function renderAccountList(query) {
    const auth = A().auth;
    const visible = auth.role === 'initial';
    ui.els.acctListWrap.hidden = !visible;
    if (!visible) return;
    const list = A().listAccounts(query || '');
    ui.els.acctCount.textContent = String(list.length) + ' 个';
    ui.els.acctList.innerHTML = '';
    list.forEach((acc) => {
      const row = document.createElement('div');
      row.className = 'acct-row';
      row.setAttribute('role', 'listitem');
      row.innerHTML =
        '<div class="acct-row__main">' +
        '<span class="acct-row__name">' + esc(acc.username) + '</span>' +
        '<span class="acct-row__meta">' + esc(acc.uid) + ' · ' + esc(acc.author || '无笔名') + ' · ' + esc(acc.createdAt) + '</span>' +
        '</div>' +
        '<span class="acct-row__role acct-row__role--' + esc(acc.role) + '">' + esc(roleLabel(acc.role)) + '</span>' +
        '<div class="acct-row__ops"></div>';

      const ops = row.querySelector('.acct-row__ops');
      if (acc.role !== 'initial') {
        const isCertified = acc.role === 'certified';
        const grantBtn = document.createElement('button');
        grantBtn.type = 'button';
        grantBtn.className = 'mini';
        grantBtn.textContent = isCertified ? '撤销认证' : '授予认证';
        grantBtn.addEventListener('click', async () => {
          const action = isCertified ? 'revoke' : 'grant';
          grantBtn.disabled = true;
          const res = await A().setAccountRole(acc.username, action);
          grantBtn.disabled = false;
          if (!res.ok) { toast(res.error); return; }
          toast(acc.username + '：' + (action === 'grant' ? '已授予认证管理员' : '已撤销认证'));
          renderAccountList(ui.els.acctSearch.value);
        });
        ops.appendChild(grantBtn);

        if (isCertified) {
          const allBtn = document.createElement('button');
          allBtn.type = 'button';
          allBtn.className = 'mini';
          allBtn.textContent = acc.allWorks ? '收回全站权限' : '授予全站权限';
          allBtn.addEventListener('click', async () => {
            allBtn.disabled = true;
            const res = await A().setAccountRole(acc.username, acc.allWorks ? 'allWorks-revoke' : 'allWorks-grant');
            allBtn.disabled = false;
            if (!res.ok) { toast(res.error); return; }
            toast(acc.username + '：全站编辑权限已' + (acc.allWorks ? '收回' : '授予'));
            renderAccountList(ui.els.acctSearch.value);
          });
          ops.appendChild(allBtn);
        }
      }
      ui.els.acctList.appendChild(row);
    });
  }

  function renderProfilePick() {
    const auth = A().auth;
    const visible = auth.role === 'initial' || auth.role === 'certified';
    ui.els.acctProfileWrap.hidden = !visible;
    if (!visible) return;
    const mine = A().worksOfAccount(auth.username);
    const featured = (auth.profile && auth.profile.featured) || [];
    ui.els.pfPick.innerHTML = '';
    if (!mine.length) {
      ui.els.pfPick.innerHTML = '<p class="acct-hint">你名下还没有作品。</p>';
      return;
    }
    mine.forEach((work) => {
      const label = document.createElement('label');
      label.className = 'pf-pick__item';
      const checked = featured.indexOf(work.id) >= 0;
      label.innerHTML =
        '<input type="checkbox" value="' + esc(work.id) + '"' + (checked ? ' checked' : '') + '>' +
        '<img src="' + work.coverSrc + '" alt="" loading="lazy">' +
        '<span>' + esc(work.title) + '</span>';
      label.querySelector('input').addEventListener('change', async (event) => {
        const boxes = Array.prototype.slice.call(ui.els.pfPick.querySelectorAll('input'));
        const chosen = boxes.filter((box) => box.checked);
        if (chosen.length > 3) {
          event.target.checked = false;
          toast('最多选择 3 部作品');
          return;
        }
        const res = await A().setFeatured(chosen.map((box) => box.value));
        if (!res.ok) { toast(res.error); return; }
        toast('个人主页精选已更新');
      });
      ui.els.pfPick.appendChild(label);
    });
  }

  function renderDashBtn() {
    const auth = A().auth;
    const visible = auth.role === 'initial' || (auth.role === 'certified' && !!auth.author);
    ui.els.acctDashBtn.hidden = !visible;
  }

  async function openAccount() {
    const auth = A().auth;
    if (!auth.username) { openAuth('login'); return; }
    renderAccountInfo();
    renderAgreementState();
    renderPen();
    if (auth.role === 'initial') {
      ui.els.acctList.innerHTML = '<p class="acct-hint">正在读取账号表……</p>';
      try { await A().loadAccounts(''); } catch (err) { /* ignore */ }
    }
    renderAccountList('');
    renderProfilePick();
    renderDashBtn();
    ui.els.acctSearch.value = '';
    ui.els.acctMgrSub.textContent = auth.username + ' · ' + roleLabel(auth.role);
    openModal('accountModal');
  }

  /* ---------------- 评论 ---------------- */
  function renderComments(workId) {
    const work = OP().workById(workId);
    const list = A().commentsFor(workId);
    ui.els.commentTitle.textContent = work ? work.title : '评论';
    ui.els.commentSub.textContent = list.length + ' 条留言';
    ui.els.commentList.innerHTML = '';
    if (!list.length) {
      ui.els.commentList.innerHTML = '<p class="comment-empty">还没有留言，来写第一条吧。</p>';
    }
    const auth = A().auth;
    list.forEach((comment) => {
      const item = document.createElement('div');
      item.className = 'comment-item';
      const canDelete = auth.username === comment.user || auth.role === 'initial';
      item.innerHTML =
        '<div class="comment-item__head">' +
        '<span class="comment-item__user">' + esc(comment.user) + '</span>' +
        '<span class="comment-item__ts">' + esc(comment.ts) + '</span>' +
        (canDelete ? '<button class="mini comment-item__del" type="button">删除</button>' : '') +
        '</div>' +
        '<p class="comment-item__text">' + esc(comment.text) + '</p>';
      const del = item.querySelector('.comment-item__del');
      if (del) {
        del.addEventListener('click', async () => {
          del.disabled = true;
          const res = await A().deleteComment(workId, comment.id);
          del.disabled = false;
          if (!res.ok) { toast(res.error); return; }
          renderComments(workId);
          refreshWorkSocial();
        });
      }
      ui.els.commentList.appendChild(item);
    });
    ui.els.commentHint.textContent = auth.username
      ? '以 ' + auth.username + ' 的身份留言' : '登录后才能留言';
    ui.els.commentSend.disabled = !auth.username;
    ui.els.commentBody.disabled = !auth.username;
    ui.els.commentBody.value = '';
  }

  function openComments(workId) {
    ui.commentWorkId = workId;
    renderComments(workId);
    openModal('commentModal');
  }

  async function sendComment() {
    const workId = ui.commentWorkId;
    if (!workId) return;
    ui.els.commentSend.disabled = true;
    const res = await A().addComment(workId, ui.els.commentBody.value);
    ui.els.commentSend.disabled = false;
    if (!res.ok) { toast(res.error); return; }
    renderComments(workId);
    refreshWorkSocial();
    toast('留言已发表');
  }

  /* ---------------- 作者主页 ---------------- */
  function openProfile(pen) {
    const name = String(pen || '').trim();
    const list = OP().works.filter((work) => work.author === name);
    ui.els.profileTitle.textContent = name || '作者';
    ui.els.profileSub.textContent = list.length + ' 部作品';
    ui.els.profileList.innerHTML = '';
    if (!list.length) {
      ui.els.profileList.innerHTML = '<p class="comment-empty">这位作者还没有可展示的作品。</p>';
    }
    list.forEach((work) => {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'profile-card';
      card.innerHTML =
        '<img src="' + work.coverSrc + '" alt="" loading="lazy">' +
        '<span class="profile-card__title">' + esc(work.title) + '</span>' +
        '<span class="profile-card__meta">' + esc(work.chapters.length + ' 章') + ' · ' + esc(work.ratingCount ? work.ratingAvg + ' 分' : '暂无评分') + '</span>';
      card.addEventListener('click', () => {
        closeAllModals();
        window.location.hash = '#work/' + encodeURIComponent(work.id);
      });
      ui.els.profileList.appendChild(card);
    });
    openModal('profileModal');
  }

  /* ---------------- 修改记录 ---------------- */
  async function openDash() {
    const auth = A().auth;
    if (auth.role !== 'initial' && !(auth.role === 'certified' && auth.author)) {
      toast('没有查看权限');
      return;
    }
    ui.els.dashList.innerHTML = '<p class="comment-empty">正在读取修改记录……</p>';
    try { await A().loadChangelog(); } catch (err) { /* ignore */ }
    const entries = A().changelogEntries().slice().reverse().slice(0, 80);
    ui.els.dashSub.textContent = auth.role === 'initial'
      ? '全站记录 · 显示最近 ' + entries.length + ' 条'
      : '仅显示与你相关的记录 · ' + entries.length + ' 条';
    ui.els.dashList.innerHTML = '';
    if (!entries.length) {
      ui.els.dashList.innerHTML = '<p class="comment-empty">还没有修改记录。</p>';
    }
    entries.forEach((entry) => {
      const row = document.createElement('div');
      row.className = 'dash-row';
      row.innerHTML =
        '<span class="dash-row__ts">' + esc(entry.ts) + '</span>' +
        '<span class="dash-row__user">' + esc(entry.user) + '</span>' +
        '<span class="dash-row__title">' + esc(entry.title || '—') + '</span>' +
        '<span class="dash-row__detail">' + esc(entry.detail || entry.action) + '</span>';
      ui.els.dashList.appendChild(row);
    });
    openModal('dashModal');
  }

  /* ---------------- 作品页：评分 / 评论 / 作者 ---------------- */
  function buildStars() {
    const wrap = ui.els.rateStars;
    if (!wrap) return;
    wrap.innerHTML = '';
    for (let i = 1; i <= 10; i += 1) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'rate-star';
      button.dataset.score = String(i);
      button.setAttribute('aria-label', i + ' 分');
      button.textContent = '★';
      button.addEventListener('click', () => rateWork(i));
      wrap.appendChild(button);
    }
  }

  function paintStars(score) {
    const wrap = ui.els.rateStars;
    if (!wrap) return;
    Array.prototype.forEach.call(wrap.children, (star) => {
      const value = parseInt(star.dataset.score, 10);
      star.classList.toggle('is-on', value <= score);
    });
  }

  function refreshWorkSocial() {
    if (!ui.ready || !ui.els.rateStars) return;
    const work = ui.workId ? OP().workById(ui.workId) : null;
    if (!work) return;
    const rating = A().ratingOf(work);
    paintStars(rating.mine || 0);
    ui.els.rateValue.textContent = rating.mine ? rating.mine + ' / 10' : '未评分';
    ui.els.rateMeta.textContent = rating.count
      ? '综合 ' + rating.avg + ' / 10 · ' + rating.count + ' 人评分'
      : '还没有人评分';
    ui.els.workCommentCount.textContent = String(A().commentsFor(work.id).length);
    const auth = A().auth;
    ui.els.rateStars.dataset.disabled = auth.username ? 'false' : 'true';
    ui.els.rateStars.title = auth.username ? '点击星星评分' : '登录后可评分';
  }

  async function rateWork(score) {
    const auth = A().auth;
    if (!auth.username) {
      toast('登录后才能评分');
      openAuth('login');
      return;
    }
    const work = ui.workId ? OP().workById(ui.workId) : null;
    if (!work) return;
    ui.els.rateStars.dataset.disabled = 'true';
    const res = await A().rate(work.id, score);
    ui.els.rateStars.dataset.disabled = 'false';
    if (!res.ok) { toast(res.error); return; }
    refreshWorkSocial();
    if (OP().showWork) OP().showWork(work);
    toast('已评分：' + score + ' 分');
  }

  /* ---------------- 权限门控 ---------------- */
  function applyGates() {
    const auth = A().auth;
    const writer = A().isWriter();

    ui.els.accountBtnText.textContent = auth.username || '登录';
    ui.els.accountBtn.classList.toggle('is-signed', !!auth.username);
    ui.els.managerBtn.hidden = auth.role !== 'initial';

    const editLink = $('editLink');
    if (editLink) {
      const allow = writer && !A().agreementRequired();
      editLink.hidden = !allow;
      editLink.textContent = '编辑';
    }

    const editThis = $('editThisWork');
    if (editThis) {
      const work = OP().state.works[OP().state.project];
      editThis.hidden = !(work && A().canEditWork(work) && !A().agreementRequired());
    }
  }

  function refresh() {
    applyGates();
    if ($('accountModal').classList.contains('is-open')) openAccount();
    if (ui.workId) refreshWorkSocial();
  }

  /* ---------------- 绑定 ---------------- */
  function collect() {
    const ids = ['accountBtn', 'accountBtnText', 'managerBtn', 'authModal', 'authTitle',
      'authUser', 'authPwd', 'authErr', 'authSubmit', 'authHint', 'accountModal', 'accountTitle',
      'acctMgrSub', 'acctInfo', 'acctAgreementWrap', 'acctAgreementState', 'acctAgreementHint',
      'acctReadAgreement', 'acctAcceptAgreement', 'acctPenWrap', 'acctPenInput', 'acctPenSave',
      'acctPenErr', 'acctListWrap', 'acctCount', 'acctSearch', 'acctList', 'acctProfileWrap',
      'pfPick', 'acctViewProfile', 'acctDashBtn', 'acctLogout', 'agreementModal', 'agreementTitle',
      'agreementSub', 'agreementBody', 'agreementErr', 'agreementAccept', 'commentModal',
      'commentTitle', 'commentSub', 'commentList', 'commentBody', 'commentHint', 'commentSend',
      'profileModal', 'profileTitle', 'profileSub', 'profileList', 'dashModal', 'dashTitle',
      'dashSub', 'dashList', 'rateStars', 'rateValue', 'rateMeta', 'workCommentsBtn',
      'workCommentCount', 'workAuthor'];
    ids.forEach((id) => { ui.els[id] = $(id); });
    ui.els.authSeg = document.querySelector('.auth-seg');
  }

  function bind() {
    ui.els.accountBtn.addEventListener('click', () => {
      if (A().auth.username) openAccount();
      else openAuth('login');
    });
    ui.els.managerBtn.addEventListener('click', () => { openAccount(); });

    Array.prototype.forEach.call(document.querySelectorAll('[data-auth-mode]'), (button) => {
      button.addEventListener('click', () => setAuthMode(button.dataset.authMode));
    });
    ui.els.authSubmit.addEventListener('click', submitAuth);
    [ui.els.authUser, ui.els.authPwd].forEach((input) => {
      input.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') { event.preventDefault(); submitAuth(); }
      });
    });

    ui.els.acctReadAgreement.addEventListener('click', () => openAgreement(true));
    ui.els.acctAcceptAgreement.addEventListener('click', () => openAgreement(true));
    ui.els.agreementAccept.addEventListener('click', acceptAgreement);

    ui.els.acctPenSave.addEventListener('click', async () => {
      ui.els.acctPenSave.disabled = true;
      const res = await A().setAuthorName(ui.els.acctPenInput.value);
      ui.els.acctPenSave.disabled = false;
      if (!res.ok) { ui.els.acctPenErr.textContent = res.error; return; }
      ui.els.acctPenErr.textContent = '';
      toast('笔名已更新：' + res.author);
      refresh();
    });

    ui.els.acctSearch.addEventListener('input', async () => {
      const q = ui.els.acctSearch.value;
      if (A().auth.role === 'initial') {
        try { await A().loadAccounts(q); } catch (err) { /* ignore */ }
      }
      renderAccountList(q);
    });

    ui.els.acctLogout.addEventListener('click', async () => {
      await A().logout();
      closeAllModals();
      toast('已退出登录');
      refresh();
    });

    ui.els.acctViewProfile.addEventListener('click', () => {
      const auth = A().auth;
      closeModal('accountModal');
      openProfile(auth.author || auth.username);
    });

    ui.els.acctDashBtn.addEventListener('click', () => {
      closeModal('accountModal');
      openDash();
    });

    ui.els.workCommentsBtn.addEventListener('click', () => {
      if (ui.workId) openComments(ui.workId);
    });
    ui.els.commentSend.addEventListener('click', sendComment);
    ui.els.workAuthor.addEventListener('click', () => {
      const work = OP().state.works[OP().state.project];
      if (work && work.author) openProfile(work.author);
    });

    document.addEventListener('click', (event) => {
      const closer = event.target.closest('[data-close]');
      if (closer) { closeModal(closer.dataset.close); return; }
      if (event.target.classList && event.target.classList.contains('modal')) {
        closeModal(event.target.id);
      }
    });

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && document.querySelector('.modal.is-open')) {
        const open = document.querySelector('.modal.is-open');
        closeModal(open.id);
        event.stopPropagation();
      }
    }, true);

    A().onChange(() => refresh());
    buildStars();
  }

  function trackWorkView() {
    const work = OP().state.works[OP().state.project];
    if (!work) return;
    ui.workId = work.id;
    if (!ui.ready) return;
    refreshWorkSocial();
    applyGates();
  }

  /* ---------------- 启动 ---------------- */
  async function init() {
    if (ui.ready) return;
    collect();
    bind();
    ui.ready = true;
    try { await A().ready; } catch (err) { /* 未登录也照常渲染 */ }
    refresh();
    // 作品页切换时同步评分与评论
    window.addEventListener('hashchange', () => {
      window.setTimeout(() => {
        if (OP() && OP().getView && OP().getView() === 'work') trackWorkView();
        refresh();
      }, 30);
    });
    window.setTimeout(() => {
      if (OP() && OP().getView && OP().getView() === 'work') trackWorkView();
    }, 600);
  }

  window.OPAccount = {
    openAuth: openAuth,
    openAccount: openAccount,
    openAgreement: openAgreement,
    openComments: openComments,
    openProfile: openProfile,
    openDash: openDash,
    refresh: refresh,
    trackWorkView: trackWorkView,
    closeAll: closeAllModals
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    window.setTimeout(init, 0);
  }
})();
