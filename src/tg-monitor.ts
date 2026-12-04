import { config } from './config.js';
import { listAccounts, listServices } from './db.js';
import {
  b,
  bullet,
  code,
  diffFleet,
  escMd,
  i,
  joinBlocks,
  kv,
  loadLevel,
  nowMoscow,
  renderSummary,
  tracksBalance,
  type FleetHostState,
  type SummaryBilling,
  type SummaryLoadRow,
  type SummaryLowBalance,
  type SummaryPayment,
  type SummarySyncError,
  type SummaryUfw,
} from './tg-format.js';
import { hostQueries, PROMQL } from './monitor-queries.js';
import {
  byHost,
  fmtMs,
  fmtNum,
  fmtPct,
  queryVm,
  sampleHost,
  sampleNum,
  topN,
  type VmQueryData,
} from './vm.js';

function daysUntil(dueAt: string | null): number | null {
  if (!dueAt) return null;
  const due = new Date(dueAt.slice(0, 10) + 'T12:00:00');
  if (Number.isNaN(due.getTime())) return null;
  const now = new Date();
  const today = new Date(now.toISOString().slice(0, 10) + 'T12:00:00');
  return Math.round((due.getTime() - today.getTime()) / (24 * 60 * 60 * 1000));
}

/** Billing data for the digest: one entry per actionable service, no duplicates. */
function billingSnapshot(): SummaryBilling {
  const services = listServices().filter((s) => s.status !== 'missing' && s.status !== 'deleted');
  const payments: SummaryPayment[] = [];
  const lowBalances: SummaryLowBalance[] = [];

  for (const s of services) {
    if (s.due_at) {
      const days = daysUntil(s.due_at);
      if (days != null && days <= 7) {
        payments.push({
          provider: s.provider,
          name: s.name,
          dueAt: s.due_at,
          daysLeft: days,
          amount: s.cost,
          currency: s.currency,
        });
      }
    }
    if (
      tracksBalance(s.provider) &&
      s.balance != null &&
      s.balance <= config.balanceThreshold &&
      s.balance >= 0
    ) {
      lowBalances.push({
        provider: s.provider,
        name: s.name,
        balance: s.balance,
        currency: s.currency,
        threshold: config.balanceThreshold,
      });
    }
  }

  const syncErrors: SummarySyncError[] = listAccounts()
    .filter((a) => a.last_error)
    .map((a) => ({ provider: a.provider, message: a.last_error as string }));

  return { payments, lowBalances, syncErrors };
}

/** UFW totals for the last hour: overall sum, host count and the busiest hosts. */
function ufwSnapshot(data: VmQueryData | undefined): SummaryUfw {
  const rows = [...byHost(data).entries()]
    .filter(([, value]) => Number.isFinite(value) && value > 0)
    .map(([host, value]) => ({ host, count: Math.round(value) }));
  rows.sort((a, b) => b.count - a.count || a.host.localeCompare(b.host));
  return {
    total: rows.reduce((sum, row) => sum + row.count, 0),
    hosts: rows.length,
    top: rows.slice(0, 3),
  };
}

function firstRtt(data: VmQueryData | undefined): number | null {
  const first = data?.result?.[0];
  if (!first) return null;
  const value = sampleNum(first);
  return Number.isFinite(value) ? value : null;
}

/** Last digest fleet state — in-memory only, so a restart starts without a delta. */
let fleetState: FleetHostState | null = null;

async function requireVm() {
  if (!config.victoriaMetricsUrl) {
    throw new Error('VICTORIAMETRICS_URL не задан');
  }
}

function fmtUptime(bootUnix: number | undefined): string {
  if (bootUnix == null || !Number.isFinite(bootUnix)) return '—';
  const sec = Math.max(0, Date.now() / 1000 - bootUnix);
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  if (d > 0) return `${d}д ${h}ч`;
  const m = Math.floor((sec % 3600) / 60);
  return `${h}ч ${m}м`;
}

