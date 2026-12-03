import { useEffect, useMemo, useState } from 'react';
import { assignTradeRepublicOpenOrders, type TradeRepublicOpenOrdersState } from './tradeRepublicOpenOrders';

export function useTradeRepublicOpenOrders(assets: Asset[]) {
  const [state, setState] = useState<TradeRepublicOpenOrdersState>();
  useEffect(() => {
    let active = true;
    window.API.getTradeRepublicOpenOrders?.().then(orders => {
      if (active) setState(orders);
    }).catch(() => { /* The local order snapshot is optional. */ });
    return () => { active = false; };
  }, []);
  return useMemo(() => ({
    ...assignTradeRepublicOpenOrders(state?.snapshot?.orders ?? [], assets),
    fetchedAt: state?.snapshot?.fetchedAt,
    count: state?.snapshot?.orders.length,
    coverage: state?.snapshot?.coverage,
    error: state?.error,
  }), [state, assets]);
}
