import { validQuote, type QuoteMetadata } from './quoteMetadata';
import { validInvestorContext, type InvestorContext } from './investorFacts';
import { isCurrentlyHeldAsset } from './heldAssets';
import { validDecisionDetails, type DecisionDetails } from './decisionProfile';
import { eltifProductTerms, validEltifProductTerms, type EltifProductTerms } from './eltifProductTerms';
import type { OpenOrderAnalysisAsset, OpenOrderReview } from './openOrderAnalysis';

export const DEFAULT_ANALYSIS_MODEL = 'gpt-5.4-mini';
export const ANALYSIS_TIMEOUT_MS = 10 * 60 * 1000;
export const RESEARCH_BATCH_SIZE = 6;
export const RESEARCH_CONCURRENCY = 3;

export interface InvestmentProfile {
  decisionDetails?: DecisionDetails;
  goal: 'growth' | 'income' | 'preservation';
  risk: 'low' | 'medium' | 'high';
  horizonYears: number;
  buyBudget: number;
}

export interface AnalysisPosition {
  id: number;
  name: string;
  symbol: string;
  isin: string;
  type: Asset['type'];
  shares: number;
  price: number | null;
  currency: string;
  quote?: QuoteMetadata;
  bondHolding?: import('./bondHoldings').BondHolding;
  currencyExposure?: 'unknown' | { kind: 'direct-nominal'; currency: string; source: 'user-confirmed' };
  costBasis: number | null;
  dividendsEarned: number;
  realizedGainLoss: number | null;
  eltifProductTerms?: EltifProductTerms;
}

export type ReasoningEffort = 'low' | 'medium' | 'high';

export interface PortfolioAnalysisRequest {
  reasoningEffort?: ReasoningEffort;
  investorContext?: InvestorContext;
  targetAssetId?: number;
  refreshMarketForecasts?: boolean;
  provider: 'chatgpt' | 'api';
  model?: string;
  positions: AnalysisPosition[];
  openOrderAssets?: OpenOrderAnalysisAsset[];
  profile: InvestmentProfile;
  priceUpdatedAt: string | null;
}

export interface AnalysisSource { title: string; url: string; discoveryOnly?: boolean; headline?: string; }
export interface OrderRecommendation {
  type: 'market' | 'limit' | 'stop' | 'trailing-stop';
  validity: 'day' | '360-days' | null;
  execution: 'finpal-preview' | 'manual-trade-republic';
  priceInstruction: string;
  rationale: string;
}
export interface AssetRecommendation {
  tradeDecision?: import('./tradeDecision').TradeDecision | null;
  executionBaseline?: { shares: number; transactionIds?: number[] };
  plannedAmountEUR?: number | null;
  updatedAt?: string;
  model?: string;
  navEvidence?: import('./eltifValuation').NavEvidence | null;
  infos?: string[];
  warnings?: string[];
  assetId: number;
  action: 'Kaufen' | 'Halten' | 'Verkaufen' | 'Prüfen';
  rationale: string;
  risk: string;
  sourceIndexes: number[];
  tradeCheck?: { costs: string; taxes: string; conclusion: string };
  orderRecommendation?: OrderRecommendation | null;
  executionBlocker?: 'independent' | 'funding-only' | 'scale-only' | null;
}
export interface PortfolioAnalysisResult {
  mode?: 'ai' | 'local';
  riskReviewUpdatedAt?: string;
  fundamentalRisks?: import('./robustForecastModel').FundamentalRiskAssessment[];
  allocationPlan?: import('./portfolioAllocation').PortfolioAllocation;
  fundingCheck?: import('./portfolioFunding').FundingCheck;
  summary: string;
  infos?: string[];
  warnings: string[];
  recommendations: AssetRecommendation[];
  openOrderReviews?: OpenOrderReview[];
  openOrderForecasts?: import('./portfolioForecastOptimization').ReturnForecast[];
  newAssetRecommendations?: NewAssetRecommendation[];
  sources: AnalysisSource[];
  generatedAt: string;
  priceUpdatedAt: string | null;
  model: string;
}

export interface NewAssetRecommendation {
  marketQuote?: import('./candidateMarketQuote').CandidateMarketQuote | null;
  plannedAmountEUR?: number | null;
  name: string;
  isin: string;
  symbol: string;
  type: Asset['type'];
  action: 'Kaufen' | 'Prüfen';
  rationale: string;
  risk: string;
  sourceIndexes: number[];
  orderRecommendation?: OrderRecommendation | null;
}

