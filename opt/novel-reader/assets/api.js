/* ===== 数据共享桥接：目录与正文分离（按需加载） =====
   账号体系：登录态由服务端 session cookie 维持；window.AUTH 镜像当前账号与角色。
   角色：null（未登录）/ 'regular'（普通用户，仅浏览+评分）/ 'certified'（认证管理员）/ 'initial'（初始管理员）。
   所有写操作（保存作品/公告/清空评分）不再携带 token，依赖同源 session cookie 自动带上。 */
window.AUTH = { username: null, role: null, uid: null, author: null, author_request: null, allWorks: false,
                agreement: null, agreement_version: null, agreement_ok: true,
                created_at: null, must_change_pw: false, profile: { featured: [] } };
window.SKD = (function () {
  const API = '/api';

  // 拉取当前登录态（服务端依据 session 返回 {username, role}）
  async function me() {
    try {
      const r = await fetch(API + '/me', { cache: 'no-store' });
      if (r.ok) {
        const d = await r.json().catch(() => null);
        if (d && d.username) {
          window.AUTH.username = d.username;
          window.AUTH.role = d.role;
          window.AUTH.uid = d.uid || null;
          window.AUTH.author = d.author || null;
          window.AUTH.author_request = d.author_request || null;
          window.AUTH.allWorks = d.allWorks === true;
          window.AUTH.agreement = d.agreement || null;
          window.AUTH.agreement_version = d.agreement_version || null;
          window.AUTH.agreement_ok = d.agreement_ok !== false;   // 仅服务端明确 false 才视为未签署
          window.AUTH.created_at = d.created_at || null;
          // 管理员批准过找回请求：当前密码是管理员见过的临时密码，登录后要立刻改掉
          window.AUTH.must_change_pw = d.must_change_pw === true;
          window.AUTH.profile = (d.profile && typeof d.profile === 'object')
            ? d.profile : { featured: [] };
          return d;
        }
      }
    } catch (e) {}
    window.AUTH.username = null;
    window.AUTH.role = null;
    window.AUTH.uid = null;
    window.AUTH.author = null;
    window.AUTH.author_request = null;
    window.AUTH.allWorks = false;
    window.AUTH.agreement = null;
    window.AUTH.agreement_version = null;
    window.AUTH.agreement_ok = true;
    window.AUTH.created_at = null;
    window.AUTH.must_change_pw = false;
    window.AUTH.profile = { featured: [] };
    return null;
  }
  // 创作者协议：读取当前版本条款与本人签署状态
  async function agreement() {
    try {
      const r = await fetch(API + '/agreement', { cache: 'no-store' });
      return await r.json().catch(() => null);
    } catch (e) { return null; }
  }
  // 创作者协议：签署当前版本（服务端记录账号、版本、时间）
  async function acceptAgreement() {
    try {
      const r = await fetch(API + '/agreement/accept', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      return await r.json().catch(() => ({ ok: false }));
    } catch (e) { return { ok: false }; }
  }
  async function register(username, password) {
    try {
      const r = await fetch(API + '/register', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password })
      });
      return await r.json().catch(() => ({ ok: false, error: '网络错误' }));
    } catch (e) { return { ok: false, error: '网络错误' }; }
  }
  async function login(username, password) {
    try {
      const r = await fetch(API + '/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password })
      });
      return await r.json().catch(() => ({ ok: false, error: '网络错误' }));
    } catch (e) { return { ok: false, error: '网络错误' }; }
  }
  async function logout() {
    try {
      const r = await fetch(API + '/logout', { method: 'POST' });
      return (await r.json().catch(() => ({ ok: false }))).ok;
    } catch (e) { return false; }
  }
  // 找回密码：提交请求（公开，未登录也能发）。服务端对外话术统一，不透露账号是否存在。
  async function pwRequest(username, note) {
    try {
      const r = await fetch(API + '/pw-request', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, note: note || '' })
      });
      const d = await r.json().catch(() => ({ ok: false }));
      return Object.assign({ status: r.status }, d || {});
    } catch (e) { return { ok: false, status: 0, error: '网络错误' }; }
  }
  // 本人改密（要求当前密码）。用于消除管理员批准找回时发的一次性临时密码。
  async function changePassword(oldPassword, newPassword) {
    try {
      const r = await fetch(API + '/password-change', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ old_password: oldPassword, new_password: newPassword })
      });
      const d = await r.json().catch(() => ({ ok: false }));
      return Object.assign({ status: r.status }, d || {});
    } catch (e) { return { ok: false, status: 0, error: '网络错误' }; }
  }
  // q 可选：按 UID 或用户名检索（服务端做包含匹配，不区分大小写）
  async function adminAccounts(q) {
    try {
      const qs = q ? ('?q=' + encodeURIComponent(q)) : '';
      const r = await fetch(API + '/admin-accounts' + qs, { cache: 'no-store' });
      return await r.json().catch(() => ({ ok: false }));
    } catch (e) { return { ok: false }; }
  }
  async function setAccountRole(target, action) {
    try {
      const r = await fetch(API + '/admin-account-role', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target, action })
      });
      return await r.json().catch(() => ({ ok: false }));
    } catch (e) { return { ok: false }; }
  }
  // 认证管理员：设置 / 修改自己的作者笔名（立即生效，不再经初始管理员审批）
  // 服务端会把该笔名下已发布的作品一并改挂到新笔名，并在笔名冲突时返回 409。
  async function setAuthorName(penName) {
    try {
      const r = await fetch(API + '/author-name', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ penName })
      });
      const d = await r.json().catch(() => ({}));
      if (!d || typeof d !== 'object') return { ok: false, status: r.status };
      d.status = r.status;
      return d;
    } catch (e) { return { ok: false, status: 0 }; }
  }
  // 作者主页「作品罗列」：作者本人保存优先展示的作品（最多 3 部，顺序即展示顺序）
  async function profileFeatured(ids) {
    try {
      const r = await fetch(API + '/profile-featured', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ featured: Array.isArray(ids) ? ids : [] })
      });
      return await r.json().catch(() => ({ ok: false }));
    } catch (e) { return { ok: false, error: '网络错误' }; }
  }
  // 公开：按笔名读取某位作者的「作品罗列」顺序（访问他人作者主页时用）
  async function authorProfile(pen) {
    try {
      const r = await fetch(API + '/author-profile/' + encodeURIComponent(pen), { cache: 'no-store' });
      if (!r.ok) return { ok: false };
      return await r.json().catch(() => ({ ok: false }));
    } catch (e) { return { ok: false }; }
  }

  // 拉取轻量目录：window.NOVEL_DATA 的 JSON 形态（无正文）
  async function getData() {
    try {
      const r = await fetch(API + '/data', { cache: 'no-store' });
      if (!r.ok) return null;
      const d = await r.json();
      return (d && typeof d === 'object') ? d : null;
    } catch (e) { return null; }
  }

  // 拉取数据版本号：{ version: 目录+正文指纹, commentsVersion: 评论指纹 }
  // 拆成两个是为了让「只多了几条评论」不必重拉整份目录。
  async function getDataVersion() {
    try {
      const r = await fetch(API + '/data-version', { cache: 'no-store' });
      if (!r.ok) return null;
      const d = await r.json();
      if (!d || !d.version) return null;
      return { version: d.version, commentsVersion: d.commentsVersion || '' };
    } catch (e) { return null; }
  }

  // 只拉评论表（轮询发现「仅评论变化」时用，比整份目录小得多）
  async function getComments() {
    try {
      const r = await fetch(API + '/comments', { cache: 'no-store' });
      if (!r.ok) return null;
      const d = await r.json();
      return (d && typeof d.comments === 'object') ? d : null;
    } catch (e) { return null; }
  }

  // 拉取某部作品的正文：按章节顺序的 paras 数组
  async function getContent(workId) {
    try {
      const r = await fetch(API + '/content/' + encodeURIComponent(workId), { cache: 'no-store' });
      if (!r.ok) return null;
      const d = await r.json();
      return (Array.isArray(d)) ? d : null;
    } catch (e) { return null; }
  }

  // options.baseLastModified 是读取时的作品版本，过期由服务端返回 409；
  // options.allowEmptyContent 只在显式保存正文时开启，元数据保存不能顺带清空正文。
  async function saveWork(work, options) {
    try {
      const opts = options || {};
      const payload = { work };
      if (Object.prototype.hasOwnProperty.call(opts, 'baseLastModified')) {
        payload.baseLastModified = opts.baseLastModified || '';
      }
      if (Object.prototype.hasOwnProperty.call(opts, 'baseRevision')) {
        payload.baseRevision = opts.baseRevision || 0;
      }
      if (opts.allowEmptyContent === true) payload.allowEmptyContent = true;
      const r = await fetch(API + '/work/' + encodeURIComponent(work.id), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      let d = null;
      try { d = await r.json(); } catch (e) { d = null; }
      if (!r.ok) return Object.assign({ ok: false, status: r.status }, d || {});
      return { ok: true, version: (d && d.version) || null,
               lastModified: (d && d.lastModified) || '',
               revision: (d && d.revision) || 0,
               contentSaved: !d || d.contentSaved !== false };
    } catch (e) { return false; }
  }

  // 删除某部作品（增量，不动其他作品）
  async function deleteWork(workId) {
    try {
      const r = await fetch(API + '/work/' + encodeURIComponent(workId), {
        method: 'DELETE'
      });
      return r.ok;
    } catch (e) { return false; }
  }

  // 提交/修改评分：score 1-10；仅已登录账号可评（依赖 session cookie），每个账号限评一次。
  // 创作后台数据：作品评分明细 + 修改记录（服务端按身份过滤：initial 全站且含修改记录；
  // 认证作者仅本部作品的评分明细，changes 恒为空数组）
  async function dashboard() {
    try {
      const r = await fetch(API + '/dashboard', { headers: { 'Content-Type': 'application/json' } });
      if (!r.ok) return { ok: false, status: r.status };
      return await r.json();
    } catch (e) { return { ok: false }; }
  }

  async function rateWork(workId, score) {
    try {
      const r = await fetch(API + '/rate/' + encodeURIComponent(workId), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ score })
      });
      if (r.status === 409) {
        const d = await r.json().catch(() => null);
        return { ok: false, status: 409, error: (d && d.error) || 'already rated', mine: d && d.mine };
      }
      if (!r.ok) return { ok: false, status: r.status };
      return await r.json();
    } catch (e) { return { ok: false }; }
  }

  // 清空某作品的全部评分记录（仅管理员，依赖 session）
  async function clearRating(workId) {
    try {
      const r = await fetch(API + '/rate/' + encodeURIComponent(workId) + '/clear', {
        method: 'POST'
      });
      if (!r.ok) return { ok: false, status: r.status };
      return await r.json();
    } catch (e) { return { ok: false }; }
  }

  // 发表评论（仅已登录账号，依赖 session）
  async function addComment(workId, text) {
    try {
      const r = await fetch(API + '/comment/' + encodeURIComponent(workId), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text })
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) return Object.assign({ ok: false, status: r.status }, d || {});
      return Object.assign({ ok: true, status: r.status }, d || {});
    } catch (e) { return { ok: false, status: 0 }; }
  }
  // 删除评论（本人自己的，或初始管理员删任意）
  async function delComment(workId, cid) {
    try {
      const r = await fetch(API + '/comment/' + encodeURIComponent(workId) + '/' + encodeURIComponent(cid), {
        method: 'DELETE'
      });
      const d = await r.json().catch(() => null);
      if (!r.ok) return Object.assign({ ok: false, status: r.status }, d || {});
      return Object.assign({ ok: true, status: r.status }, d || {});
    } catch (e) { return { ok: false, status: 0 }; }
  }

  // 兼容旧接口：整份推送（后端拆分写目录 + 全部正文）
  async function saveData(obj) {
    try {
      const r = await fetch(API + '/data', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: obj })
      });
      return r.ok;
    } catch (e) { return false; }
  }

  // 站内搜索：作品级（书名/作者/简介）+ 章节级（短篇集里的单篇）。
  // 服务端把命中摘要与高亮区间算好下发（snippet + hits），前端不做文本检索，
  // 免得在转义后的 HTML 实体中间插入 <mark>。限流 90 次/分，超了返回 429 + error。
  async function search(q) {
    try {
      const r = await fetch(API + '/search?q=' + encodeURIComponent(q), { cache: 'no-store' });
      const d = await r.json().catch(() => null);
      if (!r.ok) {
        return Object.assign({ ok: false, status: r.status }, d || {});
      }
      return Object.assign({ ok: true, status: r.status }, d || {});
    } catch (e) { return { ok: false, status: 0 }; }
  }

  return {
    me, register, login, logout, adminAccounts, setAccountRole, agreement, acceptAgreement,
    pwRequest, changePassword,
    setAuthorName, profileFeatured, authorProfile,
    getData, getDataVersion, getComments, getContent, saveWork, deleteWork, saveData,
    rateWork, clearRating, dashboard, search,
    addComment, delComment
  };
})();
