/**
 * Shared statistics snapshot + write queue.
 *
 * Live click/presence reads currently come from D1, with optional Firestore merges.
 * When D1 or Firebase quota is exhausted, stats endpoints serve the last snapshot
 * saved while reads still worked. Failed click and presence writes are queued in KV
 * and replayed after the quota window resets.
 */

const SNAPSHOT_KEY = "stats:snapshot:v1";
const QUEUE_PREFIX = "queue:";
const SNAPSHOT_META_KEY = "stats:snapshot-meta:v1";
const WRITES_BLOCKED_KEY = "stats:writes-blocked:v1";
const SNAPSHOT_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const SNAPSHOT_MAX_CHARS = 20_000_000;

export const FIREBASE_QUOTA_NOTICE =
  "Firebase quota has been exceeded; currently using fallback snapshot instead. Data is not being recorded live";

export function isQuotaError(err) {
  const text = String((err && (err.message || err.cause || err)) || err || "");
  return /quota|RESOURCE_EXHAUSTED|row read limit|row write limit|daily limit|7500|\b429\b/i.test(text);
}

export function quotaReason(err) {
  const text = String((err && (err.message || err)) || err || "");
  if (/firebase|firestore|RESOURCE_EXHAUSTED/i.test(text) && !/D1|row read limit|row write limit/i.test(text)) {
    return "firebase_quota";
  }
  if (/D1|row read limit|row write limit|7500/i.test(text)) return "d1_quota";
  if (isQuotaError(err)) return "quota";
  return "unavailable";
}

export function fallbackNotice(reason, recordingLive) {
  if (reason === "firebase_quota") {
    return recordingLive
      ? "Firebase quota has been exceeded; currently using fallback snapshot instead."
      : FIREBASE_QUOTA_NOTICE;
  }
  if (recordingLive) {
    return "Statistics quota has been exceeded; currently using fallback snapshot instead.";
  }
  return "Statistics quota has been exceeded; currently using fallback snapshot instead. Data is not being recorded live";
}

function utcDateId(d = new Date()) {
  return d.toISOString().slice(0, 10);
}

