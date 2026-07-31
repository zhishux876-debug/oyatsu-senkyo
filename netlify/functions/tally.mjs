/**
 * オヤツ総選挙 集計API（v3 / トーナメント方式）
 *
 *   GET  /api/tally
 *     -> { tally:{<id>:{p,n,c}}, schedule:{...}, now }
 *        p = 累計pt / n = 出場トーナメント数 / c = 優勝回数
 *
 *   POST /api/tally  { action:"start", cat:"snack" }
 *     -> { token, cat, expiresAt, schedule }      受付時間外は 403 { error:"vote_closed" }
 *
 *   POST /api/tally  { action:"submit", token, cat, rounds:[[...],[...],...] }
 *     -> { ok:true, points:{<id>:pt}, champion, runnerUp, schedule }
 *        rounds[0] = その部門の全品（シャッフル順）
 *        rounds[k] = k回戦を勝ち上がった品
 *        最終要素は必ず1件（優勝）
 *
 * 依存パッケージ・スキーマ・マイグレーションなし。Upstash Redis の REST API を fetch で叩くだけ。
 *
 * ■ なぜ start / submit の2段構えか
 *   トーナメントは9〜10タップかかるため、途中で締切が来ると1回ぶんが丸ごと消える。
 *   部門選択時にサーバがトークンを発行し、submit はトークンの有効期限（TOKEN_TTL）だけで
 *   受理を判定する。締切直前に始めた人は完走でき、時計を進めた端末は start の時点で
 *   弾かれる（受付判定の正はサーバ時刻のみ、という方針は据え置き）。
 *   トークンは GETDEL で取り出すので、同じトークンでの二重送信も同時に防げる。
 *
 * 必要な環境変数（Netlify > Site configuration > Environment variables）:
 *   UPSTASH_REDIS_REST_URL
 *   UPSTASH_REDIS_REST_TOKEN
 *
 * 投票受付時間（すべて任意・日本時間で解釈。未設定の項目は「制限なし」）:
 *   VOTE_START      開催開始      例 "2026-09-01T09:00"
 *   VOTE_END        開催終了      例 "2026-09-05T17:00"
 *   VOTE_DAILY_FROM 毎日の開始    例 "12:20"
 *   VOTE_DAILY_TO   毎日の終了    例 "13:00"
 *   VOTE_DAYS       曜日(0=日)    例 "1,2,3,4,5"
 *   ※ 何も設定しなければ常時受付。
 */

import { randomUUID } from "node:crypto";

const REST_URL = process.env.UPSTASH_REDIS_REST_URL;
const REST_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;

const HASH = "oyatsu:tally:v3";     // フィールドは "<id>:p"（累計pt）"<id>:n"（出場回数）"<id>:c"（優勝回数）
const TOKEN_TTL = 900;              // トークンの有効期間（秒）。締切後もこの猶予内なら完走を受理する
const RATE_PER_MIN = 180;           // 1IPあたり毎分の start 上限。学校のNAT配下から一斉に来る前提で広めに取る

/**
 * 投票を受け付ける商品ID（部門ごと）。
 * public/index.html の ITEMS と必ず揃えること。
 * トーナメントはフル開催なので、送られてきた1回戦の顔ぶれがこの配列と
 * 完全一致するかをサーバ側で照合する。
 */
const CATS = {
  // おかし部門（アイスは ice 部門に独立させたのでここには置かない）
  snack: [
    "s_snack", "s_choco", "s_gummy", "s_cookie",
    "s_senbei", "s_cake", "s_pudding", "s_wagashi",
  ],
  // ドリンク部門
  drink: [
    "d_soda", "d_tea", "d_coffee", "d_juice",
    "d_lactic", "d_energy", "d_sports", "d_water",
  ],
  // カップ麺部門
  noodle: [
    "n_yakisoba", "n_shoyu", "n_miso", "n_tonkotsu",
    "n_shio", "n_udonsoba", "n_spicy", "n_curry",
  ],
  // アイス部門
  ice: [
    "i_cup", "i_chocobar", "i_monaka", "i_soda",
    "i_kakigori", "i_tube", "i_azuki", "i_soft",
  ],
};
const ITEM_IDS = new Set(Object.values(CATS).flat());

