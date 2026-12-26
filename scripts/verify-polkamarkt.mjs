// Read-only Pi release check. Run with Node 24+:
// node scripts/verify-polkamarkt.mjs [http://127.0.0.1:PORT/graphql] [--min-markets 50]
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const PI = 'https://pi.soramitsu.io/graphql';
// SS58 prefix 69, 32 bytes of 0xab. Never query a user's wallet or log response bodies.
const SYNTHETIC_ACCOUNT = 'cnVNNfHWaxUGR35NyskFuwKAPkb6ERZ1sn2pBmoBhMgA9nmRT';
const PAGE_SIZE = 50;
const CAPABILITIES = `indexerCapabilities {
  mode statsReady historyReady coreViewsReady entitlementsReady indexedBlock
}`;

// Mirror the frontend operations, plus counts and the checkpoint for comparison.
const MARKETS = `query LatestMarkets($limit: Int = 50, $after: Cursor) {
  ${CAPABILITIES}
  markets(first: $limit, after: $after, orderBy: [ID_DESC]) {
    totalCount pageInfo { hasNextPage endCursor }
    edges { node {
      id marketId conditionId creator title category description oracle resolutionSource
      closeBlock status mechanism creatorFees liquidityUsd: liquidityUSD volumeUsd: volumeUSD
      virtualDepth dpmCollateral realYesShares realNoShares marginalYesPriceBps marginalNoPriceBps
      impliedYesProbabilityBps impliedNoProbabilityBps resolutionOutcome resolutionEvidenceUri
      resolutionEvidenceHash resolutionEvidenceBlock cancellationEvidenceUri
      cancellationEvidenceHash cancellationEvidenceBlock probability priceYes priceNo
    } }
  }
}`;

const SIGNALS = `query PolkamarktSignals {
  ${CAPABILITIES}
  polkamarktSignals {
    totalVolumeUsd activeMarkets activeAccounts liquidityUsd liquiditySeries { label value }
    answerBreakdown { answer volumeUsd markets }
    accuracySummary {
      scoredMarkets resolvedMarkets correctMarkets accuracyPercent averageConfidencePercent
      latest { marketId title outcome predictedOutcome confidencePercent yesProbability correct label }
    }
    accuracySeries { label value correctMarkets scoredMarkets }
  }
}`;

const ACCOUNT = `query AccountActivity($account: String!, $limit: Int = 50, $positionsAfter: Cursor, $tradesAfter: Cursor) {
  accountPositions(first: $limit, after: $positionsAfter, orderBy: [UPDATED_AT_DESC], where: { account: { equalTo: $account } }) {
    totalCount pageInfo { hasNextPage endCursor }
    edges { node {
      id account marketId outcome shares yesShares noShares netCollateralPaid costBasisUsd
      yesCostBasisUsd noCostBasisUsd marketValueUsd realizedPnlUsd unrealizedPnlUsd
      claimablePayoutUsd isCreator status updatedAt market { id marketId title status }
    } }
  }
  accountTrades(first: $limit, after: $tradesAfter, orderBy: [TIMESTAMP_DESC], where: { account: { equalTo: $account } }) {
    totalCount pageInfo { hasNextPage endCursor }
    edges { node {
      id account marketId side outcome collateralUsd collateralAmountUsd shares sharesAmount
      price executionPrice feeUsd feeAmountUsd realizedPnlUsd timestamp blockNumber blockHash
      extrinsicHash market { id marketId title status }
    } }
  }
}`;

class CheckFailed extends Error {}
class Refresh extends CheckFailed {}
function check(ok, message) {
  if (!ok) throw new CheckFailed(message);
}

async function request(endpoint, query, variables = {}) {
  const operation = query.match(/^query (\w+)/)[1];
  const response = await fetch(endpoint, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(12_000),
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  check(response.ok, `${operation} HTTP ${response.status}`);
  const body = await response.json();
  if (body.errors?.length) {
    const codes = body.errors.map(error => error.extensions?.code);
    if (codes.every(code => code === 'STATS_CORE_CHANGED' || code === 'STATS_CORE_NOT_READY')) {
      throw new Refresh(`${operation} ${codes[0]}`);
    }
    const known = codes.find(code => ['STATS_CURRENT_VIEW_UNAVAILABLE', 'STATS_ENTITLEMENTS_UNAVAILABLE',
      'GRAPHQL_VALIDATION_FAILED', 'BAD_USER_INPUT'].includes(code));
    throw new CheckFailed(`${operation} ${known ?? 'GraphQL error'}`);
  }
  check(body.data && (!body.errors || Array.isArray(body.errors)), `${operation} invalid result`);
  return body.data;
}

function checkpoint({ indexerCapabilities: caps }, previous) {
  check(caps?.mode === 'canonical-stats-history' && caps.entitlementsReady === false,
    'Unexpected Pi mode or entitlement readiness');
  if (!caps.statsReady || !caps.historyReady || !caps.coreViewsReady) throw new Refresh('Pi views are not ready');
  check(Number.isSafeInteger(caps.indexedBlock) && caps.indexedBlock > 0, 'Missing indexed block');
  if (previous !== undefined && caps.indexedBlock !== previous) throw new Refresh('Checkpoint changed during verification');
  return caps.indexedBlock;
}

// The indexer publishes decimal strings. Compare sums exactly even for very small positions.
function amount(value) {
  check(typeof value === 'string' && /^\d{1,40}(?:\.\d{1,18})?$/.test(value), 'Invalid unsigned decimal');
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(18, '0'));
}

