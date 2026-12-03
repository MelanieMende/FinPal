import { buildAnalysisPosition, type AnalysisPosition } from './portfolioAnalysis';
import { assignTradeRepublicOpenOrders, type TradeRepublicOpenOrder } from './tradeRepublicOpenOrders';

export interface OpenOrderAnalysisAsset {
  position: AnalysisPosition;
  orders: TradeRepublicOpenOrder[];
}

export function buildOpenOrderAssets(assets: Asset[], orders: TradeRepublicOpenOrder[]): OpenOrderAnalysisAsset[] {
  const { byAsset } = assignTradeRepublicOpenOrders(orders, assets);
  return assets.flatMap(asset => {
    const assigned = byAsset.get(asset.ID);
    if (!assigned?.length) return [];
    return [{ position: buildAnalysisPosition(asset), orders: assigned.slice().sort((a, b) => a.id.localeCompare(b.id)) }];
  }).sort((a, b) => a.position.id - b.position.id);
}

export function analysisAssetPositions(positions: AnalysisPosition[], orderAssets: OpenOrderAnalysisAsset[]): AnalysisPosition[] {
  const heldIds = new Set(positions.map(position => position.id));
  return [...positions, ...orderAssets.map(entry => entry.position).filter(position => !heldIds.has(position.id))];
}

const decisions = ['Beibehalten', 'Ändern', 'Stornieren', 'Prüfen'] as const;
export interface OpenOrderReview {
  assetId: number;
  orderBasis: string;
  decision: typeof decisions[number];
  rationale: string;
  costs?: string;
  taxes?: string;
  sourceIndexes: number[];
}

export function orderBasis(order: TradeRepublicOpenOrder): string {
  return JSON.stringify([order.id, order.isin?.trim().toUpperCase(), order.side, order.mode, order.quantity,
    order.remainingQuantity, order.limit, order.stop, order.currency]);
}

export const openOrderReviewSchema = {
  type: 'object', additionalProperties: false, required: ['reviews'],
  properties: { reviews: { type: 'array', items: {
    type: 'object', additionalProperties: false, required: ['orderIndex', 'decision', 'rationale', 'costs', 'taxes', 'sourceIndexes'],
    properties: {
      orderIndex: { type: 'integer' },
      decision: { type: 'string', enum: decisions },
      rationale: { type: 'string' },
      costs: { type: 'string' },
      taxes: { type: 'string' },
      sourceIndexes: { type: 'array', items: { type: 'integer' } },
    },
  } } },
};

type OpenOrderDecision = Pick<OpenOrderReview, 'decision' | 'rationale' | 'costs' | 'taxes' | 'sourceIndexes'>;

export function validOpenOrderDecision(value: Partial<OpenOrderDecision> | null | undefined, sourceCount: number): value is OpenOrderDecision {
  return !!value && value.decision !== undefined && decisions.includes(value.decision)
    && typeof value.rationale === 'string' && !!value.rationale.trim()
    && [value.costs, value.taxes].every(detail => detail === undefined || typeof detail === 'string')
    && Array.isArray(value.sourceIndexes)
    && value.sourceIndexes.every(index => Number.isInteger(index) && index >= 0 && index < sourceCount)
    && (value.decision === 'Prüfen' || value.sourceIndexes.length > 0);
}
