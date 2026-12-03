import type { ReactNode } from 'react';
import { formatSyncTime } from '../utils/syncTimestamps';
import type { TradeRepublicOpenOrder, TradeRepublicOpenOrdersSnapshot } from '../utils/tradeRepublicOpenOrders';

const quantity = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 8 });
const modes: Record<string, string> = {
  limit: 'Limitorder',
  market: 'Marketorder',
  stopMarket: 'Stop-Market-Order',
  stopLimit: 'Stop-Limit-Order',
};

function price(amount: number, currency?: string) {
  return currency ? new Intl.NumberFormat('de-DE', {
    style: 'currency', currency, maximumFractionDigits: 8,
  }).format(amount) : quantity.format(amount);
}

export function TradeRepublicOrderSyncStatus({ error, fetchedAt, count, coverage }: {
  error?: string;
  fetchedAt?: string;
  count?: number;
  coverage?: TradeRepublicOpenOrdersSnapshot['coverage'];
}) {
  const lastChecked = formatSyncTime(fetchedAt);
  if (error) return <p role="status" className="my-2 break-words text-xs text-amber-300">
    {error}{lastChecked ? ` Letzter erfolgreicher Orderabruf am ${lastChecked}.` : ''}
  </p>;
  if (count === 0 && lastChecked) return <p className="my-2 text-xs text-gray-400">
    {coverage?.ordersRead === 0
      ? `Trade Republic hat am ${lastChecked} für ${coverage.depots === 1 ? 'ein Depot' : `${coverage.depots} Depots`} keine Orderdaten geliefert.`
      : `Beim Trade-Republic-Abruf am ${lastChecked} waren keine Orders offen.`}
  </p>;
  return null;
}

export default function TradeRepublicOrderList({ orders, fetchedAt, unassigned = false, renderReview }: {
  orders?: TradeRepublicOpenOrder[];
  fetchedAt?: string;
  unassigned?: boolean;
  renderReview?: (order: TradeRepublicOpenOrder) => ReactNode;
}) {
  if (!orders?.length) return null;
  return <section aria-label={unassigned ? 'Offene Orders ohne eindeutige Asset-Zuordnung' : 'Offene Trade-Republic-Orders'}
    className="mt-2 min-w-0 text-xs [overflow-wrap:anywhere]">
    <p className="m-0 font-semibold text-amber-300">{unassigned ? 'Offene Orders ohne eindeutige Asset-Zuordnung' : 'Offene Trade-Republic-Orders'}</p>
    <ul className="m-0 list-none space-y-0.5 p-0 text-gray-200">
      {orders.map(order => <li key={order.id}>{[
        unassigned ? order.isin ?? `Order-ID ${order.id}` : undefined,
        order.side === 'buy' ? 'Kauf' : order.side === 'sell' ? 'Verkauf' : 'Order',
        order.mode ? modes[order.mode] : undefined,
        order.remainingQuantity != null ? `${quantity.format(order.remainingQuantity)} offen`
          : order.quantity != null ? `Ordermenge ${quantity.format(order.quantity)}` : undefined,
        order.limit != null ? `Limit ${price(order.limit, order.currency)}` : undefined,
        order.stop != null ? `Stop ${price(order.stop, order.currency)}` : undefined,
      ].filter(Boolean).join(' · ')}{renderReview?.(order)}</li>)}
    </ul>
    {fetchedAt && <p className="m-0 text-gray-400">Stand {formatSyncTime(fetchedAt)}</p>}
  </section>;
}
