import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { render } from '../../../../../testing/test-utils';
import { setupStore } from '../../../../store';
import { setCashInternal } from '../../../../store/cash/cash.reducer';
import { setTransactionsInternal } from '../../../../store/transactions/transactions.reducer';
import { setDividendsInternal } from '../../../../store/dividends/dividends.reducer';
import { analysisProgressReceived, analyzePortfolio, ANALYSIS_LOG_KEY } from '../../../../store/portfolioAnalysis/portfolioAnalysis.reducer';
import AssetList from '../../AssetsRoute/components/AssetList/AssetList';
import { buildAnalysisPositions, type PortfolioAnalysisRequest } from '../../../../utils/portfolioAnalysis';
import { orderBasis } from '../../../../utils/openOrderAnalysis';
import PortfolioAnalysis, { ANALYSIS_PROFILE_KEY, ANALYSIS_MODEL_KEY, ANALYSIS_REASONING_KEY, AssetRecommendationStatus, AssetResearchIndicator, PrimaryDocumentsIndicator, RiskReview, comparableAnalysisSnapshot, primaryFreshnessNeedsCheck } from './PortfolioAnalysis';
import AnalysisRoute from '../AnalysisRoute';
import { MARKET_PRICE_UPDATED_AT_KEY, MARKET_PRICE_UPDATED_EVENT } from '../../../../utils/syncTimestamps';
import { tradeDecisionFixture } from '../../../../../testing/fixtures/tradeDecision';
import { buildInvestorContext, readInvestorFacts, saveInvestorFacts } from '../../../../utils/investorFacts';
import { buildForecastAllocation } from '../../../../utils/portfolioForecastOptimization';
import { returnForecastFixture } from '../../../../../testing/fixtures/returnForecast';
import { RISK_REVIEW_RECOMMENDATION_DEFERRED, RISK_REVIEW_DEFERRED_RATIONALE } from '../../../../utils/analysisMessages';

const assets = [
  { ID: 1, name: 'Stock Asset', type: 'Stock', current_shares: 2, price: 50 },
  { ID: 2, name: 'Crypto Asset', type: 'Crypto', current_shares: 1, price: 75 },
  { ID: 3, name: 'Sold Asset', current_shares: 0 },
] as Asset[];
const chatGpt = { connected: true, activeClientId: 'test-client', accounts: [{ clientId: 'test-client', label: 'Test account', connected: true }] };
beforeEach(() => {
  localStorage.clear();
  window.API = {
    sendToDB: jest.fn(),
    sendToYahooFinanceAPI: jest.fn().mockResolvedValue(null),
    getPortfolioAIStatus: jest.fn().mockResolvedValue({ hasApiKey: false, secureStorageAvailable: true, model: 'api-model', chatGpt }),
    getPortfolioChatGptModels: jest.fn().mockResolvedValue([{ slug: 'account-model', displayName: 'Available model' }]),
    refreshPortfolioForecast: jest.fn(),
    refreshPortfolioPrimaryRisk: jest.fn(),
    refreshPortfolioResearch: jest.fn(),
    evaluatePortfolioResearch: jest.fn(),
    analyzePortfolio: jest.fn().mockResolvedValue({ summary: 'Diversifikation prüfen', warnings: ['Risiken berücksichtigen'], sources: [{ title: 'Report', url: 'https://example.com/report' }], generatedAt: '2026-10-02T10:00:00Z', priceUpdatedAt: null, model: 'account-model', recommendations: [
      { assetId: 1, action: 'Halten', rationale: 'Begründung', risk: 'Risiko', sourceIndexes: [0], tradeCheck: {
        costs: '100 EUR Marktwert, 1 EUR Gebühren entsprechen 1 %.', taxes: 'Verlusttöpfe unbekannt.', conclusion: 'Kein Verkauf zur Bereinigung.',
      } },
      { assetId: 2, action: 'Prüfen', rationale: 'Mehr Daten nötig', risk: 'Volatilität', sourceIndexes: [] },
    ] }),
  };
});

async function open() {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Portfolio analysieren' })); });
}

async function openAISettings() {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'KI-Einstellungen' })); });
}

it.each([false, true])('shows and saves the strategy inside the Bitcoin card with a saved analysis: %s', async saved => {
  const store = setupStore({ assets: [
    { ...assets[0], isin: '', currencySymbol: 'EUR' },
    { ...assets[1], name: 'Bitcoin', isin: '', symbol: 'BTC', currencySymbol: 'EUR', price: 100 },
  ] });
  if (saved) {
    const report = await window.API.analyzePortfolio!({} as never);
    const request: PortfolioAnalysisRequest = { provider: 'api', positions: [], priceUpdatedAt: null,
      profile: { goal: 'growth', risk: 'medium', horizonYears: 10, buyBudget: 0 } };
    store.dispatch(analyzePortfolio.fulfilled({ report, snapshot: '' }, 'initial', { request, snapshot: '' }));
  }
  const first = render(<PortfolioAnalysis standalone priceUpdatedAt={null} />, { store });
  const openBitcoinFacts = () => fireEvent.click(screen.getByText('Dauerhafte Angaben zu Bitcoin', { exact: false }));
  const region = () => within(within(screen.getByTestId('investor-facts-2')).getByRole('region', { name: 'Bitcoin-Strategie' }));
  expect(screen.getByTestId('investor-facts-2')).not.toHaveAttribute('open');
  openBitcoinFacts();
  expect(screen.getByTestId('investor-facts-2')).toHaveAttribute('open');
  expect(screen.getAllByRole('region', { name: 'Bitcoin-Strategie' })).toHaveLength(1);
  await act(async () => {
    fireEvent.change(region().getByLabelText('Bitcoin-Obergrenze (%)'), { target: { value: '4' } });
    fireEvent.change(region().getByLabelText('Angenommener Bitcoin-Kursrückgang (%)'), { target: { value: '75' } });
  });
  expect(region().getByText(/Obergrenze ist überschritten/)).toHaveTextContent('50 %');
  expect(region().getByText(/37,5 Prozentpunkte/)).toHaveTextContent('75,00');
  first.unmount();
  await act(async () => { render(<PortfolioAnalysis standalone priceUpdatedAt={null} />, { store }); });
  openBitcoinFacts();
  expect(region().getByLabelText('Bitcoin-Obergrenze (%)')).toHaveValue(4);
  expect(region().getByLabelText('Angenommener Bitcoin-Kursrückgang (%)')).toHaveValue(75);
});

it.each([false, true])('displays broker orders by asset with and without a saved analysis (%s)', async (saved) => {
  const held = { ...assets[0], isin: 'US0000000001' };
  const prospective = { ...assets[2], isin: 'US0000000002', name: 'Kaufziel' };
  const sell = { id: 'sale', isin: held.isin, side: 'sell' as const, remainingQuantity: 1 };
  const buy = { id: 'buy', isin: prospective.isin, side: 'buy' as const, remainingQuantity: 3 };
  window.API.getTradeRepublicOpenOrders = jest.fn().mockResolvedValue({ snapshot: { fetchedAt: '2026-12-03T10:00:00Z', orders: [sell, buy] } });
  const store = setupStore({ assets: [held, prospective] });
  if (saved) {
    const report = await window.API.analyzePortfolio!({} as never);
    report.mode = 'ai';
    report.openOrderReviews = [
      { assetId: held.ID, orderBasis: orderBasis(sell), decision: 'Beibehalten', rationale: 'Verkaufsorder geprüft.', sourceIndexes: [0] },
      { assetId: prospective.ID, orderBasis: orderBasis(buy), decision: 'Ändern', rationale: 'Kauforder geprüft.', sourceIndexes: [0] },
    ];
    const request: import('../../../../utils/portfolioAnalysis').PortfolioAnalysisRequest = {
      provider: 'api', positions: buildAnalysisPositions([held, prospective]), priceUpdatedAt: null,
      profile: { goal: 'growth', risk: 'medium', horizonYears: 10, buyBudget: 0 },
    };
    store.dispatch(analyzePortfolio.fulfilled({ report, snapshot: '' }, 'initial', { request, snapshot: '' }));
  }
  render(<PortfolioAnalysis standalone priceUpdatedAt={null} />, { store });
  const sale = await screen.findByText('Verkauf · 1 offen');
  expect(sale.closest('article')).toHaveTextContent(held.name);
  expect(screen.getByText('Kauf · 3 offen').closest('article')).toHaveTextContent(prospective.name);
  expect(screen.getAllByRole('region', { name: 'Offene Trade-Republic-Orders' })).toHaveLength(2);
  if (saved) {
    const card = screen.getByRole('region', { name: 'KI-Analyseergebnis für Kaufziel' }).closest('article')!;
    expect(card).toHaveTextContent('Kauforder geprüft.');
    expect(sale.closest('article')).toHaveTextContent('Verkaufsorder geprüft.');
    for (const name of ['Aktueller Kurs für Kaufziel', 'Online-Recherche für Kaufziel', 'Unternehmens- und Produktrisiken', 'Prognose und Zielgewichtung Kaufziel'])
      expect(within(card).getByRole('region', { name })).toBeVisible();
    expect(within(card).getByLabelText('Kosten- und Steuerprüfung der Order')).toBeVisible();
  }
});

it('shows cached search results for a held asset without a saved recommendation', async () => {
  const report = await window.API.analyzePortfolio!({} as never);
  report.mode = 'ai';
  report.recommendations = report.recommendations.filter(item => item.assetId !== 2);
  window.API.getPortfolioResearchStatus = jest.fn().mockResolvedValue([{ assetId: 2,
    fetchedAt: new Date(Date.now() - 1000).toISOString(), expiresAt: new Date(Date.now() + 60000).toISOString(),
    text: '1 Nachrichtentreffer. Treffer sind Suchbelege und wurden nicht semantisch als Tatsachen oder Empfehlungen interpretiert.',
    sources: [{ title: 'Gefundene Meldung', url: 'https://example.com/news' }] }]);
  const request: import('../../../../utils/portfolioAnalysis').PortfolioAnalysisRequest = { provider: 'api', positions: buildAnalysisPositions(assets), priceUpdatedAt: null,
    profile: { goal: 'growth' as const, risk: 'medium' as const, horizonYears: 10, buyBudget: 0 } };
  const store = setupStore({ assets });
  store.dispatch(analyzePortfolio.fulfilled({ report, snapshot: '' }, 'initial', { request, snapshot: '' }));
  render(<PortfolioAnalysis standalone priceUpdatedAt={null} />, { store });
  const section = screen.getByRole('region', { name: 'Online-Recherche für Crypto Asset' });
  const analysis = screen.getByRole('region', { name: 'KI-Analyseergebnis für Crypto Asset' });
  expect(within(analysis).getByRole('button', { name: 'Asset 2 neu analysieren' })).toBeDisabled();
  const card = analysis.closest('article')!;
  expect(within(card).getByText('Noch nicht analysiert')).toBeInTheDocument();
  const risk = within(card).getByRole('region', { name: 'Unternehmens- und Produktrisiken' });
  expect(within(risk).getByText('Noch nicht geprüft')).toBeInTheDocument();
  expect(within(risk).getByText(/noch keine inhaltliche Prüfung/)).toBeInTheDocument();
  expect(within(risk).queryByText('Geprüft · offene Punkte')).not.toBeInTheDocument();
  expect(within(risk).queryByText('Befunde anzeigen')).not.toBeInTheDocument();
  const riskButton = within(risk).getByRole('button', { name: 'Unternehmens- und Produktrisiken für Asset 2 prüfen' });
  expect(riskButton).toBeEnabled();
  jest.mocked(window.API.refreshPortfolioPrimaryRisk!).mockResolvedValue({ ...report, fundamentalRisks: [{ key: '2', status: 'unknown', materialRisks: [], rationale: 'Prüfung abgeschlossen.', sources: [], primaryDocumentsCheckedAt: new Date().toISOString() }] });
  fireEvent.click(riskButton);
  await waitFor(() => expect(window.API.refreshPortfolioPrimaryRisk).toHaveBeenCalledWith(expect.objectContaining({ id: 2, shares: 1 }), expect.anything(), false, expect.any(String)));
  await waitFor(() => expect(within(risk).queryByText('Noch nicht geprüft')).not.toBeInTheDocument());
  expect(within(card).queryByText(/Risiken: Kein assetbezogener/)).not.toBeInTheDocument();
  await waitFor(() => expect(within(section).getByText('Online-Recherche: gültig')).toBeInTheDocument());
  fireEvent.click(within(section).getByText('Online-Recherche: gültig'));
  expect(within(section).getByText('1 Nachrichtentreffer.')).toBeInTheDocument();
  expect(within(section).getByRole('link', { name: 'Gefundene Meldung' })).toHaveAttribute('href', 'https://example.com/news');
});

