#!/usr/bin/env node
/**
 * Renders the hourly Telegram digest on synthetic fixtures and verifies its
 * key properties: verdict, delta, compact availability, aligned load table,
 * de-duplicated billing, UFW summary and MarkdownV2 escaping.
 *
 * Offline only: imports the built renderer from dist/tg-format.js, never reads
 * .env, never calls VictoriaMetrics or Telegram, and sends nothing.
 *
 * Usage: npm run build && node scripts/tg-summary-preview.mjs
 */

const RENDERER_URL = new URL('../dist/tg-format.js', import.meta.url);

let renderer;
try {
  renderer = await import(RENDERER_URL.href);
} catch (err) {
  console.error(`Cannot load ${RENDERER_URL.pathname}: ${err.message}`);
  console.error('Run `npm run build` first.');
  process.exit(1);
}

const { renderSummary, diffFleet, LOAD_WARN_PCT, LOAD_CRIT_PCT, LOAD_LEGEND } = renderer;

const NOW = '07.12.2026, 09:05 MSK';
const failures = [];
let checks = 0;

function check(label, condition, detail = '') {
  checks += 1;
  if (!condition) failures.push(`${label}${detail ? ` — ${detail}` : ''}`);
}

/** MarkdownV2 escapes only these characters, so this yields rendered text. */
function plain(text) {
  return text
    .replace(/[\u00a0\u202f]/g, ' ')
    .replace(/\\([_*[\]()~`>#+\-=|{}.!\\])/g, '$1');
}

function includes(label, message, needle) {
  check(label, message.includes(needle), `missing ${JSON.stringify(needle)}`);
}

function notIncludes(label, message, needle) {
  check(label, !message.includes(needle), `unexpected ${JSON.stringify(needle)}`);
}

function preBody(message) {
  const match = /```\n([\s\S]*?)\n```/.exec(message);
  return match ? match[1] : null;
}

/**
 * MarkdownV2 sanity check: outside entities every reserved character must be
 * escaped, code spans and pre-blocks must be closed, bold/italic markers paired.
 */
function markdownProblems(text) {
  const problems = [];
  const reserved = '[]()~>#+-=|{}.!';
  let inPre = false;
  let inCode = false;
  let bold = 0;
  let italic = 0;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (!inPre && text.startsWith('```', i)) {
      inPre = true;
      i += 2;
      continue;
    }
    if (inPre && text.startsWith('```', i)) {
      inPre = false;
      i += 2;
      continue;
    }
    if (inPre) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '`') problems.push(`unescaped backtick inside a pre-block at ${i}`);
      continue;
    }
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    if (ch === '*') {
      bold += 1;
      continue;
    }
    if (ch === '_') {
      italic += 1;
      continue;
    }
    if (reserved.includes(ch)) problems.push(`unescaped ${JSON.stringify(ch)} at ${i}`);
  }

  if (inPre) problems.push('unclosed pre-block');
  if (inCode) problems.push('unclosed code span');
  if (bold % 2 !== 0) problems.push('unbalanced bold markers');
  if (italic % 2 !== 0) problems.push('unbalanced italic markers');
  return problems;
}

function baseAvailability(overrides = {}) {
  return {
    icmpUp: 12,
    icmpTotal: 12,
    icmpDownHosts: [],
    nodeUp: 12,
    nodeTotal: 12,
    nodeDownHosts: [],
    rttP50: 0.0124,
    rttP95: 0.0381,
    ...overrides,
  };
}

function baseBilling(overrides = {}) {
  return { payments: [], lowBalances: [], syncErrors: [], ...overrides };
}

function snapshot(overrides = {}) {
  return {
    title: '⏱ Сводка за час',
    now: NOW,
    availability: baseAvailability(),
    load: [],
    billing: baseBilling(),
    ufw: null,
    delta: null,
    ...overrides,
  };
}

