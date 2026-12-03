import { isBitcoinResearchPosition } from './portfolioResearch';
import { isCurrentlyHeldAsset } from './heldAssets';

export const INVESTOR_FACTS_KEY = 'finpal.analysis.investorFacts.v1';
export type HistoryCoverage = 'unknown' | 'complete' | 'incomplete';
export interface DepotHistoryConfirmation {
  provider: string;
  coverage: HistoryCoverage;
  confirmedAt: string;
}
export const depotHistoryKey = (provider: string) => provider.trim().toLocaleLowerCase('de-DE');
export interface DepotTaxConfirmation {
  provider: string;
  ownership: 'unknown' | 'private' | 'business';
  confirmedAt: string;
}
export interface ResolvedTaxContext {
  context: AssetInvestorFacts['taxContext'];
  source: 'asset' | 'depot-and-product' | 'unconfirmed';
  confirmedAt: string | null;
  product: Asset['brokerProduct'] | null;
}
export interface CustodyFact {
  kind: 'broker' | 'self-custody' | 'mixed' | 'unknown';
  provider: string;
  source: 'user-confirmed' | 'default';
  confirmedAt: string | null;
  orderFeeEUR: number | null;
}
export interface BitcoinProductDocumentsReview {
  status: 'not-available-at-trade-republic';
  confirmedAt: string;
}
export interface AssetInvestorFacts {
  custody: CustodyFact;
  historyCoverage: HistoryCoverage;
  historyCoverageOverride?: boolean;
  historyCoverageDepots?: string[];
  specialActivities: 'unknown' | 'none' | 'staking' | 'lending' | 'mixed';
  taxContext: 'unknown' | 'private-direct-crypto' | 'security' | 'business';
  taxContextOverride?: boolean;
  targetWeight: { percent: number; minPercent: number; maxPercent: number } | null;
  confirmedAt: string | null;
  bitcoinProductDocumentsReview?: BitcoinProductDocumentsReview;
}
export interface InvestorFacts {
  version: 1;
  initialAssetsSeeded: boolean;
  defaultCustody: CustodyFact;
  taxResidencies: { country: string; validFrom: string; confirmedAt: string }[];
  assets: Record<string, AssetInvestorFacts>;
  depotHistories?: Record<string, DepotHistoryConfirmation>;
  depotTaxContexts?: Record<string, DepotTaxConfirmation>;
}
export interface AcquisitionHistory {
  assetId: number;
  source: 'recorded-transactions';
  coverage: HistoryCoverage;
  coverageSource?: 'asset' | 'depot' | 'unconfirmed';
  coverageConfirmedAt?: string | null;
  coverageIssues?: string[];
  transactionCount: number;
  firstPurchaseDate: string | null;
  lastPurchaseDate: string | null;
  reconcilesWithHolding: boolean;
  unmatchedSoldQuantity: number;
  invalidTransactionCount: number;
  remainingLots: { transactionId: number; purchaseDate: string; quantity: number; unitPrice: number }[];
  allocationMethod: 'illustrative-FIFO-not-confirmed-tax-basis';
}
export interface InvestorContext {
  defaultCustody: CustodyFact;
  taxResidencies: InvestorFacts['taxResidencies'];
  depotHistories?: InvestorFacts['depotHistories'];
  depotTaxContexts?: InvestorFacts['depotTaxContexts'];
  assets: (AssetInvestorFacts & { assetId: number; acquisitionHistory: AcquisitionHistory; resolvedTaxContext?: ResolvedTaxContext })[];
  spread: { status: 'requires-current-order-quote' };
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
export const validFactDate = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)
  && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v;