/* ============================================================
   得点
   「勝った回数」ではなく「どこまで勝ち残ったか」で配る。
   品数が2の冪でない部門ではシード（不戦勝）が出るため、勝利数で数えると
   ブラケットの引きによって取れる上限が変わってしまう。到達段階で配れば
   シードを引いても引かなくても同じ土俵になる。
   ============================================================ */
const stagePoint = (aliveWhenEliminated) =>
  aliveWhenEliminated === 1 ? 5 :   // 優勝
  aliveWhenEliminated === 2 ? 3 :   // 準優勝
  aliveWhenEliminated <= 4 ? 2 :    // ベスト4敗退
  aliveWhenEliminated <= 8 ? 1 :    // ベスト8敗退
  0;                                // それ以前

/** n品のトーナメントで1回戦を終えたときの残り人数（＝最大の2の冪。ちょうど2の冪ならn/2） */
export function firstRoundSize(n) {
  let p = 1;
  while (p * 2 <= n) p *= 2;
  return p === n ? n / 2 : p;
}

/**
 * 送られてきたブラケットの整合を検証する。
 * ここを通ることは「1回の送信＝1トーナメントぶん」の担保であって、
 * 誰を優勝させるかは参加者の自由（それは正当な投票）。
 */
export function validateRounds(rounds, catIds) {
  if (!Array.isArray(rounds) || rounds.length < 2) return false;
  const allowed = new Set(catIds);

  for (const r of rounds) {
    if (!Array.isArray(r) || r.length < 1) return false;
    if (new Set(r).size !== r.length) return false;          // 同じ品が2枠に出ていない
    if (r.some((id) => !allowed.has(id))) return false;       // 部門外の品が混ざっていない
  }
  if (rounds[0].length !== catIds.length) return false;       // フル開催（全品が1回戦に並ぶ）

  for (let k = 1; k < rounds.length; k++) {
    const prev = new Set(rounds[k - 1]);
    if (rounds[k].some((id) => !prev.has(id))) return false;  // 勝者は前ラウンドの出場者から
    const expect = k === 1 ? firstRoundSize(rounds[0].length) : rounds[k - 1].length / 2;
    if (rounds[k].length !== expect) return false;            // 人数が半分ずつ減る
  }
  return rounds[rounds.length - 1].length === 1;              // 最後は優勝1品
}

/** 各品の獲得ptを算出する。最後に姿を見せたラウンドの残り人数から決まる。 */
export function pointsOf(rounds) {
  const lastAlive = {};
  rounds.forEach((r) => r.forEach((id) => { lastAlive[id] = r.length; }));
  const points = {};
  for (const id in lastAlive) points[id] = stagePoint(lastAlive[id]);
  return points;
}

/* ============================================================
   投票受付時間
   日本標準時は年間を通じてUTC+9固定（サマータイムなし）なので、
   9時間ずらしたDateのUTC系メソッドをそのまま「日本時間」として扱える。
   ============================================================ */
const JST = 9 * 3600 * 1000;
const DAY = 86400 * 1000;

const parseJst = (s) => {
  if (!s) return null;
  const t = Date.parse(`${s.trim()}:00+09:00`);
  return Number.isNaN(t) ? null : t;
};
const parseHm = (s) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec((s || "").trim());
  if (!m) return null;
  const min = Number(m[1]) * 60 + Number(m[2]);
  return min >= 0 && min <= 24 * 60 ? min * 60000 : null;
};
const jstMidnight = (ms) => Math.floor((ms + JST) / DAY) * DAY - JST;
const jstWeekday = (ms) => new Date(ms + JST).getUTCDay();
const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());