function statusIcon(ok: boolean | undefined): string {
  if (ok == null) return '—';
  return ok ? '🟢' : '🔴';
}

function warnIcon(v: number | null | undefined): string {
  const level = loadLevel(v);
  if (level === 'crit') return ' 🔴';
  if (level === 'warn') return ' 🟡';
  return '';
}

/** Rich hourly /status report. */
export async function formatStatus(): Promise<string> {
  return formatFleetReport({ title: '📡 Статус флота', hourly: false });
}

/** Hourly digest — same data, labeled as сводка. */
export async function formatHourlySummary(): Promise<string> {
  return formatFleetReport({ title: '⏱ Сводка за час', hourly: true });
}

async function formatFleetReport(opts: { title: string; hourly: boolean }): Promise<string> {
  await requireVm();
  const [probeData, nodeData, rttP50Data, rttP95Data, cpuData, ramData, diskData, blocks] =
    await Promise.all([
      queryVm(PROMQL.probe),
      queryVm(PROMQL.nodeUp),
      queryVm(PROMQL.rttP50),
      queryVm(PROMQL.rttP95),
      queryVm(PROMQL.cpu),
      queryVm(PROMQL.ram),
      queryVm(PROMQL.disk),
      queryVm(PROMQL.ufwBlocks),
    ]);

  const probes = probeData?.result ?? [];
  const nodes = nodeData?.result ?? [];
  const icmpDown = probes.filter((s) => sampleNum(s) === 0);
  const nodeDown = nodes.filter((s) => sampleNum(s) === 0);
  const icmpDownHosts = icmpDown
    .map((s) => sampleHost(s.metric))
    .sort((a, b) => a.localeCompare(b));
  const nodeDownHosts = nodeDown
    .map((s) => sampleHost(s.metric))
    .sort((a, b) => a.localeCompare(b));

  // Union of probe/node series — hosts that reported anything in this snapshot.
  const currentHosts = new Set<string>();
  for (const s of [...probes, ...nodes]) currentHosts.add(sampleHost(s.metric));
  const current: FleetHostState = {
    hosts: [...currentHosts],
    down: [...new Set([...icmpDownHosts, ...nodeDownHosts])],
  };
  const delta = diffFleet(fleetState, current);
  // Only the hourly digest advances the baseline: /status never resets it.
  if (opts.hourly) fleetState = current;

  const cpu = byHost(cpuData);
  const ram = byHost(ramData);
  const disk = byHost(diskData);
  const loadHosts = new Set<string>([
    ...currentHosts,
    ...cpu.keys(),
    ...ram.keys(),
    ...disk.keys(),
  ]);
  const load: SummaryLoadRow[] = [...loadHosts].map((host) => ({
    host,
    cpu: cpu.get(host) ?? null,
    ram: ram.get(host) ?? null,
    disk: disk.get(host) ?? null,
  }));

  return renderSummary({
    title: opts.title,
    now: `${nowMoscow()} MSK`,
    availability: {
      icmpUp: probes.length - icmpDown.length,
      icmpTotal: probes.length,
      icmpDownHosts,
      nodeUp: nodes.length - nodeDown.length,
      nodeTotal: nodes.length,
      nodeDownHosts,
      rttP50: firstRtt(rttP50Data),
      rttP95: firstRtt(rttP95Data),
    },
    load,
    billing: billingSnapshot(),
    ufw: ufwSnapshot(blocks),
    delta,
  });
}

