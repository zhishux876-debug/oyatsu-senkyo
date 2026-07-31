/**
 * 集計API（netlify/functions/tally.mjs）の試験
 *   node tools/test-server.mjs
 *
 * - ブラケット検証（正常系・細工の弾き）
 * - 得点の配り方（シードを引いても不利にならないこと）
 * - 受付時間の境界値（開始ちょうど / 終了ちょうど / 日をまたぐ枠 / 期間と日次の併用 / VOTE_DAYS未設定）
 * - トークンの有効期限と二重送信
 */
import assert from "node:assert/strict";
import { createFakeUpstash } from "./fake-upstash.mjs";

const fake = createFakeUpstash();
process.env.UPSTASH_REDIS_REST_URL = fake.url;
process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
globalThis.fetch = fake.fetch;

const mod = await import("../netlify/functions/tally.mjs");
const { firstRoundSize, validateRounds, pointsOf, scheduleState } = mod;
const handler = mod.default;

let pass = 0, fail = 0;
const t = (name, fn) => {
  try { fn(); console.log("  ok   " + name); pass++; }
  catch (e) { console.error("  FAIL " + name + "\n       " + e.message); fail++; }
};
const ta = async (name, fn) => {
  try { await fn(); console.log("  ok   " + name); pass++; }
  catch (e) { console.error("  FAIL " + name + "\n       " + e.message); fail++; }
};

const call = (body) =>
  handler(new Request("http://x/api/tally", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }), { ip: "1.2.3.4" });

/* ============ 1. ブラケットの形 ============ */
console.log("\n[ブラケットの形]");
t("firstRoundSize: 2の冪ちょうどは半分になる", () => {
  assert.equal(firstRoundSize(8), 4);
  assert.equal(firstRoundSize(16), 8);
  assert.equal(firstRoundSize(2), 1);
});
t("firstRoundSize: 端数は下の2の冪まで落とす", () => {
  assert.equal(firstRoundSize(9), 8);
  assert.equal(firstRoundSize(10), 8);
  assert.equal(firstRoundSize(15), 8);
  assert.equal(firstRoundSize(3), 2);
});

/** n品を「先頭勝ち」で機械的に消化した rounds を作る */
function playThrough(ids, winnerFirst = true) {
  const line = ids.slice();
  const rounds = [line.slice()];
  const play = line.length - firstRoundSize(line.length);
  let queue = line.slice(0, play * 2);
  let byes = line.slice(play * 2);
  let winners = [];
  for (;;) {
    while (queue.length >= 2) {
      winners.push(winnerFirst ? queue[0] : queue[1]);
      queue = queue.slice(2);
    }
    const next = winners.concat(byes);
    rounds.push(next.slice());
    if (next.length === 1) return rounds;
    winners = []; byes = []; queue = next.slice();
  }
}

t("9品：全8試合・ラウンドは 9→8→4→2→1", () => {
  const ids = Array.from({ length: 9 }, (_, i) => "x" + i);
  const r = playThrough(ids);
  assert.deepEqual(r.map((x) => x.length), [9, 8, 4, 2, 1]);
});
t("10品：全9試合・ラウンドは 10→8→4→2→1", () => {
  const ids = Array.from({ length: 10 }, (_, i) => "x" + i);
  const r = playThrough(ids);
  assert.deepEqual(r.map((x) => x.length), [10, 8, 4, 2, 1]);
});

