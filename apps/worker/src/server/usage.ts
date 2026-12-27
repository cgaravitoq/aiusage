import type { UsageDay, UsageReport } from "@/server/report";

export const usageRanges = ["day", "week", "month"] as const;

export type UsageRange = (typeof usageRanges)[number];

export interface UsageTotals {
  input: number;
  output: number;
  cache_create: number;
  cache_read: number;
  tokens: number;
  cost_usd: number;
}

export interface UsageModelSummary {
  model: string;
  tokens: number;
  cost_usd: number;
}

export interface UsageProviderSummary {
  provider: string;
  tokens: number;
  cost_usd: number;
  models: UsageModelSummary[];
}

export interface UsageDaySummary {
  date: string;
  tokens: number;
  cost_usd: number;
}

export interface UsageSummary {
  login: string;
  range: UsageRange;
  from: string;
  to: string;
  timezone: string;
  totals: UsageTotals;
  providers: UsageProviderSummary[];
  days: UsageDaySummary[];
}

interface UsageAmount {
  tokens: number;
  cost_usd: number;
}

interface ProviderUsage extends UsageAmount {
  models: Map<string, UsageAmount>;
}

interface FoundUser {
  id: number;
  login: string;
  timezone: string;
}

const platformUuid =
  /[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;
const linuxMachineId = /[0-9a-f]{32}$/;

/** A collector old enough to prefix the identifier with the hostname reports one
 * machine under a new id on every network it joins, so the suffix rules. */
export function canonicalMachineId(machine: string): string {
  return (
    platformUuid.exec(machine)?.[0] ??
    linuxMachineId.exec(machine)?.[0] ??
    machine
  );
}

const encoder = new TextEncoder();

export const d1BatchLimit = 1000;

function batchesOf(
  head: D1PreparedStatement[],
  groups: D1PreparedStatement[][],
): D1PreparedStatement[][] {
  const batches: D1PreparedStatement[][] = [];
  let batch = [...head];
  for (const group of groups) {
    if (group.length > d1BatchLimit) {
      if (batch.length > 0) {
        batches.push(batch);
        batch = [];
      }
      for (let start = 0; start < group.length; start += d1BatchLimit) {
        batches.push(group.slice(start, start + d1BatchLimit));
      }
      continue;
    }
    if (batch.length + group.length > d1BatchLimit) {
      batches.push(batch);
      batch = [];
    }
    batch.push(...group);
  }
  if (batch.length > 0) {
    batches.push(batch);
  }
  return batches;
}

/** D1 bills a row written per row deleted, updated or inserted, and a collector
 * posts its whole window on every run, so the writes below only touch what the
 * report changed. The report is authoritative for its window: the gap prune
 * drops the dates it no longer carries, the date prune drops the models it no
 * longer carries on a date it still reports, and the upsert leaves a row alone
 * while it already holds the reported numbers. An unchanged report writes none
 * of them. A provider missing from the report's own list was read only in part,
 * so its rows are a lower bound: they replace a stored one only when they carry
 * more tokens. */
const pruneGapSql = `DELETE FROM usage_days
WHERE user_id = ? AND machine_id = ? AND provider = ? AND date > ? AND date < ?`;

const pruneDateSql = `DELETE FROM usage_days
WHERE user_id = ? AND machine_id = ? AND provider = ? AND date = ?
  AND model NOT IN (SELECT value FROM json_each(?))`;

const upsertDaySql = `INSERT INTO usage_days (
  user_id, machine_id, date, provider, model, input, output, cache_create,
  cache_read, cost_usd
)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (user_id, machine_id, date, provider, model) DO UPDATE SET
  input = excluded.input,
  output = excluded.output,
  cache_create = excluded.cache_create,
  cache_read = excluded.cache_read,
  cost_usd = excluded.cost_usd,
  updated_at = CURRENT_TIMESTAMP
WHERE (? OR excluded.input + excluded.output + excluded.cache_create
    + excluded.cache_read > usage_days.input + usage_days.output
    + usage_days.cache_create + usage_days.cache_read)
  AND (usage_days.input IS NOT excluded.input
  OR usage_days.output IS NOT excluded.output
  OR usage_days.cache_create IS NOT excluded.cache_create
  OR usage_days.cache_read IS NOT excluded.cache_read
  OR usage_days.cost_usd IS NOT excluded.cost_usd)`;

export async function hashApiKey(key: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(key));
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export async function authenticateApiKey(
  db: D1Database,
  key: string,
): Promise<number | null> {
  const row = await db
    .prepare(
      "SELECT user_id FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL",
    )
    .bind(await hashApiKey(key))
    .first<{ user_id: number }>();
  return row?.user_id ?? null;
}

interface ReportDate {
  date: string;
  rows: UsageDay[];
}

function reportDates(days: UsageDay[]): ReportDate[] {
  const dates: ReportDate[] = [];
  for (const day of [...days].sort((a, b) => a.date.localeCompare(b.date))) {
    const last = dates.at(-1);
    if (last !== undefined && last.date === day.date) {
      last.rows.push(day);
    } else {
      dates.push({ date: day.date, rows: [day] });
    }
  }
  return dates;
}

export async function recordUsage(
  db: D1Database,
  userId: number,
  report: UsageReport,
  now: Date,
): Promise<void> {
  const timezone = report.timezone ?? "UTC";
  const machine = canonicalMachineId(report.machine);
  const providers = report.providers ?? [];
  const dates = reportDates(report.days);

  const head = [
    db
      .prepare(
        "DELETE FROM usage_days WHERE user_id = ? AND machine_id = ? AND (SELECT timezone FROM machines WHERE user_id = ? AND machine_id = ?) <> ?",
      )
      .bind(userId, machine, userId, machine, timezone),
    db
      .prepare(
        "INSERT INTO machines (user_id, machine_id, last_seen, timezone) VALUES (?, ?, ?, ?) ON CONFLICT (user_id, machine_id) DO UPDATE SET last_seen = excluded.last_seen, timezone = excluded.timezone",
      )
      .bind(userId, machine, now.toISOString(), timezone),
  ];

  const groups: D1PreparedStatement[][] = [];
  let previous: string | undefined;
  for (const entry of dates) {
    groups.push([
      ...providers.flatMap((provider) => {
        const models = entry.rows
          .filter((row) => row.provider === provider)
          .map((row) => row.model);
        const pruneDate = db
          .prepare(pruneDateSql)
          .bind(userId, machine, provider, entry.date, JSON.stringify(models));
        return previous === undefined
          ? [pruneDate]
          : [
              db
                .prepare(pruneGapSql)
                .bind(userId, machine, provider, previous, entry.date),
              pruneDate,
            ];
      }),
      ...entry.rows.map((day) =>
        db
          .prepare(upsertDaySql)
          .bind(
            userId,
            machine,
            day.date,
            day.provider,
            day.model,
            day.input,
            day.output,
            day.cache_create,
            day.cache_read,
            day.cost_usd,
            report.providers?.includes(day.provider) === false ? 0 : 1,
          ),
      ),
    ]);
    previous = entry.date;
  }

  for (const batch of batchesOf(head, groups)) {
    await db.batch(batch);
  }
}

async function findUser(
  db: D1Database,
  login: string,
): Promise<FoundUser | null> {
  const row = await db
    .prepare(
      `SELECT users.id, users.github_login, machines.timezone
      FROM users LEFT JOIN machines ON machines.user_id = users.id
      WHERE users.github_login = ?
      ORDER BY machines.last_seen DESC, machines.machine_id
      LIMIT 1`,
    )
    .bind(login.toLowerCase())
    .first<{ id: number; github_login: string; timezone: string | null }>();
  return row === null
    ? null
    : { id: row.id, login: row.github_login, timezone: row.timezone ?? "UTC" };
}

function rangeDays(range: UsageRange): number {
  if (range === "day") return 1;
  if (range === "week") return 7;
  return 30;
}

function windowFor(range: UsageRange, now: Date, timezone: string) {
  const to = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  const [year, month, day] = to.split("-").map(Number);
  const from = new Date(
    Date.UTC(year, month - 1, day - (rangeDays(range) - 1)),
  );
  return { from: from.toISOString().slice(0, 10), to };
}

function ranked<K extends string, V extends UsageAmount>(
  entries: Map<K, V>,
): [K, V][] {
  return [...entries].sort(
    ([aName, a], [bName, b]) =>
      b.tokens - a.tokens || aName.localeCompare(bName),
  );
}

export async function summarizeUsage(
  db: D1Database,
  login: string,
  range: UsageRange,
  now: Date,
): Promise<UsageSummary | null> {
  const user = await findUser(db, login);
  if (user === null) return null;

  const { timezone } = user;
  const { from, to } = windowFor(range, now, timezone);
  const rows = await db
    .prepare(
      `SELECT date, provider, model, SUM(input) AS input, SUM(output) AS output,
        SUM(cache_create) AS cache_create, SUM(cache_read) AS cache_read,
        SUM(cost_usd) AS cost_usd
      FROM usage_days
      WHERE user_id = ? AND date >= ? AND date <= ?
      GROUP BY date, provider, model`,
    )
    .bind(user.id, from, to)
    .all<UsageDay>();

  const totals: UsageTotals = {
    input: 0,
    output: 0,
    cache_create: 0,
    cache_read: 0,
    tokens: 0,
    cost_usd: 0,
  };
  const providers = new Map<string, ProviderUsage>();
  const days = new Map<string, UsageAmount>();

  for (const row of rows.results) {
    const tokens = row.input + row.output + row.cache_create + row.cache_read;
    totals.input += row.input;
    totals.output += row.output;
    totals.cache_create += row.cache_create;
    totals.cache_read += row.cache_read;
    totals.tokens += tokens;
    totals.cost_usd += row.cost_usd;

    const provider = providers.get(row.provider) ?? {
      tokens: 0,
      cost_usd: 0,
      models: new Map<string, UsageAmount>(),
    };
    provider.tokens += tokens;
    provider.cost_usd += row.cost_usd;
    const model = provider.models.get(row.model) ?? { tokens: 0, cost_usd: 0 };
    model.tokens += tokens;
    model.cost_usd += row.cost_usd;
    provider.models.set(row.model, model);
    providers.set(row.provider, provider);

    const day = days.get(row.date) ?? { tokens: 0, cost_usd: 0 };
    day.tokens += tokens;
    day.cost_usd += row.cost_usd;
    days.set(row.date, day);
  }

  return {
    login: user.login,
    range,
    from,
    to,
    timezone,
    totals,
    providers: ranked(providers).map(([provider, usage]) => ({
      provider,
      tokens: usage.tokens,
      cost_usd: usage.cost_usd,
      models: ranked(usage.models).map(([model, modelUsage]) => ({
        model,
        tokens: modelUsage.tokens,
        cost_usd: modelUsage.cost_usd,
      })),
    })),
    days: [...days]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, usage]) => ({
        date,
        tokens: usage.tokens,
        cost_usd: usage.cost_usd,
      })),
  };
}
