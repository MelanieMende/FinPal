import React, { useEffect, useId, useRef, useState } from 'react';
import { Button, Card, Dialog, H5, Icon, Intent, Spinner, Tooltip } from '@blueprintjs/core';
import { useAppSelector, useAppDispatch } from '../../../../hooks';
import { ANALYSIS_TIMEOUT_MS, DEFAULT_ANALYSIS_MODEL, MISSING_ONLINE_RESEARCH, buildAnalysisPositions, validateAnalysisRequest, type AnalysisPosition, type AssetRecommendation, type AssetResearchStatus, type InvestmentProfile, type PortfolioAnalysisProgress } from '../../../../utils/portfolioAnalysis';
import type { ChatGptModel, ChatGptStatus } from '../../../../utils/chatGptAuth';
import { analyzePortfolio, refreshPortfolioForecast, refreshPortfolioPrimaryRisk, refreshPortfolioResearch, setAnalysisOpen, clearAnalysisResult } from '../../../../store/portfolioAnalysis/portfolioAnalysis.reducer';
import { formatSyncTime } from '../../../../utils/syncTimestamps';
import { useTradeRepublicOpenOrders } from '../../../../utils/useTradeRepublicOpenOrders';
import { analysisAssetPositions, buildOpenOrderAssets, orderBasis, type OpenOrderAnalysisAsset } from '../../../../utils/openOrderAnalysis';
import type { TradeRepublicOpenOrder } from '../../../../utils/tradeRepublicOpenOrders';
import TradeRepublicOrderList, { TradeRepublicOrderSyncStatus } from '../../../../components/TradeRepublicOrderList';
import { assessQuoteFreshness, isMarketClosedInfo } from '../../../../utils/quoteFreshness';
import { isDescriptiveRiskInfo, RISK_REVIEW_RECOMMENDATION_DEFERRED, RISK_REVIEW_DEFERRED_RATIONALE } from '../../../../utils/analysisMessages';
import { isEltif, assessNavFreshness, type NavEvidence } from '../../../../utils/eltifValuation';
import { selectCashTotals } from '../../../../store/cash/cash.selectors';
import { selectRecommendationExecutions } from '../../../../utils/recommendationExecution';
import { checkPortfolioFunding } from '../../../../utils/portfolioFunding';
import TradeDecisionReview from './TradeDecisionReview';
import AllocationReview, { AssetOptimizationDetails } from './AllocationReview';
import InvestorFactsEditor, { AssetFactsEditor } from './InvestorFactsEditor';
import DecisionProfileEditor from './DecisionProfileEditor';
import { bitcoinStrategyFields, parseDecisionDetails, protectedCashEUR, type DecisionForm } from '../../../../utils/decisionProfile';
import { useInvestorFacts } from '../../../../utils/useInvestorFacts';
import { isCurrentlyHeldAsset, realEstateEquityEUR } from '../../../../utils/heldAssets';
import { buildInvestorContext } from '../../../../utils/investorFacts';
import { allocationCandidateKey, calculateExposureStress } from '../../../../utils/portfolioAllocation';
import { isBitcoinResearchPosition } from '../../../../utils/portfolioResearch';
import { assetDataBlocker, type FundamentalRiskAssessment } from '../../../../utils/robustForecastModel';
import { displayResearchIssue, displayResearchSourceTitle, isResearchNavigationLink, researchSourceAddress } from '../../../../utils/researchSourceLabel';

export const ANALYSIS_PROFILE_KEY = 'finpal.portfolioAnalysis.profile.v1';
export const ANALYSIS_REASONING_KEY = 'finpal.portfolioAnalysis.reasoning.v1';
export const ANALYSIS_MODEL_KEY = 'finpal.portfolioAnalysis.model.v1';
type BitcoinStrategyForm = Pick<DecisionForm, keyof typeof bitcoinStrategyFields | 'confirmedAt'>;
type ProfileForm = { goal: string; risk: string; horizonYears: string; buyBudget: string; decisionDetails?: DecisionForm; bitcoinStrategy?: BitcoinStrategyForm };
const emptyProfile: ProfileForm = { goal: '', risk: '', horizonYears: '', buyBudget: '0' };
const inputClass = 'w-full rounded border border-white/15 bg-slate-900 px-3 py-2 text-sm text-white outline-none focus:border-indigo-400';
const stageLabels: Record<PortfolioAnalysisProgress['stage'], string> = {
  prices: 'Kurse werden aktualisiert',
  forecast: 'Forecast wird aktualisiert',
  preparing: 'KI-Verbindung wird vorbereitet',
  research: 'Online-Recherche wird ausgeführt',
  'semantic-research': 'Online-Suchtreffer werden inhaltlich ausgewertet',
  'ai-research': 'KI recherchiert fehlende Quellen im Web',
  'risk-review': 'Risikoprüfung',
  analysis: 'Portfolio und Empfehlungen werden analysiert',
  retrying: 'Unterbrochene KI-Anfrage wird einmal erneut versucht',
  correcting: 'Empfehlungen werden korrigiert und erneut geprüft',
  validating: 'Antwort und Quellen werden geprüft',
};
function analysisProgressLabel(progress: PortfolioAnalysisProgress): string {
  const phase = progress.analysisPhase === 'holdings' ? 'Bestandsanalyse' : progress.analysisPhase === 'reinvestment' ? 'Wiederanlage'
    : progress.analysisPhase === 'open-orders' ? 'Prüfung offener Orders' : undefined;
  if (phase && progress.stage === 'analysis') return `${phase} läuft`;
  if (phase && progress.stage === 'validating') return `${phase} wird geprüft`;
  if (phase && progress.stage === 'correcting') return `${phase} wird korrigiert`;
  return stageLabels[progress.stage];
}
const logRiskSteps: Record<NonNullable<PortfolioAnalysisProgress['activeRiskStep']>, string> = {
  'freshness-needed': 'Aktualitätsprüfung notwendig?',
  'freshness-check': 'Aktualität neu prüfen',
  'report-version': 'Neue Berichtsversion verfügbar?',
  'saved-review': 'Berichte geladen und ausgewertet?',
  documents: 'Primärberichte laden / Cache anzeigen',
  'sec-discovery': 'Primärberichte suchen (SEC-Einreichungen)',
  download: 'Primärbericht herunterladen',
  'pdf-parse': 'PDF-Text extrahieren',
  'risk-excerpt': 'Bericht nach Risikohinweisen durchsuchen',
  assessment: 'Primärbelege und Risiken auswerten',
  'follow-up': 'Gezielt nachprüfen',
  reuse: 'Gespeicherter Risikobefund wird wiederverwendet',
  result: 'Prüfergebnis',
};
interface AssetReloadStatus {
  message: string;
  refreshingPrice: boolean;
  refreshingForecast: boolean;
  refreshingResearch: boolean;
  refreshingRisk: boolean;
}
function assetReloadStatus(progress: PortfolioAnalysisProgress | null, targetAssetId: number | null | undefined,
  assetId: number, researchReusable: boolean): AssetReloadStatus | null {
  if (!progress || (targetAssetId != null && targetAssetId !== assetId)) return null;
  switch (progress.stage) {
    case 'prices': return progress.activeAssetId === assetId
      ? { message: 'Aktueller Kurs wird neu geladen', refreshingPrice: true, refreshingForecast: false, refreshingResearch: false, refreshingRisk: false }
      : progress.activeAssetId === undefined
        ? { message: 'Kursaktualisierung läuft', refreshingPrice: false, refreshingForecast: false, refreshingResearch: false, refreshingRisk: false }
        : null;
    case 'forecast': return { message: 'Forecast und Zielgewichtung werden neu berechnet', refreshingPrice: false, refreshingForecast: true, refreshingResearch: false, refreshingRisk: false };
    case 'research': return { message: progress.activeAssetId === assetId ? 'Onlinequellen werden gesucht'
      : researchReusable ? 'Gespeicherte Online-Recherche wird wiederverwendet' : 'Online-Suche steht noch aus',
      refreshingPrice: false, refreshingForecast: false, refreshingResearch: progress.activeAssetId === assetId || !researchReusable, refreshingRisk: false };
    case 'semantic-research': return progress.activeAssetId === assetId
      ? { message: stageLabels['semantic-research'], refreshingPrice: false, refreshingForecast: false, refreshingResearch: true, refreshingRisk: false }
      : null;
    case 'ai-research': return { message: 'Fehlende Quellen werden mit KI recherchiert', refreshingPrice: false, refreshingForecast: false, refreshingResearch: true, refreshingRisk: false };
    case 'risk-review': return { message: progress.activeAssetId === assetId
      ? progress.activeRiskStep ? logRiskSteps[progress.activeRiskStep] ?? stageLabels['risk-review'] : stageLabels['risk-review']
      : progress.reusedRiskAssetIds?.includes(assetId) ? 'Gespeicherte Risikoprüfung wird wiederverwendet'
        : progress.completedRiskAssetIds?.includes(assetId) ? 'Prüfung abgeschlossen; Befund oder Datenlücke gespeichert' : 'Risikoprüfung steht noch aus',
      refreshingPrice: false, refreshingForecast: false, refreshingResearch: false,
      refreshingRisk: progress.activeAssetId === assetId || (!progress.reusedRiskAssetIds?.includes(assetId) && !progress.completedRiskAssetIds?.includes(assetId)) };
    case 'preparing': return { message: 'KI-Auswertung wird vorbereitet', refreshingPrice: false, refreshingForecast: false, refreshingResearch: false, refreshingRisk: false };
    case 'analysis': return { message: 'KI-Auswertung läuft', refreshingPrice: false, refreshingForecast: false, refreshingResearch: false, refreshingRisk: false };
    case 'validating': return { message: 'Neue Empfehlung wird geprüft', refreshingPrice: false, refreshingForecast: false, refreshingResearch: false, refreshingRisk: false };
    case 'correcting': return { message: 'Neue Empfehlung wird korrigiert', refreshingPrice: false, refreshingForecast: false, refreshingResearch: false, refreshingRisk: false };
    case 'retrying': return { message: 'KI-Anfrage wird erneut versucht', refreshingPrice: false, refreshingForecast: false, refreshingResearch: false, refreshingRisk: false };
  }
}
function duration(seconds: number) { return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0'); }
const euros = (amount: number) => new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' }).format(amount);
const formatExposurePercent = (amount: number) => new Intl.NumberFormat('de-DE', { maximumFractionDigits: 4 }).format(amount);
const fundingLabels = { 'no-trades': 'Keine Käufe oder Verkäufe vorgeschlagen', unknown: 'Finanzierung ungeklärt', insufficient: 'Budget reicht nicht aus', conditional: 'Im Gebührenszenario gedeckt; Steuern und Spreads noch offen' };
const emptyChatGpt: ChatGptStatus = { connected: false, accounts: [] };
const actionOrder = { Prüfen: 0, Verkaufen: 1, Kaufen: 2, Halten: 3 };
function researchIsReusable(status: AssetResearchStatus | undefined, now: number) {
  const fetched = status?.fetchedAt ? Date.parse(status.fetchedAt) : NaN;
  const expires = status?.expiresAt ? Date.parse(status.expiresAt) : NaN;
  return Number.isFinite(fetched) && fetched <= now && now < expires;
}
function currentSearchDataMissing(status: AssetResearchStatus | undefined, now: number) {
  return status?.discoveryExpiresAt !== undefined
    && (status.discoveryExpiresAt === null || Date.parse(status.discoveryExpiresAt) <= now);
}

function ResearchEvaluationStatus({ count }: { count: number }) {
  if (count <= 0) return null;
  return <span data-testid="pending-research-sources" className="min-w-0 break-words rounded bg-amber-500/10 px-2 py-0.5 text-xs font-semibold text-amber-200">
    Auswertung offen · {count} {count === 1 ? 'Quelle' : 'Quellen'}
  </span>;
}

export function AssetResearchSummary({ status, now, refreshing, evaluating }: { status?: AssetResearchStatus; now: number;
  refreshing: boolean; evaluating: boolean }) {
  const reusable = researchIsReusable(status, now);
  const startupState = status?.startupRefresh?.state;
  const running = refreshing || evaluating;
  const pending = reusable && !running ? status?.pendingEvaluationSources ?? 0 : 0;
  const current = reusable && startupState !== 'queued' && startupState !== 'failed';
  const color = running ? 'text-sky-200' : current && !pending ? 'text-emerald-300' : 'text-amber-300';
  const label = evaluating ? 'wird ausgewertet' : refreshing ? 'wird neu geladen'
    : startupState === 'queued' ? 'wartet auf Aktualisierung' : startupState === 'failed' ? 'Aktualisierung fehlgeschlagen'
      : !reusable ? 'muss neu geladen werden' : startupState === 'reused' ? 'gültig · aus Cache'
        : startupState === 'updated' ? 'gültig · neu recherchiert' : 'gültig';
  return <summary className={`col-start-1 row-start-1 flex min-w-0 cursor-pointer list-none items-center gap-2 text-sm font-semibold outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${color}`}>
    {running ? <Spinner size={14} />
      : <Icon icon={pending ? 'warning-sign' : current ? 'tick-circle' : 'refresh'} size={14} aria-hidden="true" className="shrink-0" />}
    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <span className="min-w-0 break-words">Online-Recherche: {label}</span>
      <ResearchEvaluationStatus count={pending} />
    </span>
    <Icon icon="chevron-right" size={12} aria-hidden="true" className="ml-auto shrink-0 text-gray-500 transition-transform group-open:rotate-90" />
  </summary>;
}

function revealResearchDetails(details: HTMLDetailsElement | null) {
  if (details) details.open = true;
}

export function ResearchSourceList({ status, now, activeSource, openSource }: { status?: AssetResearchStatus; now: number;
  activeSource?: PortfolioAnalysisProgress['activeResearchSource'];
  openSource: (event: React.MouseEvent<HTMLAnchorElement>, url: string) => void }) {
  const savedSources = status?.sources ?? [];
  const sources = activeSource && !savedSources.some(source => source.url === activeSource.url)
    ? [...savedSources, activeSource] : savedSources;
  if (!sources.length) return researchIsReusable(status, now)
    ? <p className="m-0 text-xs text-gray-400">Bei dieser Suche wurden keine verwendbaren Quellen gefunden.</p> : null;
  const stale = currentSearchDataMissing(status, now);
  const findings = new Map((stale ? [] : status?.sourceFindings ?? []).map(finding => [finding.sourceUrl, finding]));
  const problems = new Map((stale ? [] : status?.sourceEvaluationIssues ?? []).map(issue => [issue.source.url, issue.reason]));
  return <ul aria-label="Online-Suchquellen" className="m-0 min-w-0 list-none divide-y divide-white/10 p-0 text-xs text-gray-300">
    {sources.map(source => {
      const evaluating = source.url === activeSource?.url;
      const finding = evaluating ? undefined : findings.get(source.url);
      const problem = evaluating ? undefined : problems.get(source.url);
      const reference = isResearchNavigationLink(source);
      const sourceAddress = researchSourceAddress(source.url);
      const citationAddresses = new Set(finding?.sources.map(citation => researchSourceAddress(citation.url)));
      const text = finding?.text.replace(/\(\[[^\]\n]+\]\((https?:\/\/[^\s)]+)\)\)|\[[^\]\n]+\]\((https?:\/\/[^\s)]+)\)/g,
        (citation, wrappedUrl, inlineUrl) => citationAddresses.has(researchSourceAddress(wrappedUrl ?? inlineUrl)) ? '' : citation).trim();
      const relevance = finding && (finding.verifiedMarketHistory ? 'Durch Marktdaten bestätigt'
        : finding.sources.length ? 'Ausgewertet · relevant' : 'Ausgewertet · nicht relevant');
      const label = relevance ?? (problem ? 'KI-Auswertung offen' : stale ? 'Suchtreffer veraltet'
        : reference ? 'Verweis · Auswertung offen' : status?.discoveryExpiresAt === undefined ? 'Recherchequelle' : 'Auswertung offen');
      return <li key={source.url} className="min-w-0 space-y-1 py-2 [overflow-wrap:anywhere]">
        {evaluating
          ? <p role="status" className="m-0 font-semibold text-sky-200">Wird gerade ausgewertet</p>
          : <p className={`m-0 font-semibold ${problem ? 'text-amber-300' : finding?.sources.length ? 'text-emerald-300' : 'text-gray-400'}`}>{label}</p>}
        {problem && <p className="m-0 text-amber-200">{displayResearchIssue(problem)}</p>}
        {text && <p className="m-0 whitespace-pre-wrap">{text}</p>}
        <a href={source.url} onClick={event => openSource(event, source.url)} target="_blank" rel="noopener noreferrer"
          className="text-indigo-300 underline">{displayResearchSourceTitle(source).replace(/ \(Link ungeprüft\)$/, '')}</a>
        {finding?.sources.filter(citation => researchSourceAddress(citation.url) !== sourceAddress).map(citation =>
          <p key={citation.url} className="m-0"><span className="text-gray-400">Beleg </span>
            <a href={citation.url} onClick={event => openSource(event, citation.url)} target="_blank" rel="noopener noreferrer"
              className="text-indigo-300 underline">{citation.title}</a></p>)}
      </li>;
    })}
  </ul>;
}