const finiteOrNull = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null;

export function buildAnalysisPositions(assets: Asset[]): AnalysisPosition[] {
  return assets.filter(asset => asset.type !== 'RealEstate' && isCurrentlyHeldAsset(asset)).map(buildAnalysisPosition);
}

export function buildAnalysisPosition(asset: Asset): AnalysisPosition {
  const invest = finiteOrNull(asset.current_invest);
  const flow = finiteOrNull(asset.current_sum_in_out);
  const dividends = finiteOrNull(asset.dividends_earned) ?? 0;
  const price = finiteOrNull(asset.price);
  const identity = { isin: asset.isin || '', type: asset.type || 'Stock' };
  const terms = eltifProductTerms(identity);
  const base = {
    id: asset.ID, name: asset.name || '', symbol: asset.symbol || '', isin: asset.isin || '',
    type: asset.type || 'Stock', shares: Math.max(0, finiteOrNull(asset.current_shares) ?? 0),
    price: asset.quote?.valuationCurrency === 'unknown' ? null : price !== null && price > 0 ? price : null,
    // Do not assume that every unlabelled quote is in EUR.
    currency: asset.quote?.valuationCurrency || (asset.currencySymbol === '€' ? 'EUR' : asset.currencySymbol || 'unknown'),
    quote: asset.quote, ...(asset.bondHolding ? { bondHolding: asset.bondHolding } : {}),
    currencyExposure: asset.type === 'Bond' && asset.bondHolding?.source === 'user-confirmed'
      ? { kind: 'direct-nominal' as const, currency: asset.bondHolding.currency, source: 'user-confirmed' as const } : 'unknown' as const,
    costBasis: invest === null ? null : Math.abs(invest),
    dividendsEarned: dividends, realizedGainLoss: flow === null || invest === null ? null : flow - invest + dividends,
  };
  return { ...base, ...(terms ? { eltifProductTerms: terms } : {}) };
}