// --- Fixture 1: problems + delta + table + billing dedupe + UFW ------------
const problemsMessage = renderSummary(
  snapshot({
    availability: baseAvailability({
      icmpUp: 11,
      icmpDownHosts: ['alpha_1'],
      nodeUp: 10,
      nodeDownHosts: ['beta', 'gamma'],
    }),
    load: [
      { host: 'alpha_1', cpu: 97, ram: 84, disk: 91 },
      { host: 'beta', cpu: null, ram: 82, disk: null },
      { host: 'gamma', cpu: 79, ram: 55, disk: 60 },
    ],
    billing: baseBilling({
      payments: [
        {
          provider: 'example-hosting',
          name: 'demo-01',
          dueAt: '2026-12-10',
          daysLeft: 3,
          amount: 890,
          currency: 'RUB',
        },
      ],
      lowBalances: [
        { provider: 'example-hosting', name: 'demo-01', balance: 120, currency: 'RUB', threshold: 500 },
        { provider: 'example-cloud', name: 'demo-02', balance: 310, currency: 'RUB', threshold: 500 },
      ],
      syncErrors: [
        { provider: 'demo-vds', message: 'Timeout while fetching https://panel.example.test/api' },
      ],
    }),
    ufw: {
      total: 1234,
      hosts: 5,
      top: [
        { host: 'alpha_1', count: 800 },
        { host: 'beta', count: 300 },
        { host: 'gamma', count: 134 },
      ],
    },
    delta: { added: ['alpha_1'], recovered: ['beta'] },
  }),
);

const problemsPlain = plain(problemsMessage);
includes(
  'verdict lists causes in singular/plural form',
  problemsMessage,
  '🔴 9 проблем: 2 node · 1 ICMP · 1 CPU · 1 диск · 1 оплата · 2 низких баланса · 1 ошибка синка',
);
includes('verdict example breakdown stays contiguous', problemsMessage, '2 node · 1 ICMP · 1 CPU · 1 диск');
includes('delta line present', problemsPlain, 'С прошлой сводки: ➕ alpha_1 · ✅ beta');
check('delta appears before the pre-block', problemsMessage.indexOf('alpha\\_1') < problemsMessage.indexOf('```'), 'escaped name must be outside the table');
includes('availability ICMP line', problemsMessage, 'ICMP `11/12` 🔴 · down: alpha\\_1');
includes('availability node line', problemsMessage, 'node `10/12` 🔴 · down: beta, gamma');
includes('availability RTT line', problemsMessage, 'RTT p50 `12.4 ms` · p95 `38.1 ms`');
notIncludes('no duplicated "Проблемы" section', problemsMessage, 'Проблемы');

const problemsPre = preBody(problemsMessage);
check('load table is a pre-block', problemsPre !== null);
if (problemsPre) {
  const lines = problemsPre.split('\n');
  check('load table has aligned columns', new Set(lines.map((l) => l.length)).size === 1, lines.join(' / '));
  check('load table header', lines[0].includes('хост') && lines[0].includes('CPU') && lines[0].includes('RAM') && lines[0].includes('disk'));
  check('load table keeps only >=80% rows', lines.length === 3, `rows: ${lines.length}`);
  check('load table drops hosts below 80%', !problemsPre.includes('gamma'), problemsPre);
  check('load table misses no values', lines.some((line) => line.includes('—') && line.includes('82%')), lines.join(' / '));
  check('load table starts with the worst host', lines[1].trimStart().startsWith('alpha_1'), lines[1]);
}
includes('threshold legend from constants', problemsMessage, LOAD_LEGEND);
check('legend matches 80/90 constants', LOAD_LEGEND === '🟡 80–89% · 🔴 ≥90%', LOAD_LEGEND);
check('threshold constants are 80/90', LOAD_WARN_PCT === 80 && LOAD_CRIT_PCT === 90, `${LOAD_WARN_PCT}/${LOAD_CRIT_PCT}`);

