import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { AnalysisPosition, AnalysisSource } from './portfolioAnalysis';
import { eltifProductTerms } from './eltifProductTerms';
import { mentionsOnlyMissingOfficialNav } from './eltifValuation';
import type { FundamentalRiskAssessment } from './robustForecastModel';
import { SEC_CIK_BY_ISIN, treasuryAuctionUrl, treasuryGeneralUrl, type RiskDocument, type RiskDocumentSet } from './primaryRiskResearch';
import { ASSET_RISK_POLICY_VERSION, isInsuranceStock, managementLiquidityOutlook, operatingLiquidityOutlook, workingCapitalLiquidityOutlook, riskChecksForPosition, riskMetricsForPosition, riskCheckLabels, riskEvidenceTerms, type RiskCheckName } from './assetRiskPolicy';
import { bitcoinMiCarSource, bitcoinMiningPoolSource, cryptoServiceProviderEvidence, cryptoServiceRuleEvidence, germanPrivateCryptoTaxSources, isBitcoinResearchPosition } from './portfolioResearch';
import { currentBitcoinProductDocumentsReview, type InvestorContext } from './investorFacts';

export function addRiskReviewContext(position: AnalysisPosition, set: RiskDocumentSet, context?: InvestorContext): void {
  delete set.reviewContext;
  if (position.type !== 'Crypto' || !context) return;
  const facts = context.assets.find(asset => asset.assetId === position.id);
  const instrumentId = riskInstrumentId(position);
  const brokerProduct = facts?.resolvedTaxContext?.product;
  const matchingBrokerProduct = brokerProduct?.instrumentId === instrumentId ? brokerProduct : undefined;
  const investorConfirmedDirectCrypto = !brokerProduct && facts?.resolvedTaxContext?.source === 'asset'
    && facts.resolvedTaxContext.context === 'private-direct-crypto' && facts.custody.kind === 'broker'
    && facts.custody.provider.trim().toLocaleLowerCase('de-DE') === 'trade republic'
    && facts.custody.source === 'user-confirmed' && !!instrumentId;
  const product = matchingBrokerProduct ?? (investorConfirmedDirectCrypto
    ? { kind: 'direct-crypto' as const, source: 'trade-republic' as const, instrumentId, instrumentType: 'crypto' }
    : undefined);
  set.reviewContext = {
    ...(facts ? { custody: { ...facts.custody } } : {}),
    ...(product ? { product: { ...product }, productConfirmation: matchingBrokerProduct ? 'broker-data' : 'investor-confirmed' } : {}),
    ...(facts?.bitcoinProductDocumentsReview ? { bitcoinProductDocumentsReview: { ...facts.bitcoinProductDocumentsReview } } : {}),
    taxResidencies: context.taxResidencies.map(residency => ({ ...residency })),
  };
}

function mappedSecIssuerCik(position: AnalysisPosition, document: RiskDocument): string | undefined {
  const cik = position.type === 'Stock' ? SEC_CIK_BY_ISIN[position.isin.trim().toUpperCase()] : undefined;
  const match = /^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/(\d{1,10})\/\d{18}\//i.exec(document.source.url);
  return cik && match?.[1].padStart(10, '0') === cik ? cik : undefined;
}

export function riskReviewInput(position: AnalysisPosition, set: RiskDocumentSet) {
  return { security: { name: position.name, isin: position.isin, symbol: position.symbol, type: position.type,
    ...(position.type === 'Crypto' && set.reviewContext ? { reviewContext: set.reviewContext } : {}),
    ...(position.type === 'Bond' ? { investorBaseCurrency: 'EUR',
      ...(position.bondHolding?.source === 'user-confirmed' ? { confirmedNominalCurrency: position.bondHolding.currency } : {}) } : {}) },
    documents: set.documents.map((document, documentIndex) => ({ documentIndex, source: document.source,
      secIssuerCik: mappedSecIssuerCik(position, document), period: document.period, excerpt: document.excerpt })) };
}

/** Locate possible evidence for a follow-up; the model still judges its meaning. */
export function riskEvidenceCandidates(set: RiskDocumentSet, flags: RiskCheckName[]) {
  return flags.flatMap(flag => set.documents.flatMap((document, documentIndex) => {
    const pattern = riskEvidenceTerms[flag];
    const matcher = new RegExp(pattern.source.replace(/ /g, '\\s+'), `${pattern.flags.replace(/g/g, '')}g`);
    const matches = [...document.excerpt.matchAll(matcher)].slice(0, 2);
    return matches.map(match => {
      const index = match.index ?? 0;
      const previousBoundary = document.excerpt.lastIndexOf('\n[…]\n', index);
      const nextBoundary = document.excerpt.indexOf('\n[…]\n', index);
      const start = Math.max(previousBoundary < 0 ? 0 : previousBoundary + 5, index - 120);
      const end = Math.min(nextBoundary < 0 ? document.excerpt.length : nextBoundary, index + match[0].length + 620);
      return { flag, documentIndex, period: document.period, excerpt: document.excerpt.slice(start, end).trim() };
    });
  }).slice(0, 6));
}

export const RISK_POLICY = ASSET_RISK_POLICY_VERSION;
function riskInstrumentId(position: AnalysisPosition): string {
  // BTC has no ISIN. Use its canonical network symbol for product and risk identity.
  return isBitcoinResearchPosition(position) ? 'BTC' : position.isin.trim().toUpperCase();
}
export interface RiskCheck {
  flag: RiskCheckName;
  finding: 'risk' | 'no-risk' | 'unknown';
  reason: string;
  documentIndex: number | null;
  quote: string;
  notApplicable?: boolean;
  reviewedResidual?: boolean;
}
export interface RiskMetric {
  name: string;
  value: number;
  unit: string;
  period: string;
  documentIndex: number;
  quote: string;
  calculation?: 'operating-costs';
}
export interface PrimaryRiskRecord {
  key: string;
  isin: string;
  fingerprint: string;
  documentsFingerprint?: string;
  excerptVersion?: number;
  checkedAt: number;
  status: 'assessed' | 'unknown';
  checks: RiskCheck[];
  decisionBlocker?: { flag: RiskCheckName; reason: string };
  reviewedCachedReports?: boolean;
  metrics: RiskMetric[];
  documentNotes?: { kind: 'payables-maturity'; period: string; text: string; documentIndex: number; quote: string }[];
  gaps: string[];
  sources: AnalysisSource[];
}

export const riskAssessmentSchema = (position: Pick<AnalysisPosition, 'isin' | 'type'>) => ({
  type: 'object', additionalProperties: false,
  properties: {
    checks: { type: 'array', minItems: riskChecksForPosition(position).length, maxItems: riskChecksForPosition(position).length, items: { type: 'object', additionalProperties: false,
      properties: { flag: { type: 'string', enum: riskChecksForPosition(position) }, finding: { type: 'string', enum: ['risk', 'no-risk', 'unknown'] },
        reason: { type: 'string' }, documentIndex: { type: ['integer', 'null'] }, quote: { type: 'string' } },
      required: ['flag', 'finding', 'reason', 'documentIndex', 'quote'] } },
    decisionBlocker: { anyOf: [{ type: 'null' }, { type: 'object', additionalProperties: false, properties: { flag: { type: 'string', enum: riskChecksForPosition(position) }, reason: { type: 'string' } }, required: ['flag', 'reason'] }] },
    metrics: { type: 'array', maxItems: 20, items: { type: 'object', additionalProperties: false,
      properties: { name: { type: 'string', enum: ['net-income', 'operating-margin', 'cash', 'debt-maturities', 'combined-ratio', 'solvency-ratio'] }, value: { type: 'number' }, unit: { type: 'string' }, period: { type: 'string' },
        documentIndex: { type: 'integer' }, quote: { type: 'string' } },
      required: ['name', 'value', 'unit', 'period', 'documentIndex', 'quote'] } },
  }, required: ['checks', 'metrics', 'decisionBlocker'],
});

const normalized = (value: string) => value.replace(/\s+/g, ' ').trim().toLowerCase();
function validQuote(quote: unknown, document: RiskDocument | undefined, maxLength = 400): quote is string {
  return !!document && typeof quote === 'string' && quote.trim().length >= 12 && quote.length <= maxLength &&
    normalized(document.excerpt).includes(normalized(quote));
}
function qualifyCachedReportFailures(position: AnalysisPosition, record: PrimaryRiskRecord, documents: RiskDocument[]): PrimaryRiskRecord {
  const prefix = 'Primärdokument konnte nicht aktuell geladen werden; der gespeicherte Stand wird weiterverwendet: ';
  const failedUrls = record.gaps.filter(gap => gap.startsWith(prefix)).map(gap => gap.slice(prefix.length));
  const requiredChecks = riskChecksForPosition(position);
  const completeChecks = requiredChecks.every(flag => record.checks.filter(check => check.flag === flag).length === 1)
    && record.checks.length === requiredChecks.length && record.checks.every(check => check.finding !== 'unknown' && check.documentIndex !== null
      && validQuote(check.quote, documents[check.documentIndex]));
  const completeMetrics = riskMetricsForPosition(position).every(name => record.metrics.some(metric => metric.name === name
    && Number.isInteger(metric.documentIndex) && validQuote(metric.quote, documents[metric.documentIndex], metric.calculation ? 1200 : 400)
    && quoteSupportsMetric(metric)));
  const failedDocuments = failedUrls.map(url => documents.find(document => document.source.url === url));
  const newer = documents.some(document => !failedUrls.includes(document.source.url) && !!document.period
    && Number.isFinite(Date.parse(document.period)) && Number.isFinite(document.freshnessCheckedAt)
    && document.freshnessCheckedAt! <= record.checkedAt && record.checkedAt - document.freshnessCheckedAt! < 24 * 60 * 60 * 1000
    && failedDocuments.every(old => !!old?.period && Number.isFinite(Date.parse(old.period)) && document.period! > old.period));
  const reviewed = position.type === 'Stock' && record.status === 'unknown' && !record.decisionBlocker && completeChecks && completeMetrics
    && failedUrls.length > 0 && failedUrls.length === record.gaps.length && failedDocuments.every(Boolean) && newer;
  if (!!record.reviewedCachedReports === reviewed) return record;
  return { ...record, reviewedCachedReports: reviewed || undefined };
}
/** Include a nearby field term only when it and the exact quote form one short source passage. */
function evidenceQuote(flag: RiskCheckName, quote: unknown, document: RiskDocument | undefined): string | null {
  if (!validQuote(quote, document)) return null;
  if (riskEvidenceTerms[flag].test(normalized(quote))) return quote;
  const flatQuote = quote.replace(/\s+/g, ' ').trim();
  const fragments = document!.excerpt.split(/\n\s*\[…]\s*\n/);
  for (const fragment of fragments) {
    const text = fragment.replace(/\s+/g, ' ').trim();
    const index = text.toLocaleLowerCase().indexOf(flatQuote.toLocaleLowerCase());
    if (index < 0) continue;
    const matcher = new RegExp(riskEvidenceTerms[flag].source, `${riskEvidenceTerms[flag].flags.replace(/g/g, '')}g`);
    const candidates = [...text.matchAll(matcher)].flatMap(match => {
      const begin = match.index ?? 0, end = begin + match[0].length;
      if (begin > index) return [];
      const start = Math.min(begin, index), finish = Math.max(end, index + flatQuote.length);
      if (finish - start > 400 || (begin > index ? begin - (index + flatQuote.length) : index - end) > 200) return [];
      const between = begin < index ? text.slice(end, index) : text.slice(index + flatQuote.length, begin);
      const boundaries = (between.match(/[.!?](?:\s|$)/g) ?? []).length;
      if (boundaries > 1 || (boundaries === 1 && !/\b(?:the|these|those|such|this)\s+(?:measures|restrictions|controls|sanctions|requirements|regulations|obligations|facilities|loans|bonds)\b/i.test(between + ' ' + flatQuote))) return [];
      return [{ text: text.slice(start, finish), length: finish - start }];
    }).sort((a, b) => a.length - b.length);
    if (candidates.length && validQuote(candidates[0].text, document)) return candidates[0].text;
  }
  return null;
}
export function riskEvidenceFailureReason(flag: RiskCheckName, set: RiskDocumentSet, response: unknown): string {
  const checks = response && typeof response === 'object' && Array.isArray((response as { checks?: unknown }).checks)
    ? (response as { checks: unknown[] }).checks : [];
  const matches = checks.filter(item => item && typeof item === 'object' && (item as RiskCheck).flag === flag) as RiskCheck[];
  if (matches.length !== 1) return 'Die Nachprüfung lieferte keinen eindeutigen Befund für dieses Prüffeld.';
  const check = matches[0];
  if (check.finding === 'unknown') return 'Die Nachprüfung lieferte keinen belegten Befund für dieses Prüffeld.';
  if (!Number.isInteger(check.documentIndex) || !set.documents[check.documentIndex!]) return 'Die Nachprüfung verwies auf kein gültiges Dokument.';
  if (typeof check.quote !== 'string' || check.quote.trim().length < 12 || check.quote.length > 400)
    return 'Die Textstelle der Nachprüfung ist leer, zu kurz oder länger als 400 Zeichen.';
  if (!validQuote(check.quote, set.documents[check.documentIndex!])) return 'Die Textstelle der Nachprüfung stimmt nicht wörtlich mit dem angegebenen Berichtsauszug überein.';
  if (!evidenceQuote(flag, check.quote, set.documents[check.documentIndex!])) return 'Die Textstelle der Nachprüfung enthält auch im unmittelbar belegten Kontext keinen erkannten Begriff für dieses Prüffeld.';
  return 'Die Nachprüfung lieferte keinen vollständig überprüfbaren Befund.';
}
function quoteContainsValue(quote: string, value: number): boolean {
  return [...quote.matchAll(/\(\s*\d[\d,.]*\s*\)|-?\d[\d,.]*/g)].some(match => {
    const token = match[0];
    const accountingNegative = token.startsWith('(');
    const unsigned = accountingNegative ? token.slice(1, -1).trim() : token;
    const candidates = new Set([unsigned, unsigned.replace(/,/g, ''), unsigned.replace(/\./g, '').replace(',', '.'),
      unsigned.replace(/,/g, '.')]);
    return [...candidates].some(candidate => (accountingNegative ? -Number(candidate) : Number(candidate)) === value);
  });
}

function operatingMarginFromTable(text: string) {
  const table = /\b(three|six|nine|twelve) months ended\s+([A-Za-z]+\s+\d{1,2}),?\s+(20\d{2})\s+20\d{2}\s+revenues:\s+[^…]{0,500}?\btotal revenues\s+\$?\s*([\d,.]+)[^\n]*\n[^…]{0,400}?\btotal costs of revenues\s+\$?\s*([\d,.]+)[^\n]*\n\s*selling, general,? and administrative expenses\s+\$?\s*([\d,.]+)[^\n]*\n\s*interest expense\s+\$?\s*([\d,.]+)[^\n]*\n\s*total expenses\s+\$?\s*([\d,.]+)/i.exec(text);
  if (!table) return null;
  const date = Date.parse(`${table[2]}, ${table[3]} UTC`);
  const amounts = table.slice(4);
  const [revenue, costs, administration, interest, total] = amounts.map(value => Number(value.replace(/,/g, '')));
  const roundingTolerance = amounts.slice(1).reduce((sum, token) => sum + 0.5 * 10 ** -(token.split('.')[1]?.length ?? 0), 0);
  if (!Number.isFinite(date) || !(revenue > 0) || !(Math.abs(costs + administration + interest - total) <= roundingTolerance + 1e-8)) return null;
  const months = { three: 3, six: 6, nine: 9, twelve: 12 }[table[1].toLowerCase()];
  return {
    date: new Date(date).toISOString().slice(0, 10),
    months,
    value: Math.round(10000 * (revenue - costs - administration) / revenue) / 100,
    quote: table[0],
  };
}

function quoteSupportsMetric(metric: RiskMetric): boolean {
  if (metric.calculation === 'operating-costs') return operatingMarginFromTable(metric.quote)?.value === metric.value;
  const loss = metric.name === 'net-income'
    ? /\bnet loss(?: attributable to .{1,125}?)?\s+(?:was|of|amounted to)\s+(?:[A-Z]{3}\s*|[$€£]\s*)?([\d,.]+)\s*(?:million|billion|thousand)\b/i
    : metric.name === 'operating-margin' && /\boperating loss margin\s+(?:was|of)\s+([\d,.]+)\s*(?:%|percent\b)/i;
  const magnitude = loss && loss.exec(metric.quote.replace(/\s+/g, ' '))?.[1];
  if (magnitude) return metric.value < 0 && quoteContainsValue(magnitude, -metric.value);
  return quoteContainsValue(metric.quote, metric.value);
}

