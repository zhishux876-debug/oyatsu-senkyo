/**
 * 商品IDの二重管理を照合する。
 *   public/index.html の ITEMS  ←→  netlify/functions/tally.mjs の CATS
 * ラインナップを増減したら必ずこれを通すこと。
 * サーバは部門の全品が1回戦に並んでいるかまで見るので、片方だけ直すと
 * その部門の送信が丸ごと 400 invalid_bracket で弾かれる。
 *
 *   node tools/check-ids.mjs
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** index.html の ITEMS リテラルから 部門 -> [id...] を取り出す */
function readClient() {
  const html = readFileSync(join(root, "public/index.html"), "utf8");
  const body = html.slice(html.indexOf("const ITEMS = {"));
  const cats = {};
  let cur = null;
  for (const line of body.split("\n")) {
    if (/^\s*\};\s*$/.test(line)) break;
    const head = /^\s*(\w+)\s*:\s*\[/.exec(line);
    if (head) { cur = head[1]; cats[cur] = []; continue; }
    const m = /id\s*:\s*'([^']+)'/.exec(line);
    if (m && cur) cats[cur].push(m[1]);
  }
  return cats;
}

/** tally.mjs の CATS リテラルから 部門 -> [id...] を取り出す */
function readServer() {
  const src = readFileSync(join(root, "netlify/functions/tally.mjs"), "utf8");
  const body = src.slice(src.indexOf("const CATS = {"));
  const cats = {};
  let cur = null;
  for (const line of body.split("\n")) {
    if (/^\};\s*$/.test(line)) break;
    const head = /^\s*(\w+)\s*:\s*\[/.exec(line);
    if (head) { cur = head[1]; cats[cur] = []; continue; }
    if (!cur) continue;
    for (const m of line.matchAll(/"([a-z]_[a-z_]+)"/g)) cats[cur].push(m[1]);
  }
  return cats;
}

const client = readClient();
const server = readServer();
const problems = [];

const cats = [...new Set([...Object.keys(client), ...Object.keys(server)])];
for (const c of cats) {
  const a = client[c] || [], b = server[c] || [];
  if (!client[c]) { problems.push(`部門 ${c} が index.html にありません`); continue; }
  if (!server[c]) { problems.push(`部門 ${c} が tally.mjs にありません`); continue; }
  for (const id of a) if (!b.includes(id)) problems.push(`${c}: ${id} が tally.mjs の CATS にありません`);
  for (const id of b) if (!a.includes(id)) problems.push(`${c}: ${id} が index.html の ITEMS にありません`);
  if (a.length < 2) problems.push(`${c}: 品数が ${a.length} 件。トーナメントには2件以上必要です`);
  const dup = a.filter((x, i) => a.indexOf(x) !== i);
  if (dup.length) problems.push(`${c}: IDが重複しています → ${[...new Set(dup)].join(", ")}`);
}

// 部門をまたいだID重複（同じものが2部門に入っていると票が割れる）
const seen = new Map();
for (const c of cats) for (const id of client[c] || []) {
  if (seen.has(id)) problems.push(`${id} が ${seen.get(id)} と ${c} の両方にあります`);
  else seen.set(id, c);
}

for (const c of cats) {
  const n = (client[c] || []).length;
  console.log(`  ${c.padEnd(7)} ${String(n).padStart(2)}品  1回戦後 ${n >= 2 ? firstRoundSize(n) : "-"}品  全${n - 1}試合`);
}
function firstRoundSize(n) { let p = 1; while (p * 2 <= n) p *= 2; return p === n ? n / 2 : p; }

if (problems.length) {
  console.error("\n不一致があります:");
  problems.forEach((p) => console.error("  - " + p));
  process.exit(1);
}
console.log(`\nOK: ${cats.length}部門 / 全${seen.size}品 が2ファイルで一致しています`);