check('billing lists a service once (payment + low balance merged)', problemsPlain.split('demo-01').length - 1 === 1, problemsPlain);
includes('payment shows days left and amount', problemsPlain, 'Оплата: example-hosting · demo-01 — 10.12 · через 3 дня · 890 ₽ · баланс 120 ₽ · порог 500 ₽');
includes('low balance shows value, provider and threshold', problemsPlain, 'Пополнить: example-cloud · demo-02 — баланс 310 ₽ · порог 500 ₽');
includes('sync error shows provider and text', problemsPlain, 'Ошибка синка: demo-vds — Timeout while fetching https://panel.example.test/api');
includes('UFW summary line', plain(problemsMessage), 'UFW 1ч: 1 234 блокировки на 5 хостах · топ-3: alpha_1 (800) · beta (300) · gamma (134)');

// --- Fixture 2: healthy fleet, nothing changed -----------------------------
const calmMessage = renderSummary(
  snapshot({
    load: [{ host: 'alpha_1', cpu: 42, ram: 55, disk: 61 }],
    ufw: { total: 0, hosts: 0, top: [] },
    delta: { added: [], recovered: [] },
  }),
);
includes('healthy verdict', calmMessage, '🟢 Всё в норме');
includes('unchanged delta', plain(calmMessage), 'С прошлой сводки: Без изменений');
includes('quiet billing line', calmMessage, '✅ без срочного');
includes('no table when everything is below the threshold', calmMessage, '✅ всё ниже 80%');
notIncludes('no UFW section when there are no blocks', calmMessage, 'UFW 1ч');
check('no pre-block without hot rows', !calmMessage.includes('```'), calmMessage);

// --- Fixture 3: first digest after a restart -------------------------------
const firstMessage = renderSummary(snapshot({ delta: null }));
notIncludes('no delta line on the first run', firstMessage, 'С прошлой сводки');
check('diffFleet treats the first snapshot as baseline', diffFleet(null, { hosts: ['alpha_1'], down: [] }) === null);
check(
  'diffFleet also ignores an empty baseline',
  diffFleet({ hosts: [], down: [] }, { hosts: ['alpha_1'], down: [] }) === null,
);
const diff = diffFleet(
  { hosts: ['alpha_1', 'beta'], down: ['beta'] },
  { hosts: ['alpha_1', 'beta', 'gamma'], down: ['alpha_1'] },
);
check('diffFleet finds added and recovered hosts', JSON.stringify(diff) === JSON.stringify({ added: ['gamma'], recovered: ['beta'], outages: ['alpha_1'] }), JSON.stringify(diff));

// --- Fixture 4: singular / plural verdicts ---------------------------------
const oneProblem = renderSummary(snapshot({ availability: baseAvailability({ nodeUp: 11, nodeDownHosts: ['beta'] }) }));
includes('singular verdict', oneProblem, '🔴 1 проблема: 1 node');
const twoProblems = renderSummary(snapshot({ availability: baseAvailability({ nodeUp: 10, nodeDownHosts: ['beta', 'gamma'] }) }));
includes('paucal verdict', twoProblems, '🔴 2 проблемы: 2 node');
const diskProblem = renderSummary(snapshot({ load: [{ host: 'alpha_1', cpu: 20, ram: 30, disk: 91 }] }));
includes('disk cause uses a Russian label', diskProblem, '🔴 1 проблема: 1 диск');
const manyProblems = renderSummary(
  snapshot({ availability: baseAvailability({ icmpUp: 7, icmpDownHosts: ['alpha_1', 'beta', 'gamma', 'delta', 'epsilon'] }) }),
);
includes('genitive plural verdict', manyProblems, '🔴 5 проблем: 5 ICMP');

const outageMessage = renderSummary(
  snapshot({
    availability: baseAvailability({ nodeUp: 11, nodeDownHosts: ['delta'] }),
    delta: { added: [], recovered: [], outages: ['delta'] },
  }),
);
includes('delta reports newly down hosts', plain(outageMessage), 'С прошлой сводки: ❌ delta');
notIncludes('no false "no changes" when a host fell', plain(outageMessage), 'Без изменений');

const twoNodeOneIcmp = renderSummary(
  snapshot({
    availability: baseAvailability({
      icmpUp: 11,
      icmpDownHosts: ['alpha_1'],
      nodeUp: 10,
      nodeDownHosts: ['beta', 'gamma'],
    }),
  }),
);
includes('acceptance example: 2 node + 1 ICMP', twoNodeOneIcmp, '🔴 3 проблемы: 2 node · 1 ICMP');