/* ============ 2. 得点 ============ */
console.log("\n[得点]");
t("到達段階どおりに配られる", () => {
  const ids = Array.from({ length: 9 }, (_, i) => "x" + i);
  const r = playThrough(ids);
  const p = pointsOf(r);
  const champ = r[4][0];
  const runner = r[3].find((x) => x !== champ);
  assert.equal(p[champ], 5, "優勝は5pt");
  assert.equal(p[runner], 3, "準優勝は3pt");
  assert.equal(r[2].filter((x) => p[x] === 2).length, 2, "ベスト4敗退が2品×2pt");
  assert.equal(r[1].filter((x) => p[x] === 1).length, 4, "ベスト8敗退が4品×1pt");
  assert.equal(Object.values(p).filter((v) => v === 0).length, 1, "1回戦敗退の1品だけ0pt");
});
t("9品の合計ptは常に一定（誰が勝っても総量は同じ）", () => {
  const ids = Array.from({ length: 9 }, (_, i) => "x" + i);
  const sum = (r) => Object.values(pointsOf(r)).reduce((a, b) => a + b, 0);
  assert.equal(sum(playThrough(ids, true)), sum(playThrough(ids, false)));
  assert.equal(sum(playThrough(ids, true)), 5 + 3 + 2 * 2 + 1 * 4);
});
t("8品ちょうどならシードが出ず、全品が1回戦から戦う", () => {
  const ids = Array.from({ length: 8 }, (_, i) => "y" + i);
  assert.equal(firstRoundSize(8), 4, "1回戦で4品に絞られる（不戦勝なし）");
  const r = playThrough(ids);
  assert.deepEqual(r.map((x) => x.length), [8, 4, 2, 1]);
  const p = pointsOf(r);
  assert.equal(Object.keys(p).length, 8);
  assert.ok(Object.values(p).every((v) => v >= 1), "0ptの品が出ない");
  assert.equal(Object.values(p).reduce((a, b) => a + b, 0), 16);
});
t("シードを引いても取れる上限は変わらない", () => {
  // 9品なら1回戦を戦うのは2品だけ。残り7品はシードだが、優勝すれば同じ5pt
  const ids = Array.from({ length: 9 }, (_, i) => "x" + i);
  const r = playThrough(ids, true);
  assert.equal(pointsOf(r)[r[4][0]], 5);
  const r2 = playThrough(ids, false);
  assert.equal(pointsOf(r2)[r2[4][0]], 5);
});

/* ============ 3. 検証（細工を弾く） ============ */
console.log("\n[ブラケットの検証]");
const CAT9 = Array.from({ length: 9 }, (_, i) => "x" + i);
t("正しいブラケットは通る", () => {
  assert.equal(validateRounds(playThrough(CAT9), CAT9), true);
});
t("1回戦に全品そろっていないと弾く", () => {
  const r = playThrough(CAT9);
  r[0] = r[0].slice(1);
  assert.equal(validateRounds(r, CAT9), false);
});
t("いなかった品が勝ち上がっていると弾く", () => {
  const r = playThrough(CAT9);
  r[2][0] = "x8" === r[2][0] ? "x7" : "x8";
  // 前ラウンドにいない品を混ぜる
  const bad = r.map((x) => x.slice());
  bad[3] = [bad[2][0], "zzz"];
  assert.equal(validateRounds(bad, CAT9), false);
});
t("人数が半分ずつ減っていないと弾く", () => {
  const r = playThrough(CAT9).map((x) => x.slice());
  r[2] = r[1].slice(0, 5);
  assert.equal(validateRounds(r, CAT9), false);
});
t("同じ品を2枠に置いた水増しを弾く", () => {
  const r = playThrough(CAT9).map((x) => x.slice());
  r[1] = [r[1][0], r[1][0], r[1][2], r[1][3], r[1][4], r[1][5], r[1][6], r[1][7]];
  assert.equal(validateRounds(r, CAT9), false);
});
t("部門外のIDを混ぜたら弾く", () => {
  const r = playThrough(CAT9).map((x) => x.slice());
  r[0][0] = "d_soda";
  assert.equal(validateRounds(r, CAT9), false);
});
t("いきなり優勝者だけ送りつけるのは弾く", () => {
  assert.equal(validateRounds([CAT9, ["x0"]], CAT9), false);
});

/* ============ 4. 受付時間の境界値 ============ */
console.log("\n[受付時間の境界値]");
const JST = (s) => Date.parse(s + ":00+09:00");
const envs = (o) => {
  for (const k of ["VOTE_START", "VOTE_END", "VOTE_DAILY_FROM", "VOTE_DAILY_TO", "VOTE_DAYS"]) delete process.env[k];
  Object.assign(process.env, o);
};

