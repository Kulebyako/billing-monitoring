/** Telegram MarkdownV2 helpers (parse_mode=MarkdownV2). */

const MD_SPECIAL = /([_*\[\]()~`>#+\-=|{}.!\\])/g;

export function escMd(s: string | number | null | undefined): string {
  return String(s ?? '').replace(MD_SPECIAL, '\\$1');
}

export function b(s: string | number): string {
  return `*${escMd(s)}*`;
}

export function i(s: string | number): string {
  return `_${escMd(s)}_`;
}

export function code(s: string | number): string {
  return `\`${String(s ?? '').replace(/([\`\\])/g, '\\$1')}\``;
}

/** Monospace pre-block. Inside it only `\` and backticks need escaping. */
export function pre(lines: string[]): string {
  return ['```', ...lines.map((line) => line.replace(/[\\`]/g, '\\$&')), '```'].join('\n');
}

export function link(url: string, label: string): string {
  const safeUrl = String(url).replace(/([)\\])/g, '\\$1');
  return `[${escMd(label)}](${safeUrl})`;
}

export function section(title: string, bodyLines: string[]): string {
  const body = bodyLines.filter((l) => l.length > 0).join('\n');
  return body ? `${b(title)}\n${body}` : b(title);
}

export function bullet(text: string): string {
  return `• ${text}`;
}

export function kv(key: string, value: string): string {
  return `${escMd(key)}: ${value}`;
}

export function nowMoscow(): string {
  return new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Moscow',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date());
}

export function joinBlocks(blocks: string[]): string {
  return blocks.filter(Boolean).join('\n\n');
}

/** Prepaid balance is meaningful only for these providers. */
export const BALANCE_PROVIDERS = new Set(['hsvds', 'vpsville']);

export function tracksBalance(provider: string): boolean {
  return BALANCE_PROVIDERS.has(provider);
}

// ---------------------------------------------------------------------------
// Shared load thresholds
// ---------------------------------------------------------------------------

/**
 * Load thresholds for CPU / RAM / disk, used by the Telegram digest.
 *
 * The monitoring panel (`src/public/app.js`, `MONITOR_PROBLEM_PCT`) marks a
 * host as problematic at the same 90 % — keep both in sync. Everything in the
 * Telegram layer (colours, filtering, legend) is derived from these two
 * constants, so 92 %-style one-off thresholds cannot creep back in.
 */
export const LOAD_WARN_PCT = 80;
export const LOAD_CRIT_PCT = 90;

/** 🟡 80–89% · 🔴 ≥90% — built from the constants above. */
export const LOAD_LEGEND = `🟡 ${LOAD_WARN_PCT}–${LOAD_CRIT_PCT - 1}% · 🔴 ≥${LOAD_CRIT_PCT}%`;

export type LoadLevel = 'ok' | 'warn' | 'crit';

export function loadLevel(value: number | null | undefined): LoadLevel {
  if (value == null || !Number.isFinite(value)) return 'ok';
  if (value >= LOAD_CRIT_PCT) return 'crit';
  if (value >= LOAD_WARN_PCT) return 'warn';
  return 'ok';
}

// ---------------------------------------------------------------------------
// Hourly digest: pure data → message renderer
// ---------------------------------------------------------------------------

export type SummaryAvailability = {
  icmpUp: number;
  icmpTotal: number;
  icmpDownHosts: string[];
  nodeUp: number;
  nodeTotal: number;
  nodeDownHosts: string[];
  /** Seconds. */
  rttP50: number | null;
  /** Seconds. */
  rttP95: number | null;
};

export type SummaryLoadRow = {
  host: string;
  cpu: number | null;
  ram: number | null;
  disk: number | null;
};

export type SummaryPayment = {
  provider: string;
  name: string;
  /** `YYYY-MM-DD`. */
  dueAt: string;
  daysLeft: number;
  amount: number | null;
  currency: string | null;
};

export type SummaryLowBalance = {
  provider: string;
  name: string;
  balance: number;
  currency: string | null;
  threshold: number;
};

export type SummarySyncError = {
  provider: string;
  message: string;
};

export type SummaryBilling = {
  payments: SummaryPayment[];
  lowBalances: SummaryLowBalance[];
  syncErrors: SummarySyncError[];
};

export type SummaryUfw = {
  total: number;
  hosts: number;
  top: Array<{ host: string; count: number }>;
};

/** What changed since the previous digest. `null` means "first run". */
export type SummaryDelta = {
  added: string[];
  recovered: string[];
  /** Hosts that were up in the previous digest and are down now. */
  outages?: string[];
};

export type FleetHostState = {
  hosts: string[];
  down: string[];
};

export type SummarySnapshot = {
  title: string;
  /** Pre-formatted MSK timestamp (`nowMoscow()`), keeps the renderer pure. */
  now: string;
  availability: SummaryAvailability;
  load: SummaryLoadRow[];
  billing: SummaryBilling;
  ufw: SummaryUfw | null;
  /** `null`/absent → no "С прошлой сводки" line (first digest after restart). */
  delta?: SummaryDelta | null;
};

const LOAD_TABLE_ROWS = 5;
const HOST_LIST = 6;
const PAYMENT_ROWS = 6;
const LOW_BALANCE_ROWS = 6;
const SYNC_ERROR_ROWS = 3;
const HOST_NAME_MAX = 22;
const SYNC_ERROR_MAX = 80;

const CURRENCY_SYMBOLS: Record<string, string> = {
  RUB: '₽',
  RUR: '₽',
  USD: '$',
  EUR: '€',
  KZT: '₸',
  UAH: '₴',
  BYN: 'Br',
};

/** Russian plural: 1 проблема / 2 проблемы / 5 проблем. */
function pluralRu(n: number, forms: readonly [string, string, string]): string {
  const abs = Math.abs(n) % 100;
  const last = abs % 10;
  if (abs > 10 && abs < 20) return forms[2];
  if (last === 1) return forms[0];
  if (last >= 2 && last <= 4) return forms[1];
  return forms[2];
}

function fmtInt(value: number): string {
  return new Intl.NumberFormat('ru-RU').format(Math.round(value));
}

function fmtMoney(value: number | null | undefined, currency: string | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  const num = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 }).format(value);
  const cur = (currency ?? '').trim().toUpperCase();
  if (!cur) return num;
  return `${num} ${CURRENCY_SYMBOLS[cur] ?? cur}`;
}

function fmtSeconds(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds)) return '—';
  return `${(seconds * 1000).toFixed(1)} ms`;
}

