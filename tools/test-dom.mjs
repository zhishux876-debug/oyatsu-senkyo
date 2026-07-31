/**
 * public/index.html を jsdom で実際に動かす通しテスト。
 *   node tools/test-dom.mjs
 *
 * window.fetch('/api/tally') を本物の Netlify Function ハンドラに繋ぎ、
 * その先の Upstash はフェイクに差し替えている。つまり
 *   画面のタップ → ブラケット組み立て → 送信 → 検証 → Redis加算 → 再描画
 * までを一続きで確かめる。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { createFakeUpstash } from "./fake-upstash.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(root, "public/index.html"), "utf8");

const fake = createFakeUpstash();
process.env.UPSTASH_REDIS_REST_URL = fake.url;
process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
globalThis.fetch = fake.fetch;
const handler = (await import("../netlify/functions/tally.mjs")).default;

let pass = 0, fail = 0;
const ta = async (name, fn) => {
  try { await fn(); console.log("  ok   " + name); pass++; }
  catch (e) { console.error("  FAIL " + name + "\n       " + (e.stack || e.message).split("\n").slice(0, 3).join("\n       ")); fail++; }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 画面を1つ立ち上げる。env は受付時間の環境変数 */
async function boot(env = {}) {
  for (const k of ["VOTE_START", "VOTE_END", "VOTE_DAILY_FROM", "VOTE_DAILY_TO", "VOTE_DAYS"]) delete process.env[k];
  Object.assign(process.env, env);

  const dom = new JSDOM(html, {
    runScripts: "dangerously",
    pretendToBeVisual: true,
    url: "http://localhost/",
    beforeParse(w) {
      // jsdom に canvas は無い。紙吹雪は動かさないので no-op にしておく
      w.HTMLCanvasElement.prototype.getContext = () => null;
      w.matchMedia = () => ({ matches: true, addListener() {}, removeListener() {} });
      w.fetch = async (url, init) => {
        const req = new Request("http://localhost" + url, init);
        return handler(req, { ip: "10.0.0.1" });
      };
    },
  });
  const w = dom.window, d = w.document;
  await sleep(160);   // boot() の非同期処理が落ち着くのを待つ
  return {
    w, d,
    $: (s) => d.querySelector(s),
    all: (s) => [...d.querySelectorAll(s)],
    view: () => (!d.querySelector("#viewHome").hidden ? "home"
              : !d.querySelector("#viewDuel").hidden ? "duel" : "rank"),
    cards: () => [...d.querySelectorAll("#arena .pkg")],
    click(el) { el.dispatchEvent(new w.MouseEvent("click", { bubbles: true })); },
  };
}

/** 対戦画面を最後まで消化する。alwaysLeft=true なら常に左を勝たせる */
async function playAll(p, alwaysLeft = true) {
  let guard = 0;
  while (p.view() === "duel" && guard++ < 40) {
    const cs = p.cards();
    if (cs.length < 2) break;
    p.click(cs[alwaysLeft ? 0 : 1]);
    await sleep(110);
  }
  await sleep(250);
  return guard;
}

console.log("\n[ホーム画面]");
await ta("4部門のカードが並ぶ", async () => {
  fake.reset();
  const p = await boot();
  assert.equal(p.view(), "home");
  const cards = p.all("#cats .catCard");
  assert.equal(cards.length, 4);
  const labels = cards.map((c) => c.querySelector(".cap").textContent);
  assert.deepEqual(labels, ["おかし部門", "ドリンク部門", "カップ麺部門", "アイス部門"]);
});

await ta("カードに品数と開催数が出る／ホームではナビを出さない", async () => {
  fake.reset();
  const p = await boot();
  const first = p.all("#cats .catCard")[0];
  assert.match(first.querySelector(".meta").textContent, /8品の勝ち抜き戦/);
  assert.equal(p.$("#navBar").hidden, true);
});

console.log("\n[対戦]");
await ta("部門を選ぶと対戦画面になり、カードは必ず2枚", async () => {
  fake.reset();
  const p = await boot();
  p.click(p.all("#cats .catCard")[0]);
  await sleep(160);
  assert.equal(p.view(), "duel");
  assert.equal(p.cards().length, 2);
  assert.equal(p.$("#roundName").textContent, "準々決勝", "8品なら1回戦がそのまま準々決勝");
  assert.match(p.$("#roundSub").textContent, /全7試合中 1試合目/);
});

await ta("8品の部門はちょうど7試合で終わる", async () => {
  fake.reset();
  const p = await boot();
  p.click(p.all("#cats .catCard")[0]);
  await sleep(160);
  let matches = 0;
  while (p.view() === "duel" && matches < 40) {
    matches++;
    p.click(p.cards()[0]);
    await sleep(110);
  }
  await sleep(250);
  assert.equal(matches, 7, "7試合");
  assert.equal(p.view(), "rank");
});

