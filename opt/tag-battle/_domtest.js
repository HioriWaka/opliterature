// 无头 DOM 桩：真实加载 single.js，模拟「玩完一局 → 点再来一局 → 再点卡片」的完整流程
const fs = require("fs");
const vm = require("vm");

const calls = { new: 0, pick: 0 };
let handlers = {};   // 元素 id -> {click: [fn]}
let finals = [];     // showFinal 收到的 onRestart

function mkEl(id) {
  const el = {
    id,
    _id: undefined,
    textContent: "",
    className: "",
    value: "50",
    dataset: {},
    style: {},
    _cls: new Set(),
    classList: {
      add(...c) { c.forEach((x) => el._cls.add(x)); },
      remove(...c) { c.forEach((x) => el._cls.delete(x)); },
      contains(c) { return el._cls.has(c); },
      toggle(c, on) { on ? el._cls.add(c) : el._cls.delete(c); },
    },
    addEventListener(ev, fn) {
      (handlers[id] = handlers[id] || {})[ev] = (handlers[id][ev] || []).concat(fn);
    },
    removeAttribute() {},
    querySelectorAll: () => [],
  };
  return el;
}

const els = {};
const document = {
  getElementById(id) { return (els[id] = els[id] || mkEl(id)); },
  querySelectorAll: () => [],
};

// ── window.TAG 桩 ──
const TAG = {
  API_BASE: "",
  $: (id) => document.getElementById(id),
  has: (id) => !!els[id],
  show() {},
  escHtml: (s) => s,
  shade: () => "#000",
  bump() {},
  renderVoters() {},
  setCard(side, opt) { document.getElementById("card-" + side)._id = opt.id; },
  renderPair(state) {
    document.getElementById("card-left")._id = state.options[0].id;
    document.getElementById("card-right")._id = state.options[1].id;
  },
  showFinal(final, onRestart) { finals.push(onRestart); },
  mpApi() {},
  Room: { get: () => null, set() {}, clear() {} },
  buildChecks() {},
  checkedCats: () => [],
  bindHelp() {},
};

// ── fetch 桩 ──
let newGameCount = 0;
function fetchStub(url, opts) {
  const body = JSON.parse(opts.body || "{}");
  const mk = (obj) => Promise.resolve({ json: () => Promise.resolve(obj) });
  if (url.indexOf("/api/new") >= 0) {
    calls.new++;
    newGameCount++;
    return mk({
      game_id: "g" + newGameCount,
      options: [{ id: 1, name: "A", category: "性格", description: "", examples: "" },
                { id: 2, name: "B", category: "性格", description: "", examples: "" }],
      round: 0, total: 50, pool_size: 145, champion_streak: 0,
    });
  }
  if (url.indexOf("/api/pick") >= 0) {
    calls.pick++;
    // 第一次选择即结束（模拟 total 很小的收尾局）
    if (calls.pick === 1) {
      return mk({
        finished: true,
        final: { name: "傲娇", category: "性格", description: "", examples: "", streak: 1, defeated: 1, top_picks: [] },
      });
    }
    return mk({
      finished: false,
      options: [{ id: 3, name: "C", category: "性格", description: "", examples: "" },
                { id: 4, name: "D", category: "性格", description: "", examples: "" }],
      round: 1, total: 50, pool_size: 145, champion_streak: 1,
    });
  }
  return mk({});
}

const sandbox = {
  window: { TAG, location: { port: "5000" }, navigator: {} },
  document,
  fetch: fetchStub,
  setTimeout: (fn, ms) => setTimeout(fn, 0),   // 跳过 650ms 动画延迟
  clearTimeout, console, JSON, Promise, parseInt,
  navigator: {},
};
sandbox.window.document = document;
sandbox.globalThis = sandbox;

const code = fs.readFileSync(__dirname + "/static/single.js", "utf8");
vm.createContext(sandbox);
vm.runInContext(code, sandbox, { filename: "single.js" });

function click(id) {
  const list = (handlers[id] || {}).click || [];
  if (!list.length) throw new Error("元素 #" + id + " 没有 click 处理器");
  list.forEach((fn) => fn());
}

(async () => {
  const wait = () => new Promise((r) => setTimeout(r, 20));
  await wait();

  console.log("开局 /api/new 调用次数:", calls.new);
  console.log("① 点左边卡片（第 1 次选择）");
  click("card-left");
  await wait();
  console.log("   /api/pick:", calls.pick, "| 已触发结算弹窗:", finals.length);

  console.log("② 触发「再来一局」（走 showFinal 绑定的 onclick 回调）");
  const goHandlers = (handlers["go-restart"] || {}).click || [];
  console.log("   go-restart 上的 addEventListener 数量:", goHandlers.length, "（应为 0，避免双触发）");
  const onRestart = finals[finals.length - 1];
  onRestart();                  // showFinal 用 onclick 绑定的回调
  await wait();
  console.log("   /api/new 总次数:", calls.new, "（应为 2，且不能是 3 —— 否则 restart 被触发两次）");
  console.log("   弹窗 .show 已移除:", !document.getElementById("modal-overlay")._cls.has("show"));

  console.log("③ 新一局再点卡片（这是原来出 bug 的地方）");
  const before = calls.pick;
  click("card-left");
  await wait();
  console.log("   /api/pick:", before, "->", calls.pick);

  let ok = 0, bad = 0;
  const chk = (c, m) => { console.log((c ? "  [OK] " : "  [FAIL] ") + m); c ? ok++ : bad++; };
  chk(goHandlers.length === 0, "go-restart 无重复 addEventListener 绑定");
  chk(calls.new === 2, "再来一局只开一局（/api/new = 2，实际 " + calls.new + "）");
  chk(calls.pick === before + 1, "新一局点击卡片有反应（/api/pick 递增，" + before + " -> " + calls.pick + "）");
  chk(!document.getElementById("modal-overlay")._cls.has("show"), "结算弹窗已关闭");
  console.log("\n通过 " + ok + "，失败 " + bad);
  process.exit(bad ? 1 : 0);
})();