function fmtPct(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return `${Math.round(value)}%`;
}

function fmtDueDate(dueAt: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dueAt);
  return m ? `${m[3]}.${m[2]}` : dueAt;
}

function fmtDaysLeft(days: number): string {
  const d = Math.trunc(days);
  if (d < 0) {
    const n = Math.abs(d);
    return `просрочено ${n} ${pluralRu(n, ['день', 'дня', 'дней'])}`;
  }
  if (d === 0) return 'сегодня';
  return `через ${d} ${pluralRu(d, ['день', 'дня', 'дней'])}`;
}

function shortSyncError(message: string): string {
  const oneLine = message.replace(/\s+/g, ' ').trim();
  return oneLine.length > SYNC_ERROR_MAX ? `${oneLine.slice(0, SYNC_ERROR_MAX - 1)}…` : oneLine;
}

/** Comma-separated host names, capped at `limit` with a `+N ещё` tail (raw). */
function hostList(hosts: string[], limit = HOST_LIST): string {
  const shown = hosts.slice(0, limit);
  const rest = hosts.length - shown.length;
  return rest > 0 ? `${shown.join(', ')} +${rest} ещё` : shown.join(', ');
}

function truncateHost(host: string): string {
  return host.length > HOST_NAME_MAX ? `${host.slice(0, HOST_NAME_MAX - 1)}…` : host;
}

