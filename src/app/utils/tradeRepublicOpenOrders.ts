export interface TradeRepublicOpenOrder {
  id: string;
  isin?: string;
  side?: 'buy' | 'sell';
  mode?: string;
  quantity?: number;
  remainingQuantity?: number;
  limit?: number;
  stop?: number;
  currency?: string;
}

export interface TradeRepublicOpenOrdersSnapshot {
  orders: TradeRepublicOpenOrder[];
  fetchedAt: string;
  coverage?: { depots: number; ordersRead: number };
}

export interface TradeRepublicOpenOrdersState {
  snapshot?: TradeRepublicOpenOrdersSnapshot;
  error?: string;
}

export class TradeRepublicOrderExportError extends Error {}

const exportErrors: Record<string, string> = {
  'accounts-unavailable': 'Trade Republic hat die Depotliste für den Orderabruf nicht geliefert.',
  'account-format': 'Trade Republic hat die Depotliste für den Orderabruf in einem unbekannten Format geliefert.',
  'order-format': 'Trade Republic hat unvollständige oder unbekannte Orderdaten geliefert.',
  'orders-timeout': 'Zeitüberschreitung beim Abrufen offener Orders.',
  'orders-unavailable': 'Keine Antwort von Trade Republic beim Abrufen offener Orders.',
};

const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const string = (value: unknown) => typeof value === 'string' ? value.trim() || undefined : undefined;
const instrumentKey = (value: unknown) => string(value)?.toUpperCase();
const number = (value: unknown) => {
  const parsed = typeof value === 'number' || (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value)) ? Number(value) : NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
};
const modeNames: Record<string, string> = {
  market: 'market', limit: 'limit', stopmarket: 'stopMarket', stoplimit: 'stopLimit',
};

function orderItems(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) return value;
  const page = object(value);
  return [page?.items, page?.orders, page?.data].find(Array.isArray);
}

export function parseOpenOrdersExport(raw: unknown): TradeRepublicOpenOrdersSnapshot {
  const response = object(raw);
  const error = string(response?.error);
  if (error) {
    const status = /^orders-http-([1-5]\d\d)$/.exec(error)?.[1];
    throw new TradeRepublicOrderExportError(status
      ? `Trade Republic hat den Orderabruf mit HTTP ${status} beantwortet.`
      : Object.prototype.hasOwnProperty.call(exportErrors, error) ? exportErrors[error] : exportErrors['orders-unavailable']);
  }
  const fetchedAt = string(response?.fetchedAt);
  if (!fetchedAt || !Number.isFinite(Date.parse(fetchedAt)) || !Array.isArray(response?.pages)) {
    throw new TradeRepublicOrderExportError('Trade Republic hat keinen auswertbaren Orderstand geliefert.');
  }

  const orders = new Map<string, TradeRepublicOpenOrder>();
  for (const page of response.pages) {
    const items = orderItems(page);
    if (!items) throw new TradeRepublicOrderExportError('Trade Republic hat die Orderliste in einem unbekannten Format geliefert.');
    for (const item of items) {
      const order = object(item);
      const id = string(order?.orderId) ?? string(order?.id);
      if (!id) throw new TradeRepublicOrderExportError('Eine offene Trade-Republic-Order hat keine Order-ID.');
      const parameters = object(order?.parameters);
      const instrument = object(order?.instrument);
      const identifiers = new Set([order?.isin, order?.instrumentId, parameters?.instrumentId, instrument?.isin, instrument?.instrumentId]
        .map(instrumentKey).filter(Boolean));
      const side = string(order?.side ?? order?.action ?? parameters?.type ?? order?.type)?.toLowerCase();
      const mode = string(order?.mode ?? parameters?.mode ?? order?.orderType ?? order?.type)
        ?.replace(/[_-]/g, '').toLowerCase();
      const currency = string(order?.tradingCurrency ?? order?.currency ?? order?.currencyId ?? parameters?.tradingCurrency)?.toUpperCase();
      orders.set(id, {
        id,
        isin: identifiers.size === 1 ? identifiers.values().next().value : undefined,
        side: side === 'buy' || side === 'sell' ? side : undefined,
        mode: mode ? modeNames[mode] : undefined,
        quantity: number(order?.quantity ?? order?.size ?? parameters?.size),
        remainingQuantity: number(order?.remainingQuantity ?? order?.remainingSize),
        limit: number(order?.limit ?? parameters?.limit),
        stop: number(order?.stop ?? parameters?.stop),
        currency: currency && /^[A-Z]{3}$/.test(currency) ? currency : undefined,
      });
    }
  }
  const rawCoverage = object(response.coverage);
  const depots = number(rawCoverage?.depots);
  const ordersRead = number(rawCoverage?.ordersRead);
  if (depots == null || !Number.isSafeInteger(depots) || depots < 1 || depots !== response.pages.length
    || ordersRead == null || !Number.isSafeInteger(ordersRead) || ordersRead < orders.size) {
    throw new TradeRepublicOrderExportError('Trade Republic hat keinen vollständig geprüften Orderstand geliefert.');
  }
  return { orders: [...orders.values()], fetchedAt, coverage: { depots, ordersRead } };
}

export function assignTradeRepublicOpenOrders(orders: TradeRepublicOpenOrder[], assets: Asset[]) {
  const uniqueAssets = new Map<string, number | null>();
  for (const asset of assets) {
    const key = asset.type !== 'RealEstate' && instrumentKey(asset.isin);
    if (key) uniqueAssets.set(key, uniqueAssets.has(key) ? null : asset.ID);
  }
  const byAsset = new Map<number, TradeRepublicOpenOrder[]>();
  const unassigned: TradeRepublicOpenOrder[] = [];
  for (const order of orders) {
    const key = instrumentKey(order.isin);
    const assetId = key ? uniqueAssets.get(key) : undefined;
    if (assetId == null) unassigned.push(order);
    else {
      const assigned = byAsset.get(assetId) ?? [];
      assigned.push(order);
      byAsset.set(assetId, assigned);
    }
  }
  return { byAsset, unassigned };
}