// --- Fixture 5: caps, overflow, long names --------------------------------
const manyHosts = ['alpha_1', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta'];
const overflowMessage = renderSummary(
  snapshot({
    availability: baseAvailability({
      icmpUp: 6,
      icmpDownHosts: manyHosts,
      nodeUp: 6,
      nodeDownHosts: manyHosts,
    }),
    load: manyHosts.map((host, idx) => ({
      host: idx === 0 ? 'very-long-hostname-alpha-1' : host,
      cpu: idx === 0 ? 99 : 80 + idx,
      ram: idx === 0 ? 99 : 85,
      disk: idx === 0 ? 99 : 90 + idx,
    })),
    billing: baseBilling({
      payments: manyHosts.map((host, idx) => ({
        provider: 'example-hosting',
        name: `demo-${idx + 1}`,
        dueAt: '2026-12-10',
        daysLeft: idx,
        amount: 100 * (idx + 1),
        currency: 'USD',
      })),
      lowBalances: manyHosts.map((host, idx) => ({
        provider: 'example-cloud',
        name: `demo-${idx + 1}`,
        balance: 10 * (idx + 1),
        currency: 'USD',
        threshold: 500,
      })),
      syncErrors: manyHosts.slice(0, 5).map((host, idx) => ({
        provider: `provider-${idx + 1}`,
        message: `Connection reset by peer (${idx + 1})`,
      })),
    }),
    ufw: {
      total: 999,
      hosts: 8,
      top: manyHosts.slice(0, 3).map((host, idx) => ({ host, count: 300 - idx })),
    },
    delta: { added: manyHosts, recovered: manyHosts },
  }),
);
const overflowPlain = plain(overflowMessage);
const overflowPre = preBody(overflowMessage);
check('overflow fixture still has a table', overflowPre !== null);
if (overflowPre) {
  const tableLines = overflowPre.split('\n').filter((line) => !line.startsWith('+'));
  check('table is capped at five rows', tableLines.length === 6, `header+rows: ${tableLines.length}`);
  check('table shows "+N ещё"', overflowPre.split('\n').some((line) => line.startsWith('+3 ещё')), overflowPre);
  check('long host names are truncated with an ellipsis', overflowPre.includes('…'), overflowPre);
}
includes('host list is capped with +N', overflowMessage, 'down: alpha\\_1, beta, gamma, delta, epsilon, zeta \\+2 ещё');
check('payments are capped with a labelled tail', overflowPlain.includes('Оплата:') && overflowPlain.includes('ещё 2 оплаты'), overflowPlain);
check('sync errors are capped at three', overflowPlain.split('Ошибка синка:').length - 1 === 3 && overflowPlain.includes('ещё 2 ошибки синка'), overflowPlain);

// --- Report ---------------------------------------------------------------
for (const [label, message] of [
  ['проблемы + дельта', problemsMessage],
  ['всё в норме', calmMessage],
  ['первый запуск после рестарта', firstMessage],
  ['единственное/множественное число', oneProblem],
  ['переполнение списков', overflowMessage],
]) {
  console.log(`\n===== ${label} =====\n`);
  console.log(message);
}

for (const [label, message] of [
  ['problems', problemsMessage],
  ['calm', calmMessage],
  ['first run', firstMessage],
  ['singular', oneProblem],
  ['overflow', overflowMessage],
]) {
  const problems = markdownProblems(message);
  check(`MarkdownV2 is valid (${label})`, problems.length === 0, problems.join('; '));
  check(`message fits 3800 chars (${label})`, message.length <= 3800, `${message.length} chars`);
}

console.log(`\n${checks - failures.length}/${checks} checks passed`);
if (failures.length) {
  console.error('\nFAILED:');
  for (const failure of failures) console.error(` - ${failure}`);
  process.exit(1);
}
console.log('OK: synthetic digest rendered and verified (offline, nothing sent)');
