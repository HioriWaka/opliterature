/* =====================================================================
   OP 文学社 · 账号 / 权限 / 协议 / 读者数据
   纯前端实现：账号表、会话、角色、笔名归属、协议签署、评分与评论
   全部落在 localStorage，不依赖服务器。
   角色：initial（初始管理员）/ certified（认证管理员）/ regular（普通用户）
   ===================================================================== */
(function () {
  'use strict';

  const SITE = window.OP_SITE || { accounts: {}, agreement: {}, comments: {}, demoPassword: 'op2026' };

  const LS = {
    accounts: 'op-novel.accounts.v1',
    session: 'op-novel.session.v1',
    comments: 'op-novel.comments.v1',
    ratings: 'op-novel.ratings.v1',
    changelog: 'op-novel.changelog.v1'
  };

  const ROLE_LABEL = { initial: '初始管理员', certified: '认证管理员', regular: '普通用户' };
  const USERNAME_RE = /^[A-Za-z0-9_\u4e00-\u9fa5]{3,32}$/;
  const PROFILE_FEATURED_MAX = 3;
  const ITERATIONS = 150000;

  /* ---------------- 存储 ---------------- */
  function readJSON(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return parsed == null ? fallback : parsed;
    } catch (err) {
      return fallback;
    }
  }

  function writeJSON(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch (err) {
      return false;
    }
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  let accounts = null;
  let comments = null;
  let ratings = null;
  let changelog = null;

  function ensureAccounts() {
    if (accounts) return accounts;
    const stored = readJSON(LS.accounts, null);
    if (stored && typeof stored === 'object' && Object.keys(stored).length) {
      accounts = stored;
    } else {
      accounts = clone(SITE.accounts || {});
      writeJSON(LS.accounts, accounts);
    }
    return accounts;
  }

  function ensureComments() {
    if (comments) return comments;
    const stored = readJSON(LS.comments, null);
    comments = stored && typeof stored === 'object' ? stored : clone(SITE.comments || {});
    writeJSON(LS.comments, comments);
    return comments;
  }

  function ensureRatings() {
    if (ratings) return ratings;
    const stored = readJSON(LS.ratings, null);
    ratings = stored && typeof stored === 'object' ? stored : {};
    return ratings;
  }

  function ensureChangelog() {
    if (changelog) return changelog;
    const stored = readJSON(LS.changelog, null);
    changelog = stored && Array.isArray(stored.entries) ? stored : { entries: [] };
    return changelog;
  }

  function saveAccounts() { writeJSON(LS.accounts, accounts); }
  function saveComments() { writeJSON(LS.comments, comments); }
  function saveRatings() { writeJSON(LS.ratings, ratings); }
  function saveChangelog() { writeJSON(LS.changelog, changelog); }

  /* ---------------- 时间 / UID ---------------- */
  function pad(n, width) {
    return String(n).padStart(width || 2, '0');
  }

  function nowText(date) {
    const d = date || new Date();
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
      ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }

  function makeUid(createdAt) {
    const d = new Date(String(createdAt || nowText()).replace(/-/g, '/'));
    const valid = !isNaN(d.getTime()) ? d : new Date();
    const prefix = String(valid.getFullYear()).slice(2) +
      pad(valid.getMonth() + 1) + pad(valid.getDate());
    let seq = 0;
    Object.keys(accounts || {}).forEach((name) => {
      const uid = (accounts[name] || {}).uid || '';
      if (uid.indexOf(prefix) === 0) {
        const n = parseInt(uid.slice(prefix.length), 10);
        if (!isNaN(n) && n > seq) seq = n;
      }
    });
    return prefix + pad(seq + 1, 3);
  }

  /* ---------------- 口令哈希（PBKDF2-SHA256） ---------------- */
  function toHex(buffer) {
    return Array.prototype.map.call(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, '0')).join('');
  }

  function fromHex(hex) {
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i += 1) out[i] = parseInt(hex.substr(i * 2, 2), 16);
    return out;
  }

  function randomSalt() {
    const bytes = new Uint8Array(16);
    if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(bytes);
    else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
    return toHex(bytes.buffer);
  }

  function hasSubtle() {
    return !!(window.crypto && window.crypto.subtle && window.crypto.subtle.deriveBits);
  }

  async function derive(password, saltHex, iterations) {
    const key = await window.crypto.subtle.importKey('raw', new TextEncoder().encode(String(password)),
      'PBKDF2', false, ['deriveBits']);
    const bits = await window.crypto.subtle.deriveBits({
      name: 'PBKDF2', salt: fromHex(saltHex), iterations: iterations, hash: 'SHA-256'
    }, key, 256);
    return toHex(bits);
  }

  async function hashPassword(password) {
    if (!hasSubtle()) return 'plain$' + SITE.demoPassword;
    const salt = randomSalt();
    const hash = await derive(password, salt, ITERATIONS);
    return 'pbkdf2$' + ITERATIONS + '$' + salt + '$' + hash;
  }

  async function verifyPassword(account, password) {
    const stored = String((account && account.pw) || '');
    const parts = stored.split('$');
    if (parts[0] === 'pbkdf2' && parts.length === 4) {
      if (!hasSubtle()) return account.seeded === true && String(password) === SITE.demoPassword;
      try {
        const hash = await derive(password, parts[2], parseInt(parts[1], 10) || ITERATIONS);
        return hash === parts[3];
      } catch (err) {
        return false;
      }
    }
    if (parts[0] === 'plain') return String(password) === parts[1];
    return false;
  }

  /* ---------------- 会话 / 权限 ---------------- */
  const AUTH = {
    username: null,
    role: null,
    uid: null,
    author: null,
    allWorks: false,
    agreement: null,
    agreementVersion: null,
    agreementOk: true,
    createdAt: null,
    profile: { featured: [] }
  };

  const listeners = [];

  function onChange(fn) {
    if (typeof fn === 'function') listeners.push(fn);
  }

  function emit() {
    listeners.forEach((fn) => {
      try { fn(AUTH); } catch (err) { /* 忽略单个订阅者异常 */ }
    });
  }

  function currentAgreement() {
    return SITE.agreement || { version: '2026-09-27', title: '创作者内容责任协议', sections: [] };
  }

  function accountOf(username) {
    ensureAccounts();
    if (!username) return null;
    return accounts[username] || null;
  }

  function refreshAuth() {
    const name = readJSON(LS.session, null);
    const account = name && accountOf(name.username ? name.username : name);
    if (!account) {
      AUTH.username = null;
      AUTH.role = null;
      AUTH.uid = null;
      AUTH.author = null;
      AUTH.allWorks = false;
      AUTH.agreement = null;
      AUTH.agreementVersion = null;
      AUTH.agreementOk = true;
      AUTH.createdAt = null;
      AUTH.profile = { featured: [] };
      return AUTH;
    }
    AUTH.username = name.username ? name.username : name;
    AUTH.role = account.role || 'regular';
    AUTH.uid = account.uid || '';
    AUTH.author = account.author || null;
    AUTH.allWorks = account.allWorks === true;
    AUTH.agreement = account.agreement || null;
    AUTH.agreementVersion = currentAgreement().version;
    AUTH.agreementOk = !!(account.agreement && account.agreement.version === AUTH.agreementVersion);
    AUTH.createdAt = account.created_at || '';
    AUTH.profile = account.profile && Array.isArray(account.profile.featured)
      ? account.profile : { featured: [] };
    return AUTH;
  }

  function isWriter() {
    return AUTH.role === 'initial' || (AUTH.role === 'certified' && !!AUTH.author);
  }

  function canWriteSite() {
    return isWriter();
  }

  /**
   * 与后端 can_edit_work 对齐：
   * initial 全部可编辑（需签署当期协议）
   * certified 需签署协议；已授予全站权限则全部可编辑；否则仅本人创建 / 本人笔名下作品
   */
  function canEditWork(work) {
    if (AUTH.username && AUTH.agreementOk === false &&
      (AUTH.role === 'initial' || (AUTH.role === 'certified' && !!AUTH.author))) return false;
    if (AUTH.role === 'initial') return true;
    if (!AUTH.username) return false;
    if (AUTH.role !== 'certified') return false;
    if (AUTH.allWorks) return true;
    if (!work) return !!AUTH.author;
    if (work.creator && work.creator === AUTH.username) return true;
    return !!(AUTH.author && work.author === AUTH.author);
  }

  function agreementRequired() {
    return !!AUTH.username && AUTH.agreementOk === false &&
      (AUTH.role === 'initial' || (AUTH.role === 'certified' && !!AUTH.author));
  }

  function worksOfAccount(username, account) {
    const works = (window.OP && window.OP.works) || [];
    const acc = account || accountOf(username);
    const pen = acc ? acc.author : null;
    if (!username && !pen) return [];
    return works.filter((w) => (username && w.creator === username) || (pen && w.author === pen));
  }

  /* ---------------- 账号操作 ---------------- */
  let busy = false;

  function rateLimited() {
    return false;
  }

  async function register(username, password) {
    ensureAccounts();
    const name = String(username || '').trim();
    const pwd = String(password || '');
    if (!USERNAME_RE.test(name)) return { ok: false, error: '用户名需 3–32 位，仅限中英文、数字与下划线' };
    if (pwd.length < 6) return { ok: false, error: '密码至少 6 位' };
    if (accounts[name]) return { ok: false, error: '该用户名已被注册' };
    const created = nowText();
    accounts[name] = {
      pw: await hashPassword(pwd),
      role: 'regular',
      created_at: created,
      uid: makeUid(created),
      author: null,
      allWorks: false,
      agreement: null,
      profile: { featured: [] }
    };
    saveAccounts();
    appendChange('', '', 'register', '注册账号 ' + name);
    return { ok: true, username: name, role: 'regular' };
  }

  async function login(username, password) {
    if (busy) return { ok: false, error: '正在处理，请稍候' };
    if (rateLimited()) return { ok: false, error: '尝试过于频繁，请稍后再试' };
    ensureAccounts();
    const name = String(username || '').trim();
    const account = accounts[name];
    if (!account) return { ok: false, error: '用户名或密码不正确' };
    busy = true;
    let match = false;
    try {
      match = await verifyPassword(account, password);
    } finally {
      busy = false;
    }
    if (!match) return { ok: false, error: '用户名或密码不正确' };
    writeJSON(LS.session, { username: name });
    refreshAuth();
    emit();
    return { ok: true, username: name, role: AUTH.role };
  }

  function logout() {
    try { localStorage.removeItem(LS.session); } catch (err) { /* ignore */ }
    refreshAuth();
    emit();
    return true;
  }

  function listAccounts(query) {
    ensureAccounts();
    const q = String(query || '').trim().toLowerCase();
    return Object.keys(accounts).map((name) => {
      const acc = accounts[name];
      return {
        username: name,
        uid: acc.uid || '',
        role: acc.role || 'regular',
        author: acc.author || null,
        allWorks: acc.allWorks === true,
        createdAt: acc.created_at || '',
        agreement: acc.agreement || null
      };
    }).filter((acc) => {
      if (!q) return true;
      return acc.username.toLowerCase().indexOf(q) >= 0 ||
        acc.uid.toLowerCase().indexOf(q) >= 0 ||
        String(acc.author || '').toLowerCase().indexOf(q) >= 0;
    }).sort((a, b) => String(a.uid).localeCompare(String(b.uid)));
  }

  function setAccountRole(target, action) {
    if (AUTH.role !== 'initial') return { ok: false, error: '只有初始管理员可以变更角色' };
    ensureAccounts();
    const acc = accounts[target];
    if (!acc) return { ok: false, error: '账号不存在' };
    if (acc.role === 'initial') return { ok: false, error: '初始管理员不可变更' };
    if (action === 'grant') acc.role = 'certified';
    else if (action === 'revoke') { acc.role = 'regular'; acc.allWorks = false; }
    else if (action === 'allWorks-grant') { acc.allWorks = true; if (acc.role !== 'certified') acc.role = 'certified'; }
    else if (action === 'allWorks-revoke') acc.allWorks = false;
    else return { ok: false, error: '未知操作' };
    saveAccounts();
    appendChange('', '', 'account', '账号 ' + target + ' 权限变更为 ' + action);
    refreshAuth();
    emit();
    return { ok: true, account: accounts[target] };
  }

  function penOwner(pen, exceptUser) {
    ensureAccounts();
    const key = String(pen || '').trim();
    if (!key) return null;
    return Object.keys(accounts).find((name) =>
      name !== exceptUser && accounts[name].author === key) || null;
  }

  function setAuthorName(pen) {
    if (AUTH.role !== 'initial' && AUTH.role !== 'certified') {
      return { ok: false, error: '仅认证管理员及以上可设置笔名' };
    }
    ensureAccounts();
    const acc = accounts[AUTH.username];
    if (!acc) return { ok: false, error: '账号不存在' };
    const name = String(pen || '').trim();
    if (!name) return { ok: false, error: '笔名不能为空' };
    if (name.length > 24) return { ok: false, error: '笔名最多 24 个字符' };
    if (penOwner(name, AUTH.username)) return { ok: false, error: '该笔名已被占用' };
    const works = (window.OP && window.OP.works) || [];
    if (!acc.author) {
      const orphan = works.find((w) => w.author === name && w.creator && w.creator !== AUTH.username);
      if (orphan) return { ok: false, error: '该笔名下已有作品，请先联系初始管理员' };
    }
    const previous = acc.author;
    acc.author = name;
    if (previous && previous !== name) {
      works.forEach((w) => { if (w.creator === AUTH.username && w.author === previous) w.author = name; });
      if (window.OP && window.OP.persist) window.OP.persist();
    }
    saveAccounts();
    appendChange('', '', 'account', '笔名设置为 ' + name);
    refreshAuth();
    emit();
    return { ok: true, author: name };
  }

  function acceptAgreement() {
    if (!AUTH.username) return { ok: false, error: '请先登录' };
    ensureAccounts();
    const acc = accounts[AUTH.username];
    if (!acc) return { ok: false, error: '账号不存在' };
    const ag = currentAgreement();
    acc.agreement = { version: ag.version, accepted_at: nowText(), username: AUTH.username };
    saveAccounts();
    appendChange('', '', 'agreement', '签署创作者协议 ' + ag.version);
    refreshAuth();
    emit();
    return { ok: true };
  }

  function setFeatured(ids) {
    if (!AUTH.username) return { ok: false, error: '请先登录' };
    ensureAccounts();
    const acc = accounts[AUTH.username];
    if (!acc) return { ok: false, error: '账号不存在' };
    const list = (Array.isArray(ids) ? ids : []).slice(0, PROFILE_FEATURED_MAX);
    acc.profile = acc.profile || { featured: [] };
    acc.profile.featured = list;
    saveAccounts();
    refreshAuth();
    emit();
    return { ok: true, featured: list };
  }

  /* ---------------- 评分 ---------------- */
  function baseRating(work) {
    const count = work.ratingCount || 0;
    const avg = work.ratingAvg || 0;
    return { count: count, sum: Math.round(count * avg * 10) / 10 };
  }

  function storeKey(workId) {
    return 'u:' + (AUTH.username || '');
  }

  function ratingOf(work) {
    ensureRatings();
    const mine = ratings[work.id] || {};
    const base = baseRating(work);
    const mineScore = mine[storeKey(work.id)];
    const extraCount = Object.keys(mine).length;
    const count = base.count + extraCount;
    const sum = base.sum + Object.keys(mine).reduce((acc, key) => acc + (mine[key] || 0), 0);
    return {
      count: count,
      sum: sum,
      avg: count ? Math.round((sum / count) * 10) / 10 : 0,
      mine: typeof mineScore === 'number' ? mineScore : 0
    };
  }

  function rate(workId, score) {
    if (!AUTH.username) return { ok: false, error: '登录后才能评分' };
    const value = Math.round(Number(score));
    if (!(value >= 1 && value <= 10)) return { ok: false, error: '评分需在 1–10 之间' };
    ensureRatings();
    ratings[workId] = ratings[workId] || {};
    ratings[workId][storeKey(workId)] = value;
    saveRatings();
    const work = (window.OP && window.OP.workById) ? window.OP.workById(workId) : null;
    appendChange(workId, work ? work.title : '', 'rate', '评分为 ' + value + ' 分');
    if (work) {
      const r = ratingOf(work);
      work.ratingCount = r.count;
      work.ratingAvg = r.avg;
      if (window.OP && window.OP.persist) window.OP.persist();
    }
    emit();
    return { ok: true, rating: ratingOf(work || { id: workId }) };
  }

  /* ---------------- 评论 ---------------- */
  function commentsFor(workId) {
    ensureComments();
    return (comments[workId] || []).slice();
  }

  function addComment(workId, text) {
    if (!AUTH.username) return { ok: false, error: '登录后才能评论' };
    const body = String(text || '').trim();
    if (!body) return { ok: false, error: '评论不能为空' };
    if (body.length > 500) return { ok: false, error: '评论最多 500 字' };
    ensureComments();
    const entry = {
      id: Math.random().toString(16).slice(2, 14),
      user: AUTH.username,
      text: body,
      ts: nowText()
    };
    comments[workId] = comments[workId] || [];
    comments[workId].push(entry);
    saveComments();
    const work = (window.OP && window.OP.workById) ? window.OP.workById(workId) : null;
    appendChange(workId, work ? work.title : '', 'comment', '发表评论');
    emit();
    return { ok: true, comment: entry };
  }

  function deleteComment(workId, cid) {
    if (!AUTH.username) return { ok: false, error: '请先登录' };
    ensureComments();
    const list = comments[workId] || [];
    const target = list.find((c) => c.id === cid);
    if (!target) return { ok: false, error: '评论不存在' };
    if (target.user !== AUTH.username && AUTH.role !== 'initial') {
      return { ok: false, error: '只能删除自己的评论' };
    }
    comments[workId] = list.filter((c) => c.id !== cid);
    saveComments();
    emit();
    return { ok: true };
  }

  /* ---------------- 修改记录 ---------------- */
  function appendChange(workId, title, action, detail, fields) {
    ensureChangelog();
    const next = changelog.entries.reduce((max, e) => Math.max(max, e.id || 0), 0) + 1;
    changelog.entries.push({
      id: next,
      ts: nowText(),
      user: AUTH.username || '未登录',
      work_id: workId || '',
      title: title || '',
      action: action || 'update',
      detail: detail || '',
      fields: Array.isArray(fields) ? fields.slice() : []
    });
    saveChangelog();
  }

  function changelogEntries() {
    ensureChangelog();
    const list = changelog.entries.slice();
    if (AUTH.role === 'initial') return list;
    if (AUTH.role !== 'certified') return [];
    const mine = worksOfAccount(AUTH.username).map((w) => w.id);
    return list.filter((e) => e.user === AUTH.username || mine.indexOf(e.work_id) >= 0);
  }

  /* ---------------- 对外 ---------------- */
  const ready = (function () {
    ensureAccounts();
    refreshAuth();
    const session = readJSON(LS.session, null);
    return Promise.resolve(session);
  })();

  window.OPAuth = {
    ready: ready,
    auth: AUTH,
    ROLE_LABEL: ROLE_LABEL,
    PASSWORD_HINT: SITE.demoPassword || 'op2026',
    currentAgreement: currentAgreement,
    accountOf: accountOf,
    refreshAuth: refreshAuth,
    onChange: onChange,
    isWriter: isWriter,
    canWriteSite: canWriteSite,
    canEditWork: canEditWork,
    agreementRequired: agreementRequired,
    register: register,
    login: login,
    logout: logout,
    listAccounts: listAccounts,
    setAccountRole: setAccountRole,
    setAuthorName: setAuthorName,
    acceptAgreement: acceptAgreement,
    setFeatured: setFeatured,
    worksOfAccount: worksOfAccount,
    ratingOf: ratingOf,
    rate: rate,
    commentsFor: commentsFor,
    addComment: addComment,
    deleteComment: deleteComment,
    appendChange: appendChange,
    changelogEntries: changelogEntries,
    nowText: nowText
  };
})();
