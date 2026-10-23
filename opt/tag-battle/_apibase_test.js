// 验证 core.js 的 API_BASE 在各种部署形态下的取值
// 用法: node _apibase_test.js
const fs = require("fs");
const vm = require("vm");
const path = require("path");

const SRC = path.join(__dirname, "static", "core.js");
const code = fs.readFileSync(SRC, "utf8");

function run(protocol, port, metaContent) {
  const metas = metaContent
    ? { 'meta[name="api-base"]': { getAttribute: () => metaContent } }
    : {};
  const sandbox = {};
  sandbox.window = sandbox;
  sandbox.location = { protocol: protocol, port: port, hostname: "x" };
  sandbox.document = { querySelector: (s) => metas[s] || null, getElementById: () => null };
  sandbox.console = console;
  sandbox.fetch = () => {};
  sandbox.localStorage = { getItem: () => null, setItem: () => {} };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  return sandbox.TAG.API_BASE;
}

function pad(s, n) {
  s = String(s);
  while (s.length < n) s += " ";
  return s;
}

const cases = [
  ["云端 8087 (http)", "http:", "8087", null],
  ["本地 5000 (http)", "http:", "5000", null],
  ["https 反代 443", "https:", "", null],
  ["file:// 双击打开", "file:", "", null],
  ["meta 显式覆盖", "http:", "8087", "http://127.0.0.1:5000"],
];

let fail = 0;
console.log("API_BASE 取值:");
for (const c of cases) {
  console.log("  " + pad(c[0], 20) + " -> " + JSON.stringify(run(c[1], c[2], c[3])));
}

console.log("\n判定:");
function check(ok, msg) {
  console.log((ok ? "  PASS  " : "  FAIL  ") + msg);
  if (!ok) fail++;
}
check(run("http:", "8087", null) === "", "云端 8087 走同源（不再打本机 5000）");
check(run("http:", "5000", null) === "", "本地 5000 走同源");
check(run("https:", "", null) === "", "https 反代走同源");
check(run("file:", "", null) === "http://127.0.0.1:5000", "file:// 保留本机回退");
check(run("http:", "8087", "http://1.2.3.4:9000") === "http://1.2.3.4:9000", "meta 覆盖生效");

console.log(fail ? "\n" + fail + " 项失败" : "\n全部通过");
process.exit(fail ? 1 : 0);