function renderVerdict(s: SummarySnapshot): string {
  const a = s.availability;
  const reasons: string[] = [];
  let total = 0;
  const add = (n: number, forms: readonly [string, string, string]): void => {
    if (n <= 0) return;
    total += n;
    reasons.push(`${n} ${pluralRu(n, forms)}`);
  };

  add(a.nodeDownHosts.length, ['node', 'node', 'node']);
  add(a.icmpDownHosts.length, ['ICMP', 'ICMP', 'ICMP']);

  let cpuCrit = 0;
  let ramCrit = 0;
  let diskCrit = 0;
  for (const row of s.load) {
    if (row.cpu != null && row.cpu >= LOAD_CRIT_PCT) cpuCrit += 1;
    if (row.ram != null && row.ram >= LOAD_CRIT_PCT) ramCrit += 1;
    if (row.disk != null && row.disk >= LOAD_CRIT_PCT) diskCrit += 1;
  }
  add(cpuCrit, ['CPU', 'CPU', 'CPU']);
  add(ramCrit, ['RAM', 'RAM', 'RAM']);
  add(diskCrit, ['диск', 'диска', 'дисков']);

  add(s.billing.payments.length, ['оплата', 'оплаты', 'оплат']);
  add(s.billing.lowBalances.length, [
    'низкий баланс',
    'низких баланса',
    'низких балансов',
  ]);
  add(s.billing.syncErrors.length, [
    'ошибка синка',
    'ошибки синка',
    'ошибок синка',
  ]);

  if (total === 0) return '🟢 Всё в норме';
  return `🔴 ${total} ${pluralRu(total, ['проблема', 'проблемы', 'проблем'])}: ${reasons.join(' · ')}`;
}

function renderDelta(delta: SummaryDelta | null | undefined): string {
  if (!delta) return '';
  const added = [...new Set(delta.added)].sort();
  const recovered = [...new Set(delta.recovered)].sort();
  const outages = [...new Set(delta.outages ?? [])].sort();
  if (added.length === 0 && recovered.length === 0 && outages.length === 0) {
    return i('С прошлой сводки: Без изменений');
  }
  const parts: string[] = [];
  if (added.length) parts.push(`➕ ${hostList(added)}`);
  if (recovered.length) parts.push(`✅ ${hostList(recovered)}`);
  if (outages.length) parts.push(`❌ ${hostList(outages)}`);
  return i(`С прошлой сводки: ${parts.join(' · ')}`);
}

function renderAvailability(a: SummaryAvailability): string {
  const status = (total: number, down: number): string =>
    total === 0 ? '—' : down === 0 ? '🟢' : '🔴';
  const lines = [
    `${escMd('ICMP')} ${code(`${a.icmpUp}/${a.icmpTotal}`)} ${status(a.icmpTotal, a.icmpDownHosts.length)}` +
      (a.icmpDownHosts.length ? ` · down: ${escMd(hostList(a.icmpDownHosts))}` : ''),
    `${escMd('node')} ${code(`${a.nodeUp}/${a.nodeTotal}`)} ${status(a.nodeTotal, a.nodeDownHosts.length)}` +
      (a.nodeDownHosts.length ? ` · down: ${escMd(hostList(a.nodeDownHosts))}` : ''),
    `${escMd('RTT')} p50 ${code(fmtSeconds(a.rttP50))} · p95 ${code(fmtSeconds(a.rttP95))}`,
  ];
  return section('Доступность', lines);
}

type PreparedLoadRow = {
  host: string;
  cpu: string;
  ram: string;
  disk: string;
  worst: number;
};