function readSchedule() {
  // "" を Number() すると 0（日曜）になってしまうため、数字1文字だけを通す
  const days = (process.env.VOTE_DAYS || "")
    .split(",").map((s) => s.trim()).filter((s) => /^[0-6]$/.test(s)).map(Number);
  return {
    start: parseJst(process.env.VOTE_START),
    end: parseJst(process.env.VOTE_END),
    from: parseHm(process.env.VOTE_DAILY_FROM),
    to: parseHm(process.env.VOTE_DAILY_TO),
    days: days.length ? days : null,
  };
}

/** その日の受付枠。to <= from の場合は日をまたぐ枠として扱う。 */
function slotOf(midnight, cfg) {
  const open = midnight + cfg.from;
  const close = midnight + (cfg.to > cfg.from ? cfg.to : cfg.to + DAY);
  return { open, close };
}
const dayAllowed = (ms, cfg) => !cfg.days || cfg.days.includes(jstWeekday(ms));

/** 次に投票できるようになる時刻（見つからなければ null） */
function nextOpen(now, cfg) {
  if (cfg.from == null || cfg.to == null) {
    return cfg.start && now < cfg.start ? cfg.start : null;
  }
  for (let i = 0; i <= 14; i++) {
    const mid = jstMidnight(now) + i * DAY;
    if (!dayAllowed(mid, cfg)) continue;
    const { open } = slotOf(mid, cfg);
    const t = cfg.start && open < cfg.start ? cfg.start : open;
    if (t > now && (!cfg.end || t < cfg.end)) return t;
  }
  return null;
}

/**
 * phase: "open"（受付中） / "before"（開始前・本日の枠前） / "closed"（本日は終了・また開く）
 *        / "ended"（全日程終了）
 */
export function scheduleState(now = Date.now()) {
  const cfg = readSchedule();
  const base = { now: iso(now), opensAt: null, closesAt: null, startedAt: null };

  if (cfg.end && now >= cfg.end) {
    return { ...base, phase: "ended", open: false, closesAt: iso(cfg.end) };
  }
  if (cfg.start && now < cfg.start) {
    return { ...base, phase: "before", open: false, opensAt: iso(nextOpen(now, cfg) ?? cfg.start) };
  }
  if (cfg.from == null || cfg.to == null) {
    return { ...base, phase: "open", open: true, closesAt: iso(cfg.end), startedAt: iso(cfg.start) };
  }

  // 当日枠と前日から日をまたいだ枠の両方を見る
  for (const mid of [jstMidnight(now) - DAY, jstMidnight(now)]) {
    if (!dayAllowed(mid, cfg)) continue;
    const { open, close } = slotOf(mid, cfg);
    if (now >= open && now < close) {
      const closesAt = cfg.end && cfg.end < close ? cfg.end : close;
      const startedAt = cfg.start && cfg.start > open ? cfg.start : open;
      return { ...base, phase: "open", open: true, closesAt: iso(closesAt), startedAt: iso(startedAt) };
    }
  }

  const next = nextOpen(now, cfg);
  if (next == null) return { ...base, phase: "ended", open: false, closesAt: iso(cfg.end) };
  const beforeFirst = cfg.start && now < cfg.start;
  return { ...base, phase: beforeFirst ? "before" : "closed", open: false, opensAt: iso(next) };
}

/* ---------------- Upstash ---------------- */
async function redis(commands) {
  if (!REST_URL || !REST_TOKEN) throw new Error("upstash env missing");
  const res = await fetch(`${REST_URL}/pipeline`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${REST_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(commands),
  });
  if (!res.ok) throw new Error(`upstash ${res.status} ${await res.text()}`);
  return res.json(); // [{ result: ... }, ...]
}

const json = (body, status = 200, extra = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...extra },
  });

const clientIp = (req, context) =>
  context?.ip ||
  req.headers.get("x-nf-client-connection-ip") ||
  req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
  "unknown";