const validTime = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v));
export function bitcoinProductDocumentsReviewExpiresAt(review?: BitcoinProductDocumentsReview): Date | null {
  if (!review || !validTime(review.confirmedAt)) return null;
  const expiresAt = new Date(review.confirmedAt);
  expiresAt.setUTCMonth(expiresAt.getUTCMonth() + 3);
  return expiresAt;
}
export function currentBitcoinProductDocumentsReview(review?: BitcoinProductDocumentsReview, now = new Date()): boolean {
  const expiresAt = bitcoinProductDocumentsReviewExpiresAt(review);
  return review?.status === 'not-available-at-trade-republic' && !!expiresAt && now < expiresAt;
}
const validDepotTaxContexts = (v: InvestorFacts['depotTaxContexts']) => v === undefined || (!!v && typeof v === 'object' && !Array.isArray(v)
  && Object.entries(v).length <= 100 && Object.entries(v).every(([key, fact]) => fact && typeof fact.provider === 'string'
    && !!fact.provider.trim() && fact.provider.length <= 200 && key === depotHistoryKey(fact.provider)
    && ['unknown', 'private', 'business'].includes(fact.ownership) && validTime(fact.confirmedAt)));
export const hasAssetTaxOverride = (facts: AssetInvestorFacts) => facts.taxContextOverride ?? facts.taxContext !== 'unknown';
export function resolveTaxContext(asset: Asset, facts: AssetInvestorFacts, depots: InvestorFacts['depotTaxContexts'] = {}): ResolvedTaxContext {
  const product = facts.custody.kind === 'broker' && depotHistoryKey(facts.custody.provider) === 'trade republic'
    && asset.brokerProduct && asset.brokerProduct.instrumentId === asset.isin?.trim().toUpperCase() ? asset.brokerProduct : null;
  if (hasAssetTaxOverride(facts)) return { context: facts.taxContext, source: 'asset', confirmedAt: facts.confirmedAt, product };
  const depot = depots?.[depotHistoryKey(facts.custody.provider)];
  if (facts.custody.source !== 'user-confirmed' || ['unknown', 'mixed'].includes(facts.custody.kind) || !depot || depot.ownership === 'unknown')
    return { context: 'unknown', source: 'unconfirmed', confirmedAt: null, product };
  const context = depot.ownership === 'business' ? 'business' : product?.kind === 'security' ? 'security'
    : product?.kind === 'direct-crypto' ? 'private-direct-crypto' : 'unknown';
  return { context, source: context === 'unknown' ? 'unconfirmed' : 'depot-and-product', confirmedAt: depot.confirmedAt, product };
}
const validDepotHistories = (v: InvestorFacts['depotHistories']): boolean => v === undefined || (!!v && typeof v === 'object' && !Array.isArray(v)
  && Object.entries(v).length <= 100 && Object.entries(v).every(([key, fact]) => fact && typeof fact.provider === 'string'
    && !!fact.provider.trim() && fact.provider.length <= 200 && key === depotHistoryKey(fact.provider)
    && ['unknown', 'complete', 'incomplete'].includes(fact.coverage) && validTime(fact.confirmedAt)));