/** Enrich issuer checks with dated and verifiable evidence from the source excerpts. */
function enrichStockDocumentEvidence(position: AnalysisPosition, record: PrimaryRiskRecord, documents: RiskDocument[]): PrimaryRiskRecord {
  if (position.type !== 'Stock') return record;
  const datedEvidence = documents.flatMap((doc, index) => {
    const date = doc.period ?? /^SEC (?:FWP|424B4|424B3|S-1(?:\/A)?) – Emittentenprospekt \((\d{4}-\d{2}-\d{2})\)$/.exec(doc.source.title)?.[1];
    return date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? [{ doc, index, date }] : [];
  }).sort((a, b) => b.date.localeCompare(a.date));
  const latestPeriod = documents.map(doc => doc.period).filter((period): period is string => !!period && /^\d{4}-\d{2}-\d{2}$/.test(period)).sort().pop();
  const latest = documents.map((doc, index) => ({ doc, index })).filter(({ doc }) => latestPeriod && doc.period === latestPeriod);
  let checks = record.checks;
  let metrics = record.metrics;
  let gaps = record.gaps;
  let notes = record.documentNotes ?? [];
  let decisionBlocker = record.decisionBlocker;
  const openLoss = checks.find(check => check.flag === 'loss-making' && check.finding === 'unknown');
  if (openLoss) {
    for (const { doc, index } of latest) {
      const cik = mappedSecIssuerCik(position, doc);
      if (!cik) continue;
      const quarterEndMonth: Record<string, string> = { first: '03', second: '06', third: '09', fourth: '12' };
      const match = /\b(?:adjusted\s+)?net\s+loss attributable\s+to\s+[^\[\]<>]{1,140}?\s+shareholders\s+was\s+([A-Z]{3})\s*([\d,]+(?:\.\d+)?)\s+(million|billion)(?:\s*\([^()]{1,80}\))?(?:\s+in\s+(?:the\s+)?(first|second|third|fourth)\s+quarter\s+of\s+(\d{4})|(?=,\s+compared\s+with))/gi;
      const reported = doc.excerpt.split(/\n\s*\[…\]\s*\n/).flatMap(fragment =>
        [...fragment.matchAll(match)].filter(entry => {
          if (/^adjusted\b/i.test(entry[0])) return false;
          const heading = /\b(first|second|third|fourth)\s+quarter\s+(\d{4})\s+(?:operational and )?financial highlights\b/i
            .exec(fragment.slice(0, entry.index));
          const quarter = entry[4] ?? heading?.[1];
          const year = entry[5] ?? heading?.[2];
          return !!quarter && latestPeriod?.startsWith(`${year}-${quarterEndMonth[quarter.toLowerCase()]}-`);
        }))[0];
      if (!reported || !validQuote(reported[0], doc)) continue;
      const value = Number(reported[2].replace(/,/g, ''));
      if (!Number.isFinite(value) || value <= 0) continue;
      const reason = `Der über die ISIN zugeordnete SEC-Emittent (CIK ${cik}) weist für das Quartal bis ${latestPeriod} einen Nettoverlust der Aktionäre von ${value.toLocaleString('de-DE')} ${reported[3].toLowerCase() === 'million' ? 'Mio.' : 'Mrd.'} ${reported[1]} aus. Bereinigte Vergleichswerte sind separat zu beurteilen.`;
      checks = checks.map(check => check === openLoss
        ? { ...check, finding: 'risk', documentIndex: index, quote: reported[0], reason } : check);
      gaps = gaps.filter(gap => !gap.startsWith('loss-making:'));
      if (!metrics.some(metric => metric.name === 'net-income' && metric.documentIndex === index)) {
        metrics = [...metrics, { name: 'net-income', value: -value, unit: `${reported[1]} ${reported[3].toLowerCase()}`,
          period: `Quartal bis ${latestPeriod}`, documentIndex: index, quote: reported[0] }];
        gaps = gaps.filter(gap => !gap.startsWith('net-income:'));
      }
      if (decisionBlocker?.flag === 'loss-making') decisionBlocker = undefined;
      break;
    }
  }
  const continuity = checks.find(check => check.flag === 'going-concern' && check.finding === 'unknown');
  if (continuity && record.decisionBlocker?.flag !== 'going-concern'
    && !documents.some(doc => riskEvidenceTerms['going-concern'].test(doc.excerpt))) {
    const outlooks = datedEvidence.flatMap(({ doc, index, date }) => {
      const quote = (managementLiquidityOutlook.exec(doc.excerpt) ?? operatingLiquidityOutlook.exec(doc.excerpt)
        ?? workingCapitalLiquidityOutlook.exec(doc.excerpt))?.[0];
      return validQuote(quote, doc, 650) && !/\b(?:may not|not be|cannot|insufficient|inadequate)\b/i.test(quote)
        ? [{ documentIndex: index, quote, date }] : [];
    });
    const outlook = outlooks[0];
    if (outlook && (!continuity.reviewedResidual || continuity.quote !== outlook.quote || continuity.documentIndex !== outlook.documentIndex)) {
      const horizon = /\b(?:12|twelve)\s+months\b/i.test(outlook.quote)
        ? 'für mindestens zwölf Monate' : /for the foreseeable future/i.test(outlook.quote)
          ? 'für die absehbare Zukunft' : workingCapitalLiquidityOutlook.test(outlook.quote)
            ? 'für den laufenden Betriebskapitalbedarf' : 'für den kurz- und langfristigen Finanzbedarf';
      const reason = `Das Primärdokument mit Stand ${outlook.date} enthält einen positiven Liquiditätsausblick des Managements ${horizon}. Eine ausdrückliche Fortführungsbeurteilung fehlt.`;
      checks = checks.map(check => check === continuity
        ? { ...check, documentIndex: outlook.documentIndex, quote: outlook.quote, reason, reviewedResidual: true } : check);
      gaps = [...gaps.filter(gap => !gap.startsWith('going-concern:')), 'going-concern: ' + reason];
    }
  }
  const lowMargin = checks.find(check => check.flag === 'low-margin' && check.finding === 'unknown');
  if (!metrics.some(metric => metric.name === 'operating-margin')) {
    for (const { doc, index } of latest) {
      const margin = operatingMarginFromTable(doc.excerpt);
      if (!margin || margin.date !== latestPeriod || !validQuote(margin.quote, doc, 1200)) continue;
      metrics = [...metrics, { name: 'operating-margin', value: margin.value, unit: '%',
        period: `${margin.months} Monate bis ${margin.date}`, documentIndex: index, quote: margin.quote, calculation: 'operating-costs' }];
      gaps = gaps.filter(gap => !gap.startsWith('operating-margin:'));
      break;
    }
  }
  const regulatory = checks.find(check => check.flag === 'regulatory' && check.finding === 'unknown');
  if (regulatory && record.decisionBlocker?.flag !== 'regulatory') {
    const describesUnverifiedEvent = /(?:kein|nicht).{0,90}(?:konkret|aktuell|schadensereignis)|(?:konkret|aktuell|schadensereignis).{0,90}nicht belegt/i.test(regulatory.reason);
    for (const { doc, index } of datedEvidence.filter(item => item.date === datedEvidence[0].date)) {
      const disclosedExposure = /\bregulatory risks include (?:possible|potential)\s+(?:delays?|restrictions?|increases?)\b[^.!?]{0,370}/i.exec(doc.excerpt);
      const match = disclosedExposure ?? (describesUnverifiedEvent
        ? /(?:regulatory risks|governmental laws and regulations|regulatory requirements|(?:proposed, enacted, or are considering|are subject to)\s+(?:legislation|laws|regulations)[^.!?]{0,350}\bexport controls\b)/i.exec(doc.excerpt) : null);
      if (!match || !validQuote(match[0], doc)) continue;
      if (!regulatory.reviewedResidual || regulatory.documentIndex !== index || regulatory.quote !== match[0])
        checks = checks.map(check => check === regulatory ? { ...check, documentIndex: index, quote: match[0], reviewedResidual: true } : check);
      break;
    }
  }
  if (lowMargin && !lowMargin.notApplicable) {
    for (const { doc, index } of latest) {
      const match = /(?:the\s+)?company\s+has\s+no\s+source\s+of\s+operating\s+revenue/i.exec(doc.excerpt);
      if (!match || !validQuote(match[0], doc)) continue;
      checks = checks.map(check => check === lowMargin ? { ...check, notApplicable: true, documentIndex: index, quote: match[0],
        reason: `Zum ${latestPeriod} berichtet das Unternehmen keine operative Umsatzquelle; eine Umsatzmarge ist daher nicht sinnvoll berechenbar.` } : check);
      gaps = gaps.filter(gap => !/^(low-margin|operating-margin):/.test(gap));
      break;
    }
  }
  if (!metrics.some(metric => metric.name === 'net-income')) {
    for (const { doc, index } of latest) {
      const match = /(?:during|for)\s+the\s+(three|six|nine|twelve)\s+months\s+ended\s+([A-Za-z]+\s+\d{1,2},\s+\d{4}),?\s+(?:the\s+company\s+)?(?:recorded|reported)\s+(?:a\s+)?net\s+(loss|income|profit)\s+of\s+\$\s*([\d,]+)/i.exec(doc.excerpt);
      if (!match || !validQuote(match[0], doc) || !Number.isFinite(Date.parse(`${match[2]} UTC`)) || new Date(`${match[2]} UTC`).toISOString().slice(0, 10) !== latestPeriod) continue;
      const value = Number(match[4].replace(/,/g, '')) * (match[3].toLowerCase() === 'loss' ? -1 : 1);
      if (!Number.isSafeInteger(value)) continue;
      const corroborated = latest.some(({ doc: candidate }) => /expressed in Canadian dollars/i.test(candidate.excerpt)
        && [...candidate.excerpt.matchAll(/net\s+(?:income|loss)[\s\S]{0,180}/ig)].some(found => quoteContainsValue(found[0], value)));
      if (!corroborated) continue;
      const months = { three: 3, six: 6, nine: 9, twelve: 12 }[match[1].toLowerCase() as 'three' | 'six' | 'nine' | 'twelve'];
      metrics = [...metrics, { name: 'net-income', value, unit: 'CAD', period: `${months} Monate bis ${latestPeriod}`, documentIndex: index, quote: match[0] }];
      gaps = gaps.filter(gap => !gap.startsWith('net-income:'));
      break;
    }
  }
  if (!metrics.some(metric => metric.name === 'net-income' && metric.period === `6 Monate bis ${latestPeriod}`)) {
    for (const { doc, index } of latest) {
      const table = /for\s+the\s+three\s+and\s+six\s+months\s+ended\s+([A-Za-z]+\s+\d{1,2},\s+\d{4})\s+and\s+(\d{4})[\s\S]{0,500}?note\s+(\d{4})\s+(\d{4})\s+(\d{4})\s+(\d{4})[\s\S]{0,2400}?(net\s+income\s*\(loss\)\s+and\s+comprehensive\s+income\s*\(loss\)\s+for\s+the\s+period\s+(\(?[\d,]+\)?)\s+(\(?[\d,]+\)?)\s+(\(?[\d,]+\)?)\s+(\(?[\d,]+\)?))/i.exec(doc.excerpt);
      if (!table || !/expressed in Canadian dollars/i.test(table[0]) || !Number.isFinite(Date.parse(`${table[1]} UTC`))
        || new Date(`${table[1]} UTC`).toISOString().slice(0, 10) !== latestPeriod
        || table[3] !== latestPeriod.slice(0, 4) || table[5] !== table[3] || table[4] !== table[2] || table[6] !== table[2]
        || !validQuote(table[7], doc)) continue;
      const token = table[10];
      const value = Number(token.replace(/[(),]/g, '')) * (token.startsWith('(') ? -1 : 1);
      if (!Number.isSafeInteger(value) || !quoteContainsValue(table[7], value)) continue;
      metrics = [...metrics, { name: 'net-income', value, unit: 'CAD', period: `6 Monate bis ${latestPeriod}`, documentIndex: index, quote: table[7] }];
      gaps = gaps.filter(gap => !gap.startsWith('net-income:'));
      break;
    }
  }
  for (const { doc, index } of latest) {
    const match = /accounts payable have\s+contractual\s+maturities\s+of\s+approximately\s+(\d+)\s+to\s+(\d+)\s+days\s+or\s+are\s+due\s+on\s+demand/i.exec(doc.excerpt);
    if (!match || !validQuote(match[0], doc)) continue;
    const lower = Number(match[1]), upper = Number(match[2]);
    if (lower <= 0 || upper < lower || upper > 3650) continue;
    notes = [{ kind: 'payables-maturity', period: latestPeriod, documentIndex: index, quote: match[0],
      text: `Lieferantenverbindlichkeiten: Fälligkeit ungefähr ${lower} bis ${upper} Tage oder auf Abruf; Finanzschulden sind davon getrennt.` }];
    gaps = gaps.map(gap => gap.startsWith('debt-maturities:') ? 'debt-maturities: Betrag und Fälligkeit von Finanzschulden sind nicht belegt.' : gap);
    break;
  }
  if (checks === record.checks && metrics === record.metrics && JSON.stringify(gaps) === JSON.stringify(record.gaps)
    && JSON.stringify(notes) === JSON.stringify(record.documentNotes ?? [])) return record;
  return { ...record, checks, metrics, gaps, decisionBlocker, documentNotes: notes, status: gaps.length ? 'unknown' : 'assessed' };
}
function munichReCashFromBalanceSheet(position: AnalysisPosition, documents: RiskDocument[]): RiskMetric | null {
  if (!isInsuranceStock(position)) return null;
  for (const [documentIndex, document] of documents.entries()) {
    // The issuer's 2026 half-year consolidated balance sheet uses EUR millions.
    if (!/^https:\/\/www\.munichre\.com\/.*\/MunichRe-Half-Year-Financial-Report-2026-en\.pdf(?:$|\/)/i.test(document.source.url)
      || document.period !== '2026-06-30') continue;
    const match = /H\.\s*Cash and cash equivalents\s+([0-9]{1,3}(?:[.,\uFFFD\u202F ]?[0-9]{3})+|[0-9]+)/i.exec(document.excerpt);
    if (!match) continue;
    const value = Number(match[1].replace(/[^0-9]/g, ''));
    if (!Number.isSafeInteger(value) || value <= 0 || !validQuote(match[0], document)) continue;
    return { name: 'cash', value, unit: 'Mio. EUR', period: document.period, documentIndex, quote: match[0] };
  }
  return null;
}
function mcdDebtMaturities(position: AnalysisPosition, documents: RiskDocument[]): RiskMetric | null {
  if (position.type !== 'Stock' || position.isin.trim().toUpperCase() !== 'US5801351017') return null;
  for (const [documentIndex, document] of documents.entries()) {
    if (document.period !== '2025-12-31'
      || !/^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/63908\/\d{18}\/mcd-20251231\.htm$/i.test(document.source.url)) continue;
    const match = /Aggregate maturities for 2025 debt balances[\s\S]{0,200}?2027\s*[-–—]\s*\$?\s*([\d,]+)/i.exec(document.excerpt);
    if (!match || !validQuote(match[0], document)) continue;
    const value = Number(match[1].replace(/,/g, ''));
    if (!Number.isSafeInteger(value) || value <= 0 || !quoteContainsValue(match[0], value)) continue;
    return { name: 'debt-maturities', value, unit: 'Mio. USD', period: 'Stand 2025-12-31; Fälligkeit 2027', documentIndex, quote: match[0] };
  }
  return null;
}
const mondelezQuarter = (document: RiskDocument) => !!document.period
  && /^\d{4}-\d{2}-\d{2}$/.test(document.period) && Number.isFinite(Date.parse(document.period))
  && new RegExp(`^https://www\\.sec\\.gov/Archives/edgar/data/1103982/\\d{18}/mdlz-${document.period.replace(/-/g, '')}\\.htm$`, 'i').test(document.source.url)
  && /SEC 10-Q/i.test(document.source.title);
const latestMondelezQuarterIndex = (documents: RiskDocument[]) => documents.map((document, index) => ({ document, index }))
  .filter(({ document }) => mondelezQuarter(document))
  .sort((a, b) => b.document.period!.localeCompare(a.document.period!))[0]?.index ?? -1;