await ta("ラウンド名が 準々決勝→準決勝→決勝 と進む", async () => {
  fake.reset();
  const p = await boot();
  p.click(p.all("#cats .catCard")[1]);   // ドリンク
  await sleep(160);
  const names = [];
  let matches = 0;
  while (p.view() === "duel" && matches < 40) {
    matches++;
    names.push(p.$("#roundName").textContent);
    p.click(p.cards()[0]);
    await sleep(110);
  }
  await sleep(250);
  assert.equal(matches, 7);
  assert.deepEqual([...new Set(names)], ["準々決勝", "準決勝", "決勝"]);
});

await ta("「おまかせ」でも試合が進む", async () => {
  fake.reset();
  const p = await boot();
  p.click(p.all("#cats .catCard")[3]);   // アイス
  await sleep(160);
  const before = p.$("#roundSub").textContent;
  p.click(p.$("#btnRandom"));
  await sleep(300);
  assert.notEqual(p.$("#roundSub").textContent, before);
});

await ta("「やめる」はホームに戻り、集計に何も送らない", async () => {
  fake.reset();
  const p = await boot();
  p.click(p.all("#cats .catCard")[2]);
  await sleep(160);
  p.click(p.cards()[0]);
  await sleep(160);
  p.click(p.$("#btnQuit"));
  await sleep(160);
  assert.equal(p.view(), "home");
  assert.deepEqual(fake.hash("oyatsu:tally:v3"), {}, "1件も加算されていない");
});

console.log("\n[結果とサーバ反映]");
await ta("完走すると表彰台に1位・2位が出る", async () => {
  fake.reset();
  const p = await boot();
  p.click(p.all("#cats .catCard")[0]);
  await sleep(160);
  await playAll(p);
  assert.equal(p.view(), "rank");
  assert.equal(p.$("#podium").hidden, false);
  assert.ok(p.$("#poFirstN").textContent.length > 1, "1位に品名が入る");
  assert.ok(p.$("#poSecondN").textContent.length > 1, "2位に品名が入る");
  assert.notEqual(p.$("#poFirstN").textContent, p.$("#poSecondN").textContent);
  assert.equal(p.$("#poFirstP").textContent, "+5pt");
  assert.equal(p.$("#poSecondP").textContent, "+3pt");
});

await ta("Redis に 1トーナメントぶんだけ入る（全品 n=1・合計16pt・0ptなし）", async () => {
  fake.reset();
  const p = await boot();
  p.click(p.all("#cats .catCard")[0]);
  await sleep(160);
  await playAll(p);
  const h = fake.hash("oyatsu:tally:v3");
  const ids = Object.keys(h).filter((k) => k.endsWith(":n")).map((k) => k.slice(0, -2));
  assert.equal(ids.length, 8, "おかし8品ぶん");
  ids.forEach((id) => assert.equal(h[id + ":n"], 1, id));
  const total = ids.reduce((s, id) => s + (h[id + ":p"] || 0), 0);
  assert.equal(total, 16, "5+3+2+2+1+1+1+1 = 16pt");
  assert.ok(ids.every((id) => h[id + ":p"] >= 1), "8品ちょうどなので0ptの品が出ない");
  assert.equal(ids.filter((id) => h[id + ":c"] === 1).length, 1, "優勝は1品だけ");
});

await ta("画面の順位表がptで並ぶ", async () => {
  fake.reset();
  const p = await boot();
  p.click(p.all("#cats .catCard")[0]);
  await sleep(160);
  await playAll(p);
  const rows = p.all("#rows .row");
  assert.equal(rows.length, 8);
  const pts = rows.map((r) => Number(/(\d+)pt/.exec(r.querySelector("i").textContent)[1]));
  assert.deepEqual(pts, [...pts].sort((a, b) => b - a), "pt降順に並んでいる");
  assert.equal(pts[0], 5);
  assert.match(rows[0].querySelector("i").textContent, /優勝1回/);
  assert.equal(p.$("#kTotal").textContent, "1", "この部門の開催数");
  assert.equal(p.$("#kMine").textContent, "1", "あなたの参加回数");
});