function checkDpm(market) {
  const { impliedYesProbabilityBps: yes, impliedNoProbabilityBps: no } = market;
  const prices = [yes, no, market.marginalYesPriceBps, market.marginalNoPriceBps];
  check(prices.every(n => Number.isInteger(n) && n >= 0 && n <= 10_000), 'Invalid DPM basis points');
  // The runtime floors YES and NO separately.
  check(yes + no >= 9_999 && yes + no <= 10_000 &&
    amount(market.probability) === BigInt(yes) * 10n ** 16n &&
    amount(market.priceYes) === BigInt(yes) * 10n ** 14n &&
    amount(market.priceNo) === BigInt(no) * 10n ** 14n, 'Inconsistent DPM probabilities');
  check(amount(market.virtualDepth) > 0n && amount(market.dpmCollateral) === amount(market.liquidityUsd),
    'Invalid DPM depth or collateral');
  amount(market.realYesShares);
  amount(market.realNoShares);
}

async function verify(endpoint, minimum) {
  const ids = new Set();
  const cursors = new Set();
  let after, block, count;
  let active = 0, resolved = 0, dpm = 0, volume = 0n, liquidity = 0n;
  for (;;) {
    const page = await request(endpoint, MARKETS, { limit: PAGE_SIZE, after });
    block = checkpoint(page, block);
    const { edges, totalCount, pageInfo } = page.markets;
    count ??= totalCount;
    check(Number.isSafeInteger(count) && count >= minimum && count === totalCount, 'Missing or inconsistent market count');
    check(Array.isArray(edges) && edges.length > 0 && edges.length <= PAGE_SIZE, 'Invalid market page');
    for (const { node: market } of edges) {
      const { id, marketId, title, closeBlock, status, mechanism, resolutionOutcome } = market;
      check(Number.isInteger(marketId) && marketId >= 0 && marketId < count &&
        id === String(marketId) && !ids.has(marketId), 'Invalid or repeated market ID');
      ids.add(marketId);
      check(title?.trim() && Number.isInteger(closeBlock) && closeBlock > 0, 'Missing market question or deadline');
      check(['Open', 'Closed', 'Locked', 'Resolved', 'Cancelled'].includes(status), 'Invalid market status');
      check(status === 'Resolved' ? /^(yes|no)$/i.test(resolutionOutcome) : resolutionOutcome === null,
        'Market result does not match status');
      if (status === 'Open' && closeBlock > block) active++;
      if (status === 'Resolved') resolved++;
      if (mechanism === 'DynamicPariMutuel') {
        checkDpm(market);
        dpm++;
      } else check(mechanism === 'MigratedLegacy', 'Unknown market mechanism');
      volume += amount(market.volumeUsd);
      liquidity += amount(market.liquidityUsd);
    }
    if (pageInfo.hasNextPage === false) break;
    after = pageInfo.endCursor;
    check(pageInfo.hasNextPage === true && typeof after === 'string' && after && !cursors.has(after),
      'Invalid pagination cursor');
    cursors.add(after);
  }
  check(ids.size === count && dpm > 0, 'Incomplete market ID range or no DPM markets');

  const data = await request(endpoint, SIGNALS);
  checkpoint(data, block);
  const signals = data.polkamarktSignals;
  check(signals.activeMarkets === active && (signals.accuracySummary?.resolvedMarkets ?? 0) === resolved,
    'Signals disagree with active or resolved market count');
  check(amount(signals.totalVolumeUsd) === volume && amount(signals.liquidityUsd) === liquidity,
    'Signals disagree with market volume or liquidity');

  const account = await request(endpoint, ACCOUNT, { account: SYNTHETIC_ACCOUNT, limit: PAGE_SIZE });
  for (const name of ['accountPositions', 'accountTrades']) {
    const result = account[name];
    check(result?.totalCount === 0 && Array.isArray(result.edges) && !result.edges.length &&
      result.pageInfo?.hasNextPage === false, `Unexpected synthetic ${name} result`);
  }
  return { block, markets: count, dpm, active, resolved, entitlementsReady: false };
}

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true,
    options: { 'min-markets': { type: 'string', default: '50' } } });
  const minimum = Number(values['min-markets']);
  check(positionals.length <= 1 && Number.isSafeInteger(minimum) && minimum > 0,
    'Usage: node scripts/verify-polkamarkt.mjs [endpoint] [--min-markets N]');
  const endpoint = new URL(positionals[0] ?? PI);
  check(endpoint.href === PI || (['http:', 'https:'].includes(endpoint.protocol) &&
    ['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname) &&
    !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash),
  'Use the production Pi endpoint or a loopback URL');

  for (let attempt = 1; ; attempt++) {
    try {
      console.log(JSON.stringify(await verify(endpoint, minimum)));
      return;
    } catch (error) {
      if (!(error instanceof Refresh) || attempt >= 5) throw error;
      await delay(500 * attempt);
    }
  }
}

main().catch(error => {
  console.error(error instanceof CheckFailed ? error.message : 'Pi verification failed. Check the arguments, connection and JSON response.');
  process.exitCode = 1;
});