export const hasAssetHistoryOverride = (facts: AssetInvestorFacts) => facts.historyCoverageOverride ?? facts.historyCoverage !== 'unknown';
export function validCustody(v: CustodyFact): boolean {
  return !!v && ['broker', 'self-custody', 'mixed', 'unknown'].includes(v.kind)
    && typeof v.provider === 'string' && v.provider.length <= 200 && (v.kind === 'unknown' || !!v.provider.trim())
    && ['user-confirmed', 'default'].includes(v.source) && (v.source === 'user-confirmed' ? validTime(v.confirmedAt) : v.confirmedAt === null || validTime(v.confirmedAt))
    && (v.orderFeeEUR === null || (finite(v.orderFeeEUR) && v.orderFeeEUR >= 0 && v.orderFeeEUR <= 10000));
}
export function validAssetInvestorFacts(v: AssetInvestorFacts): boolean {
  return !!v && validCustody(v.custody) && ['unknown', 'complete', 'incomplete'].includes(v.historyCoverage)
    && (v.historyCoverageOverride === undefined || typeof v.historyCoverageOverride === 'boolean')
    && (v.historyCoverageDepots === undefined || Array.isArray(v.historyCoverageDepots) && v.historyCoverageDepots.length <= 100
      && v.historyCoverageDepots.every(depot => typeof depot === 'string' && !!depot.trim() && depot.length <= 200))
    && ['unknown', 'none', 'staking', 'lending', 'mixed'].includes(v.specialActivities)
    && ['unknown', 'private-direct-crypto', 'security', 'business'].includes(v.taxContext)
    && (v.taxContextOverride === undefined || typeof v.taxContextOverride === 'boolean')
    && (v.confirmedAt === null || validTime(v.confirmedAt))
    && (v.bitcoinProductDocumentsReview === undefined || (v.bitcoinProductDocumentsReview.status === 'not-available-at-trade-republic'
      && validTime(v.bitcoinProductDocumentsReview.confirmedAt)))
    && ((v.historyCoverage === 'unknown' && v.specialActivities === 'unknown' && v.taxContext === 'unknown' && v.targetWeight === null) || validTime(v.confirmedAt))
    && (v.targetWeight === null || (!!v.targetWeight
      && [v.targetWeight.percent, v.targetWeight.minPercent, v.targetWeight.maxPercent].every(n => finite(n) && n >= 0 && n <= 100)
      && v.targetWeight.minPercent <= v.targetWeight.percent && v.targetWeight.percent <= v.targetWeight.maxPercent));
}
const emptyAssetFacts = (custody: CustodyFact): AssetInvestorFacts => ({ custody: { ...custody }, historyCoverage: 'unknown',
  specialActivities: 'unknown', taxContext: 'unknown', targetWeight: null, confirmedAt: null });
export function newInvestorFacts(): InvestorFacts {
  // The user explicitly confirmed Trade Republic for all current assets in this session.
  return { version: 1, initialAssetsSeeded: false, defaultCustody: { kind: 'broker', provider: 'Trade Republic',
    source: 'default', confirmedAt: null, orderFeeEUR: 1 }, taxResidencies: [], assets: {}, depotHistories: {} };
}
export function investorFactsStorageKey(database: string) {
  return `${INVESTOR_FACTS_KEY}:${encodeURIComponent(database || 'default')}`;
}
export function seedInvestorFacts(facts: InvestorFacts, assets: Asset[]): InvestorFacts {
  const result = { ...facts, assets: { ...facts.assets } };
  for (const asset of assets) {
    if (result.assets[asset.ID]) continue;
    const custody = { ...facts.defaultCustody };
    if (!facts.initialAssetsSeeded) { custody.source = 'user-confirmed'; custody.confirmedAt = new Date().toISOString(); }
    result.assets[asset.ID] = emptyAssetFacts(custody);
  }
  if (assets.length) result.initialAssetsSeeded = true;
  return result;
}
export function readInvestorFacts(database: string, assets: Asset[]): InvestorFacts {
  const defaults = newInvestorFacts();
  try {
    const saved = JSON.parse(localStorage.getItem(investorFactsStorageKey(database)) || 'null');
    if (saved?.version === 1) {
      if (validCustody(saved.defaultCustody)) defaults.defaultCustody = saved.defaultCustody;
      defaults.initialAssetsSeeded = saved.initialAssetsSeeded === true;
      if (saved.depotHistories && validDepotHistories(saved.depotHistories)) defaults.depotHistories = saved.depotHistories;
      if (saved.depotTaxContexts && validDepotTaxContexts(saved.depotTaxContexts)) defaults.depotTaxContexts = saved.depotTaxContexts;
      if (Array.isArray(saved.taxResidencies)) defaults.taxResidencies = saved.taxResidencies.filter((v: InvestorFacts['taxResidencies'][number]) =>
        v && typeof v.country === 'string' && /^[A-Z]{2}$/.test(v.country) && validFactDate(v.validFrom) && validTime(v.confirmedAt)).slice(0, 50).sort((a: InvestorFacts['taxResidencies'][number], b: InvestorFacts['taxResidencies'][number]) => a.validFrom.localeCompare(b.validFrom));
      if (saved.assets && typeof saved.assets === 'object') for (const [id, value] of Object.entries(saved.assets)) {
        if (/^\d+$/.test(id) && validAssetInvestorFacts(value as AssetInvestorFacts)) defaults.assets[id] = value as AssetInvestorFacts;
      }
    }
  } catch { /* Invalid saved settings are replaced by valid defaults. */ }
  return seedInvestorFacts(defaults, assets);
}
export function saveInvestorFacts(database: string, facts: InvestorFacts) {
  localStorage.setItem(investorFactsStorageKey(database), JSON.stringify(facts));
}

