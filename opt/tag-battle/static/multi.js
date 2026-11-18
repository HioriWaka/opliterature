// 多人模式 · 房间设置页（登录 / 创建 / 加入 / 成员管理 / 开始）
(function () {
  "use strict";
  const T = window.TAG;
  const $ = T.$;

  let code = null;
  let pid = null;
  let myName = "";
  let timer = null;
  let authMode = "login";

  // ── 视图切换 ──
  function view(v) {
    T.show("auth-panel", v === "auth" ? "block" : "none");
    T.show("lobby-pre", v === "pre" ? "block" : "none");
    T.show("lobby-room", v === "room" ? "block" : "none");
  }

  // 大厅/房间页的轮询间隔。原来是 1000ms，一间房里每个人每秒一次 /state，
  // 12 人房就是每分钟 720 次请求，而服务端每次都要过一遍回合状态机。
  // 这里只在大厅等待，2.5 秒足够感知「有人进来/开始游戏」，切到后台时直接停。
  const LOBBY_POLL_MS = 2500;

  function startTimer() {
    if (timer) clearInterval(timer);
    timer = setInterval(function () {
      if (document.hidden) return;   // 后台标签页不再空转
      fetchState();
    }, LOBBY_POLL_MS);
  }
  function stopTimer() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  // ── 账号 ──
  function loadMe(cb) {
    T.mpApi(`${T.API_BASE}/api/auth/me`, "GET")
      .then((r) => {
        if (r && r.logged_in) {
          myName = r.user.nickname || r.user.username;
          const un = $("user-name");
          if (un) un.textContent = `${r.user.nickname}（${r.user.username}）`;
          T.show("user-bar", "flex");
          const nick = $("mp-name");
          if (nick && !nick.value) nick.value = myName;
          cb(true);
        } else {
          T.show("user-bar", "none");
          cb(false);
        }
      })
      .catch(() => { T.show("user-bar", "none"); cb(false); });
  }

  function setAuthMode(m) {
    authMode = m;
    $("tab-login").classList.toggle("active", m === "login");
    $("tab-reg").classList.toggle("active", m === "reg");
    T.show("au-nick", m === "reg" ? "block" : "none");
    $("au-submit").textContent = m === "reg" ? "注 册" : "登 录";
    $("au-err").textContent = "";
  }

  function authSubmit() {
    const username = $("au-user").value.trim();
    const password = $("au-pass").value;
    const nickname = $("au-nick").value.trim();
    if (!username || !password) { $("au-err").textContent = "请填写账号与密码"; return; }
    $("au-err").textContent = "";
    const path = authMode === "reg" ? "/api/auth/register" : "/api/auth/login";
    T.mpApi(`${T.API_BASE}${path}`, "POST", { username, password, nickname })
      .then(afterAuth)
      .catch((e) => { $("au-err").textContent = (e && e.error) || "操作失败"; });
  }

  /** 关联主站账号：先探活主站登录态，未登录则提示，已登录则一键关联登录。 */
  function linkMain() {
    $("au-err").textContent = "正在核验主站登录态…";
    // 同域（www.opliterature.com）下，浏览器会自动带上主站的 session cookie
    fetch("/api/me", { credentials: "same-origin" })
      .then((r) => r.json())
      .then((me) => {
        if (!me || !me.username) {
          $("au-err").textContent = "请先登录主站账号后再关联";
          alert(
            "未检测到主站（OP文学社）登录状态。\n\n" +
            "请先在新标签页打开主站并登录你的账号：\n" +
            "https://www.opliterature.com\n\n" +
            "登录成功后再回到本页面点击「关联主站账号」即可。"
          );
          return;
        }
        return T.mpApi(`${T.API_BASE}/api/auth/link-main`, "POST", {})
          .then((r) => {
            if (r && r.linked) {
              alert("已成功关联主站账号「" + me.username + "」，并用该账号登录小游戏。");
            }
            afterAuth();
          });
      })
      .catch((e) => {
        $("au-err").textContent = (e && e.error) || "关联失败，请确认主站可访问";
      });
  }

  function afterAuth() {
    loadMe((ok) => {
      if (!ok) { view("auth"); return; }
      const saved = T.Room.get();
      if (saved && saved.code && saved.pid) enterRoom(saved.code, saved.pid, saved.name || myName);
      else view("pre");
    });
  }

  // ── 房间 ──
  function enterRoom(c, p, name) {
    code = c; pid = p; myName = name || myName;
    T.Room.set({ code, pid, name: myName });
    view("room");
    startTimer();
    fetchState();
  }

  /** 退出房间并回到主界面（在房间内点击「主界面」等同于退出房间） */
  function exitToHome() {
    if (code && pid) {
      T.mpApi(`${T.API_BASE}/api/room/${code}/leave`, "POST", { player: pid }).catch(() => {});
    }
    stopTimer();
    T.Room.clear();
    location.href = T.url("/");
  }

  /** 仅退出房间，回到本页的创建/加入界面 */
  function leave() {
    if (code && pid) {
      T.mpApi(`${T.API_BASE}/api/room/${code}/leave`, "POST", { player: pid }).catch(() => {});
    }
    stopTimer();
    code = null; pid = null;
    T.Room.clear();
    view("pre");
  }

  function renderManage(st) {
    const el = $("mp-manage");
    if (!el) return;
    if (pid !== st.host_id) { el.style.display = "none"; el.innerHTML = ""; return; }
    el.style.display = "block";
    el.innerHTML =
      '<div class="mg-title">👑 成员管理（房主）</div>' +
      st.players.map((p) =>
        `<div class="mg-row"><span>${T.escHtml(p.name)}${p.host ? " 👑" : ""}</span>` +
        (p.host
          ? '<span class="mg-self">房主</span>'
          : `<button class="mini-btn del" data-kick="${p.id}">移除</button>`) +
        "</div>"
      ).join("");
    el.querySelectorAll("[data-kick]").forEach((b) => {
      b.addEventListener("click", () => kick(b.getAttribute("data-kick")));
    });
  }

  function kick(target) {
    T.mpApi(`${T.API_BASE}/api/room/${code}/kick`, "POST", { player: pid, target })
      .then((r) => {
        if (r && r.room_closed) { stopTimer(); code = null; pid = null; T.Room.clear(); view("pre"); }
        else fetchState();
      })
      .catch((e) => {
        const el = $("mp-err");
        if (el) el.textContent = (e && e.error) || "移除失败";
      });
  }

  function renderLobby(st) {
    $("mp-code").textContent = st.code;
    $("mp-players").innerHTML = st.players
      .map((p) => {
        const cls = "pc" + (p.host ? " host" : "") + (p.picked ? " picked" : "");
        const mark = p.picked ? "✓" : "…";
        return `<span class="${cls}">${T.escHtml(p.name)}${p.host ? " 👑" : ""} <b>${mark}</b></span>`;
      })
      .join("");
    const iAmHost = pid === st.host_id;
    T.show("mp-host-panel", iAmHost ? "block" : "none");
    T.show("mp-waiting", iAmHost ? "none" : "block");
    $("mp-waiting").textContent = st.phase === "finished"
      ? "上一局已结束，等待房主开始下一局…"
      : "已就位，等待房主开始游戏…";
    // 上一局结束后房主可以直接再开一局（/start 本身就能重置房间状态）
    const startBtn = $("mp-start");
    if (startBtn) startBtn.textContent = st.phase === "finished" ? "🔄 再来一局" : "开始游戏";
    renderManage(st);
  }

  function fetchState() {
    if (!code || !pid) return;
    T.mpApi(`${T.API_BASE}/api/room/${code}/state?player=${pid}`, "GET")
      .then((st) => {
        // 只有「对局进行中」才跳到对决页。
        // 注意不能写成 phase !== "lobby"：一局结束后 phase 会停在 finished，
        // 那样会被反复弹回 /play 的结算页，表现为「点返回房间/再来一局没反应」。
        if (st.phase === "voting" || st.phase === "reveal") {
          stopTimer();
          T.Room.set({ code, pid, name: myName });
          location.href = T.url("/play");
          return;
        }
        view("room");
        renderLobby(st);
      })
      .catch((e) => {
        const msg = (e && e.error) || "无法获取房间状态，请确认 Flask 已启动";
        const el = $("mp-err2");
        if (el) el.textContent = msg;
        if (e && (e.error === "房间不存在" || e.error === "你不在该房间")) {
          stopTimer();
          code = null; pid = null;
          T.Room.clear();
          if (el) el.textContent = "你已被房主移出房间，或房间已解散";
          view("pre");
        }
      });
  }

  function requireLogin(e) {
    if (e && e.error && e.error.indexOf("登录") >= 0) {
      view("auth");
      const el = $("au-err");
      if (el) el.textContent = "请先登录后再进行多人游戏";
      return true;
    }
    return false;
  }

  // ── 事件绑定 ──
  $("tab-login").addEventListener("click", () => setAuthMode("login"));
  $("tab-reg").addEventListener("click", () => setAuthMode("reg"));
  $("au-submit").addEventListener("click", authSubmit);
  $("au-pass").addEventListener("keydown", (e) => { if (e.key === "Enter") authSubmit(); });
  if (T.has("au-link-main")) $("au-link-main").addEventListener("click", linkMain);

  $("btn-logout").addEventListener("click", () => {
    if (code && pid) T.mpApi(`${T.API_BASE}/api/room/${code}/leave`, "POST", { player: pid }).catch(() => {});
    stopTimer();
    T.Room.clear();
    T.mpApi(`${T.API_BASE}/api/auth/logout`, "POST")
      .then(() => location.reload())
      .catch(() => location.reload());
  });

  $("btn-home").addEventListener("click", exitToHome);
  $("mp-leave").addEventListener("click", leave);

  $("mp-create").addEventListener("click", () => {
    const name = $("mp-name").value.trim() || myName;
    if (!name) { $("mp-err2").textContent = "请先填写昵称"; return; }
    $("mp-err2").textContent = "";
    myName = name;
    T.mpApi(`${T.API_BASE}/api/room/create`, "POST", { player_name: name })
      .then((r) => enterRoom(r.code, r.player_id, name))
      .catch((e) => {
        if (requireLogin(e)) return;
        $("mp-err2").textContent = (e && e.error) || "创建失败";
      });
  });

  $("mp-join").addEventListener("click", () => {
    const name = $("mp-name").value.trim() || myName;
    const c = $("mp-code-join").value.trim().toUpperCase();
    if (!name) { $("mp-err2").textContent = "请先填写昵称"; return; }
    if (!c) { $("mp-err2").textContent = "请填写房间号"; return; }
    $("mp-err2").textContent = "";
    myName = name;
    T.mpApi(`${T.API_BASE}/api/room/${c}/join`, "POST", { player_name: name })
      .then((r) => enterRoom(r.code, r.player_id, name))
      .catch((e) => {
        if (requireLogin(e)) return;
        $("mp-err2").textContent = (e && e.error) || "加入失败";
      });
  });

  $("mp-start").addEventListener("click", () => {
    const total = parseInt($("mp-rng-total").value, 10);
    const cats = T.checkedCats("mp-cat-chk");
    $("mp-err").textContent = "";
    T.mpApi(`${T.API_BASE}/api/room/${code}/start`, "POST", { player: pid, total, categories: cats })
      .then(() => { stopTimer(); T.Room.set({ code, pid, name: myName }); location.href = T.url("/play"); })
      .catch((e) => { $("mp-err").textContent = (e && e.error) || "开始失败"; });
  });

  $("mp-rng-total").addEventListener("input", (e) => { $("mp-lbl-total").textContent = e.target.value; });

  $("mp-copy").addEventListener("click", () => {
    const c = $("mp-code").textContent;
    if (navigator.clipboard) navigator.clipboard.writeText(c).catch(() => {});
    $("mp-copy").textContent = "已复制";
    setTimeout(() => ($("mp-copy").textContent = "复制"), 1200);
  });

  // ── 初始化 ──
  T.buildChecks("mp-cat-checks", "mp-cat-chk");
  T.show("mp-manage", "none");
  loadMe((ok) => {
    if (!ok) { view("auth"); return; }
    const saved = T.Room.get();
    if (saved && saved.code && saved.pid) enterRoom(saved.code, saved.pid, saved.name || myName);
    else view("pre");
  });
})();