export function AssetResearchIndicator({ status, now }: { status?: AssetResearchStatus; now: number }) {
  const reusable = researchIsReusable(status, now);
  return <p data-testid="asset-research-status" className={`m-0 min-w-0 break-words text-xs ${reusable ? 'text-sky-200' : 'text-gray-400'}`}>
    {status?.startupRefresh?.state === 'searching' ? 'Online-Recherche wird ausgeführt.'
      : status?.startupRefresh?.state === 'queued' ? 'Die Recherche beim App-Start wartet auf ihren Start.'
      : status?.startupRefresh?.state === 'failed' ? `Aktualisierung beim App-Start fehlgeschlagen. ${status.startupRefresh.error ?? ''} Bisherige Suchdaten bleiben erhalten.`
      : reusable
      ? `Erfolgreich geladen am ${formatSyncTime(status!.fetchedAt)} · Wird bis ${formatSyncTime(status!.expiresAt)} wiederverwendet (24 Stunden).`
      : status ? 'Keine erfolgreichen Suchdaten der letzten 24 Stunden verfügbar. Wird ohne KI bei der Analyse geladen.'
        : 'Status der gespeicherten Online-Recherche nicht verfügbar.'}
  </p>;
}
type DocumentStatus = import('../../../../utils/portfolioAnalysis').PrimaryDocumentStatus;
export function primaryFreshnessNeedsCheck(status: DocumentStatus | undefined, risk: FundamentalRiskAssessment | undefined, now: number) {
  const checkedAt = status?.freshnessCheckedAt ? Date.parse(status.freshnessCheckedAt) : NaN;
  const recent = Number.isFinite(checkedAt) && checkedAt <= now && now - checkedAt < 24 * 60 * 60 * 1000;
  const coverageOpen = status?.freshnessCheckSucceeded === true && recent
    && (status.freshnessCoverage === 'sec-no-periodic-reports' || status.freshnessCoverage === 'sec-prospectus-incomplete' || status.freshnessCoverage === 'period-comparison-incomplete');
  return status?.freshnessSupported === true && status.publicationCheckVerified === false
    && !status.newerReportAvailable && !risk?.primaryDocumentsChanged && !coverageOpen;
}
export function PrimaryDocumentsIndicator({ risk, now, status, openSource, onReload, onCheck, checking = false, disabled, loading, forceReload }: { risk: FundamentalRiskAssessment; now: number; status?: DocumentStatus; openSource: (event: React.MouseEvent<HTMLAnchorElement>, url: string) => void; onReload: () => void; onCheck?: () => void; checking?: boolean; disabled: boolean; loading: boolean; forceReload: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const checkedAt = risk.primaryDocumentsCheckedAt ? Date.parse(risk.primaryDocumentsCheckedAt) : NaN;
  const loadedAt = status?.loadedAt ? Date.parse(status.loadedAt) : NaN;
  const freshnessCheckedAt = status?.freshnessCheckedAt ? Date.parse(status.freshnessCheckedAt) : NaN;
  const current = !!(status?.sources ?? risk.primaryDocuments)?.length && !!status && status.publicationCheckVerified !== false && !status.newerReportAvailable && Number.isFinite(freshnessCheckedAt) && freshnessCheckedAt <= now
    && now - freshnessCheckedAt < 24 * 60 * 60 * 1000;
  const remainingMinutes = Math.max(0, Math.ceil((freshnessCheckedAt + 24 * 60 * 60 * 1000 - now) / 60000));
  const checkWithinWindow = Number.isFinite(freshnessCheckedAt) && freshnessCheckedAt <= now && now - freshnessCheckedAt < 24 * 60 * 60 * 1000;
  const validity = checkWithinWindow ? `${status?.freshnessCheckSucceeded === false ? 'nächster automatischer Versuch' : 'erneute Prüfung'} bei App-Start oder Analyse nach ${Math.floor(remainingMinutes / 60)} Std. ${String(remainingMinutes % 60).padStart(2, '0')} Min.` : 'erneute Prüfung bei App-Start oder Analyse fällig';
  const newReportAwaitingReview = risk.primaryDocumentsChanged === true;
  const reportVersionAvailable = status?.newerReportAvailable === true;
  const treasuryAuctions = status?.freshnessMethod === 'treasury-auctions';
  const publicationCheckUnverified = primaryFreshnessNeedsCheck(status, risk, now);
  const noPeriodicReports = status?.freshnessCoverage === 'sec-no-periodic-reports' && status.freshnessCheckSucceeded === true && checkWithinWindow;
  const prospectusIncomplete = status?.freshnessCoverage === 'sec-prospectus-incomplete' && status.freshnessCheckSucceeded === true && checkWithinWindow;
  const periodComparisonIncomplete = status?.freshnessCoverage === 'period-comparison-incomplete' && status.freshnessCheckSucceeded === true && checkWithinWindow;
  const documents = (status?.sources ?? risk.primaryDocuments ?? []).filter(source => source && typeof source.url === 'string' && typeof source.title === 'string');
  return <section aria-label="Primärberichte" className="my-3 min-w-0 rounded border border-white/10 bg-slate-950/25 p-3">
    <div className="flex min-w-0 flex-col gap-2">
    <details className="group min-w-0" onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary aria-controls={`primary-documents-details-${risk.key}`} className={`flex min-w-0 cursor-pointer list-none items-center gap-2 text-sm font-semibold outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${current && !newReportAwaitingReview ? 'text-emerald-300' : 'text-amber-300'}`}>
        <Icon icon={current && !newReportAwaitingReview ? 'tick-circle' : 'refresh'} size={14} aria-hidden="true" />
        <span className="min-w-0 break-words">Primärberichte: {loading && forceReload ? 'wird ausgeführt'
            : reportVersionAvailable ? treasuryAuctions ? 'Auktionsunterlagen verfügbar · neu laden' : status?.freshnessMethod === 'trade-republic-kid' ? 'geändertes Basisinformationsblatt · neu laden' : status?.freshnessMethod === 'financialfilings' ? 'möglicherweise neuere Berichte gefunden' : (status?.freshnessMethod === 'ishares' || status?.freshnessMethod === 'vanguard') ? 'neue oder geänderte Unterlagen · neu laden' : 'neuer Bericht verfügbar · neu laden'
              : newReportAwaitingReview ? 'Berichte geladen · Risikoprüfung ausstehend'
                : noPeriodicReports || prospectusIncomplete ? 'SEC-Verzeichnis geprüft · Prospektaktualität offen'
                : periodComparisonIncomplete ? 'Periodenabgleich durchgeführt · Abdeckung offen'
                : publicationCheckUnverified ? 'Aktualität prüfen'
                  : current ? treasuryAuctions ? 'Auktionsverzeichnis abgeglichen' : status?.freshnessMethod === 'trade-republic-kid' ? 'Basisinformationsblatt bei Trade Republic abgeglichen' : 'geladen · aktuell' : documents.length ? 'geladen · Aktualität offen' : 'keine Berichte geladen'}</span>
        <Icon icon="chevron-right" size={12} aria-hidden="true" className="ml-auto shrink-0 text-gray-500 transition-transform group-open:rotate-90" />
      </summary>
    </details>
    <div className="flex min-w-0 flex-wrap gap-2">
    <Button small icon="refresh" loading={checking} disabled={disabled || loading || checking || status?.freshnessSupported === false || !documents.length} aria-label="Aktualität der Primärberichte prüfen" onClick={onCheck}>
      Aktualität prüfen
    </Button>
    <Button className="max-w-full" small icon={loading ? <Spinner size={14} aria-hidden="true" /> : 'refresh'} disabled={disabled || loading} aria-label="Primärberichte neu laden" onClick={onReload}>
      {loading ? 'Berichte werden geladen' : 'Berichte neu laden'}
    </Button>
    </div>
    </div>
      <div id={`primary-documents-details-${risk.key}`} hidden={!expanded} className="mt-2 min-w-0 space-y-2 border-t border-white/10 pt-2">
        {status?.freshnessMethod === 'trade-republic-kid' && <p className="m-0 text-xs text-gray-400">Der Abgleich bei Trade Republic umfasst das Basisinformationsblatt. Die Aktualität von Prospekt und Jahresbericht bleibt offen.</p>}
        {(treasuryAuctions || status?.freshnessMethod === 'financialfilings' || status?.freshnessMethod === 'ishares' || status?.freshnessMethod === 'vanguard') && <div className={treasuryAuctions ? 'space-y-1 text-xs text-gray-400' : 'space-y-1 text-xs text-amber-200'}>
          <p className="m-0">{treasuryAuctions ? 'Der Abgleich umfasst die im offiziellen Verzeichnis geführte Ankündigung und das Ergebnis der jüngsten Auktion für diese Anleihe.' : status?.freshnessMethod === 'ishares' ? 'iShares-Dokumentenverzeichnis und geladene PDFs abgeglichen.' : status?.freshnessMethod === 'vanguard' ? 'Vanguard-Dokumentenverzeichnis und geladene PDFs abgeglichen.' : 'Berichtsverzeichnis von FinancialFilings abgefragt.'}</p>
          {status?.freshnessCoverage === 'period-comparison-incomplete' && <p className="m-0">Verglichen wurden Berichte mit neuerem Periodenende. Änderungen innerhalb derselben Periode und die Vollständigkeit der Anbieterabdeckung bleiben offen.</p>}
          {status?.discoveredReports?.map(source => <p className="m-0 break-all" key={source.url}><a href={source.url} onClick={event => openSource(event, source.url)} target="_blank" rel="noopener noreferrer" className="text-indigo-300 underline">{source.title}</a></p>)}
        </div>}
        {newReportAwaitingReview
          ? <p className="m-0 text-xs text-amber-200">Berichte wurden neu geladen. Die inhaltliche Risikoprüfung steht noch aus; bitte „Risiken neu prüfen“ wählen.</p>
          : reportVersionAvailable
            ? <p className="m-0 text-xs text-amber-200">{treasuryAuctions ? 'Das Verzeichnis führt noch nicht geladene Auktionsunterlagen. Bitte die Berichte neu laden und danach die Risiken erneut prüfen.' : status?.freshnessMethod === 'trade-republic-kid' ? 'Trade Republic liefert ein abweichendes Basisinformationsblatt. Bitte die Berichte neu laden und danach die Risiken erneut prüfen.' : status?.freshnessMethod === 'financialfilings' ? status.freshnessCoverage === 'period-comparison-incomplete' ? 'Der Anbieter meldet möglicherweise neuere Berichte. „Berichte neu laden“ prüft Emittent und Berichtsperiode im Dokument. Danach die Risiken erneut prüfen.' : 'Der Anbieter meldet möglicherweise neuere Berichte. Die Treffer müssen geprüft werden und werden noch nicht automatisch übernommen.' : (status?.freshnessMethod === 'ishares' || status?.freshnessMethod === 'vanguard') ? 'Der Anbieter führt noch nicht geladene oder geänderte Unterlagen. Bitte die Berichte neu laden und danach die Risiken erneut prüfen.' : 'Ein neuer Bericht ist verfügbar. Bitte die Berichte neu laden und danach die Risiken erneut prüfen.'}</p>
            : prospectusIncomplete
              ? <p className="m-0 text-xs text-amber-200">Neuere SEC-Veröffentlichungen konnten dem Wertpapier nicht eindeutig zugeordnet werden. Die Aktualität der geladenen Prospekte bleibt offen.</p>
            : noPeriodicReports
              ? <p className="m-0 text-xs text-amber-200">Im SEC-Verzeichnis wurden noch keine regelmäßigen Geschäftsberichte gefunden. Der geladene Prospekt ist dort verzeichnet; mögliche Änderungen am Prospekt wurden nicht automatisch geprüft.</p>
            : periodComparisonIncomplete
              ? <p className="m-0 text-xs text-amber-200">Der Periodenabgleich wurde durchgeführt. Es wurden keine Berichte mit neuerem Periodenende gefunden. Eine erneute Prüfung derselben Daten schließt die verbleibenden Abdeckungslücken nicht.</p>
            : publicationCheckUnverified
              ? <p className="m-0 text-xs text-amber-200">{status?.freshnessCheckSucceeded === false ? `Der letzte Abgleich ist fehlgeschlagen.${status.freshnessError ? ` ${status.freshnessError}` : ''} Eine manuelle Wiederholung ist möglich.` : 'Für diese Berichte liegt kein gültiger Abgleich vor. Bitte die Aktualität prüfen.'}</p>
          : status?.freshnessSupported === false
          ? <p className="m-0 text-xs text-gray-400">Ein automatischer Abgleich auf neue Berichte ist für dieses Asset noch nicht verfügbar.</p>
          : !Number.isFinite(loadedAt)
          ? <p className="m-0 text-xs text-amber-200">Kein gültiger Ladezeitpunkt der Berichtsauszüge. Bitte die Berichte neu laden; eine 24-Stunden-Prüffrist lässt sich nicht bestimmen.</p>
          : null}
        <div className="text-xs text-gray-400">
          <p className="m-0">Aktualität zuletzt geprüft: {Number.isFinite(freshnessCheckedAt) ? <>{formatSyncTime(new Date(freshnessCheckedAt).toISOString())} · {status?.freshnessCheckSucceeded === false ? 'Prüfung fehlgeschlagen · ' : ''}{validity}</> : status?.freshnessSupported === false ? 'automatischer Abgleich nicht verfügbar' : 'noch nicht erfolgreich geprüft'}</p>
          <p className="m-0">{documents.length > 1 ? 'Ältester geladener Berichtsstand' : 'Bericht zuletzt geladen'}: {Number.isFinite(loadedAt) ? formatSyncTime(new Date(loadedAt).toISOString()) : 'nicht verfügbar'}</p>
          <p className="m-0">Risiken zuletzt geprüft: {Number.isFinite(checkedAt) ? formatSyncTime(new Date(checkedAt).toISOString()) : 'nicht verfügbar'}</p>
        </div>
        {documents.length
          ? <div className="flex flex-wrap gap-2" aria-label="Geladene Primärberichte">
            {documents.map((source, index) => <a key={`${source.url}-${index}`} href={source.url} onClick={event => openSource(event, source.url)} target="_blank" rel="noopener noreferrer" className="text-xs text-indigo-300 underline">{source.title}</a>)}
          </div>
          : <p className="m-0 text-xs text-gray-400">Keine zugeordneten Primärberichte im Cache.</p>}
        {!!risk.primaryDocumentGaps?.length && <ul className="m-0 pl-4 text-xs text-amber-200">{risk.primaryDocumentGaps.map((gap, index) => <li key={index} className="break-words">{gap}</li>)}</ul>}
      </div>
  </section>;
}
const isBlockedRecommendation = (recommendation: Pick<AssetRecommendation, 'action' | 'executionBlocker'>) =>
  recommendation.action === 'Prüfen' || !!recommendation.executionBlocker;
const riskLabels: Record<string, string> = {
  'loss-making': 'Verlustlage', 'low-margin': 'Marge', financing: 'Finanzierung', 'going-concern': 'Fortführung',
  regulatory: 'Regulatorik', identity: 'Identität', strategy: 'Strategie', costs: 'Kosten', concentration: 'Konzentration',
  liquidity: 'Liquidität', structure: 'Struktur', currency: 'Währung', valuation: 'Bewertung', credit: 'Bonität',
  terms: 'Bedingungen', seniority: 'Rang', protocol: 'Protokoll', custody: 'Verwahrung', underwriting: 'Versicherungstechnik',
  solvency: 'Solvenz',
};
const riskLineLabels: Record<string, string> = {
  'loss-making': 'Gewinn oder Verlust', 'low-margin': 'Marge', financing: 'Finanzierung', 'going-concern': 'Fortführung',
  regulatory: 'Regulatorische Risiken', identity: 'Instrument und Emittent', strategy: 'Strategie', costs: 'Kosten',
  concentration: 'Konzentration', liquidity: 'Liquidität', structure: 'Struktur', currency: 'Währung', valuation: 'Bewertung',
  credit: 'Bonität', terms: 'Bedingungen', seniority: 'Rang', protocol: 'Protokoll', custody: 'Verwahrung',
  underwriting: 'Versicherungstechnik', solvency: 'Solvenz',
};
const metricPrefixes = ['Periodengewinn:', 'Periodenergebnis:', 'operative Marge:', 'Liquidität:', 'Fälligkeiten:', 'Combined Ratio:', 'Solvenzquote:', 'debt-maturities:'];
export function RiskReview({ risk, openSource, onRefreshRisk, refreshDisabled, checkStatus, reviewPending = false, primaryDocumentsStep, notReviewed = false }: { risk: FundamentalRiskAssessment;
  openSource: (event: React.MouseEvent<HTMLAnchorElement>, url: string) => void; onRefreshRisk?: () => void; refreshDisabled?: boolean; checkStatus?: string; reviewPending?: boolean;
  primaryDocumentsStep?: React.ReactNode; notReviewed?: boolean }) {
  const material = new Set(risk.materialRisks.map(item => riskLineLabels[item] ?? item));
  const structural = new Set(risk.structuralRisks?.map(item => riskLineLabels[item] ?? item) ?? []);
  const lines = risk.rationale.split('\n').map(line => line.trim()).filter(Boolean);
  const lineLabel = (line: string) => line.slice(0, line.indexOf(':'));
  const isStructuralFinding = (line: string) => structural.has(lineLabel(line))
    || (risk.structuralRisks?.includes('structure') === true && /(?:Produkt)?struktur|Gegenparteien/i.test(lineLabel(line)));
  const materialFindings = lines.filter(line => material.has(lineLabel(line)));
  const metrics = lines.filter(line => metricPrefixes.some(prefix => line.startsWith(prefix))
    && !/keine .*textstelle|nicht (?:belegt|gefunden|verfügbar)|fehlt|ungeklärt/i.test(line));
  const reviewedResidual = lines.filter(line => line.toLocaleLowerCase('de-DE').includes(': geprüfte restunsicherheit')
    || (risk.decisionReadiness === 'reviewed-uncertainty' && lineLabel(line) === 'Regulatorische Risiken' && /: offen\b/i.test(line))
    || (risk.decisionReadiness === 'reviewed-uncertainty' && lineLabel(line) === 'Fortführung' && /: offen\b/i.test(line)));
  const explicitFinding = (line: string) => /:\s*(?:Risiko belegt|kein wesentliches Risiko belegt)\s*\(/i.test(line);
  const open = lines.filter(line => !materialFindings.includes(line) && !metrics.includes(line) && !reviewedResidual.includes(line)
    && !isStructuralFinding(line) && !explicitFinding(line)
    && (/^Konkreter Datenblocker:|^Primärdokument konnte nicht/i.test(line) || /: offen\b/i.test(line) || /keine .*textstelle|nicht (?:belegt|gefunden|verfügbar)|fehlt|ungeklärt/i.test(line)));
  const verified = lines.filter(line => !materialFindings.includes(line) && !metrics.includes(line)
    && !reviewedResidual.includes(line) && !open.includes(line));
  const hasMaterial = risk.materialRisks.length > 0;
  const documentsChanged = risk.primaryDocumentsChanged === true;
  const hasReviewedUncertainty = risk.decisionReadiness === 'reviewed-uncertainty';
  const requiresManualReview = !!risk.decisionBlocker
    || (!hasReviewedUncertainty && (risk.status === 'unknown' || open.length > 0));
  const showOpenAsResidual = hasReviewedUncertainty && !documentsChanged && !risk.decisionBlocker;
  const tone = notReviewed ? {
    border: 'border-amber-400/30', background: 'bg-amber-500/5', text: 'text-amber-200', icon: 'warning-sign' as const,
    title: checkStatus ? 'Wird bearbeitet' : 'Noch nicht geprüft',
  } : documentsChanged ? {
    border: 'border-red-400/35', background: 'bg-red-500/5', text: 'text-red-300', icon: 'error' as const,
    title: 'Neue Risikoprüfung erforderlich',
  } : requiresManualReview ? {
    border: 'border-red-400/35', background: 'bg-red-500/5', text: 'text-red-300', icon: 'error' as const,
    title: risk.decisionBlocker ? 'Konkreter Datenblocker' : 'Geprüft · offene Punkte',
  } : hasMaterial ? {
    border: 'border-amber-400/30', background: 'bg-amber-500/5', text: 'text-amber-200', icon: 'warning-sign' as const,
    title: hasReviewedUncertainty ? 'Wesentliche Risiken · geprüfte Restunsicherheit' : 'Wesentliche Risiken',
  } : risk.decisionReadiness === 'reviewed-uncertainty' ? {
    border: 'border-amber-400/30', background: 'bg-amber-500/5', text: 'text-amber-200', icon: 'warning-sign' as const,
    title: 'Geprüft mit Restunsicherheit',
  } : {
    border: 'border-emerald-400/30', background: 'bg-emerald-500/5', text: 'text-emerald-300', icon: 'tick-circle' as const,
    title: 'Keine wesentlichen Risiken belegt',
  };
  return <section aria-label="Unternehmens- und Produktrisiken" className={`my-3 min-w-0 overflow-hidden rounded-lg border ${tone.border} ${tone.background}`}>
    <div className="flex min-w-0 flex-wrap items-start justify-between gap-2 border-b border-white/10 px-3 py-2.5">
      <div className="min-w-0">
        <p className="m-0 text-[11px] font-semibold uppercase tracking-wide text-gray-400">Unternehmens- und Produktrisiken</p>
        <p className={`mb-0 mt-1 flex items-center gap-1.5 text-sm font-bold ${tone.text}`}>
          <Icon icon={tone.icon} size={14} aria-hidden="true" /> {tone.title}
        </p>
      </div>
    </div>
    {primaryDocumentsStep}
    {checkStatus && <div role="status" data-testid={`asset-risk-loading-${risk.key}`} className="mx-3 mb-0 mt-2 flex items-center gap-2 rounded border border-sky-400/25 bg-sky-500/10 px-2.5 py-2 text-xs text-sky-200">
      <Spinner size={14} /> {checkStatus}
    </div>}
    {reviewPending && <div role="status" className="mx-3 mb-0 mt-2 rounded border border-amber-400/30 bg-amber-500/10 px-2.5 py-2 text-xs text-amber-200">
      Berichtsauszug neu geladen. Die SpaceX-Margenprüfung steht noch aus. Bitte hier „Risiken neu prüfen“ wählen.
    </div>}
    {notReviewed && !checkStatus && <p className="mx-3 mb-0 mt-2 text-xs text-gray-300">Für dieses Asset liegt noch keine inhaltliche Prüfung der Unternehmens- und Produktrisiken vor.</p>}
    {!notReviewed && !!open.length && <div className="mx-3 mb-0 mt-2 rounded border border-amber-400/25 bg-amber-950/15 p-2.5 text-xs text-gray-200" aria-label={showOpenAsResidual ? 'Geprüfte Restunsicherheit' : 'Offene Prüfpunkte'}>
      <p className="m-0 font-bold text-amber-200">{showOpenAsResidual ? 'Geprüfte Restunsicherheit' : 'Offene Punkte'}</p>
      <ul className="mb-0 mt-1.5 space-y-1 pl-4">{open.map(line => <li key={line} className="break-words">{line}</li>)}</ul>
    </div>}
    {!notReviewed && reviewedResidual.some(line => line.startsWith('Primärberichte:')) && <p className="mx-3 mb-0 mt-2 text-xs text-amber-200">Ältere Berichte konnten nicht erneut geladen werden; ihre gespeicherten Stände wurden geprüft. Details stehen unter „Befunde anzeigen“.</p>}
    {!notReviewed && documentsChanged && <p role="status" className="mx-3 mb-0 mt-2 rounded border border-amber-400/25 bg-amber-500/5 px-2.5 py-2 text-xs text-amber-200">
      Seit der letzten inhaltlichen Risikoprüfung haben sich Primärberichte geändert. Der gespeicherte Befund bleibt sichtbar, ist aber bis zur erneuten Prüfung nicht aktuell.
    </p>}
    {(hasMaterial || risk.structuralRisks?.length) && <div className="flex flex-wrap gap-1.5 px-3 pt-3" aria-label="Risikokategorien">
      {risk.materialRisks.map(item => <span key={item} className="rounded-full border border-amber-400/35 bg-amber-500/10 px-2 py-1 text-[11px] font-bold text-amber-200">
        <Icon icon="warning-sign" size={10} aria-hidden="true" /> {riskLabels[item] ?? item}
      </span>)}
      {risk.structuralRisks?.map(item => <span key={item} className="rounded-full border border-sky-400/30 bg-sky-500/10 px-2 py-1 text-[11px] text-sky-200">
        {riskLabels[item] ?? item} · strukturell
      </span>)}
    </div>}
    {!notReviewed && <details className="group px-3 py-2.5 text-xs text-gray-300">
      <summary className="cursor-pointer select-none font-semibold text-gray-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400">
        Befunde anzeigen
      </summary>
      <div className="mt-3 space-y-3">
        {!!materialFindings.length && <div className="rounded border border-amber-400/25 bg-amber-950/15 p-2.5">
          <p className="m-0 font-bold text-amber-200">Bedeutung für die Entscheidung</p>
          <p className="mb-1 mt-1 text-gray-300">Bei Kaufen, Halten, Verkaufen und der Positionsgröße berücksichtigen; kein automatischer Handelsblocker.</p>
          <ul className="mb-0 mt-1.5 space-y-1 pl-4 text-gray-200">{materialFindings.map(line => <li key={line} className="break-words">{line}</li>)}</ul>
        </div>}
        {!!reviewedResidual.length && <div className="rounded border border-amber-400/20 bg-amber-950/15 p-2.5">
          <p className="m-0 font-bold text-amber-200">Geprüfte Restunsicherheiten</p>
          <ul className="mb-0 mt-1.5 space-y-1 pl-4">{reviewedResidual.map(line => <li key={line} className="break-words">{line}</li>)}</ul>
        </div>}
        {!!metrics.length && <div>
          <p className="m-0 font-bold text-white">Belegte Kennzahlen</p>
          <div className="mt-1.5 grid grid-cols-1 gap-1.5 sm:grid-cols-2">{metrics.map(line => <p key={line} className="m-0 rounded border border-white/10 bg-slate-950/35 p-2 break-words">{line}</p>)}</div>
        </div>}
        {!!verified.length && <div>
          <p className="m-0 font-bold text-emerald-300">Weitere geprüfte Befunde</p>
          <ul className="mb-0 mt-1.5 space-y-1 pl-4">{verified.map(line => <li key={line} className="break-words">{line}</li>)}</ul>
        </div>}
      </div>
    </details>}
    {onRefreshRisk && <div className="px-3 pb-3 pt-2">
      <Button small icon="refresh" disabled={refreshDisabled} onClick={onRefreshRisk}
        aria-label={`Unternehmens- und Produktrisiken für Asset ${risk.key} ${notReviewed ? 'prüfen' : 'neu prüfen'}`}>{notReviewed ? 'Risiken prüfen' : 'Risiken neu prüfen'}</Button>
    </div>}
  </section>;
}
const isCostBlockedHold = (recommendation: AssetRecommendation) => {
  if (recommendation.action !== 'Halten' || recommendation.executionBlocker !== 'independent') return false;
  const explanation = [recommendation.rationale, recommendation.tradeCheck?.costs, recommendation.tradeCheck?.conclusion,
    ...(recommendation.warnings ?? [])].filter(Boolean).join(' ');
  return /Gebühr.{0,80}(?:Wert übersteigt|höher als (?:der )?Wert|Restwert aufzehrt)|(?:Netto|Vollverkaufs?)erlös.{0,30}(?:−|-)\s?\d|kostenpflichtigen Kleinverkauf vermeiden|Verkauf(?:s)?kosten.{0,80}(?:Restwert|Wert).{0,40}(?:übersteig|aufzehr)|Verkauf.{0,60}(?:unwirtschaftlich|aus Kostengründen)|Kosten.{0,60}(?:Verkauf|Trade).{0,40}(?:blockiert|vermeiden|nicht sinnvoll)/i.test(explanation);
};
const isStrategicUnblockedHold = (recommendation: AssetRecommendation) => {
  if (recommendation.action !== 'Halten' || recommendation.executionBlocker !== 'independent') return false;
  const explanation = [recommendation.rationale, recommendation.tradeCheck?.costs, recommendation.tradeCheck?.taxes,
    recommendation.tradeCheck?.conclusion, ...(recommendation.warnings ?? [])].filter(Boolean).join(' ');
  return /keine belegte aktuelle Unverkäuflichkeit|(?:Gebühr|Kosten).{0,80}(?:verhindern|blockieren).{0,30}(?:Verkauf|Trade).{0,20}nicht/i.test(explanation)
    && /strategisch|lang(?:em|er) Horizont|Aufwärtspotenzial|Timingvorteil|unsicher(?:en|es) (?:Zwölfmonats)?modell/i.test(explanation);
};
const compareRecommendations = (a: Pick<AssetRecommendation, 'action' | 'executionBlocker'>, b: Pick<AssetRecommendation, 'action' | 'executionBlocker'>) =>
  Number(isBlockedRecommendation(b)) - Number(isBlockedRecommendation(a)) || actionOrder[a.action] - actionOrder[b.action];

export function comparableAnalysisSnapshot(value: string): string {
  try {
    const parsed = JSON.parse(value) as { positions?: AnalysisPosition[]; openOrderAssets?: OpenOrderAnalysisAsset[]; profile?: unknown; investorContext?: unknown };
    const comparablePosition = (position: AnalysisPosition) => ({ ...position,
      ...(position.quote ? { quote: {
        ...position.quote, fetchedAt: undefined, convertedAt: undefined, fxFetchedAt: undefined,
      } } : {}),
    });
    const positions = parsed.positions?.map(comparablePosition);
    const orderAssets = parsed.openOrderAssets?.map(({ position, orders }) => ({ position: comparablePosition(position), orders: orders.map(orderBasis) }));
    // Refresh timestamps describe when identical values were fetched, not a changed investment decision basis.
    return JSON.stringify({ positions, profile: parsed.profile, investorContext: parsed.investorContext,
      openOrderAssets: orderAssets?.length ? orderAssets : undefined });
  } catch { return value; }
}

function tradeStatus(recommendation: AssetRecommendation) {
  const executable = recommendation.action === 'Kaufen' || recommendation.action === 'Verkaufen';
  return executable
    ? { title: `Nicht blockiert – ${recommendation.action} empfohlen`, detail: 'Der Trade ist freigegeben. Betrag, Kosten und Orderart vor der Ausführung noch einmal prüfen.', color: 'border-emerald-400/30 bg-emerald-500/10 text-emerald-200', icon: 'tick-circle' as const }
    : isDeferredRiskReview(recommendation)
      ? { title: 'Erneut analysieren', detail: 'Die Risikoprüfung wurde aktualisiert. Für eine aktuelle Handlungsempfehlung die Gesamtanalyse erneut starten.', color: 'border-amber-400/30 bg-amber-500/10 text-amber-200', icon: 'warning-sign' as const }
    : isCostBlockedHold(recommendation)
      ? { title: 'Halten – Verkauf aus Kostengründen blockiert', detail: 'Halten ist die aktuelle Entscheidung. Ein Verkauf ist wirtschaftlich nicht sinnvoll, weil seine Gebühren den Positionswert beziehungsweise Erlös aufzehren.', color: 'border-indigo-400/30 bg-indigo-500/10 text-indigo-200', icon: 'pause' as const }
    : isStrategicUnblockedHold(recommendation)
      ? { title: 'Halten – strategische Entscheidung', detail: 'Die Analyse entscheidet sich gegen den Modelltrade, nennt aber keinen konkreten Ausführungsblocker. Risiken und offene Punkte bleiben zu beachten.', color: 'border-indigo-400/30 bg-indigo-500/10 text-indigo-200', icon: 'pause' as const }
    : recommendation.executionBlocker === 'independent'
      ? { title: 'Blockiert – eigener Prüfgrund', detail: 'Dieser Trade bleibt unabhängig von der Finanzierung gesperrt. Der konkrete Grund steht in der Empfehlung.', color: 'border-red-400/30 bg-red-500/10 text-red-200', icon: 'ban-circle' as const }
      : recommendation.executionBlocker === 'funding-only'
        ? { title: 'Nur Finanzierung offen', detail: 'Das Asset ist grundsätzlich geeignet. FinPal berechnet den Trade ohne zurückgestellte Verkaufserlöse neu.', color: 'border-sky-400/30 bg-sky-500/10 text-sky-200', icon: 'changes' as const }
        : recommendation.executionBlocker === 'scale-only'
          ? { title: 'Nur Größenprüfung offen', detail: 'Richtung und Produkt sind grundsätzlich geeignet. Betrag und Zielquote werden kleiner neu berechnet.', color: 'border-sky-400/30 bg-sky-500/10 text-sky-200', icon: 'horizontal-distribution' as const }
          : recommendation.action === 'Prüfen'
            ? { title: 'Blockiert – Prüfbedarf', detail: 'Vor einem Trade muss der in der Empfehlung genannte offene Punkt geklärt werden.', color: 'border-amber-400/30 bg-amber-500/10 text-amber-200', icon: 'warning-sign' as const }
            : { title: 'Kein Modelltrade vorgesehen', detail: 'Halten ist die aktuelle Entscheidung; es besteht kein gesondert ausgewiesener Ausführungsblocker.', color: 'border-white/15 bg-white/5 text-gray-300', icon: 'pause' as const };
}

const isDeferredRiskReview = (recommendation: AssetRecommendation) =>
  recommendation.action === 'Prüfen' && !recommendation.executionBlocker && recommendation.rationale === RISK_REVIEW_DEFERRED_RATIONALE;

function recommendationCategory(recommendation: AssetRecommendation, risk?: FundamentalRiskAssessment, freshnessBlocked = false) {
  const incompleteRisk = !!risk && (risk.primaryDocumentsChanged === true
    || (risk.status === 'unknown' && risk.decisionReadiness !== 'reviewed-uncertainty'
      && (!!risk.primaryDocumentsCheckedAt || isDeferredRiskReview(recommendation))));
  const deferred = isDeferredRiskReview(recommendation) && !incompleteRisk;
  const riskBlocked = !!assetDataBlocker(risk) || incompleteRisk;
  const blocked = freshnessBlocked || riskBlocked
    || (isBlockedRecommendation(recommendation) && !deferred && !isCostBlockedHold(recommendation) && !isStrategicUnblockedHold(recommendation));
  return { blocked, deferred: deferred && !blocked, incompleteRisk, riskBlocked };
}
export function AssetRecommendationStatus({ recommendation, assetName, risk, freshnessBlocked = false, reportsNeedReload = false, searchDataMissing = false }: { recommendation: AssetRecommendation; assetName: string; risk?: FundamentalRiskAssessment; freshnessBlocked?: boolean; reportsNeedReload?: boolean; searchDataMissing?: boolean }) {
  const { blocked, deferred, incompleteRisk } = recommendationCategory(recommendation, risk, freshnessBlocked || reportsNeedReload || searchDataMissing);
  const status = searchDataMissing
    ? { title: 'Blockiert – aktuelle Suchdaten fehlen', detail: MISSING_ONLINE_RESEARCH }
    : risk?.onlineResearchMissing
    ? { title: 'Blockiert – erneute Analyse erforderlich', detail: 'Die gespeicherte Entscheidung wurde ohne aktuelle Suchdaten blockiert.' }
    : reportsNeedReload
    ? { title: 'Blockiert – neue oder geänderte Primärberichte', detail: 'Vor der Analyse zuerst die neuen oder geänderten Berichte laden.', color: 'text-red-400', icon: 'ban-circle' as const }
    : freshnessBlocked
    ? { title: 'Blockiert – Aktualität der Primärberichte offen', detail: 'Vor einer Handlungsempfehlung die Aktualität der Primärberichte prüfen. Die gespeicherte Empfehlung kann veraltet sein.', color: 'text-red-400', icon: 'ban-circle' as const }
    : risk?.decisionBlocker
      ? { title: 'Blockiert – konkreter Datenblocker', detail: risk.decisionBlocker.reason }
    : incompleteRisk
      ? { title: 'Blockiert – Risikoprüfung unvollständig', detail: 'Die offenen Punkte stehen in der Risikoprüfung. Sobald sie geklärt sind, kann die Empfehlung neu berechnet werden.' }
    : tradeStatus(recommendation);
  const label = deferred ? 'Erneut analysieren' : blocked ? 'Blockiert' : recommendation.action;
  return <Tooltip hoverOpenDelay={0} content={<span className="block max-w-xs text-xs"><strong>Handelsstatus: {status.title}</strong><br />{status.detail}</span>}>
    <span tabIndex={0} aria-label={`${label} – Handelsstatus für ${assetName}`} className={`cursor-help text-xs font-bold outline-none focus:underline ${blocked ? 'text-red-400' : recommendation.action === 'Kaufen' ? 'text-emerald-400' : recommendation.action === 'Verkaufen' ? 'text-red-400' : 'text-indigo-300'}`}>
      {label}
    </span>
  </Tooltip>;
}

type AIConnectionSettingsProps = {
  provider: 'chatgpt' | 'api'; setProvider: (provider: 'chatgpt' | 'api') => void;
  reasoningEffort: import('../../../../utils/portfolioAnalysis').ReasoningEffort; setReasoningEffort: (value: import('../../../../utils/portfolioAnalysis').ReasoningEffort) => void;
  busy: boolean; secureStorage: boolean; chatGpt: ChatGptStatus; models: ChatGptModel[]; model: string;
  selectModel: (model: string) => void; signIn: (clientId?: string) => void; signingIn: boolean;
  signOut: () => void; cancelSignIn: () => void; hasKey: boolean; apiKey: string; setApiKey: (value: string) => void;
  saveApiKey: () => void; forgetApiKey: () => void; openUsage: (event: React.MouseEvent<HTMLAnchorElement>) => void;
};

export function AIConnectionSettings(props: AIConnectionSettingsProps) {
  const { provider, setProvider, reasoningEffort, setReasoningEffort, busy, secureStorage, chatGpt, models, model, selectModel, signIn, signingIn,
    signOut, cancelSignIn, hasKey, apiKey, setApiKey, saveApiKey, forgetApiKey, openUsage } = props;
  return <div data-testid="ai-connection-settings" className="min-w-0 space-y-4 p-4">
    <label className="block text-xs text-gray-300">KI-Zugang
      <select className={`${inputClass} mt-1`} style={{ colorScheme: 'dark' }} value={provider} disabled={busy} onChange={e => setProvider(e.target.value as 'chatgpt' | 'api')}>
        <option value="chatgpt">ChatGPT Plus / Pro</option><option value="api">OpenAI API (separat kostenpflichtig)</option>
      </select>
    </label>
    {provider === 'chatgpt' && chatGpt.connected && <label className="block text-xs text-gray-300">ChatGPT-Modell
      <select className={`${inputClass} mt-1`} style={{ colorScheme: 'dark' }} value={model} disabled={busy} onChange={e => selectModel(e.target.value)}>
        {!models.length && <option value="">Keine Modelle verfügbar</option>}
        {models.map(m => <option key={m.slug} value={m.slug}>{m.displayName}</option>)}
      </select>
    </label>}
    <label className="block text-xs text-gray-300">Reasoning-Aufwand
      <select className={`${inputClass} mt-1`} style={{ colorScheme: 'dark' }} value={reasoningEffort} disabled={busy} onChange={e => setReasoningEffort(e.target.value as import('../../../../utils/portfolioAnalysis').ReasoningEffort)}>
        <option value="low">Niedrig</option><option value="medium">Mittel</option><option value="high">Hoch</option>
      </select>
      <span className="mt-1 block text-gray-400">Höherer Aufwand kann Analysezeit und Nutzung erhöhen. Die Unterstützung hängt vom Modell ab.</span>
    </label>
    {provider === 'chatgpt' ? <div className="min-w-0 space-y-3">
      <p className="text-xs text-gray-400 m-0">Die Analyse nutzt dein bestehendes ChatGPT-Kontingent. Anmeldung und Freigabe erfolgen im Browser. Webrecherche hängt von Modell und Kontofreigabe ab.</p>
      <p className="text-xs text-gray-400 m-0">Für FinPal kann ein eigenes Nutzungslimit gelten. <a href="https://chatgpt.com/settings/usage" onClick={openUsage} target="_blank" rel="noopener noreferrer" className="text-indigo-300 underline">ChatGPT-Nutzung verwalten</a></p>
      {chatGpt.connected && <p className="m-0 text-sm text-emerald-300">Verbunden: {chatGpt.accounts.find(a => a.clientId === chatGpt.activeClientId)?.label}</p>}
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy || !secureStorage} onClick={() => signIn()}>{chatGpt.connected ? 'Anderes ChatGPT-Konto hinzufügen' : 'Continue with ChatGPT'}</Button>
        {chatGpt.accounts.map(account => <Button key={account.clientId} disabled={busy || !secureStorage} onClick={() => signIn(account.clientId)}>Anmelden: {account.label}</Button>)}
        {chatGpt.connected && <Button disabled={busy} onClick={signOut}>ChatGPT abmelden</Button>}
        {signingIn && <Button onClick={cancelSignIn}>Anmeldung abbrechen</Button>}
      </div>
    </div> : <div className="min-w-0 space-y-3">
      <p className="text-xs text-gray-400 m-0">API-Nutzung und Webrecherche werden separat bei OpenAI abgerechnet. Der Schlüssel wird lokal verschlüsselt gespeichert.</p>
      {hasKey && <p className="m-0 text-xs text-emerald-300">API-Schlüssel gespeichert.</p>}
      <label className="block text-xs text-gray-300">OpenAI-API-Schlüssel
        <input type="password" autoComplete="off" className={`${inputClass} mt-1`} value={apiKey} disabled={busy} onChange={e => setApiKey(e.target.value)} placeholder="sk-…" />
      </label>
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy || !secureStorage || !apiKey.trim()} onClick={saveApiKey}>Schlüssel speichern</Button>
        {hasKey && <Button disabled={busy} onClick={forgetApiKey}>Schlüssel entfernen</Button>}
      </div>
    </div>}
  </div>;
}