t("枠の開始ちょうどは受付中", () => {
  envs({ VOTE_DAILY_FROM: "12:20", VOTE_DAILY_TO: "13:00" });
  assert.equal(scheduleState(JST("2026-09-02T12:20")).open, true);
  assert.equal(scheduleState(JST("2026-09-02T12:19")).open, false);
});
t("枠の終了ちょうどは締切（境界は閉じる側）", () => {
  envs({ VOTE_DAILY_FROM: "12:20", VOTE_DAILY_TO: "13:00" });
  assert.equal(scheduleState(JST("2026-09-02T12:59")).open, true);
  assert.equal(scheduleState(JST("2026-09-02T13:00")).open, false);
});
t("日をまたぐ枠（22:00〜01:00）", () => {
  envs({ VOTE_DAILY_FROM: "22:00", VOTE_DAILY_TO: "01:00" });
  assert.equal(scheduleState(JST("2026-09-02T22:00")).open, true);
  assert.equal(scheduleState(JST("2026-09-03T00:30")).open, true);
  assert.equal(scheduleState(JST("2026-09-03T01:00")).open, false);
  assert.equal(scheduleState(JST("2026-09-03T12:00")).open, false);
});
t("期間と日次の併用：期間の終了が枠より先なら期間で閉じる", () => {
  envs({
    VOTE_START: "2026-09-01T09:00", VOTE_END: "2026-09-05T12:40",
    VOTE_DAILY_FROM: "12:20", VOTE_DAILY_TO: "13:00",
  });
  const s = scheduleState(JST("2026-09-05T12:30"));
  assert.equal(s.open, true);
  assert.equal(s.closesAt, new Date(JST("2026-09-05T12:40")).toISOString(), "締切は期間終了に寄る");
  assert.equal(scheduleState(JST("2026-09-05T12:45")).phase, "ended");
});
t("期間の開始前は before、開始ちょうどで open", () => {
  envs({ VOTE_START: "2026-09-01T09:00", VOTE_END: "2026-09-05T17:00" });
  assert.equal(scheduleState(JST("2026-09-01T08:59")).phase, "before");
  assert.equal(scheduleState(JST("2026-09-01T09:00")).open, true);
});
t("VOTE_DAYS 未設定が『日曜だけ』にならない（過去の不具合の回帰）", () => {
  envs({ VOTE_DAILY_FROM: "12:20", VOTE_DAILY_TO: "13:00" });
  // 2026-09-02 は水曜
  assert.equal(scheduleState(JST("2026-09-02T12:30")).open, true);
  envs({ VOTE_DAILY_FROM: "12:20", VOTE_DAILY_TO: "13:00", VOTE_DAYS: "" });
  assert.equal(scheduleState(JST("2026-09-02T12:30")).open, true);
  envs({ VOTE_DAILY_FROM: "12:20", VOTE_DAILY_TO: "13:00", VOTE_DAYS: " , ," });
  assert.equal(scheduleState(JST("2026-09-02T12:30")).open, true);
});
t("VOTE_DAYS を指定すればその曜日だけ", () => {
  envs({ VOTE_DAILY_FROM: "12:20", VOTE_DAILY_TO: "13:00", VOTE_DAYS: "1,2,3,4,5" });
  assert.equal(scheduleState(JST("2026-09-02T12:30")).open, true);   // 水
  assert.equal(scheduleState(JST("2026-09-06T12:30")).open, false);  // 日
});

/* ============ 5. start / submit ============ */
console.log("\n[トークンと送信]");
envs({});   // 常時受付に戻す
const SNACK = ["s_snack", "s_choco", "s_gummy", "s_cookie",
               "s_senbei", "s_cake", "s_pudding", "s_wagashi"];

await ta("start でトークンが出る", async () => {
  fake.reset();
  const res = await call({ action: "start", cat: "snack" });
  assert.equal(res.status, 200);
  const d = await res.json();
  assert.match(d.token, /^[0-9a-f-]{36}$/i);
});