export function deriveAcquisitionHistory(asset: Asset, transactions: Transaction[], coverage: HistoryCoverage): AcquisitionHistory {
  const trades = transactions.filter(t => t.asset_ID === asset.ID).slice().sort((a, b) => String(a.date ?? '').localeCompare(String(b.date ?? '')) || a.ID - b.ID);
  const lots: AcquisitionHistory['remainingLots'] = [];
  const dates: string[] = [];
  const seen = new Set<number>();
  let unmatchedSoldQuantity = 0, invalidTransactionCount = 0, netQuantity = 0;
  for (const trade of trades) {
    if (seen.has(trade.ID)) continue;
    seen.add(trade.ID);
    if (!Number.isInteger(trade.ID) || !['Buy', 'Sell'].includes(trade.type) || !finite(trade.amount) || trade.amount <= 0
      || !finite(trade.price_per_share) || trade.price_per_share < 0 || !validTime(trade.date)) {
      invalidTransactionCount++; continue;
    }
    if (trade.type === 'Buy') {
      dates.push(trade.date);
      lots.push({ transactionId: trade.ID, purchaseDate: trade.date, quantity: trade.amount, unitPrice: trade.price_per_share });
      netQuantity += trade.amount;
    } else {
      netQuantity -= trade.amount;
      let quantity = trade.amount;
      for (const lot of lots) {
        const used = Math.min(quantity, lot.quantity);
        lot.quantity -= used; quantity -= used;
        if (quantity <= 1e-10) break;
      }
      unmatchedSoldQuantity += Math.max(0, quantity);
    }
  }
  return { assetId: asset.ID, source: 'recorded-transactions', coverage, transactionCount: seen.size,
    firstPurchaseDate: dates[0] ?? null, lastPurchaseDate: dates[dates.length - 1] ?? null,
    reconcilesWithHolding: invalidTransactionCount === 0 && unmatchedSoldQuantity < 1e-8
      && Math.abs(netQuantity - asset.current_shares) <= Math.max(1e-8, Math.abs(asset.current_shares) * 1e-8),
    unmatchedSoldQuantity, invalidTransactionCount, remainingLots: lots.filter(l => l.quantity > 1e-10),
    allocationMethod: 'illustrative-FIFO-not-confirmed-tax-basis' };
}
export function buildInvestorContext(facts: InvestorFacts, assets: Asset[], transactions: Transaction[], additionalAssetIds?: ReadonlySet<number>): InvestorContext {
  const seeded = seedInvestorFacts(facts, assets);
  return { defaultCustody: facts.defaultCustody, taxResidencies: facts.taxResidencies, depotHistories: facts.depotHistories ?? {}, depotTaxContexts: facts.depotTaxContexts ?? {}, spread: { status: 'requires-current-order-quote' },
    assets: assets.filter(asset => asset.type !== 'RealEstate' && (isCurrentlyHeldAsset(asset) || additionalAssetIds?.has(asset.ID))).map(asset => {
      const assetFacts = seeded.assets[asset.ID];
      return { ...assetFacts, assetId: asset.ID,
        resolvedTaxContext: resolveTaxContext(asset, assetFacts, facts.depotTaxContexts),
        acquisitionHistory: resolveAcquisitionHistory(asset, transactions, assetFacts, facts.depotHistories) };
    }),
  };
}