export async function formatDown(): Promise<string> {
  await requireVm();
  const [probeData, nodeData] = await Promise.all([queryVm(PROMQL.probe), queryVm(PROMQL.nodeUp)]);

  const icmpDown = (probeData?.result ?? []).filter((s) => sampleNum(s) === 0);
  const nodeDown = (nodeData?.result ?? []).filter((s) => sampleNum(s) === 0);

  if (!icmpDown.length && !nodeDown.length) {
    return joinBlocks([b('Всё в сети'), escMd('Нет хостов down по ICMP и node_exporter.')]);
  }

  const lines: string[] = [b('Проблемные хосты'), i(`${nowMoscow()} MSK`)];
  if (icmpDown.length) {
    lines.push('', i('ICMP'));
    for (const s of icmpDown.sort((a, b) =>
      sampleHost(a.metric).localeCompare(sampleHost(b.metric)),
    )) {
      lines.push(bullet(`${code(sampleHost(s.metric))} ${code(s.metric.instance || '—')}`));
    }
  }
  if (nodeDown.length) {
    lines.push('', i('node'));
    for (const s of nodeDown.sort((a, b) =>
      sampleHost(a.metric).localeCompare(sampleHost(b.metric)),
    )) {
      lines.push(bullet(code(sampleHost(s.metric))));
    }
  }
  return lines.join('\n');
}

export async function formatHost(name: string): Promise<string> {
  await requireVm();
  const host = name.trim();
  if (!host) return `Укажите хост: ${code('/host NAME')}`;

  const esc = host.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const hq = hostQueries(esc);
  const [
    probeData,
    rttData,
    nodeData,
    cpuData,
    ramData,
    diskData,
    loadData,
    bootData,
    bannedData,
    blocksData,
  ] = await Promise.all([
    queryVm(hq.probe),
    queryVm(hq.rtt),
    queryVm(hq.nodeUp),
    queryVm(hq.cpu),
    queryVm(hq.ram),
    queryVm(hq.disk),
    queryVm(hq.load),
    queryVm(hq.boot),
    queryVm(hq.banned),
    queryVm(hq.ufwBlocks),
  ]);

  const probe = probeData?.result?.[0];
  const node = nodeData?.result?.[0];
  if (!probe && !node) {
    return `${escMd('Хост')} ${code(host)} ${escMd('не найден в метриках.')}`;
  }

  const pingOk = probe ? sampleNum(probe) === 1 : undefined;
  const nodeOk = node ? sampleNum(node) === 1 : undefined;
  const ip = probe?.metric.instance || node?.metric.instance || '—';
  const rtt = rttData?.result?.[0] ? sampleNum(rttData.result[0]) : undefined;
  const cpu = cpuData?.result?.[0] ? sampleNum(cpuData.result[0]) : undefined;
  const ram = ramData?.result?.[0] ? sampleNum(ramData.result[0]) : undefined;
  const disk = diskData?.result?.[0] ? sampleNum(diskData.result[0]) : undefined;
  const load = loadData?.result?.[0] ? sampleNum(loadData.result[0]) : undefined;
  const boot = bootData?.result?.[0] ? sampleNum(bootData.result[0]) : undefined;
  const banned = bannedData?.result?.[0] ? sampleNum(bannedData.result[0]) : undefined;
  const blocks = blocksData?.result?.[0] ? sampleNum(blocksData.result[0]) : undefined;

  return joinBlocks([
    `${b(host)}\n${code(ip)}`,
    [
      kv('ICMP', `${statusIcon(pingOk)} · RTT ${code(fmtMs(rtt))}`),
      kv('node', statusIcon(nodeOk)),
      kv('CPU', `${code(fmtPct(cpu))}${warnIcon(cpu)}`),
      kv('RAM', `${code(fmtPct(ram))}${warnIcon(ram)}`),
      kv('disk', `${code(fmtPct(disk))}${warnIcon(disk)}`),
      kv('load1', code(fmtNum(load, 2))),
      kv('uptime', code(fmtUptime(boot))),
      kv('fail2ban', banned != null ? code(String(banned)) : escMd('—')),
      kv('UFW 1h', blocks != null ? code(String(Math.round(blocks))) : escMd('—')),
    ].join('\n'),
  ]);
}

