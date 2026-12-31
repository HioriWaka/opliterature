/* =====================================================================
   OP 文学社 · 账号 / 权限 / 协议 / 读者数据（接入主站 API 版）
   与主站 /assets/api.js 共用同一套 session 鉴权：
     · 账号表、角色、笔名、UID  —— GET /api/me
     · 创作者协议                —— GET /api/agreement、POST /api/agreement/accept
     · 评分                      —— POST /api/rate/<id>
     · 评论                      —— POST /api/comment/<id>、DELETE /api/comment/<id>/<cid>
     · 修改记录                  —— GET /api/dashboard
   本文件只做「一次调用 → 刷新 window.AUTH 镜像 → 通知界面」的适配，
   不再把账号落在 localStorage。写操作全部返回 Promise。
   ===================================================================== */
(function () {
  'use strict';

  const SKD = () => window.SKD || null;

  const ROLE_LABEL = { initial: '初始管理员', certified: '认证管理员', regular: '普通用户' };

  /* 镜像当前登录态，供界面同步读取（同步语义保持不变） */
  const AUTH = {
    username: null,
    role: null,
    uid: null,
    author: null,
    agreement: null,
    agreementOk: true,
    agreementVersion: null,
    createdAt: null,
    allWorks: false,
    mustChangePw: false,
    profile: { featured: [] }
  };

  let agreementDoc = null;     /* GET /api/agreement 的结果 */
  let accountCache = [];       /* GET /api/admin-accounts 的结果 */
  let changelogCache = [];     /* GET /api/dashboard 的 changes */
  let dashboardWorksCache = []; /* GET /api/dashboard 的评分明细（认证作者也可读本部作品） */
  const listeners = [];

  function onChange(fn) {
    if (typeof fn === 'function') listeners.push(fn);
  }

  function emit() {
    listeners.forEach((fn) => {
      try { fn(); } catch (err) { /* 单个订阅者出错不影响其它人 */ }
    });
  }

  /* ---------------- 登录态同步 ---------------- */
  function syncFromGlobals() {
    const src = window.AUTH || {};
    AUTH.username = src.username || null;
    AUTH.role = src.role || null;
    AUTH.uid = src.uid || null;
    AUTH.author = src.author || null;
    AUTH.agreement = src.agreement || null;
    AUTH.agreementOk = src.agreement_ok !== false;
    AUTH.agreementVersion = src.agreement_version || null;
    AUTH.createdAt = src.created_at || null;
    AUTH.allWorks = src.allWorks === true;
    AUTH.mustChangePw = src.must_change_pw === true;
    AUTH.profile = (src.profile && typeof src.profile === 'object') ? src.profile : { featured: [] };
    return AUTH;
  }

  /* 重新向服务端确认登录态；返回 Promise<AUTH> */
  async function refreshAuth() {
    const api = SKD();
    if (api) {
      try { await api.me(); } catch (err) { /* 网络异常按未登录处理 */ }
    }
    syncFromGlobals();
    try { AUTH.agreement = AUTH.agreement || null; } catch (err) { /* ignore */ }
    return AUTH;
  }

  /* ---------------- 协议 ---------------- */
  async function loadAgreement() {
    const api = SKD();
    if (!api) return agreementDoc;
    try {
      const doc = await api.agreement();
      if (doc && typeof doc === 'object') agreementDoc = doc;
    } catch (err) { /* 保留旧值 */ }
    return agreementDoc;
  }

  function currentAgreement() {
    const doc = agreementDoc || {};
    return {
      title: doc.title || '创作者内容责任协议',
      subtitle: doc.subtitle || (doc.version ? '版本 ' + doc.version : ''),
      version: doc.version || AUTH.agreementVersion || '',
      preamble: doc.preamble || '',
      sections: Array.isArray(doc.sections) ? doc.sections : []
    };
  }

  async function acceptAgreement() {
    const api = SKD();
    if (!api) return { ok: false, error: '接口未加载' };
    if (!AUTH.username) return { ok: false, error: '请先登录' };
    const res = await api.acceptAgreement();
    if (!res || res.ok !== true) {
      return { ok: false, error: (res && res.error) || '签署失败，请重试' };
    }
    await refreshAuth();
    emit();
    return { ok: true };
  }

  /* ---------------- 权限判定（与服务端 can_edit_work 保持一致） ---------------- */
  function agreementRequired() {
    return AUTH.agreementOk === false;
  }

  function isWriter() {
    return AUTH.role === 'initial' ||
      (AUTH.role === 'certified' && (!!AUTH.author || AUTH.allWorks === true));
  }

  function canWriteSite() {
    return AUTH.role === 'initial' || AUTH.allWorks === true;
  }

  function canEditWork(work) {
    if (!AUTH.username) return false;
    if (agreementRequired()) return false;
    if (AUTH.role === 'initial') return true;
    if (AUTH.role !== 'certified') return false;
    if (!work) return true;                       /* 新建作品 */
    if (AUTH.allWorks) return true;
    if (work.creator && work.creator === AUTH.username) return true;
    if (AUTH.author && work.author === AUTH.author) return true;
    return false;
  }

  function worksOfAccount(username) {
    const works = (window.OP && window.OP.state && window.OP.state.works) || [];
    const pen = AUTH.author;
    return works.filter((work) => {
      if (username && work.creator === username) return true;
      if (pen && work.author === pen) return true;
      return false;
    });
  }

  /* ---------------- 账号 ---------------- */
  async function register(username, password) {
    const api = SKD();
    if (!api) return { ok: false, error: '接口未加载' };
    const name = String(username || '').trim();
    const pwd = String(password || '');
    if (!/^[A-Za-z0-9_\u4e00-\u9fa5]{3,32}$/.test(name)) {
      return { ok: false, error: '用户名需 3–32 位，中英文 / 数字 / 下划线' };
    }
    if (pwd.length < 6) return { ok: false, error: '密码至少 6 位' };
    const res = await api.register(name, pwd);
    if (!res || res.ok !== true) {
      return { ok: false, error: (res && res.error) || '注册失败' };
    }
    return { ok: true, uid: res.uid || null };
  }

  async function login(username, password) {
    const api = SKD();
    if (!api) return { ok: false, error: '接口未加载' };
    const res = await api.login(String(username || '').trim(), String(password || ''));
    if (!res || res.ok !== true) {
      return { ok: false, error: (res && res.error) || '用户名或密码错误' };
    }
    await refreshAuth();
    emit();
    return { ok: true };
  }

  async function logout() {
    const api = SKD();
    if (api) { try { await api.logout(); } catch (err) { /* ignore */ } }
    await refreshAuth();
    accountCache = [];
    changelogCache = [];
    emit();
    return { ok: true };
  }

  /* 全站账号（仅初始管理员）；结果缓存，界面同步读取 */
  async function loadAccounts(query) {
    const api = SKD();
    if (!api || AUTH.role !== 'initial') { accountCache = []; return accountCache; }
    try {
      const res = await api.adminAccounts(query || '');
      if (res && res.ok && Array.isArray(res.accounts)) {
        accountCache = res.accounts.map((acc) => ({
          username: acc.username,
          uid: acc.uid || '',
          role: acc.role || 'regular',
          author: acc.author || '',
          allWorks: acc.allWorks === true,
          createdAt: acc.created_at || acc.createdAt || '',
          agreement: acc.agreement || null,
          agreementOk: acc.agreement_ok !== false
        }));
      } else {
        accountCache = [];
      }
    } catch (err) { accountCache = []; }
    return accountCache;
  }

  function listAccounts(query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return accountCache.slice();
    return accountCache.filter((acc) =>
      String(acc.username || '').toLowerCase().indexOf(q) >= 0 ||
      String(acc.uid || '').toLowerCase().indexOf(q) >= 0 ||
      String(acc.author || '').toLowerCase().indexOf(q) >= 0
    );
  }

  /* 界面用 'grant' | 'revoke' | 'allWorks-grant' | 'allWorks-revoke'；
     服务端接受 'grant' | 'revoke' | 'grant_all' | 'revoke_all'。 */
  const ROLE_ACTION = {
    grant: 'grant',
    revoke: 'revoke',
    'allWorks-grant': 'grant_all',
    'allWorks-revoke': 'revoke_all'
  };

  async function setAccountRole(target, action) {
    const api = SKD();
    if (!api) return { ok: false, error: '接口未加载' };
    const remote = ROLE_ACTION[action] || action;
    const res = await api.setAccountRole(target, remote);
    if (!res || res.ok !== true) {
      return { ok: false, error: (res && res.error) || '操作失败' };
    }
    await loadAccounts('');
    emit();
    return { ok: true };
  }

  async function setAuthorName(pen) {
    const api = SKD();
    if (!api) return { ok: false, error: '接口未加载' };
    const name = String(pen || '').trim();
    if (!name) return { ok: false, error: '笔名不能为空' };
    const res = await api.setAuthorName(name);
    if (!res || res.ok !== true) {
      return { ok: false, error: (res && res.error) || '保存笔名失败' };
    }
    await refreshAuth();
    if (window.OP && window.OP.reload) await window.OP.reload({ silent: true });
    emit();
    return { ok: true, author: res.author || name };
  }

  async function setFeatured(ids) {
    const api = SKD();
    if (!api) return { ok: false, error: '接口未加载' };
    const res = await api.profileFeatured(Array.isArray(ids) ? ids : []);
    if (!res || res.ok !== true) {
      return { ok: false, error: (res && res.error) || '保存失败' };
    }
    await refreshAuth();
    emit();
    return { ok: true };
  }

  async function authorProfile(pen) {
    const api = SKD();
    if (!api) return { ok: false };
    return await api.authorProfile(pen);
  }

  /* 找回密码 / 本人改密：直接复用主站同一套接口与审计。 */
  async function requestPasswordReset(username, note) {
    const api = SKD();
    if (!api || !api.pwRequest) return { ok: false, error: '接口未加载' };
    return await api.pwRequest(String(username || '').trim(), String(note || ''));
  }

  async function changePassword(oldPassword, newPassword) {
    const api = SKD();
    if (!api || !api.changePassword) return { ok: false, error: '接口未加载' };
    if (!AUTH.username) return { ok: false, error: '请先登录' };
    const res = await api.changePassword(oldPassword, newPassword);
    if (!res || res.ok !== true) {
      return { ok: false, error: (res && res.error) || '修改失败' };
    }
    await refreshAuth();
    emit();
    return { ok: true };
  }

  /* ---------------- 评分 ---------------- */
  function ratingOf(work) {
    const raters = (work && work.raters) || {};
    const name = AUTH.username;
    /* 服务端的评分键统一加 'u:' 前缀（见 app.py 的 /api/rate），兼容裸用户名 */
    let mine = 0;
    if (name) {
      if (typeof raters['u:' + name] === 'number') mine = raters['u:' + name];
      else if (typeof raters[name] === 'number') mine = raters[name];
    }
    let sum = 0;
    let count = 0;
    Object.keys(raters).forEach((key) => {
      const value = Number(raters[key]);
      if (value >= 1 && value <= 10) { sum += value; count += 1; }
    });
    if (!count && work && (work.ratingCount || work.ratingSum)) {
      count = work.ratingCount || 0;
      sum = work.ratingSum || 0;
    }
    const avg = count ? Math.round((sum / count) * 10) / 10 : 0;
    return { mine: mine || 0, count: count, avg: avg };
  }

  async function rate(workId, score) {
    const api = SKD();
    if (!api) return { ok: false, error: '接口未加载' };
    if (!AUTH.username) return { ok: false, error: '登录后才能评分' };
    const res = await api.rateWork(workId, score);
    if (!res || res.ok !== true) {
      return { ok: false, error: (res && res.error) || '评分失败' };
    }
    if (window.OP && window.OP.reload) await window.OP.reload({ silent: true });
    emit();
    return { ok: true };
  }

  /* ---------------- 评论（数据由 app.js 每次拉目录时带下来） ---------------- */
  let commentTable = {};

  function setCommentTable(table) {
    commentTable = (table && typeof table === 'object') ? table : {};
  }

  function commentsFor(workId) {
    const list = commentTable[workId];
    return Array.isArray(list) ? list.slice() : [];
  }

  async function addComment(workId, text) {
    const api = SKD();
    if (!api) return { ok: false, error: '接口未加载' };
    if (!AUTH.username) return { ok: false, error: '登录后才能评论' };
    const body = String(text || '').trim();
    if (!body) return { ok: false, error: '评论不能为空' };
    if (body.length > 500) return { ok: false, error: '评论最多 500 字' };
    const res = await api.addComment(workId, body);
    if (!res || res.ok !== true) {
      return { ok: false, error: (res && res.error) || '发表失败' };
    }
    await reloadComments();
    emit();
    return { ok: true };
  }

  async function deleteComment(workId, cid) {
    const api = SKD();
    if (!api) return { ok: false, error: '接口未加载' };
    if (!AUTH.username) return { ok: false, error: '请先登录' };
    const res = await api.delComment(workId, cid);
    if (!res || res.ok !== true) {
      return { ok: false, error: (res && res.error) || '删除失败' };
    }
    await reloadComments();
    emit();
    return { ok: true };
  }

  /* 评论随目录一起下发；这里只在写操作后同步一次 */
  async function reloadComments() {
    const api = SKD();
    if (!api) return;
    try {
      const d = await api.getData();
      if (d && Array.isArray(d.works)) {
        const table = {};
        d.works.forEach((w) => { table[w.id] = Array.isArray(w.comments) ? w.comments : []; });
        commentTable = table;
      }
    } catch (err) { /* ignore */ }
  }

  /* ---------------- 修改记录 ---------------- */
  async function loadChangelog() {
    const api = SKD();
    if (!api) { changelogCache = []; return changelogCache; }
    try {
      const res = await api.dashboard();
      if (res && res.ok) {
        changelogCache = Array.isArray(res.changes) ? res.changes.slice() : [];
        dashboardWorksCache = Array.isArray(res.works) ? res.works.slice() : [];
      } else {
        changelogCache = [];
        dashboardWorksCache = [];
      }
    } catch (err) { changelogCache = []; dashboardWorksCache = []; }
    return changelogCache;
  }

  function changelogEntries() {
    return changelogCache.slice();
  }

  function dashboardWorks() { return dashboardWorksCache.slice(); }

  async function clearRating(workId) {
    const api = SKD();
    if (!api || AUTH.role !== 'initial') return { ok: false, error: '没有操作权限' };
    const res = await api.clearRating(workId);
    if (!res || res.ok !== true) return { ok: false, error: (res && res.error) || '清空失败' };
    if (window.OP && window.OP.reload) await window.OP.reload({ silent: true, forceContent: false });
    emit();
    return { ok: true };
  }

  /* 服务端会自动记账，前端不再重复写 */
  function appendChange() { /* no-op */ }

  /* ---------------- 时间 ---------------- */
  function pad(n, width) { return String(n).padStart(width || 2, '0'); }

  function nowText(date) {
    const d = date || new Date();
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
      ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }

  /* ---------------- 对外 ---------------- */
  const ready = (async function () {
    await refreshAuth();
    await loadAgreement();
    return AUTH;
  })();

  window.OPAuth = {
    ready: ready,
    auth: AUTH,
    ROLE_LABEL: ROLE_LABEL,
    currentAgreement: currentAgreement,
    agreementRequired: agreementRequired,
    isWriter: isWriter,
    canWriteSite: canWriteSite,
    canEditWork: canEditWork,
    worksOfAccount: worksOfAccount,
    refreshAuth: refreshAuth,
    onChange: onChange,
    register: register,
    login: login,
    logout: logout,
    listAccounts: listAccounts,
    loadAccounts: loadAccounts,
    setAccountRole: setAccountRole,
    setAuthorName: setAuthorName,
    setFeatured: setFeatured,
    authorProfile: authorProfile,
    requestPasswordReset: requestPasswordReset,
    changePassword: changePassword,
    acceptAgreement: acceptAgreement,
    ratingOf: ratingOf,
    rate: rate,
    setCommentTable: setCommentTable,
    commentsFor: commentsFor,
    addComment: addComment,
    deleteComment: deleteComment,
    loadChangelog: loadChangelog,
    changelogEntries: changelogEntries,
    dashboardWorks: dashboardWorks,
    clearRating: clearRating,
    appendChange: appendChange,
    nowText: nowText,
    emit: emit
  };
})();