export function resolveAcquisitionHistory(asset: Asset, transactions: Transaction[], facts: AssetInvestorFacts,
  depotHistories: InvestorFacts['depotHistories'] = {}): AcquisitionHistory {
  const history = deriveAcquisitionHistory(asset, transactions, facts.historyCoverage);
  const issues: string[] = [];
  let coverage = facts.historyCoverage;
  let coverageSource: NonNullable<AcquisitionHistory['coverageSource']> = 'asset';
  let coverageConfirmedAt = facts.confirmedAt;
  if (hasAssetHistoryOverride(facts) && facts.historyCoverageDepots) {
    const currentDepots = [depotHistoryKey(facts.custody.provider), ...transactions.filter(t => t.asset_ID === asset.ID).map(t => depotHistoryKey(t.depot ?? ''))];
    if (currentDepots.some(depot => depot && !facts.historyCoverageDepots!.includes(depot))) {
      issues.push('Seit der Einzelbestätigung ist ein weiteres Depot hinzugekommen. Anschaffungsdaten und Überträge für dieses Asset erneut prüfen.');
    }
  }
  if (!hasAssetHistoryOverride(facts)) {
    const provider = depotHistoryKey(facts.custody.provider);
    const trades = transactions.filter(t => t.asset_ID === asset.ID);
    const depots = new Set(trades.map(t => depotHistoryKey(t.depot ?? '')));
    const confirmation = depotHistories?.[provider];
    coverage = confirmation?.coverage ?? 'unknown';
    coverageSource = confirmation ? 'depot' : 'unconfirmed';
    coverageConfirmedAt = confirmation?.confirmedAt ?? null;
    if (!provider || ['unknown', 'mixed'].includes(facts.custody.kind)) issues.push('Verwahrort ungeklärt oder mehrere Verwahrorte; Angaben für dieses Asset prüfen.');
    if (depots.has('')) issues.push('Bei erfassten Transaktionen fehlt die Depotzuordnung.');
    if ([...depots].some(depot => depot && depot !== provider)) issues.push('Buchungen aus einem anderen Depot oder ein Depotwechsel erkannt. Historie für dieses Asset einschließlich Überträgen prüfen.');
    if (!confirmation) issues.push('Die Vollständigkeit ist für dieses Depot noch nicht bestätigt.');
  }
  if (!history.reconcilesWithHolding) issues.push('Die erfassten Buchungen erklären den Bestand nicht vollständig. Fehlende oder ungültige Buchungen / Überträge prüfen.');
  // A recorded confirmation never hides contradictory or newly uncovered data.
  if (coverage === 'complete' && issues.length) coverage = 'unknown';
  return { ...history, coverage, coverageSource, coverageConfirmedAt, coverageIssues: issues };
}

export function missingAssetAnalysisFacts(asset: Asset, facts: AssetInvestorFacts, history: AcquisitionHistory, depots?: InvestorFacts['depotTaxContexts']): string[] {
  const missing: string[] = [];
  if (facts.custody.kind === 'unknown' || !facts.custody.provider.trim()) missing.push('Verwahrungsart / Anbieter');
  else if (facts.custody.source === 'default') missing.push('Verwahranbieter bestätigen');
  if (facts.custody.orderFeeEUR === null) missing.push('Ordergebühr');
  if (history.coverage !== 'complete') missing.push(history.coverage === 'incomplete' ? 'Transaktionshistorie vervollständigen'
    : history.coverageSource === 'unconfirmed' ? 'Transaktionshistorie je Depot bestätigen' : 'Transaktionshistorie prüfen / bestätigen');
  const tax = resolveTaxContext(asset, facts, depots);
  if (tax.context === 'unknown') missing.push('Steuerlicher Kontext');
  const directCrypto = tax.context === 'private-direct-crypto' || tax.product?.kind === 'direct-crypto'
    || asset.type === 'Crypto' && tax.product?.kind !== 'security' && tax.context !== 'security';
  if (directCrypto && facts.specialActivities === 'unknown') missing.push('Sonderaktivitäten (Staking / Lending)');
  if (isBitcoinResearchPosition({ type: asset.type, isin: asset.isin ?? '', symbol: asset.symbol })
    && facts.custody.kind === 'broker' && depotHistoryKey(facts.custody.provider) === 'trade republic'
    && !currentBitcoinProductDocumentsReview(facts.bitcoinProductDocumentsReview))
    missing.push(facts.bitcoinProductDocumentsReview ? 'Fehlen der BTC-Produktunterlagen erneut bestätigen' : 'Fehlen der BTC-Produktunterlagen bestätigen');
  return missing;
}