it('blocks an unverified report status, sorts it before reanalysis, and clears it after a successful check', async () => {
  const report = await window.API.analyzePortfolio!({} as never);
  report.mode = 'ai';
  report.recommendations = [
    { assetId: 1, action: 'Prüfen', rationale: RISK_REVIEW_DEFERRED_RATIONALE, risk: '', sourceIndexes: [], executionBlocker: null },
    { assetId: 2, action: 'Kaufen', rationale: 'Gespeicherte Empfehlung', risk: '', sourceIndexes: [], executionBlocker: null },
  ];
  report.fundamentalRisks = [{ key: '1', status: 'assessed', materialRisks: [], rationale: '', sources: [] }];
  const source = { title: 'Bericht', url: 'https://example.com/report' };
  const pending = { assetId: 2, loadedAt: new Date().toISOString(), sources: [source], needsRefresh: true,
    freshnessSupported: true, publicationCheckVerified: false, freshnessCheckSucceeded: false };
  window.API.getPortfolioPrimaryDocumentStatus = jest.fn().mockResolvedValue([pending]);
  window.API.checkPortfolioPrimaryDocumentFreshness = jest.fn().mockResolvedValue({ ...pending, needsRefresh: false,
    freshnessCheckSucceeded: true, publicationCheckVerified: true, freshnessCheckedAt: new Date().toISOString() });
  const request: import('../../../../utils/portfolioAnalysis').PortfolioAnalysisRequest = { provider: 'api', positions: buildAnalysisPositions(assets), priceUpdatedAt: null,
    profile: { goal: 'growth', risk: 'medium', horizonYears: 10, buyBudget: 0 } };
  const store = setupStore({ assets });
  store.dispatch(analyzePortfolio.fulfilled({ report, snapshot: '' }, 'initial', { request, snapshot: '' }));
  render(<PortfolioAnalysis standalone priceUpdatedAt={null} />, { store });
  await screen.findByLabelText('Blockiert – Handelsstatus für Crypto Asset');
  const blockedCard = screen.getByRole('region', { name: 'KI-Analyseergebnis für Crypto Asset' }).closest('article')!;
  const deferredCard = screen.getByRole('region', { name: 'KI-Analyseergebnis für Stock Asset' }).closest('article')!;
  expect(blockedCard.compareDocumentPosition(deferredCard) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(within(blockedCard).getByText('Primärberichte: Aktualität prüfen')).toBeInTheDocument();
  expect(screen.getByLabelText('Erneut analysieren – Handelsstatus für Stock Asset')).toBeInTheDocument();
  fireEvent.click(within(blockedCard).getByRole('button', { name: 'Aktualität der Primärberichte prüfen' }));
  await screen.findByLabelText('Kaufen – Handelsstatus für Crypto Asset');
  expect(deferredCard.compareDocumentPosition(blockedCard) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it('blocks a saved buy and disables analysis until newly discovered documents are loaded', async () => {
  const report = await window.API.analyzePortfolio!({} as never);
  report.mode = 'ai';
  report.recommendations[1] = { assetId: 2, action: 'Kaufen', rationale: 'Gespeicherte Empfehlung', risk: '', sourceIndexes: [] };
  const source = { title: 'Bericht', url: 'https://example.com/report' };
  window.API.getPortfolioPrimaryDocumentStatus = jest.fn().mockResolvedValue([{ assetId: 2, loadedAt: new Date().toISOString(), sources: [source],
    needsRefresh: true, freshnessSupported: true, freshnessMethod: 'vanguard', publicationCheckVerified: true,
    freshnessCheckSucceeded: true, freshnessCheckedAt: new Date().toISOString(), newerReportAvailable: true }]);
  const request: import('../../../../utils/portfolioAnalysis').PortfolioAnalysisRequest = { provider: 'api', positions: buildAnalysisPositions(assets), priceUpdatedAt: null,
    profile: { goal: 'growth', risk: 'medium', horizonYears: 10, buyBudget: 0 } };
  const store = setupStore({ assets });
  store.dispatch(analyzePortfolio.fulfilled({ report, snapshot: '' }, 'initial', { request, snapshot: '' }));
  render(<PortfolioAnalysis standalone priceUpdatedAt={null} />, { store });
  const label = await screen.findByLabelText('Blockiert – Handelsstatus für Crypto Asset');
  const card = screen.getByRole('region', { name: 'KI-Analyseergebnis für Crypto Asset' }).closest('article')!;
  expect(within(card).getByText('Primärberichte: neue oder geänderte Unterlagen · neu laden')).toBeInTheDocument();
  expect(within(card).getByRole('button', { name: 'Asset 2 neu analysieren' })).toBeDisabled();
  expect(within(card).getByRole('button', { name: 'Unternehmens- und Produktrisiken für Asset 2 prüfen' })).toBeDisabled();
  expect(within(card).getByRole('button', { name: 'Primärberichte neu laden' })).toBeEnabled();
  fireEvent.mouseEnter(label);
  expect(await screen.findByText('Vor der Analyse zuerst die neuen oder geänderten Berichte laden.')).toBeInTheDocument();
});

it('distinguishes old cached research links without calling them primary sources', async () => {
  const report = await window.API.analyzePortfolio!({} as never);
  window.API.getPortfolioResearchStatus = jest.fn().mockResolvedValue([{ assetId: 1,
    fetchedAt: new Date(Date.now() - 1000).toISOString(), expiresAt: new Date(Date.now() + 60000).toISOString(),
    text: 'Keine Nachrichtentreffer', sources: [
      { title: 'Bekannte Primärquelle für Stock Asset', url: 'https://example.com/' },
      { title: 'Bekannte Primärquelle für Stock Asset', url: 'https://example.com/reports/annual.pdf' },
    ] }]);
  const request: import('../../../../utils/portfolioAnalysis').PortfolioAnalysisRequest = { provider: 'api', positions: buildAnalysisPositions(assets), priceUpdatedAt: null,
    profile: { goal: 'growth', risk: 'medium', horizonYears: 10, buyBudget: 0 } };
  const store = setupStore({ assets });
  store.dispatch(analyzePortfolio.fulfilled({ report, snapshot: '' }, 'initial', { request, snapshot: '' }));
  render(<PortfolioAnalysis standalone priceUpdatedAt={null} />, { store });
  const section = screen.getByRole('region', { name: 'Online-Recherche für Stock Asset' });
  await waitFor(() => expect(within(section).getByText('Online-Recherche: gültig')).toBeInTheDocument());
  fireEvent.click(within(section).getByText('Online-Recherche: gültig'));
  expect(within(section).getByRole('link', { name: 'Bekannter Recherchelink: example.com' })).toHaveAttribute('href', 'https://example.com/');
  expect(within(section).getByRole('link', { name: 'Bekannter Recherchelink: example.com/reports/annual.pdf' })).toHaveAttribute('href', 'https://example.com/reports/annual.pdf');
  expect(within(section).queryByText(/Bekannte Primärquelle/)).not.toBeInTheDocument();
});

it('shows startup research progress and preserves stale results when an update fails', async () => {
  const report = await window.API.analyzePortfolio!({} as never);
  report.mode = 'ai';
  window.API.getPortfolioResearchStatus = jest.fn().mockResolvedValue([{ assetId: 1,
    fetchedAt: new Date(Date.now() - 26 * 3600000).toISOString(), expiresAt: new Date(Date.now() - 2 * 3600000).toISOString(),
    text: 'Frühere Suche', sources: [{ title: 'Alte Quelle', url: 'https://example.com/old' }],
    startupRefresh: { state: 'failed', completed: 2, total: 3, reused: 1, updated: 0, failed: 1, error: 'Anbieter nicht erreichbar.' } }]);
  const request: import('../../../../utils/portfolioAnalysis').PortfolioAnalysisRequest = { provider: 'api', positions: buildAnalysisPositions(assets), priceUpdatedAt: null,
    profile: { goal: 'growth', risk: 'medium', horizonYears: 10, buyBudget: 0 } };
  const store = setupStore({ assets });
  store.dispatch(analyzePortfolio.fulfilled({ report, snapshot: '' }, 'initial', { request, snapshot: '' }));
  render(<PortfolioAnalysis standalone priceUpdatedAt={null} />, { store });
  await waitFor(() => expect(screen.getByText(/2 von 3 Assets abgeschlossen/)).toHaveTextContent('1 aus Cache'));
  const section = screen.getByRole('region', { name: 'Online-Recherche für Stock Asset' });
  fireEvent.click(within(section).getByText('Online-Recherche: Aktualisierung fehlgeschlagen'));
  expect(within(section).getByRole('alert')).toHaveTextContent('Anbieter nicht erreichbar.');
  expect(within(section).getByText('Vorherige Suchdaten; nicht mehr aktuell.')).toBeVisible();
  expect(within(section).getByText('Frühere Suche')).toBeVisible();
  expect(within(section).getByRole('link', { name: 'Alte Quelle' })).toBeVisible();
});

it('shows the deferred recommendation in the analysis result without a duplicate warning', async () => {
  const report = await window.API.analyzePortfolio!({} as never);
  report.mode = 'ai';
  report.recommendations[0].warnings = [RISK_REVIEW_RECOMMENDATION_DEFERRED, 'Weitere konkrete Warnung'];
  report.recommendations[0].rationale = RISK_REVIEW_DEFERRED_RATIONALE;
  const request: import('../../../../utils/portfolioAnalysis').PortfolioAnalysisRequest = { provider: 'api', positions: buildAnalysisPositions(assets), priceUpdatedAt: null,
    profile: { goal: 'growth', risk: 'medium', horizonYears: 10, buyBudget: 0 } };
  const store = setupStore({ assets });
  store.dispatch(analyzePortfolio.fulfilled({ report, snapshot: '' }, 'initial', { request, snapshot: '' }));
  render(<PortfolioAnalysis standalone priceUpdatedAt={null} />, { store });
  const analysis = screen.getByRole('region', { name: 'KI-Analyseergebnis für Stock Asset' });
  const card = analysis.closest('article')!;
  expect(within(analysis).getByText(RISK_REVIEW_DEFERRED_RATIONALE)).toBeVisible();
  expect(within(card).queryByText(/Die bisherige Anlageempfehlung wurde/)).not.toBeInTheDocument();
  expect(within(card).getByText('Weitere konkrete Warnung')).toBeInTheDocument();
  const other = screen.getByRole('region', { name: 'KI-Analyseergebnis für Crypto Asset' }).closest('article')!;
  expect(within(other).queryByText(/Die bisherige Anlageempfehlung wurde/)).not.toBeInTheDocument();
  expect(within(other).getByText('Mehr Daten nötig')).toBeInTheDocument();
});

it('shows the running analysis log and restores the last log after a restart', async () => {
  const { store, unmount } = render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: { assets } });
  await open();
  const request: import('../../../../utils/portfolioAnalysis').PortfolioAnalysisRequest = { provider: 'api', positions: buildAnalysisPositions(assets), priceUpdatedAt: null,
    profile: { goal: 'growth' as const, risk: 'medium' as const, horizonYears: 10, buyBudget: 0 } };
  act(() => {
    store.dispatch(analyzePortfolio.pending('log-run', { request, snapshot: '' }));
    store.dispatch(analysisProgressReceived({ requestId: 'log-run', progress: { stage: 'research', activeAssetId: 1, logDetail: 'Recherche abgeschlossen: 2 Quellen gefunden.', researchCompleted: 1, researchTotal: 2, lastActivityAt: Date.now() } }));
    store.dispatch(analysisProgressReceived({ requestId: 'log-run', progress: { stage: 'research', logDetail: 'Online-Recherche wurde ausgeführt', researchCompleted: 2, researchTotal: 2, lastActivityAt: Date.now() } }));
    store.dispatch(analysisProgressReceived({ requestId: 'log-run', progress: { stage: 'risk-review', activeAssetId: 1, activeRiskStep: 'saved-review', researchCompleted: 0, researchTotal: 2, lastActivityAt: Date.now() } }));
  });
  expect(screen.getByText('Protokoll der laufenden Analyse')).toBeInTheDocument();
  expect(screen.getByText('Protokoll der laufenden Analyse').closest('details')).toHaveAttribute('open');
  const log = within(screen.getByRole('list', { name: 'Analyseprotokoll' }));
  const researchRow = within(log.getByText('Recherche abgeschlossen: 2 Quellen gefunden.').closest('li')!);
  expect(researchRow.getByText('Online-Recherche wird ausgeführt')).toBeInTheDocument();
  expect(researchRow.getByText('Stock Asset')).toBeInTheDocument();
  expect(researchRow.getByText('1/2 Assets abgeschlossen')).toBeInTheDocument();
  expect(log.getByText('Online-Recherche wurde ausgeführt').closest('li')).toHaveTextContent('2/2 Assets abgeschlossen');
  const riskRow = within(log.getByText('Berichte geladen und ausgewertet?').closest('li')!);
  expect(riskRow.getByText('Risikoprüfung')).toBeInTheDocument();
  expect(riskRow.getByText('Stock Asset')).toBeInTheDocument();
  expect(riskRow.getByText('0/2 Assets abgeschlossen')).toBeInTheDocument();
  fireEvent.click(screen.getByText('Protokoll der laufenden Analyse'));
  expect(screen.getByText('Protokoll der laufenden Analyse').closest('details')).not.toHaveAttribute('open');
  expect(localStorage.getItem(ANALYSIS_LOG_KEY)).toContain('Recherche abgeschlossen');
  unmount();
  render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: { assets } });
  await open();
  expect(screen.getByText('Protokoll der letzten Analyse')).toBeInTheDocument();
  expect(screen.getByText('Protokoll der letzten Analyse').closest('details')).toHaveAttribute('open');
  expect(screen.getByText(/Ausgang ist nicht bekannt/)).toBeInTheDocument();
});

it('saves the reasoning setting immediately and restores it when the view remounts', async () => {
  const view = render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: { assets } });
  await open();
  await openAISettings();
  expect(screen.getByLabelText(/Reasoning-Aufwand/)).toHaveValue('low');
  fireEvent.change(screen.getByLabelText(/Reasoning-Aufwand/), { target: { value: 'high' } });
  expect(localStorage.getItem(ANALYSIS_REASONING_KEY)).toBe('high');
  view.unmount();
  render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: { assets } });
  await open();
  await openAISettings();
  expect(screen.getByLabelText(/Reasoning-Aufwand/)).toHaveValue('high');
});

it('shows a blocked card status and moves the trade status details into its tooltip', async () => {
  const base = { assetId: 1, action: 'Halten' as const, rationale: 'Begründung', risk: 'Risiko', sourceIndexes: [] as number[] };
  const view = render(<div>
    <AssetRecommendationStatus assetName="Frei" recommendation={{ ...base, action: 'Kaufen', plannedAmountEUR: 100, executionBlocker: null }} />
    <AssetRecommendationStatus assetName="Blockiert" recommendation={{ ...base, executionBlocker: 'independent' }} />
    <AssetRecommendationStatus assetName="Kostenblock" recommendation={{ ...base, executionBlocker: 'independent',
      rationale: 'Ausschließlich die den Restwert übersteigenden Verkaufskosten sprechen für unverändertes Belassen.',
      tradeCheck: { costs: 'Marktwert 0,68 EUR; rechnerischer Vollverkaufserlös −0,32 EUR.', taxes: 'Nicht relevant.',
        conclusion: 'Keine reguläre Verkaufsorder, deren Gebühr den Restwert aufzehrt.' } }} />
    <AssetRecommendationStatus assetName="Strategisch" recommendation={{ ...base, executionBlocker: 'independent',
      rationale: 'Es gibt keine belegte aktuelle Unverkäuflichkeit. Bei langem Horizont bleibt das Aufwärtspotenzial erhalten.',
      tradeCheck: { costs: 'Die Gebühren verhindern den Verkauf nicht.', taxes: 'Kein erfundenes Steuerhindernis.',
        conclusion: 'Strategische Abweichung vom unsicheren Zwölfmonatsmodell.' } }} />
    <AssetRecommendationStatus assetName="Finanzierung" recommendation={{ ...base, executionBlocker: 'funding-only' }} />
    <AssetRecommendationStatus assetName="Größe" recommendation={{ ...base, executionBlocker: 'scale-only' }} />
    <AssetRecommendationStatus assetName="Prüfbedarf" recommendation={{ ...base, action: 'Prüfen', executionBlocker: null }} />
    <AssetRecommendationStatus assetName="Aktualisiert" recommendation={{ ...base, action: 'Prüfen', executionBlocker: null, rationale: RISK_REVIEW_DEFERRED_RATIONALE }} />
    <AssetRecommendationStatus assetName="Offene Risikoprüfung" recommendation={{ ...base, action: 'Prüfen', rationale: RISK_REVIEW_DEFERRED_RATIONALE }} risk={{ key: '1', status: 'unknown', materialRisks: ['concentration'], rationale: 'Produktstruktur: offen', sources: [] }} />
    <AssetRecommendationStatus assetName="Restunsicherheit" recommendation={{ ...base, action: 'Prüfen', rationale: RISK_REVIEW_DEFERRED_RATIONALE }} risk={{ key: '1', status: 'unknown', decisionReadiness: 'reviewed-uncertainty', materialRisks: ['financing'], rationale: 'Geprüfte Restunsicherheit', sources: [] }} />
    <AssetRecommendationStatus assetName="Konkreter Blocker" recommendation={{ ...base, action: 'Prüfen', executionBlocker: 'independent', rationale: RISK_REVIEW_DEFERRED_RATIONALE }} />
    <AssetRecommendationStatus assetName="Ohne Trade" recommendation={{ ...base, executionBlocker: null }} />
    <AssetRecommendationStatus assetName="Halten mit offener Prüfung" recommendation={{ ...base, executionBlocker: null }}
      risk={{ key: '1', status: 'unknown', materialRisks: ['financing'], rationale: 'Fortführung offen', sources: [], primaryDocumentsCheckedAt: '2026-12-01T10:35:00Z' }} />
    <AssetRecommendationStatus assetName="Halten mit Datenblocker" recommendation={{ ...base, executionBlocker: null }}
      risk={{ key: '1', status: 'unknown', materialRisks: [], rationale: 'Finanzierung offen', sources: [], decisionBlocker: { flag: 'financing', reason: 'Wesentliche Finanzierungsdaten fehlen.' } }} />
  </div>);
  expect(screen.getByLabelText('Kaufen – Handelsstatus für Frei')).toHaveTextContent('Kaufen');
  expect(screen.getByLabelText('Blockiert – Handelsstatus für Blockiert')).toHaveTextContent('Blockiert');
  expect(screen.getByLabelText('Halten – Handelsstatus für Kostenblock')).toHaveTextContent('Halten');
  expect(screen.getByLabelText('Halten – Handelsstatus für Strategisch')).toHaveTextContent('Halten');
  expect(screen.getByLabelText('Erneut analysieren – Handelsstatus für Aktualisiert')).toHaveTextContent('Erneut analysieren');
  expect(screen.getByLabelText('Blockiert – Handelsstatus für Offene Risikoprüfung')).toHaveTextContent('Blockiert');
  expect(screen.getByLabelText('Blockiert – Handelsstatus für Halten mit offener Prüfung')).toHaveTextContent('Blockiert');
  expect(screen.getByLabelText('Blockiert – Handelsstatus für Halten mit Datenblocker')).toHaveTextContent('Blockiert');
  expect(screen.getByLabelText('Erneut analysieren – Handelsstatus für Restunsicherheit')).toHaveTextContent('Erneut analysieren');
  expect(screen.getByLabelText('Blockiert – Handelsstatus für Konkreter Blocker')).toHaveTextContent('Blockiert');
  expect(screen.getByLabelText('Blockiert – Handelsstatus für Finanzierung')).toHaveTextContent('Blockiert');
  expect(screen.getByLabelText('Blockiert – Handelsstatus für Größe')).toHaveTextContent('Blockiert');
  expect(screen.getByLabelText('Blockiert – Handelsstatus für Prüfbedarf')).toHaveTextContent('Blockiert');
  expect(screen.getByLabelText('Halten – Handelsstatus für Ohne Trade')).toHaveTextContent('Halten');
  expect(screen.queryByRole('region', { name: /Handelsstatus für/ })).not.toBeInTheDocument();
  fireEvent.mouseEnter(screen.getByLabelText('Blockiert – Handelsstatus für Blockiert'));
  expect(await screen.findByText('Handelsstatus: Blockiert – eigener Prüfgrund')).toBeInTheDocument();
  expect(screen.getByText('Dieser Trade bleibt unabhängig von der Finanzierung gesperrt. Der konkrete Grund steht in der Empfehlung.')).toBeInTheDocument();
  fireEvent.mouseEnter(screen.getByLabelText('Halten – Handelsstatus für Kostenblock'));
  expect(await screen.findByText('Handelsstatus: Halten – Verkauf aus Kostengründen blockiert')).toBeInTheDocument();
  expect(screen.getByText('Halten ist die aktuelle Entscheidung. Ein Verkauf ist wirtschaftlich nicht sinnvoll, weil seine Gebühren den Positionswert beziehungsweise Erlös aufzehren.')).toBeInTheDocument();
  fireEvent.mouseEnter(screen.getByLabelText('Halten – Handelsstatus für Strategisch'));
  expect(await screen.findByText('Handelsstatus: Halten – strategische Entscheidung')).toBeInTheDocument();
  view.unmount();
});