function prepareLoadRow(row: SummaryLoadRow): PreparedLoadRow | null {
  const values = [row.cpu, row.ram, row.disk].filter(
    (v): v is number => v != null && Number.isFinite(v),
  );
  if (values.length === 0) return null;
  const worst = Math.max(...values);
  if (worst < LOAD_WARN_PCT) return null;
  return {
    host: truncateHost(row.host),
    cpu: fmtPct(row.cpu),
    ram: fmtPct(row.ram),
    disk: fmtPct(row.disk),
    worst,
  };
}

/** Column-aligned mono table (escaped for the pre-block later). */
function buildLoadTable(rows: PreparedLoadRow[]): string[] {
  const hostW = Math.max(4, ...rows.map((r) => r.host.length));
  const cpuW = Math.max(3, ...rows.map((r) => r.cpu.length));
  const ramW = Math.max(3, ...rows.map((r) => r.ram.length));
  const diskW = Math.max(4, ...rows.map((r) => r.disk.length));
  const line = (host: string, cpu: string, ram: string, disk: string): string =>
    [host.padEnd(hostW), cpu.padStart(cpuW), ram.padStart(ramW), disk.padStart(diskW)].join(
      '  ',
    );
  return [
    line('хост', 'CPU', 'RAM', 'disk'),
    ...rows.map((r) => line(r.host, r.cpu, r.ram, r.disk)),
  ];
}

function renderLoad(rows: SummaryLoadRow[]): string {
  const hot = rows
    .map(prepareLoadRow)
    .filter((r): r is PreparedLoadRow => r !== null)
    .sort((a, b) => b.worst - a.worst || a.host.localeCompare(b.host));
  if (hot.length === 0) {
    return section('Нагрузка', [`✅ ${escMd(`всё ниже ${LOAD_WARN_PCT}%`)}`]);
  }
  const shown = hot.slice(0, LOAD_TABLE_ROWS);
  const table = buildLoadTable(shown);
  const rest = hot.length - shown.length;
  if (rest > 0) table.push(`+${rest} ещё`);
  return section('Нагрузка', [pre(table), i(LOAD_LEGEND)]);
}

function renderBilling(billing: SummaryBilling): string {
  const lines: string[] = [];
  const lowByKey = new Map<string, SummaryLowBalance>();
  for (const low of billing.lowBalances) lowByKey.set(`${low.provider}\u0000${low.name}`, low);

  const payments = [...billing.payments].sort(
    (a, b) => a.daysLeft - b.daysLeft || a.provider.localeCompare(b.provider),
  );
  const shownPayments = payments.slice(0, PAYMENT_ROWS);
  const paymentKeys = new Set<string>();
  for (const p of shownPayments) {
    const key = `${p.provider}\u0000${p.name}`;
    paymentKeys.add(key);
    const parts = [
      `${p.provider} · ${p.name} — ${fmtDueDate(p.dueAt)}`,
      fmtDaysLeft(p.daysLeft),
    ];
    if (p.amount != null && Number.isFinite(p.amount)) {
      parts.push(fmtMoney(p.amount, p.currency));
    }
    const low = lowByKey.get(key);
    if (low) {
      parts.push(
        `баланс ${fmtMoney(low.balance, low.currency)} · порог ${fmtMoney(low.threshold, low.currency)}`,
      );
    }
    lines.push(bullet(escMd(`Оплата: ${parts.join(' · ')}`)));
  }
  if (payments.length > shownPayments.length) {
    const rest = payments.length - shownPayments.length;
    lines.push(bullet(escMd(`ещё ${rest} ${pluralRu(rest, ['оплата', 'оплаты', 'оплат'])}`)));
  }

  const lowOnly = billing.lowBalances
    .filter((low) => !paymentKeys.has(`${low.provider}\u0000${low.name}`))
    .sort((a, b) => a.balance - b.balance || a.provider.localeCompare(b.provider));
  for (const low of lowOnly.slice(0, LOW_BALANCE_ROWS)) {
    lines.push(
      bullet(
        escMd(
          `Пополнить: ${low.provider} · ${low.name} — баланс ${fmtMoney(low.balance, low.currency)} · порог ${fmtMoney(low.threshold, low.currency)}`,
        ),
      ),
    );
  }
  if (lowOnly.length > LOW_BALANCE_ROWS) {
    const rest = lowOnly.length - LOW_BALANCE_ROWS;
    lines.push(
      bullet(
        escMd(
          `ещё ${rest} ${pluralRu(rest, ['низкий баланс', 'низких баланса', 'низких балансов'])}`,
        ),
      ),
    );
  }

  const errors = [...billing.syncErrors].sort(
    (a, b) => a.provider.localeCompare(b.provider) || a.message.localeCompare(b.message),
  );
  for (const err of errors.slice(0, SYNC_ERROR_ROWS)) {
    lines.push(bullet(escMd(`Ошибка синка: ${err.provider} — ${shortSyncError(err.message)}`)));
  }
  if (errors.length > SYNC_ERROR_ROWS) {
    const rest = errors.length - SYNC_ERROR_ROWS;
    lines.push(
      bullet(
        escMd(`ещё ${rest} ${pluralRu(rest, ['ошибка синка', 'ошибки синка', 'ошибок синка'])}`),
      ),
    );
  }

  if (lines.length === 0) {
    return section('Биллинг', [`✅ ${escMd('без срочного')}`]);
  }
  return section('Биллинг', lines);
}