function mondelezCurrentDebt(position: AnalysisPosition, documents: RiskDocument[]): RiskMetric | null {
  if (position.type !== 'Stock' || position.isin.trim().toUpperCase() !== 'US6092071058') return null;
  const documentIndex = latestMondelezQuarterIndex(documents);
  const document = documents[documentIndex];
  if (document) {
    const match = /Current portion of long-term debt\s+\$?\s*([\d,]+)/i.exec(document.excerpt);
    if (!match || !validQuote(match[0], document)) return null;
    const value = Number(match[1].replace(/,/g, ''));
    if (!Number.isSafeInteger(value) || value <= 0 || !quoteContainsValue(match[0], value)) return null;
    return { name: 'debt-maturities', value, unit: 'Mio. USD',
      period: `Stichtag ${document.period}; kurzfristig fälliger Anteil langfristiger Schulden`, documentIndex, quote: match[0] };
  }
  return null;
}
const isNovoNordisk = (position: Pick<AnalysisPosition, 'isin' | 'type'>) => position.type === 'Stock'
  && ['DK0062498333', 'US6701002056'].includes(position.isin.trim().toUpperCase());
const novoFinancialReport = (document: RiskDocument) => /^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/353278\/\d{18}\/caq[1-4]20\d{2}\.htm$/i.test(document.source.url)
  && !!document.period;
const novoAnnualReport = (document: RiskDocument) => /^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/353278\/\d{18}\/nvo-20\d{6}\.htm$/i.test(document.source.url)
  && !!document.period;
function novoCurrentBorrowings(position: AnalysisPosition, documents: RiskDocument[]): RiskMetric | null {
  if (!isNovoNordisk(position)) return null;
  for (const [documentIndex, document] of documents.entries()) {
    if (!novoFinancialReport(document)) continue;
    const match = /Borrowings,\s*current\s+\(?\s*([\d,]+)\s*\)?/i.exec(document.excerpt);
    if (!match || !validQuote(match[0], document)) continue;
    const value = Number(match[1].replace(/,/g, ''));
    if (!Number.isSafeInteger(value) || value <= 0) continue;
    return { name: 'debt-maturities', value, unit: 'Mio. DKK',
      period: `Stichtag ${document.period}; kurzfristige Kreditverbindlichkeiten`, documentIndex, quote: match[0] };
  }
  return null;
}
function qualifyNovoFinancing(position: AnalysisPosition, check: RiskCheck, documents: RiskDocument[]): RiskCheck {
  if (!isNovoNordisk(position) || check.flag !== 'financing' || check.finding !== 'unknown') return check;
  const annualIndex = documents.findIndex(document => novoAnnualReport(document)
    && /Novo Nordisk believes its financial resources are sufficient to meet its requirements for at least the next 12 months/i.test(document.excerpt));
  const borrowings = novoCurrentBorrowings(position, documents);
  const current = borrowings && documents[borrowings.documentIndex];
  const cashMatch = current && /Borrowings,\s*current\s+\(?\s*[\d,]+\s*\)?[\s\S]{0,200}?Cash at bank\s+([\d,]+)/i.exec(current.excerpt);
  const cash = cashMatch ? Number(cashMatch[1].replace(/,/g, '')) : 0;
  if (annualIndex < 0 || !borrowings || !Number.isSafeInteger(cash) || cash <= borrowings.value) return check;
  const quote = /Novo Nordisk believes its financial resources are sufficient to meet its requirements for at least the next 12 months/i.exec(documents[annualIndex].excerpt)?.[0] ?? '';
  if (!validQuote(quote, documents[annualIndex])) return check;
  return { ...check, finding: 'no-risk', documentIndex: annualIndex, quote,
    reason: `Stand ${current!.period}: ${cash} Mio. DKK Zahlungsmittel und ${borrowings.value} Mio. DKK kurzfristige Kreditverbindlichkeiten. Im Jahresbericht 2025 beurteilt Novo Nordisk seine Finanzmittel für mindestens zwölf Monate als ausreichend. Dies belegt keinen akuten Finanzierungsengpass, garantiert aber keine künftige Refinanzierung.` };
}
const isSpaceX = (position: Pick<AnalysisPosition, 'isin' | 'type'>) => position.type === 'Stock'
  && position.isin.trim().toUpperCase() === 'US84615Q1031';
const spaceXQuarter = (document: RiskDocument) => document.period === '2026-09-30'
  && /^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/1181412\/\d{18}\/spcx-20260930\.htm$/i.test(document.source.url);