it('separates material risk findings from the recommendation blocker', () => {
  render(<RiskReview risk={{ key: '1', status: 'unknown', decisionReadiness: 'reviewed-uncertainty',
    materialRisks: ['low-margin'], rationale: [
      'Gewinn oder Verlust: kein wesentliches Risiko belegt (Quartalsgewinn belegt.)',
      'Marge: Risiko belegt (Die berichtete EBIT-Marge beträgt 3,1 %.)',
      'Fortführung: offen (Kein überprüfbarer Befund mit Textstelle.)',
      'Finanzschulden: Keine periodisierte Zahl mit überprüfbarer Textstelle.',
      'Periodengewinn: 123 EUR Mio., Periode Q2 2026',
    ].join('\n'), sources: [{ title: 'Lufthansa Quartalsbericht', url: 'https://example.com/lufthansa.pdf' }] }}
  openSource={jest.fn()} />);
  const review = screen.getByRole('region', { name: 'Unternehmens- und Produktrisiken' });
  expect(review).toHaveClass('border-amber-400/30');
  expect(within(review).getByText('Wesentliche Risiken · geprüfte Restunsicherheit')).toBeInTheDocument();
  expect(within(review).getByText(/^Finanzschulden: Keine periodisierte Zahl/)).toBeVisible();
  expect(within(review).queryByText('Offene Punkte')).not.toBeInTheDocument();
  const findings = within(review).getByText('Befunde anzeigen').closest('details');
  expect(findings).not.toHaveAttribute('open');
  fireEvent.click(within(review).getByText('Befunde anzeigen'));
  expect(findings).toHaveAttribute('open');
  expect(within(review).getByText('Marge')).toBeInTheDocument();
  expect(within(review).getByText('Bedeutung für die Entscheidung')).toBeInTheDocument();
  expect(within(review).getByText(/kein automatischer Handelsblocker/)).toBeInTheDocument();
  expect(within(review).getByText(/Die berichtete EBIT-Marge beträgt 3,1/)).toBeInTheDocument();
  expect(within(review).getByText('Geprüfte Restunsicherheiten')).toBeInTheDocument();
  expect(within(review).getByText('Belegte Kennzahlen')).toBeInTheDocument();
});

it('marks an incomplete risk review red and a material risk without open points amber', () => {
  const incompleteView = render(<RiskReview risk={{ key: '1', status: 'unknown', materialRisks: [],
    rationale: 'Kein überprüfbarer Befund mit Textstelle.', sources: [] }} openSource={jest.fn()} />);
  const incompleteReview = screen.getByRole('region', { name: 'Unternehmens- und Produktrisiken' });
  expect(incompleteReview).toHaveClass('border-red-400/35');
  expect(within(incompleteReview).getByText('Geprüft · offene Punkte')).toBeInTheDocument();
  incompleteView.unmount();

  render(<RiskReview risk={{ key: '1', status: 'assessed', materialRisks: ['low-margin'],
    rationale: 'Marge: Risiko belegt (Die berichtete EBIT-Marge beträgt 3,1 %.)', sources: [] }} openSource={jest.fn()} />);
  const materialReview = screen.getByRole('region', { name: 'Unternehmens- und Produktrisiken' });
  expect(materialReview).toHaveClass('border-amber-400/30');
  expect(within(materialReview).getByText('Wesentliche Risiken')).toBeInTheDocument();
});

it('shows missing maturity evidence as an open point rather than a reported metric', () => {
  render(<RiskReview risk={{ key: '1', status: 'unknown', materialRisks: [], sources: [],
    rationale: 'Liquidität: 95 Mrd. USD, Periode 2026-09-30\ndebt-maturities: Keine periodisierte Zahl mit überprüfbarer Textstelle.' }} openSource={jest.fn()} />);
  const open = screen.getByLabelText('Offene Prüfpunkte');
  expect(within(open).getByText(/debt-maturities: Keine periodisierte Zahl/)).toBeVisible();
  expect(within(open).queryByText(/Liquidität: 95/)).not.toBeInTheDocument();
});

it('keeps a non-applicable margin out of open points while showing documented periods and payable maturities', () => {
  render(<RiskReview risk={{ key: '91', status: 'unknown', materialRisks: ['loss-making'], sources: [], rationale: [
    'Marge: nicht anwendbar (Keine operative Umsatzquelle.)',
    'Regulatorische Risiken: offen (Genehmigungsrisiko bleibt offen.)',
    'Periodenergebnis: -131672 CAD, Periode 3 Monate bis 2026-04-30',
    'Lieferantenverbindlichkeiten: Fälligkeit ungefähr 30 bis 90 Tage oder auf Abruf; Finanzschulden sind davon getrennt. Stand 2026-04-30.',
    'Finanzschulden: Betrag und Fälligkeit von Finanzschulden sind nicht belegt.',
  ].join('\n') }} openSource={jest.fn()} />);
  const open = screen.getByLabelText('Offene Prüfpunkte');
  expect(within(open).getByText(/Regulatorische Risiken: offen/)).toBeVisible();
  expect(within(open).getByText(/Finanzschulden: Betrag und Fälligkeit/)).toBeVisible();
  expect(within(open).queryByText(/Marge: nicht anwendbar/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByText('Befunde anzeigen'));
  expect(screen.getByText(/Periodenergebnis: -131672 CAD/)).toBeVisible();
  expect(screen.getByText(/Lieferantenverbindlichkeiten: Fälligkeit ungefähr 30 bis 90/)).toBeVisible();
  expect(screen.getByText(/Marge: nicht anwendbar/)).toBeVisible();
});

it('groups reviewed regulatory and debt uncertainty separately from material risks', () => {
  render(<RiskReview risk={{ key: '1', status: 'unknown', decisionReadiness: 'reviewed-uncertainty',
    materialRisks: ['financing'], sources: [], rationale: [
      'Finanzierung: Risiko belegt (Externe Finanzierung erforderlich.)',
      'Regulatorische Risiken: geprüfte Restunsicherheit (Kein aktuelles Ereignis belegt.)',
      'Finanzschulden: geprüfte Restunsicherheit (Betrag und Fälligkeit nicht belegt.)',
    ].join('\n') }} openSource={jest.fn()} />);
  expect(screen.queryByLabelText('Offene Prüfpunkte')).not.toBeInTheDocument();
  fireEvent.click(screen.getByText('Befunde anzeigen'));
  const group = screen.getByText('Geprüfte Restunsicherheiten').parentElement!;
  expect(within(group).getByText(/Regulatorische Risiken: geprüfte Restunsicherheit/)).toBeVisible();
  expect(within(group).getByText(/Finanzschulden: geprüfte Restunsicherheit/)).toBeVisible();
  expect(screen.getByText(/Finanzierung: Risiko belegt/)).toBeVisible();
});

it('replaces the missing risk review notice while work is in progress', () => {
  const risk: import('../../../../utils/robustForecastModel').FundamentalRiskAssessment = { key: '1', status: 'unknown', materialRisks: [], rationale: 'Noch kein Befund.', sources: [] };
  const { rerender } = render(<RiskReview risk={risk} notReviewed openSource={jest.fn()} />);
  expect(screen.getByText(/noch keine inhaltliche Prüfung/)).toBeInTheDocument();
  rerender(<RiskReview risk={risk} notReviewed openSource={jest.fn()} checkStatus="Dokumenttext wird geprüft" />);
  expect(screen.getByText('Wird bearbeitet')).toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('Dokumenttext wird geprüft');
  expect(screen.queryByText(/noch keine inhaltliche Prüfung/)).not.toBeInTheDocument();
  rerender(<RiskReview risk={risk} notReviewed openSource={jest.fn()} />);
  expect(screen.getByText('Noch nicht geprüft')).toBeInTheDocument();
  expect(screen.getByText(/noch keine inhaltliche Prüfung/)).toBeInTheDocument();
});

it('shows a concrete data blocker in the open risk panel without expanding details', () => {
  const reason = 'Die ungeklärte Verwahrung verhindert die Anlageentscheidung.';
  render(<RiskReview risk={{ key: '1', status: 'unknown', materialRisks: [], sources: [],
    decisionBlocker: { flag: 'custody', reason }, rationale: `Konkreter Datenblocker: ${reason}` }} openSource={jest.fn()} />);
  const panel = screen.getByRole('region', { name: 'Unternehmens- und Produktrisiken' });
  expect(within(panel).getByText('Konkreter Datenblocker')).toBeInTheDocument();
  expect(within(panel).getByText(`Konkreter Datenblocker: ${reason}`)).toBeVisible();
});

it('shows Munich Re going-concern uncertainty as reviewed residual uncertainty', () => {
  render(<RiskReview risk={{ key: '11', status: 'unknown', decisionReadiness: 'reviewed-uncertainty', materialRisks: [],
    rationale: 'Fortführung: offen (Verfügbare Primärberichte geprüft: Eine konkrete unternehmensbezogene Aussage zu wesentlichen Fortführungsunsicherheiten fehlt. Allgemeine Prüferpflichten sind keine Entwarnung.)',
    sources: [] }} openSource={jest.fn()} />);
  const review = screen.getByRole('region', { name: 'Unternehmens- und Produktrisiken' });
  expect(within(review).getByText('Geprüft mit Restunsicherheit')).toBeInTheDocument();
  fireEvent.click(within(review).getByText('Befunde anzeigen'));
  expect(within(review).getByText('Geprüfte Restunsicherheiten')).toBeInTheDocument();
  expect(within(review).queryByLabelText('Offene Prüfpunkte')).not.toBeInTheDocument();
});

it('does not mark an analysis stale only because identical quotes were fetched again', () => {
  const position = buildAnalysisPositions([{ ...assets[0], quote: {
    originalPrice: 50, originalCurrency: 'EUR', valuationCurrency: 'EUR', source: 'yahoo-finance',
    quoteAsOf: '2026-11-09T11:00:00.000Z', fetchedAt: '2026-11-09T11:01:00.000Z', exchange: 'XETRA',
    convertedAt: null, fxRateToEUR: 1, fxSource: null, fxAsOf: null, fxFetchedAt: null,
  } }])[0];
  const earlier = JSON.stringify({ positions: [position], profile: { goal: 'growth' }, priceUpdatedAt: '2026-11-09T11:01:00.000Z',
    investorContext: { assets: [] }, transactionIds: [1] });
  const later = JSON.stringify({ positions: [{ ...position, quote: { ...position.quote!, fetchedAt: '2026-11-09T11:21:00.000Z' } }],
    profile: { goal: 'growth' }, priceUpdatedAt: '2026-11-09T11:21:00.000Z', investorContext: { assets: [] } });
  expect(comparableAnalysisSnapshot(earlier)).toBe(comparableAnalysisSnapshot(later));
  expect(comparableAnalysisSnapshot(later)).not.toBe(comparableAnalysisSnapshot(JSON.stringify({
    positions: [{ ...position, price: 51 }], profile: { goal: 'growth' }, investorContext: { assets: [] },
  })));
});

it('persists personal decision details, restores them for analysis requests, and clears them with stale-result detection', async () => {
  localStorage.setItem(ANALYSIS_PROFILE_KEY, JSON.stringify({ goal: 'growth', risk: 'medium', horizonYears: '10', buyBudget: '999' }));
  const store = setupStore({ assets, cash: [{ ID: 1, date: '2026-10-01', type: 'Deposit', amount: 1000 }] });
  const first = render(<PortfolioAnalysis priceUpdatedAt={null} standalone />, { store });
  fireEvent.click(screen.getByText('Persönliche Entscheidungsgrundlage ergänzen'));
  fireEvent.change(screen.getByLabelText('Geschützte Liquiditätsreserve (EUR)'), { target: { value: '300' } });
  fireEvent.change(screen.getByLabelText('Zusätzliche geplante Entnahmen in 12 Monaten (EUR)'), { target: { value: '200' } });
  fireEvent.change(screen.getByLabelText('Finanziell tragbarer Verlust im erfassten Portfolio (EUR)'), { target: { value: '400' } });
  fireEvent.change(screen.getByLabelText('Einheit für finanziell tragbaren Verlust'), { target: { value: 'percent' } });
  expect(screen.getByLabelText('Finanziell tragbarer Verlust im erfassten Portfolio (%)')).toHaveValue(null);
  fireEvent.change(screen.getByLabelText('Finanziell tragbarer Verlust im erfassten Portfolio (%)'), { target: { value: '100' } });
  fireEvent.change(screen.getByLabelText('Anlageerfahrung'), { target: { value: 'basic' } });
  expect(JSON.parse(localStorage.getItem(ANALYSIS_PROFILE_KEY)!).decisionDetails).toMatchObject({ reserveEUR: '300', experience: 'basic' });
  first.unmount();
  render(<PortfolioAnalysis priceUpdatedAt={null} standalone />, { store });
  expect(screen.getByLabelText('Geschützte Liquiditätsreserve (EUR)')).toHaveValue(300);
  expect(screen.getByLabelText('Einheit für finanziell tragbaren Verlust')).toHaveValue('percent');
  expect(screen.getByLabelText('Finanziell tragbarer Verlust im erfassten Portfolio (%)')).toHaveValue(100);
  fillProfile();
  await screen.findByText('Verbunden');
  fireEvent.click(screen.getByRole('button', { name: 'Analyse starten' }));
  await waitFor(() => expect(window.API.analyzePortfolio).toHaveBeenCalledTimes(1));
  expect(jest.mocked(window.API.analyzePortfolio!).mock.calls[0][0].profile).toMatchObject({ buyBudget: 1000,
    decisionDetails: { reserveEUR: 300, plannedWithdrawalsEUR: 200, lossCapacityPercent: 100, experience: 'basic', confirmedAt: expect.any(String) } });
  expect(jest.mocked(window.API.analyzePortfolio!).mock.calls[0][0].profile.decisionDetails?.lossCapacityEUR).toBeUndefined();
  expect(screen.queryByText(/haben sich seit dieser Analyse geändert/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByText('Persönliche Entscheidungsgrundlage ergänzen'));
  fireEvent.click(screen.getByRole('button', { name: 'Ergänzende Angaben löschen' }));
  expect(JSON.parse(localStorage.getItem(ANALYSIS_PROFILE_KEY)!).decisionDetails).toBeUndefined();
  expect(screen.getByLabelText('Geschützte Liquiditätsreserve (EUR)')).toHaveValue(null);
  expect(screen.getByText(/haben sich seit dieser Analyse geändert/)).toBeInTheDocument();
});

it('shows actual per-asset research availability before analysis and in recommendation cards', async () => {
  const loaded = new Date(Date.now() - 3600000).toISOString();
  const expires = new Date(Date.parse(loaded) + 86400000).toISOString();
  window.API.getPortfolioResearchStatus = jest.fn().mockResolvedValue([
    { assetId: 1, fetchedAt: loaded, expiresAt: expires }, { assetId: 2, fetchedAt: null, expiresAt: null },
  ]);
  render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: { assets } });
  await open();
  const section = screen.getByRole('region', { name: 'Webrecherche je Asset' });
  await waitFor(() => expect(within(section).getByText(/Erfolgreich geladen am/)).toBeInTheDocument());
  expect(within(section).getByText(/Keine erfolgreichen Suchdaten der letzten 24 Stunden/)).toBeInTheDocument();
  expect(window.API.getPortfolioResearchStatus).toHaveBeenCalledWith(expect.arrayContaining([
    expect.objectContaining({ id: 1, name: 'Stock Asset' }), expect.objectContaining({ id: 2 }),
  ]));
  expect(jest.mocked(window.API.getPortfolioResearchStatus).mock.calls[0][0][0]).not.toHaveProperty('shares');
  fillProfile();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Analyse starten' })); });
  await waitFor(() => expect(screen.getByRole('region', { name: 'Analyseergebnis' })).toBeInTheDocument());
  const cards = screen.getAllByTestId('asset-research-status');
  expect(cards).toHaveLength(2);
  const validResearch = screen.getByTestId('asset-research-details-1');
  const expiredResearch = screen.getByTestId('asset-research-details-2');
  expect(validResearch).not.toHaveAttribute('open');
  expect(expiredResearch).not.toHaveAttribute('open');
  expect(validResearch.querySelector('summary')).toHaveClass('text-emerald-300');
  expect(within(validResearch).queryByTestId('pending-research-sources')).not.toBeInTheDocument();
  expect(validResearch.querySelector('[data-icon="tick-circle"]')).toBeInTheDocument();
  expect(expiredResearch.querySelector('summary')).toHaveClass('text-amber-300');
  expect(expiredResearch.querySelector('[data-icon="refresh"]')).toBeInTheDocument();
  fireEvent.click(within(validResearch).getByText('Online-Recherche: gültig'));
  expect(validResearch).toHaveAttribute('open');
  expect(within(validResearch).getByText(/Erfolgreich geladen am/)).toBeInTheDocument();
  expect(screen.queryByText(/30 Minuten/)).not.toBeInTheDocument();
});