export function validateAnalysisRequest(request: PortfolioAnalysisRequest): void {
  if (!request || !['chatgpt', 'api'].includes(request.provider)) throw new Error('Bitte einen KI-Zugang auswählen.');
  if (request.reasoningEffort !== undefined && !['low', 'medium', 'high'].includes(request.reasoningEffort)) throw new Error('Der Reasoning-Aufwand ist ungültig.');
  if (request.refreshMarketForecasts !== undefined && typeof request.refreshMarketForecasts !== 'boolean') throw new Error('Die Forecast-Aktualisierung ist ungültig.');
  if (request.investorContext !== undefined && !validInvestorContext(request.investorContext)) throw new Error('Die dauerhaften Analyseangaben oder Anschaffungsdaten sind ungültig.');
  const p = request?.profile;
  if (p?.decisionDetails !== undefined && !validDecisionDetails(p.decisionDetails)) throw new Error('Bitte die ergänzenden persönlichen Angaben und die Bitcoin-Strategie prüfen. Prozentwerte müssen zwischen 0 und 100 liegen.');
  if (!p || !['growth', 'income', 'preservation'].includes(p.goal) || !['low', 'medium', 'high'].includes(p.risk)
    || !Number.isFinite(p.horizonYears) || p.horizonYears <= 0 || p.horizonYears > 100
    || !Number.isFinite(p.buyBudget) || p.buyBudget < 0 || p.buyBudget > 1e9) {
    throw new Error('Bitte Anlageziel, Risiko, Anlagedauer und Kaufbudget vollständig angeben.');
  }
  const orderAssets = request.openOrderAssets ?? [];
  if (!Array.isArray(orderAssets) || orderAssets.some(entry => !entry?.position || !Array.isArray(entry.orders) || !entry.orders.length))
    throw new Error('Die Daten der offenen Orders sind ungültig.');
  if (!Array.isArray(request.positions) || (!request.positions.length && !orderAssets.length))
    throw new Error('Es sind keine gehaltenen Assets oder zugeordneten offenen Orders vorhanden.');
  const heldById = new Map(request.positions.map(position => [position.id, position]));
  const orderPositions = orderAssets.map(entry => entry.position).filter(position => !heldById.has(position.id));
  if (request.positions.length + orderPositions.length > 100) throw new Error('Eine Analyse unterstützt maximal 100 Assets.');
  const orderIds = new Set<string>();
  const orderAssetIds = new Set<number>();
  for (const { position, orders } of orderAssets) {
    const held = heldById.get(position.id);
    if (orderAssetIds.has(position.id) || position.type === 'RealEstate' || typeof position.isin !== 'string' || !position.isin.trim()
      || (held ? position.shares !== held.shares || position.isin !== held.isin || position.type !== held.type : position.shares !== 0)
      || orders.some(order => {
        if (!order || typeof order.id !== 'string' || !order.id.trim() || orderIds.has(order.id)
          || typeof order.isin !== 'string' || order.isin.trim().toUpperCase() !== position.isin.trim().toUpperCase()
          || (order.side !== undefined && !['buy', 'sell'].includes(order.side))
          || (order.mode !== undefined && !['market', 'limit', 'stopMarket', 'stopLimit'].includes(order.mode))
          || (order.currency !== undefined && !/^[A-Z]{3}$/.test(order.currency))
          || [order.quantity, order.remainingQuantity, order.limit, order.stop].some(value =>
            value !== undefined && (!Number.isFinite(value) || value < 0))) return true;
        orderIds.add(order.id);
        return false;
      })) throw new Error('Die Daten der offenen Orders sind ungültig.');
    orderAssetIds.add(position.id);
  }
  const ids = new Set<number>();
  for (const [index, position] of [...request.positions, ...orderPositions].entries()) {
    if (!Number.isInteger(position.id) || ids.has(position.id)
      || (index < request.positions.length && (!Number.isFinite(position.shares) || position.shares <= 0))
      || !['Stock', 'ETF', 'Fund', 'Bond', 'Crypto', 'Commodity', 'RealEstate', 'CashEquivalent'].includes(position.type)
      || ![position.name, position.symbol, position.isin, position.currency].every(s => typeof s === 'string' && s.length <= 300)
      || ![position.price, position.costBasis, position.realizedGainLoss].every(n => n === null || Number.isFinite(n))
      || (position.price !== null && position.price <= 0) || (position.costBasis !== null && position.costBasis < 0)
      || !Number.isFinite(position.dividendsEarned)) throw new Error('Die Portfolio-Daten sind ungültig.');
    ids.add(position.id);
    const holding = position.bondHolding;
    if (position.eltifProductTerms !== undefined
      && (position.isin.trim().toUpperCase() !== 'LU3170240538' || !validEltifProductTerms(position.eltifProductTerms))) {
      throw new Error('Die ELTIF-Produktbedingungen sind ungültig.');
    }
    if (holding && (position.type !== 'Bond' || holding.source !== 'user-confirmed'
      || !Number.isFinite(holding.nominal) || holding.nominal <= 0 || !/^[A-Z]{3}$/.test(holding.currency)
      || !Number.isFinite(holding.purchaseAccruedInterestEUR)
      || (holding.brokerQuantity !== undefined && (!Number.isFinite(holding.brokerQuantity) || holding.brokerQuantity <= 0))
      || (holding.quantityConflict !== undefined && typeof holding.quantityConflict !== 'boolean')
      || !Array.isArray(holding.transactions) || !holding.transactions.length || holding.transactions.length > 1000
      || holding.transactions.some(t => !Number.isInteger(t.id) || typeof t.date !== 'string' || !Number.isFinite(Date.parse(t.date))
        || !Number.isFinite(t.nominal) || !Number.isFinite(t.accruedInterestEUR))
      || Math.abs(holding.transactions.reduce((sum, t) => sum + t.nominal, 0) - holding.nominal) > 1e-8)) {
      throw new Error('Die bestätigten Anleihedaten sind ungültig.');
    }
    const exposure = position.currencyExposure;
    if (exposure !== undefined && exposure !== 'unknown' && (!exposure || exposure.kind !== 'direct-nominal'
      || exposure.source !== 'user-confirmed' || position.type !== 'Bond' || !holding || exposure.currency !== holding.currency)) {
      throw new Error('Die Angaben zur direkten Nominalwährung sind ungültig.');
    }
    if (position.quote && (!validQuote(position.quote) || position.currency !== position.quote.valuationCurrency
      || (position.quote.valuationCurrency === 'unknown' && position.price !== null)
      || (position.price !== null && position.quote.valuationCurrency === 'EUR'
        && Math.abs(position.price - position.quote.originalPrice * position.quote.fxRateToEUR * (position.quote.unitFactor ?? 1)) > Math.max(1e-8, position.price * 1e-8)))) {
      throw new Error('Die Kurs- oder Wechselkursdaten sind ungültig.');
    }
  }
  if (request.targetAssetId !== undefined && !request.positions.some(position => position.id === request.targetAssetId)) {
    throw new Error('Das ausgewählte Asset wird nicht mehr gehalten.');
  }
  if (request.priceUpdatedAt !== null && (!request.priceUpdatedAt || !Number.isFinite(Date.parse(request.priceUpdatedAt)))) {
    throw new Error('Der Zeitpunkt der Kursaktualisierung ist ungültig.');
  }
}

