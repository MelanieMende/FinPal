import type { AnalysisSource, ResearchAsset } from './portfolioAnalysis';
import { isResearchNavigationLink, researchSourceAddress } from './researchSourceLabel';

type RequestOptions = { fetchOptions: { signal: AbortSignal } };
interface YahooFundProfileClient {
  search(isin: string, options: { newsCount: number; quotesCount: number; enableFuzzyQuery: boolean },
    request: RequestOptions): Promise<{ quotes: unknown[] }>;
  quoteSummary(symbol: string, options: { modules: ('quoteType' | 'fundProfile')[] }, request: RequestOptions): Promise<{
    quoteType?: { symbol?: string; quoteType?: string; longName?: string };
    fundProfile?: { family?: string | null; legalType?: string | null; categoryName?: string | null;
      feesExpensesInvestment?: { annualReportExpenseRatio?: number | null } };
  }>;
}

export type FundProfileResearch = (asset: ResearchAsset, signal: AbortSignal) => Promise<string | undefined>;

const instrumentTypes = new Map([['ETF', 'ETF'], ['Fund', 'MUTUALFUND']]);
const nameKey = (name: unknown) => typeof name === 'string'
  ? name.normalize('NFKC').toUpperCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim() : '';

export function isFundProfileResearchSource(asset: ResearchAsset, source: AnalysisSource): boolean {
  const symbol = asset.symbol.trim();
  return instrumentTypes.has(asset.type) && /^[A-Z]{2}[A-Z0-9]{9}\d$/i.test(asset.isin.trim())
    && isResearchNavigationLink(source) && !!symbol
    && researchSourceAddress(source.url) === `https://finance.yahoo.com/quote/${encodeURIComponent(symbol)}/profile`;
}

export function createYahooFundProfileResearch(client: YahooFundProfileClient): FundProfileResearch {
  return async (asset, abortSignal) => {
    const symbol = asset.symbol.trim().toUpperCase();
    const isin = asset.isin.trim().toUpperCase();
    const instrumentType = instrumentTypes.get(asset.type);
    const signal = AbortSignal.any([abortSignal, AbortSignal.timeout(10_000)]);
    try {
      const request = { fetchOptions: { signal } };
      const [{ quotes }, { quoteType, fundProfile }] = await Promise.all([
        client.search(isin, { newsCount: 0, quotesCount: 5, enableFuzzyQuery: false }, request),
        client.quoteSummary(symbol, { modules: ['quoteType', 'fundProfile'] }, request),
      ]);
      signal.throwIfAborted();
      const shareClassName = nameKey(quoteType?.longName);
      if (!fundProfile || quoteType?.symbol?.toUpperCase() !== symbol ||
        quoteType.quoteType !== instrumentType || !shareClassName) return undefined;
      // An ISIN can return a different listing of the same share class.
      const matches = quotes.filter((entry): entry is { isin?: string } => {
        if (!entry || typeof entry !== 'object') return false;
        const quote = entry as { quoteType?: string; longname?: string; isYahooFinance?: boolean };
        return quote.isYahooFinance === true && quote.quoteType === instrumentType && nameKey(quote.longname) === shareClassName;
      });
      if (!matches.length || matches.some(match => match.isin !== undefined && match.isin?.toUpperCase() !== isin)) return undefined;

      const details = [
        fundProfile.family?.trim() && `Fondsgesellschaft: ${fundProfile.family.trim()}`,
        fundProfile.legalType?.trim() && `Produkttyp: ${fundProfile.legalType.trim()}`,
        fundProfile.categoryName?.trim() && `Kategorie: ${fundProfile.categoryName.trim()}`,
      ].filter(Boolean);
      const expenseRatio = fundProfile.feesExpensesInvestment?.annualReportExpenseRatio;
      if (typeof expenseRatio === 'number' && expenseRatio >= 0 && expenseRatio < 1) {
        const ratio = new Intl.NumberFormat('de-DE', { style: 'percent', maximumFractionDigits: 3 }).format(expenseRatio);
        details.push(`von Yahoo gemeldete Aufwandsquote laut Jahresbericht: ${ratio}`);
      }
      if (!details.length) return undefined;
      return `Yahoo Finance liefert strukturierte Profildaten für ${quoteType.longName} (${quoteType.symbol}, ISIN ${isin}). ${details.join(' · ')}.`;
    } catch {
      abortSignal.throwIfAborted();
      return undefined;
    }
  };
}
