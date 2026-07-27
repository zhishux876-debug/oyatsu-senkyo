/**
 * オヤツ総選挙 集計API
 *   GET  /api/tally  -> { tally:{<id>:{v,m}}, schedule:{...}, now }
 *   POST /api/tally  -> { ok:true }
 *                       body: { win:"s_choco", pool:["s_choco","s_gummy","s_ice","s_cake"] }
 *                       pool はその回に提示した選択肢すべて（2〜6件、winを含む）
 *                       受付時間外は 403 { error:"vote_closed", schedule }
 *
 * 依存パッケージ・スキーマ・マイグレーションなし。Upstash Redis の REST API を fetch で叩くだけ。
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
 *   ※ 何も設定しなければ常時受付。締切の判定はサーバ時刻が唯一の基準で、
 *     端末の時計をずらしても投票はできません。
 */

const REST_URL = process.env.UPSTASH_REDIS_REST_URL;
const REST_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;

const HASH = "oyatsu:tally:v2";     // フィールドは "<id>:v"（得票）と "<id>:m"（選択肢に出た回数）
const RATE_PER_MIN = 90;            // 1IPあたり毎分の書き込み上限

/** 投票を受け付ける商品ID。public/index.html の ITEMS と必ず揃えること。 */
const ITEM_IDS = new Set([
  // おかし部門
  "s_snack", "s_choco", "s_gummy", "s_cookie", "s_senbei",
  "s_ice", "s_cake", "s_pudding", "s_wagashi", "s_bread",
  // ドリンク部門
  "d_soda", "d_tea", "d_coffee", "d_milktea", "d_juice",
  "d_lactic", "d_energy", "d_sports", "d_water", "d_cocoa",
  // カップ麺部門
  "n_yakisoba", "n_shoyu", "n_miso", "n_tonkotsu", "n_shio",
  "n_udon", "n_soba", "n_spicy", "n_curry",
]);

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
function scheduleState(now = Date.now()) {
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
        tally[id] = tally[id] || { v: 0, m: 0 };
        if (kind === "v" || kind === "m") tally[id][kind] = n;
      }
      return json({ tally, schedule, now: schedule.now });
    }

    if (req.method === "POST") {
      // 受付時間外は加算しない（判定はサーバ時刻のみ）
      if (!schedule.open) return json({ error: "vote_closed", schedule }, 403);

      let body;
      try {
        body = await req.json();
      } catch {
        return json({ error: "invalid_json" }, 400);
      }
      // pool = その回に提示した選択肢すべて（winを含む）。2〜6件まで。
      const { win } = body || {};
      const pool = [...new Set(Array.isArray(body?.pool) ? body.pool : [win, body?.lose])];
      const bad =
        !ITEM_IDS.has(win) ||
        pool.length < 2 || pool.length > 6 ||
        !pool.includes(win) ||
        pool.some((id) => !ITEM_IDS.has(id));
      if (bad) return json({ error: "unknown_item" }, 400);

      // レート制限（同一IPからの連投・スクリプト投票を抑制）
      const ip =
        context?.ip ||
        req.headers.get("x-nf-client-connection-ip") ||
        req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
        "unknown";
      const bucket = `rl:${ip}:${Math.floor(Date.now() / 60000)}`;
      const [hit] = await redis([
        ["INCR", bucket],
        ["EXPIRE", bucket, 120],
      ]);
      if (Number(hit.result) > RATE_PER_MIN) {
        return json({ error: "rate_limited" }, 429, { "retry-after": "60" });
      }

      // 各 HINCRBY は Redis 側で原子的に処理されるので、同時アクセスでも票が消えない
      await redis([
        ["HINCRBY", HASH, `${win}:v`, 1],
        ...pool.map((id) => ["HINCRBY", HASH, `${id}:m`, 1]),
      ]);
      return json({ ok: true, schedule });
    }

    return json({ error: "method_not_allowed" }, 405, { allow: "GET, POST" });
  } catch (err) {
    console.error(err);
    return json({ error: "upstream_unavailable" }, 502);
  }
};

export const config = { path: "/api/tally" };