// Reclassify this known neutral message in older saved analyses; keep other warnings intact.
const legacyQuoteInfo = 'Die Kurse aller Positionen besitzen einen quoteAsOf-Zeitpunkt; ein fehlender Kurszeitpunkt liegt nicht vor. Die US-Schlusskurse mit Status market-closed werden nicht allein wegen Börsenschluss oder Vorbörse beanstandet.';
function AnalysisMessages({ infos = [], warnings = [] }: { infos?: string[]; warnings?: string[] }) {
  const neutralInfo = (message: string) => message.trim() === legacyQuoteInfo || isMarketClosedInfo(message) || isDescriptiveRiskInfo(message);
  const information = [...new Set([...infos, ...warnings.filter(neutralInfo)])];
  const alerts = warnings.filter(message => !neutralInfo(message));
  const [activeTab, setActiveTab] = useState<'warnings' | 'infos'>('warnings');
  const tabsId = useId().replace(/:/g, '');
  const signature = `${alerts.join('\u0000')}\u0001${information.join('\u0000')}`;
  useEffect(() => { setActiveTab('warnings'); }, [signature]);
  if (!alerts.length && !information.length) return null;
  const selectTab = (tab: 'warnings' | 'infos', focus = false) => {
    setActiveTab(tab);
    if (focus) requestAnimationFrame(() => document.getElementById(`${tabsId}-${tab}-tab`)?.focus());
  };
  const onTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    selectTab(event.key === 'ArrowLeft' || event.key === 'Home' ? 'warnings' : 'infos', true);
  };
  const tabClass = (tab: 'warnings' | 'infos') => `flex min-w-0 items-center justify-center gap-2 rounded-md px-3 py-2 text-xs font-bold transition-colors ${activeTab === tab
    ? tab === 'warnings' ? 'bg-amber-500/15 text-amber-200' : 'bg-sky-500/15 text-sky-200'
    : 'text-gray-400 hover:bg-white/5 hover:text-gray-200'}`;
  return <div className="min-w-0 rounded-lg border border-white/10 bg-slate-950/20 p-1.5">
    <div role="tablist" aria-label="Analysehinweise" className="grid min-w-0 grid-cols-2 gap-1">
      <button id={`${tabsId}-warnings-tab`} type="button" role="tab" aria-selected={activeTab === 'warnings'} aria-controls={`${tabsId}-warnings-panel`}
        tabIndex={activeTab === 'warnings' ? 0 : -1} className={tabClass('warnings')} onClick={() => selectTab('warnings')} onKeyDown={onTabKeyDown}>
        <Icon icon="warning-sign" aria-hidden="true" size={14} /><span className="truncate">Warnungen</span><span className="rounded-full bg-black/20 px-1.5 py-0.5">{alerts.length}</span>
      </button>
      <button id={`${tabsId}-infos-tab`} type="button" role="tab" aria-selected={activeTab === 'infos'} aria-controls={`${tabsId}-infos-panel`}
        tabIndex={activeTab === 'infos' ? 0 : -1} className={tabClass('infos')} onClick={() => selectTab('infos')} onKeyDown={onTabKeyDown}>
        <Icon icon="info-sign" aria-hidden="true" size={14} /><span className="truncate">Infos</span><span className="rounded-full bg-black/20 px-1.5 py-0.5">{information.length}</span>
      </button>
    </div>
    {activeTab === 'warnings' ? <section id={`${tabsId}-warnings-panel`} role="tabpanel" aria-labelledby={`${tabsId}-warnings-tab`}
      className="mt-1 rounded-md border border-amber-400/30 bg-amber-500/10 p-3 text-xs text-amber-200">
      {alerts.length ? <ul className="m-0 list-disc space-y-1 pl-5">{alerts.map((message, i) => <li key={i}>{message}</li>)}</ul>
        : <p className="m-0 text-gray-400">Keine Warnungen.</p>}
    </section> : <section id={`${tabsId}-infos-panel`} role="tabpanel" aria-labelledby={`${tabsId}-infos-tab`}
      className="mt-1 rounded-md border border-sky-400/30 bg-sky-500/10 p-3 text-xs text-sky-200">
      {information.length ? <ul className="m-0 list-disc space-y-1 pl-5">{information.map((message, i) => <li key={i}>{message}</li>)}</ul>
        : <p className="m-0 text-gray-400">Keine Infos.</p>}
    </section>}
  </div>;
}

