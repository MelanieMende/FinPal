import type { AnalysisSource, ResearchAsset } from './portfolioAnalysis';
import { isResearchNavigationLink, researchSourceAddress } from './researchSourceLabel';

type RequestOptions = { fetchOptions: { signal: AbortSignal } };
interface YahooHistoryClient {
  search(isin: string, options: { newsCount: number; quotesCount: number; enableFuzzyQuery: boolean },
    request: RequestOptions): Promise<{ quotes: unknown[] }>;
  chart(symbol: string, options: { period1: Date; period2: Date; interval: '1d'; events: 'history'; return: 'array' },
    request: RequestOptions): Promise<{
      meta: { symbol: string; instrumentType?: string; longName?: string; shortName?: string; currency: string;
        exchangeTimezoneName: string; currentTradingPeriod?: { regular: { start: Date; end: Date } } };
      quotes: { date: Date; close: number | null }[];
    }>;
}

export type MarketHistoryResearch = (asset: ResearchAsset, signal: AbortSignal) => Promise<string | undefined>;

const instrumentTypes = new Map([['Stock', 'EQUITY'], ['ETF', 'ETF'], ['Fund', 'MUTUALFUND']]);
const day = 86_400_000;

export function isMarketHistoryResearchSource(asset: ResearchAsset, source: AnalysisSource): boolean {
  const symbol = asset.symbol.trim();
  return instrumentTypes.has(asset.type) && /^[A-Z]{2}[A-Z0-9]{9}\d$/i.test(asset.isin.trim())
    && isResearchNavigationLink(source) && !!symbol
    && researchSourceAddress(source.url) === `https://finance.yahoo.com/quote/${encodeURIComponent(symbol)}/history`;
}

const nameKey = (name: unknown) => typeof name === 'string'
  ? name.normalize('NFKC').toUpperCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim() : '';
const issuerKey = (name: unknown) => nameKey(name)
  .replace(/ (?:INC|INCORPORATED|CORP|CORPORATION|COMPANY|CO|PBC|PLC|LTD|LIMITED|AG|SE|SA)$/u, '');

export function createYahooMarketHistoryResearch(client: YahooHistoryClient): MarketHistoryResearch {
  return async (asset, abortSignal) => {
    const now = new Date();
    const from = new Date(now.getTime() - 365 * day);
    const symbol = asset.symbol.trim().toUpperCase();
    const isin = asset.isin.trim().toUpperCase();
    const instrumentType = instrumentTypes.get(asset.type);
    const signal = AbortSignal.any([abortSignal, AbortSignal.timeout(10_000)]);
    try {
      const request = { fetchOptions: { signal } };
      const { quotes: matches } = await client.search(isin, { newsCount: 0, quotesCount: 5, enableFuzzyQuery: false }, request);
      signal.throwIfAborted();
      const identity = matches.find((entry): entry is { symbol: string; shortname?: string; longname?: string } => {
        if (!entry || typeof entry !== 'object') return false;
        const quote = entry as { symbol?: string; quoteType?: string; isin?: string; shortname?: string; longname?: string };
        const providerNames = [quote.shortname, quote.longname];
        return quote.symbol?.toUpperCase() === symbol && quote.quoteType === instrumentType
          && (quote.isin === undefined || quote.isin.toUpperCase() === isin)
          && (asset.type !== 'Stock' || providerNames.some(name => !!name && issuerKey(name) === issuerKey(asset.name)));
      });
      if (!identity) return undefined;

      const { meta, quotes } = await client.chart(symbol,
        { period1: from, period2: now, interval: '1d', events: 'history', return: 'array' }, request);
      signal.throwIfAborted();
      const lookupNames = [identity.shortname, identity.longname].map(nameKey).filter(Boolean);
      const verifiedName = [meta.longName, meta.shortName].find(name => lookupNames.includes(nameKey(name)));
      if (meta.symbol.toUpperCase() !== symbol || meta.instrumentType !== instrumentType || !verifiedName
        || !meta.exchangeTimezoneName || !/^[A-Z]{3}$/.test(meta.currency)) return undefined;

      const regular = meta.currentTradingPeriod?.regular;
      const cutoff = regular && now < regular.end ? regular.start : now;
      const dates = quotes.filter(({ date, close }) => date >= from && date < cutoff && date <= now
        && close !== null && Number.isFinite(close) && close > 0).map(({ date }) => date);
      const dateLabel = new Intl.DateTimeFormat('de-DE', { timeZone: meta.exchangeTimezoneName, dateStyle: 'medium' });
      const tradingDays = [...new Set(dates.sort((a, b) => a.getTime() - b.getTime()).map(date => dateLabel.format(date)))];
      if (!tradingDays.length) return undefined;
      const period = tradingDays.length === 1 ? tradingDays[0] : `${tradingDays[0]} bis ${tradingDays[tradingDays.length - 1]}`;
      return `Yahoo Finance liefert für ${verifiedName} (${meta.symbol}) historische tägliche Schlusswerte in ${meta.currency}. ${tradingDays.length} ${tradingDays.length === 1 ? 'Tageswert' : 'Tageswerte'}, ${period}.`;
    } catch {
      abortSignal.throwIfAborted();
      return undefined;
    }
  };
}