it('stops promising reuse exactly at the 24-hour deadline', () => {
  const loaded = Date.parse('2026-10-14T10:00:00Z');
  const status = { assetId: 1, fetchedAt: new Date(loaded).toISOString(), expiresAt: new Date(loaded + 86400000).toISOString() };
  const { rerender } = render(<AssetResearchIndicator status={status} now={loaded + 86400000 - 1} />);
  expect(screen.getByText(/Erfolgreich geladen am/)).toBeInTheDocument();
  rerender(<AssetResearchIndicator status={status} now={loaded + 86400000} />);
  expect(screen.getByText(/Keine erfolgreichen Suchdaten/)).toBeInTheDocument();
});

it('shows cached reports without a saved risk assessment', async () => {
  const source = { title: 'Bericht aus dem Cache', url: 'https://example.com/report' };
  render(<PrimaryDocumentsIndicator risk={{ key: '1', status: 'unknown', materialRisks: [], rationale: '', sources: [] }}
    now={Date.now()} status={{ assetId: 1, loadedAt: new Date().toISOString(), needsRefresh: true, sources: [source], freshnessSupported: false }}
    openSource={jest.fn()} onReload={jest.fn()} disabled={false} loading={false} forceReload={false} />);
  expect(screen.getByText('Primärberichte: geladen · Aktualität offen')).toBeInTheDocument();
  fireEvent.click(screen.getByText('Primärberichte: geladen · Aktualität offen'));
  expect(await screen.findByRole('link', { name: source.title })).toBeInTheDocument();
});

it('explains a failed primary report freshness check', () => {
  render(<PrimaryDocumentsIndicator risk={{ key: '1', status: 'unknown', materialRisks: [], rationale: '', sources: [] }}
    now={Date.now()} status={{ assetId: 1, loadedAt: null, needsRefresh: true, freshnessSupported: true,
      publicationCheckVerified: false, freshnessCheckSucceeded: false, freshnessError: 'FinancialFilings-Abfrage fehlgeschlagen (HTTP 403).' }}
    openSource={jest.fn()} onReload={jest.fn()} disabled={false} loading={false} forceReload={false} />);
  expect(screen.getByText(/FinancialFilings-Abfrage fehlgeschlagen \(HTTP 403\)/)).toBeInTheDocument();
});

it('shows a completed but limited period comparison without asking for the same check again', () => {
  const now = Date.now();
  const source = { title: 'Quartalsbericht', url: 'https://example.com/q3.pdf' };
  const risk: import('../../../../utils/robustForecastModel').FundamentalRiskAssessment = { key: '1', status: 'assessed', materialRisks: [], rationale: 'Geprüft.', sources: [], primaryDocuments: [source] };
  const props = { risk, openSource: jest.fn(), onReload: jest.fn(), onCheck: jest.fn(), disabled: false, loading: false, forceReload: false };
  const status = { assetId: 1, loadedAt: new Date(now - 10 * 86400000).toISOString(), sources: [source], needsRefresh: true,
    freshnessSupported: true, freshnessMethod: 'financialfilings' as const, freshnessCheckedAt: new Date(now).toISOString(),
    freshnessCheckSucceeded: true, publicationCheckVerified: false, freshnessCoverage: 'period-comparison-incomplete' as const };
  const { rerender } = render(<PrimaryDocumentsIndicator {...props} now={now} status={status} />);
  expect(primaryFreshnessNeedsCheck(status, risk, now)).toBe(false);
  expect(screen.getByText('Primärberichte: Periodenabgleich durchgeführt · Abdeckung offen')).toBeInTheDocument();
  expect(screen.queryByText('Für diese Berichte liegt kein gültiger Abgleich vor. Bitte die Aktualität prüfen.')).not.toBeInTheDocument();
  expect(screen.getByText(/keine Berichte mit neuerem Periodenende gefunden/)).toBeInTheDocument();
  rerender(<PrimaryDocumentsIndicator {...props} now={now + 86400000} status={status} />);
  expect(primaryFreshnessNeedsCheck(status, risk, now + 86400000)).toBe(true);
  expect(screen.getByText('Primärberichte: Aktualität prüfen')).toBeInTheDocument();
  rerender(<PrimaryDocumentsIndicator {...props} now={now} status={{ ...status, newerReportAvailable: true }} />);
  expect(screen.getByText(/möglicherweise neuere Berichte gefunden/)).toBeInTheDocument();
  rerender(<PrimaryDocumentsIndicator {...props} now={now} status={{ ...status, freshnessCheckSucceeded: false }} />);
  expect(screen.getByText('Primärberichte: Aktualität prüfen')).toBeInTheDocument();
});

it('shows a successful FinancialFilings check as current without a manual SEDAR action', () => {
  const now = Date.now();
  const source = { title: 'Bericht', url: 'https://example.com/report' };
  render(<PrimaryDocumentsIndicator risk={{ key: '1', status: 'unknown', materialRisks: [], rationale: '', sources: [] }}
    now={now} status={{ assetId: 1, loadedAt: new Date(now).toISOString(), sources: [source], needsRefresh: false,
      freshnessSupported: true, freshnessMethod: 'financialfilings', freshnessCheckedAt: new Date(now).toISOString(),
      freshnessCheckSucceeded: true, publicationCheckVerified: true }} openSource={jest.fn()} onReload={jest.fn()}
    disabled={false} loading={false} forceReload={false} />);
  expect(screen.getByText('Primärberichte: geladen · aktuell')).toBeInTheDocument();
  expect(screen.queryByText(/Vollständigkeit offen/)).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /SEDAR/ })).not.toBeInTheDocument();
});

it('shows documented risks and the cached older-report uncertainty without calling the review incomplete', () => {
  const risk: import('../../../../utils/robustForecastModel').FundamentalRiskAssessment = { key: '1', status: 'unknown', decisionReadiness: 'reviewed-uncertainty',
    materialRisks: ['financing', 'regulatory'], sources: [], rationale: 'Finanzierung: Risiko belegt (Anleihe.)\nRegulatorische Risiken: Risiko belegt (Exportkontrollen.)\nPrimärberichte: geprüfte Restunsicherheit (Älterer Bericht aus Cache.)' };
  render(<RiskReview risk={risk} openSource={jest.fn()} />);
  expect(screen.getByText('Wesentliche Risiken · geprüfte Restunsicherheit')).toBeInTheDocument();
  expect(screen.getByText(/Ältere Berichte konnten nicht erneut geladen werden/)).toBeInTheDocument();
  expect(screen.queryByText('Geprüft · offene Punkte')).not.toBeInTheDocument();
  fireEvent.click(screen.getByText('Befunde anzeigen'));
  expect(screen.getByText(/Älterer Bericht aus Cache/)).toBeVisible();
});