function renderUfw(ufw: SummaryUfw | null | undefined): string {
  if (!ufw || ufw.total <= 0 || ufw.top.length === 0) return '';
  const top = ufw.top
    .filter((row) => row.count > 0)
    .slice(0, 3)
    .map((row) => `${row.host} (${fmtInt(row.count)})`);
  const total = fmtInt(ufw.total);
  const hosts = ufw.hosts > 0 ? ufw.hosts : top.length;
  const line =
    `UFW 1ч: ${total} ${pluralRu(ufw.total, ['блокировка', 'блокировки', 'блокировок'])}` +
    ` на ${hosts} ${pluralRu(hosts, ['хосте', 'хостах', 'хостах'])}` +
    (top.length ? ` · топ-3: ${top.join(' · ')}` : '');
  return escMd(line);
}

/**
 * Render the hourly /status digest from a data snapshot.
 *
 * Pure: no timers, env, DB or VictoriaMetrics access — `scripts/tg-summary-preview.mjs`
 * and the bot both use this exact function.
 */
export function renderSummary(snapshot: SummarySnapshot): string {
  const header = [
    `${b(snapshot.title)} · ${i(snapshot.now)}`,
    renderVerdict(snapshot),
    renderDelta(snapshot.delta),
  ].filter(Boolean);

  return joinBlocks([
    header.join('\n'),
    renderAvailability(snapshot.availability),
    renderLoad(snapshot.load),
    renderBilling(snapshot.billing),
    renderUfw(snapshot.ufw),
  ]);
}

/**
 * Compare fleet host state between two digests.
 *
 * Returns `null` on the first observation (no previous state in memory yet),
 * so a restart never produces a bogus "all hosts are new" delta. An empty
 * previous snapshot is also treated as a fresh baseline (VM hiccup).
 */
export function diffFleet(
  previous: FleetHostState | null,
  current: FleetHostState,
): SummaryDelta | null {
  if (!previous || previous.hosts.length === 0) return null;
  const prevHosts = new Set(previous.hosts);
  const prevDown = new Set(previous.down);
  const curHosts = new Set(current.hosts);
  const curDown = new Set(current.down);
  const added = [...curHosts].filter((h) => !prevHosts.has(h)).sort();
  const addedSet = new Set(added);
  const recovered = [...prevDown].filter((h) => curHosts.has(h) && !curDown.has(h)).sort();
  const outages = [...curDown]
    .filter((h) => curHosts.has(h) && !prevDown.has(h) && !addedSet.has(h))
    .sort();
  return { added, recovered, outages };
}
