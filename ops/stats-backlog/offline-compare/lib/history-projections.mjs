// Rebuild the projections the block transaction writes with a history element (chain.ts:6102, :8368).
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const scalar = (records, keys) => {
  for (const row of records) for (const key of keys) {
    const value = row[key];
    if (typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return value;
  }
  return null;
};

export function accountTransactionsFor(release, history) {
  const { id: historyElementId, blockHeight, timestamp, data: source } = history;
  const payload = record(source.data) ? source.data : {};
  const module = String(source.module ?? '').toLowerCase(), method = String(source.method ?? '').toLowerCase();
  const mint = module === 'bridgeproxy' && method === 'mint';
  let candidates = [source.address, source.dataFrom, source.dataTo];
  if (module === 'bridgeproxy' && String(payload.networkId ?? '').toLowerCase() === 'liberland') {
    candidates = mint ? [source.dataFrom || source.address] : [source.address, source.dataFrom];
  } else if (mint && historyElementId.endsWith('-mint')) {
    // createBridgeProxyIncomingContext uses the recipient and sender; its inherited signer can be a third account.
    candidates = [source.dataFrom, source.dataTo];
  }
  const accounts = release.uniqueIndexedAccountIds(candidates);
  const call = Array.isArray(source.calls) && source.calls.find((item) => record(item) && String(item.module).toLowerCase() === 'polkamarkt');
  const callData = record(call?.data) ? call.data : {};
  const trade = module === 'polkamarkt' ? [payload, source] : call ? [record(callData.args) ? callData.args : {}, callData, call] : [];
  const fields = {};
  const put = (name, value) => { if (value !== null) fields[name] = value; };
  put('module', trade.length ? 'polkamarkt' : scalar([source, payload], ['module']));
  put('method', scalar(call ? [call, source, payload] : [source, payload], ['method']));
  put('blockHash', scalar([source, payload], ['blockHash']));
  const marketId = scalar(trade, ['marketId', 'market_id', 'conditionId', 'condition_id']);
  if (marketId !== null) {
    fields.marketId = release.parseRuntimeUInt32(marketId);
    const ids = trade.map((item) => item.marketIds ?? item.market_ids).find((value) => value != null);
    if (ids !== undefined) {
      if (!Array.isArray(ids) || !ids.length || ids.length > 24) throw new Error('invalid Polkamarkt marketIds');
      fields.marketIds = ids.map((value) => release.parseRuntimeUInt32(value));
      if (fields.marketIds[0] !== fields.marketId || new Set(fields.marketIds).size !== ids.length) throw new Error('inconsistent Polkamarkt marketIds');
    }
  }
  for (const [name, keys] of [
    ['side', ['side', 'action', 'method']], ['outcome', ['outcome', 'direction']],
    ['fromOutcome', ['fromOutcome', 'from_outcome', 'outcomeIn', 'outcome_in']],
    ['toOutcome', ['toOutcome', 'to_outcome', 'outcomeOut', 'outcome_out', 'outcome', 'direction']],
    ['collateralUsd', ['collateralUsd', 'collateralUSD', 'collateralAmountUsd', 'amountUsd']],
    ['shares', ['shares', 'sharesAmount', 'shareAmount']],
    ['sharesIn', ['sharesIn', 'shares_in', 'sharesAmountIn', 'sharesAmount', 'shares', 'shareAmount']],
    ['sharesOut', ['sharesOut', 'shares_out', 'sharesAmountOut']], ['price', ['price', 'executionPrice', 'avgPrice']],
    ['feeUsd', ['feeUsd', 'feeUSD', 'feeAmountUsd']], ['realizedPnlUsd', ['realizedPnlUsd', 'realizedPnlUSD', 'pnlUsd']],
  ]) put(name, scalar(trade, keys));
  return accounts.map((accountId) => {
    const id = historyElementId + '-' + accountId;
    return { collection: 'accountTransactions', id, blockHeight, timestamp,
      data: { id, accountId, historyElementId, ...fields, timestamp, blockHeight } };
  });
}