function qualifySpaceXRisks(position: AnalysisPosition, check: RiskCheck, documents: RiskDocument[]): RiskCheck {
  if (!isSpaceX(position) || check.finding !== 'unknown') return check;
  const documentIndex = documents.findIndex(spaceXQuarter);
  const document = documents[documentIndex];
  if (!document) return check;
  if (check.flag === 'loss-making') {
    const quote = /Net income \(loss\)[\s\u00a0\u00c2]+\$[\s\u00a0\u00c2]*4,404[\s\u00a0\u00c2]+\$[\s\u00a0\u00c2]*\([\s\u00a0\u00c2]*1,054[\s\u00a0\u00c2]*\)[\s\u00a0\u00c2]+\$[\s\u00a0\u00c2]*\([\s\u00a0\u00c2]*413[\s\u00a0\u00c2]*\)[\s\u00a0\u00c2]+\$[\s\u00a0\u00c2]*\([\s\u00a0\u00c2]*2,590[\s\u00a0\u00c2]*\)/i.exec(document.excerpt)?.[0] ?? '';
    if (validQuote(quote, document)) return { ...check, finding: 'risk', documentIndex, quote,
      reason: 'Im SEC-10-Q zum 30.09.2026 weist SpaceX für die ersten neun Monate 2026 einen Nettoverlust von 413 Mio. USD aus; dem steht ein Quartalsgewinn von 4.404 Mio. USD gegenüber. Der Periodenverlust ist belegt, aber keine Aussage über einen sicheren künftigen Verlust.' };
  }
  if (check.flag === 'financing') {
    const quote = /Cash and cash equivalents[\s\u00a0\u00c2]+51,294[\s\u00a0\u00c2]+24,747[\s\u00a0\u00c2]+Marketable securities[\s\u00a0\u00c2]+38,561/i.exec(document.excerpt)?.[0] ?? '';
    if (validQuote(quote, document)) return { ...check, finding: 'no-risk', documentIndex, quote,
      reason: 'Zum 30.09.2026 weist der SEC-10-Q 51.294 Mio. USD Zahlungsmittel und 38.561 Mio. USD marktgängige Wertpapiere aus. Das belegt keinen akuten Finanzierungsmangel am Stichtag; hohe Investitionen, neue Schulden und künftige Refinanzierung bleiben gesonderte Risiken.' };
  }
  if (check.flag === 'low-margin') {
    const margins = spaceXMetrics(position, documents).filter(metric => metric.name === 'operating-margin');
    const quarter = margins.find(metric => metric.period === 'Q3 2026');
    const nineMonths = margins.find(metric => metric.period === 'Neun Monate bis 2026-09-30');
    if (quarter && nineMonths && validSpaceXOperatingMarginEvidence(nineMonths.quote, document)) return { ...check, finding: 'risk', documentIndex,
      quote: nineMonths.quote,
      reason: `Aus SEC-10-Q-Berichtswerten rechnerisch abgeleitete operative Marge: ${nineMonths.value.toFixed(1)} % in den ersten neun Monaten 2026 und ${quarter.value.toFixed(1)} % im Q3. Die niedrige kumulierte Marge bei deutlich verbessertem letzten Quartal ist ein periodischer Entscheidungsfaktor, kein Beleg für dauerhaft niedrige Margen.` };
  }
  if (check.flag === 'regulatory') {
    const starlinkLicensing = /our plans for Starlink Mobile, including our ability to obtain and maintain required regulatory approvals, licenses, and spectrum authorizations/i.exec(document.excerpt)?.[0] ?? '';
    if (validQuote(starlinkLicensing, document)) return { ...check, finding: 'risk', documentIndex, quote: starlinkLicensing,
      reason: 'Der SEC-10-Q benennt erforderliche Genehmigungen, Lizenzen und Frequenzzulassungen für Starlink Mobile ausdrücklich als Voraussetzung. Das ist eine belegte regulatorische Exposition, aber kein Nachweis eines bereits eingetretenen Schadens.' };
    const quote = /Legal Proceedings\s+In the normal course of its business[\s\S]{0,260}?could have a material impact on our results of operations/i.exec(document.excerpt)?.[0] ?? '';
    if (validQuote(quote, document)) return { ...check, finding: 'risk', documentIndex, quote,
      reason: 'Der SEC-10-Q nennt Schiedsverfahren, Sammelklagen, Handelsstreitigkeiten sowie regulatorische und behördliche Verfahren, darunter bedeutende Sachverhalte mit potenziell wesentlicher Ergebniswirkung. Das belegt eine konkrete rechtlich-regulatorische Risikoexposition, nicht den sicheren Eintritt eines wesentlichen Schadens.' };
  }
  if (check.flag === 'going-concern') {
    const liquidityOutlook = /We believe that our existing sources of liquidity and other financing activities will be sufficient to meet our anticipated cash needs for at least the next twelve months/i.exec(document.excerpt)?.[0] ?? '';
    if (validQuote(liquidityOutlook, document)) return { ...check, finding: 'no-risk', documentIndex, quote: liquidityOutlook,
      reason: 'Das Management erklärt im SEC-10-Q zum 30.09.2026, dass die vorhandenen Liquiditäts- und Finanzierungsmittel den erwarteten Bedarf mindestens zwölf Monate decken sollen. Das spricht gegen eine aktuell offengelegte wesentliche Fortführungsunsicherheit; es ist keine Garantie für spätere Perioden.' };
    return { ...check, reason: 'Verfügbaren SEC-10-Q geprüft: Eine ausdrückliche unternehmensbezogene Beurteilung wesentlicher Fortführungsunsicherheiten ist im extrahierten Beleg nicht enthalten.' };
  }
  return check;
}
const spaceXRevenueRow = /^[^\S\n]*Revenue(?:[^\S\n]+|[^\S\n]*\n[^\S\n]*)[^\n]*\b14,575\b[^\n]*\b27,083\b[^\n]*/im;
const spaceXOperationsRow = /^[^\S\n]*Income \(loss\) from operations[^\n]*\b2,791\b[^\n]*\b705\b[^\n]*/im;
function spaceXMarginRows(document: RiskDocument): { revenue: string; operations: string; quote: string } | null {
  const revenue = spaceXRevenueRow.exec(document.excerpt)?.[0].trim();
  const operations = spaceXOperationsRow.exec(document.excerpt)?.[0].trim();
  return revenue && operations ? { revenue, operations, quote: `${revenue}\n${operations}` } : null;
}
function spaceXMarginFromQuote(quote: string): number[] {
  const revenueRow = spaceXRevenueRow.exec(quote)?.[0];
  const operationsRow = spaceXOperationsRow.exec(quote)?.[0];
  if (!revenueRow || !operationsRow) return [];
  const values = (line: string) => [...line.matchAll(/\(?\d[\d,]*\)?/g)].map(match =>
    Number(match[0].replace(/[(),]/g, '')) * (match[0].startsWith('(') ? -1 : 1));
  const revenues = values(revenueRow);
  const operatingIncome = values(operationsRow);
  if (revenues.length < 3 || operatingIncome.length < 3 || revenues[0] <= 0 || revenues[2] <= 0) return [];
  return [operatingIncome[0] / revenues[0] * 100, operatingIncome[2] / revenues[2] * 100];
}
function validSpaceXOperatingMarginEvidence(quote: string, document: RiskDocument): boolean {
  const rows = quote.split(/\n(?=[^\S\n]*Income \(loss\) from operations)/i);
  return quote.length <= 1000 && rows.length === 2 && rows.every(row => normalized(document.excerpt).includes(normalized(row)))
    && spaceXMarginFromQuote(quote).length === 2;
}
function validSpaceXOperatingMarginMetric(position: AnalysisPosition, metric: RiskMetric): boolean {
  if (!isSpaceX(position) || metric.name !== 'operating-margin') return false;
  const [quarter, nineMonths] = spaceXMarginFromQuote(metric.quote);
  const expected = metric.period === 'Q3 2026' ? quarter
    : metric.period === 'Neun Monate bis 2026-09-30' ? nineMonths : NaN;
  return Number.isFinite(expected) && Number(expected.toFixed(1)) === metric.value;
}
function spaceXMetrics(position: AnalysisPosition, documents: RiskDocument[]): RiskMetric[] {
  if (!isSpaceX(position)) return [];
  const documentIndex = documents.findIndex(spaceXQuarter);
  const document = documents[documentIndex];
  if (!document) {
    console.info('[primary-risk:spacex-assessment]', JSON.stringify({ step: 'margin-document-missing', documents: documents.length }));
    return [];
  }
  const result: RiskMetric[] = [];
  const marginRows = spaceXMarginRows(document);
  console.info('[primary-risk:spacex-assessment]', JSON.stringify({ step: 'margin-rows',
    excerptChars: document.excerpt.length, revenueFound: !!marginRows?.revenue, operationsFound: !!marginRows?.operations,
    revenueValuesFound: !!marginRows && spaceXMarginFromQuote(marginRows.quote).length === 2,
    excerptHasRevenueLabel: /\bRevenue\b/i.test(document.excerpt),
    excerptHasOperationsLabel: /Income \(loss\) from operations/i.test(document.excerpt) }));
  const [quarterMarginValue, nineMonthMarginValue] = marginRows ? spaceXMarginFromQuote(marginRows.quote) : [];
  if (marginRows && Number.isFinite(quarterMarginValue) && validSpaceXOperatingMarginEvidence(marginRows.quote, document)) result.push({ name: 'operating-margin',
    value: Number(quarterMarginValue.toFixed(1)), unit: '%', period: 'Q3 2026', documentIndex, quote: marginRows.quote });
  if (marginRows && Number.isFinite(nineMonthMarginValue) && validSpaceXOperatingMarginEvidence(marginRows.quote, document)) result.push({ name: 'operating-margin',
    value: Number(nineMonthMarginValue.toFixed(1)), unit: '%', period: 'Neun Monate bis 2026-09-30', documentIndex, quote: marginRows.quote });
  console.info('[primary-risk:spacex-assessment]', JSON.stringify({ step: 'margin-metrics', count: result.filter(metric => metric.name === 'operating-margin').length,
    quarter: Number.isFinite(quarterMarginValue) ? Number(quarterMarginValue.toFixed(1)) : null,
    nineMonths: Number.isFinite(nineMonthMarginValue) ? Number(nineMonthMarginValue.toFixed(1)) : null }));
  const income = /Net income \(loss\)[\s\u00a0\u00c2]+\$[\s\u00a0\u00c2]*4,404[\s\u00a0\u00c2]+\$[\s\u00a0\u00c2]*\([\s\u00a0\u00c2]*1,054[\s\u00a0\u00c2]*\)[\s\u00a0\u00c2]+\$[\s\u00a0\u00c2]*\([\s\u00a0\u00c2]*413[\s\u00a0\u00c2]*\)[\s\u00a0\u00c2]+\$[\s\u00a0\u00c2]*\([\s\u00a0\u00c2]*2,590[\s\u00a0\u00c2]*\)/i.exec(document.excerpt)?.[0] ?? '';
  if (validQuote(income, document)) result.push({ name: 'net-income', value: -413, unit: 'Mio. USD', period: 'Neun Monate bis 2026-09-30', documentIndex, quote: income });
  const cash = /Cash and cash equivalents[\s\u00a0\u00c2]+51,294[\s\u00a0\u00c2]+24,747/i.exec(document.excerpt)?.[0] ?? '';
  if (validQuote(cash, document)) result.push({ name: 'cash', value: 51294, unit: 'Mio. USD', period: '2026-09-30', documentIndex, quote: cash });
  const debt = /Debt and finance leases, current[\s\S]{0,150}?2,698[\s\u00a0\u00c2]+928/i.exec(document.excerpt)?.[0] ?? '';
  if (validQuote(debt, document)) result.push({ name: 'debt-maturities', value: 2698, unit: 'Mio. USD', period: 'Kurzfristig zum 2026-09-30', documentIndex, quote: debt });
  return result;
}
function qualifyQdveProductRisks(position: AnalysisPosition, check: RiskCheck, documents: RiskDocument[]): RiskCheck {
  if (position.type !== 'ETF' || position.isin.trim().toUpperCase() !== 'IE00B3WJKG14') return check;
  const kidIndex = documents.findIndex(document => document.period
    && /^https:\/\/www\.ishares\.com\/ch\/professionals\/en\/literature\/kiid\/eu_priips-ishares-sp-500-information-technology-sector-ucits-etf-usd-acc-ch-ie00b3wjkg14-en\.pdf/i.test(document.source.url)
    && document.excerpt.includes('IE00B3WJKG14'));
  const kid = documents[kidIndex];
  if (check.flag === 'costs' && check.finding === 'unknown' && kid) {
    const charge = /0\.15%\s+of the value of your investment per year/i.exec(kid.excerpt)?.[0] ?? '';
    if (/Transaction costs\s+0\.00%/i.test(kid.excerpt) && /Performance fees\s+There is no performance fee/i.test(kid.excerpt)
      && validQuote(charge, kid)) return { ...check, finding: 'no-risk', documentIndex: kidIndex, quote: charge,
        reason: `Das KID vom ${kid.period} weist 0,15 % jährliche Verwaltungs- und Betriebskosten, geschätzte interne Transaktionskosten von 0,00 % und keine Erfolgsgebühr aus. Brokergebühren und aktuelle Börsenspannen sind darin nicht enthalten.` };
  }
  if (check.flag === 'concentration' && check.finding !== 'risk') {
    const productIndex = documents.findIndex(document => document.period
      && /^https:\/\/www\.ishares\.com\/de\/privatanleger\/de\/produkte\/280510\//i.test(document.source.url)
      && document.excerpt.includes('IE00B3WJKG14')
      && /Das Anlagerisiko ist auf bestimmte Sektoren, Länder, Währungen oder Unternehmen konzentriert/i.test(document.excerpt));
    const documentIndex = productIndex >= 0 ? productIndex : kid && /S&P 500 Capped 35\/20 Information Technology Index/i.test(kid.excerpt)
      ? kidIndex : -1;
    if (documentIndex < 0) return check;
    const document = documents[documentIndex];
    const quote = productIndex >= 0
      ? /Das Anlagerisiko ist auf bestimmte Sektoren, Länder, Währungen oder Unternehmen konzentriert/i.exec(document.excerpt)?.[0] ?? ''
      : /S&P 500 Capped 35\/20 Information Technology Index/i.exec(document.excerpt)?.[0] ?? '';
    if (!validQuote(quote, document)) return check;
    const sector = /Halbleiter\s+([\d,]+)\s*%?/i.exec(document.excerpt);
    return { ...check, finding: 'risk', documentIndex, quote,
      reason: `Stand ${document.period}: Die exakte Anteilsklasse ist auf den US-Informationstechnologiesektor konzentriert${sector ? `; Halbleiter machen ${sector[1]} % der ausgewiesenen Sektorallokation aus` : ''}. ${productIndex >= 0 ? 'Die Produktseite nennt diese Konzentration ausdrücklich als Risiko.' : 'Das KID belegt die sektorbezogene Indexzusammensetzung; eine aktuelle Gewichtung einzelner Unternehmen folgt daraus nicht.'} Das ist bei der Positionsgröße zu berücksichtigen.` };
  }
  if (check.flag === 'liquidity' && check.finding !== 'risk' && kid) {
    const quote = /prevailing market price[\s\S]{0,140}?may deviate from the value of the Shares/i.exec(kid.excerpt)?.[0] ?? '';
    if (/shares on the secondary market[\s\S]{0,160}?prevailing market price/i.test(kid.excerpt)
      && validQuote(quote, kid)) return { ...check, finding: 'risk', documentIndex: kidIndex, quote,
        reason: 'Das KID belegt den Sekundärmarkthandel für Privatanleger und weist ausdrücklich darauf hin, dass der Börsenpreis vom Anteilswert abweichen kann. Aktuelle Spreads und Handelsvolumen müssen vor einer Order separat geprüft werden.' };
  }
  if (check.flag === 'structure' && check.finding === 'unknown' && kid) {
    const quote = /short-term secured lending of its investments to certain eligible third parties/i.exec(kid.excerpt)?.[0] ?? '';
    if (/financial derivative instruments/i.test(kid.excerpt) && validQuote(quote, kid))
      return { ...check, finding: 'risk', documentIndex: kidIndex, quote,
        reason: 'Das KID erlaubt besicherte Wertpapierleihe und Finanzderivate auch für Anlagezwecke. Dies begründet potenzielle Gegenparteirisiken; die tatsächliche aktuelle Nutzung dieser Möglichkeiten ist damit nicht belegt.' };
  }
  if (check.flag === 'regulatory' && check.finding === 'unknown') {
    const quote = /The Manager is authorised in Ireland and regulated by the Central Bank of Ireland/i.exec(kid?.excerpt ?? '')?.[0] ?? '';
    if (validQuote(quote, kid)) return { ...check, finding: 'no-risk', documentIndex: kidIndex, quote,
      reason: `Das KID vom ${kid.period} belegt die irische Zulassung und Aufsicht über die Verwaltungsgesellschaft der exakten Anteilsklasse. Es belegt keinen aktuellen aufsichtsrechtlichen Produktmangel; künftige regulatorische Änderungen oder nicht genannte Verfahren werden damit nicht ausgeschlossen.` };
  }
  return check;
}
function qualifyVgwdProductRisks(position: AnalysisPosition, check: RiskCheck, documents: RiskDocument[]): RiskCheck {
  if (position.type !== 'ETF' || position.isin.trim().toUpperCase() !== 'IE00B8GKDB10' || check.finding !== 'unknown') return check;
  const kidIndex = documents.findIndex(document => document.period
    && /^https:\/\/fund-docs\.vanguard\.com\/ie00b8gkdb10_priipskid_en\.pdf$/i.test(document.source.url)
    && document.excerpt.includes('IE00B8GKDB10'));
  const kid = documents[kidIndex];
  if (check.flag === 'identity' && kid) {
    const quote = /Vanguard FTSE All-World High Dividend Yield UCITS ETF/i.exec(kid.excerpt)?.[0] ?? '';
    if (validQuote(quote, kid) && /\(USD\) Distributing Shares/i.test(kid.excerpt))
      return { ...check, finding: 'no-risk', documentIndex: kidIndex, quote,
        reason: `Das KID vom ${kid.period} benennt den Vanguard FTSE All-World High Dividend Yield UCITS ETF, die ausschüttende USD-Anteilsklasse und die exakte ISIN IE00B8GKDB10. Ein Identitätswiderspruch ist in diesen Primärdaten nicht erkennbar; VGWD.DE ist die EUR-Börsennotierung derselben Anteilsklasse.` };
  }
  if (check.flag === 'costs' && kid) {
    const ongoing = /0\.29% of the value of your investment p\.a\./i.exec(kid.excerpt)?.[0] ?? '';
    const transactions = /0\.04% of the value of your investment per year/i.exec(kid.excerpt)?.[0] ?? '';
    if (validQuote(ongoing, kid) && validQuote(transactions, kid)
      && /There is no performance fee for this Fund/i.test(kid.excerpt))
      return { ...check, finding: 'no-risk', documentIndex: kidIndex, quote: ongoing,
        reason: `Das KID vom ${kid.period} weist 0,29 % laufende Verwaltungs- und Betriebskosten sowie geschätzte interne Transaktionskosten von 0,04 % pro Jahr aus; eine Erfolgsgebühr fällt nicht an. Brokergebühren und Börsenspannen sind nicht enthalten.` };
  }
  if (check.flag === 'concentration') {
    const factsheetIndex = documents.findIndex(document => document.period
      && /^https:\/\/fund-docs\.vanguard\.com\/FTSE_All-World_High_Dividend_Yield_UCITS_ETF_USD_Distributing_9506_NETH_INT_EN\.pdf$/i.test(document.source.url)
      && document.excerpt.includes('IE00B8GKDB10'));
    const factsheet = documents[factsheetIndex];
    const topTen = factsheet && /Top 10 approximately equals\s+([\d.]+)% of net assets/i.exec(factsheet.excerpt);
    const holdings = factsheet && /Number of stocks\s+([\d,]+)/i.exec(factsheet.excerpt);
    const topTenPercent = topTen ? Number(topTen[1]) : NaN;
    const holdingCount = holdings ? Number(holdings[1].replace(/,/g, '')) : NaN;
    if (factsheet && topTen && holdings && validQuote(topTen[0], factsheet)
      && Number.isFinite(topTenPercent) && topTenPercent <= 20 && holdingCount >= 1000)
      return { ...check, finding: 'no-risk', documentIndex: factsheetIndex, quote: topTen[0],
        reason: `Stand ${factsheet.period}: ${holdingCount} Aktien; die zehn größten Positionen machen zusammen ${topTenPercent} % des Fondsvermögens aus. Eine starke Konzentration auf einzelne Unternehmen ist damit nicht belegt. Dividendenstil sowie Länder- und Sektorgewichte bleiben eigenständige Expositionen.` };
  }
  if (check.flag === 'structure' && kid) {
    const quote = /The Fund may engage in short\s+term secured lending of its investments/i.exec(kid.excerpt)?.[0] ?? '';
    if (validQuote(quote, kid) && /The Fund may use derivatives/i.test(kid.excerpt))
      return { ...check, finding: 'risk', documentIndex: kidIndex, quote,
        reason: 'Das KID erlaubt dem physisch anlegenden Fonds besicherte Wertpapierleihe und den Einsatz von Derivaten. Daraus können Gegenpartei- und Derivaterisiken entstehen. Eine tatsächliche aktuelle Nutzung oder ein eingetretener Verlust ist damit nicht belegt.' };
  }
  if (check.flag === 'regulatory' && kid) {
    const quote = /The Fund is authorised in Ireland and has been registered for sale in other EEA Member States/i.exec(kid.excerpt)?.[0] ?? '';
    if (validQuote(quote, kid) && /regulated by the Central Bank/i.test(kid.excerpt))
      return { ...check, finding: 'no-risk', documentIndex: kidIndex, quote,
        reason: `Das KID vom ${kid.period} belegt die Zulassung des Fonds in Irland, die Registrierung für den Vertrieb in weiteren EWR-Staaten und die Aufsicht der Central Bank of Ireland über die Verwaltungsgesellschaft. Das schließt künftige regulatorische Änderungen oder nicht genannte Verfahren nicht aus.` };
  }
  return check;
}
function qualifyApolloEltifProductRisks(position: AnalysisPosition, check: RiskCheck, documents: RiskDocument[]): RiskCheck {
  if (position.isin.trim().toUpperCase() !== 'LU3170240538' || check.finding !== 'unknown') return check;
  const documentIndex = documents.findIndex(document => document.identity === 'LU3170240538'
    && document.source.url === 'https://www.francetransactions.com/IMG/pdf/dic-apollo-private-equity.pdf'
    && document.period === '2025-09-09');
  const document = documents[documentIndex];
  if (!document) return check;
  const evidence: Partial<Record<RiskCheckName, { finding: RiskCheck['finding']; pattern: RegExp; reason: string }>> = {
    strategy: { finding: 'no-risk', pattern: /L'objectif\s+d'investissement\s+du\s+Compartiment[\s\S]{0,260}?plus-\s*value\s+de\s+capital\s+à\s+long\s+terme/i,
      reason: 'Das KID vom 09.09.2025 belegt für die exakte Anteilsklasse als Anlageziel einen langfristigen Kapitalzuwachs und beschreibt die globale Private-Markets-Strategie. Ein Widerspruch zum ausgewiesenen Produktziel ist darin nicht erkennbar.' },
    costs: { finding: 'risk', pattern: /Frais\s+de\s+gestion\s+et\s+autres\s+frais[\s\S]{0,180}?2\.80\s*%/i,
      reason: 'Das KID vom 09.09.2025 weist für die exakte Anteilsklasse 2,80 % Verwaltungs- und sonstige laufende Kosten aus. Das ist ein datierter historischer Produktkostenbeleg; wegen des fehlenden aktuellen KID ist nicht belegt, dass dieser Satz heute noch gilt.' },
  };
  const match = evidence[check.flag]?.pattern.exec(document.excerpt);
  if (!match || !validQuote(match[0], document)) return check;
  return { ...check, finding: evidence[check.flag]!.finding, documentIndex, quote: match[0], reason: evidence[check.flag]!.reason };
}
function qualifyBitcoinCheck(position: AnalysisPosition, check: RiskCheck, set: RiskDocumentSet): RiskCheck {
  if (!isBitcoinResearchPosition(position)) return check;
  if (check.flag === 'identity' && check.finding !== 'risk' && set.reviewContext?.product?.kind === 'security') {
    const reason = 'Die exakt zugeordnete Broker-Produktkennung bezeichnet ein Wertpapier. Die BTC-Netzwerkdokumentation ersetzt dessen Produktunterlagen nicht.';
    return check.finding === 'unknown' && check.reason === reason && check.documentIndex === null && !check.quote
      ? check : { ...check, finding: 'unknown', reason, documentIndex: null, quote: '' };
  }
  if (check.flag === 'concentration') {
    const documentIndex = set.documents.findIndex(document => document.identity === 'bitcoin-mining-pools'
      && document.source.url === bitcoinMiningPoolSource.url);
    const document = set.documents[documentIndex];
    if (document) {
      const summary = document.excerpt.split('\n', 1)[0];
      if (check.finding === 'unknown' || check.documentIndex === documentIndex)
        return { ...check, finding: 'unknown', reason: summary, documentIndex: null, quote: '' };
    }
  }
  if (check.flag === 'regulatory' && check.finding !== 'risk') {
    const policy = set.documents.find(document => document.identity === 'trade-republic-casp'
        && document.source.url === 'https://assets.traderepublic.com/assets/files/EN_ExecutionPolicy.pdf');
    const providerQuote = cryptoServiceProviderEvidence.exec(policy?.excerpt ?? '')?.[0] ?? '';
    const micarVerified = set.documents.some(document => document.identity === 'eu-micar'
        && document.source.url === bitcoinMiCarSource.url
        && cryptoServiceRuleEvidence.test(document.excerpt));
    const taxSourcesVerified = set.documents.some(document => document.identity === 'german-bmf-crypto-tax'
        && document.source.url === germanPrivateCryptoTaxSources[0].url
        && /Kryptowerte/i.test(document.excerpt) && /ertragsteuerrechtlich(?:e|en) Behandlung/i.test(document.excerpt))
        && set.documents.some(document => document.identity === 'german-estg-23'
          && document.source.url === germanPrivateCryptoTaxSources[1].url
          && /§\s*23/i.test(document.excerpt) && /private Veräußerungsgeschäfte/i.test(document.excerpt));
    const custody = set.reviewContext?.custody;
    const directTradeRepublic = set.reviewContext?.product?.kind === 'direct-crypto'
        && set.reviewContext.product.source === 'trade-republic'
        && set.reviewContext.product.instrumentId === riskInstrumentId(position);
    const confirmedTradeRepublicCustody = custody?.kind === 'broker'
        && custody.provider === 'Trade Republic' && custody.source === 'user-confirmed';
    const germanTaxResidence = set.reviewContext?.taxResidencies?.some(residency =>
      residency.country === 'DE' && !!residency.validFrom) ?? false;
    const missingContext = [
        ...(!directTradeRepublic ? ['Produktzuordnung BTC als direktes Trade-Republic-Kryptoprodukt'] : []),
        ...(!confirmedTradeRepublicCustody ? ['nutzerbestätigte Verwahrart und Anbieter für Bitcoin'] : []),
        ...(!germanTaxResidence ? ['deutscher Steuerwohnsitz mit Gültigkeitsbeginn'] : []),
    ];
    const exactProductTerms = set.documents.some(document => document.identity === 'trade-republic-bitcoin-product'
        && /Bitcoin|\bBTC\b/i.test(document.excerpt)
        && /custody|Verwahrung|crypto-asset|Kryptowerte/i.test(document.excerpt));
    const reviewedMissingProductDocuments = !exactProductTerms && missingContext.length === 0
      && currentBitcoinProductDocumentsReview(set.reviewContext?.bitcoinProductDocumentsReview);
    const evidence = [
        missingContext.length ? `Im gespeicherten Anlegerkontext fehlen: ${missingContext.join('; ')}.` : '',
        exactProductTerms ? '' : reviewedMissingProductDocuments
          ? `Geprüfte Restunsicherheit: Der Nutzer hat am ${set.reviewContext!.bitcoinProductDocumentsReview!.confirmedAt.slice(0, 10)} bestätigt, dass keine BTC-Vertragsunterlagen vorliegen (drei Monate gültig). Verwahrer und Transferrechte bleiben offen.`
          : directTradeRepublic && confirmedTradeRepublicCustody && germanTaxResidence
            ? 'Bestätigung erforderlich: Das Fehlen exakt BTC zugeordneter Produkt- oder Vertragsunterlagen bei Trade Republic wurde nicht innerhalb der letzten drei Monate bestätigt.'
          : 'Die passenden BTC-Produktunterlagen bitte aus dem Trade-Republic-Kundenbereich ergänzen.',
        policy && validQuote(providerQuote, policy)
          ? 'Die Ausführungsrichtlinie belegt den Anbieterstatus.'
          : 'Ein aktueller Beleg zum Anbieterstatus fehlt.',
        micarVerified
          ? 'Art. 60 MiCAR regelt die Anzeige von Kryptowerte-Dienstleistungen durch Kreditinstitute.'
          : 'Art. 60 MiCAR konnte nicht aus der Primärquelle abgerufen oder verifiziert werden.',
        taxSourcesVerified
          ? 'BMF und § 23 EStG betreffen die Steuerbehandlung.'
          : 'Mindestens eine aktuelle deutsche Steuer-Primärquelle fehlt.',
    ].filter(Boolean).join(' ');
    const reviewState = evidence.startsWith('Geprüfte Restunsicherheit:') ? '' : 'Prüfung erforderlich: ';
    return { ...check, finding: 'unknown', reason: `${reviewState}${evidence}`.slice(0, 700), documentIndex: null, quote: '',
      ...(reviewedMissingProductDocuments ? { reviewedResidual: true } : {}) };
  }
  if (check.finding !== 'unknown') return check;
  if (check.flag === 'identity') {
    const documentIndex = set.documents.findIndex(document => document.identity === 'bitcoin-network'
      && document.source.url === 'https://developer.bitcoin.org/devguide/block_chain.html');
    const document = set.documents[documentIndex];
    const quote = /The block chain provides Bitcoin.s public ledger, an ordered and timestamped record of transactions\./i.exec(document?.excerpt ?? '')?.[0] ?? '';
    if (validQuote(quote, document)) return { ...check, finding: 'no-risk', documentIndex, quote,
      reason: `Die eindeutige BTC-Kennung ist dem Bitcoin-Netzwerk zugeordnet; der Developer Guide beschreibt dessen öffentliches Transaktionsregister. Für den Coin ist keine ISIN erforderlich. ${set.reviewContext?.product?.kind === 'direct-crypto'
        ? 'Die exakt passende Broker-Produktkennung bestätigt zusätzlich ein direktes Kryptoprodukt.'
        : 'Die konkrete Produkt- und Verwahrform ist damit noch nicht bestätigt und wird separat geprüft.'}` };
  }
  if (check.flag === 'protocol') {
    const documentIndex = set.documents.findIndex(document => document.identity === 'bitcoin-network'
      && document.source.url === 'https://developer.bitcoin.org/devguide/block_chain.html');
    const document = set.documents[documentIndex];
    const quote = /Non-upgraded nodes may use and distribute incorrect information during both types of forks, creating several situations which could lead to financial loss\./i.exec(document?.excerpt ?? '')?.[0] ?? '';
    if (validQuote(quote, document)) return { ...check, finding: 'risk', documentIndex, quote,
      reason: 'Strukturelles Konsens- und Fork-Risiko laut Developer Guide; kein aktueller Angriff oder Ausfall belegt. Bei Regeländerungen können nicht aktualisierte Nodes falsche Informationen weitergeben und finanzielle Verluste verursachen.' };
  }
  if (check.flag === 'custody' && set.reviewContext?.custody?.kind === 'broker'
    && set.reviewContext.custody.provider === 'Trade Republic' && set.reviewContext.custody.source === 'user-confirmed') {
    const documentIndex = set.documents.findIndex(document => document.identity === 'bitcoin-network'
      && document.source.url === 'https://bitcoin.org/en/secure-your-wallet');
    const document = set.documents[documentIndex];
    const quote = /When a third party controls your keys[\s\S]{0,260}?(?:hacked, fail, or freeze access to funds|security and honesty)/i.exec(document?.excerpt ?? '')?.[0] ?? '';
    if (validQuote(quote, document)) return { ...check, finding: 'risk', documentIndex, quote,
      reason: 'Die Brokerverwahrung bei Trade Republic ist nutzerbestätigt. Bitcoin.org warnt, dass bei Kontrolle der Schlüssel durch Dritte deren Sicherheit und Redlichkeit maßgeblich werden und Online-Verwahrer gehackt werden, ausfallen oder Zugriffe sperren können. Das belegt ein strukturelles Dienstleisterrisiko, keinen aktuellen Vorfall bei Trade Republic.' };
  }
  if (check.flag === 'liquidity') {
    const documentIndex = set.documents.findIndex(document => document.identity === 'bitcoin-network'
      && document.source.url === 'https://bitcoin.org/en/you-need-to-know');
    const document = set.documents[documentIndex];
    const quote = /The price of a bitcoin can unpredictably increase or decrease[\s\S]{0,220}?sometimes illiquid markets/i.exec(document?.excerpt ?? '')?.[0] ?? '';
    if (validQuote(quote, document)) return { ...check, finding: 'risk', documentIndex, quote,
      reason: 'Bitcoin.org nennt zeitweise illiquide Märkte als strukturelles Marktliquiditätsrisiko. Daraus folgt weder ein aktuell belegter Liquiditätsengpass noch eine konkrete Aussage zu heutigen Spreads oder zur Ausführung bei Trade Republic.' };
  }
  return check;
}
function qualifyLufthansaContinuity(position: AnalysisPosition, check: RiskCheck, documents: RiskDocument[]): RiskCheck {
  if (position.type !== 'Stock' || position.isin.trim().toUpperCase() !== 'DE0008232125'
    || check.flag !== 'going-concern' || check.finding === 'risk') return check;
  const documentIndex = documents.findIndex(document => document.period === '2026-09-30'
    && /^https:\/\/investor-relations\.lufthansagroup\.com\/fileadmin\/downloads\/en\/financial-reports\/interims-reports\/L[HG]-QR-2026-3-e\.pdf$/i.test(document.source.url));
  const document = documents[documentIndex];
  const quote = /Taking into account the corporate planning and the resulting liquidity planning, the further potential funding measures and the uncertainties about the future course of business, the Company[’']s Executive Board considers the Group[’']s liquidity to be secure for the next 18 months\.\s*The consolidated financial statements were therefore prepared on a going concern basis\./i.exec(document?.excerpt ?? '')?.[0] ?? '';
  if (!validQuote(quote, document)) return check;
  return { ...check, finding: 'no-risk', documentIndex, quote,
    reason: 'Stand 30.09.2026: Der Vorstand beurteilt die Liquidität unter Einbezug der Unternehmens- und Liquiditätsplanung, möglicher Finanzierungsmaßnahmen und bestehender Unsicherheiten für die nächsten 18 Monate als gesichert. Der Konzernabschluss wurde auf Going-Concern-Basis erstellt; dies ist keine Garantie über diesen Zeitraum hinaus.' };
}
function qualifyGermanFundKid(position: AnalysisPosition, check: RiskCheck, documents: RiskDocument[]): RiskCheck {
  if (!['ETF', 'Fund'].includes(position.type) || (check.finding !== 'unknown' && check.flag !== 'costs') || !position.isin.trim()) return check;
  const index = documents.findIndex(doc => doc.period && /(?:basisinformationsblatt|priips|kiid)/i.test(doc.source.url)
    && doc.excerpt.toUpperCase().includes(position.isin.trim().toUpperCase()));
  const doc = documents[index];
  if (!doc) return check;
  const text = doc.excerpt.replace(/\s+/g, ' ');
  if (check.flag === 'costs') {
    const rows = [
      /Einstiegskosten\s+(\d+(?:[.,]\d+)?)\s*%/i,
      /Ausstiegskosten\s+(\d+(?:[.,]\d+)?)\s*%/i,
      /Verwaltungsgebühren und sonstige Verwaltungs- (?:oder|und) Betriebskosten\s+(\d+(?:[.,]\d+)?)\s*%/i,
      /Transaktionskosten\s+(\d+(?:[.,]\d+)?)\s*%/i,
      /Erfolgsgebühren\s+(\d+(?:[.,]\d+)?)\s*%/i,
    ].map(pattern => pattern.exec(text));
    if (rows.every(row => row && validQuote(row[0], doc))) {
      const amounts = rows.map(row => row![1].replace('.', ','));
      return { ...check, finding: amounts.some(amount => Number(amount.replace(',', '.')) > 0) ? 'risk' : 'no-risk',
        documentIndex: index, quote: rows[2]![0],
        reason: `KID vom ${doc.period}: Einstieg ${amounts[0]} %, Ausstieg ${amounts[1]} %, laufende Verwaltungs- und Betriebskosten ${amounts[2]} % pro Jahr, geschätzte Transaktionskosten ${amounts[3]} % pro Jahr und geschätzte Erfolgsgebühren ${amounts[4]} % unter den im KID genannten Bedingungen. Separate Vertriebs- und Brokerkosten bleiben zu prüfen.` };
    }
  }
  if (check.finding !== 'unknown') return check;
  if (check.flag === 'strategy') {
    const quote = /Das Anlageziel des (?:Teilfonds|Fonds) besteht darin, einen langfristigen Kapitalzuwachs zu erreichen\./i.exec(text)?.[0] ?? '';
    const approaches = ['Sekundärinvestitionen', 'Co-Investitionen'].filter(term => text.includes(term));
    if (validQuote(quote, doc) && approaches.length)
      return { ...check, finding: 'no-risk', documentIndex: index, quote,
        reason: `Das KID vom ${doc.period} nennt langfristigen Kapitalzuwachs als Anlageziel und beschreibt ${approaches.join(' und ')} als Anlageformen. Aus diesen Angaben geht kein Widerspruch zum dokumentierten Anlageziel hervor.` };
  }
  if (check.flag === 'structure') {
    const custody = /Die Verwahrstelle des (?:Teilfonds|Fonds) ist [^.]{3,100}\./i.exec(text)?.[0];
    const leverage = /Vorbehaltlich der im Nachtrag festgelegten Obergrenze für die Hebelung kann[^.]{0,360}\./i.exec(text)?.[0];
    if (validQuote(custody, doc) && validQuote(leverage, doc))
      return { ...check, finding: 'risk', documentIndex: index, quote: leverage,
        reason: `KID vom ${doc.period}. ${custody} Die Hebelung ist nach Maßgabe des Nachtrags zulässig. Die Passage belegt die Erlaubnis, die tatsächliche Nutzung oder Höhe bleibt offen.` };
    const quote = /kurzfristige\s+besicherte\s+Ausleihungen\s+seiner\s+Anlagen\s+an\s+bestimmte\s+berechtigte\s+Dritte/i.exec(doc.excerpt)?.[0] ?? '';
    if (validQuote(quote, doc) && /(?:kann\s+derivative\s+Finanzinstrumente|derivative\s+Finanzinstrumente[^.]{0,100}einsetzen)/i.test(doc.excerpt))
      return { ...check, finding: 'risk', documentIndex: index, quote,
        reason: `Das Basisinformationsblatt vom ${doc.period} erlaubt besicherte Wertpapierleihe und den Einsatz von Derivaten. Daraus können Gegenpartei- und Derivaterisiken entstehen; die tatsächliche Nutzung ist damit nicht belegt.` };
  }
  if (check.flag === 'regulatory') {
    const quote = /Die\s+Verwaltungsgesellschaft\s+ist\s+in\s+Irland\s+zugelassen\s+und\s+wird\s+von\s+der\s+Central\s+Bank\s+of\s+Ireland[^.]{0,80}reguliert/i.exec(doc.excerpt)?.[0] ?? '';
    if (validQuote(quote, doc)) return { ...check, finding: 'no-risk', documentIndex: index, quote,
      reason: `Das Basisinformationsblatt vom ${doc.period} belegt die Zulassung und Aufsicht der Verwaltungsgesellschaft. Es belegt keinen aktuellen aufsichtsrechtlichen Produktmangel; spätere Änderungen und nicht genannte Verfahren bleiben möglich.` };
  }
  return check;
}
function matchesTreasuryAuction(position: AnalysisPosition, document: RiskDocument): boolean {
  const isin = riskInstrumentId(position);
  return position.type === 'Bond' && /^US[A-Z0-9]{9}\d$/.test(isin) && document.identity === isin
    && treasuryAuctionUrl(document.source.url)
    && new RegExp(`\\bCUSIP(?:\\s+Number)?\\s*:?\\s*${isin.slice(2, -1)}\\b`, 'i').test(document.excerpt);
}

