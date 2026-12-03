import { useCallback, useEffect, useMemo, useState } from 'react';
import { assignTradeRepublicOpenOrders, type TradeRepublicOpenOrdersState } from './tradeRepublicOpenOrders';

export function useTradeRepublicOpenOrders(assets: Asset[]) {
  const [state, setState] = useState<TradeRepublicOpenOrdersState>();
  const refresh = useCallback(async () => {
    try {
      const current = await window.API.getTradeRepublicOpenOrders?.();
      setState(current);
      return current;
    } catch {
      setState(previous => ({ ...previous, error: 'Der gespeicherte Orderstand konnte nicht geladen werden.' }));
      return undefined;
    }
  }, []);
  useEffect(() => {
    const reload = () => { void refresh(); };
    reload();
    window.addEventListener('focus', reload);
    return () => window.removeEventListener('focus', reload);
  }, [refresh]);
  return useMemo(() => ({
    ...assignTradeRepublicOpenOrders(state?.snapshot?.orders ?? [], assets),
    orders: state?.snapshot?.orders ?? [],
    fetchedAt: state?.snapshot?.fetchedAt,
    count: state?.snapshot?.orders.length,
    coverage: state?.snapshot?.coverage,
    error: state?.error,
    refresh,
  }), [state, assets, refresh]);
}