export function validInvestorContext(value: InvestorContext): boolean {
  return !!value && validCustody(value.defaultCustody) && Array.isArray(value.taxResidencies) && value.taxResidencies.length <= 50
    && validDepotHistories(value.depotHistories)
    && validDepotTaxContexts(value.depotTaxContexts)
    && value.taxResidencies.every(v => v && typeof v.country === 'string' && /^[A-Z]{2}$/.test(v.country) && validFactDate(v.validFrom) && validTime(v.confirmedAt))
    && value.spread?.status === 'requires-current-order-quote' && Array.isArray(value.assets) && value.assets.length <= 100
    && new Set(value.assets.map(a => a?.assetId)).size === value.assets.length
    && value.assets.every(a => {
      const h = a?.acquisitionHistory;
      return a && Number.isInteger(a.assetId) && validAssetInvestorFacts(a) && h && h.assetId === a.assetId
        && (a.resolvedTaxContext === undefined || validResolvedTaxContext(a.resolvedTaxContext))
        && h.source === 'recorded-transactions' && ['unknown', 'complete', 'incomplete'].includes(h.coverage)
        && (h.coverageSource === undefined ? h.coverage === a.historyCoverage
          : ['asset', 'depot', 'unconfirmed'].includes(h.coverageSource) && (h.coverageConfirmedAt === null || validTime(h.coverageConfirmedAt))
            && Array.isArray(h.coverageIssues) && h.coverageIssues.length <= 20 && h.coverageIssues.every(issue => typeof issue === 'string' && issue.length <= 500))
        && Number.isInteger(h.transactionCount) && h.transactionCount >= 0
        && [h.firstPurchaseDate, h.lastPurchaseDate].every(d => d === null || validTime(d))
        && typeof h.reconcilesWithHolding === 'boolean' && finite(h.unmatchedSoldQuantity) && h.unmatchedSoldQuantity >= 0
        && Number.isInteger(h.invalidTransactionCount) && h.invalidTransactionCount >= 0
        && h.allocationMethod === 'illustrative-FIFO-not-confirmed-tax-basis'
        && Array.isArray(h.remainingLots) && h.remainingLots.length <= 3000 && h.remainingLots.every(l => l && Number.isInteger(l.transactionId)
          && validTime(l.purchaseDate) && finite(l.quantity) && l.quantity > 0 && finite(l.unitPrice) && l.unitPrice >= 0);
    });
}

function validResolvedTaxContext(v: ResolvedTaxContext): boolean {
  return !!v && ['unknown', 'private-direct-crypto', 'security', 'business'].includes(v.context)
    && ['asset', 'depot-and-product', 'unconfirmed'].includes(v.source)
    && (v.confirmedAt === null || validTime(v.confirmedAt))
    && (v.product === null || (!!v.product && v.product.source === 'trade-republic'
      && ['security', 'direct-crypto'].includes(v.product.kind) && typeof v.product.instrumentId === 'string'
      && v.product.instrumentId.length > 0 && v.product.instrumentId.length <= 100
      && typeof v.product.instrumentType === 'string' && v.product.instrumentType.length <= 40));
}