export async function formatTop(): Promise<string> {
  await requireVm();
  const [cpu, ram, disk, rtt] = await Promise.all([
    queryVm(PROMQL.cpu),
    queryVm(PROMQL.ram),
    queryVm(PROMQL.disk),
    queryVm(PROMQL.rtt),
  ]);

  const blocks: string[] = [b('Топ нагрузки'), i(`${nowMoscow()} MSK`)];
  const sections: Array<[string, Map<string, number>, (v: number) => string]> = [
    ['CPU', byHost(cpu), (v) => fmtPct(v)],
    ['RAM', byHost(ram), (v) => fmtPct(v)],
    ['disk', byHost(disk), (v) => fmtPct(v)],
    ['RTT', byHost(rtt), (v) => fmtMs(v)],
  ];

  for (const [title, map, fmt] of sections) {
    blocks.push('');
    blocks.push(i(title));
    const top = topN(map, 5, true);
    if (!top.length) {
      blocks.push(bullet(escMd('нет данных')));
      continue;
    }
    top.forEach((row, idx) => {
      blocks.push(bullet(`${idx + 1}\\. ${code(row.host)} — ${code(fmt(row.value))}`));
    });
  }
  return blocks.join('\n');
}

export async function formatSec(): Promise<string> {
  await requireVm();
  const [banned, blocks, ufwOn] = await Promise.all([
    queryVm(PROMQL.banned),
    queryVm(PROMQL.ufwBlocks),
    queryVm(PROMQL.ufwOn),
  ]);

  const bannedMap = byHost(banned);
  const blocksMap = byHost(blocks);
  const ufwMap = byHost(ufwOn);

  let bannedSum = 0;
  const withBans: Array<{ host: string; value: number }> = [];
  for (const [host, v] of bannedMap) {
    bannedSum += v;
    if (v > 0) withBans.push({ host, value: v });
  }
  withBans.sort((a, b) => b.value - a.value);

  const ufwEnabled = [...ufwMap.values()].filter((v) => v === 1).length;
  const ufwTotal = ufwMap.size;

  const lines = [
    b('Security'),
    i(`${nowMoscow()} MSK`),
    '',
    kv('fail2ban banned', code(String(bannedSum))),
    kv('UFW enabled', code(`${ufwEnabled}/${ufwTotal || '—'}`)),
  ];

  if (withBans.length) {
    lines.push('', i('Баны'));
    for (const row of withBans.slice(0, 12)) {
      lines.push(bullet(`${code(row.host)} — ${code(String(row.value))}`));
    }
  } else {
    lines.push('', escMd('Активных банов fail2ban нет.'));
  }

  const topBlocks = topN(blocksMap, 8, true).filter((r) => r.value > 0);
  if (topBlocks.length) {
    lines.push('', i('UFW blocks · последний час'));
    for (const row of topBlocks) {
      lines.push(bullet(`${code(row.host)} — ${code(String(row.value))}`));
    }
  }

  return lines.join('\n');
}

export function formatDownAlert(host: string, ip: string): string {
  return joinBlocks([
    b('DOWN'),
    [
      kv('Хост', code(host)),
      kv('IP', code(ip || '—')),
      kv('Время', i(`${nowMoscow()} MSK`)),
    ].join('\n'),
    i('ICMP probe_success = 0'),
  ]);
}

export function formatUpAlert(host: string, ip: string): string {
  return joinBlocks([
    b('UP'),
    [
      kv('Хост', code(host)),
      kv('IP', code(ip || '—')),
      kv('Время', i(`${nowMoscow()} MSK`)),
    ].join('\n'),
  ]);
}

export async function handleMonitorCommand(cmd: string, args: string): Promise<string | null> {
  switch (cmd) {
    case '/status':
      return formatStatus();
    case '/down':
      return formatDown();
    case '/host':
      return formatHost(args);
    case '/top':
      return formatTop();
    case '/sec':
      return formatSec();
    default:
      return null;
  }
}