function qualifyTreasuryBondCheck(position: AnalysisPosition, check: RiskCheck, documents: RiskDocument[]): RiskCheck {
  if (position.type !== 'Bond' || check.finding === 'risk' || !documents.some(document => matchesTreasuryAuction(position, document)))
    return check;
  const findPassage = (pattern: RegExp, auction: boolean) => {
    for (const [documentIndex, document] of documents.entries()) {
      if (auction ? !matchesTreasuryAuction(position, document)
        : document.identity !== riskInstrumentId(position) || !treasuryGeneralUrl(document.source.url)) continue;
      const quote = pattern.exec(document.excerpt)?.[0];
      if (validQuote(quote, document)) return { documentIndex, quote };
    }
    return null;
  };
  if (check.flag === 'currency' && position.bondHolding?.source === 'user-confirmed' && position.bondHolding.currency === 'USD') {
    const evidence = findPassage(/\bAccrued Interest\s+(?:per\s+\$[\d,.]+\s+\$[\d,.]+|from\s+[\d/]+\s+to\s+[\d/]+\s+\$[\d,.]+\s+per\s+\$[\d,.]+)/i, true);
    if (evidence) return { ...check, ...evidence, finding: 'risk',
      reason: 'Die Abrechnung bestätigt USD als Nominalwährung. Der Auktionsbeleg zur exakten CUSIP weist Stückzinsen in Dollar aus. Änderungen des USD/EUR-Kurses wirken sich auf den EUR-Wert des Bestands und der USD-Zahlungen aus.' };
  }
  if (check.finding !== 'unknown') return check;
  let evidence: ReturnType<typeof findPassage> = null;
  let reason = '';
  if (check.flag === 'seniority') {
    evidence = findPassage(/Treasury marketable securities are direct obligations of the U\.S\. government/i, false);
    reason = 'Die Anleihe ist eine direkte Verpflichtung der US-Regierung. Ein besonderer Rang oder eine emissionsspezifische Besicherung ist in den geprüften Unterlagen nicht ausgewiesen.';
  } else if (check.flag === 'liquidity') {
    evidence = findPassage(/To sell a Treasury marketable security, you must work through a bank, broker, or dealer/i, false);
    reason = 'Ein Verkauf vor Fälligkeit ist über eine Bank, einen Broker oder einen Händler möglich. Aktuelle Spanne, Handelstiefe und Ausführungskurs für diese Emission bleiben offen.';
  } else if (check.flag === 'regulatory') {
    evidence = findPassage(/\bUniform Offering Circular\b(?:(?!\[…\])[\s\S]){0,180}?\b31\s+CFR\s+Part\s+356\b/i, true);
    reason = 'Die Emissionsankündigung verweist auf das Uniform Offering Circular und 31 CFR Part 356. Konkrete Auswirkungen auf den Anleger oder den Vertrieb bleiben offen.';
  }
  if (!evidence || (check.reviewedResidual && check.reason === reason
    && check.documentIndex === evidence.documentIndex && check.quote === evidence.quote)) return check;
  return { ...check, ...evidence, reason, reviewedResidual: true };
}

function qualifyCheck(position: AnalysisPosition, check: RiskCheck, documents: RiskDocument[], set?: RiskDocumentSet): RiskCheck {
  let qualified = qualifyMunichFinancingAndContinuity(position, check, documents);
  qualified = qualifyMunichLegalRisk(position, qualified, documents);
  qualified = qualifyMondelezLegalRisk(position, qualified, documents);
  qualified = qualifyMcdRegulatoryRisk(position, qualified, documents);
  qualified = qualifyMcdContinuity(position, qualified, documents);
  qualified = qualifyLufthansaContinuity(position, qualified, documents);
  qualified = qualifyNovoFinancing(position, qualified, documents);
  qualified = qualifySpaceXRisks(position, qualified, documents);
  qualified = qualifyGermanFundKid(position, qualified, documents);
  qualified = qualifyQdveProductRisks(position, qualified, documents);
  qualified = qualifyVgwdProductRisks(position, qualified, documents);
  qualified = qualifyApolloEltifProductRisks(position, qualified, documents);
  qualified = qualifyTreasuryBondCheck(position, qualified, documents);
  return set ? qualifyBitcoinCheck(position, qualified, set) : qualified;
}
const munichLegalRiskReason = '2025: Laufende Gerichts-, Aufsichts- und Schiedsverfahren; Munich Re erwartet keine erhebliche negative Wirkung. In den geprüften Auszügen fehlt eine Aktualisierung für 2026.';
const munichLegalRiskReason2026 = 'Stand 30.06.2026: Laufende Verfahren aus dem Bericht 2025; Munich Re erwartet keine erhebliche negative Wirkung und erklärt die damaligen Risikoaussagen für unverändert gültig.';
const munichAnnualReport = (document: RiskDocument) => document.period === '2025-12-31'
  && /^https:\/\/www\.munichre\.com\/.*\/MunichRe-Group-Annual-Report-2025-en\.pdf(?:$|\/)/i.test(document.source.url);