export interface PortfolioAnalysisProgress {
  logDetail?: string;
  analysisPhase?: 'holdings' | 'reinvestment' | 'open-orders';
  stage: 'prices' | 'forecast' | 'preparing' | 'research' | 'semantic-research' | 'ai-research' | 'risk-review' | 'analysis' | 'validating' | 'correcting' | 'retrying';
  activeRiskStep?: 'freshness-needed' | 'freshness-check' | 'report-version' | 'saved-review' | 'follow-up' | 'result' | 'documents' | 'sec-discovery' | 'download' | 'pdf-parse' | 'risk-excerpt' | 'assessment' | 'reuse';
  documentsRefreshForced?: boolean;
  activeCandidateName?: string;
  completedRiskAssetIds?: number[];
  reusedRiskAssetIds?: number[];
  lastActivityAt: number;
  researchCompleted?: number;
  researchTotal?: number;
  activeAssetId?: number;
  activeResearchSource?: AnalysisSource;
}

export type ResearchAsset = Pick<AnalysisPosition, 'id' | 'name' | 'isin' | 'symbol' | 'type'>;
export type PrimaryDocumentStatus = { assetId: number; loadedAt: string | null; freshnessCheckedAt?: string | null; needsRefresh: boolean;
  sources?: AnalysisSource[];
  freshnessMethod?: 'financialfilings' | 'ishares' | 'vanguard' | 'trade-republic-kid' | 'treasury-auctions'; discoveredReports?: AnalysisSource[];
  freshnessError?: string;
  newerReportAvailable?: boolean; publicationCheckVerified?: boolean; freshnessSupported?: boolean; freshnessDue?: boolean; freshnessCheckSucceeded?: boolean | null;
  freshnessCoverage?: 'sec-no-periodic-reports' | 'sec-prospectus-incomplete' | 'period-comparison-incomplete' };
export const MISSING_ONLINE_RESEARCH = 'Aktuelle Suchdaten fehlen. Bitte die Online-Recherche neu laden.';
export type ResearchEvaluationConnection = Pick<PortfolioAnalysisRequest, 'provider' | 'model' | 'reasoningEffort'>;

export interface ResearchEvaluationResult {
  status: AssetResearchStatus;
  report?: PortfolioAnalysisResult;
  evaluationIssue?: string;
}

export interface AssetResearchStatus {
  assetId: number;
  fetchedAt: string | null;
  expiresAt: string | null;
  text?: string;
  sources?: AnalysisSource[];
  discoveryExpiresAt?: string | null;
  evaluation?: { text: string; sources: AnalysisSource[]; checkedAt: string };
  pendingEvaluationSources?: number;
  sourceEvaluationIssues?: { source: AnalysisSource; reason: string }[];
  sourceFindings?: { sourceUrl: string; text: string; sources: AnalysisSource[]; verifiedMarketHistory?: true }[];
  startupRefresh?: { state: 'queued' | 'searching' | 'reused' | 'updated' | 'failed'; completed: number; total: number; reused: number; updated: number; failed: number; error?: string };
}

export interface SavedPortfolioAnalysis {
  report: PortfolioAnalysisResult;
  snapshot: string;
  provider: PortfolioAnalysisRequest['provider'];
}

export interface PortfolioForecastRefreshResult {
  report: PortfolioAnalysisResult;
  refreshedAssetIds: number[];
  unavailableAssetIds: number[];
}
