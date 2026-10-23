// ACGN Tag 大师 —— 公共核心（四个页面共用）
window.TAG = (function () {
  "use strict";

  // 与后端 CATEGORY_META 对应（人设八维度）
  const CAT_META = {
    "性格": { color: "#f09199", emoji: "🧠" },
    "外貌": { color: "#5b8def", emoji: "👁️" },
    "身份": { color: "#9b6dff", emoji: "🎭" },
    "背景": { color: "#e9a23b", emoji: "📜" },
    "能力": { color: "#1fa85a", emoji: "✨" },
    "关系": { color: "#e0344a", emoji: "🔗" },
    "性向": { color: "#12b3a8", emoji: "🌈" },
    "萌点": { color: "#ff7eb6", emoji: "💗" },
    "缺陷": { color: "#8e8ea0", emoji: "⚠️" },
  };

  // API 基址：默认「同源」——页面从哪儿来，接口就打到哪儿。
  // 这样部署到任意域名 / 端口（本机 5000、服务器 8087、Nginx 反代…）都自动成立，
  // 不再依赖写死的端口，也不会出现「页面在云端、接口打到本机」的情况。
  //
  // 需要指向别处时用下面两种方式之一覆盖（优先级：window.__API_BASE__ > meta 标签）：
  //   <meta name="api-base" content="http://127.0.0.1:5000">
  //   <script>window.__API_BASE__ = "http://127.0.0.1:5000";</script>
  // 只有在 file:// 直接双击打开（页面本身没有后端源）时，才回退到本机 5000。
  const API_BASE = (function () {
    const metaEl = typeof document.querySelector === "function"
      ? document.querySelector('meta[name="api-base"]')
      : null;
    const override = window.__API_BASE__ || (metaEl && metaEl.getAttribute("content"));
    if (override) return String(override).replace(/\/+$/, "");
    return /^https?:$/.test(location.protocol) ? "" : "http://127.0.0.1:5000";
  })();

  // 站点前缀（子路径部署时后端注入，如 /tagbattle），用于页面内跳转：T.url("/multi")
  // API_BASE 若被显式覆盖成完整 URL，则跳转仍走站点自身路径。
  const BASE = /^https?:\/\//.test(API_BASE) && location.protocol !== "file:" ? "" : API_BASE;
  const url = (p) => BASE + p;

  const $ = (id) => document.getElementById(id);
  const has = (id) => !!$(id);

  // 空值保护：单个元素缺失不会中断整条渲染流程
  function show(id, display) {
    const el = $(id);
    if (el) el.style.display = display;
  }

  function escHtml(s) {
    return (s || "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  }

  function shade(hex, amt = -28) {
    const n = parseInt(hex.slice(1), 16);
    let r = (n >> 16) + amt, g = ((n >> 8) & 0xff) + amt, b = (n & 0xff) + amt;
    r = Math.max(0, Math.min(255, r)); g = Math.max(0, Math.min(255, g)); b = Math.max(0, Math.min(255, b));
    return "#" + ((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1);
  }

  function bump(el) {
    el.classList.add("bump");
    setTimeout(() => el.classList.remove("bump"), 200);
  }

  // 多人模式：选项下方展示已选择该选项的成员名单，自己高亮
  // voters 元素为 {name, confirmed}：confirmed=true 才计入票数，名字后带绿色对勾；
  // confirmed=false 是「预选择」，用虚线弱化显示，与已确认区分开。
  function renderVoters(side, voters, myName) {
    const el = $("voters-" + side);
    if (!el) return;
    if (!Array.isArray(voters)) {
      el.innerHTML = "";
      el.classList.remove("show");
      return;
    }
    if (!voters.length) {
      el.innerHTML = '<span class="vn-empty">暂无选择</span>';
      el.classList.add("show");
      return;
    }
    el.innerHTML = voters
      .map((v) => {
        // 兼容旧格式（直接给字符串），视为已确认
        const name = typeof v === "string" ? v : v.name;
        const confirmed = typeof v === "string" ? true : v.confirmed !== false;
        const cls = "vn" + (myName && name === myName ? " me" : "") + (confirmed ? "" : " pending");
        const tail = confirmed ? '<b class="ok">✓</b>' : '<i class="wait">待确认</i>';
        return `<span class="${cls}">${escHtml(name)}${tail}</span>`;
      })
      .join("");
    el.classList.add("show");
  }

  // 渲染单张对决卡。votersCfg 为 null 时不显示名单（单人模式）
  function setCard(side, opt, votersCfg) {
    const meta = CAT_META[opt.category] || { color: "#f09199", emoji: "❓" };
    const cover = $("cover-" + side);
    if (cover) cover.style.background = `linear-gradient(135deg, ${meta.color}, ${shade(meta.color)})`;
    $("cat-" + side).textContent = opt.category;
    $("emoji-" + side).textContent = meta.emoji;
    $("name-" + side).textContent = opt.name;
    $("desc-" + side).textContent = opt.description;

    const exEl = $("examples-" + side);
    if (exEl) {
      if (opt.examples) {
        exEl.textContent = "🎭 代表角色：" + opt.examples;
        exEl.classList.add("show");
      } else {
        exEl.textContent = "";
        exEl.classList.remove("show");
      }
    }

    $("state-" + side).textContent = "";
    $("state-" + side).className = "card-state-label";
    renderVoters(side, votersCfg ? opt.voters : null, votersCfg ? votersCfg.myName : "");

    const crown = $("crown-" + side);
    if (crown) {
      if (opt.is_champion) crown.classList.add("show");
      else crown.classList.remove("show");
    }
    const card = $("card-" + side);
    card.classList.remove("state-correct", "state-wrong", "state-winner", "locked");
    $("overlay-" + side).classList.remove("flash");
    card._id = opt.id;
  }

  function renderPair(state, votersCfg) {
    setCard("left", state.options[0], votersCfg);
    setCard("right", state.options[1], votersCfg);
    $("st-round").textContent = state.round;
    $("st-total").textContent = state.total;
    if (state.pool_size !== undefined) $("st-pool").textContent = state.pool_size;
    if (state.champion_streak !== undefined) $("st-streak").textContent = state.champion_streak;
  }

  function showFinal(final, onRestart) {
    $("go-title").textContent = "最终答案";
    $("go-tag").textContent = final.name;
    $("go-desc").textContent = final.description;
    const gx = $("go-examples");
    if (gx) gx.textContent = final.examples ? "🎭 代表角色：" + final.examples : "";
    $("go-stats").innerHTML =
      `卫冕 <strong>${final.streak}</strong> 轮 · 击败 <strong>${final.defeated}</strong> 个对手<br>` +
      `分类：<strong>${final.category}</strong>`;
    if (final.top_picks && final.top_picks.length) {
      $("go-tip").textContent = "最常保留的 tag：" + final.top_picks.map((p) => `${p.name} ×${p.count}`).join("，");
      $("go-tip").classList.add("show");
    } else {
      $("go-tip").classList.remove("show");
    }
    const btn = $("go-restart");
    if (btn && onRestart) btn.onclick = onRestart;
    $("modal-overlay").classList.add("show");
  }

  /** 关闭结算弹窗（多人模式「再来一局」时复用当前页面，不跳转） */
  function hideFinal() {
    const ov = $("modal-overlay");
    if (ov) ov.classList.remove("show");
  }

  function mpApi(path, method, body) {
    return fetch(path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    }).then((r) => (r.ok ? r.json() : r.json().then((e) => Promise.reject(e))));
  }

  // 房间信息跨页面共享（multi -> play）
  const Room = {
    KEY: "tagbattle.room",
    get() {
      try { return JSON.parse(localStorage.getItem(this.KEY) || "null"); } catch (e) { return null; }
    },
    set(o) { localStorage.setItem(this.KEY, JSON.stringify(o)); },
    clear() { localStorage.removeItem(this.KEY); },
  };

  // 生成分类勾选框（不依赖服务端模板渲染）
  function buildChecks(wrapId, cls) {
    const wrap = $(wrapId);
    if (!wrap) return;
    wrap.innerHTML = Object.keys(CAT_META)
      .map((c) => `<label><input type="checkbox" class="${cls}" value="${c}" checked /> ${c}</label>`)
      .join("");
  }

  function checkedCats(cls) {
    return Array.from(document.querySelectorAll("." + cls + ":checked")).map((c) => c.value);
  }

  // 绑定「玩法说明」弹窗（各页面通用）
  function bindHelp() {
    if (has("btn-help")) $("btn-help").addEventListener("click", () => $("help-overlay").classList.add("show"));
    if (has("help-close")) $("help-close").addEventListener("click", () => $("help-overlay").classList.remove("show"));
    if (has("help-overlay")) {
      $("help-overlay").addEventListener("click", (e) => {
        if (e.target === $("help-overlay")) $("help-overlay").classList.remove("show");
      });
    }
  }

  return {
    CAT_META, API_BASE, BASE, url, $, has, show, escHtml, shade, bump,
    renderVoters, setCard, renderPair, showFinal, hideFinal, mpApi, Room,
    buildChecks, checkedCats, bindHelp,
  };
})();