function EltifValuation({ position, evidence }: { position?: AnalysisPosition; evidence?: NavEvidence | null }) {
  if (!position || !isEltif(position)) return null;
  const status = assessNavFreshness(evidence);
  const broker = assessQuoteFreshness(position);
  const statusText = { current: 'Innerhalb des belegten Bewertungszyklus', stale: 'Veröffentlichung überfällig', unknown: 'Ungeklärt' };
  const terms = position.eltifProductTerms;
  return <section aria-label="Brokerpreis und NAV" className="mt-3 space-y-2 text-xs">
    {terms && <div className="rounded border border-emerald-400/30 bg-emerald-500/10 p-3 text-emerald-100">
      <p className="m-0 font-bold">Produktbedingungen (Primärdokumente 2026)</p>
      <p className="m-0">Anteilsklasse {terms.shareClass}: {terms.shareClassCurrency}, nicht währungsgesichert, thesaurierend.</p>
      <p className="m-0">Bewertung und Zeichnung monatlich; Rückgabe quartalsweise mit mindestens {terms.redemptionNoticeDays} Tagen Vorlauf und erstmals nach {terms.initialRedemptionLockMonths} Monaten.</p>
      <p className="m-0">Rückgabelimit: {terms.redemptionGate}.</p>
      <p className="m-0">NAV-Veröffentlichung: {terms.navPublicationDelay}.</p>
      <p className="m-0">Empfohlene Haltedauer {terms.recommendedHoldingYears} Jahre; Risiko {terms.riskClass}/7; Verwaltungsgebühr {terms.managementFeePercent.toLocaleString('de-DE')} %; jährliche Kostenwirkung laut KID {terms.annualCostImpactPercent.toLocaleString('de-DE')} %.</p>
      <p className="m-0 font-semibold">Indikative Bewertungsgrundlage: {terms.indicativeNav.value.toLocaleString('de-DE', { minimumFractionDigits: 2 })} {terms.indicativeNav.currency}, vom Nutzer anhand der Brokeranzeige am {new Date(terms.indicativeNav.observedOn + 'T00:00:00').toLocaleDateString('de-DE')} bestätigt. Kein offiziell bestätigter NAV-Stichtag; für Planbeträge freigegeben.</p>
    </div>}
    <div className="rounded border border-sky-400/30 bg-sky-500/10 p-3 text-sky-200">
      <p className="m-0 font-bold">Brokerpreis im Portfolio</p>
      <p className="m-0">{position.price === null ? 'Unbekannt' : position.price + ' ' + position.currency} je Anteil</p>
      <p className="m-0">Letzter Tick: {formatSyncTime(position.quote?.quoteAsOf) ?? 'unbekannt'}</p>
      <p className="m-0">Brokerkursalter: {broker.brokerTickAgeHours !== undefined ? broker.brokerTickAgeHours + ' Stunden' : 'unbekannt'}. Kein Nachweis eines veralteten NAV.</p>
      <p className="m-0">Quelle: {position.quote?.source ?? 'unbekannt'}. Kein offizieller NAV-Stichtag.</p>
    </div>
    <div className={status === 'current' ? 'rounded border border-sky-400/30 bg-sky-500/10 p-3 text-sky-200' : 'rounded border border-amber-400/30 bg-amber-500/10 p-3 text-amber-200'}>
      <p className="m-0 font-bold">NAV-Aktualität: {statusText[status]}</p>
      <p className="m-0">Offizieller NAV: {evidence?.value != null ? evidence.value + ' ' + (evidence.currency ?? '(Währung unbekannt)') : 'nicht belegt'}</p>
      <p className="m-0">Bewertungsstichtag: {evidence?.valuationDate ?? 'nicht belegt'}</p>
      <p className="m-0">Veröffentlichungszyklus: {evidence?.publicationCycle ?? 'nicht belegt'}</p>
      <p className="m-0">Nächste Veröffentlichung fällig: {evidence?.nextPublicationDue ?? 'nicht belegt'}</p>
    </div>
  </section>;
}

function readModel(): string {
  try { return localStorage.getItem(ANALYSIS_MODEL_KEY) || ''; }
  catch { return ''; }
}

function readProfile(): ProfileForm {
  try {
    const saved = JSON.parse(localStorage.getItem(ANALYSIS_PROFILE_KEY) || 'null');
    return saved && Object.keys(emptyProfile).every(key => typeof saved[key] === 'string') ? saved : emptyProfile;
  } catch { return emptyProfile; }
}