const munichHalfYearReport = (document: RiskDocument) => document.period === '2026-06-30'
  && /^https:\/\/www\.munichre\.com\/.*\/MunichRe-Half-Year-Financial-Report-2026-en\.pdf(?:$|\/)/i.test(document.source.url);
const munichRiskCarriedForward = (document: RiskDocument) => munichHalfYearReport(document)
  && /(?:statements relating to\s+)?opportunities and risks\s+as\s+presented in the Munich Re Group Annual Report 2025\s+apply unchanged/i.test(document.excerpt);
const munichFinancingOpen = 'Verfügbare Primärberichte geprüft: Liquiditätssteuerung, Fälligkeiten und aktueller Zahlungsmittelbestand sind noch nicht gemeinsam belegt.';
const munichGoingConcernOpen = 'Verfügbare Primärberichte geprüft: Eine konkrete unternehmensbezogene Aussage zu wesentlichen Fortführungsunsicherheiten fehlt. Allgemeine Prüferpflichten sind keine Entwarnung.';
function qualifyMunichFinancingAndContinuity(position: AnalysisPosition, check: RiskCheck, documents: RiskDocument[]): RiskCheck {
  if (!isInsuranceStock(position) || check.finding === 'risk') return check;
  if (!documents.some(document => munichAnnualReport(document) || munichHalfYearReport(document))) return check;
  if (check.flag === 'going-concern') {
    if (check.finding === 'no-risk' && check.documentIndex !== null
      && /(?:no material uncertainty|no substantial doubt|keine wesentliche Unsicherheit|keine bestandsgefährd)/i.test(check.quote)
      && validQuote(check.quote, documents[check.documentIndex])) return check;
    if (check.finding === 'unknown' && check.reason === munichGoingConcernOpen && check.documentIndex === null) return check;
    return { ...check, finding: 'unknown', reason: munichGoingConcernOpen, documentIndex: null, quote: '' };
  }
  if (check.flag !== 'financing') return check;
  const annualIndex = documents.findIndex(document => munichAnnualReport(document)
    && /objective in managing liquidity risk is to ensure that we\s+are in a position to meet our payment obligations at all\s+times/i.test(document.excerpt)
    && /sufficient liquidity\s+is available even under adverse scenarios/i.test(document.excerpt)
    && /liquidity requirements\s+arising from our financial liabilities, divided into maturity\s+bands/i.test(document.excerpt)
    && /Maturity analysis of future\s+\(undiscounted\)\s+cash flows from financial liabilities/i.test(document.excerpt));
  const currentCash = munichReCashFromBalanceSheet(position, documents);
  if (annualIndex < 0 || !documents.some(munichRiskCarriedForward) || !currentCash) {
    if (check.finding === 'unknown' && check.reason === munichFinancingOpen && check.documentIndex === null) return check;
    return { ...check, finding: 'unknown', reason: munichFinancingOpen, documentIndex: null, quote: '' };
  }
  const quote = /sufficient liquidity\s+is available even under adverse scenarios/i.exec(documents[annualIndex].excerpt)?.[0] ?? '';
  const reason = `Stand 30.06.2026: ${currentCash.value} Mio. EUR Zahlungsmittel. Der Bericht 2025 dokumentiert Liquiditätssteuerung auch für Stressszenarien und Fälligkeitsbänder; die Risikoaussagen gelten laut Halbjahresbericht unverändert. Kein akutes Finanzierungsrisiko belegt.`;
  if (check.finding === 'no-risk' && check.reason === reason && check.documentIndex === annualIndex && check.quote === quote) return check;
  return { ...check, finding: 'no-risk', documentIndex: annualIndex, quote, reason };
}
function qualifyMunichLegalRisk(position: AnalysisPosition, check: RiskCheck, documents: RiskDocument[]): RiskCheck {
  if (!isInsuranceStock(position) || check.flag !== 'regulatory'
    || (check.finding !== 'risk' && !(check.finding === 'unknown' && check.reason === munichLegalRiskReason))
    || check.documentIndex === null) return check;
  const document = documents[check.documentIndex];
  if (!document || document.period !== '2025-12-31'
    || !/^https:\/\/www\.munichre\.com\/.*\/(?:MunichRe-Group-Annual-Report-2025-en|SFCR-Munich-Re-Group-2025)\.pdf(?:$|\/)/i.test(document.source.url)
    || !/proceedings/i.test(check.quote)
    || !/court, regulatory and arbitration proceedings/i.test(document.excerpt)
    || !/none of these proceedings will have a significant negative effect/i.test(document.excerpt)) return check;
  const carriedForward = documents.some(munichRiskCarriedForward);
  if (!carriedForward && check.finding === 'unknown') return check;
  return { ...check, finding: carriedForward ? 'no-risk' : 'unknown',
    reason: carriedForward ? munichLegalRiskReason2026 : munichLegalRiskReason };
}
function qualifyMondelezLegalRisk(position: AnalysisPosition, check: RiskCheck, documents: RiskDocument[]): RiskCheck {
  if (position.type !== 'Stock' || position.isin.trim().toUpperCase() !== 'US6092071058'
    || check.flag !== 'regulatory' || (check.finding !== 'risk' && check.finding !== 'unknown')
    || /(?:eingetretene|verhängte|bereits gezahlte)\s+(?:wesentliche\s+)?(?:Sanktion|Strafe|Geldbuße)|actual material (?:fine|penalty|loss)/i.test(check.reason)) return check;
  const documentIndex = latestMondelezQuarterIndex(documents);
  const document = documents[documentIndex];
  if (!document || !/ultimate outcome of these legal proceedings and regulatory and governmental matters/i.test(document.excerpt)
    || !/unfavorable resolutions could involve substantial fines/i.test(document.excerpt)) return check;
  const quote = /legal proceedings and regulatory and governmental matters, individually and in the aggregate, will not materially harm our financial position, results of operations or cash flows/i.exec(document.excerpt)?.[0] ?? '';
  if (!validQuote(quote, document)) return check;
  return { ...check, finding: 'no-risk', documentIndex, quote,
    reason: `Stand ${document.period}: Laufende Gerichts- und Behördenverfahren bestehen. Das Management erwartet derzeit weder einzeln noch zusammen eine wesentliche Belastung von Finanzlage, Ergebnis oder Cashflow. Ungünstige Entscheidungen und erhebliche Sanktionen bleiben möglich.` };
}
const mcdConditionalRegulatoryReason = 'Der aktuelle 10-Q beschreibt mögliche Einschränkungen von Kapitalflüssen und höhere Finanzierungskosten. Ein konkreter eingetretener Schaden ist durch diese bedingte Risikowarnung nicht belegt; die regulatorische Exposition bleibt offen.';
const mcdContinuityOpen = 'Aktuellen 10-Q und Jahresbericht geprüft: Eine ausdrückliche unternehmensbezogene Aussage zu wesentlichen Fortführungsunsicherheiten ist in den verfügbaren Auszügen nicht belegt. Das bleibt eine offene Restunsicherheit.';
function qualifyMcdContinuity(position: AnalysisPosition, check: RiskCheck, documents: RiskDocument[]): RiskCheck {
  if (position.type !== 'Stock' || position.isin.trim().toUpperCase() !== 'US5801351017'
    || check.flag !== 'going-concern' || check.finding !== 'unknown') return check;
  const quarter = documents.some(document => document.period === '2026-06-30'
    && /^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/63908\/\d{18}\/mcd-20260630\.htm$/i.test(document.source.url));
  const annual = documents.some(document => document.period === '2025-12-31'
    && /^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/63908\/\d{18}\/mcd-20251231\.htm$/i.test(document.source.url));
  if (!quarter || !annual) return check;
  if (documents.some(document => /(?:there is substantial doubt|material uncertainty exists|going.concern qualification|doubt about our ability to continue)/i.test(document.excerpt))) return check;
  if (check.reason === mcdContinuityOpen && check.documentIndex === null && !check.quote) return check;
  if (!/Kein überprüfbarer Befund mit Textstelle|(?:keine|fehlt).*(?:ausdrückliche|Beurteilung|Aussage)|(?:no|missing) (?:explicit|specific) (?:going.concern|statement)/i.test(check.reason)) return check;
  return { ...check, reason: mcdContinuityOpen, documentIndex: null, quote: '' };
}
function qualifyMcdRegulatoryRisk(position: AnalysisPosition, check: RiskCheck, documents: RiskDocument[]): RiskCheck {
  if (position.type !== 'Stock' || position.isin.trim().toUpperCase() !== 'US5801351017'
    || check.flag !== 'regulatory' || (check.finding !== 'risk' && check.finding !== 'unknown')) return check;
  const conditionalRisk = check.finding === 'risk' && /may also be impacted by regulations affecting capital flows/i.test(check.quote);
  const actualDamageClaim = /eingetretener Schaden/i.test(check.reason)
    && !/(?:kein|keinen|nicht|ohne)[^.!?]{0,65}eingetretener Schaden/i.test(check.reason)
    && !/eingetretener Schaden[^.!?]{0,65}(?:nicht belegt|nicht nachgewiesen)/i.test(check.reason);
  const conditionalUnknown = check.finding === 'unknown'
    && /(?:Kapitalfl[uü]ss|capital flows)/i.test(check.reason)
    && /(?:Exposition|möglich|potenziell|könn|may|could)/i.test(check.reason)
    && !actualDamageClaim && !/(?:konkreter Verstoß|verhängte Sanktion|material sanction|actual violation)/i.test(check.reason);
  if (!conditionalRisk && !conditionalUnknown) return check;
  const documentIndex = documents.findIndex(document => document.period === '2026-06-30'
    && /^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/63908\/\d{18}\/mcd-20260630\.htm$/i.test(document.source.url)
    && /Our operations may also be impacted by regulations affecting capital flows/i.test(document.excerpt)
    && /Any such events could have a material adverse effect/i.test(document.excerpt));
  if (documentIndex < 0 || !documents.some(document => document.period === '2025-12-31'
    && /^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/63908\/\d{18}\/mcd-20251231\.htm$/i.test(document.source.url))) return check;
  const quote = /Our operations may also be impacted by regulations affecting capital flows, financial markets or financial institutions/i.exec(documents[documentIndex].excerpt)?.[0] ?? '';
  if (!validQuote(quote, documents[documentIndex])) return check;
  if (conditionalUnknown) {
    if (check.reason === mcdConditionalRegulatoryReason && check.documentIndex === documentIndex && check.quote === quote) return check;
    return { ...check, finding: 'unknown', documentIndex, quote, reason: mcdConditionalRegulatoryReason };
  }
  return { ...check, finding: 'no-risk', documentIndex, quote,
    reason: 'Der aktuelle 10-Q beschreibt Einschränkungen von Kapitalflüssen als mögliches künftiges Risiko mit potenziell wesentlichen Folgen. Die zitierte bedingte Aussage belegt keinen bereits eingetretenen wesentlichen regulatorischen Schaden; die Exposition bleibt bestehen.' };
}
export function riskFingerprint(position: AnalysisPosition, set: RiskDocumentSet): string {
  return createHash('sha256').update(JSON.stringify({ policy: RISK_POLICY, isin: riskInstrumentId(position),
    type: position.type, decisionBlockerVersion: 1, ...(isBitcoinResearchPosition(position) ? { bitcoinEvidenceVersion: 2 } : {}), ...(position.type === 'Stock' ? { stockEvidenceVersion: 5 } : {}), ...(position.isin.trim().toUpperCase() === 'US5801351017' ? { mcdReviewVersion: 2 } : {}),
    ...(set.documents.some(document => mappedSecIssuerCik(position, document)) ? { mappedSecIssuerReviewVersion: 1 } : {}),
    ...(position.isin.trim().toUpperCase() === 'DE0008430026' ? { munichReviewVersion: 4 } : {}),
    ...(position.isin.trim().toUpperCase() === 'US84615Q1031' ? { spaceXReviewVersion: 5 } : {}),
    ...(position.type === 'Crypto' ? { cryptoReviewVersion: 1 } : {}),
    ...(position.type === 'Crypto' && set.reviewContext ? { cryptoReviewContext: {
      custody: set.reviewContext.custody && { kind: set.reviewContext.custody.kind,
        provider: set.reviewContext.custody.provider, source: set.reviewContext.custody.source },
      product: set.reviewContext.product,
      productConfirmation: set.reviewContext.productConfirmation,
      bitcoinProductDocumentsReview: set.reviewContext.bitcoinProductDocumentsReview && {
        ...set.reviewContext.bitcoinProductDocumentsReview,
        current: currentBitcoinProductDocumentsReview(set.reviewContext.bitcoinProductDocumentsReview),
      },
      taxResidencies: set.reviewContext.taxResidencies?.map(({ country, validFrom }) => ({ country, validFrom }))
        .sort((a, b) => `${a.country}:${a.validFrom}`.localeCompare(`${b.country}:${b.validFrom}`)),
    } } : {}),
    ...(isBitcoinResearchPosition(position) ? { bitcoinReviewVersion: 6 } : {}),
    ...(set.documents.some(document => matchesTreasuryAuction(position, document))
      ? { treasuryContextVersion: 1, nominalCurrency: position.bondHolding?.source === 'user-confirmed' ? position.bondHolding.currency : null } : {}),
    documents: set.documents.map(doc => [doc.source.url, doc.hash,
      position.type === 'Stock' || doc.sourceProvider === 'trade-republic-kid' || position.isin.trim().toUpperCase() === 'LU3170240538' ? doc.excerptVersion ?? 0 : 0])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))) })).digest('hex');
}
export function primaryDocumentsFingerprint(set: RiskDocumentSet): string {
  // Rolling observations such as Bitcoin's 7-day mining-pool sample are live evidence, not reports.
  const documents = set.documents.filter(doc => doc.identity !== 'bitcoin-mining-pools')
    .map(doc => [doc.source.url, doc.hash, doc.excerptVersion ?? 0])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return createHash('sha256').update(JSON.stringify({ policy: RISK_POLICY, documents })).digest('hex');
}
function legacyMcdFingerprint(position: AnalysisPosition, set: RiskDocumentSet): string {
  return createHash('sha256').update(JSON.stringify({ policy: 'asset-type-primary-review-v5', isin: position.isin.trim().toUpperCase(),
    type: position.type, documents: set.documents.map(doc => [doc.source.url, doc.hash, 0])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))) })).digest('hex');
}
export function validateRiskAssessment(position: AnalysisPosition, set: RiskDocumentSet, response: unknown, now = Date.now(), key = String(position.id)): PrimaryRiskRecord {
  const value = response && typeof response === 'object' ? response as { checks?: unknown; metrics?: unknown; decisionBlocker?: unknown } : {};
  const input = Array.isArray(value.checks) ? value.checks : [];
  const gaps = [...set.gaps];
  const checks = riskChecksForPosition(position).map(flag => {
    const matches = input.filter(item => item && typeof item === 'object' && (item as RiskCheck).flag === flag);
    const check = matches.length === 1 ? matches[0] as RiskCheck : undefined;
    const document = Number.isInteger(check?.documentIndex) ? set.documents[check!.documentIndex!] : undefined;
    const verifiedQuote = check?.finding !== 'unknown' ? evidenceQuote(flag, check?.quote, document) : null;
    if (!check || !['risk', 'no-risk', 'unknown'].includes(check.finding) || typeof check.reason !== 'string'
      || !check.reason.trim() || (check.finding !== 'unknown' && !verifiedQuote)) {
      const fallback = qualifyCheck(position,
        { flag, finding: 'unknown', reason: 'Kein überprüfbarer Befund mit Textstelle.', documentIndex: null, quote: '' }, set.documents, set);
      if (fallback.finding === 'unknown') gaps.push(`${flag}: ${fallback.reason}`);
      return fallback;
    }
    const modelCheck = { flag, finding: check.finding, reason: check.reason, documentIndex: check.documentIndex, quote: check.quote };
    const qualified = qualifyCheck(position, verifiedQuote && verifiedQuote !== check.quote ? { ...modelCheck, quote: verifiedQuote } : modelCheck, set.documents, set);
    if (qualified.finding === 'unknown') gaps.push(`${flag}: ${qualified.reason.trim()}`);
    return { flag, finding: qualified.finding, reason: qualified.reason.trim().slice(0, 700),
      documentIndex: qualified.finding === 'unknown' && qualified === modelCheck ? null : qualified.documentIndex,
      quote: qualified.finding === 'unknown' && qualified === modelCheck ? '' : qualified.quote.trim(),
      ...(qualified.reviewedResidual ? { reviewedResidual: true } : {}) };
  });
  const proposedBlocker = value.decisionBlocker && typeof value.decisionBlocker === 'object'
    ? value.decisionBlocker as { flag?: unknown; reason?: unknown } : null;
  const blockerCheck = checks.find(check => check.flag === proposedBlocker?.flag && check.finding === 'unknown'
    && !(check.reviewedResidual && check.documentIndex === null));
  const originalBlockerChecks = input.filter(item => item && typeof item === 'object' && (item as RiskCheck).flag === proposedBlocker?.flag);
  const decisionBlocker = blockerCheck && originalBlockerChecks.length === 1
    && (originalBlockerChecks[0] as RiskCheck).finding === 'unknown'
    && typeof (originalBlockerChecks[0] as RiskCheck).reason === 'string' && !!(originalBlockerChecks[0] as RiskCheck).reason.trim()
    && typeof proposedBlocker?.reason === 'string' && proposedBlocker.reason.trim().length >= 20
    ? { flag: blockerCheck.flag, reason: proposedBlocker.reason.trim().slice(0, 700) } : undefined;
  if (isBitcoinResearchPosition(position) && set.documents.some(document =>
    document.identity === 'bitcoin-mining-pools' && document.source.url === bitcoinMiningPoolSource.url)
    && checks.find(check => check.flag === 'concentration')?.finding !== 'unknown')
    gaps.push('concentration: Beobachtete Pool-Blockanteile belegen nicht, wer die Hashing-Leistung tatsächlich kontrolliert.');
  const metrics: RiskMetric[] = Array.isArray(value.metrics) ? value.metrics.flatMap((item: RiskMetric) => {
    const document = set.documents[item?.documentIndex];
    const preTaxMargin = item?.name === 'operating-margin' && typeof item.quote === 'string'
      && (/\b(?:earnings before (?:income )?tax(?:es)?|pre[- ]tax) margin\b/i.test(item.quote)
        || (/\bEBIT Margin\b/i.test(item.quote)
          && /earnings before income taxes\s*\(\s*["“]?EBIT["”]?\s*\)/i.test(document?.excerpt ?? '')));
    const marginEvidence = !!item && Number.isInteger(item.documentIndex)
      && validSpaceXOperatingMarginMetric(position, item)
      && validSpaceXOperatingMarginEvidence(item.quote, set.documents[item.documentIndex]);
    if (!item || preTaxMargin || !riskMetricsForPosition(position).includes(item.name) || !Number.isFinite(item.value)
      || typeof item.unit !== 'string' || typeof item.period !== 'string' || !item.period.trim()
      || !Number.isInteger(item.documentIndex)
      || (!validQuote(item.quote, set.documents[item.documentIndex]) && !marginEvidence)
      || (!quoteSupportsMetric(item) && !marginEvidence)) return [];
    return [{ name: item.name.trim().slice(0, 100), value: item.value, unit: item.unit.trim().slice(0, 120),
      period: item.period.trim().slice(0, 80), documentIndex: item.documentIndex, quote: item.quote.trim() }];
  }).slice(0, 20) : [];
  for (const metric of spaceXMetrics(position, set.documents)) {
    if (!metrics.some(item => item.name === metric.name && (metric.name !== 'operating-margin' || item.period === metric.period))) metrics.push(metric);
  }
  if (!metrics.some(metric => metric.name === 'cash')) {
    const balanceSheetCash = munichReCashFromBalanceSheet(position, set.documents);
    if (balanceSheetCash) metrics.push(balanceSheetCash);
  }
  if (!metrics.some(metric => metric.name === 'debt-maturities')) {
    const maturities = mcdDebtMaturities(position, set.documents) ?? mondelezCurrentDebt(position, set.documents)
      ?? novoCurrentBorrowings(position, set.documents);
    if (maturities) metrics.push(maturities);
    if (position.type === 'Stock' && !maturities) {
      const reports = set.documents.map((document, documentIndex) => ({ document, documentIndex }))
        .sort((a, b) => (b.document.period ?? '').localeCompare(a.document.period ?? ''));
      for (const { document, documentIndex } of reports) {
        if (!document.period || !/^\d{4}-\d{2}-\d{2}$/.test(document.period)) continue;
        const table = /(?:future|scheduled) principal repayments?\s+(?:on|of)\s+(?:the\s+)?(?:long.term\s+)?(?:borrowings|debt|loans)\s+(?:are\s+)?as follows\s*\(([A-Z]{3}) in (thousands|millions|billions)\)\s*:\s*Year ending December 31,?\s+[A-Z]{3}\s+Year ended December 31\s+((?:20\d{2}\s+[\d,]+\s+)+)/i.exec(document.excerpt);
        if (!table || !validQuote(table[0].trim(), document)) continue;
        for (const row of table[3].matchAll(/\b(20\d{2})\s+(\d{1,3}(?:,\d{3})+|\d+)\b/g)) {
          if (row[1] <= document.period.slice(0, 4)) continue;
          metrics.push({ name: 'debt-maturities', value: Number(row[2].replace(/,/g, '')), unit: table[1] + ' ' + table[2],
            period: 'Fällig ' + row[1] + ' (Stand ' + document.period + ')', documentIndex, quote: table[0].trim() });
        }
        if (metrics.some(metric => metric.name === 'debt-maturities')) break;
      }
    }
  }
  for (const name of riskMetricsForPosition(position)) {
    if (!metrics.some(metric => metric.name === name)) gaps.push(`${name}: Keine periodisierte Zahl mit überprüfbarer Textstelle.`);
  }
  if (!set.discoveryChecked && !isBitcoinResearchPosition(position))
    gaps.push('Neueste Primärberichte konnten nicht verlässlich abgeglichen werden.');
  return qualifyCachedReportFailures(position, enrichStockDocumentEvidence(position, { key, isin: riskInstrumentId(position), fingerprint: riskFingerprint(position, set), documentsFingerprint: primaryDocumentsFingerprint(set),
    ...(isSpaceX(position) ? { excerptVersion: set.documents.find(spaceXQuarter)?.excerptVersion } : {}),
    ...(decisionBlocker ? { decisionBlocker } : {}),
    checkedAt: now, status: gaps.length ? 'unknown' : 'assessed', checks, metrics, gaps: [...new Set(gaps)],
    sources: set.documents.map(doc => doc.source) }, set.documents), set.documents);
}
export function riskForModel(record: PrimaryRiskRecord): FundamentalRiskAssessment {
  const findings = { risk: 'Risiko belegt', 'no-risk': 'kein wesentliches Risiko belegt', unknown: 'offen' };
  const metricLabels: Record<string, string> = { 'net-income': 'Periodenergebnis', 'operating-margin': 'operative Marge', cash: 'Liquidität', 'debt-maturities': 'Fälligkeiten', 'combined-ratio': 'Combined Ratio', 'solvency-ratio': 'Solvenzquote' };
  const reviewedBitcoinStructuralRisk = (check: RiskCheck) => record.isin === 'BTC' && check.finding === 'risk' && (
    (check.flag === 'protocol'
      && /strukturell/i.test(check.reason)
      && /(?:Konsens|Fork|Governance|Protokoll)/i.test(check.reason))
    || (check.flag === 'custody' && (
      (/Trade Republic.*(?:nutzerbestätigt|user.confirmed)/i.test(check.reason) && /strukturell/i.test(check.reason))
      || (check.documentIndex !== null && /^https:\/\/bitcoin\.org\/en\/(?:secure-your-wallet|you-need-to-know)$/.test(record.sources[check.documentIndex]?.url ?? '')
        && /third party controls your keys|custodian.s own security, solvency, and policies/i.test(check.quote))))
    || (check.flag === 'liquidity' && (/strukturell/i.test(check.reason)
      || (check.documentIndex !== null && record.sources[check.documentIndex]?.url === 'https://bitcoin.org/en/you-need-to-know'
        && /sometimes illiquid markets/i.test(check.quote))))
  );
  const isPublicBrokerKid = (source: AnalysisSource | undefined) =>
    source?.url === `https://assets.traderepublic.com/files/kids/PRIIPSEU_${record.isin}_de_DE.pdf`;
  const isApolloKid = (source: AnalysisSource | undefined) => isPublicBrokerKid(source)
    || source?.url === 'https://www.francetransactions.com/IMG/pdf/dic-apollo-private-equity.pdf';
  const reviewedApolloStructuralRisk = (check: RiskCheck) => record.isin === 'LU3170240538' && check.finding === 'risk'
    && ['costs', 'liquidity', 'structure'].includes(check.flag)
    && check.documentIndex !== null
    && isApolloKid(record.sources[check.documentIndex])
    && (check.flag === 'costs' ? /Frais|Coûts|Verwaltungsgebühr|Betriebskosten|Erfolgsgebühr/i.test(check.quote)
      : check.flag === 'liquidity' ? /rachat|trimestres|Rücknahme|vierteljährlich/i.test(check.quote)
        : /dérivés|effet de levier|dépositaire|Derivate|Hebelung|Verwahrstelle/i.test(check.quote));
  const etfFlags = new Set<RiskCheckName>(['identity', 'strategy', 'costs', 'concentration', 'liquidity', 'structure', 'currency', 'regulatory']);
  const reviewedEtfStructuralRisk = (check: RiskCheck) => record.checks.length === etfFlags.size
    && record.checks.every(item => etfFlags.has(item.flag)) && check.finding === 'risk'
    && ['liquidity', 'structure', 'currency'].includes(check.flag)
    && check.documentIndex !== null && check.quote.trim().length >= 12
    && (check.flag === 'liquidity'
      ? /(?:secondary market|stock exchange|redeem|redemption|liquidity|liquidit|Rückgabe|Sekundärmarkt|Börse)/i.test(check.quote)
      : check.flag === 'structure'
        ? /(?:derivative|derivatives|secured lending|securities lending|counterparty|Wertpapierleihe|Ausleihungen|Derivat|Kontrahent)/i.test(check.quote)
        : /(?:currency|exchange rate|foreign exchange|Währung|Wechselkurs|USD|EUR|GBP)/i.test(check.quote));
  const isStructuralRisk = (check: RiskCheck) => reviewedBitcoinStructuralRisk(check)
    || reviewedApolloStructuralRisk(check) || reviewedEtfStructuralRisk(check);
  const structuralRisks = record.checks.filter(isStructuralRisk).map(check => check.flag);
  const materialRisks = record.checks.filter(check => check.finding === 'risk'
    && !isStructuralRisk(check)).map(check => check.flag);
  const reviewedMunichUncertainty = record.isin === 'DE0008430026' && record.status === 'unknown'
    && materialRisks.length === 0 && record.checks.length === 6
    && record.checks.every(check => (check.finding === 'no-risk' && check.documentIndex !== null && check.quote.trim().length >= 12)
      || (check.finding === 'unknown' && check.flag === 'going-concern'
        && check.reason.startsWith('Verfügbare Primärberichte geprüft:')))
    && record.gaps.length > 0 && record.gaps.every(gap => gap.startsWith('going-concern:'))
    && ['net-income', 'combined-ratio', 'solvency-ratio', 'cash'].every(name => record.metrics.some(metric => metric.name === name))
    && record.sources.some(source => /^https:\/\/www\.munichre\.com\/.*\/MunichRe-Group-Annual-Report-2025-en\.pdf/.test(source.url))
    && record.sources.some(source => /^https:\/\/www\.munichre\.com\/.*\/MunichRe-Half-Year-Financial-Report-2026-en\.pdf/.test(source.url));
  const reviewedMondelezUncertainty = record.isin === 'US6092071058' && record.status === 'unknown'
    && materialRisks.length === 0 && record.checks.length === 5
    && record.checks.every(check => (check.finding === 'no-risk' && check.documentIndex !== null && check.quote.trim().length >= 12)
      || (check.flag === 'going-concern' && check.finding === 'unknown' && check.documentIndex === null))
    && record.gaps.length === 1 && record.gaps[0].startsWith('going-concern:')
    && ['net-income', 'operating-margin', 'cash', 'debt-maturities'].every(name => record.metrics.some(metric => metric.name === name))
    && record.sources.some(source => /^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/1103982\/\d{18}\/[^/]+\.htm$/i.test(source.url) && /10-Q/.test(source.title))
    && record.sources.some(source => /^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/1103982\/\d{18}\/[^/]+\.htm$/i.test(source.url) && /10-K/.test(source.title));
  const reviewedMcdUncertainty = record.isin === 'US5801351017' && record.status === 'unknown'
    && materialRisks.length === 0 && record.checks.length === 5
    && record.checks.every(check => (check.finding === 'no-risk' && check.documentIndex !== null && check.quote.trim().length >= 12)
      || (check.flag === 'going-concern' && check.finding === 'unknown' && check.documentIndex === null
        && check.reason === mcdContinuityOpen)
      || (check.flag === 'regulatory' && check.finding === 'unknown' && check.documentIndex !== null
        && check.quote.trim().length >= 12 && check.reason === mcdConditionalRegulatoryReason))
    && record.gaps.some(gap => gap.startsWith('going-concern:'))
    && record.gaps.every(gap => /^(?:going-concern|regulatory):/.test(gap))
    && record.gaps.some(gap => gap.startsWith('regulatory:')) === record.checks.some(check => check.flag === 'regulatory' && check.finding === 'unknown')
    && ['net-income', 'operating-margin', 'cash', 'debt-maturities'].every(name => record.metrics.some(metric => metric.name === name))
    && record.sources.some(source => /^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/63908\/\d{18}\/mcd-20260630\.htm$/i.test(source.url) && /10-Q/.test(source.title))
    && record.sources.some(source => /^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/63908\/\d{18}\/mcd-20251231\.htm$/i.test(source.url) && /10-K/.test(source.title));
  const reviewedNovoUncertainty = ['DK0062498333', 'US6701002056'].includes(record.isin) && record.status === 'unknown'
    && materialRisks.length === 0 && record.checks.length === 5
    && record.checks.every(check => (check.finding === 'no-risk' && check.documentIndex !== null && check.quote.trim().length >= 12)
      || (check.flag === 'going-concern' && check.finding === 'unknown' && check.documentIndex === null
        && /(?:keine|fehlt).*(?:ausdrücklich|Beurteilung|Aussage)/i.test(check.reason))
      || (check.flag === 'regulatory' && check.finding === 'unknown' && check.documentIndex === null
        && /(?:Exposition|regulatorisch)/i.test(check.reason)
        && /(?:bedingte|kein.*eingetreten.*Schaden|keine.*konkrete.*Beeinträchtigung)/i.test(check.reason)))
    && record.gaps.some(gap => gap.startsWith('going-concern:'))
    && record.gaps.some(gap => gap.startsWith('regulatory:'))
    && record.gaps.every(gap => /^(?:going-concern|regulatory):/.test(gap))
    && ['net-income', 'operating-margin', 'cash', 'debt-maturities'].every(name => record.metrics.some(metric => metric.name === name))
    && record.sources.some(source => /^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/353278\/\d{18}\/caq[1-4]20\d{2}\.htm$/i.test(source.url) && /6-K/.test(source.title))
    && record.sources.some(source => /^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/353278\/\d{18}\/nvo-20\d{6}\.htm$/i.test(source.url) && /20-F/.test(source.title));
  const reviewedLufthansaUncertainty = record.isin === 'DE0008232125' && record.status === 'unknown'
    && materialRisks.every(risk => ['low-margin', 'regulatory'].includes(risk)) && record.checks.length === 5
    && record.checks.every(check => (['loss-making', 'financing'].includes(check.flag)
      && check.finding === 'no-risk' && check.documentIndex !== null && check.quote.trim().length >= 12)
      || (check.flag === 'low-margin' && check.finding === 'risk'
        && check.documentIndex !== null && check.quote.trim().length >= 12)
      || (['going-concern', 'regulatory'].includes(check.flag) && (check.finding === 'unknown'
        || (check.documentIndex !== null && check.quote.trim().length >= 12
          && (check.finding === 'no-risk' || (check.flag === 'regulatory' && check.finding === 'risk'))))))
    && record.gaps.length > 0
    && record.gaps.every(gap => /^(?:going-concern|regulatory|debt-maturities):/.test(gap))
    && ['net-income', 'operating-margin', 'cash'].every(name => record.metrics.some(metric => metric.name === name))
    && record.sources.some(source => /\/L[HG]-QR-20\d{2}-[1-3]-e\.pdf$/i.test(source.url))
    && record.sources.some(source => /\/LH-AR-20\d{2}-e\.pdf$/i.test(source.url));
  const reviewedBitcoinUncertainty = record.isin === 'BTC' && record.status === 'unknown'
    && materialRisks.length === 0 && record.checks.length === 6
    && record.checks.every(check => (check.flag === 'identity' && check.finding === 'no-risk')
      || (['protocol', 'custody', 'liquidity'].includes(check.flag) && reviewedBitcoinStructuralRisk(check))
      || (check.flag === 'concentration' && check.finding === 'unknown')
      || (check.flag === 'regulatory' && (check.finding === 'unknown' || check.finding === 'no-risk')))
    && record.gaps.length > 0 && record.gaps.every(gap => /^(?:concentration|regulatory):/.test(gap)
      || /^(?:Trade-Republic-Ausführungsrichtlinie|EU-MiCAR-Primärtext|BMF-Primärquelle zur Kryptobesteuerung|§ 23 EStG|Bitcoin-Projektdokumentation) konnte nicht aktuell geladen(?: oder validiert)? werden: https:\/\/\S+$/.test(gap)
      || /^Aktuelle Bitcoin-Mining-Pool-Daten konnten nicht geladen oder validiert werden: https:\/\/\S+$/.test(gap)
      || gap === 'Keine lesbare Bitcoin-Projektdokumentation für die Risikoprüfung verfügbar.')
    && record.sources.some(source => source.url === bitcoinMiningPoolSource.url)
    && record.checks.some(check => check.flag === 'concentration' && check.finding === 'unknown'
      && /Mining pool shares.*7 Tage/i.test(check.reason)
      && /Hashing-Kontrolle bleibt offen/i.test(check.reason))
    && record.checks.some(check => check.flag === 'regulatory' && check.finding === 'unknown'
      && (check.reviewedResidual || /^Geprüfte Restunsicherheit: Der Nutzer hat am \d{4}-\d{2}-\d{2} bestätigt/.test(check.reason)))
    && ['https://bitcoin.org/en/how-it-works', 'https://developer.bitcoin.org/devguide/block_chain.html',
      'https://bitcoin.org/en/secure-your-wallet', 'https://bitcoin.org/en/you-need-to-know',
      ...germanPrivateCryptoTaxSources.map(source => source.url)]
      .every(url => record.sources.some(source => source.url === url));
  const isValuationOrCurrency = (flag: RiskCheckName) => flag === 'valuation' || flag === 'currency';
  const reviewedApolloUncertainty = record.isin === 'LU3170240538' && record.status === 'unknown'
    && record.checks.length === 8
    && record.checks.some(check => check.finding === 'unknown' && isValuationOrCurrency(check.flag))
    && record.checks.every(check => (['identity', 'strategy', 'regulatory'].includes(check.flag) && check.finding === 'no-risk')
      || reviewedApolloStructuralRisk(check)
      || (check.flag === 'currency' && check.finding === 'risk' && check.documentIndex !== null
        && isApolloKid(record.sources[check.documentIndex]) && riskEvidenceTerms.currency.test(check.quote))
      || (isValuationOrCurrency(check.flag) && check.finding === 'unknown'))
    && record.gaps.length > 0
    && record.gaps.every(gap => /^(?:valuation|currency):|^Kein datiertes aktuelles Primärdokument/.test(gap))
    && (record.sources.some(isPublicBrokerKid)
      || (record.sources.some(isApolloKid) && record.sources.some(source => source.url === 'https://www.apollo.com/agpm-eltif')));
  const isReviewedApolloField = (check: RiskCheck) => reviewedApolloUncertainty
    && check.finding === 'unknown' && isValuationOrCurrency(check.flag);
  const productTerms = reviewedApolloUncertainty ? eltifProductTerms({ isin: record.isin, type: 'Fund' }) : null;
  const proposedBlocker = record.decisionBlocker;
  const decisionBlocker = proposedBlocker && record.checks.some(check =>
    check.flag === proposedBlocker.flag && check.finding === 'unknown' && !(check.reviewedResidual && check.documentIndex === null)
    && (!isReviewedApolloField(check)
      || (check.flag === 'valuation' && !mentionsOnlyMissingOfficialNav(proposedBlocker.reason))))
    ? proposedBlocker : undefined;
  const shorten = (value: string, limit: number) => {
    if (value.length <= limit) return value;
    const candidate = value.slice(0, limit);
    const sentenceEnd = Math.max(candidate.lastIndexOf('. '), candidate.lastIndexOf('! '), candidate.lastIndexOf('? '));
    if (sentenceEnd >= 80) return `${candidate.slice(0, sentenceEnd + 1).trimEnd()} …`;
    return `${candidate.slice(0, candidate.lastIndexOf(' ')).trimEnd()} …`;
  };
  const reviewedBitcoinConcentration = (check: RiskCheck) => record.isin === 'BTC' && check.flag === 'concentration'
    && check.finding === 'unknown' && record.sources.some(source => source.url === bitcoinMiningPoolSource.url)
    && /Mining pool shares.*7 Tage/i.test(check.reason) && /Hashing-Kontrolle bleibt offen/i.test(check.reason);
  const reviewedDebtResidual = (record.documentNotes ?? []).some(note => note.kind === 'payables-maturity');
  const reviewedChecks = new Set(record.checks.filter(check =>
    check.finding === 'unknown' && check.reviewedResidual && check.documentIndex !== null).map(check => check.flag));
  const reviewedResidual = record.status === 'unknown' && record.sources.length > 0
    && record.checks.every(check => check.finding !== 'unknown' || check.notApplicable || reviewedChecks.has(check.flag))
    && record.gaps.length > 0 && record.gaps.every(gap => reviewedChecks.has(gap.split(':', 1)[0] as RiskCheckName)
      || (gap.startsWith('debt-maturities:') && reviewedDebtResidual));
  const details = record.sources.length ? record.checks.map(check => {
    const reason = check.flag === 'currency' && isReviewedApolloField(check) && productTerms?.currencyHedged === false
      ? `Die ${productTerms.shareClassCurrency}-Anteilsklasse ${productTerms.shareClass} ist nicht währungsgesichert. Die aktuelle Währungsverteilung der Anlagen und der Umfang möglicher Absicherungen auf Teilfondsebene sind offen.`
      : check.reviewedResidual ? check.reason.replace(/^Geprüfte Restunsicherheit: /, '') : check.reason;
    return `${check.flag === 'identity' && record.checks.some(item => item.flag === 'protocol') ? 'Netzwerk und Coin' : riskCheckLabels[check.flag]}: ${check.notApplicable ? 'nicht anwendbar' : (isReviewedApolloField(check) || reviewedBitcoinConcentration(check) || check.reviewedResidual) ? 'geprüfte Restunsicherheit' : findings[check.finding]} (${shorten(reason, 400)})`;
  }) : [];
  const metrics = record.metrics.map(metric =>
    `${metricLabels[metric.name] ?? metric.name}${metric.calculation === 'operating-costs' ? ' (aus Umsatz und operativen Kosten berechnet)' : ''}: ${metric.value} ${metric.unit}, Periode ${metric.period}`);
  const checkedUnknown = new Set(record.checks.filter(check => check.finding === 'unknown').map(check => check.flag));
  const gaps = record.sources.length ? record.gaps.filter(gap => !checkedUnknown.has(gap.split(':', 1)[0] as RiskCheckName))
    : record.gaps.filter(gap => !/^(?:loss-making|low-margin|underwriting|solvency|financing|going-concern|regulatory|net-income|operating-margin|combined-ratio|solvency-ratio|cash|debt-maturities):/.test(gap));
  const notes = (record.documentNotes ?? []).map(note => `${note.text} Stand ${note.period}.`);
  const lines = [...(decisionBlocker ? [`Konkreter Datenblocker: ${decisionBlocker.reason}`] : []), ...details, ...metrics, ...notes,
    ...gaps.map(gap => record.reviewedCachedReports && gap.startsWith('Primärdokument konnte nicht aktuell geladen werden; der gespeicherte Stand wird weiterverwendet: ')
      ? `Primärberichte: geprüfte Restunsicherheit (${gap})` : gap.startsWith('debt-maturities:') ? reviewedDebtResidual
      ? 'Finanzschulden: geprüfte Restunsicherheit (In den geprüften Berichtsauszügen sind Betrag und Fälligkeit nicht belegt; daraus folgt nicht, dass keine Finanzschulden bestehen.)'
      : gap.replace('debt-maturities:', 'Finanzschulden:') : gap)];
  const visible: string[] = [];
  for (const line of lines) {
    if ([...visible, line].join('\n').length > 2900) break;
    visible.push(line);
  }
  if (visible.length < lines.length) visible.push(`Weitere ${lines.length - visible.length} Befunde im gespeicherten Prüfprotokoll.`);
  return { key: record.key, status: record.status,
    primaryDocumentsCheckedAt: new Date(record.checkedAt).toISOString(), primaryDocuments: record.sources,
    ...(record.isin === 'US84615Q1031' && record.excerptVersion ? { primaryExcerptVersion: record.excerptVersion } : {}),
    ...(record.documentsFingerprint ? { primaryDocumentsFingerprint: record.documentsFingerprint, primaryDocumentsFingerprintVersion: 2 as const } : {}),
    ...(!decisionBlocker && (record.reviewedCachedReports || reviewedResidual || reviewedMunichUncertainty || reviewedMondelezUncertainty || reviewedMcdUncertainty || reviewedNovoUncertainty || reviewedLufthansaUncertainty || reviewedBitcoinUncertainty || reviewedApolloUncertainty)
      ? { decisionReadiness: 'reviewed-uncertainty' as const } : {}),
    ...(decisionBlocker ? { decisionBlocker } : {}),
    materialRisks, ...(structuralRisks.length ? { structuralRisks } : {}), rationale: visible.join('\n'), sources: record.sources };
}