await ta("submit で全品の n が1増え、優勝が5pt・c=1", async () => {
  fake.reset();
  const { token } = await (await call({ action: "start", cat: "snack" })).json();
  const rounds = playThrough(SNACK);
  const champ = rounds[rounds.length - 1][0];
  const res = await call({ action: "submit", token, cat: "snack", rounds });
  assert.equal(res.status, 200);
  const h = fake.hash("oyatsu:tally:v3");
  assert.equal(h[champ + ":p"], 5);
  assert.equal(h[champ + ":c"], 1);
  for (const id of SNACK) assert.equal(h[id + ":n"], 1, id + " の出場回数");
  const total = SNACK.reduce((s, id) => s + (h[id + ":p"] || 0), 0);
  assert.equal(total, 5 + 3 + 2 * 2 + 1 * 4);
});

await ta("同じトークンでの二重送信は 403", async () => {
  fake.reset();
  const { token } = await (await call({ action: "start", cat: "snack" })).json();
  const rounds = playThrough(SNACK);
  assert.equal((await call({ action: "submit", token, cat: "snack", rounds })).status, 200);
  const second = await call({ action: "submit", token, cat: "snack", rounds });
  assert.equal(second.status, 403);
  assert.equal((await second.json()).error, "token_expired");
  const h = fake.hash("oyatsu:tally:v3");
  assert.equal(h[SNACK[0] + ":n"], 1, "2回目は加算されていない");
});

await ta("トークンの有効期限ちょうど：14分59秒は通り、15分00秒は失効", async () => {
  const rounds = playThrough(SNACK);
  for (const [offsetSec, expect] of [[899, 200], [900, 403]]) {
    fake.reset();
    const base = Date.now();
    fake.setClock(() => base);
    const { token } = await (await call({ action: "start", cat: "snack" })).json();
    fake.setClock(() => base + offsetSec * 1000);
    const res = await call({ action: "submit", token, cat: "snack", rounds });
    assert.equal(res.status, expect, offsetSec + "秒後は " + expect);
  }
  fake.reset();
});

await ta("締切後でも、締切前に取ったトークンなら完走を受理する", async () => {
  fake.reset();
  envs({ VOTE_END: "2099-01-01T00:00" });
  const { token } = await (await call({ action: "start", cat: "snack" })).json();
  envs({ VOTE_END: "2000-01-01T00:00" });   // 全日程終了に切り替える
  assert.equal((await call({ action: "start", cat: "snack" })).status, 403, "新規の開始は弾かれる");
  const res = await call({ action: "submit", token, cat: "snack", rounds: playThrough(SNACK) });
  assert.equal(res.status, 200, "発行済みトークンの送信は通る");
  envs({});
});

await ta("部門違いのトークンは弾く", async () => {
  fake.reset();
  const { token } = await (await call({ action: "start", cat: "drink" })).json();
  const res = await call({ action: "submit", token, cat: "snack", rounds: playThrough(SNACK) });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, "cat_mismatch");
});

await ta("細工したブラケットは 400 で、集計に入らない", async () => {
  fake.reset();
  const { token } = await (await call({ action: "start", cat: "snack" })).json();
  const bad = [SNACK, [SNACK[0]]];
  const res = await call({ action: "submit", token, cat: "snack", rounds: bad });
  assert.equal(res.status, 400);
  assert.deepEqual(fake.hash("oyatsu:tally:v3"), {});
});

await ta("存在しない部門は 400", async () => {
  fake.reset();
  assert.equal((await call({ action: "start", cat: "ramen" })).status, 400);
});

await ta("GET は p/n/c を返す", async () => {
  fake.reset();
  const { token } = await (await call({ action: "start", cat: "ice" })).json();
  const ICE = ["i_cup", "i_chocobar", "i_monaka", "i_soda",
               "i_kakigori", "i_tube", "i_azuki", "i_soft"];
  await call({ action: "submit", token, cat: "ice", rounds: playThrough(ICE) });
  const res = await handler(new Request("http://x/api/tally"), {});
  const d = await res.json();
  assert.equal(Object.keys(d.tally).length, 8);
  for (const id of ICE) {
    assert.equal(d.tally[id].n, 1);
    assert.ok(typeof d.tally[id].p === "number");
    assert.ok(typeof d.tally[id].c === "number");
  }
});

console.log(`\n${pass} 件成功 / ${fail} 件失敗`);
process.exit(fail ? 1 : 0);