function pacificDateId(d = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

export function quotaDays(now = new Date()) {
  return {
    d1: utcDateId(now),
    firebase: pacificDateId(now),
  };
}

function hasKv(env) {
  return !!(env && env.STATS_KV && typeof env.STATS_KV.get === "function");
}

function hasD1(env) {
  return !!(env && env.DB && typeof env.DB.prepare === "function");
}

export async function readStatsSnapshot(env) {
  if (!hasKv(env)) return null;
  try {
    const raw = await env.STATS_KV.get(SNAPSHOT_KEY, "json");
    if (!raw || typeof raw !== "object") return null;
    return raw;
  } catch (err) {
    console.error("stats_snapshot_read_failed", err);
    return null;
  }
}

async function writeStatsSnapshot(env, snapshot) {
  if (!hasKv(env) || !snapshot) return false;
  await env.STATS_KV.put(SNAPSHOT_KEY, JSON.stringify(snapshot));
  await env.STATS_KV.put(
    SNAPSHOT_META_KEY,
    JSON.stringify({
      capturedAt: snapshot.capturedAt,
      quotaDays: snapshot.quotaDays,
    })
  );
  return true;
}

async function d1All(env, sql, binds = []) {
  const stmt = env.DB.prepare(sql);
  const res = binds.length ? await stmt.bind(...binds).all() : await stmt.all();
  return (res && res.results) || [];
}

function utcDayIds(lookback, now = new Date()) {
  const out = [];
  for (let i = lookback - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - i));
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

function utcMonthIds(lookback, now = new Date()) {
  const out = [];
  for (let i = lookback - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    out.push(d.toISOString().slice(0, 7));
  }
  return out;
}

function utcYearIds(lookback, now = new Date()) {
  const y = now.getUTCFullYear();
  const out = [];
  for (let i = lookback - 1; i >= 0; i--) out.push(String(y - i));
  return out;
}

/** Build a snapshot from D1. Throws when D1 reads are unavailable. */
export async function buildStatsSnapshot(env) {
  if (!hasD1(env)) throw new Error("D1 unavailable");
  const now = new Date();
  const days90 = utcDayIds(90, now);
  const days32 = utcDayIds(32, now);
  const months = utcMonthIds(36, now);
  const years = utcYearIds(10, now);

  const topRows = await d1All(
    env,
    `SELECT url, count FROM link_clicks WHERE url IS NOT NULL AND url != '' ORDER BY count DESC LIMIT 80`
  );
  const clickDailyRows = await d1All(
    env,
    `SELECT date, hash, count FROM click_daily WHERE date >= ?`,
    [days90[0]]
  );
  const clickPeriodRows = await d1All(
    env,
    `SELECT kind, period, total FROM click_period WHERE (kind = 'month' AND period >= ?) OR (kind = 'year' AND period >= ?)`,
    [months[0], years[0]]
  );
  const presenceDailyRows = await d1All(
    env,
    `SELECT date, unique_visitors, heartbeats, signed_in_uniques FROM presence_daily WHERE date >= ?`,
    [days32[0]]
  );
  const presenceHourRows = await d1All(
    env,
    `SELECT date, hour, heartbeats, uniques FROM presence_hour WHERE date >= ?`,
    [days32[0]]
  );
  const presencePeriodRows = await d1All(
    env,
    `SELECT kind, period, unique_visitors, heartbeats FROM presence_period WHERE (kind = 'month' AND period >= ?) OR (kind = 'year' AND period >= ?)`,
    [months[0], years[0]]
  );
  const osRows = await d1All(
    env,
    `SELECT date, os, os_version, unique_visitors, heartbeats FROM presence_os_daily WHERE date >= ?`,
    [days32[0]]
  );
  const hwRows = await d1All(
    env,
    `SELECT kind, value, SUM(unique_visitors) AS unique_visitors, SUM(heartbeats) AS heartbeats
     FROM presence_hw_daily WHERE date >= ? GROUP BY kind, value`,
    [days32[0]]
  );

  const clickDailyByDate = new Map();
  for (const date of days90) clickDailyByDate.set(date, { date, total: 0, counts: {} });
  for (const row of clickDailyRows) {
    const date = String(row.date || "");
    const bucket = clickDailyByDate.get(date);
    if (!bucket) continue;
    const count = Number(row.count) || 0;
    const hash = String(row.hash || "");
    bucket.total += count;
    if (hash) bucket.counts[hash] = count;
  }

  const clickMonth = new Map(months.map((period) => [period, 0]));
  const clickYear = new Map(years.map((period) => [period, 0]));
  for (const row of clickPeriodRows) {
    const period = String(row.period || "");
    const total = Number(row.total) || 0;
    if (row.kind === "year" && clickYear.has(period)) clickYear.set(period, total);
    if (row.kind === "month" && clickMonth.has(period)) clickMonth.set(period, total);
  }

  const hoursByDate = new Map();
  for (const row of presenceHourRows) {
    const date = String(row.date || "");
    const hour = String(row.hour || "").padStart(2, "0");
    if (!hoursByDate.has(date)) hoursByDate.set(date, { hourHeartbeats: {}, hourUniques: {} });
    const slot = hoursByDate.get(date);
    slot.hourHeartbeats[hour] = Number(row.heartbeats) || 0;
    slot.hourUniques[hour] = Number(row.uniques) || 0;
  }
  const presenceByDate = new Map();
  for (const row of presenceDailyRows) {
    presenceByDate.set(String(row.date || ""), row);
  }

  const presenceMonth = new Map(months.map((period) => [period, { uniqueVisitors: 0, heartbeats: 0 }]));
  const presenceYear = new Map(years.map((period) => [period, { uniqueVisitors: 0, heartbeats: 0 }]));
  for (const row of presencePeriodRows) {
    const period = String(row.period || "");
    const rec = {
      uniqueVisitors: Number(row.unique_visitors) || 0,
      heartbeats: Number(row.heartbeats) || 0,
    };
    if (row.kind === "year" && presenceYear.has(period)) presenceYear.set(period, rec);
    if (row.kind === "month" && presenceMonth.has(period)) presenceMonth.set(period, rec);
  }

  const osTotals = new Map();
  const osDays = [];
  for (const row of osRows) {
    const os = String(row.os || "other");
    const osVersion = String(row.os_version || "unknown");
    const uniqueVisitors = Number(row.unique_visitors) || 0;
    const heartbeats = Number(row.heartbeats) || 0;
    osDays.push({
      date: String(row.date || ""),
      os,
      osVersion,
      uniqueVisitors,
      heartbeats,
    });
    const key = os + "\0" + osVersion;
    const cur = osTotals.get(key) || { os, osVersion, uniqueVisitors: 0, heartbeats: 0 };
    cur.uniqueVisitors += uniqueVisitors;
    cur.heartbeats += heartbeats;
    osTotals.set(key, cur);
  }

  const hardware = { ram: [], cores: [], arch: [], browser: [] };
  for (const row of hwRows) {
    const kind = String(row.kind || "");
    if (!hardware[kind]) continue;
    hardware[kind].push({
      value: String(row.value || "unknown"),
      uniqueVisitors: Number(row.unique_visitors) || 0,
      heartbeats: Number(row.heartbeats) || 0,
    });
  }

  return {
    capturedAt: now.toISOString(),
    quotaDays: quotaDays(now),
    topOpens: topRows
      .map((row) => ({ url: String(row.url || ""), count: Number(row.count) || 0 }))
      .filter((row) => row.url && row.count > 0),
    clickDaily: days90.map((date) => clickDailyByDate.get(date)),
    clickMonthly: months.map((period) => ({ period, total: clickMonth.get(period) || 0 })),
    clickYearly: years.map((period) => ({ period, total: clickYear.get(period) || 0 })),
    presenceDaily: days32.map((date) => {
      const row = presenceByDate.get(date) || {};
      const hours = hoursByDate.get(date) || { hourHeartbeats: {}, hourUniques: {} };
      return {
        date,
        uniqueVisitors: Number(row.unique_visitors) || 0,
        heartbeats: Number(row.heartbeats) || 0,
        signedInUniques: Number(row.signed_in_uniques) || 0,
        hourHeartbeats: hours.hourHeartbeats,
        hourUniques: hours.hourUniques,
      };
    }),
    presenceMonthly: months.map((period) => ({
      period,
      uniqueVisitors: presenceMonth.get(period).uniqueVisitors,
      heartbeats: presenceMonth.get(period).heartbeats,
    })),
    presenceYearly: years.map((period) => ({
      period,
      uniqueVisitors: presenceYear.get(period).uniqueVisitors,
      heartbeats: presenceYear.get(period).heartbeats,
    })),
    presenceOs: {
      days: osDays,
      totals: Array.from(osTotals.values()),
    },
    presenceHardware: hardware,
  };
}

export async function statsWritesBlocked(env) {
  if (!hasKv(env)) return false;
  try {
    const raw = await env.STATS_KV.get(WRITES_BLOCKED_KEY, "json");
    return !!(raw && raw.blocked);
  } catch (_) {
    return false;
  }
}

async function markWritesBlocked(env) {
  if (!hasKv(env)) return;
  await env.STATS_KV.put(
    WRITES_BLOCKED_KEY,
    JSON.stringify({ blocked: true, at: new Date().toISOString(), quotaDays: quotaDays() }),
    { expirationTtl: 172800 }
  );
}

async function clearWritesBlocked(env) {
  if (!hasKv(env)) return;
  try {
    await env.STATS_KV.delete(WRITES_BLOCKED_KEY);
  } catch (_) {}
}

export async function refreshStatsSnapshot(env, opts = {}) {
  const flushed = opts.drainQueue ? await flushStatsWriteQueueFully(env) : await flushStatsWriteQueue(env, 20);
  const existing = await readStatsSnapshot(env);
  const days = quotaDays();
  const rolled =
    !existing ||
    !existing.quotaDays ||
    existing.quotaDays.d1 !== days.d1 ||
    existing.quotaDays.firebase !== days.firebase;
  if (!opts.force && existing && !rolled) {
    const ageMs = Date.now() - Date.parse(existing.capturedAt || 0);
    if (Number.isFinite(ageMs) && ageMs < SNAPSHOT_MAX_AGE_MS) {
      return { ok: true, skipped: true, snapshot: existing, flushed };
    }
  }
  const snapshot = await buildStatsSnapshot(env);
  snapshot.flushed = flushed;
  const encoded = JSON.stringify(snapshot);
  if (encoded.length > SNAPSHOT_MAX_CHARS) {
    snapshot.clickDaily = (snapshot.clickDaily || []).map((row) => ({
      date: row.date,
      total: row.total,
      counts: {},
    }));
    snapshot.countsOmitted = true;
  }
  await writeStatsSnapshot(env, snapshot);
  return { ok: true, skipped: false, snapshot, flushed };
}

export async function enqueueStatsWrite(env, kind, payload) {
  if (!hasKv(env)) return false;
  try {
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    await env.STATS_KV.put(
      QUEUE_PREFIX + id,
      JSON.stringify({ id, kind, payload, createdAt: new Date().toISOString() })
    );
    await markWritesBlocked(env);
    return true;
  } catch (err) {
    console.error("stats_queue_enqueue_failed", err);
    return false;
  }
}

async function listQueueItems(env, limit = 40) {
  if (!hasKv(env)) return [];
  const out = [];
  let cursor;
  const cap = Math.max(1, Math.min(Number(limit) || 40, 200));
  do {
    const page = await env.STATS_KV.list({ prefix: QUEUE_PREFIX, cursor, limit: Math.min(100, cap - out.length) });
    for (const key of page.keys || []) {
      const item = await env.STATS_KV.get(key.name, "json");
      if (item && item.kind) out.push({ key: key.name, item });
      if (out.length >= cap) break;
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor && out.length < cap);
  return out;
}

function isAlreadyApplied(err) {
  return /UNIQUE constraint failed:\s*stats_queue_applied\.id/i.test(String((err && err.message) || err || ""));
}

export async function flushStatsWriteQueue(env, limit = 40) {
  if (!hasKv(env) || !hasD1(env)) return { flushed: 0, remaining: 0 };
  const items = await listQueueItems(env, limit);
  let flushed = 0;
  for (const row of items) {
    const id = String((row.item && row.item.id) || row.key.replace(QUEUE_PREFIX, ""));
    try {
      if (row.item.kind === "click") {
        await replayClick(env, row.item.payload || {}, id);
      } else if (row.item.kind === "presence") {
        await replayPresence(env, row.item.payload || {}, id);
      } else {
        await env.STATS_KV.delete(row.key);
        flushed += 1;
        continue;
      }
      await env.STATS_KV.delete(row.key);
      flushed += 1;
    } catch (err) {
      if (isAlreadyApplied(err)) {
        await env.STATS_KV.delete(row.key);
        flushed += 1;
        continue;
      }
      if (isQuotaError(err)) break;
      console.error("stats_queue_replay_failed", row.item.kind, err);
    }
  }
  const listed = await env.STATS_KV.list({ prefix: QUEUE_PREFIX, limit: 1 });
  const remaining = listed.keys && listed.keys.length ? 1 : 0;
  if (!remaining) await clearWritesBlocked(env);
  return { flushed, remaining };
}

export async function flushStatsWriteQueueFully(env) {
  let flushed = 0;
  for (let i = 0; i < 15; i++) {
    const result = await flushStatsWriteQueue(env, 40);
    flushed += result.flushed;
    if (!result.remaining || result.flushed === 0) return { flushed, remaining: result.remaining };
  }
  return { flushed, remaining: 1 };
}

async function replayClick(env, payload, id) {
  const hash = String(payload.hash || "");
  const url = String(payload.url || "");
  const at = Number(payload.at) || Date.now();
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("bad click hash");
  const when = new Date(at);
  const day = utcDateId(when);
  const month = day.slice(0, 7);
  const year = day.slice(0, 4);
  const applied = id
    ? [env.DB.prepare(`INSERT INTO stats_queue_applied (id, applied_at) VALUES (?, ?)`).bind(String(id), Date.now())]
    : [];
  await env.DB.batch([
    ...applied,
    env.DB.prepare(
      `INSERT INTO link_clicks (hash, url, count, updated) VALUES (?, ?, 1, ?)
       ON CONFLICT(hash) DO UPDATE SET
         count = link_clicks.count + 1,
         url = COALESCE(NULLIF(excluded.url, ''), link_clicks.url),
         updated = excluded.updated`
    ).bind(hash, url, at),
    env.DB.prepare(
      `INSERT INTO click_daily (date, hash, count) VALUES (?, ?, 1)
       ON CONFLICT(date, hash) DO UPDATE SET count = click_daily.count + 1`
    ).bind(day, hash),
    env.DB.prepare(
      `INSERT INTO click_period (kind, period, total, updated) VALUES ('month', ?, 1, ?)
       ON CONFLICT(kind, period) DO UPDATE SET total = click_period.total + 1, updated = excluded.updated`
    ).bind(month, at),
    env.DB.prepare(
      `INSERT INTO click_period (kind, period, total, updated) VALUES ('year', ?, 1, ?)
       ON CONFLICT(kind, period) DO UPDATE SET total = click_period.total + 1, updated = excluded.updated`
    ).bind(year, at),
  ]);
}

async function replayPresence(env, payload, id) {
  const when = new Date(Number(payload.at) || Date.now());
  const day = utcDateId(when);
  const month = day.slice(0, 7);
  const year = day.slice(0, 4);
  const hour = String(when.getUTCHours()).padStart(2, "0");
  const ts = when.getTime();
  const firstDay = payload.firstDay ? 1 : 0;
  const firstHour = payload.firstHour ? 1 : 0;
  const firstMonth = payload.firstMonth ? 1 : 0;
  const firstYear = payload.firstYear ? 1 : 0;
  const firstSigned = payload.firstSignedInDay ? 1 : 0;
  const firstUserDay = payload.firstUserDay ? 1 : 0;
  const stmts = [
    ...(id ? [env.DB.prepare(`INSERT INTO stats_queue_applied (id, applied_at) VALUES (?, ?)`).bind(String(id), Date.now())] : []),
    env.DB.prepare(
      `INSERT INTO presence_daily (date, unique_visitors, heartbeats, signed_in_uniques, updated)
       VALUES (?, ?, 1, ?, ?)
       ON CONFLICT(date) DO UPDATE SET
         unique_visitors = presence_daily.unique_visitors + excluded.unique_visitors,
         heartbeats = presence_daily.heartbeats + 1,
         signed_in_uniques = presence_daily.signed_in_uniques + excluded.signed_in_uniques,
         updated = excluded.updated`
    ).bind(day, firstDay, firstSigned, ts),
    env.DB.prepare(
      `INSERT INTO presence_hour (date, hour, heartbeats, uniques) VALUES (?, ?, 1, ?)
       ON CONFLICT(date, hour) DO UPDATE SET
         heartbeats = presence_hour.heartbeats + 1,
         uniques = presence_hour.uniques + excluded.uniques`
    ).bind(day, hour, firstHour),
    env.DB.prepare(
      `INSERT INTO presence_period (kind, period, unique_visitors, heartbeats, updated)
       VALUES ('month', ?, ?, 1, ?)
       ON CONFLICT(kind, period) DO UPDATE SET
         unique_visitors = presence_period.unique_visitors + excluded.unique_visitors,
         heartbeats = presence_period.heartbeats + 1,
         updated = excluded.updated`
    ).bind(month, firstMonth, ts),
    env.DB.prepare(
      `INSERT INTO presence_period (kind, period, unique_visitors, heartbeats, updated)
       VALUES ('year', ?, ?, 1, ?)
       ON CONFLICT(kind, period) DO UPDATE SET
         unique_visitors = presence_period.unique_visitors + excluded.unique_visitors,
         heartbeats = presence_period.heartbeats + 1,
         updated = excluded.updated`
    ).bind(year, firstYear, ts),
  ];
  if (payload.uidHash && payload.label) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO presence_user_totals (uid_hash, label, heartbeats, days_active, last_seen, updated)
         VALUES (?, ?, 1, ?, ?, ?)
         ON CONFLICT(uid_hash) DO UPDATE SET
           label = excluded.label,
           heartbeats = presence_user_totals.heartbeats + 1,
           days_active = presence_user_totals.days_active + excluded.days_active,
           last_seen = excluded.last_seen,
           updated = excluded.updated`
      ).bind(String(payload.uidHash), String(payload.label), firstUserDay, ts, ts)
    );
  }
  if (payload.os) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO presence_os_daily (date, os, os_version, unique_visitors, heartbeats, updated)
         VALUES (?, ?, ?, ?, 1, ?)
         ON CONFLICT(date, os, os_version) DO UPDATE SET
           unique_visitors = presence_os_daily.unique_visitors + excluded.unique_visitors,
           heartbeats = presence_os_daily.heartbeats + 1,
           updated = excluded.updated`
      ).bind(day, String(payload.os), String(payload.osVersion || "unknown"), firstDay, ts)
    );
  }
  const hwRows = [
    ["ram", payload.ram],
    ["cores", payload.cores],
    ["arch", payload.arch],
    ["browser", payload.browser],
  ];
  for (const [kind, value] of hwRows) {
    if (!value) continue;
    stmts.push(
      env.DB.prepare(
        `INSERT INTO presence_hw_daily (date, kind, value, unique_visitors, heartbeats, updated)
         VALUES (?, ?, ?, ?, 1, ?)
         ON CONFLICT(date, kind, value) DO UPDATE SET
           unique_visitors = presence_hw_daily.unique_visitors + excluded.unique_visitors,
           heartbeats = presence_hw_daily.heartbeats + 1,
           updated = excluded.updated`
      ).bind(day, kind, String(value), firstDay, ts)
    );
  }
  await env.DB.batch(stmts);
}

export function snapshotFallbackPayload(snapshot, reason, recordingLive, extra) {
  return {
    ok: true,
    via: "d1",
    fallback: true,
    stale: true,
    reason,
    recordingLive: !!recordingLive,
    capturedAt: snapshot && snapshot.capturedAt,
    notice: fallbackNotice(reason, recordingLive),
    ...(extra || {}),
  };
}