export const historyCoverageAnalysisInstructions = ' Für die Historienvollständigkeit ist acquisitionHistory.coverage maßgeblich: coverageSource und coverageConfirmedAt zeigen die Bestätigung je Depot oder eine Asset-Ausnahme, coverageIssues konkrete verbleibende Lücken. historyCoverage im Asset enthält nur die gespeicherte Einzelangabe und kann vom aufgelösten Status abweichen. Depotbestätigungen werden bei neuen Depotzuordnungen oder Mengenabweichungen nicht ungeprüft übernommen. Historienvollständigkeit ist optional für eine normale Portfolioanalyse. Eine unbestätigte Historie allein verlangt weder die Aktion Prüfen noch wiederholte Einzelbestätigungen je Asset. Markt-, Risiko-, Diversifikations- und Zielbewertung anhand der vorhandenen Daten durchführen; nur davon abhängige steuerliche Aussagen einschränken und die konkret fehlenden Angaben benennen. Überträge und mehrere Verwahrorte benötigen eine gesonderte Prüfung der Anschaffungsdaten; keine exakte Steuerfreiheit oder Steuerersparnis aus einer Depotbestätigung ableiten.';

export const investorFactsAnalysisInstructions = ' investorContext enthält dauerhaft gespeicherte Angaben mit Herkunft und Bestätigungszeit sowie aus erfassten Transaktionen abgeleitete Anschaffungsdaten. Nutze bestätigte Verwahranbieter, Steuerwohnsitze mit Gültigkeitsbeginn, Historienvollständigkeit, steuerlichen Kontext, Sonderaktivitäten und Zielgewichte. Bekannte Angaben niemals pauschal als unbekannt ausgeben; nenne nur konkrete verbleibende Lücken. custody.source default ist eine unbestätigte Voreinstellung, user-confirmed eine Nutzerangabe. Bekannter Anbieter bedeutet keine Kenntnis seiner internen Wallet-Architektur. Steuerwohnsitze gelten ab validFrom; frühere oder andere Zeiträume nicht unterstellen. Anschaffungsdaten sind bekannte Transaktionsdaten, auch wenn die Vollständigkeit noch unbestätigt ist. remainingLots sind eine illustrative FIFO-Zuordnung, keine bestätigte steuerliche Kostenbasis: bei unvollständiger Historie, Mengenabweichungen, Überträgen, mehreren Verwahrorten, Sonderaktivitäten oder ungeklärter rechtlicher Methode keine exakte Steuer oder Steuerfreiheit behaupten. resolvedTaxContext.context ist massgeblich, falls vorhanden; taxContext ist nur die gespeicherte Asset-Ausnahme. resolvedTaxContext.source asset bedeutet Nutzerangabe, depot-and-product eine Ableitung aus bestaetigter Vermoegenszuordnung je Depot und eindeutigen Broker-Produktdaten (bei Betriebsvermoegen genuegt die Depotangabe). product enthaelt Broker-Herkunft und Instrumentidentitaet. Asset-Name oder Kategorie allein beweisen keine direkte Kryptoverwahrung. Ungeklaerte Produktarten nicht als direkte Kryptowerte behandeln. Die Einordnung ist keine steuerrechtliche Bestaetigung. Geltende Behandlung anhand aktueller Primärquellen des bekannten Steuerlands und dieser Fakten prüfen; keine persönlichen Steuersätze, Verlusttöpfe oder Steuerersparnisse erfinden. targetWeight bezieht sich auf das bekannte Gesamtvermögen einschließlich Cash; bestätigte Zielquote und Bandbreite gegenüber einer generischen Konzentrationsregel priorisieren, Überschreitungen beziffern und begründen. Fehlendes externes Vermögen oder unvollständige Bewertung als konkrete Einschränkung nennen. Spread bleibt je Order aktuell zu prüfen; gespeicherter Anbieter, Kurs und Fremdkostenpauschale ersetzen kein aktuelles handelbares Geld-/Brief-Angebot. Bei anderem Anbieter dessen bekannte orderFeeEUR nutzen oder Orderkosten als ungeklärt kennzeichnen; nicht automatisch Trade-Republic-Kosten unterstellen.';