it('explains Vanguard document changes and offers a reload', () => {
  const now = Date.now();
  const source = { title: 'Vanguard KID', url: 'https://fund-docs.vanguard.com/example.pdf' };
  render(<PrimaryDocumentsIndicator risk={{ key: '1', status: 'unknown', materialRisks: [], rationale: '', sources: [] }}
    now={now} status={{ assetId: 1, loadedAt: new Date(now).toISOString(), sources: [source], needsRefresh: true,
      freshnessSupported: true, freshnessMethod: 'vanguard', freshnessCheckedAt: new Date(now).toISOString(),
      freshnessCheckSucceeded: true, publicationCheckVerified: true, newerReportAvailable: true, discoveredReports: [source] }}
    openSource={jest.fn()} onReload={jest.fn()} disabled={false} loading={false} forceReload={false} />);
  expect(screen.getByText(/neue oder geänderte Unterlagen/)).toBeInTheDocument();
  expect(screen.getByText(/Vanguard-Dokumentenverzeichnis und geladene PDFs abgeglichen/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Primärberichte neu laden' })).toBeInTheDocument();
});

it('shows a due report reload from the document load time even after a recent risk review', () => {
  const loaded = Date.parse('2026-10-14T10:00:00Z');
  const risk: import('../../../../utils/robustForecastModel').FundamentalRiskAssessment = { key: '1', status: 'assessed', materialRisks: [], rationale: 'Geprüft.', sources: [],
    primaryDocumentsCheckedAt: new Date(loaded + 23 * 60 * 60 * 1000).toISOString(),
    primaryDocuments: [{ title: 'Bericht', url: 'https://example.com/report' }] };
  const props = { risk, now: loaded + 24 * 60 * 60 * 1000, openSource: jest.fn(), onReload: jest.fn(),
    disabled: false, loading: false, forceReload: false, onCheck: jest.fn() };
  const { rerender } = render(<PrimaryDocumentsIndicator {...props}
    status={{ assetId: 1, loadedAt: new Date(loaded).toISOString(), freshnessCheckedAt: new Date(loaded).toISOString(), needsRefresh: false }} />);
  expect(screen.getByText(/Primärberichte: geladen · Aktualität offen/)).toBeInTheDocument();
  expect(screen.getByText(/^Aktualität zuletzt geprüft:/)).toHaveTextContent('erneute Prüfung bei App-Start oder Analyse fällig');
  expect(screen.getByText(/^Bericht zuletzt geladen:/).tagName).toBe('P');
  expect(screen.getByText(/^Risiken zuletzt geprüft:/).tagName).toBe('P');
  expect(screen.getByRole('button', { name: 'Aktualität der Primärberichte prüfen' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Primärberichte neu laden' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Aktualität der Primärberichte prüfen' }));
  expect(props.onCheck).toHaveBeenCalledTimes(1);
  expect(props.onReload).not.toHaveBeenCalled();
  rerender(<PrimaryDocumentsIndicator {...props} now={loaded + 60 * 60 * 1000}
    status={{ assetId: 1, loadedAt: new Date(loaded).toISOString(), freshnessCheckedAt: new Date(loaded + 60 * 60 * 1000).toISOString(), needsRefresh: false }} />);
  expect(screen.getByText('Primärberichte: geladen · aktuell')).toBeInTheDocument();
  expect(screen.getByText(/^Aktualität zuletzt geprüft:/)).toHaveTextContent('erneute Prüfung bei App-Start oder Analyse nach 24 Std. 00 Min.');
  rerender(<PrimaryDocumentsIndicator {...props} now={loaded + 2 * 60 * 60 * 1000}
    status={{ assetId: 1, loadedAt: new Date(loaded).toISOString(), freshnessCheckedAt: new Date(loaded + 60 * 60 * 1000).toISOString(), needsRefresh: false }} />);
  expect(screen.getByText(/^Aktualität zuletzt geprüft:/)).toHaveTextContent('erneute Prüfung bei App-Start oder Analyse nach 23 Std. 00 Min.');
  expect(screen.queryByText(/Nach 24 Stunden/)).not.toBeInTheDocument();
  rerender(<PrimaryDocumentsIndicator {...props} now={loaded + 2 * 60 * 60 * 1000}
    status={{ assetId: 1, loadedAt: new Date(loaded).toISOString(), freshnessCheckedAt: new Date(loaded + 60 * 60 * 1000).toISOString(), needsRefresh: true, newerReportAvailable: true, publicationCheckVerified: true, freshnessCheckSucceeded: true }} />);
  expect(screen.getByText(/^Aktualität zuletzt geprüft:/)).toHaveTextContent('erneute Prüfung bei App-Start oder Analyse nach 23 Std. 00 Min.');
  expect(screen.getByText(/neuer Bericht verfügbar/)).toBeInTheDocument();
  rerender(<PrimaryDocumentsIndicator {...props} now={loaded + 2 * 60 * 60 * 1000}
    status={{ assetId: 1, loadedAt: new Date(loaded).toISOString(), freshnessCheckedAt: new Date(loaded + 60 * 60 * 1000).toISOString(), needsRefresh: true, freshnessCheckSucceeded: false, publicationCheckVerified: false, freshnessSupported: true }} />);
  expect(screen.getByText(/^Aktualität zuletzt geprüft:/)).toHaveTextContent('Prüfung fehlgeschlagen');
  expect(screen.getByText(/^Aktualität zuletzt geprüft:/)).toHaveTextContent('nächster automatischer Versuch bei App-Start oder Analyse nach 23 Std. 00 Min.');
  rerender(<PrimaryDocumentsIndicator {...props} now={loaded + 2 * 60 * 60 * 1000}
    status={{ assetId: 1, loadedAt: new Date(loaded).toISOString(), freshnessCheckedAt: new Date(loaded + 60 * 60 * 1000).toISOString(), needsRefresh: false, freshnessCheckSucceeded: true, publicationCheckVerified: false, freshnessSupported: true, freshnessCoverage: 'sec-no-periodic-reports' }} />);
  expect(screen.getByText(/SEC-Verzeichnis geprüft · Prospektaktualität offen/)).toBeInTheDocument();
  expect(screen.getByText(/Änderungen am Prospekt wurden nicht automatisch geprüft/)).toBeInTheDocument();

});

it('restores an executed 50 EUR sale as Done in both views and removes its proceeds from the remaining funding plan', async () => {
  const savedReport = await window.API.analyzePortfolio!({} as never);
  savedReport.recommendations[0] = { ...savedReport.recommendations[0], action: 'Verkaufen', plannedAmountEUR: 50,
    executionBaseline: { shares: 2, transactionIds: [1] } };
  savedReport.fundingCheck = { status: 'conditional', cashEUR: 0, saleProceedsEUR: 50, buyAmountEUR: 0,
    feeScenarioEUR: 2, balanceBeforeSpreadAndTaxEUR: 48, shortfallEUR: 0, warnings: [] };
  const snapshot = JSON.stringify({ positions: buildAnalysisPositions(assets), profile: {}, priceUpdatedAt: null, transactionIds: [1] });
  window.API.getLastPortfolioAnalysis = jest.fn().mockResolvedValue({ report: savedReport, snapshot, provider: 'chatgpt' });
  jest.mocked(window.API.analyzePortfolio!).mockClear();
  const soldAssets = assets.map(asset => asset.ID === 1 ? { ...asset, current_shares: 1, currencySymbol: '€' } : asset);
  const sale = { ID: 2, asset_ID: 1, type: 'Sell', date: '2026-10-02', amount: 1, price_per_share: 50,
    fee: 1, in_out: 49 } as Transaction;
  let store: ReturnType<typeof setupStore>;
  await act(async () => {
    ({ store } = render(<><PortfolioAnalysis priceUpdatedAt={null} /><AssetList /></>, { preloadedState: {
      assets: soldAssets, transactions: [sale], cash: [], dividends: [],
    } }));
  });
  expect(screen.getByTestId('recommendation-execution-1')).toHaveTextContent(/Done.*50,00/);
  expect(screen.getByText(/Diese gespeicherte Empfehlung enthält noch keine Abwägung/)).toBeInTheDocument();
  const doneIndicator = screen.getByRole('img', { name: 'KI-Empfehlung: Verkaufen · Done' });
  expect(doneIndicator).toHaveTextContent('');
  expect(doneIndicator).toHaveClass('h-8', 'w-8');
  expect(doneIndicator.querySelector('[data-icon="tick"]')).toBeInTheDocument();
  const funding = screen.getByRole('region', { name: 'Finanzierungsprüfung' });
  const value = (label: string) => within(funding).getByText(label).nextElementSibling;
  expect(value('Vorhandene Barmittel')).toHaveTextContent(/49,00/);
  expect(value('Geplante Brutto-Verkaufserlöse')).toHaveTextContent(/0,00/);
  expect(value('Gebührenszenario für Käufe und Verkäufe')).toHaveTextContent(/0,00/);
  expect(window.API.analyzePortfolio).not.toHaveBeenCalled();
  await act(async () => { store.dispatch(setTransactionsInternal([{ ...sale, amount: 0.4, in_out: 19 }])); });
  expect(screen.getByTestId('recommendation-execution-1')).toHaveTextContent(/Teilweise umgesetzt.*20,00.*30,00.*offen/);
  expect(screen.queryByLabelText('KI-Empfehlung: Verkaufen · Done')).not.toBeInTheDocument();
  expect(value('Geplante Brutto-Verkaufserlöse')).toHaveTextContent(/30,00/);
});

it('restores the detailed sale decision and links scenario evidence outside the original recommendation sources', async () => {
  const savedReport = await window.API.analyzePortfolio!({} as never);
  savedReport.sources.push({ title: 'Market outlook', url: 'https://example.com/outlook' });
  savedReport.recommendations[0] = { ...savedReport.recommendations[0], action: 'Verkaufen', plannedAmountEUR: 50,
    orderRecommendation: { type: 'limit', validity: 'day', execution: 'finpal-preview',
      priceInstruction: 'Limit aus dem aktuellen Bid ableiten.', rationale: 'Ausführungspreis begrenzen.' },
    tradeDecision: { ...tradeDecisionFixture, scenarios: tradeDecisionFixture.scenarios.map(s => ({ ...s, sourceIndexes: [1] })) },
  };
  window.API.getLastPortfolioAnalysis = jest.fn().mockResolvedValue({ report: savedReport, snapshot: '', provider: 'chatgpt' });
  jest.mocked(window.API.analyzePortfolio!).mockClear();
  await act(async () => { render(<PortfolioAnalysis standalone priceUpdatedAt={null} />, { preloadedState: { assets } }); });
  expect(screen.getByRole('region', { name: 'Halten oder jetzt reduzieren' })).toBeInTheDocument();
  expect(screen.getByText(tradeDecisionFixture.amountRationale)).toBeInTheDocument();
  expect(screen.getByLabelText('Empfohlene Orderart')).toHaveTextContent(/Limit.*tagesgültig.*FinPal-Preview/);
  const article = screen.getByRole('region', { name: 'Halten oder jetzt reduzieren' }).closest('article')!;
  expect(within(article).getByRole('link', { name: '[1] Market outlook' })).toHaveAttribute('href', 'https://example.com/outlook');
  expect(screen.queryByText(/Diese gespeicherte Empfehlung enthält noch keine Abwägung/)).not.toBeInTheDocument();
  expect(window.API.analyzePortfolio).not.toHaveBeenCalled();
});

it('shows forecast, target weighting and AI result in one asset card', async () => {
  const savedReport = await window.API.analyzePortfolio!({} as never);
  savedReport.mode = 'ai';
  const request = { provider: 'api' as const, priceUpdatedAt: new Date(Date.now()).toISOString(),
    profile: { goal: 'growth' as const, risk: 'high' as const, horizonYears: 10, buyBudget: 1000 },
    positions: buildAnalysisPositions(assets.map(asset => ({ ...asset, currencySymbol: '€' }))),
  };
  savedReport.allocationPlan = buildForecastAllocation(request, [returnForecastFixture('1', { targetPrice: 60, referencePrice: 50 })]);
  window.API.getLastPortfolioAnalysis = jest.fn().mockResolvedValue({ report: savedReport, snapshot: '', provider: 'chatgpt' });
  await act(async () => { render(<PortfolioAnalysis standalone priceUpdatedAt={null} />, { preloadedState: { assets } }); });
  const details = screen.getByRole('region', { name: 'Prognose und Zielgewichtung Stock Asset' });
  const article = details.closest('article')!;
  const analysis = within(article).getByRole('region', { name: 'KI-Analyseergebnis für Stock Asset' });
  const assetFacts = within(article).getByTestId('investor-facts-1');
  expect(within(analysis).getByText('KI-Analyseergebnis')).toBeInTheDocument();
  expect(analysis).toHaveTextContent('Begründung');
  expect(analysis.compareDocumentPosition(assetFacts) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(assetFacts.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(within(assetFacts).getByText(/Dauerhafte Angaben zu Stock Asset/)).toBeInTheDocument();
  expect(details).toHaveTextContent(/Analysten-Kursziel\s*60 EUR/);
  expect(details).toHaveTextContent('Modellaktion:');
  expect(within(article).getByText('Begründung')).toBeInTheDocument();
  expect(screen.queryByRole('article', { name: 'Zielgewicht Stock Asset' })).not.toBeInTheDocument();
});

it('keeps one analysis card for every currently held asset when an AI recommendation is missing', async () => {
  const savedReport = await window.API.analyzePortfolio!({} as never);
  savedReport.mode = 'ai';
  savedReport.recommendations = savedReport.recommendations.filter(rec => rec.assetId === 1);
  window.API.getLastPortfolioAnalysis = jest.fn().mockResolvedValue({ report: savedReport, snapshot: '', provider: 'chatgpt' });
  await act(async () => { render(<PortfolioAnalysis standalone priceUpdatedAt={null} />, { preloadedState: { assets } }); });

  const stockCard = screen.getByRole('region', { name: 'KI-Analyseergebnis für Stock Asset' }).closest('article')!;
  const cryptoCard = screen.getByRole('region', { name: 'KI-Analyseergebnis für Crypto Asset' }).closest('article')!;
  expect(stockCard).not.toBe(cryptoCard);
  expect(within(cryptoCard).getByText(/kein Einzelbefund vor/)).toBeInTheDocument();
  expect(within(cryptoCard).getByTestId('investor-facts-2')).toBeInTheDocument();
  expect(screen.queryByText('Sold Asset')).not.toBeInTheDocument();
});

it('shows analysis cards for investments and an equity summary for direct property', async () => {
  window.API.getLastPortfolioAnalysis = jest.fn().mockResolvedValue(null);
  const property = { ID: 4, name: 'Eigenheim', type: 'RealEstate', property_market_value: 500000,
    property_ownership_share: 50, property_mortgage_balance: 100000 } as Asset;
  await act(async () => { render(<PortfolioAnalysis standalone priceUpdatedAt={null} />, { preloadedState: { assets: [...assets, property] } }); });
  const stockPlaceholder = screen.getByRole('region', { name: 'Noch kein Analyseergebnis für Stock Asset' });
  const cryptoPlaceholder = screen.getByRole('region', { name: 'Noch kein Analyseergebnis für Crypto Asset' });
  expect(within(stockPlaceholder.closest('article')!).getByTestId('investor-facts-1')).toBeInTheDocument();
  expect(within(cryptoPlaceholder.closest('article')!).getByTestId('investor-facts-2')).toBeInTheDocument();
  const propertyCard = screen.getByRole('article', { name: 'Eigenheim' });
  expect(within(propertyCard).getByText(/Außerhalb der Portfolio-Analyse.*150.000,00/)).toBeInTheDocument();
  expect(within(propertyCard).queryByTestId('investor-facts-4')).not.toBeInTheDocument();
  expect(screen.queryByText('Sold Asset')).not.toBeInTheDocument();
});

it('orders asset analysis by workflow and replaces quote, research, risk and forecast data while refreshing', async () => {
  const quotedAsset = { ...assets[0], currencySymbol: '€', quote: {
    originalPrice: 50, originalCurrency: 'EUR', valuationCurrency: 'EUR' as const, source: 'yahoo-finance',
    quoteAsOf: '2026-10-19T10:00:00Z', fetchedAt: '2026-10-19T10:01:00Z',
    convertedAt: null, fxRateToEUR: 1, fxSource: null, fxAsOf: null, fxFetchedAt: null,
  } } as Asset;
  const secondQuotedAsset = { ...assets[1], currencySymbol: '€' };
  const priceUpdatedAt: string | null = null;
  const request = { provider: 'api' as const, positions: buildAnalysisPositions([quotedAsset, secondQuotedAsset]),
    profile: { goal: 'growth' as const, risk: 'medium' as const, horizonYears: 10, buyBudget: 0 }, priceUpdatedAt };
  const snapshot = JSON.stringify({ positions: request.positions, profile: request.profile, priceUpdatedAt });
  const report = await window.API.analyzePortfolio!({} as never);
  report.mode = 'ai';
  report.recommendations[0] = { ...report.recommendations[0], sourceIndexes: [0] };
  report.fundamentalRisks = [{ key: '1', status: 'assessed', materialRisks: [],
    rationale: 'Alter gespeicherter Risikobefund', sources: [] }];
  report.allocationPlan = buildForecastAllocation(request, [returnForecastFixture('1', { targetPrice: 60, referencePrice: 50 })]);
  const store = setupStore({ assets: [quotedAsset, secondQuotedAsset] });
  store.dispatch(analyzePortfolio.fulfilled({ report, snapshot }, 'initial', { request, snapshot }));
  render(<PortfolioAnalysis standalone priceUpdatedAt={null} />, { store });

  const getCard = () => {
    const article = screen.getByRole('region', { name: 'KI-Analyseergebnis für Stock Asset' }).closest('article');
    if (!article) throw new Error('Asset-Karte fehlt.');
    return article;
  };
  const card = getCard();
  const price = within(card).getByRole('region', { name: 'Aktueller Kurs für Stock Asset' });
  const research = within(card).getByRole('region', { name: 'Online-Recherche für Stock Asset' });
  const risk = within(card).getByRole('region', { name: 'Unternehmens- und Produktrisiken' });
  const forecast = within(card).getByRole('region', { name: 'Prognose und Zielgewichtung Stock Asset' });
  const analysis = within(card).getByRole('region', { name: 'KI-Analyseergebnis für Stock Asset' });
  expect(analysis.compareDocumentPosition(price) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(price.compareDocumentPosition(research) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(research.compareDocumentPosition(risk) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(risk.compareDocumentPosition(forecast) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(price).toHaveTextContent(/50,00/);
  const researchDetails = within(research).getByTestId('asset-research-details-1');
  expect(researchDetails).not.toHaveAttribute('open');
  expect(within(researchDetails).getByText('Online-Recherche: muss neu geladen werden')).toBeInTheDocument();
  fireEvent.click(within(researchDetails).getByText('Online-Recherche: muss neu geladen werden'));
  const evidenceToggle = within(analysis).getByText('Belege dieser Analyse');
  expect(evidenceToggle.closest('details')).not.toHaveAttribute('open');
  expect(within(analysis).getByRole('link', { name: '[0] Report' })).not.toBeVisible();
  fireEvent.click(evidenceToggle);
  expect(within(analysis).getByRole('link', { name: '[0] Report' })).toBeInTheDocument();
  fireEvent.click(evidenceToggle);
  expect(evidenceToggle.closest('details')).not.toHaveAttribute('open');
  expect(within(researchDetails).queryByRole('link', { name: '[0] Report' })).not.toBeInTheDocument();
  expect(risk).toHaveTextContent('Alter gespeicherter Risikobefund');
  expect(forecast).toHaveTextContent(/Analysten-Kursziel\s*60 EUR/);

  act(() => { store.dispatch(analyzePortfolio.pending('refresh', { request, snapshot })); });
  expect(store.getState().portfolioAnalysis.progress?.stage).toBe('prices');
  act(() => { store.dispatch(analysisProgressReceived({ requestId: 'refresh', progress: {
    stage: 'prices', activeAssetId: 1, lastActivityAt: Date.now(),
  } })); });
  expect(within(getCard()).getByTestId('asset-price-loading-1')).toBeInTheDocument();
  expect(within(getCard()).getByTestId('asset-price-loading-1').closest('p')).toBeNull();
  expect(within(getCard()).getByRole('region', { name: 'Aktueller Kurs für Stock Asset' })).not.toHaveTextContent('50,00');

  act(() => { store.dispatch(analysisProgressReceived({ requestId: 'refresh', progress: {
    stage: 'research', activeAssetId: 1, researchCompleted: 0, researchTotal: 2, lastActivityAt: Date.now(),
  } })); });
  const refreshedResearch = within(getCard()).getByRole('region', { name: 'Online-Recherche für Stock Asset' });
  expect(within(refreshedResearch).getByTestId('asset-research-loading-1')).toHaveTextContent('Onlinequellen werden gesucht');
  expect(within(refreshedResearch).getByTestId('asset-research-loading-1').closest('p')).toBeNull();
  expect(within(refreshedResearch).queryByRole('link', { name: '[0] Report' })).not.toBeInTheDocument();

  act(() => { store.dispatch(analysisProgressReceived({ requestId: 'refresh', progress: {
    stage: 'risk-review', activeAssetId: 1, activeRiskStep: 'documents', completedRiskAssetIds: [],
    reusedRiskAssetIds: [], lastActivityAt: Date.now(),
  } })); });
  expect(within(getCard()).getByTestId('asset-risk-loading-1')).toBeInTheDocument();

  act(() => { store.dispatch(analysisProgressReceived({ requestId: 'refresh', progress: { stage: 'forecast', lastActivityAt: Date.now() } })); });
  expect(within(getCard()).getByTestId('asset-forecast-loading-1')).toBeInTheDocument();
  expect(within(getCard()).queryByText(/Analysten-Kursziel\s*60 EUR/)).not.toBeInTheDocument();
  expect(within(getCard()).getByRole('region', { name: 'KI-Analyseergebnis für Stock Asset' })).toHaveTextContent('Begründung');
});

it('does not show a Trade Republic contract document section in Bitcoin analysis', async () => {
  const bitcoin = { ...assets[1], name: 'Bitcoin', isin: 'BTC', symbol: 'BTC' } as Asset;
  const priceUpdatedAt: string | null = null;
  const request = { provider: 'api' as const, positions: buildAnalysisPositions([bitcoin]),
    profile: { goal: 'growth' as const, risk: 'medium' as const, horizonYears: 10, buyBudget: 0 }, priceUpdatedAt };
  const snapshot = JSON.stringify({ positions: request.positions, profile: request.profile, priceUpdatedAt });
  const report = await window.API!.analyzePortfolio!({} as never);
  report.mode = 'ai';
  report.recommendations = report.recommendations.filter(recommendation => recommendation.assetId === bitcoin.ID);
  const store = setupStore({ assets: [bitcoin] });
  store.dispatch(analyzePortfolio.fulfilled({ report, snapshot }, 'bitcoin-analysis', { request, snapshot }));

  render(<PortfolioAnalysis standalone priceUpdatedAt={null} />, { store });

  expect(screen.queryByRole('region', { name: 'Trade-Republic-Vertragsunterlagen für Bitcoin' })).not.toBeInTheDocument();
});

it('displays sourced new assets outside the local asset list and keeps them after a route remount', async () => {
  const response = await window.API!.analyzePortfolio!({} as never);
  jest.mocked(window.API!.analyzePortfolio!).mockClear();
  jest.mocked(window.API!.analyzePortfolio!).mockResolvedValue({ ...response, newAssetRecommendations: [{
    name: 'New ETF', isin: 'IE00B4L5Y983', symbol: 'IWDA', type: 'ETF', action: 'Kaufen',
    rationale: 'Breitere Diversifikation', risk: 'Marktrisiko', sourceIndexes: [0],
    marketQuote: { isin: 'IE00B4L5Y983', price: 99.1234, currency: 'EUR', exchange: 'XETR', kind: 'last-trade',
      quoteAsOf: new Date().toISOString(), fetchedAt: new Date().toISOString(), source: { title: 'EUR-Kursquelle', url: 'https://example.com/eur-quote' } },
  }] });
  const { store, unmount } = render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: { assets } });
  await open(); fillProfile();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Analyse starten' })); });
  const check = () => {
    const section = within(screen.getByRole('region', { name: 'Neue Kaufideen' }));
    expect(section.getByText('New ETF')).toBeInTheDocument();
    expect(section.getByText(/IE00B4L5Y983/)).toHaveTextContent('IWDA');
    expect(section.getByText('Kaufen')).toBeInTheDocument();
    expect(section.getByText('Risiken: Marktrisiko')).toBeInTheDocument();
    expect(section.getByTestId('candidate-market-quote')).toHaveTextContent('99,1234 EUR · XETR');
    expect(section.getByTestId('candidate-market-quote')).toHaveTextContent('Kurszeitpunkt:');
    expect(section.getByTestId('candidate-market-quote')).toHaveTextContent('Ausführungspreis und Handelbarkeit beim Depotanbieter sind nicht bestätigt');
    expect(section.getByRole('link', { name: 'EUR-Kursquelle' })).toHaveAttribute('href', 'https://example.com/eur-quote');
    expect(section.getByRole('link', { name: '[0] Report' })).toHaveAttribute('href', 'https://example.com/report');
  };
  check(); unmount();
  await act(async () => { render(<PortfolioAnalysis priceUpdatedAt={null} />, { store }); });
  check();
  expect(store.getState().assets).toEqual(assets);
});

it('opens the analysis form directly in its route without a market-price header', async () => {
  localStorage.setItem(MARKET_PRICE_UPDATED_AT_KEY, '2026-10-01T10:30:00.000Z');
  await act(async () => { render(<AnalysisRoute />, { preloadedState: { assets } }); });
  expect(screen.getByLabelText('Anlageziel')).toBeInTheDocument();
  expect(screen.queryByText(/Marktpreise zuletzt aktualisiert/)).not.toBeInTheDocument();
  act(() => window.dispatchEvent(new CustomEvent(MARKET_PRICE_UPDATED_EVENT, { detail: '2026-10-02T10:30:00.000Z' })));
  expect(screen.queryByText(/Marktpreise zuletzt aktualisiert/)).not.toBeInTheDocument();
  expect(window.API.analyzePortfolio).not.toHaveBeenCalled();
});
function fillProfile() {
  fireEvent.change(screen.getByLabelText('Anlageziel'), { target: { value: 'growth' } });
  fireEvent.change(screen.getByLabelText('Risikobereitschaft'), { target: { value: 'medium' } });
  fireEvent.change(screen.getByLabelText('Anlagedauer (Jahre)'), { target: { value: '10' } });
}

it('refreshes all forecasts without starting another AI analysis', async () => {
  const response = await window.API.analyzePortfolio!({} as never);
  jest.mocked(window.API.analyzePortfolio!).mockClear();
  jest.mocked(window.API.refreshPortfolioForecast!).mockResolvedValue({ report: response, refreshedAssetIds: [1], unavailableAssetIds: [2] });
  render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: { assets } });
  await open(); fillProfile();
  expect(screen.getByRole('button', { name: 'Alle Forecasts neu laden' })).toBeDisabled();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Analyse starten' })); });
  jest.mocked(window.API.analyzePortfolio!).mockClear();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Alle Forecasts neu laden' })); });
  await waitFor(() => expect(window.API.refreshPortfolioForecast).toHaveBeenCalledWith(
    expect.not.objectContaining({ targetAssetId: expect.anything() }), undefined, expect.any(String)));
  expect(window.API.analyzePortfolio).not.toHaveBeenCalled();
  expect(screen.getByRole('status')).toHaveTextContent('1 von 2 Forecasts aktualisiert. Nicht verfügbar: Crypto Asset.');
});

it('refreshes one asset forecast without starting a new AI asset analysis', async () => {
  const response = await window.API.analyzePortfolio!({} as never);
  response.allocationPlan = buildForecastAllocation({
    provider: 'api',
    priceUpdatedAt: null,
    profile: { goal: 'growth', risk: 'medium', horizonYears: 10, buyBudget: 0 },
    positions: buildAnalysisPositions(assets),
  }, [returnForecastFixture('1', { targetPrice: 60, referencePrice: 50 })]);
  jest.mocked(window.API.analyzePortfolio!).mockResolvedValue(response);
  jest.mocked(window.API.analyzePortfolio!).mockClear();
  jest.mocked(window.API.refreshPortfolioForecast!).mockResolvedValue({ report: response, refreshedAssetIds: [1], unavailableAssetIds: [] });
  render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: { assets } });
  await open(); fillProfile();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Analyse starten' })); });
  jest.mocked(window.API.analyzePortfolio!).mockClear();
  const forecastTile = screen.getByRole('region', { name: 'Prognose und Zielgewichtung Stock Asset' });
  await act(async () => { fireEvent.click(within(forecastTile).getByRole('button', { name: 'Forecast neu laden' })); });
  await waitFor(() => expect(window.API.refreshPortfolioForecast).toHaveBeenCalledWith(
    expect.not.objectContaining({ targetAssetId: expect.anything() }), 1, expect.any(String)));
  expect(window.API.analyzePortfolio).not.toHaveBeenCalled();
  expect(screen.getByRole('status')).toHaveTextContent('bestehende KI-Einzelanalyse wurde beibehalten');
});

it('keeps the asset card visible while refreshing only its primary risk assessment', async () => {
  const response = await window.API.analyzePortfolio!({} as never);
  let finish!: (value: typeof response) => void;
  jest.mocked(window.API.refreshPortfolioPrimaryRisk!).mockReturnValue(new Promise(resolve => { finish = resolve; }));
  render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: { assets } });
  await open(); fillProfile();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Analyse starten' })); });
  jest.mocked(window.API.analyzePortfolio!).mockClear();
  const refreshRiskButton = screen.getByRole('button', { name: 'Unternehmens- und Produktrisiken für Asset 1 prüfen' });
  expect(refreshRiskButton).toBeInTheDocument();
  expect(refreshRiskButton.closest('section[aria-label="Unternehmens- und Produktrisiken"]')).not.toBeNull();
  fireEvent.click(refreshRiskButton);
  expect(window.API.refreshPortfolioPrimaryRisk).toHaveBeenCalledWith(expect.objectContaining({ id: 1, type: 'Stock' }),
    expect.objectContaining({ assets: expect.any(Array), taxResidencies: expect.any(Array) }), false, 'low');
  expect(screen.getByRole('button', { name: 'Unternehmens- und Produktrisiken für Asset 1 prüfen' })).toBeVisible();
  expect(screen.getByTestId('asset-risk-loading-1')).toHaveTextContent('Aktualitätsprüfung notwendig?');
  expect(screen.queryByTestId('asset-reload-status-2')).not.toBeInTheDocument();
  await act(async () => { finish(response); });
  expect(window.API.analyzePortfolio).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Unternehmens- und Produktrisiken für Asset 1 prüfen' })).toBeVisible();
});