export default function PortfolioAnalysis({ priceUpdatedAt, standalone = false }: { priceUpdatedAt: string | null; standalone?: boolean }) {
  const assets = useAppSelector(state => state.assets);
  const openOrders = useTradeRepublicOpenOrders(assets);
  const transactions = useAppSelector(state => state.transactions);
  const database = useAppSelector(state => state.appState.database || '');
  const { facts: investorFacts, save: saveInvestorFacts, error: investorFactsError } = useInvestorFacts(database, assets);
  const positions = buildAnalysisPositions(assets);
  const openOrderAssets = buildOpenOrderAssets(assets, openOrders.orders);
  const investorContext = buildInvestorContext(investorFacts, assets, transactions, new Set(openOrderAssets.map(entry => entry.position.id)));
  const analysisPositions = analysisAssetPositions(positions, openOrderAssets);
  const properties = assets.filter(asset => asset.type === 'RealEstate' && isCurrentlyHeldAsset(asset));
  const dispatch = useAppDispatch();
  const analysisState = useAppSelector(state => state.portfolioAnalysis);
  const { progress, startedAt, result, resultSnapshot } = analysisState;
  const executions = useAppSelector(selectRecommendationExecutions);
  const open = standalone || analysisState.open;
  const setOpen = (value: boolean) => dispatch(setAnalysisOpen(value));
  const [savedProfile, setProfile] = useState<ProfileForm>(readProfile);
  const { totalLiquidity, totalIpoReservations } = useAppSelector(selectCashTotals);
  const profile = { ...savedProfile, buyBudget: String(totalLiquidity) };
  const strategyHelpId = useId();
  const bitcoinStrategy = parseDecisionDetails(profile.bitcoinStrategy);
  const bitcoinCap = bitcoinStrategy?.bitcoinMaxWeightPercent;
  const bitcoinDecline = bitcoinStrategy?.bitcoinStressDeclinePercent;
  const validPercent = (percent?: number) => percent === undefined || percent >= 0 && percent <= 100;
  const bitcoinStress = calculateExposureStress(positions, totalLiquidity, isBitcoinResearchPosition,
    validPercent(bitcoinDecline) ? bitcoinDecline : undefined);
  const strategyInvalid = !validPercent(bitcoinCap) || !validPercent(bitcoinDecline);
  const capExceeded = bitcoinCap !== undefined && validPercent(bitcoinCap) && bitcoinStress.weightPercent !== null
    && bitcoinStress.weightPercent > bitcoinCap + 1e-8;
  const decisionDetails = parseDecisionDetails({ ...profile.bitcoinStrategy, ...profile.decisionDetails });
  const investmentProfile = (): InvestmentProfile => ({ goal: profile.goal, risk: profile.risk,
    horizonYears: Number(profile.horizonYears), buyBudget: totalLiquidity,
    ...(decisionDetails ? { decisionDetails } : {}),
  } as InvestmentProfile);
  const protectedCash = protectedCashEUR(investmentProfile());
  const [reasoningEffort, setReasoningEffortState] = useState<import('../../../../utils/portfolioAnalysis').ReasoningEffort>(() => {
    try { const value = localStorage.getItem(ANALYSIS_REASONING_KEY); return value === 'medium' || value === 'high' ? value : 'low'; } catch { return 'low'; }
  });
  const setReasoningEffort = (value: import('../../../../utils/portfolioAnalysis').ReasoningEffort) => { setReasoningEffortState(value); try { localStorage.setItem(ANALYSIS_REASONING_KEY, value); } catch { /* Storage may be unavailable. */ } };
  const [provider, setProvider] = useState<'chatgpt' | 'api'>(analysisState.provider);
  const [chatGpt, setChatGpt] = useState(emptyChatGpt);
  const [models, setModels] = useState<ChatGptModel[]>([]);
  const [model, setModel] = useState(() => readModel() || analysisState.model);
  const [apiKey, setApiKey] = useState('');
  const [connectionSettingsOpen, setConnectionSettingsOpen] = useState(false);
  const [hasKey, setHasKey] = useState(false);
  const [hasFilingsKey, setHasFilingsKey] = useState(false);
  const [filingsKey, setFilingsKey] = useState('');
  const [filingsAssetId, setFilingsAssetId] = useState('');
  const [filingsDiagnostic, setFilingsDiagnostic] = useState<import('../../../../utils/filingsDiagnostic').FilingsDiagnostic | null>(null);
  const [secureStorage, setSecureStorage] = useState(false);
  const [actionBusy, setBusy] = useState(false);
  const busy = actionBusy || progress !== null;
  const [now, setNow] = useState(Date.now);
  const analyzing = progress !== null;
  useEffect(() => {
    if (!analyzing) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [analyzing]);
  useEffect(() => {
    if (analyzing) return;
    const timer = window.setInterval(() => setNow(Date.now()), 60000);
    return () => window.clearInterval(timer);
  }, [analyzing]);
  const [signingIn, setSigningIn] = useState(false);
  const [localError, setError] = useState<string | null>(null);
  const error = localError || analysisState.error;
  const [notice, setNotice] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const [researchStatus, setResearchStatus] = useState<AssetResearchStatus[]>([]);
  const startupResearchProgress = researchStatus.find(item => item.startupRefresh)?.startupRefresh;
  const [researchErrors, setResearchErrors] = useState<Record<number, string>>({});
  const [checkingPrimaryAsset, setCheckingPrimaryAsset] = useState<number | null>(null);
  const [primaryDocumentStatus, setPrimaryDocumentStatus] = useState<import('../../../../utils/portfolioAnalysis').PrimaryDocumentStatus[]>([]);
  const researchAssets = JSON.stringify(analysisPositions
    .map(({ id, name, isin, symbol, type }) => ({ id, name, isin, symbol, type })));
  useEffect(() => {
    if (!result || !window.API.getPortfolioPrimaryDocumentStatus) return;
    let cancelled = false;
    const refresh = async () => {
      try {
        const statuses = await window.API.getPortfolioPrimaryDocumentStatus!(JSON.parse(researchAssets));
        if (!cancelled) setPrimaryDocumentStatus(statuses);
      } catch { if (!cancelled) setPrimaryDocumentStatus([]); }
    };
    void refresh();
    const timer = window.setInterval(() => { void refresh(); }, 5000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [researchAssets, result]);
  useEffect(() => {
    if (!open || !window.API.getPortfolioResearchStatus) return;
    let cancelled = false;
    const refresh = async () => {
      try {
        const statuses = await window.API.getPortfolioResearchStatus(JSON.parse(researchAssets));
        if (!cancelled) { setResearchStatus(statuses); setNow(Date.now()); }
      } catch { if (!cancelled) setResearchStatus([]); }
    };
    void refresh();
    const timer = window.setInterval((): void => { void refresh(); }, 5000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [open, researchAssets, result, analyzing, busy]);
  const snapshot = JSON.stringify({ positions, profile, priceUpdatedAt, investorContext, openOrderAssets });
  const stale = !!result && comparableAnalysisSnapshot(resultSnapshot) !== comparableAnalysisSnapshot(snapshot);
  const aiConnected = provider === 'chatgpt' ? chatGpt.connected : hasKey;
  const providerLabel = provider === 'chatgpt' ? 'ChatGPT' : 'OpenAI API';
  const modelLabel = provider === 'chatgpt' ? models.find(item => item.slug === model)?.displayName ?? (model || 'Kein Modell ausgewählt') : DEFAULT_ANALYSIS_MODEL;
  const reasoningLabel = { low: 'Niedrig', medium: 'Mittel', high: 'Hoch' }[reasoningEffort];
  const hasExecution = result?.recommendations.some(rec => executions[rec.assetId]?.status !== 'open' && executions[rec.assetId]);
  const fundingCheck = result && hasExecution ? checkPortfolioFunding({
    investorContext,
    provider, positions, profile: investmentProfile(),
    priceUpdatedAt,
  }, {
    ...result,
    recommendations: result.recommendations.filter(rec => executions[rec.assetId]?.status !== 'done').map(rec => ({
      ...rec, plannedAmountEUR: executions[rec.assetId]?.remainingEUR ?? rec.plannedAmountEUR,
    })),
  }) : result?.fundingCheck;

  async function refreshStatus() {
    if (!window.API.getPortfolioAIStatus) throw new Error('Bitte FinPal vollständig neu starten, um die KI-Anbindung zu laden.');
    const status = await window.API.getPortfolioAIStatus();
    if (!alive.current) return;
    setHasKey(status.hasApiKey); setHasFilingsKey(status.hasFilingsKey === true); setSecureStorage(status.secureStorageAvailable); setChatGpt(status.chatGpt);
    if (status.chatGpt.connected) {
      const available = await window.API.getPortfolioChatGptModels();
      if (!alive.current) return;
      const preferred = readModel() || analysisState.model;
      setModels(available);
      setModel(current => available.some(m => m.slug === preferred) ? preferred
        : available.some(m => m.slug === current) ? current : available[0]?.slug || '');
    } else { setModels([]); setModel(''); }
  }

  useEffect(() => {
    if (open) void refreshStatus().catch(e => {
      if (alive.current) setError(e instanceof Error ? e.message : 'Die KI-Verbindung konnte nicht geladen werden.');
    });
  }, [open]);

  useEffect(() => { setProvider(analysisState.provider); }, [analysisState.provider]);

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setError(null); setNotice(null);
    try { await action(); }
    catch (e) { if (alive.current) setError(e instanceof Error ? e.message : 'Die KI-Anfrage ist fehlgeschlagen.'); }
    finally { if (alive.current) { setBusy(false); setSigningIn(false); } }
  }

  function toggleOpen() {
    setOpen(!open);

  }
  function signIn(clientId?: string) {
    void run(async () => {
      setSigningIn(true);
      await window.API.signInPortfolioChatGpt(clientId);
      await refreshStatus();
    });
  }
  function selectModel(value: string) {
    setModel(value);
    try { localStorage.setItem(ANALYSIS_MODEL_KEY, value); }
    catch { setError('Die Modellauswahl konnte nicht dauerhaft gespeichert werden.'); }
  }
  function updateProfile<K extends keyof ProfileForm>(key: K, value: ProfileForm[K]) {
    const next = { ...profile, [key]: value };
    setProfile(next);
    try { localStorage.setItem(ANALYSIS_PROFILE_KEY, JSON.stringify(next)); }
    catch { setError('Die Analyse-Einstellungen konnten nicht dauerhaft gespeichert werden.'); }
  }
  function updateDecisionDetails(value?: DecisionForm) {
    const next = { ...profile };
    if (value) next.decisionDetails = value;
    else delete next.decisionDetails;
    setProfile(next);
    try { localStorage.setItem(ANALYSIS_PROFILE_KEY, JSON.stringify(next)); }
    catch { setError('Die ergänzenden Angaben konnten nicht dauerhaft gespeichert werden.'); }
  }
  function openSource(event: React.MouseEvent<HTMLAnchorElement>, url: string) {
    event.preventDefault();
    if (window.API.openPortfolioAnalysisSource) {
      void window.API.openPortfolioAnalysisSource(url).catch(() => setError('Der Quellenlink konnte nicht geöffnet werden.'));
    } else { setError('Bitte FinPal neu starten, um Quellen im Browser zu öffnen.'); }
  }

  function analyze(targetAssetId?: number) {
    void run(async () => {
      if (investorFactsError) throw new Error(investorFactsError);
      if (!profile.horizonYears.trim() || !profile.buyBudget.trim()) throw new Error('Bitte Anlagedauer und Kaufbudget angeben.');
      const currentOrders = await openOrders.refresh();
      if (!positions.length && (currentOrders?.error || (!currentOrders?.snapshot && openOrderAssets.length)))
        throw new Error(currentOrders?.error || 'Der gespeicherte Orderstand ist gerade nicht verfügbar.');
      const currentOrderAssets = currentOrders?.error ? [] : buildOpenOrderAssets(assets, currentOrders?.snapshot?.orders ?? []);
      const request = {
        provider, model, reasoningEffort, positions, priceUpdatedAt, ...(targetAssetId === undefined ? {} : { targetAssetId }),
        ...(currentOrderAssets.length ? { openOrderAssets: currentOrderAssets } : {}),
        investorContext: buildInvestorContext(investorFacts, assets, transactions, new Set(currentOrderAssets.map(entry => entry.position.id))),
        profile: investmentProfile(),
      };
      validateAnalysisRequest(request);
      if (provider === 'chatgpt' && (!chatGpt.connected || !model)) throw new Error('Bitte zuerst mit ChatGPT anmelden und ein Modell auswählen.');
      if (provider === 'api' && !hasKey) throw new Error('Bitte zuerst einen API-Schlüssel speichern.');
      localStorage.setItem(ANALYSIS_PROFILE_KEY, JSON.stringify(profile));
      // The store continues receiving progress and the result after a route change.
      await dispatch(analyzePortfolio({ request, snapshot }));
    });
  }

  function refreshForecast(assetId?: number) {
    void run(async () => {
      if (investorFactsError) throw new Error(investorFactsError);
      if (!result) throw new Error('Für die Forecast-Aktualisierung ist zuerst eine gespeicherte Analyse erforderlich.');
      if (!profile.horizonYears.trim() || !profile.buyBudget.trim()) throw new Error('Bitte Anlagedauer und Kaufbudget angeben.');
      const request = { provider, model, positions, priceUpdatedAt, investorContext,
        ...(openOrderAssets.length ? { openOrderAssets } : {}),
        profile: investmentProfile(),
      };
      validateAnalysisRequest(request);
      localStorage.setItem(ANALYSIS_PROFILE_KEY, JSON.stringify(profile));
      const refreshed = await dispatch(refreshPortfolioForecast({ request, snapshot, assetId })).unwrap();
      if (alive.current) {
        const unavailable = refreshed.unavailableAssetIds.map(id => assets.find(asset => asset.ID === id)?.name ?? `Asset ${id}`);
        setNotice(assetId === undefined
          ? `${refreshed.refreshedAssetIds.length} von ${analysisPositions.length} Forecasts aktualisiert.${unavailable.length ? ` Nicht verfügbar: ${unavailable.join(', ')}.` : ''} Die bestehende KI-Analyse wurde beibehalten.`
          : 'Forecast aktualisiert. Die bestehende KI-Einzelanalyse wurde beibehalten.');
      }
    });
  }

  async function checkPrimaryFreshness(assetId: number) {
    if (busy) return;
    setBusy(true);
    setCheckingPrimaryAsset(assetId);
    try {
      const asset = analysisPositions.find(position => position.id === assetId);
      if (!asset) throw new Error('Das Asset ist nicht mehr im Portfolio vorhanden.');
      if (!window.API.checkPortfolioPrimaryDocumentFreshness) throw new Error('Bitte FinPal neu starten, um die Aktualität zu prüfen.');
      const status = await window.API.checkPortfolioPrimaryDocumentFreshness({ id: asset.id, name: asset.name, isin: asset.isin, symbol: asset.symbol, type: asset.type });
      if (alive.current) {
        setPrimaryDocumentStatus(previous => [...previous.filter(item => item.assetId !== assetId), status]);
        setNow(Date.now());
      }
    } catch (e) {
      const asset = analysisPositions.find(position => position.id === assetId);
      if (asset && window.API.getPortfolioPrimaryDocumentStatus) {
        try {
          const statuses = await window.API.getPortfolioPrimaryDocumentStatus([{ id: asset.id, name: asset.name, isin: asset.isin, symbol: asset.symbol, type: asset.type }]);
          if (alive.current && statuses.length) { setPrimaryDocumentStatus(previous => [...previous.filter(item => item.assetId !== assetId), ...statuses]); setNow(Date.now()); }
        } catch { /* Preserve the last visible status if it cannot be refreshed. */ }
      }
      if (alive.current) setError(e instanceof Error ? e.message : 'Die Aktualitätsprüfung ist fehlgeschlagen.');
    } finally {
      if (alive.current) { setCheckingPrimaryAsset(null); setBusy(false); }
    }
  }

  function refreshRisk(assetId: number, documentsOnly = false) {
    void run(async () => {
      if (!result) throw new Error('Für die Risikoprüfung ist zuerst eine gespeicherte Analyse erforderlich.');
      const asset = analysisPositions.find(position => position.id === assetId);
      if (!asset) throw new Error('Das Asset ist nicht mehr im Portfolio vorhanden.');
      const refreshed = await dispatch(refreshPortfolioPrimaryRisk({ asset, investorContext, documentsOnly, reasoningEffort })).unwrap();
      if (alive.current) {
        const risk = refreshed.fundamentalRisks?.find(item => item.key === String(assetId));
        setNotice(documentsOnly
          ? !risk?.primaryDocuments?.length
            ? `Für ${asset.name} konnten keine Primärberichte geladen werden. Die Gründe stehen im Abschnitt Primärberichte.`
            : !!risk.primaryDocumentGaps?.length
              ? `Primärberichte für ${asset.name} wurden geprüft. Offene Punkte stehen im Abschnitt Primärberichte.`
            : risk?.primaryDocumentsChanged
            ? `Primärberichte für ${asset.name} haben sich geändert. Bitte jetzt „Risiken neu prüfen“ ausführen.`
            : `Primärberichte für ${asset.name} wurden neu geladen. Der gespeicherte Risikobefund bleibt unverändert.`
          : risk?.status === 'assessed'
            ? `Unternehmens- und Produktrisiken für ${asset.name} aktualisiert. Falls sich der Befund geändert hat, bitte das Asset für eine neue Anlageentscheidung erneut analysieren.`
            : `Risikoprüfung für ${asset.name} aktualisiert. Offene Punkte und fehlende Primärdaten stehen in der Asset-Kachel.`);
      }
    });
  }

  function refreshResearch(assetId: number, evaluate = false) {
    void run(async () => {
      const asset = analysisPositions.find(position => position.id === assetId);
      if (!asset) throw new Error('Das Asset ist nicht mehr im Portfolio vorhanden.');
      setResearchErrors(previous => { const next = { ...previous }; delete next[assetId]; return next; });
      try {
        const { status, evaluationIssue } = await dispatch(refreshPortfolioResearch({ id: asset.id, name: asset.name, isin: asset.isin,
          symbol: asset.symbol, type: asset.type, ...(evaluate ? { evaluation: { provider, model, reasoningEffort } } : {}) })).unwrap();
        if (alive.current) {
          if (status) {
            setResearchStatus(previous => [...previous.filter(item => item.assetId !== status.assetId), status]);
            setNow(Date.now());
            if (evaluationIssue && (!status.pendingEvaluationSources || status.sourceEvaluationIssues?.length !== status.pendingEvaluationSources))
              setResearchErrors(previous => ({ ...previous, [assetId]: evaluationIssue }));
            else if (!evaluationIssue && !status.pendingEvaluationSources && status.evaluation)
              setNotice(`Auswertung der Online-Suchtreffer für ${asset.name} gespeichert.`);
          } else {
            setNotice(`Online-Recherche für ${asset.name} aktualisiert.${result ? ' Für eine neue Empfehlung das Asset erneut analysieren.' : ''}`);
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : typeof error === 'string' ? error : 'Die Online-Recherche konnte nicht abgeschlossen werden.';
        if (alive.current) setResearchErrors(previous => ({ ...previous, [assetId]: message }));
        throw error;
      }
    });
  }

  const localForecastKeys = new Set(result?.allocationPlan?.optimization?.forecasts.map(forecast => forecast.key) ?? []);
  const localForecastCount = result?.mode === 'local'
    ? positions.filter(position => localForecastKeys.has(String(position.id))).length
    : 0;
  const assetRecommendations = result ? analysisPositions.map(position => (position.shares > 0 ? result.recommendations.find(rec => rec.assetId === position.id) : undefined) ?? {
    assetId: position.id, action: 'Prüfen' as const,
    rationale: position.shares > 0
      ? 'Für dieses aktuell gehaltene Asset liegt in der gespeicherten Analyse kein Einzelbefund vor. Starte die Portfolioanalyse erneut, um einen Befund zu erstellen.'
      : 'Aktueller Bestand: 0. Die Anlageentscheidung steht bei der offenen Order.',
    risk: 'Kein assetbezogener KI-Risikotext verfügbar.', sourceIndexes: [],
  }) : [];
  const bitcoinPositions = analysisPositions.filter(isBitcoinResearchPosition);
  const bitcoinStrategyAssetId = (bitcoinPositions.find(position => position.shares > 0) ?? bitcoinPositions[0])?.id;
  const bitcoinStrategyFieldsSection = (
    <section aria-label="Bitcoin-Strategie" className="mt-3 min-w-0 rounded border border-white/15 p-3 text-xs text-gray-300">
      <h3 className="mt-0 mb-2 text-sm font-bold">Bitcoin-Strategie</h3>
      <div className="analysis-fields">
        {(Object.keys(bitcoinStrategyFields) as (keyof typeof bitcoinStrategyFields)[]).map(key =>
          <label key={key} className="flex min-w-0 flex-col justify-end">{bitcoinStrategyFields[key]}
            <input className={`${inputClass} mt-1 min-w-0`} type="number" step="any" min={0} max={100}
              aria-describedby={strategyHelpId} aria-invalid={!validPercent(bitcoinStrategy?.[key])}
              value={profile.bitcoinStrategy?.[key] ?? ''} disabled={busy} onChange={event => {
                const bitcoinStrategy = { ...profile.bitcoinStrategy, [key]: event.target.value, confirmedAt: new Date().toISOString() };
                updateProfile('bitcoinStrategy', bitcoinStrategy.bitcoinMaxWeightPercent || bitcoinStrategy.bitcoinStressDeclinePercent
                  ? bitcoinStrategy : undefined);
              }} />
          </label>)}
      </div>
      <p id={strategyHelpId} className="mt-2 mb-1 text-gray-400">Die Obergrenze gilt gemeinsam für direkt gehaltene Bitcoin im erfassten Portfolio einschließlich Cash. Leer lässt die Grenze offen. 0 % schließt Käufe aus. Änderungen werden sofort gespeichert.</p>
      {strategyInvalid && <p className="my-1 text-amber-200">Bitte Werte zwischen 0 und 100 % eingeben.</p>}
      <p className={`my-1 ${capExceeded ? 'text-amber-200' : ''}`}>Aktueller Bitcoin-Anteil: {bitcoinStress.weightPercent === null
        ? 'nicht berechenbar bei fehlender EUR-Bewertung oder leerem Portfolio' : `${formatExposurePercent(bitcoinStress.weightPercent)} %`}.
        {capExceeded && ' Die eingestellte Obergrenze ist überschritten.'}</p>
      <p className="my-1"><strong>Verlustbeitrag des aktuellen Bestands:</strong> {bitcoinDecline === undefined
        ? 'Kursrückgang für das Stressszenario eingeben.'
        : bitcoinStress.lossEUR === null ? 'Mit den vorliegenden Angaben nicht berechenbar.'
          : <>{euros(bitcoinStress.lossEUR)} Verlust · {bitcoinStress.lossPercentagePoints === null
            ? 'Verlust in Prozentpunkten mangels vollständiger Portfoliobewertung unbekannt'
            : `${formatExposurePercent(bitcoinStress.lossPercentagePoints)} Prozentpunkte des Portfoliowerts`}.</>}</p>
      <p className="mb-0 mt-1 text-gray-400">Das Szenario ändert nur den Bitcoin-Kurs. Andere Positionen und Cash bleiben konstant.</p>
    </section>
  );

  function renderAssetFacts(asset?: Asset) {
    const facts = asset && investorFacts.assets[asset.ID];
    if (!asset || !facts) return null;
    return <div className="mt-3">
      <AssetFactsEditor key={`${asset.ID}-${JSON.stringify(facts)}`} embedded busy={busy} asset={asset}
        facts={facts} transactions={transactions} depotHistories={investorFacts.depotHistories}
        depotTaxContexts={investorFacts.depotTaxContexts} onSave={value => saveInvestorFacts({ ...investorFacts,
          assets: { ...investorFacts.assets, [asset.ID]: value } })}>
        {asset.ID === bitcoinStrategyAssetId && bitcoinStrategyFieldsSection}
      </AssetFactsEditor>
    </div>;
  }

  function renderOrderReview(assetId: number, order: TradeRepublicOpenOrder, riskStale = false, researchBlocker?: string) {
    if (researchBlocker) return <p className="text-xs text-red-300">Orderbewertung blockiert · {researchBlocker}</p>;
    const review = result?.openOrderReviews?.find(item => item.assetId === assetId && item.orderBasis === orderBasis(order));
    return <div className="my-2 rounded border border-white/10 bg-slate-950/25 p-2" aria-label="Orderprüfung">
      {review ? <>
        <p className="m-0 font-semibold text-white">{review.decision}{stale || openOrders.error || riskStale ? ' · Erneut analysieren' : ''}</p>
        <p className="m-0">{review.rationale}</p>
        <div className="mt-1" aria-label="Kosten- und Steuerprüfung der Order">
          <p className="m-0">Kosten: {review.costs || 'Keine bestätigte Kostenbewertung verfügbar.'}</p>
          <p className="m-0">Steuern: {review.taxes || 'Keine bestätigte Steuerbewertung verfügbar.'}</p>
        </div>
        {!!review.sourceIndexes.length && <ul className="m-0 list-none p-0 text-sky-300">
          {review.sourceIndexes.map(index => {
            const source = result?.sources[index];
            return source && <li key={index}><a href={source.url} onClick={event => openSource(event, source.url)}>{source.title}</a></li>;
          })}
        </ul>}
      </> : <p className="m-0 text-gray-400">{openOrders.error
        ? 'Orderprüfung ausstehend · bestätigter aktueller Orderstand fehlt.'
        : 'Für diese Order liegt noch keine Beurteilung vor. Starte die Portfolioanalyse.'}</p>}
    </div>;
  }

  return (
    <Card className="glass-card analysis-form mb-6" data-testid="portfolio-analysis">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <H5 className="m-0 text-sm font-bold text-indigo-300">KI-Portfolio-Analyse</H5>
          <p className="mt-1 mb-0 text-xs text-gray-400">Kauf-, Halte- und Verkaufsvorschläge für dein Portfolio sowie neue Kaufideen mit aktuellen Quellen.</p>
        </div>
        {!standalone && <Button icon="search" intent={Intent.PRIMARY} onClick={toggleOpen} aria-expanded={open} aria-controls="portfolio-analysis-content">
          {open ? 'Analyse schließen' : 'Portfolio analysieren'}
        </Button>}
      </div>
      {progress && <div className="mt-4 flex items-center gap-3 rounded-lg border border-indigo-400/20 bg-indigo-500/10 p-3" aria-label="Laufende Analyse">
        <Spinner size={20} />
        <div>
          {analysisState.targetAssetId != null && <p className="mt-0 mb-1 text-sm font-bold text-indigo-200">Einzelanalyse: {assets.find(asset => asset.ID === analysisState.targetAssetId)?.name || `Asset ${analysisState.targetAssetId}`}</p>}
          {progress.stage === 'prices' && progress.activeAssetId != null && <p className="mt-0 mb-1 text-sm font-bold text-indigo-200">Kurs wird aktualisiert: {assets.find(asset => asset.ID === progress.activeAssetId)?.name || `Asset ${progress.activeAssetId}`}</p>}
          {progress.stage === 'semantic-research' && progress.activeAssetId != null && <p className="mt-0 mb-1 text-sm font-bold text-indigo-200">{assets.find(asset => asset.ID === progress.activeAssetId)?.name || `Asset ${progress.activeAssetId}`}</p>}
          {analysisState.targetAssetId != null && <p className="mt-0 mb-1 text-xs text-gray-400">Erfolgreiche Online-Suchdaten je Asset werden 24 Stunden wiederverwendet, auch aus einer Gesamtanalyse. Bestände, Kurse und Anlageprofil werden bei jeder Empfehlung neu ausgewertet.</p>}
          <p role="status" className="m-0 text-sm text-indigo-200">{analysisProgressLabel(progress)}{progress.researchTotal ? ` · ${progress.researchCompleted ?? 0}/${progress.researchTotal} ${progress.stage === 'prices' ? 'Kurse' : progress.stage === 'ai-research' ? 'Gruppen' : progress.activeCandidateName ? 'Kaufideen' : 'Assets'} abgeschlossen` : ''}</p>
          {progress.stage === 'risk-review' && progress.activeRiskStep && <p className="mt-1 mb-0 break-words text-xs text-sky-200">
            {progress.activeCandidateName ? `Kaufidee ${progress.activeCandidateName} · ` : progress.activeAssetId != null
              ? `${assets.find(asset => asset.ID === progress.activeAssetId)?.name || `Asset ${progress.activeAssetId}`} · ` : ''}
            {logRiskSteps[progress.activeRiskStep] ?? stageLabels['risk-review']}
          </p>}
          <p className="mt-1 mb-0 text-xs text-gray-300">Laufzeit: {duration(Math.max(0, Math.floor((now - startedAt) / 1000)))} · Letzte Rückmeldung vor {Math.max(0, Math.floor((now - progress.lastActivityAt) / 1000))} s</p>
          <p className="mt-1 mb-0 text-xs text-gray-400">Online-Suche und Analyse können mehrere Minuten dauern. Zeitlimit: {ANALYSIS_TIMEOUT_MS / 60000} Minuten. Suchdaten werden 24 Stunden wiederverwendet. Die inhaltliche Prüfung neuer Primärberichte und die Portfolio-Auswertung verbrauchen KI-Kontingent; gespeicherte Prüfungen unveränderter Berichte nicht.</p>
        </div>
      </div>}
      {open && <div id="portfolio-analysis-content" className="mt-5 space-y-4">
        <TradeRepublicOrderSyncStatus {...openOrders} />
        <TradeRepublicOrderList orders={openOrders.unassigned} fetchedAt={openOrders.fetchedAt} unassigned />
        {!!openOrders.unassigned.length && <p className="text-xs text-amber-300">Für die Orderprüfung muss die ISIN eindeutig einem gespeicherten Asset zugeordnet sein.</p>}
        <p className="text-xs text-gray-400">{analysisPositions.length === 1 ? 'Ein Asset mit Bestand oder offenen Orders wird analysiert.'
          : `${analysisPositions.length} Assets mit Bestand oder offenen Orders werden analysiert.`} Empfehlungen sind eine Entscheidungshilfe und führen keine Trades aus.</p>
        {analysisState.log && <details open className="min-w-0 rounded-lg border border-white/10 bg-slate-950/30 p-3 text-xs text-gray-300">
          <summary className="cursor-pointer font-bold text-indigo-200">{analysisState.log.status === 'running' ? 'Protokoll der laufenden Analyse' : 'Protokoll der letzten Analyse'}</summary>
          <p className="mb-2 mt-2">{analysisState.log.title} · {({ running: 'Läuft', completed: 'Abgeschlossen', failed: 'Fehlgeschlagen', interrupted: 'Unterbrochen' } as const)[analysisState.log.status]}</p>
          <p className="mt-0 text-gray-400">Aufgezeichnete Fortschrittsmeldungen und Abschlussstatus; keine vollständige Liste aller internen Aktionen oder KI-Gedankengänge.</p>
          <ol aria-label="Analyseprotokoll" className="m-0 max-h-80 min-w-0 space-y-1 overflow-auto pl-5">
            {analysisState.log.entries.map((entry, index) => {
              const event = entry.progress;
              const subject = event?.activeCandidateName ? `Kaufidee ${event.activeCandidateName}`
                : entry.assetName ?? (event?.activeAssetId !== undefined ? `Asset ${event.activeAssetId}` : undefined);
              const step = event?.activeRiskStep ? logRiskSteps[event.activeRiskStep] : undefined;
              return <li key={index} className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 border-b border-white/10 py-1.5 last:border-0">
                <time className="tabular-nums text-gray-400" dateTime={new Date(entry.at).toISOString()}>{new Date(entry.at).toLocaleTimeString('de-DE')}</time>
                <div className="min-w-0 [overflow-wrap:anywhere]">
                  {event ? <>
                    <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-gray-400">
                      <span>{analysisProgressLabel(event) ?? 'Analyse'}</span>
                      {subject && <span className="font-semibold text-indigo-200">{subject}</span>}
                      {!!event.researchTotal && <span className="tabular-nums">{event.researchCompleted ?? 0}/{event.researchTotal} {event.activeCandidateName ? 'Kaufideen' : event.stage === 'ai-research' ? 'Gruppen' : event.stage === 'prices' ? 'Kurse' : 'Assets'} abgeschlossen</span>}
                    </div>
                    {step && <div className="font-semibold">{step}</div>}
                    {event.logDetail && <div>{event.logDetail}</div>}
                  </> : entry.message ?? 'Analyseschritt'}
                </div>
              </li>;
            })}
          </ol>
        </details>}
        <section aria-label="KI-Zugang Status" className="flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-lg border border-white/10 bg-slate-950/30 px-3 py-2">
          <div className="min-w-0">
            <p className={`m-0 flex items-center gap-2 text-sm font-bold ${aiConnected ? 'text-emerald-300' : 'text-gray-300'}`}>
              <span aria-hidden="true" className={`h-2.5 w-2.5 shrink-0 rounded-full ${aiConnected ? 'bg-emerald-400' : 'bg-gray-500'}`} />
              {aiConnected ? 'Verbunden' : 'Nicht verbunden'}
            </p>
            <p className="m-0 ml-[18px] break-words text-xs text-gray-400">{providerLabel}{provider === 'chatgpt' && chatGpt.activeClientId
              ? ` · ${chatGpt.accounts.find(account => account.clientId === chatGpt.activeClientId)?.label ?? 'ChatGPT-Konto'}`
              : ''} · {modelLabel} · Reasoning: {reasoningLabel}</p>
          </div>
          <Button small icon="cog" onClick={() => setConnectionSettingsOpen(true)}>KI-Einstellungen</Button>
        </section>
        <Dialog isOpen={connectionSettingsOpen} onClose={() => setConnectionSettingsOpen(false)} title="KI-Zugang einrichten" className="bp5-dark" style={{ width: 'min(560px, calc(100vw - 32px))' }}>
          <AIConnectionSettings provider={provider} setProvider={setProvider} reasoningEffort={reasoningEffort} setReasoningEffort={setReasoningEffort} busy={busy} secureStorage={secureStorage}
            chatGpt={chatGpt} models={models} model={model} selectModel={selectModel} signIn={signIn} signingIn={signingIn}
            signOut={() => void run(async () => {
              const logout = await window.API.signOutPortfolioChatGpt(); await refreshStatus();
              await window.API.forgetLastPortfolioAnalysis?.(); dispatch(clearAnalysisResult());
              if (!logout.revoked) setNotice('Lokal abgemeldet. Der Widerruf bei OpenAI konnte nicht bestätigt werden; du kannst FinPal in den ChatGPT-Einstellungen trennen.');
            })} cancelSignIn={() => { void window.API.cancelPortfolioChatGptSignIn(); }} hasKey={hasKey} apiKey={apiKey} setApiKey={setApiKey}
            saveApiKey={() => void run(async () => { await window.API.savePortfolioAIKey(apiKey); setApiKey(''); await refreshStatus(); })}
            forgetApiKey={() => void run(async () => { await window.API.forgetPortfolioAIKey(); setApiKey(''); await refreshStatus(); })}
            openUsage={e => openSource(e, 'https://chatgpt.com/settings/usage')} />
        </Dialog>
        <details className="min-w-0 rounded border border-white/10 p-3 text-xs text-gray-300">
          <summary className="cursor-pointer font-semibold">FinancialFilings {hasFilingsKey ? '· Schlüssel gespeichert' : '· nicht eingerichtet'}</summary>
          <p>Der automatische Berichtsabgleich ist für kanadische Aktien verfügbar. Die API-Nutzung unterliegt den Bedingungen und dem Kontingent des Anbieters. Der Schlüssel wird lokal verschlüsselt gespeichert.</p>
          <label className="block">FinancialFilings-API-Schlüssel<input type="password" autoComplete="off" className={`${inputClass} mt-1`} value={filingsKey} onChange={event => setFilingsKey(event.target.value)} disabled={busy} /></label>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button small disabled={busy || !secureStorage || !filingsKey.trim()} onClick={() => void run(async () => { if (!window.API.savePortfolioFilingsKey) throw new Error('Bitte FinPal neu starten.'); await window.API.savePortfolioFilingsKey(filingsKey); setFilingsKey(''); await refreshStatus(); if (window.API.getPortfolioPrimaryDocumentStatus) setPrimaryDocumentStatus(await window.API.getPortfolioPrimaryDocumentStatus(JSON.parse(researchAssets))); })}>Schlüssel speichern</Button>
            {hasFilingsKey && <Button small disabled={busy} onClick={() => void run(async () => { await window.API.forgetPortfolioFilingsKey?.(); setFilingsKey(''); await refreshStatus(); if (window.API.getPortfolioPrimaryDocumentStatus) setPrimaryDocumentStatus(await window.API.getPortfolioPrimaryDocumentStatus(JSON.parse(researchAssets))); })}>Schlüssel entfernen</Button>}
          </div>
          <div className="mt-3 min-w-0 border-t border-white/10 pt-3">
            <label className="block">Berichtsmetadaten für eine Aktie prüfen
              <select className={`${inputClass} mt-1 w-full`} value={filingsAssetId} disabled={busy} onChange={event => { setFilingsAssetId(event.target.value); setFilingsDiagnostic(null); }}>
                <option value="">Aktie auswählen</option>
                {positions.filter(asset => asset.type === 'Stock' && asset.isin).map(asset => <option key={asset.id} value={asset.id}>{asset.name} · {asset.isin}</option>)}
              </select>
            </label>
            <p>Einmalige Abfrage der ersten 100 Jahres- und Zwischenberichte; dafür können API-Credits anfallen.</p>
            <Button small disabled={busy || !hasFilingsKey || !filingsAssetId} onClick={() => void run(async () => {
              setFilingsDiagnostic(null);
              const asset = positions.find(item => String(item.id) === filingsAssetId);
              if (!asset || !window.API.inspectPortfolioFilings) throw new Error('Bitte FinPal neu starten.');
              setFilingsDiagnostic(await window.API.inspectPortfolioFilings(asset.isin));
            })}>Metadaten abfragen</Button>
            {filingsDiagnostic && <div className="mt-2 min-w-0 space-y-2" aria-label="FinancialFilings-Metadaten">
              <p>ISIN: {filingsDiagnostic.isin} · {filingsDiagnostic.reports.length} Treffer angezeigt{filingsDiagnostic.count !== null ? ` von ${filingsDiagnostic.count}` : ''}{filingsDiagnostic.more ? ' · weitere Treffer nicht abgerufen' : ''}. Die Ergebnisse sind keine bestätigte vollständige Berichtsabdeckung.</p>
              <p>Geladene Primärberichte: {(primaryDocumentStatus.find(status => String(status.assetId) === filingsAssetId)?.sources ?? []).map(source => source.title).join(', ') || 'keine bekannt'}</p>
              {filingsDiagnostic.reports.map((report, index) => <div key={index} className="min-w-0 border-t border-white/10 pt-2 break-all">
                <p className="m-0 font-semibold">{report.title || 'Titel fehlt'}</p>
                <p className="m-0">Art: {report.type || 'fehlt'} · Geschäftsjahr: {report.fiscalYear || 'fehlt'} · Geschäftsperiode: {report.fiscalPeriod || 'fehlt'} · Periodenende: {report.periodEnd || 'fehlt'} · veröffentlicht: {report.released || 'fehlt'} · {report.identity}</p>
                <p className="m-0">Dokument: {report.url || 'fehlt'}</p>
                <p className="m-0">Originalquelle: {report.sourceUrl || 'fehlt'} · {((primaryDocumentStatus.find(status => String(status.assetId) === filingsAssetId)?.sources ?? []).some(source => source.url === report.url || source.url === report.sourceUrl)) ? 'Adresse eines geladenen Berichts stimmt überein' : 'Zuordnung zu geladenem Bericht anhand der Adresse nicht bestätigt'}</p>
              </div>)}
            </div>}
          </div>
        </details>
        <div className="analysis-fields" data-testid="analysis-profile-fields">
          <label className="text-xs text-gray-300">Anlageziel
            <select className={`${inputClass} mt-1`} style={{ colorScheme: 'dark' }} value={profile.goal} disabled={busy} onChange={e => updateProfile('goal', e.target.value)}>
              <option value="">Bitte auswählen</option><option value="growth">Vermögensaufbau</option><option value="income">Laufende Erträge</option><option value="preservation">Kapitalerhalt</option>
            </select>
          </label>
          <label className="text-xs text-gray-300">Risikobereitschaft
            <select className={`${inputClass} mt-1`} style={{ colorScheme: 'dark' }} value={profile.risk} disabled={busy} onChange={e => updateProfile('risk', e.target.value)}>
              <option value="">Bitte auswählen</option><option value="low">Niedrig</option><option value="medium">Mittel</option><option value="high">Hoch</option>
            </select>
          </label>
          <label className="text-xs text-gray-300">Anlagedauer (Jahre)<input type="number" min="0.1" max="100" step="0.1" className={`${inputClass} mt-1`} value={profile.horizonYears} disabled={busy} onChange={e => updateProfile('horizonYears', e.target.value)} /></label>
          <div className="text-xs text-gray-300">
            <label>Zusätzliches Kaufbudget (EUR)<input type="text" inputMode="decimal" className={`${inputClass} mt-1`} value={totalLiquidity.toFixed(2).replace('.', ',')} readOnly aria-describedby="buy-budget-source" /></label>
            <p id="buy-budget-source" className="mt-1 mb-0 text-gray-400">Entspricht automatisch deinem verfügbaren Cash{totalIpoReservations > 0 ? ` nach Abzug von ${euros(totalIpoReservations)} für offene IPO-Zeichnungen` : ''}.</p>
            {profile.decisionDetails && <p className={`mt-1 mb-0 ${protectedCash > totalLiquidity ? 'text-amber-200' : 'text-sky-200'}`}>Geschützte Liquidität: {Number.isFinite(protectedCash) ? euros(protectedCash) : 'Angaben prüfen'} · Für Käufe und Gebühren aus vorhandenem Cash verfügbar: {Number.isFinite(protectedCash) ? euros(Math.max(0, totalLiquidity - protectedCash)) : 'Ungeklärt'}.{protectedCash > totalLiquidity ? ' Der Schutzbetrag übersteigt die aktuelle Liquidität.' : ''}</p>}
          </div>
        </div>
        <DecisionProfileEditor value={profile.decisionDetails} onChange={updateDecisionDetails} busy={busy} />
        <InvestorFactsEditor key={database} facts={investorFacts} assets={assets} transactions={transactions} onSave={saveInvestorFacts} busy={busy} storageError={investorFactsError} />
        <p className="text-xs text-gray-400">Beim Start werden Namen, ISINs, Bestände, Kurse, Einstandswerte, Gewinne und Dividenden sowie dein Anlageprofil, gespeicherte Verwahr- und Steuerangaben, Zielgewichte, abgeleitete Anschaffungsdaten und die Bedingungen offener Orders an OpenAI übertragen. Kommentare und Zugangsdaten werden nicht übertragen. Kurse zuletzt aktualisiert: {formatSyncTime(priceUpdatedAt) ?? 'unbekannt'}.</p>
        <details className="text-xs text-gray-400">
          <summary className="cursor-pointer">Kurswährungen und EUR-Umrechnung</summary>
          <p>Kurswährungen zeigen keine vollständige Währungsrisiko-Allokation. Für Fonds und ETFs sind Angaben zu den enthaltenen Anlagen und Absicherungen erforderlich; die Analyse recherchiert diese gesondert.</p>
          <div className="overflow-x-auto"><table className="w-full text-left"><thead><tr><th>Position</th><th>Originalkurs</th><th>EUR je Währungseinheit</th><th>Quelle / Kurszeit</th><th>FX-Stand / Umrechnung</th></tr></thead>
            <tbody>{analysisPositions.map(position => <tr key={position.id} className="border-t border-white/10">
              <td className="py-2 pr-3">{position.name}</td>
              <td className="pr-3">{position.quote ? `${position.quote.originalPrice} ${position.quote.originalCurrency}` : 'Unbekannt'}{position.quote?.unitFactor !== undefined && position.quote.unitFactor !== 1 && <><br />Faktor je erfasster Einheit: {position.quote.unitFactor}</>}</td>
              <td className="pr-3">{position.quote?.fxRateToEUR ?? 'Unbekannt'}</td>
              <td className="pr-3">{position.quote?.source ?? 'Unbekannt'} · {formatSyncTime(position.quote?.quoteAsOf) ?? 'Kurszeit unbekannt'}<br />Abruf: {formatSyncTime(position.quote?.fetchedAt) ?? 'unbekannt'}
                {position.quote?.exchange && <><br />Kurs-Handelsplatz: {position.quote.exchange}</>}
                {position.quote?.tradedInPercent && <><br />Prozentnotierung</>}
                {position.quote?.bondUnits && <><br />Broker-Menge: {position.quote.bondUnits.brokerQuantity} · Erfasst: {position.quote.bondUnits.recordedQuantity}<br />Mengenquelle: Trade Republic · {formatSyncTime(position.quote.bondUnits.fetchedAt)}</>}
                {position.bondHolding && <><br />Bestätigter Nominalbestand: {position.bondHolding.nominal.toFixed(2)} {position.bondHolding.currency}<br />Stückzinsen beim Kauf: {position.bondHolding.purchaseAccruedInterestEUR.toFixed(2)} EUR
                  {position.bondHolding.quantityConflict && <span className="block text-amber-300">Abweichende Broker-Menge: {position.bondHolding.brokerQuantity}. Bewertung verwendet den bestätigten Nominalbestand.</span>}
                </>}
              </td>
              <td>{position.quote?.fxSource ?? (position.quote?.originalCurrency === 'EUR' ? 'Direkter EUR-Kurs' : 'Unbekannt')}<br />{formatSyncTime(position.quote?.fxAsOf) ?? 'Kein FX-Zeitpunkt'} · {formatSyncTime(position.quote?.convertedAt) ?? 'Keine Umrechnung'}<br />FX-Abruf: {formatSyncTime(position.quote?.fxFetchedAt) ?? 'Nicht erforderlich / unbekannt'}</td>
            </tr>)}</tbody></table></div>
          <a href="https://www.exchangerate-api.com" onClick={e => openSource(e, 'https://www.exchangerate-api.com')} target="_blank" rel="noopener noreferrer" className="underline">Wechselkurse von ExchangeRate-API</a>
        </details>
        {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
        {notice && <p role="status" className="text-sm text-amber-300">{notice}</p>}
        {startupResearchProgress && <p role="status" className="text-xs text-sky-200">Online-Recherche beim App-Start: {startupResearchProgress.completed} von {startupResearchProgress.total} Assets abgeschlossen · {startupResearchProgress.updated} neu recherchiert · {startupResearchProgress.reused} aus Cache · {startupResearchProgress.failed} fehlgeschlagen.</p>}
        <div className="flex flex-wrap items-center gap-2">
          <Button intent={Intent.PRIMARY} loading={analyzing} disabled={busy || (!positions.length && !openOrderAssets.length)} onClick={() => analyze()}>{result?.mode === 'local' ? 'Mit KI und Quellen prüfen' : 'Analyse starten'}</Button>
          <Button icon="refresh" disabled={busy || !analysisPositions.length || !result} onClick={() => refreshForecast()}>Alle Forecasts neu laden</Button>
        </div>
        <p className="mt-1 text-xs text-gray-400">Die Analyse verbindet Recherche und Portfoliomodell mit einer qualitativen KI-Auswertung. „Alle Forecasts neu laden“ aktualisiert Forecasts und Zielgewichtung.</p>
        <p className="mt-1 text-xs text-gray-400">Erfolgreiche deterministische Online-Suchen werden je Asset 24 Stunden wiederverwendet. Die inhaltliche Auswertung prüft die Suchtreffer je Asset und speichert den Befund für die weitere Analyse.</p>
        {!result && analysisPositions.length > 0 && <section aria-label="Webrecherche je Asset" className="grid min-w-0 grid-cols-1 gap-3 lg:grid-cols-2">
          {analysisPositions.map(position => {
            const asset = assets.find(item => item.ID === position.id);
            const research = researchStatus.find(status => status.assetId === position.id);
            const activeSource = progress?.activeAssetId === position.id ? progress.activeResearchSource : undefined;
            const evaluatingResearch = !!activeSource || (progress?.stage === 'semantic-research' && progress.activeAssetId === position.id);
            return <article key={position.id} className="min-w-0 rounded-lg border border-white/10 p-4">
              <p className="m-0 break-words text-sm font-bold text-white">{position.name}</p>
              <TradeRepublicOrderList orders={openOrders.byAsset.get(position.id)} fetchedAt={openOrders.fetchedAt}
                renderReview={order => renderOrderReview(position.id, order, false, currentSearchDataMissing(research, now) ? MISSING_ONLINE_RESEARCH : undefined)} />
              <section aria-label={`Noch kein Analyseergebnis für ${position.name}`} className="mt-3 rounded border border-white/10 bg-slate-950/25 p-3 text-xs text-gray-400">
                Noch kein KI-Analyseergebnis vorhanden.
              </section>
              {renderAssetFacts(asset)}
              <section className="mt-3" aria-label={`Online-Recherche für ${position.name}`}>
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <AssetResearchIndicator status={research} now={now} />
                  {!evaluatingResearch && research?.startupRefresh?.state !== 'searching' && researchIsReusable(research, now)
                    && <ResearchEvaluationStatus count={research?.pendingEvaluationSources ?? 0} />}
                </div>
                <div className="mt-2 flex flex-wrap gap-2">
                  <Button small icon="refresh" disabled={busy} aria-label={`Online-Recherche für Asset ${position.id} neu laden`}
                    onClick={() => refreshResearch(position.id)}>Recherche neu laden</Button>
                  <Button small icon="refresh" disabled={busy} aria-label={`Suchtreffer für Asset ${position.id} auswerten`}
                    onClick={() => refreshResearch(position.id, true)}>Suchtreffer auswerten</Button>
                </div>
                {evaluatingResearch && !activeSource
                  && <p role="status" className="mb-0 mt-2 text-xs text-sky-200">Suchtreffer werden ausgewertet.</p>}
                {currentSearchDataMissing(research, now) && <p className="mb-0 mt-2 text-xs font-semibold text-red-300">Blockiert · {MISSING_ONLINE_RESEARCH}</p>}
                <ResearchSourceList status={research} now={now} activeSource={activeSource} openSource={openSource} />
                {researchErrors[position.id] && <p role="alert" className="mb-0 mt-2 break-words text-xs text-red-300">{researchErrors[position.id]}</p>}
              </section>
            </article>;
          })}
        </section>}
        {properties.map(property => {
          const equity = realEstateEquityEUR(property);
          return <article key={property.ID} aria-label={property.name}
            className="min-w-0 rounded-lg border border-white/10 p-4">
            <p className="m-0 break-words text-sm font-bold text-white">{property.name}</p>
            <p className="mt-2 mb-0 text-xs text-gray-400">Außerhalb der Portfolio-Analyse · Eigenkapital laut Vermögensübersicht: {equity === null ? 'unbekannt' : euros(equity)}</p>
          </article>;
        })}
        {!positions.length && !openOrderAssets.length && <p className="text-xs text-gray-400">Es sind keine gehaltenen Positionen oder zugeordneten offenen Orders für die Portfolio-Analyse vorhanden.</p>}
        {result && <section aria-label="Analyseergebnis" className="space-y-3 border-t border-white/10 pt-4">
          <p className="text-xs text-gray-400">{progress ? 'Bisherige Analyse' : 'Analyse'} vom {formatSyncTime(result.generatedAt)} · {result.model} · Kursstand: {formatSyncTime(result.priceUpdatedAt) ?? 'unbekannt'}</p>
          {result.mode === 'local' && <div className="rounded border border-sky-400/20 bg-sky-500/5 p-3 text-sm text-sky-200" role="status">
            <p className="m-0 font-bold">Lokale Marktdatenanalyse: {localForecastCount} von {positions.length} Positionen mit Forecast · {result.sources.length} direkte Datenquellen</p>
            <p className="mb-0 mt-1 text-xs">Die Quellen stammen aus einer deterministischen Onlinesuche und festen Datenanbietern; ihre Inhalte wurden nicht semantisch bewertet. „Mit KI und Quellen prüfen“ ergänzt die qualitative Auswertung.</p>
          </div>}
          {result.allocationPlan?.method === 'forecast-mean-variance-v1' && !result.allocationPlan.optimization?.robust && <p className="text-sm text-amber-300">Diese gespeicherte Analyse verwendet das alte Modell. Für Unsicherheitsgewichtung, gemessene Kovarianzen und die neue Entscheidungsprüfung bitte die Gesamtanalyse erneut starten.</p>}
          {stale && <p role="status" className="text-amber-300 text-sm">Portfolio, offene Orders, Kurse oder Anlageprofil haben sich seit dieser Analyse geändert. Bitte neu analysieren.</p>}
          {result.riskReviewUpdatedAt && <p className="text-sm text-amber-200">Die Risikoprüfung wurde nach dem KI-Analysetext aktualisiert. Das robuste Modellszenario unten wurde neu berechnet; Zusammenfassung und Einzelbegründungen stammen noch aus der früheren Analyse. Für eine neue Handlungsempfehlung die Gesamtanalyse erneut starten.</p>}
          <p className="text-sm text-gray-200 whitespace-pre-wrap">{result.summary}</p>
          <AnalysisMessages infos={result.infos} warnings={result.warnings} />
          {researchStatus.some(status => currentSearchDataMissing(status, now)
            && result.recommendations.some(rec => rec.assetId === status.assetId)
            && !result.fundamentalRisks?.some(risk => risk.key === String(status.assetId) && risk.onlineResearchMissing))
            && <p className="text-sm text-amber-200">Das gespeicherte Szenario enthält Assets, deren Suchdaten inzwischen fehlen. Die betroffenen Assets sind in ihren Karten blockiert.</p>}
          <AllocationReview plan={result.allocationPlan} />
          {fundingCheck && <section aria-label="Finanzierungsprüfung" className="rounded-lg border border-indigo-400/20 p-4 text-sm text-gray-300">
            <H5 className="text-sm text-indigo-300">Finanzierungsprüfung</H5>
            {hasExecution && <p className="text-xs text-emerald-300">Aktuelle Barmittel und offene Restbeträge: Erfasste Trades werden nicht erneut eingeplant.</p>}
            <p className="font-bold text-amber-200">{fundingLabels[fundingCheck.status]}</p>
            <dl className="grid grid-cols-2 gap-2">
              <dt>Vorhandene Barmittel</dt><dd>{euros(fundingCheck.cashEUR)}</dd>
              <dt>Geplante Brutto-Verkaufserlöse</dt><dd>{euros(fundingCheck.saleProceedsEUR)}</dd>
              <dt>Alle geplanten Käufe</dt><dd>{euros(fundingCheck.buyAmountEUR)}</dd>
              <dt>Gebührenszenario für Käufe und Verkäufe</dt><dd>{euros(fundingCheck.feeScenarioEUR)}</dd>
              <dt>Restbetrag vor Spread und Steuern</dt><dd>{euros(fundingCheck.balanceBeforeSpreadAndTaxEUR)}</dd>
            </dl>
            {fundingCheck.shortfallEUR > 0 && <p>Mindestens fehlender Betrag im erfassten Szenario: {euros(fundingCheck.shortfallEUR)}</p>}
            <AnalysisMessages warnings={fundingCheck.warnings} />
          </section>}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            {assetRecommendations.slice().sort((a, b) => {
              const rank = (rec: AssetRecommendation) => {
                const risk = result.fundamentalRisks?.find(item => item.key === String(rec.assetId));
                const status = primaryDocumentStatus.find(item => item.assetId === rec.assetId);
                const freshnessBlocked = status?.newerReportAvailable === true || primaryFreshnessNeedsCheck(status, risk, now);
                const category = recommendationCategory(rec, risk, freshnessBlocked);
                const hasRecommendation = result.recommendations.some(item => item.assetId === rec.assetId);
                return freshnessBlocked || category.riskBlocked || (hasRecommendation && category.blocked) ? 0 : category.deferred ? 1 : 2;
              };
              return rank(a) - rank(b) || actionOrder[a.action] - actionOrder[b.action];
            }).map(rec => {
              const asset = assets.find(a => a.ID === rec.assetId);
              const assetName = asset?.name || `Asset ${rec.assetId}`;
              const position = analysisPositions.find(item => item.id === rec.assetId);
              const orderOnly = position?.shares === 0;
              const research = researchStatus.find(item => item.assetId === rec.assetId);
              const researchText = research?.text?.replace('Treffer sind Suchbelege und wurden nicht semantisch als Tatsachen oder Empfehlungen interpretiert.', '').trim();
              const searchDataMissing = currentSearchDataMissing(research, now);
              const reusable = researchIsReusable(research, now);
              const assetProgress = assetReloadStatus(progress, analysisState.targetAssetId, rec.assetId, reusable);
              const activeSource = progress?.activeAssetId === rec.assetId ? progress.activeResearchSource : undefined;
              const evaluatingResearch = !!activeSource || (progress?.stage === 'semantic-research' && progress.activeAssetId === rec.assetId);
              const refreshingResearch = !!assetProgress?.refreshingResearch || research?.startupRefresh?.state === 'searching';
              const showGeneralProgress = assetProgress && !assetProgress.refreshingPrice && !assetProgress.refreshingForecast
                && !assetProgress.refreshingResearch && !assetProgress.refreshingRisk;
              const recommendationSources = rec.sourceIndexes.flatMap(index => {
                const source = Number.isInteger(index) ? result.sources[index] : undefined;
                return source && typeof source.url === 'string' && typeof source.title === 'string' ? [{ index, source }] : [];
              });
              const savedRecommendation = orderOnly ? undefined : result.recommendations.find(item => item.assetId === rec.assetId);
              const savedRisk = result.fundamentalRisks?.find(item => item.key === String(rec.assetId));
              const notReviewed = !savedRisk || (!!(savedRisk.primaryDocumentIdentity || savedRisk.onlineResearchMissing) && !savedRisk.primaryDocumentsCheckedAt
                && savedRisk.status === 'unknown' && !savedRisk.sources.length);
              const risk = savedRisk ?? {
                key: String(rec.assetId), status: 'unknown' as const, materialRisks: [],
                rationale: 'Keine gespeicherte Risikoprüfung verfügbar.', sources: [],
              };
              const documentStatus = primaryDocumentStatus.find(item => item.assetId === rec.assetId);
              const freshnessBlocked = primaryFreshnessNeedsCheck(documentStatus, risk, now);
              const reportsNeedReload = documentStatus?.newerReportAvailable === true;
              // Local reports written by earlier versions stored the research disclaimer as an asset risk.
              const researchNotice = result.mode === 'local' && rec.risk === 'Online-Suchtreffer wurden ohne semantische Auswertung gesammelt. Unternehmensmeldungen, Fondsunterlagen, Steuern und Spreads müssen vor einer Handlung inhaltlich geprüft werden.' ? rec.risk : null;
              return <article key={rec.assetId} className="min-w-0 rounded-lg border border-white/10 p-4">
              <div className="flex flex-wrap justify-between items-start gap-3"><span className="min-w-0 font-bold text-sm text-white [overflow-wrap:anywhere]">{assetName}</span>
                {savedRecommendation || freshnessBlocked || reportsNeedReload || searchDataMissing || recommendationCategory(rec, savedRisk).riskBlocked ? <AssetRecommendationStatus recommendation={rec} assetName={assetName} risk={savedRisk} freshnessBlocked={freshnessBlocked} reportsNeedReload={reportsNeedReload} searchDataMissing={searchDataMissing} />
                  : <span className="text-xs font-semibold text-amber-200">{orderOnly ? 'Offene Order · 0 Bestand' : 'Noch nicht analysiert'}</span>}
              </div>
              <TradeRepublicOrderList orders={openOrders.byAsset.get(rec.assetId)} fetchedAt={openOrders.fetchedAt}
                renderReview={order => renderOrderReview(rec.assetId, order, freshnessBlocked || reportsNeedReload,
                  searchDataMissing ? MISSING_ONLINE_RESEARCH : savedRisk?.onlineResearchMissing ? 'Order mit aktuellen Suchdaten neu analysieren.' : undefined)} />
              <section aria-label={`${result.mode === 'ai' ? 'KI-Analyseergebnis' : 'Lokales Analyseergebnis'} für ${assetName}`} className="mt-3 min-w-0 rounded border border-indigo-400/20 bg-indigo-500/5 p-3">
                <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                  <p className="m-0 text-xs font-bold text-indigo-200">{result.mode === 'ai' ? 'KI-Analyseergebnis' : 'Lokales Analyseergebnis'}</p>
                  {orderOnly
                    ? <Button small disabled={busy || reportsNeedReload} onClick={() => analyze()}>Portfolioanalyse starten</Button>
                    : <Button small disabled={busy || !position || !savedRecommendation || reportsNeedReload} onClick={() => analyze(rec.assetId)} aria-label={`Asset ${rec.assetId} neu analysieren`}>Neu analysieren</Button>}
                </div>
                <p className="mb-0 mt-1 whitespace-pre-wrap break-words text-sm text-gray-200">{rec.rationale}</p>
                {!!recommendationSources.length && <details className="group mt-2 min-w-0">
                  <summary className="flex cursor-pointer list-none items-center gap-1 text-xs font-semibold text-gray-400 outline-none focus-visible:ring-2 focus-visible:ring-indigo-400">
                    <Icon icon="chevron-right" size={12} aria-hidden="true" className="shrink-0 transition-transform group-open:rotate-90" />
                    Belege dieser Analyse
                  </summary>
                  <div className="mt-1 flex flex-wrap gap-2" aria-label={`Analysebelege für ${assetName}`}>
                    {recommendationSources.map(({ index, source }) => <a key={index} href={source.url} onClick={e => openSource(e, source.url)} target="_blank" rel="noopener noreferrer" className="text-xs text-indigo-300 underline">[{index}] {source.title}</a>)}
                  </div>
                </details>}
              </section>
              {renderAssetFacts(asset)}
              {showGeneralProgress && <div role="status" data-testid={`asset-reload-status-${rec.assetId}`} className="my-2 flex min-w-0 items-center gap-2 break-words rounded border border-sky-400/25 bg-sky-500/10 px-2 py-1.5 text-xs text-sky-200">
                <Spinner size={14} /> <span><span className="font-semibold">Aktueller Schritt für {assetName}:</span> {assetProgress.message}. Die bisherige KI-Begründung bleibt oben sichtbar.</span>
              </div>}
              <section aria-label={`Aktueller Kurs für ${assetName}`} className="my-3 min-w-0 rounded border border-white/10 bg-slate-950/25 p-3">
                <p className="m-0 text-xs font-bold text-gray-300">Aktueller Kurs</p>
                {assetProgress?.refreshingPrice
                  ? <div role="status" data-testid={`asset-price-loading-${rec.assetId}`} className="mb-0 mt-2 flex items-center gap-2 text-xs text-sky-200"><Spinner size={14} /> {assetProgress.message}</div>
                  : position?.price !== null && position?.price !== undefined && (position.quote?.valuationCurrency === 'EUR' || position.currency === 'EUR')
                    ? <p className="mb-0 mt-1 text-sm text-white">{euros(position.price)}{position.quote?.quoteAsOf && <span className="ml-2 text-xs text-gray-400">Kurszeit: {formatSyncTime(position.quote.quoteAsOf)}</span>}</p>
                    : position?.quote?.originalPrice !== undefined
                      ? <p className="mb-0 mt-1 text-sm text-white">{new Intl.NumberFormat('de-DE', { maximumFractionDigits: 4 }).format(position.quote.originalPrice)} {position.quote.originalCurrency}
                        {position.quote.valuationCurrency === 'unknown' && <span className="ml-2 text-xs text-amber-200">Keine bestätigte EUR-Bewertung</span>}
                        {position.quote.quoteAsOf && <span className="ml-2 text-xs text-gray-400">Kurszeit: {formatSyncTime(position.quote.quoteAsOf)}</span>}</p>
                      : position?.price !== null && position?.price !== undefined
                        ? <p className="mb-0 mt-1 text-sm text-amber-200">{new Intl.NumberFormat('de-DE', { maximumFractionDigits: 4 }).format(position.price)} · Bewertungswährung nicht bestätigt</p>
                        : <p className="mb-0 mt-1 text-xs text-gray-400">Kein bestätigter aktueller Kurs verfügbar.</p>}
                {position?.quote?.error && !assetProgress?.refreshingPrice && <p className="mb-0 mt-1 text-xs text-amber-200">{position.quote.error}</p>}
              </section>
              <section aria-label={`Online-Recherche für ${assetName}`} className="my-3 min-w-0 rounded border border-white/10 bg-slate-950/25 p-3 @container/research">
                <div className="grid min-w-0 grid-cols-1 items-start gap-x-2 @lg/research:grid-cols-[minmax(0,1fr)_auto]">
                  <details ref={activeSource ? revealResearchDetails : undefined} data-testid={`asset-research-details-${rec.assetId}`} className="group col-span-full row-start-1 row-end-4 grid min-w-0 grid-cols-subgrid grid-rows-subgrid @lg/research:row-end-3
                      [&::details-content]:col-span-full [&::details-content]:row-start-3 @lg/research:[&::details-content]:row-start-2">
                    <AssetResearchSummary status={research} now={now} refreshing={refreshingResearch} evaluating={evaluatingResearch} />
                    <div className="mt-2 min-w-0 space-y-2 border-t border-white/10 pt-2">
                      {research?.startupRefresh?.state === 'failed' && <p role="alert" className="m-0 text-xs text-amber-200">Online-Recherche beim App-Start fehlgeschlagen. {research.startupRefresh.error} Vorherige Suchdaten bleiben erhalten.</p>}
                      {researchNotice && <p className="m-0 text-xs text-gray-400">Hinweis: {researchNotice}</p>}
                      {evaluatingResearch ? null : refreshingResearch
                        ? <div role="status" data-testid={`asset-research-loading-${rec.assetId}`} className="mb-0 flex items-center gap-2 text-xs text-sky-200"><Spinner size={14} /> {assetProgress?.refreshingResearch ? assetProgress.message : 'Online-Recherche wird ausgeführt'}</div>
                        : result.mode === 'local'
                          ? <p className="my-1 text-xs text-gray-400" data-testid={`local-market-data-status-${rec.assetId}`}>{localForecastKeys.has(String(rec.assetId)) ? 'Lokaler Forecast und deterministisch gefundene Onlinequellen vorhanden.' : 'Kein vollständiger lokaler Forecast verfügbar; Onlinequellen werden ohne inhaltliche Bewertung angezeigt.'}</p>
                          : <AssetResearchIndicator status={research} now={now} />}
                      {researchText && !reusable && <p className="m-0 text-xs text-amber-200">Vorherige Suchdaten; nicht mehr aktuell.</p>}
                      {researchText && <p className="m-0 whitespace-pre-wrap break-words text-xs text-gray-300">{researchText}</p>}
                      {(!refreshingResearch || activeSource || !!research?.sources?.length) && <ResearchSourceList status={research} now={now} activeSource={activeSource} openSource={openSource} />}
                    </div>
                  </details>
                  <div className="col-start-1 row-start-2 mt-2 flex min-w-0 flex-wrap gap-2 @lg/research:col-start-2 @lg/research:row-start-1 @lg/research:mt-0">
                    <Button small icon="refresh" disabled={busy || !position}
                      aria-label={`Online-Recherche für Asset ${rec.assetId} neu laden`} onClick={() => refreshResearch(rec.assetId)}>
                      Recherche neu laden
                    </Button>
                    <Button small icon="refresh" disabled={busy || !position} aria-label={`Suchtreffer für Asset ${rec.assetId} auswerten`}
                      onClick={() => refreshResearch(rec.assetId, true)}>Suchtreffer auswerten</Button>
                  </div>
                </div>
                {searchDataMissing && <p className="mb-0 mt-2 text-xs font-semibold text-red-300">Blockiert · {MISSING_ONLINE_RESEARCH}</p>}
                {savedRisk?.onlineResearchMissing && !searchDataMissing && research?.discoveryExpiresAt && <p className="mb-0 mt-2 text-xs text-amber-200">Suchdaten sind wieder aktuell. Die Entscheidung bleibt bis zur erneuten Analyse blockiert.</p>}
                {!refreshingResearch && researchErrors[rec.assetId] && <p role="alert" className="mb-0 mt-2 break-words text-xs text-red-300">{researchErrors[rec.assetId]}</p>}
              </section>
              <RiskReview risk={risk} notReviewed={notReviewed} openSource={openSource}
                primaryDocumentsStep={<PrimaryDocumentsIndicator risk={risk} now={now} status={documentStatus} openSource={openSource} onReload={() => refreshRisk(rec.assetId, true)} onCheck={() => checkPrimaryFreshness(rec.assetId)} checking={checkingPrimaryAsset === rec.assetId}
                  disabled={busy || !position}
                  loading={assetProgress?.refreshingRisk === true && progress?.activeRiskStep === 'documents'
                    && progress?.documentsRefreshForced === true}
                  forceReload={progress?.documentsRefreshForced === true} />}
                checkStatus={assetProgress?.refreshingRisk ? assetProgress.message : undefined}
                reviewPending={assets.some(asset => asset.ID === rec.assetId && asset.isin?.trim().toUpperCase() === 'US84615Q1031')
                  && /operating-margin: Keine periodisierte Zahl/i.test(risk.rationale)}
                onRefreshRisk={() => refreshRisk(rec.assetId)}
                refreshDisabled={busy || reportsNeedReload || !position} />
              {!searchDataMissing && (assetProgress?.refreshingForecast
                ? <section aria-label={`Prognose und Zielgewichtung ${assetName}`} data-testid={`asset-forecast-loading-${rec.assetId}`} className="my-3 flex items-center gap-2 rounded border border-sky-400/25 bg-sky-500/10 p-3 text-xs text-sky-200"><Spinner size={14} /> {assetProgress.message}</section>
                : <AssetOptimizationDetails plan={result.allocationPlan} allocationKey={String(rec.assetId)} assetType={asset?.type}
                  unheldAsset={orderOnly ? { name: assetName, forecast: assetDataBlocker(savedRisk) ? undefined : result.openOrderForecasts?.find(item => item.key === String(rec.assetId)) } : undefined}
                  onOpenSource={openSource} onRefreshForecast={() => refreshForecast(rec.assetId)}
                  refreshDisabled={busy || reportsNeedReload || !!savedRisk?.onlineResearchMissing || !position} />)}
              {executions[rec.assetId]?.status !== 'open' && executions[rec.assetId] && <p
                className="text-xs font-bold text-emerald-400" data-testid={`recommendation-execution-${rec.assetId}`}>
                {executions[rec.assetId].status === 'done' ? 'Done' : 'Teilweise umgesetzt'} · {euros(executions[rec.assetId].amountEUR)} erfasst
                {executions[rec.assetId].remainingEUR !== null && executions[rec.assetId].status !== 'done' && ` · ${euros(executions[rec.assetId].remainingEUR!)} offen`}
              </p>}
              {rec.tradeDecision ? <TradeDecisionReview decision={rec.tradeDecision} />
                : rec.action === 'Verkaufen' && <p className="text-xs text-sky-200">Diese gespeicherte Empfehlung enthält noch keine Abwägung von Halten und Reduzieren mit Kursszenarien. Über „Neu analysieren“ ergänzen.</p>}
              {!searchDataMissing && typeof rec.plannedAmountEUR === 'number' && !result.allocationPlan?.positions.some(position => position.key === String(rec.assetId)) && <p className="text-xs text-gray-400">Geplanter {rec.action === 'Verkaufen' ? 'Brutto-Verkaufsbetrag' : 'Kaufbetrag'} im Szenario: {euros(rec.plannedAmountEUR)}</p>}
              {rec.orderRecommendation && <div className="rounded border border-indigo-400/20 bg-indigo-500/5 p-3 text-xs text-gray-300 space-y-1" aria-label="Empfohlene Orderart">
                <p className="m-0"><span className="font-bold text-white">Orderart:</span> {rec.orderRecommendation.type === 'market' ? 'Market' : rec.orderRecommendation.type === 'limit' ? 'Limit' : rec.orderRecommendation.type === 'stop' ? 'Stop-Market' : 'Trailing Stop Loss'}{rec.orderRecommendation.validity === 'day' ? ' · tagesgültig' : rec.orderRecommendation.validity === '360-days' ? ' · 360 Tage' : ''}</p>
                <p className="m-0"><span className="font-bold text-white">Ausführung:</span> {rec.orderRecommendation.execution === 'finpal-preview' ? 'FinPal-Preview vor Bestätigung' : 'manuell bei Trade Republic'}</p>
                <p className="m-0">{rec.orderRecommendation.priceInstruction}</p><p className="m-0">{rec.orderRecommendation.rationale}</p>
                {rec.orderRecommendation.type === 'trailing-stop' && <p className="m-0 text-amber-200">Manuell in der aktuellen Trade-Republic-Ordermaske prüfen: Referenzkurs, Nachlaufabstand und Gültigkeit werden nicht von FinPal übermittelt.</p>}
              </div>}
              {rec.updatedAt && <p className="text-xs text-gray-400">Einzelanalyse vom {formatSyncTime(rec.updatedAt)} · {rec.model}. Portfolio-Zusammenfassung und übrige Empfehlungen stammen aus der Gesamtanalyse.</p>}
              <EltifValuation position={position} evidence={rec.navEvidence} />
              <AnalysisMessages infos={rec.infos} warnings={rec.rationale === RISK_REVIEW_DEFERRED_RATIONALE
                ? rec.warnings?.filter(message => message !== RISK_REVIEW_RECOMMENDATION_DEFERRED) : rec.warnings} />
              {savedRecommendation && !researchNotice && <p className="text-xs text-amber-200 whitespace-pre-wrap">Risiken: {rec.risk}</p>}
              {rec.tradeCheck && <div className="rounded border border-white/10 bg-slate-950/30 p-3 text-xs text-gray-300 space-y-2" aria-label="Kosten- und Steuerprüfung">
                <p className="m-0"><span className="font-bold text-white">Kosten:</span> {rec.tradeCheck.costs}</p>
                <p className="m-0"><span className="font-bold text-white">Steuern:</span> {rec.tradeCheck.taxes}</p>
                <p className="m-0"><span className="font-bold text-white">Ergebnis:</span> {rec.tradeCheck.conclusion}</p>
              </div>}
              <div className="flex flex-wrap gap-2 mt-2">{[...new Set([...('navEvidence' in rec ? rec.navEvidence?.sourceIndexes ?? [] : []), ...(rec.tradeDecision?.scenarios.flatMap(s => s.sourceIndexes) ?? [])])].map(index => <a key={index} href={result.sources[index].url} onClick={e => openSource(e, result.sources[index].url)} target="_blank" rel="noopener noreferrer" className="text-xs text-indigo-300 underline">[{index}] {result.sources[index].title}</a>)}</div>
            </article>;
            })}
          </div>
          {result.newAssetRecommendations && <section aria-label="Neue Kaufideen" className="space-y-3">
            <H5 className="text-sm text-indigo-300">Neue Kaufideen</H5>
            <p className="text-xs text-gray-400">Mögliche Ergänzungen zu deinem Portfolio, passend zu Anlageprofil und Kaufbudget.</p>
            {!result.newAssetRecommendations.length && <p className="text-sm text-gray-400">Keine passenden neuen Assets mit ausreichenden Belegen gefunden.</p>}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
              {result.newAssetRecommendations.slice().sort(compareRecommendations).map((rec, i) => <article key={i} className="rounded-lg border border-white/10 p-4">
                <div className="flex justify-between items-start gap-3">
                  <span className="font-bold text-sm text-white">{rec.name}</span>
                  <span className={`text-xs font-bold ${rec.action === 'Kaufen' ? 'text-emerald-400' : 'text-amber-300'}`}>{rec.action}</span>
                </div>
                <p className="text-xs text-gray-400">{rec.type}{rec.isin && ` · ISIN: ${rec.isin}`}{rec.symbol && ` · Ticker: ${rec.symbol}`}</p>
                {rec.marketQuote ? <div data-testid="candidate-market-quote" className="text-xs text-gray-400 my-2 break-words">
                  <p>EUR-Börsenkurs: {new Intl.NumberFormat('de-DE', { maximumFractionDigits: 4 }).format(rec.marketQuote.price)} EUR · {rec.marketQuote.exchange}{rec.marketQuote.symbol && ` · ${rec.marketQuote.symbol}`}</p>
                  <p>Kurszeitpunkt: {new Date(rec.marketQuote.quoteAsOf).toLocaleString('de-DE')} · Abgerufen: {new Date(rec.marketQuote.fetchedAt).toLocaleString('de-DE')}</p>
                  <p>Letzter Börsenkurs; Ausführungspreis und Handelbarkeit beim Depotanbieter sind nicht bestätigt.</p>
                  <a href={rec.marketQuote.source.url} onClick={e => openSource(e, rec.marketQuote!.source.url)} target="_blank" rel="noopener noreferrer" className="text-indigo-300 underline">{rec.marketQuote.source.title}</a>
                </div> : rec.marketQuote === null && <p data-testid="candidate-market-quote" className="text-xs text-gray-400 my-2 break-words">EUR-Kursabruf geprüft: Kein eindeutig zugeordneter aktueller EUR-Kurs mit Kurszeitpunkt verfügbar. Die übrige Analyse wird fortgesetzt.</p>}
                <AssetOptimizationDetails plan={result.allocationPlan} allocationKey={allocationCandidateKey(rec)} assetType={rec.type} onOpenSource={openSource} />
                <p className="text-sm text-gray-300 whitespace-pre-wrap">{rec.rationale}</p>
                {typeof rec.plannedAmountEUR === 'number' && !result.allocationPlan?.positions.some(position => position.key === allocationCandidateKey(rec)) && <p className="text-xs text-gray-400">Geplanter Kaufbetrag im Szenario: {euros(rec.plannedAmountEUR)}</p>}
                {rec.orderRecommendation && <div className="rounded border border-indigo-400/20 bg-indigo-500/5 p-3 text-xs text-gray-300 space-y-1" aria-label="Empfohlene Orderart">
                  <p className="m-0"><span className="font-bold text-white">Orderart:</span> {rec.orderRecommendation.type === 'market' ? 'Market' : rec.orderRecommendation.type === 'limit' ? 'Limit' : rec.orderRecommendation.type === 'stop' ? 'Stop-Market' : 'Trailing Stop Loss'}{rec.orderRecommendation.validity === 'day' ? ' · tagesgültig' : rec.orderRecommendation.validity === '360-days' ? ' · 360 Tage' : ''}</p>
                  <p className="m-0"><span className="font-bold text-white">Ausführung:</span> {rec.orderRecommendation.execution === 'finpal-preview' ? 'FinPal-Preview vor Bestätigung' : 'manuell bei Trade Republic'}</p>
                  <p className="m-0">{rec.orderRecommendation.priceInstruction}</p><p className="m-0">{rec.orderRecommendation.rationale}</p>
                  {rec.orderRecommendation.type === 'trailing-stop' && <p className="m-0 text-amber-200">Manuell in der aktuellen Trade-Republic-Ordermaske prüfen: Referenzkurs, Nachlaufabstand und Gültigkeit werden nicht von FinPal übermittelt.</p>}
                </div>}
                <p className="text-xs text-amber-200 whitespace-pre-wrap">Risiken: {rec.risk}</p>
                <div className="flex flex-wrap gap-2 mt-2">{[...new Set(rec.sourceIndexes)].map(index => <a key={index} href={result.sources[index].url} onClick={e => openSource(e, result.sources[index].url)} target="_blank" rel="noopener noreferrer" className="text-xs text-indigo-300 underline">[{index}] {result.sources[index].title}</a>)}</div>
              </article>)}
            </div>
          </section>}
          <details className="text-xs text-gray-400"><summary className="cursor-pointer">{result.mode === 'local' ? `Deterministisch gefundene Online- und Marktdatenquellen (${result.sources.length})` : `Webrecherchequellen (${result.sources.length})`}</summary><ul className="mt-2 space-y-1">{result.sources.map((source, index) => <li key={index}><a href={source.url} onClick={e => openSource(e, source.url)} target="_blank" rel="noopener noreferrer" className="text-indigo-300 underline">[{index}] {source.title}</a></li>)}</ul></details>
        </section>}
      </div>}
    </Card>
  );
}
