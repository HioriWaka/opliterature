// 多人模式 · 游戏进行页
(function () {
  "use strict";
  const T = window.TAG;
  const $ = T.$;

  const VOTE_SECONDS = 30;
  const REVEAL_SECONDS = 6;

  const room = T.Room.get();
  if (!room || !room.code || !room.pid) { location.href = T.url("/multi"); return; }
  const code = room.code, pid = room.pid, myName = room.name || "";
  const votersCfg = { myName };

  let phase = null;
  let myPicked = null;    // 已确认的选择（计入票数）
  let myPrepick = null;   // 预选择（待确认）
  let lastRound = null;
  let timer = null;
  let ended = false;
  let confirming = false;
  let isHost = false;

  /**
   * 卡片状态三态：
   *   未选 (默认) → 预选 state-prepick（黄色，可改） → 已确认 state-correct（绿色，锁定）
   */
  function renderCards(opts) {
    T.setCard("left", opts[0], votersCfg);
    T.setCard("right", opts[1], votersCfg);
    ["left", "right"].forEach((side) => {
      const card = $("card-" + side);
      const label = $("state-" + side);
      if (myPicked && card._id === myPicked) {
        card.classList.add("locked", "state-correct");
        label.textContent = "已确认 ✓";
        label.className = "card-state-label keep";
      } else if (myPrepick && card._id === myPrepick) {
        card.classList.add("state-prepick");
        label.textContent = "预选中…";
        label.className = "card-state-label";
      }
    });
  }

  /** 确认条：只在「有预选且未确认」时出现 */
  function renderConfirmBar() {
    const bar = $("confirm-bar");
    if (!bar) return;
    if (phase !== "voting") { bar.style.display = "none"; return; }
    if (myPicked) {
      bar.style.display = "flex";
      $("confirm-text").innerHTML = '<span class="confirm-done">✓ 已确认，等待其他玩家…</span>';
      $("btn-confirm").style.display = "none";
      return;
    }
    if (myPrepick) {
      bar.style.display = "flex";
      $("confirm-text").textContent = "已预选，点击确认后才会计入票数（倒计时结束将自动确认）";
      $("btn-confirm").style.display = "";
      $("btn-confirm").disabled = confirming;
      $("btn-confirm").textContent = confirming ? "确认中…" : "确认选择";
      return;
    }
    bar.style.display = "none";
  }

  function render(st) {
    // 房间回到大厅（例如被重置）→ 退回房间设置页
    if (st.phase === "lobby") { stop(); location.href = T.url("/multi"); return; }

    // 被房主移出房间 → 退回房间设置页并提示
    if (!st.players.some((p) => p.id === pid)) {
      stop(); T.Room.clear();
      location.href = T.url("/multi");
      return;
    }

    phase = st.phase;
    isHost = st.host_id === pid;

    // 房主点了「再来一局」，或有人在大厅重开：关闭结算弹窗，原地恢复对局
    if (ended && st.phase !== "finished") {
      ended = false;
      lastRound = null;
      myPicked = null; myPrepick = null; confirming = false;
      T.hideFinal();
    }

    $("mp-strip").innerHTML = st.players
      .map((p) => {
        const cls = "ps" + (p.picked ? " on" : p.prepicked ? " pre" : "");
        return `<span class="${cls}">${T.escHtml(p.name)}${p.host ? "👑" : ""}</span>`;
      })
      .join("");
    renderManage(st);
    const confirmedCount = st.players.filter((p) => p.picked).length;
    $("mp-picked").textContent = `已确认 ${confirmedCount}/${st.players.length}`;
    $("st-round").textContent = st.round;
    $("st-total").textContent = st.total;

    if (st.phase === "finished") {
      if (!ended) {
        ended = true;
        $("go-title").textContent = "多人最终结果";
        T.showFinal(st.final, onFinalAction);
      }
      // 不再 stop()：继续轮询才能感知房主点了「再来一局」
      setupFinalButton();
      return;
    }

    if (st.round !== lastRound) { myPicked = null; myPrepick = null; confirming = false; lastRound = st.round; }

    if (st.phase === "voting") {
      // 以服务端为准，支持改选 / 确认后实时同步
      myPicked = st.you_picked || null;
      myPrepick = st.you_prepicked || null;
      renderCards(st.options);
      renderConfirmBar();
      $("prompt").textContent = myPicked
        ? "已确认，等待其他玩家…"
        : myPrepick
          ? "已预选，别忘了点「确认选择」"
          : "点击你支持的那个 tag";
      $("prompt").className = "prompt";
      // 记下「这次状态是什么时候拿到的」，倒计时交给本地 tickCountdown 推算
      lastStateAt = Date.now();
      localLeft = st.time_left;
      const ratio = Math.max(0, Math.min(1, st.time_left / VOTE_SECONDS));
      $("mp-timer-fill").style.width = (ratio * 100).toFixed(1) + "%";
      $("mp-timer-text").textContent = "⏱ " + Math.ceil(st.time_left) + "s";
      $("mp-timer-fill").className = "mp-timer-fill" + (ratio < 0.25 ? " danger" : "");
    } else if (st.phase === "reveal") {
      // 揭晓阶段只在「平票」时出现：此时只展示票数与随机结果，不再高亮个人选择
      myPicked = null; myPrepick = null;
      renderConfirmBar();
      renderCards(st.last_result.options);
      const lr = st.last_result;
      ["left", "right"].forEach((side, i) => {
        const o = lr.options[i];
        const card = $("card-" + side);
        card.classList.add("locked");
        $("state-" + side).textContent = (o.won ? "👑 " : "") + o.votes + " 票";
        $("state-" + side).className = "card-state-label " + (o.won ? "keep" : "");
        if (o.won) card.classList.add("state-winner");
      });
      const tie = lr.tie ? "🎲 平票，随机决定！" : "";
      $("prompt").textContent = tie + (lr.champion_kept ? "👑 卫冕成功！" : "👑 新王登基！");
      $("prompt").className = "prompt correct";
      const ratio = Math.max(0, Math.min(1, st.time_left / REVEAL_SECONDS));
      $("mp-timer-fill").style.width = (ratio * 100).toFixed(1) + "%";
      $("mp-timer-text").textContent = "结果揭晓…";
      $("mp-timer-fill").className = "mp-timer-fill";
    }
  }

  /** 房主：局内成员管理（移除成员） */
  function renderManage(st) {
    const el = $("mp-manage");
    if (!el) return;
    if (pid !== st.host_id) { el.style.display = "none"; el.innerHTML = ""; return; }
    el.style.display = "block";
    el.innerHTML =
      '<div class="mg-title">👑 成员管理（房主）· 可随时移除成员</div>' +
      st.players.map((p) =>
        `<div class="mg-row"><span>${T.escHtml(p.name)}${p.host ? " 👑" : ""}</span>` +
        (p.host
          ? '<span class="mg-self">房主</span>'
          : `<button class="mini-btn del" data-kick="${p.id}">移除</button>`) +
        "</div>"
      ).join("");
    el.querySelectorAll("[data-kick]").forEach((b) => {
      b.addEventListener("click", (ev) => { ev.stopPropagation(); kick(b.getAttribute("data-kick")); });
    });
  }

  function kick(target) {
    T.mpApi(`${T.API_BASE}/api/room/${code}/kick`, "POST", { player: pid, target })
      .then((r) => {
        if (r && r.room_closed) { stop(); T.Room.clear(); location.href = T.url("/multi"); }
        else fetchState();
      })
      .catch((e) => {
        const el = $("mp-err");
        if (el) el.textContent = (e && e.error) || "移除失败";
      });
  }

  function fetchState() {
    T.mpApi(`${T.API_BASE}/api/room/${code}/state?player=${pid}`, "GET")
      .then(render)
      .catch((e) => {
        const msg = (e && e.error) || "无法获取房间状态，请确认 Flask 已启动";
        const el = $("mp-err");
        if (el) el.textContent = msg;
        if (e && (e.error === "房间不存在" || e.error === "你不在该房间")) {
          stop(); T.Room.clear(); location.href = T.url("/multi");
        }
      });
  }

  // 轮询间隔：原来固定 1000ms，一局满员房间（12 人）就是每分钟 720 次 /state 请求，
  // 而服务端每次都要推一遍回合状态机。放到 2500ms 后请求量降 60%，倒计时改用本地
  // 插值（见 tickCountdown），界面仍然是每秒跳一次，观感不变。
  const POLL_MS = 2500;
  let lastStateAt = 0;      // 上次收到服务端状态的时刻
  let localLeft = 0;       // 上次服务端给出的剩余秒数
  const tickTimer = setInterval(tickCountdown, 1000);

  /** 用「上次状态 + 已经过去的时间」本地推算剩余秒数，避免为倒计时而高频轮询。 */
  function tickCountdown() {
    if (document.hidden || !lastStateAt || phase !== "voting") return;
    const left = Math.max(0, localLeft - (Date.now() - lastStateAt) / 1000);
    const total = VOTE_SECONDS;
    const ratio = Math.max(0, Math.min(1, left / total));
    const fill = $("mp-timer-fill"), txt = $("mp-timer-text");
    if (fill) {
      fill.style.width = (ratio * 100).toFixed(1) + "%";
      fill.className = "mp-timer-fill" + (ratio < 0.25 ? " danger" : "");
    }
    if (txt) txt.textContent = "⏱ " + Math.ceil(left) + "s";
  }

  function start() {
    if (!timer) timer = setInterval(function () { if (!document.hidden) fetchState(); }, POLL_MS);
  }
  function stop() { if (timer) { clearInterval(timer); timer = null; } }

  // ── 结算弹窗 ──
  /** 结算按钮：房主 = 再来一局（原地重开）；其他成员 = 返回房间等待 */
  function setupFinalButton() {
    const btn = $("go-restart");
    if (!btn) return;
    btn.disabled = false;
    btn.textContent = isHost ? "🔄 再来一局" : "返回房间";
  }

  function onFinalAction() {
    if (isHost) restartRoom();
    else backToLobby();
  }

  /** 房主：用上一局的轮数/分类直接重开，不用先回大厅 */
  function restartRoom() {
    const btn = $("go-restart");
    if (btn) { btn.disabled = true; btn.textContent = "开局中…"; }
    T.mpApi(`${T.API_BASE}/api/room/${code}/restart`, "POST", { player: pid })
      .then((st) => {
        ended = false;
        lastRound = null;
        myPicked = null; myPrepick = null; confirming = false;
        T.hideFinal();
        start();          // 保险：确保轮询在跑
        render(st);
      })
      .catch((e) => {
        setupFinalButton();
        const el = $("mp-err");
        if (el) el.textContent = (e && e.error) || "再来一局失败";
      });
  }

  /** 非房主：回房间大厅等房主开下一局 */
  function backToLobby() {
    stop();
    location.href = T.url("/multi");
  }

  /** 点击卡片 = 预选择（可反复改选，不计票） */
  function choose(side) {
    if (phase !== "voting") return;
    const id = $("card-" + side)._id;
    if (!id) return;
    myPrepick = id;
    myPicked = null;   // 改选后必须重新确认
    ["left", "right"].forEach((s) => {
      const c = $("card-" + s);
      c.classList.remove("locked", "state-correct", "state-prepick");
      $("state-" + s).textContent = "";
      $("state-" + s).className = "card-state-label";
    });
    $("card-" + side).classList.add("state-prepick");
    $("state-" + side).textContent = "预选中…";
    $("prompt").textContent = "已预选，别忘了点「确认选择」";
    renderConfirmBar();
    T.mpApi(`${T.API_BASE}/api/room/${code}/pick`, "POST", { player: pid, chosen: id })
      .then(render)
      .catch(() => { myPrepick = null; renderConfirmBar(); });
  }

  /** 确认预选择 —— 确认后才计入票数 */
  function confirmPick() {
    if (phase !== "voting" || !myPrepick || confirming) return;
    confirming = true;
    renderConfirmBar();
    T.mpApi(`${T.API_BASE}/api/room/${code}/confirm`, "POST", { player: pid })
      .then((st) => { confirming = false; render(st); })
      .catch((e) => {
        confirming = false;
        renderConfirmBar();
        const el = $("mp-err");
        if (el) el.textContent = (e && e.error) || "确认失败";
      });
  }

  /** 退出房间并回到主界面（房间内点击「主界面」等同于退出房间） */
  function exitToHome() {
    T.mpApi(`${T.API_BASE}/api/room/${code}/leave`, "POST", { player: pid }).catch(() => {});
    stop();
    T.Room.clear();
    location.href = T.url("/");
  }

  function leave() {
    T.mpApi(`${T.API_BASE}/api/room/${code}/leave`, "POST", { player: pid }).catch(() => {});
    stop();
    T.Room.clear();
    location.href = T.url("/multi");
  }

  const bh = $("btn-home");
  if (bh) bh.addEventListener("click", exitToHome);
  $("card-left").addEventListener("click", () => choose("left"));
  $("card-right").addEventListener("click", () => choose("right"));
  $("mp-leave").addEventListener("click", leave);
  const bc = $("btn-confirm");
  if (bc) bc.addEventListener("click", confirmPick);
  // 「返回房间」由 T.showFinal 内部用 onclick 绑定，此处不再绑定，避免重复跳转

  start();
  fetchState();
})();