it('refreshes online research for one asset without starting a new AI analysis', async () => {
  const response = await window.API.analyzePortfolio!({} as never);
  const refreshResearch = window.API.refreshPortfolioResearch;
  if (!refreshResearch) throw new Error('Die Test-API für die Rechercheaktualisierung fehlt.');
  let finish!: (value: typeof response) => void;
  jest.mocked(refreshResearch).mockReturnValue(new Promise(resolve => { finish = resolve; }));
  render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: { assets } });
  await open(); fillProfile();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Analyse starten' })); });
  jest.mocked(window.API.analyzePortfolio!).mockClear();
  const refreshButton = screen.getByRole('button', { name: 'Online-Recherche für Asset 1 neu laden' });
  expect(refreshButton.closest('section[aria-label="Online-Recherche für Stock Asset"]')).not.toBeNull();
  expect(screen.getByTestId('asset-research-details-1')).not.toHaveAttribute('open');
  fireEvent.click(refreshButton);
  expect(window.API.refreshPortfolioResearch).toHaveBeenCalledWith(expect.objectContaining({ id: 1, type: 'Stock' }));
  expect(refreshButton).toBeDisabled();
  expect(screen.getByText('Online-Recherche: wird neu geladen')).toBeInTheDocument();
  expect(screen.getByTestId('asset-research-loading-1')).toHaveTextContent('Onlinequellen werden gesucht');
  expect(screen.queryByTestId('asset-research-loading-2')).not.toBeInTheDocument();
  await act(async () => { finish(response); });
  expect(window.API.analyzePortfolio).not.toHaveBeenCalled();
  expect(screen.getByRole('status')).toHaveTextContent('Für eine neue Empfehlung das Asset erneut analysieren.');
});

it('marks a single asset as blocked when its manual evaluation has no current search data', async () => {
  jest.mocked(window.API.evaluatePortfolioResearch!).mockResolvedValue({
    status: { assetId: 1, fetchedAt: null, expiresAt: null, discoveryExpiresAt: null },
  });
  render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: { assets } });
  await open(); fillProfile();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Analyse starten' })); });
  jest.mocked(window.API.analyzePortfolio!).mockClear();
  const section = screen.getByRole('region', { name: 'Online-Recherche für Stock Asset' });
  await act(async () => { fireEvent.click(within(section).getByRole('button', { name: 'Suchtreffer für Asset 1 auswerten' })); });
  expect(window.API.evaluatePortfolioResearch).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }), expect.objectContaining({ model: 'account-model' }));
  expect(within(section).getByText(/Aktuelle Suchdaten fehlen/)).toBeVisible();
  expect(screen.getByLabelText('Blockiert – Handelsstatus für Stock Asset')).toBeVisible();
  const otherSection = screen.getByRole('region', { name: 'Online-Recherche für Crypto Asset' });
  expect(within(otherSection).queryByText(/Aktuelle Suchdaten fehlen/)).not.toBeInTheDocument();
  expect(window.API.refreshPortfolioResearch).not.toHaveBeenCalled();
  expect(window.API.analyzePortfolio).not.toHaveBeenCalled();
});

it('explains that a full restart is needed when the evaluation IPC handler is missing', async () => {
  jest.mocked(window.API.evaluatePortfolioResearch!).mockRejectedValue(new Error(
    "Error invoking remote method 'portfolio-ai:evaluate-research': Error: No handler registered for 'portfolio-ai:evaluate-research'",
  ));
  render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: { assets } });
  await open(); fillProfile();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Analyse starten' })); });
  const section = screen.getByRole('region', { name: 'Online-Recherche für Stock Asset' });
  fireEvent.click(within(section).getByRole('button', { name: 'Suchtreffer für Asset 1 auswerten' }));
  expect(await within(section).findByRole('alert')).toHaveTextContent('Bitte FinPal vollständig beenden und neu starten');
});

it('shows each finding and problem above its own search link', async () => {
  const fetchedAt = new Date(Date.now() - 1_000).toISOString();
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const searchHit = { title: 'Suchtreffer', url: 'https://portal.example/news' };
  const original = { title: 'Originalartikel', url: 'https://publisher.example/news' };
  const openHit = { title: 'Offener Artikel', url: 'https://portal.example/open' };
  const irrelevant = { title: 'Allgemeine Meldung', url: 'https://portal.example/general' };
  const navigation = { title: 'Historische Kurse (Link ungeprüft)', url: 'https://portal.example/prices' };
  const marketHistory = { title: 'Yahoo Finance: Historische Kurse (Link ungeprüft)', url: 'https://finance.yahoo.com/quote/EXM/history/' };
  const marketFinding = '14 Tageswerte in USD, 19.11.2026 bis 09.12.2026.';
  const reason = 'Artikel identifiziert. Die KI-Websuche konnte den Text bei diesem Versuch nicht abrufen.';
  jest.mocked(window.API.evaluatePortfolioResearch!).mockResolvedValue({
    status: { assetId: 1, fetchedAt, expiresAt, discoveryExpiresAt: expiresAt, pendingEvaluationSources: 2,
      sources: [searchHit, openHit, irrelevant, navigation, marketHistory],
      sourceFindings: [{ sourceUrl: searchHit.url, text: `Belegter Ausblick ([Verlag](${original.url}))`, sources: [original] },
        { sourceUrl: irrelevant.url, text: 'Kein Bezug zum Asset.', sources: [] },
        { sourceUrl: marketHistory.url, text: marketFinding, sources: [marketHistory], verifiedMarketHistory: true }],
      sourceEvaluationIssues: [{ source: openHit, reason }, { source: navigation, reason: 'Der Seiteninhalt war nicht zugänglich.' }] },
    evaluationIssue: 'Inhaltlich ungeprüfte Quellen: 2.',
  });
  render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: { assets } });
  await open(); fillProfile();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Analyse starten' })); });
  const section = screen.getByRole('region', { name: 'Online-Recherche für Stock Asset' });
  await act(async () => { fireEvent.click(within(section).getByRole('button', { name: 'Suchtreffer für Asset 1 auswerten' })); });
  const details = within(section).getByTestId('asset-research-details-1');
  expect(details).not.toHaveAttribute('open');
  const summary = details.querySelector('summary')!;
  expect(summary).toHaveClass('text-amber-300');
  expect(within(summary).getByText('Auswertung offen · 2 Quellen')).toBeVisible();
  fireEvent.click(within(details).getByText(/Online-Recherche:/));
  const rows = within(within(details).getByRole('list', { name: 'Online-Suchquellen' })).getAllByRole('listitem');
  expect(rows).toHaveLength(5);
  expect(rows[0]).toHaveTextContent('Ausgewertet · relevant');
  const finding = within(rows[0]).getByText('Belegter Ausblick');
  const link = within(rows[0]).getByRole('link', { name: searchHit.title });
  expect(finding.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(within(rows[0]).getByRole('link', { name: original.title })).toHaveAttribute('href', original.url);
  expect(rows[1]).toHaveTextContent(reason);
  expect(within(rows[1]).getByRole('link')).toHaveAttribute('href', openHit.url);
  expect(rows[2]).toHaveTextContent('Ausgewertet · nicht relevant');
  expect(rows[3]).toHaveTextContent('KI-Auswertung offen');
  expect(rows[3]).toHaveTextContent('Die KI-Websuche konnte den Seiteninhalt bei diesem Versuch nicht abrufen.');
  expect(within(rows[3]).getByRole('link', { name: 'Historische Kurse' })).toHaveAttribute('href', navigation.url);
  expect(rows[4]).toHaveTextContent('Durch Marktdaten bestätigt');
  expect(rows[4]).toHaveTextContent(marketFinding);
  expect(within(rows[4]).getByRole('link')).toHaveAttribute('href', marketHistory.url);
  expect(within(section).queryByRole('alert')).not.toBeInTheDocument();
});

it('shows a failed manual search directly in the affected asset card', async () => {
  jest.mocked(window.API.refreshPortfolioResearch!).mockRejectedValue(new Error('Der Suchanbieter ist nicht erreichbar.'));
  render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: { assets } });
  await open(); fillProfile();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Analyse starten' })); });
  const section = screen.getByRole('region', { name: 'Online-Recherche für Stock Asset' });
  fireEvent.click(within(section).getByRole('button', { name: 'Online-Recherche für Asset 1 neu laden' }));
  expect(await within(section).findByRole('alert')).toHaveTextContent('Der Suchanbieter ist nicht erreichbar.');
});

it('displays the shared financing check and its unresolved deductions', async () => {
  const response = await window.API.analyzePortfolio!({} as never);
  jest.mocked(window.API.analyzePortfolio!).mockResolvedValue({ ...response, fundingCheck: {
    status: 'conditional', cashEUR: 10, saleProceedsEUR: 50, buyAmountEUR: 54, feeScenarioEUR: 4,
    balanceBeforeSpreadAndTaxEUR: 2, shortfallEUR: 0, warnings: ['Verkaufssteuern und Spreads noch offen.'],
  } });
  render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: { assets } });
  await open(); fillProfile();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Analyse starten' })); });
  const section = within(screen.getByRole('region', { name: 'Finanzierungsprüfung' }));
  expect(section.getByText('50,00 €')).toBeInTheDocument();
  expect(section.getByText('54,00 €')).toBeInTheDocument();
  expect(section.getByText('4,00 €')).toBeInTheDocument();
  expect(section.getByText('2,00 €')).toBeInTheDocument();
  expect(section.getByText('Verkaufssteuern und Spreads noch offen.')).toBeInTheDocument();
});