/* ---------------- handler ---------------- */
export default async (req, context) => {
  try {
    const schedule = scheduleState();

    if (req.method === "GET") {
      const [{ result }] = await redis([["HGETALL", HASH]]);
      const tally = {};
      // HGETALL は [field, value, field, value, ...] のフラット配列で返る
      for (let i = 0; i < (result || []).length; i += 2) {
        const [id, kind] = String(result[i]).split(":");
        const n = Number(result[i + 1]) || 0;
        if (!ITEM_IDS.has(id)) continue;
        tally[id] = tally[id] || { p: 0, n: 0, c: 0 };
        if (kind === "p" || kind === "n" || kind === "c") tally[id][kind] = n;
      }
      return json({ tally, schedule, now: schedule.now });
    }

    if (req.method === "POST") {
      let body;
      try {
        body = await req.json();
      } catch {
        return json({ error: "invalid_json" }, 400);
      }
      const action = body?.action;

      /* ---- トーナメント開始：ここでだけ受付時間を見る ---- */
      if (action === "start") {
        if (!schedule.open) return json({ error: "vote_closed", schedule }, 403);
        const cat = String(body?.cat || "");
        if (!CATS[cat]) return json({ error: "unknown_cat" }, 400);

        // レート制限（同一IPからの連投・スクリプト投票を抑制）
        const bucket = `rl:${clientIp(req, context)}:${Math.floor(Date.now() / 60000)}`;
        const [hit] = await redis([
          ["INCR", bucket],
          ["EXPIRE", bucket, 120],
        ]);
        if (Number(hit.result) > RATE_PER_MIN) {
          return json({ error: "rate_limited" }, 429, { "retry-after": "60" });
        }

        const token = randomUUID();
        await redis([["SET", `tk:${token}`, `${cat}|${Date.now()}`, "EX", TOKEN_TTL]]);
        return json({
          token,
          cat,
          expiresAt: iso(Date.now() + TOKEN_TTL * 1000),
          schedule,
        });
      }

      /* ---- 結果の送信：受理の判定はトークンの有効期限だけ ---- */
      if (action === "submit") {
        const token = String(body?.token || "");
        const cat = String(body?.cat || "");
        const rounds = body?.rounds;
        if (!/^[0-9a-f-]{36}$/i.test(token)) return json({ error: "invalid_token" }, 400);
        if (!CATS[cat]) return json({ error: "unknown_cat" }, 400);

        // GETDEL なので、同じトークンでの2回目は必ず null になる（二重送信の防止）
        const [{ result: held }] = await redis([["GETDEL", `tk:${token}`]]);
        if (!held) return json({ error: "token_expired", schedule }, 403);
        if (String(held).split("|")[0] !== cat) return json({ error: "cat_mismatch" }, 400);

        if (!validateRounds(rounds, CATS[cat])) {
          return json({ error: "invalid_bracket" }, 400);
        }

        const points = pointsOf(rounds);
        const champion = rounds[rounds.length - 1][0];
        const runnerUp = rounds[rounds.length - 2].find((id) => id !== champion) || null;

        // 各 HINCRBY は Redis 側で原子的に処理されるので、同時アクセスでも票が消えない
        const cmds = [];
        for (const id of CATS[cat]) {
          cmds.push(["HINCRBY", HASH, `${id}:n`, 1]);
          if (points[id]) cmds.push(["HINCRBY", HASH, `${id}:p`, points[id]]);
        }
        cmds.push(["HINCRBY", HASH, `${champion}:c`, 1]);
        await redis(cmds);

        return json({ ok: true, points, champion, runnerUp, schedule });
      }

      return json({ error: "unknown_action" }, 400);
    }

    return json({ error: "method_not_allowed" }, 405, { allow: "GET, POST" });
  } catch (err) {
    console.error(err);
    return json({ error: "upstream_unavailable" }, 502);
  }
};

export const config = { path: "/api/tally" };
