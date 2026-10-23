// 单人模式页面逻辑
(function () {
  "use strict";
  const T = window.TAG;
  const $ = T.$;

  let gameId = null;
  let busy = false;

  function startGame() {
    const total = parseInt($("rng-total").value, 10);
    const body = JSON.stringify({ total, categories: T.checkedCats("cat-chk") });
    fetch(T.API_BASE + "/api/new", {
      method: "POST", headers: { "Content-Type": "application/json" }, body,
    })
      .then((r) => r.json())
      .then((state) => {
        gameId = state.game_id;
        T.renderPair(state, null);
        $("prompt").textContent = "点击你更偏好的那个 tag";
        $("prompt").className = "prompt";
      })
      .catch(() => {
        $("prompt").textContent = "无法连接服务，请确认 Flask 已启动（127.0.0.1:5000）";
      });
  }

  function choose(side) {
    if (busy || !gameId) return;
    busy = true;
    const card = $("card-" + side);
    const other = side === "left" ? "right" : "left";
    const otherCard = $("card-" + other);
    const chosenId = card._id;

    card.classList.add("state-correct", "locked");
    otherCard.classList.add("state-wrong", "locked");
    $("overlay-" + side).classList.add("flash");
    $("state-" + side).textContent = "保留 ✓";
    $("state-" + side).className = "card-state-label keep";
    $("state-" + other).textContent = "替换 ✕";
    $("state-" + other).className = "card-state-label drop";

    fetch(T.API_BASE + "/api/pick", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ game_id: gameId, chosen: chosenId }),
    })
      .then((r) => r.json())
      .then((state) => {
        if (state.finished) {
          // 必须解锁：否则「再来一局」后 busy 仍为 true，点击卡片会被 choose() 开头拦掉
          busy = false;
          setTimeout(() => T.showFinal(state.final, restart), 650);
          return;
        }
        setTimeout(() => {
          T.renderPair(state, null);
          T.bump($("st-round"));
          T.bump($("st-streak"));
          $("prompt").textContent = "点击你更偏好的那个 tag";
          $("prompt").className = "prompt";
          busy = false;
        }, 650);
      })
      .catch(() => {
        busy = false;
        $("prompt").textContent = "网络异常，请重试";
      });
  }

  function resetCards() {
    ["left", "right"].forEach((side) => {
      const card = $("card-" + side);
      if (card) card.classList.remove("state-correct", "state-wrong", "state-winner", "locked");
      const ov = $("overlay-" + side);
      if (ov) ov.classList.remove("flash");
      const stt = $("state-" + side);
      if (stt) { stt.textContent = ""; stt.className = "card-state-label"; }
    });
  }

  function restart() {
    busy = false;
    $("modal-overlay").classList.remove("show");
    resetCards();  // 新卡片返回前先清掉上一局的胜负高亮
    $("prompt").textContent = "正在开局…";
    $("prompt").className = "prompt";
    startGame();
  }

  // ── 事件绑定 ──
  $("card-left").addEventListener("click", () => choose("left"));
  $("card-right").addEventListener("click", () => choose("right"));
  $("btn-restart-top").addEventListener("click", () => { if (!busy) restart(); });
  $("btn-restart").addEventListener("click", () => {
    if (busy) return;
    restart();
    $("settings").removeAttribute("open");
  });
  // 结算弹窗的「再来一局」由 T.showFinal 内部用 onclick 绑定（覆盖式，不会重复叠加），
  // 这里不要再 addEventListener，否则两套机制各触发一次，会连开两局。

  ["preset-50", "preset-30", "preset-100"].forEach((id) => {
    $(id).addEventListener("click", () => {
      const v = $(id).dataset.total;
      $("rng-total").value = v;
      $("lbl-total").textContent = v;
      document.querySelectorAll(".preset-chip").forEach((c) => c.classList.remove("active"));
      $(id).classList.add("active");
    });
  });
  $("rng-total").addEventListener("input", (e) => {
    $("lbl-total").textContent = e.target.value;
    document.querySelectorAll(".preset-chip").forEach((c) => c.classList.remove("active"));
  });

  T.bindHelp();
  T.buildChecks("cat-checks", "cat-chk");
  $("preset-50").classList.add("active");
  startGame();
})();