it('starts a single asset refresh, keeps existing results visible and preserves them on failure', async () => {
  const { store } = render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: { assets } });
  await open(); fillProfile();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Analyse starten' })); });
  const original = store.getState().portfolioAnalysis.result;
  let reject: (error: Error) => void;
  jest.mocked(window.API.analyzePortfolio!).mockImplementationOnce(() => new Promise((_resolve, rejectPromise) => { reject = rejectPromise; }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Asset 1 neu analysieren' })); });
  expect(window.API.analyzePortfolio).toHaveBeenLastCalledWith(expect.objectContaining({ targetAssetId: 1, positions: expect.arrayContaining([expect.objectContaining({ id: 1 }), expect.objectContaining({ id: 2 })]) }), expect.any(String));
  expect(screen.getByText('Begründung')).toBeInTheDocument();
  expect(screen.getByTestId('asset-reload-status-1')).toHaveTextContent('Kursaktualisierung läuft');
  expect(screen.getByTestId('asset-reload-status-1').closest('p')).toBeNull();
  expect(screen.queryByTestId('asset-reload-status-2')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Asset 2 neu analysieren' })).toBeDisabled();
  await act(async () => { reject(new Error('Einzelanalyse fehlgeschlagen')); });
  expect(screen.getByRole('alert')).toHaveTextContent('Einzelanalyse fehlgeschlagen');
  expect(store.getState().portfolioAnalysis.result).toEqual(original);
  expect(screen.getByRole('button', { name: 'Asset 1 neu analysieren' })).toBeEnabled();
});

it('keeps asset recommendation cards visible during a full rerun and labels the active asset step', async () => {
  let progressCallback: (progress: import('../../../../utils/portfolioAnalysis').PortfolioAnalysisProgress) => void;
  window.API.onPortfolioAnalysisProgress = jest.fn(callback => { progressCallback = callback; return jest.fn(); });
  const { store } = render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: { assets } });
  await open(); fillProfile();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Analyse starten' })); });
  const original = store.getState().portfolioAnalysis.result;
  let reject: (error: Error) => void;
  jest.mocked(window.API.analyzePortfolio!).mockImplementationOnce(() => new Promise((_resolve, rejectPromise) => { reject = rejectPromise; }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Analyse starten' })); });
  expect(store.getState().portfolioAnalysis.result).toEqual(original);
  expect(screen.getByText('Begründung')).toBeInTheDocument();
  expect(screen.getByText(/Bisherige Analyse vom/)).toBeInTheDocument();
  expect(screen.getByTestId('asset-reload-status-1')).toHaveTextContent('Kursaktualisierung läuft');
  act(() => progressCallback({ stage: 'research', activeAssetId: 2, researchCompleted: 0, researchTotal: 2, lastActivityAt: Date.now() }));
  expect(screen.getByTestId('asset-research-loading-2')).toHaveTextContent('Onlinequellen werden gesucht');
  const firstSource = { title: 'Erster Suchtreffer', url: 'https://example.com/first' };
  const secondSource = { title: 'Zweiter Suchtreffer', url: 'https://example.com/second' };
  for (const activeResearchSource of [firstSource, secondSource]) {
    act(() => progressCallback({ stage: 'semantic-research', activeAssetId: 2, activeResearchSource, lastActivityAt: Date.now() }));
    const details = screen.getByTestId('asset-research-details-2');
    expect(details).toHaveAttribute('open');
    const row = within(details).getByRole('link', { name: activeResearchSource.title }).closest('li')!;
    expect(within(row).getByRole('status')).toHaveTextContent('Wird gerade ausgewertet');
    expect(screen.getAllByText('Wird gerade ausgewertet')).toHaveLength(1);
  }
  act(() => progressCallback({ stage: 'risk-review', activeAssetId: 1, activeRiskStep: 'assessment',
    completedRiskAssetIds: [], reusedRiskAssetIds: [], researchCompleted: 0, researchTotal: 1, lastActivityAt: Date.now() }));
  expect(screen.getAllByText(/Primärbelege und Risiken auswerten/).length).toBeGreaterThan(0);
  expect(within(screen.getByLabelText('Laufende Analyse')).getByRole('status')).toHaveTextContent('0/1 Assets abgeschlossen');
  act(() => progressCallback({ stage: 'risk-review', activeAssetId: 1, activeRiskStep: 'reuse',
    completedRiskAssetIds: [], reusedRiskAssetIds: [1], researchCompleted: 0, researchTotal: 1, lastActivityAt: Date.now() }));
  expect(screen.getAllByText(/Gespeicherter Risikobefund wird wiederverwendet/).length).toBeGreaterThan(0);
  act(() => progressCallback({ stage: 'risk-review', completedRiskAssetIds: [1], reusedRiskAssetIds: [1],
    researchCompleted: 1, researchTotal: 1, lastActivityAt: Date.now() }));
  expect(screen.getByTestId('asset-reload-status-1')).toHaveTextContent('Gespeicherte Risikoprüfung wird wiederverwendet');
  await act(async () => reject(new Error('Analyse fehlgeschlagen')));
  expect(screen.getByText('Begründung')).toBeInTheDocument();
  expect(screen.queryByTestId('asset-reload-status-1')).not.toBeInTheDocument();
});

it('uses live total liquidity instead of a saved budget and marks results stale when liquidity changes', async () => {
  localStorage.setItem(ANALYSIS_PROFILE_KEY, JSON.stringify({ goal: 'growth', risk: 'medium', horizonYears: '10', buyBudget: '999' }));
  const cash = [
    { ID: 1, date: '2026-10-04', type: 'Deposit', amount: 200, fee: 2 },
    { ID: 2, date: '2026-10-04', type: 'Withdrawal', amount: 50, fee: 1 },
    { ID: 3, date: '2026-10-04', type: 'Interest', amount: 5 },
  ];
  const { store } = render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: {
    assets, cash,
    transactions: [{ in_out: -80 }, { in_out: 20 }] as Transaction[],
    dividends: [{ income: 8.5 }] as Dividend[],
  } });
  await open();
  const budget = screen.getByLabelText('Zusätzliches Kaufbudget (EUR)');
  expect(budget).toHaveValue('100,50');
  expect(budget).toHaveAttribute('readonly');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Analyse starten' })); });
  expect(window.API.analyzePortfolio).toHaveBeenCalledWith(expect.objectContaining({
    profile: expect.objectContaining({ buyBudget: 100.5 }),
  }), expect.any(String));
  expect(screen.queryByText(/haben sich seit dieser Analyse/)).not.toBeInTheDocument();
  act(() => { store.dispatch(setCashInternal([...cash, { ID: 4, date: '2026-10-04', type: 'Deposit', amount: 50 }])); });
  expect(budget).toHaveValue('150,50');
  expect(screen.getByRole('status')).toHaveTextContent('haben sich seit dieser Analyse geändert');
  act(() => { store.dispatch(setTransactionsInternal([])); });
  expect(budget).toHaveValue('210,50');
  act(() => { store.dispatch(setDividendsInternal([])); });
  expect(budget).toHaveValue('202,00');
});

it('does not transmit data until started and analyzes all held positions using the ChatGPT subscription', async () => {
  render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: { assets } });
  await open();
  expect(window.API.analyzePortfolio).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Analyse starten' }));
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Anlagedauer'));
  expect(window.API.analyzePortfolio).not.toHaveBeenCalled();
  fillProfile();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Analyse starten' })); });
  expect(window.API.analyzePortfolio).toHaveBeenCalledWith(expect.objectContaining({
    provider: 'chatgpt', model: 'account-model', profile: { goal: 'growth', risk: 'medium', horizonYears: 10, buyBudget: 0 },
    positions: [expect.objectContaining({ id: 1 }), expect.objectContaining({ id: 2 })],
  }), expect.any(String));
  expect(screen.getByText('Diversifikation prüfen')).toBeInTheDocument();
  const tradeCheck = within(screen.getByLabelText('Kosten- und Steuerprüfung'));
  expect(tradeCheck.getByText(/100 EUR Marktwert/)).toBeInTheDocument();
  expect(tradeCheck.getByText(/Verlusttöpfe unbekannt/)).toBeInTheDocument();
  expect(tradeCheck.getByText(/Kein Verkauf zur Bereinigung/)).toBeInTheDocument();
  fireEvent.click(within(screen.getByRole('region', { name: /Analyseergebnis für Stock Asset/ })).getByText('Belege dieser Analyse'));
  expect(screen.getAllByRole('link', { name: '[0] Report' })[0]).toHaveAttribute('href', 'https://example.com/report');
  expect(localStorage.getItem(ANALYSIS_PROFILE_KEY)).toContain('growth');
  fireEvent.change(screen.getByLabelText('Anlagedauer (Jahre)'), { target: { value: '5' } });
  expect(screen.getByRole('status')).toHaveTextContent('haben sich seit dieser Analyse geändert');
});

it('reports a quota failure and restores the analysis button', async () => {
  jest.mocked(window.API.analyzePortfolio!).mockRejectedValue(new Error('ChatGPT-Kontingent ausgeschöpft'));
  render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: { assets } }); await open(); fillProfile();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Analyse starten' })); });
  expect(screen.getByRole('alert')).toHaveTextContent('ChatGPT-Kontingent ausgeschöpft');
  expect(screen.getByRole('button', { name: 'Analyse starten' })).not.toBeDisabled();
});

it('offers ChatGPT browser sign-in without asking for an API key', async () => {
  jest.mocked(window.API.getPortfolioAIStatus!).mockResolvedValue({ hasApiKey: false, secureStorageAvailable: true, model: 'api-model', chatGpt: { connected: false, accounts: [] } });
  window.API.signInPortfolioChatGpt = jest.fn().mockResolvedValue(chatGpt);
  render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: { assets } }); await open();
  expect(within(screen.getByRole('region', { name: 'KI-Zugang Status' })).getByText('Nicht verbunden')).toBeInTheDocument();
  expect(screen.queryByLabelText('OpenAI-API-Schlüssel')).not.toBeInTheDocument();
  await openAISettings();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Continue with ChatGPT' })); });
  expect(window.API.signInPortfolioChatGpt).toHaveBeenCalled();
});

it('keeps the AI access compact until its settings dialog is opened', async () => {
  render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: { assets } });
  await open();
  const status = within(screen.getByRole('region', { name: 'KI-Zugang Status' }));
  await waitFor(() => expect(status.getByText('Verbunden')).toBeInTheDocument());
  expect(status.getByText(/ChatGPT.*Test account/)).toBeInTheDocument();
  expect(screen.queryByLabelText('ChatGPT-Modell')).not.toBeInTheDocument();
  await openAISettings();
  expect(screen.getByRole('dialog', { name: 'KI-Zugang einrichten' })).toBeInTheDocument();
  expect(screen.getByLabelText('ChatGPT-Modell')).toHaveValue('account-model');
});


it('shows real progress, elapsed time and waiting time until the request finishes', async () => {
  let progressCallback: (progress: import('../../../../utils/portfolioAnalysis').PortfolioAnalysisProgress) => void;
  const unsubscribe = jest.fn();
  window.API.onPortfolioAnalysisProgress = jest.fn(callback => { progressCallback = callback; return unsubscribe; });
  let rejectAnalysis!: (error: Error) => void;
  jest.mocked(window.API.analyzePortfolio!).mockImplementation(() => new Promise((_resolve, reject) => { rejectAnalysis = reject; }));
  render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: { assets } });
  await open(); fillProfile();
  jest.useFakeTimers();
  try {
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Analyse starten' })); });
    expect(screen.getByRole('status')).toHaveTextContent('Kurse werden aktualisiert');
    act(() => progressCallback({ stage: 'research', lastActivityAt: Date.now() }));
    expect(screen.getByRole('status')).toHaveTextContent('Online-Recherche wird ausgeführt');
    act(() => jest.advanceTimersByTime(65000));
    expect(screen.getByText(/Laufzeit:/)).toHaveTextContent('Laufzeit: 1:05');
    expect(screen.getByText(/Laufzeit:/)).toHaveTextContent('Letzte Rückmeldung vor 65 s');
    act(() => progressCallback({ stage: 'analysis', lastActivityAt: Date.now() }));
    expect(screen.getByRole('status')).toHaveTextContent('Portfolio und Empfehlungen werden analysiert');
    expect(screen.getByText(/Laufzeit:/)).toHaveTextContent('Letzte Rückmeldung vor 0 s');
    fireEvent.click(screen.getByRole('button', { name: 'Analyse schließen' }));
    expect(screen.getByRole('status')).toHaveTextContent('Portfolio und Empfehlungen werden analysiert');
    await act(async () => rejectAnalysis(new Error('Zeitlimit erreicht')));
    expect(screen.queryByLabelText('Laufende Analyse')).not.toBeInTheDocument();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(1); // The quiet status clock keeps document freshness visible.
  } finally { jest.useRealTimers(); }
});


it.each(['success', 'failure'] as const)('keeps progress and a %s outcome across route unmounts', async outcome => {
  const savedReport = await window.API.analyzePortfolio!({} as import('../../../../utils/portfolioAnalysis').PortfolioAnalysisRequest);
  jest.mocked(window.API.analyzePortfolio!).mockClear();
  let progressCallback: (progress: import('../../../../utils/portfolioAnalysis').PortfolioAnalysisProgress) => void;
  const unsubscribe = jest.fn();
  window.API.onPortfolioAnalysisProgress = jest.fn(callback => { progressCallback = callback; return unsubscribe; });
  let resolveAnalysis: (report: typeof savedReport) => void;
  let rejectAnalysis: (error: Error) => void;
  jest.mocked(window.API.analyzePortfolio!).mockImplementation(() => new Promise((resolve, reject) => {
    resolveAnalysis = resolve; rejectAnalysis = reject;
  }));
  const first = render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: { assets } });
  await open(); fillProfile();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Analyse starten' })); });
  const startedAt = first.store.getState().portfolioAnalysis.startedAt;
  first.unmount();
  expect(unsubscribe).not.toHaveBeenCalled();
  act(() => progressCallback({ stage: 'analysis', lastActivityAt: Date.now() }));
  const second = render(<PortfolioAnalysis priceUpdatedAt={null} />, { store: first.store });
  expect(screen.getByRole('status')).toHaveTextContent('Portfolio und Empfehlungen werden analysiert');
  expect(screen.getByRole('button', { name: 'Analyse starten' })).toBeDisabled();
  expect(first.store.getState().portfolioAnalysis.startedAt).toBe(startedAt);
  expect(window.API.analyzePortfolio).toHaveBeenCalledTimes(1);
  second.unmount();
  await act(async () => {
    if (outcome === 'success') resolveAnalysis(savedReport);
    else rejectAnalysis(new Error('Zeitlimit erreicht'));
  });
  expect(unsubscribe).toHaveBeenCalledTimes(1);
  await act(async () => { render(<PortfolioAnalysis priceUpdatedAt={null} />, { store: first.store }); });
  expect(screen.queryByLabelText('Laufende Analyse')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Analyse starten' })).not.toBeDisabled();
  if (outcome === 'success') {
    expect(screen.getByText(savedReport.summary)).toBeInTheDocument();
    expect(screen.queryByText(/haben sich seit dieser Analyse/)).not.toBeInTheDocument();
  } else expect(screen.getByRole('alert')).toHaveTextContent('Zeitlimit erreicht');
});


it.each(['tab change', 'app restart'] as const)('remembers an explicitly selected model after a %s before an analysis is started', async mode => {
  const available = [
    { slug: 'account-model', displayName: 'Available model' },
    { slug: 'chosen-model', displayName: 'Chosen model' },
  ];
  jest.mocked(window.API.getPortfolioChatGptModels!).mockResolvedValue(available);
  const first = render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: { assets } });
  await open();
  await openAISettings();
  fireEvent.change(screen.getByLabelText('ChatGPT-Modell'), { target: { value: 'chosen-model' } });
  expect(localStorage.getItem(ANALYSIS_MODEL_KEY)).toBe('chosen-model');
  expect(window.API.analyzePortfolio).not.toHaveBeenCalled();
  first.unmount();
  const second = render(<PortfolioAnalysis priceUpdatedAt={null} />, mode === 'tab change' ? { store: first.store } : { preloadedState: { assets } });
  if (mode === 'app restart') await open();
  await openAISettings();
  await waitFor(() => expect(screen.getByLabelText('ChatGPT-Modell')).toHaveValue('chosen-model'));
  fillProfile();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Analyse starten' })); });
  expect(window.API.analyzePortfolio).toHaveBeenCalledWith(expect.objectContaining({ model: 'chosen-model' }), expect.any(String));
  second.unmount();
});

it('keeps the saved preference when it is temporarily unavailable and restores it when it returns', async () => {
  localStorage.setItem(ANALYSIS_MODEL_KEY, 'chosen-model');
  const first = render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: { assets } });
  await open();
  await openAISettings();
  expect(screen.getByLabelText('ChatGPT-Modell')).toHaveValue('account-model');
  expect(localStorage.getItem(ANALYSIS_MODEL_KEY)).toBe('chosen-model');
  first.unmount();
  jest.mocked(window.API.getPortfolioChatGptModels!).mockResolvedValue([
    { slug: 'account-model', displayName: 'Available model' },
    { slug: 'chosen-model', displayName: 'Chosen model' },
  ]);
  await act(async () => { render(<PortfolioAnalysis priceUpdatedAt={null} />, { store: first.store }); });
  await openAISettings();
  expect(screen.getByLabelText('ChatGPT-Modell')).toHaveValue('chosen-model');
});


it('restores the report and asset indicators on app startup without starting a new analysis', async () => {
  const savedReport = await window.API.analyzePortfolio!({} as import('../../../../utils/portfolioAnalysis').PortfolioAnalysisRequest);
  jest.mocked(window.API.analyzePortfolio!).mockClear();
  const profile = { goal: 'growth', risk: 'medium', horizonYears: '10', buyBudget: '0' };
  localStorage.setItem(ANALYSIS_PROFILE_KEY, JSON.stringify(profile));
  const facts = readInvestorFacts('', assets);
  saveInvestorFacts('', facts);
  const snapshot = JSON.stringify({ positions: buildAnalysisPositions(assets), profile, priceUpdatedAt: null, investorContext: buildInvestorContext(facts, assets, []) });
  window.API.getLastPortfolioAnalysis = jest.fn().mockResolvedValue({ report: savedReport, snapshot, provider: 'chatgpt' });
  await act(async () => { render(<><PortfolioAnalysis priceUpdatedAt={null} /><AssetList /></>, { preloadedState: { assets } }); });
  expect(screen.getByText(savedReport.summary)).toBeInTheDocument();
  expect(screen.getByRole('img', { name: 'KI-Empfehlung: Halten' })).toBeInTheDocument();
  expect(screen.queryByLabelText('Laufende Analyse')).not.toBeInTheDocument();
  expect(screen.queryByText(/haben sich seit dieser Analyse/)).not.toBeInTheDocument();
  expect(window.API.analyzePortfolio).not.toHaveBeenCalled();
  await openAISettings();
  expect(screen.getByLabelText('ChatGPT-Modell')).toHaveValue('account-model');
});