export class PrimaryRiskAssessmentCache {
  private readonly records = new Map<string, PrimaryRiskRecord>();
  sourcesFor(position: Pick<AnalysisPosition, 'id' | 'isin'>): AnalysisSource[] {
    const record = this.records.get(String(position.id));
    return record && position.isin.trim() && record.isin === position.isin.trim().toUpperCase() ? record.sources : [];
  }
  constructor(private readonly file: string) {
    try {
      if (fs.statSync(file).size > 4_000_000) return;
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (saved.version === 1 && Array.isArray(saved.records)) for (const record of saved.records.slice(-200)) {
        if (record && typeof record.key === 'string' && typeof record.fingerprint === 'string' &&
          Number.isFinite(record.checkedAt) && Array.isArray(record.checks) && Array.isArray(record.sources))
          this.records.set(record.key, record);
      }
    } catch { /* Cache is rebuilt. */ }
  }
  get(position: AnalysisPosition, set: RiskDocumentSet, key = String(position.id)): PrimaryRiskRecord | null {
    let record = this.records.get(key);
    if (!record || record.isin !== position.isin.trim().toUpperCase()) return null;
    if (record.gaps.includes('Die inhaltliche Risikoprüfung konnte nicht abgeschlossen werden.')) return null;
    const fingerprint = riskFingerprint(position, set);
    if (record.fingerprint !== fingerprint) {
      const priorFingerprint = (version: number) => riskFingerprint(position, { ...set,
        documents: set.documents.map(document => ({ ...document,
          excerptVersion: document.excerptVersion === 2 ? version : document.excerptVersion })) });
      const oldEvidenceStillVerifiable = record.checks.every(check => check.finding === 'unknown' || check.documentIndex !== null
        && validQuote(check.quote, set.documents[check.documentIndex]))
        && record.metrics.every(metric => validQuote(metric.quote, set.documents[metric.documentIndex]));
      const canMigrate = ((isInsuranceStock(position)
        && (record.fingerprint === priorFingerprint(1) || record.fingerprint === priorFingerprint(0)))
        || (position.isin.trim().toUpperCase() === 'US5801351017' && record.fingerprint === legacyMcdFingerprint(position, set)))
        && oldEvidenceStillVerifiable;
      if (!canMigrate) return null;
      record = { ...record, fingerprint };
      this.set(record);
    }
    if (isNovoNordisk(position) && !set.gaps.length) {
      const gaps = record.gaps.filter(gap => !/^Primärdokument konnte nicht aktuell geladen werden: https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/353278\/\d{18}\/f6k_[^/]+\.htm$/i.test(gap));
      if (gaps.length !== record.gaps.length) {
        record = { ...record, gaps, status: gaps.length ? 'unknown' : 'assessed' };
        this.set(record);
      }
    }
    if (position.type === 'ETF' && position.isin.trim().toUpperCase() === 'IE00B3WJKG14' && !set.gaps.length
      && set.documents.some(document => /\/eu_priips-ishares-sp-500-information-technology-sector-ucits-etf-usd-acc-ch-ie00b3wjkg14-en\.pdf\?siteEntryPassthrough=true/.test(document.source.url))) {
      const gaps = record.gaps.filter(gap => !/^Primärdokument konnte nicht aktuell geladen werden: https:\/\/www\.ishares\.com\/ch\/professionals\/en\/literature\/kiid\/eu_priips-ishares-sp-500-information-technology-sector-ucits-etf-usd-acc-ch-ie00b3wjkg14-en\.pdf$/.test(gap));
      if (gaps.length !== record.gaps.length) {
        record = { ...record, gaps, status: gaps.length ? 'unknown' : 'assessed' };
        this.set(record);
      }
    }
    const qualifiedChecks = record.checks.map(check => qualifyCheck(position, check, set.documents, set));
    if (qualifiedChecks.some((check, index) => check !== record.checks[index])) {
      const changedFlags = new Set(qualifiedChecks.filter((check, index) => check !== record!.checks[index]).map(check => check.flag));
      const gaps = record.gaps.filter(gap => !changedFlags.has(gap.split(':', 1)[0] as RiskCheckName));
      for (const check of qualifiedChecks) if (changedFlags.has(check.flag) && check.finding === 'unknown')
        gaps.push(`${check.flag}: ${check.reason}`);
      record = { ...record, checks: qualifiedChecks, gaps, status: gaps.length ? 'unknown' : 'assessed' };
      this.set(record);
    }
    if (!record.metrics.some(metric => metric.name === 'cash')) {
      const cash = munichReCashFromBalanceSheet(position, set.documents);
      if (cash) {
        const gaps = record.gaps.filter(gap => !gap.startsWith('cash:'));
        record = { ...record, metrics: [...record.metrics, cash], gaps, status: gaps.length ? 'unknown' : 'assessed' };
        this.set(record);
      }
    }
    if (!record.metrics.some(metric => metric.name === 'debt-maturities')) {
      const maturities = mcdDebtMaturities(position, set.documents) ?? mondelezCurrentDebt(position, set.documents)
        ?? novoCurrentBorrowings(position, set.documents);
      if (maturities) {
        const gaps = record.gaps.filter(gap => !gap.startsWith('debt-maturities:'));
        record = { ...record, metrics: [...record.metrics, maturities], gaps, status: gaps.length ? 'unknown' : 'assessed' };
        this.set(record);
      }
    }
    const enriched = enrichStockDocumentEvidence(position, record, set.documents);
    if (enriched !== record) { record = enriched; this.set(record); }
    const reviewedSources = qualifyCachedReportFailures(position, record, set.documents);
    if (reviewedSources !== record) { record = reviewedSources; this.set(record); }
    // Retry transient source failures after a day. A reviewed evidence gap remains
    // reusable until the source documents or policy change.
    if (record.status === 'unknown' && Date.now() - record.checkedAt >= 24 * 60 * 60 * 1000
      && (!set.documents.length || !set.discoveryChecked || record.gaps.some(gap =>
        /konnten? nicht|nicht verfügbar|kein lesbares aktuelles|nicht verlässlich/i.test(gap)))) return null;
    if (set.gaps.length || !set.discoveryChecked) return { ...record, status: 'unknown', reviewedCachedReports: undefined,
      gaps: [...new Set([...record.gaps, ...set.gaps, ...(!set.discoveryChecked ? ['Neueste Primärberichte konnten nicht verlässlich abgeglichen werden.'] : [])])] };
    return record;
  }
  set(record: PrimaryRiskRecord): void {
    this.records.set(record.key, record);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = this.file + '.tmp';
    try {
      fs.writeFileSync(temporary, JSON.stringify({ version: 1, records: [...this.records.values()].slice(-200) }), { mode: 0o600 });
      fs.renameSync(temporary, this.file);
    } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
  }
}