await ta("2部門つづけて回すと、それぞれ独立に集計される", async () => {
  fake.reset();
  const p = await boot();
  p.click(p.all("#cats .catCard")[0]);
  await sleep(160); await playAll(p);
  p.click(p.$("#btnOther"));
  await sleep(160);
  assert.equal(p.view(), "home");
  p.click(p.all("#cats .catCard")[3]);   // アイス
  await sleep(160); await playAll(p);
  const h = fake.hash("oyatsu:tally:v3");
  assert.equal(h["s_snack:n"], 1, "おかしは1回");
  assert.equal(h["i_cup:n"], 1, "アイスも1回");
  assert.equal(h["d_soda:n"], undefined, "ドリンクは未開催");
  assert.equal(p.$("#grandTotal").textContent, "2", "全体の開催数は2");
});

await ta("「もう一度この部門をやる」で同じ部門をもう1回", async () => {
  fake.reset();
  const p = await boot();
  p.click(p.all("#cats .catCard")[0]);
  await sleep(160); await playAll(p);
  p.click(p.$("#btnAgain"));
  await sleep(150);
  assert.equal(p.view(), "duel");
  await playAll(p, false);
  assert.equal(fake.hash("oyatsu:tally:v3")["s_snack:n"], 2, "2回ぶん");
});

await ta("ホームのカードに「済」が付く", async () => {
  fake.reset();
  const p = await boot();
  p.click(p.all("#cats .catCard")[0]);
  await sleep(160); await playAll(p);
  p.click(p.$("#btnOther"));
  await sleep(160);
  const cards = p.all("#cats .catCard");
  assert.ok(cards[0].classList.contains("done"), "やった部門に印");
  assert.ok(!cards[1].classList.contains("done"), "やっていない部門には付かない");
});

console.log("\n[受付時間]");
await ta("受付時間外はホームが「結果を見る」になり、対戦に入れない", async () => {
  fake.reset();
  const p = await boot({ VOTE_END: "2000-01-01T00:00" });
  assert.equal(p.$("#closedPanel").hidden, false);
  assert.match(p.$("#homeLead").textContent, /結果を見る/);
  p.click(p.all("#cats .catCard")[0]);
  await sleep(150);
  assert.equal(p.view(), "rank", "対戦ではなくランキングへ");
  assert.equal(p.$("#btnAgain").hidden, true, "もう一度ボタンは出さない");
});

await ta("開始前は before の文言が出る", async () => {
  fake.reset();
  const p = await boot({ VOTE_START: "2099-01-01T00:00" });
  assert.equal(p.$("#closedPanel").hidden, false);
  assert.match(p.$("#closedTitle").textContent, /まだ投票開始前/);
});

await ta("対戦の途中で締切が来ても、その1回は最後まで送信できる", async () => {
  fake.reset();
  const p = await boot({ VOTE_END: "2099-01-01T00:00" });
  p.click(p.all("#cats .catCard")[0]);
  await sleep(160);
  assert.equal(p.view(), "duel");
  p.click(p.cards()[0]);            // 1試合こなしたところで…
  await sleep(160);
  process.env.VOTE_END = "2000-01-01T00:00";   // ここで締切が来る
  await playAll(p);
  assert.equal(p.view(), "rank");
  assert.equal(fake.hash("oyatsu:tally:v3")["s_snack:n"], 1, "完走ぶんが集計に入っている");
});

console.log("\n[通信できないとき]");
await ta("APIが落ちていればローカル集計に切り替わり、画面は動き続ける", async () => {
  fake.reset();
  const dom = new JSDOM(html, {
    runScripts: "dangerously", pretendToBeVisual: true, url: "http://localhost/",
    beforeParse(w) {
      w.HTMLCanvasElement.prototype.getContext = () => null;
      w.matchMedia = () => ({ matches: true, addListener() {}, removeListener() {} });
      w.fetch = async () => { throw new Error("network down"); };
    },
  });
  const w = dom.window, d = w.document;
  await sleep(150);
  const click = (el) => el.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
  assert.equal(d.querySelector("#modeBadge").textContent, "ローカル集計");
  click(d.querySelectorAll("#cats .catCard")[0]);
  await sleep(150);
  assert.equal(d.querySelector("#viewDuel").hidden, false, "対戦に入れる");
  let guard = 0;
  while (d.querySelector("#viewDuel").hidden === false && guard++ < 40) {
    const cs = d.querySelectorAll("#arena .pkg");
    if (cs.length < 2) break;
    click(cs[0]);
    await sleep(110);
  }
  await sleep(250);
  assert.equal(d.querySelector("#viewRank").hidden, false, "完走してランキングまで行ける");
  assert.equal(d.querySelectorAll("#rows .row").length, 8);
  assert.deepEqual(fake.hash("oyatsu:tally:v3"), {}, "サーバには何も送っていない");
});

console.log(`\n${pass} 件成功 / ${fail} 件失敗`);
process.exit(fail ? 1 : 0);