it('does not replace a newly started analysis with a delayed startup restore', async () => {
  const savedReport = await window.API.analyzePortfolio!({} as import('../../../../utils/portfolioAnalysis').PortfolioAnalysisRequest);
  let restore: (value: import('../../../../utils/portfolioAnalysis').SavedPortfolioAnalysis) => void;
  window.API.getLastPortfolioAnalysis = jest.fn(() => new Promise(resolve => { restore = resolve; }));
  const store = setupStore({ assets });
  const request: import('../../../../utils/portfolioAnalysis').PortfolioAnalysisRequest = { provider: 'chatgpt', model: 'account-model', positions: buildAnalysisPositions(assets), profile: { goal: 'growth', risk: 'medium', horizonYears: 10, buyBudget: 0 }, priceUpdatedAt: null };
  store.dispatch(analyzePortfolio.pending('new-request', { request, snapshot: 'new-snapshot' }));
  await act(async () => restore({ report: savedReport, snapshot: 'old-snapshot', provider: 'chatgpt' }));
  expect(store.getState().portfolioAnalysis.requestId).toBe('new-request');
  expect(store.getState().portfolioAnalysis.result).toBeNull();
  expect(store.getState().portfolioAnalysis.progress?.stage).toBe('prices');
});


it.each(['tab change', 'app restart'] as const)('saves the investment horizon immediately and restores it after a %s without starting an analysis', async mode => {
  const first = render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: { assets } });
  await open();
  fireEvent.change(screen.getByLabelText('Anlagedauer (Jahre)'), { target: { value: '7.5' } });
  expect(JSON.parse(localStorage.getItem(ANALYSIS_PROFILE_KEY)!)).toEqual({ goal: '', risk: '', horizonYears: '7.5', buyBudget: '0' });
  expect(window.API.analyzePortfolio).not.toHaveBeenCalled();
  first.unmount();
  await act(async () => { render(<PortfolioAnalysis priceUpdatedAt={null} />, mode === 'tab change' ? { store: first.store } : { preloadedState: { assets } }); });
  if (mode === 'app restart') await open();
  expect(screen.getByLabelText('Anlagedauer (Jahre)')).toHaveValue(7.5);
  expect(window.API.analyzePortfolio).not.toHaveBeenCalled();
});

it('persists a cleared investment horizon instead of restoring the previous value', async () => {
  localStorage.setItem(ANALYSIS_PROFILE_KEY, JSON.stringify({ goal: 'growth', risk: 'medium', horizonYears: '10', buyBudget: '500' }));
  const first = render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: { assets } });
  await open();
  fireEvent.change(screen.getByLabelText('Anlagedauer (Jahre)'), { target: { value: '' } });
  first.unmount();
  await act(async () => { render(<PortfolioAnalysis priceUpdatedAt={null} />, { store: first.store }); });
  expect(screen.getByLabelText('Anlagedauer (Jahre)')).toHaveValue(null);
  expect(screen.getByLabelText('Anlageziel')).toHaveValue('growth');
  expect(screen.getByLabelText('Risikobereitschaft')).toHaveValue('medium');
  expect(screen.getByLabelText('Zusätzliches Kaufbudget (EUR)')).toHaveValue('0,00');
});


it('opens ChatGPT usage management through the external browser bridge', async () => {
  window.API.openPortfolioAnalysisSource = jest.fn().mockResolvedValue(undefined);
  render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: { assets } });
  await open();
  await openAISettings();
  fireEvent.click(screen.getByRole('link', { name: 'ChatGPT-Nutzung verwalten' }));
  expect(window.API.openPortfolioAnalysisSource).toHaveBeenCalledWith('https://chatgpt.com/settings/usage');
});


it('shows warnings first and opens informational messages only through their tab', async () => {
  const response = await window.API.analyzePortfolio!({} as never);
  const quoteNote = 'Die Kurse aller Positionen besitzen einen quoteAsOf-Zeitpunkt; ein fehlender Kurszeitpunkt liegt nicht vor. Die US-Schlusskurse mit Status market-closed werden nicht allein wegen Börsenschluss oder Vorbörse beanstandet.';
  const marketClosedInfo = 'Assets 6, 11, 25, 33, 34: Letzter Schlusskurs – regulärer US-Markt noch geschlossen. Der ältere Kurs ist durch die Handelspause erklärbar.';
  const concentrationInfo = 'Bitcoin stellt 27,50 % der Anlagen beziehungsweise 23,27 % einschließlich Cash und damit die größte Einzelrisikokonzentration dar; das lokale Modell weist 43,35 % annualisierte Volatilität und ein sehr breites historisches Bootstrap-Band aus [82].';
  const executionInfo = 'Spreads und tatsächliche Ausführungskurse müssen unmittelbar vor jeder Order geprüft werden. Die gespeicherte 1-EUR-Pauschale ist kein aktuelles Geld-/Brief-Angebot [13].';
  const sectorInfo = 'QDVE ist ein konzentrierter US-Technologie-Sektor-ETF und kein breiter S&P-500-Fonds; Halbleiter, Hardware und Software dominieren, bei hohem Bewertungsniveau [28][33].';
  const currencyInfo = 'Die exakte wirtschaftliche Währungsrisiko-Allokation des Portfolios ist nicht quantifizierbar. Handels-, Fonds- und Berichtswährungen sind keine exakten Nettoexpositionen; für die Anleihe ist jedoch ein direktes USD-Nominalrisiko bestätigt.';
  jest.mocked(window.API.analyzePortfolio!).mockResolvedValue({ ...response,
    infos: ['Regulärer Schlusskurs'], warnings: [quoteNote, marketClosedInfo, concentrationInfo, currencyInfo, executionInfo, sectorInfo, 'Bei einer Position fehlt quoteAsOf.'],
    recommendations: response.recommendations.map(rec => ({ ...rec, infos: ['Einzelanalyse abgeschlossen'], warnings: ['Kursdaten prüfen'] })),
  });
  render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: { assets } });
  await open(); fillProfile();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Analyse starten' })); });
  const warningTabs = screen.getAllByRole('tab', { name: /Warnungen/ });
  const infoTabs = screen.getAllByRole('tab', { name: /Infos/ });
  expect(warningTabs[0]).toHaveAttribute('aria-selected', 'true');
  expect(infoTabs[0]).toHaveAttribute('aria-selected', 'false');
  expect(within(document.getElementById(warningTabs[0].getAttribute('aria-controls')!)!).getByText('Bei einer Position fehlt quoteAsOf.')).toBeInTheDocument();
  expect(within(document.getElementById(warningTabs[1].getAttribute('aria-controls')!)!).getByText('Kursdaten prüfen')).toBeInTheDocument();
  expect(screen.queryByText(quoteNote)).not.toBeInTheDocument();
  expect(screen.queryByText(marketClosedInfo)).not.toBeInTheDocument();
  expect(screen.queryByText(concentrationInfo)).not.toBeInTheDocument();
  expect(screen.queryByText(currencyInfo)).not.toBeInTheDocument();
  expect(screen.queryByText(executionInfo)).not.toBeInTheDocument();
  expect(screen.queryByText(sectorInfo)).not.toBeInTheDocument();
  expect(screen.queryByText('Regulärer Schlusskurs')).not.toBeInTheDocument();
  expect(screen.queryByText('Einzelanalyse abgeschlossen')).not.toBeInTheDocument();

  fireEvent.click(infoTabs[0]);
  expect(infoTabs[0]).toHaveAttribute('aria-selected', 'true');
  const summaryInfoPanel = document.getElementById(infoTabs[0].getAttribute('aria-controls')!)!;
  expect(within(summaryInfoPanel).getByText(quoteNote)).toBeInTheDocument();
  expect(within(summaryInfoPanel).getByText(marketClosedInfo)).toBeInTheDocument();
  expect(within(summaryInfoPanel).getByText(concentrationInfo)).toBeInTheDocument();
  expect(within(summaryInfoPanel).getByText(currencyInfo)).toBeInTheDocument();
  expect(within(summaryInfoPanel).getByText(executionInfo)).toBeInTheDocument();
  expect(within(summaryInfoPanel).getByText(sectorInfo)).toBeInTheDocument();
  expect(within(summaryInfoPanel).getByText('Regulärer Schlusskurs')).toBeInTheDocument();
  expect(within(summaryInfoPanel).queryByText('Bei einer Position fehlt quoteAsOf.')).not.toBeInTheDocument();

  fireEvent.click(infoTabs[1]);
  const recommendationInfoPanel = document.getElementById(infoTabs[1].getAttribute('aria-controls')!)!;
  expect(within(recommendationInfoPanel).getByText('Einzelanalyse abgeschlossen')).toBeInTheDocument();
  expect(within(recommendationInfoPanel).queryByText('Kursdaten prüfen')).not.toBeInTheDocument();
});

it('omits empty info and warning sections', async () => {
  const response = await window.API.analyzePortfolio!({} as never);
  jest.mocked(window.API.analyzePortfolio!).mockResolvedValue({ ...response, infos: [], warnings: [] });
  render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: { assets } });
  await open(); fillProfile();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Analyse starten' })); });
  expect(screen.getByRole('region', { name: 'Analyseergebnis' })).toBeInTheDocument();
  expect(screen.queryByRole('tablist', { name: 'Analysehinweise' })).not.toBeInTheDocument();
});


it('waits for quotes and sends the refreshed holdings and snapshot to the analysis', async () => {
  const response = await window.API.analyzePortfolio!({} as never);
  jest.mocked(window.API.analyzePortfolio!).mockClear();
  let resolveQuote: (quote: unknown) => void;
  jest.mocked(window.API.sendToYahooFinanceAPI!).mockImplementationOnce(() => new Promise(resolve => { resolveQuote = resolve; }));
  const held = [{ ...assets[0], symbol: 'STOCK', is_watched: false }];
  jest.mocked(window.API.analyzePortfolio!).mockResolvedValue({ ...response, recommendations: [response.recommendations[0]] });
  const { store, unmount } = render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: { assets: held } });
  await open(); fillProfile();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Analyse starten' })); });
  expect(screen.getByRole('status')).toHaveTextContent('Kurse werden aktualisiert');
  expect(window.API.analyzePortfolio!).not.toHaveBeenCalled();
  await act(async () => { resolveQuote({ source: 'yahoo-finance', price: { regularMarketPrice: 60, currency: 'EUR', regularMarketTime: '2026-10-08T08:05:52Z' } }); });
  expect(window.API.analyzePortfolio!).toHaveBeenCalledTimes(1);
  const [request, snapshot] = jest.mocked(window.API.analyzePortfolio!).mock.calls[0];
  expect(request.positions[0]).toMatchObject({ id: 1, price: 60, quote: { source: 'yahoo-finance', quoteAsOf: '2026-10-08T08:05:52.000Z' } });
  expect(JSON.parse(snapshot!)).toEqual({ positions: request.positions, profile: { ...request.profile, horizonYears: '10', buyBudget: '0' }, priceUpdatedAt: request.priceUpdatedAt, investorContext: request.investorContext, transactionIds: [] });
  expect(store.getState().portfolioAnalysis.resultSnapshot).toBe(snapshot);
  expect(request.priceUpdatedAt).toBe(localStorage.getItem(MARKET_PRICE_UPDATED_AT_KEY));
  unmount();
  await act(async () => { render(<PortfolioAnalysis priceUpdatedAt={request.priceUpdatedAt} />, { store }); });
  expect(screen.queryByText(/haben sich seit dieser Analyse/)).not.toBeInTheDocument();
});


it.each([true, false])('shows separate ELTIF broker price and NAV status (NAV evidenced: %s)', async evidenced => {
  const response = await window.API.analyzePortfolio!({} as never);
  jest.mocked(window.API.analyzePortfolio!).mockClear();
  const evidence = { isin: 'LU3170240538', value: 110, currency: 'USD', valuationDate: '2026-09-30', publicationCycle: 'Monthly', nextPublicationDue: '2026-10-31', sourceIndexes: [0] };
  jest.mocked(window.API.analyzePortfolio!).mockResolvedValue({ ...response, recommendations: [{ ...response.recommendations[0], assetId: 32, sourceIndexes: [], navEvidence: evidenced ? evidence : null }] });
  const asset: Asset = { ...assets[0], ID: 32, type: 'Fund' as const, name: 'Apollo ELTIF', isin: 'LU3170240538', price: 109.395, quote: { originalPrice: 109.395, originalCurrency: 'EUR', valuationCurrency: 'EUR' as const, source: 'trade-republic', quoteAsOf: '2026-09-10T15:21:10Z', fetchedAt: '2026-10-05T10:22:22Z', convertedAt: null, fxRateToEUR: 1, fxSource: null, fxAsOf: null, fxFetchedAt: null } };
  const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-08T08:00:00Z'));
  try {
    const { store } = render(<PortfolioAnalysis priceUpdatedAt={null} />, { preloadedState: { assets: [asset] } });
    await open(); fillProfile();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Analyse starten' })); });
    await waitFor(() => expect(window.API.analyzePortfolio!).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(store.getState().portfolioAnalysis.result).not.toBeNull());
    const section = within(await screen.findByRole('region', { name: 'Brokerpreis und NAV' }));
    expect(section.getByText('Produktbedingungen (Primärdokumente 2026)')).toBeInTheDocument();
    expect(section.getByText(/Bewertung und Zeichnung monatlich/)).toHaveTextContent('Rückgabe quartalsweise');
    expect(section.getByText(/NAV-Veröffentlichung:/)).toHaveTextContent('25 bzw. 35 Geschäftstage');
    expect(section.getByText(/Empfohlene Haltedauer 5 Jahre/)).toHaveTextContent('Risiko 4/7');
    expect(section.getByText(/Indikative Bewertungsgrundlage:/)).toHaveTextContent('111,29 EUR');
    expect(section.getByText('109.395 EUR je Anteil')).toBeInTheDocument();
    expect(section.getByText(/Brokerkursalter:/)).toHaveTextContent('Kein Nachweis eines veralteten NAV');
    expect(section.getByText(/NAV-Aktualit\u00e4t:/)).toHaveTextContent(evidenced ? 'Innerhalb des belegten Bewertungszyklus' : 'Ungekl\u00e4rt');
    expect(section.getByText(/Offizieller NAV:/)).toHaveTextContent(evidenced ? '110 USD' : 'nicht belegt');
    expect(store.getState().assets[0].price).toBe(109.395);
    if (evidenced) expect(screen.getAllByRole('link', { name: '[0] Report' })).toHaveLength(2);
  } finally { clock.mockRestore(); }
});


it('places a saved local research disclaimer inside the expandable research section while retaining asset risks', async () => {
  const report = await window.API.analyzePortfolio!({} as never);
  report.mode = 'local';
  report.recommendations[0].risk = 'Online-Suchtreffer wurden ohne semantische Auswertung gesammelt. Unternehmensmeldungen, Fondsunterlagen, Steuern und Spreads müssen vor einer Handlung inhaltlich geprüft werden.';
  report.recommendations[1].risk = 'Eigenes Marktrisiko';
  const request: import('../../../../utils/portfolioAnalysis').PortfolioAnalysisRequest = { provider: 'api', positions: buildAnalysisPositions(assets), priceUpdatedAt: null,
    profile: { goal: 'growth', risk: 'medium', horizonYears: 10, buyBudget: 0 } };
  const store = setupStore({ assets });
  store.dispatch(analyzePortfolio.fulfilled({ report, snapshot: '' }, 'initial', { request, snapshot: '' }));
  render(<PortfolioAnalysis standalone priceUpdatedAt={null} />, { store });
  const research = screen.getByRole('region', { name: 'Online-Recherche für Stock Asset' });
  const details = within(research).getByTestId('asset-research-details-1');
  const notice = within(details).getByText(/Hinweis: Online-Suchtreffer/);
  expect(details).not.toHaveAttribute('open');
  expect(notice).not.toBeVisible();
  fireEvent.click(within(details).getByText(/Online-Recherche:/));
  expect(notice).toBeVisible();
  expect(screen.queryByText(/Risiken: Online-Suchtreffer/)).not.toBeInTheDocument();
  expect(screen.getByText('Risiken: Eigenes Marktrisiko')).toBeInTheDocument();
});
