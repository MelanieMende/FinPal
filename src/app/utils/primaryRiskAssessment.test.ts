import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type { AnalysisPosition } from './portfolioAnalysis';
import { PrimaryRiskAssessmentCache, riskAssessmentSchema, riskEvidenceCandidates, riskEvidenceFailureReason, riskFingerprint, riskForModel, riskReviewInput, validateRiskAssessment,
  type PrimaryRiskRecord, type RiskCheck } from './primaryRiskAssessment';
import { riskChecksFor, riskChecksForPosition, riskMetricsForPosition } from './assetRiskPolicy';
import { riskExcerpt, type RiskDocumentSet } from './primaryRiskResearch';

const position = { id: 7, name: "McDonald's", isin: 'US5801351017', symbol: 'MCD', type: 'Stock' } as AnalysisPosition;
const excerpt = 'Net income was $8 billion in 2025. Operating margin was 45 percent in 2025. Cash and cash equivalents were $3 billion at year end. Debt obligations due in 2026 were $1 billion. Management concluded there is no substantial doubt about going concern. There are no material legal proceedings.';
const document = { source: { title: 'SEC 10-K', url: 'https://www.sec.gov/Archives/edgar/data/63908/1/report.htm' },
  excerpt, hash: 'hash-1', fetchedAt: Date.now(), period: '2025-12-31' };
const set: RiskDocumentSet = { documents: [document], discoveryChecked: true, gaps: [] };
const assessment = {
  checks: [
    { flag: 'loss-making', finding: 'no-risk', reason: 'Positive net income.', documentIndex: 0, quote: 'Net income was $8 billion in 2025.' },
    { flag: 'low-margin', finding: 'no-risk', reason: 'Positive margin.', documentIndex: 0, quote: 'Operating margin was 45 percent in 2025.' },
    { flag: 'financing', finding: 'risk', reason: 'Debt comes due.', documentIndex: 0, quote: 'Debt obligations due in 2026 were $1 billion.' },
    { flag: 'going-concern', finding: 'no-risk', reason: 'Explicit statement.', documentIndex: 0, quote: 'no substantial doubt about going concern' },
    { flag: 'regulatory', finding: 'no-risk', reason: 'Explicit statement.', documentIndex: 0, quote: 'There are no material legal proceedings.' },
  ],
  metrics: [
    { name: 'net-income', value: 8, unit: 'USD billion', period: '2025', documentIndex: 0, quote: 'Net income was $8 billion in 2025.' },
    { name: 'operating-margin', value: 45, unit: 'percent', period: '2025', documentIndex: 0, quote: 'Operating margin was 45 percent in 2025.' },
    { name: 'cash', value: 3, unit: 'USD billion', period: '2025-12-31', documentIndex: 0, quote: 'Cash and cash equivalents were $3 billion at year end.' },
    { name: 'debt-maturities', value: 1, unit: 'USD billion', period: '2026', documentIndex: 0, quote: 'Debt obligations due in 2026 were $1 billion.' },
  ],
};

it('distinguishes evidenced Treasury currency exposure from reviewed residual uncertainty using identified sources', () => {
  const holding = { ...position, type: 'Bond', isin: 'US912810SQ22',
    bondHolding: { currency: 'USD', source: 'user-confirmed' } } as AnalysisPosition;
  const source = (pathname: string, excerpt: string) => ({ ...document, identity: holding.isin, excerpt,
    source: { title: 'TreasuryDirect', url: `https://www.treasurydirect.gov${pathname}` } });
  const auction = source('/instit/annceresult/press/preanre/2020/A_20201015_1.pdf',
    'CUSIP Number 912810SQ2. Interest Rate 1-1/8%. Accrued Interest from 08/15/2020 to 11/02/2020 $2.41508 Per $1,000. '
    + 'Governed by the Terms and Conditions set forth in The Uniform Offering Circular for Treasury Bills, Notes, and Bonds (31 CFR Part 356, as amended).');
  const creditQuote = 'All these securities are backed by the full faith and credit of the United States government.';
  const reports = { ...set, documents: [
    auction,
    source('/research-center/history-of-marketable-securities/',
      'Treasury marketable securities are direct obligations of the U.S. government that can be bought and sold in the secondary market.'),
    source('/marketable-securities/',
      creditQuote),
    source('/marketable-securities/selling-marketable-securities/',
      'To sell a Treasury marketable security, you must work through a bank, broker, or dealer.'),
  ] };
  const response = { checks: [
    { flag: 'identity', finding: 'no-risk', reason: 'Identified.', documentIndex: 0, quote: 'CUSIP Number 912810SQ2' },
    { flag: 'credit', finding: 'risk', reason: 'Sovereign credit risk.', documentIndex: 2, quote: creditQuote },
    { flag: 'terms', finding: 'no-risk', reason: 'Coupon verified.', documentIndex: 0, quote: 'Interest Rate 1-1/8%' },
    ...(['seniority', 'liquidity', 'currency', 'regulatory'] as const).map<RiskCheck>(flag =>
      ({ flag, finding: 'unknown', reason: 'Open.', documentIndex: null, quote: '' })),
  ] };
  const record = validateRiskAssessment(holding, reports, response);
  expect(record.checks.find(check => check.flag === 'currency')).toMatchObject({
    finding: 'risk', documentIndex: 0, quote: expect.stringContaining('$2.41508'), reason: expect.stringContaining('USD/EUR'),
  });
  for (const flag of ['seniority', 'liquidity', 'regulatory'])
    expect(record.checks.find(check => check.flag === flag)).toMatchObject({ finding: 'unknown', reviewedResidual: true });
  expect(riskForModel(record)).toMatchObject({ decisionReadiness: 'reviewed-uncertainty', materialRisks: ['credit', 'currency'] });
  expect(validateRiskAssessment({ ...holding, bondHolding: undefined }, reports, response).checks
    .find(check => check.flag === 'currency')?.finding).toBe('unknown');
  const unrelated = { ...reports, documents: [{ ...auction, excerpt: auction.excerpt.replace('912810SQ2', '912810TE8') }, ...reports.documents.slice(1)] };
  expect(validateRiskAssessment(holding, unrelated, response).checks.some(check => check.reviewedResidual)).toBe(false);
  expect(validateRiskAssessment(holding, reports, { ...response, decisionBlocker: { flag: 'liquidity',
    reason: 'Eine separate brokerspezifische Handelssperre muss vor der Entscheidung geklärt werden.' } }).decisionBlocker)
    .toMatchObject({ flag: 'liquidity' });
});

it('uses the mapped SEC issuer and its reported quarterly loss despite a different issuer name and adjusted comparison', () => {
  const holding = { ...position, name: 'JinkoSolar Holding Co Ltd DR', isin: 'US47759T1007', symbol: 'JKS' };
  const source = { title: 'SEC 6-K', url: 'https://www.sec.gov/Archives/edgar/data/1481513/000110465926120431/tm2628624d1_ex99-1.htm' };
  const excerpt = 'Third Quarter 2026 Operational and Financial Highlights\n'
    + 'Adjusted net loss attributable to Jinko Holdings Limited&rsquo;s ordinary shareholders was RMB7.9 million in the third quarter of 2026.\n'
    + 'Net\n loss attributable to Jinko Holdings Limited&rsquo;s ordinary shareholders was RMB170.0 million (US$25.4\n million), compared with a prior loss.';
  const reports = { ...set, documents: [{ ...document, source, excerpt, period: '2026-09-30' }] };
  const response = { checks: [{ flag: 'loss-making', finding: 'unknown', reason: 'Issuer name differs.' }],
    decisionBlocker: { flag: 'loss-making', reason: 'Issuer name differs.' } };
  expect(riskReviewInput(holding, reports).documents[0].secIssuerCik).toBe('0001481513');
  const result = validateRiskAssessment(holding, reports, response);
  expect(result.checks).toContainEqual(expect.objectContaining({ flag: 'loss-making', finding: 'risk' }));
  expect(result.metrics).toContainEqual(expect.objectContaining({ name: 'net-income', value: -170 }));
  expect(result.decisionBlocker).toBeUndefined();
  expect(riskReviewInput(position, reports).documents[0].secIssuerCik).toBeUndefined();
  expect(validateRiskAssessment(position, reports, response).decisionBlocker).toBeDefined();
});

it('validates narrative loss signs and reads dated principal repayments from the report', () => {
  const net = 'Net loss attributable to Jinko Holdings Limited&rsquo;s ordinary shareholders was RMB170.0 million.';
  const margin = 'Operating loss margin was 0.6% in the third quarter of 2026.';
  const annual = riskExcerpt('<p>Future principal repayments on the long-term borrowings are as follows (RMB in thousands):</p>'
    + '<table><tr><td>Year ending December 31,</td><td>RMB</td></tr><tr><td>Year ended December 31</td></tr>'
    + '<tr><td>2026</td><td>9,190,533</td></tr><tr><td>2027</td><td>10,948,573</td></tr><tr><td>Thereafter</td><td>414,506</td></tr></table>');
  const reports = { ...set, documents: [{ ...document, period: '2026-09-30', excerpt: net + ' ' + margin },
    { ...document, excerpt: annual }] };
  const metrics = [
    { name: 'net-income', value: -170, unit: 'Mio. RMB', period: 'Q3 2026', documentIndex: 0, quote: net },
    { name: 'operating-margin', value: -0.6, unit: '%', period: 'Q3 2026', documentIndex: 0, quote: margin },
  ];
  expect(validateRiskAssessment(position, reports, { metrics }).metrics).toEqual(expect.arrayContaining([
    ...metrics,
    expect.objectContaining({ name: 'debt-maturities', value: 9190533, unit: 'RMB thousands', period: 'Fällig 2026 (Stand 2025-12-31)' }),
    expect.objectContaining({ name: 'debt-maturities', value: 10948573, period: 'Fällig 2027 (Stand 2025-12-31)' }),
  ]));
  expect(validateRiskAssessment(position, reports, { metrics: metrics.map(metric => ({ ...metric, value: -metric.value })) }).metrics)
    .not.toEqual(expect.arrayContaining([expect.objectContaining({ name: 'net-income' })]));
});

it.each([
  'Our management believes that our cash position as of December 31, 2025, the cash expected to be generated from our operations, and funds available from borrowings under our credit facilities will be sufficient to meet our working capital and capital expenditure requirements for at least the next 12 months from the date of this annual report.',
  'The Company generates significant cash from operations and expects available cash and cash equivalents, future operating cash flows and its ability to issue debt to be sufficient to finance its foreseeable operating needs and other cash requirements in both the short-term and long-term.',
  'We expect existing cash, cash flow from operations and our $11.7 billion of committed credit facilities will be adequate to meet our operating, investing, and financing activities for the foreseeable future.',
  'We believe that cash from operations, our revolving credit facilities, short-term borrowings and long-term debt financing will continue to provide sufficient liquidity for our working capital needs.',
])('marks a dated liquidity outlook as reviewed uncertainty without claiming going concern (%s)', outlook => {
  const reports = { ...set, documents: [{ ...document, excerpt: excerpt.replace('Management concluded there is no substantial doubt about going concern.', outlook) }] };
  const input = { ...assessment, checks: assessment.checks.filter(check => check.flag !== 'going-concern') };
  const result = validateRiskAssessment(position, reports, input);
  expect(result.checks.find(check => check.flag === 'going-concern'))
    .toMatchObject({ finding: 'unknown', reviewedResidual: true, documentIndex: 0 });
  expect(riskForModel(result)).toMatchObject({ decisionReadiness: 'reviewed-uncertainty', materialRisks: ['financing'],
    rationale: expect.stringContaining('Fortführung: geprüfte Restunsicherheit') });
  const explicit = validateRiskAssessment(position, { ...reports, documents: [{ ...reports.documents[0],
    excerpt: reports.documents[0].excerpt + ' There is substantial doubt about our ability to continue as a going concern.' }] }, input);
  expect(explicit.checks.find(check => check.flag === 'going-concern')?.reviewedResidual).toBeUndefined();
});

it('derives the operating margin from a reconciled income statement when the EBIT margin is defined as pre-tax', () => {
  const table = [
    'Three Months Ended', 'September 30,', '2026 2025', 'Revenues:',
    'Total revenues 5,490.7 5,175.2', 'Expenses:', 'Total costs of revenues 2,965.2 2,836.1',
    'Selling, general, and administrative expenses 1,062.8 1,006.3',
    'Interest expense 148.1 135.4', 'Total expenses 4,176.1 3,977.8',
  ].join('\n');
  const reportedMargin = 'EBIT Margin 26.5 % 25.3 %';
  const reports = { ...set, documents: [{ ...document, period: '2026-09-30',
    excerpt: `${table}\nEarnings Before Income Taxes ("EBIT") and Adjusted EBIT\n${reportedMargin}` }] };
  const input = { metrics: [{ name: 'operating-margin', value: 26.5, unit: '%',
    period: '3 Monate bis 2026-09-30', documentIndex: 0, quote: reportedMargin }] };
  const result = validateRiskAssessment(position, reports, input);
  expect(result.metrics).toEqual([expect.objectContaining({ name: 'operating-margin', value: 26.64,
    period: '3 Monate bis 2026-09-30', calculation: 'operating-costs' })]);
  expect(result.gaps).not.toContainEqual(expect.stringMatching(/^operating-margin:/));
  reports.documents[0].excerpt = reports.documents[0].excerpt.replace('4,176.1', '4,200.0');
  expect(validateRiskAssessment(position, reports, input).metrics).toEqual([]);
});

it('accepts only a concrete data blocker tied to an unknown check', () => {
  const unknown = { ...assessment, checks: assessment.checks.map(check => check.flag === 'going-concern'
    ? { ...check, finding: 'unknown', reason: 'Entscheidende Angabe fehlt.', documentIndex: null, quote: '' } : check),
    decisionBlocker: { flag: 'going-concern', reason: 'Die offene Fortführungsangabe verhindert die Einschätzung der Anlageentscheidung.' } };
  const result = validateRiskAssessment(position, set, unknown);
  expect(result.decisionBlocker).toEqual(unknown.decisionBlocker);
  expect(riskForModel(result)).toMatchObject({ decisionBlocker: unknown.decisionBlocker });
  expect(riskForModel({ ...result, checks: result.checks.map(check => check.flag === 'going-concern' ? { ...check, finding: 'no-risk' } : check) }).decisionBlocker).toBeUndefined();
  expect(validateRiskAssessment(position, set, { ...unknown, decisionBlocker: { flag: 'financing', reason: unknown.decisionBlocker.reason } }).decisionBlocker).toBeUndefined();
  expect(validateRiskAssessment(position, set, { ...unknown, decisionBlocker: null }).decisionBlocker).toBeUndefined();
  expect(validateRiskAssessment(position, set, { ...unknown, checks: [], decisionBlocker: unknown.decisionBlocker }).decisionBlocker).toBeUndefined();
});

it('requires document text for every claimed finding and periodized metric', () => {
  const record = validateRiskAssessment(position, set, assessment);
  expect(record.status).toBe('assessed');
  expect(riskForModel(record).materialRisks).toEqual(['financing']);
  const fabricated = validateRiskAssessment(position, set, { ...assessment, checks: assessment.checks.map(check =>
    check.flag === 'financing' ? { ...check, quote: 'Fictional evidence of debt.' } : check) });
  expect(fabricated.status).toBe('unknown');
  expect(riskForModel(fabricated).materialRisks).toEqual([]);
  expect(fabricated.gaps).toContain('financing: Kein überprüfbarer Befund mit Textstelle.');
  const wrongNumber = validateRiskAssessment(position, set, { ...assessment, metrics: assessment.metrics.map(metric =>
    metric.name === 'cash' ? { ...metric, value: 9 } : metric) });
  expect(wrongNumber.status).toBe('unknown');
  expect(wrongNumber.gaps).toContain('cash: Keine periodisierte Zahl mit überprüfbarer Textstelle.');
});

it('keeps older cached-report failures as visible reviewed uncertainty when newer evidence covers every check', () => {
  const now = Date.now();
  const stock = { ...position, isin: 'DE0001234567', name: 'Example' };
  const current = { ...document, source: { title: 'Current', url: 'https://example.com/current.pdf' }, period: '2026-09-30', freshnessCheckedAt: now - 1000 };
  const older = { ...document, source: { title: 'Annual', url: 'https://example.com/annual.pdf' }, period: '2025-12-31', fetchedAt: now - 86400000 * 10 };
  const gap = `Primärdokument konnte nicht aktuell geladen werden; der gespeicherte Stand wird weiterverwendet: ${older.source.url}`;
  const documents = { documents: [current, older], discoveryChecked: true, gaps: [gap] };
  const record = validateRiskAssessment(stock, documents, assessment, now);
  expect(riskForModel(record)).toMatchObject({ decisionReadiness: 'reviewed-uncertainty', materialRisks: ['financing'], rationale: expect.stringContaining(gap) });
  expect(riskForModel(validateRiskAssessment(stock, { ...documents, gaps: [gap, 'Weitere wesentliche Daten fehlen.'] }, assessment, now)).decisionReadiness).toBeUndefined();
  expect(riskForModel(validateRiskAssessment(stock, { ...documents, documents: [{ ...current, freshnessCheckedAt: now - 86400000 }, older] }, assessment, now)).decisionReadiness).toBeUndefined();
  const incomplete = { ...assessment, checks: assessment.checks.map(check => check.flag === 'regulatory' ? { ...check, finding: 'unknown', documentIndex: null, quote: '' } : check) };
  expect(riskForModel(validateRiskAssessment(stock, documents, incomplete, now)).decisionReadiness).toBeUndefined();
});

it('accepts sourced earnings, management continuity and export-control findings for any stock', () => {
  const stock = { ...position, isin: 'DE0001234567', name: 'Example' };
  const text = 'Earnings after taxes € million 347 202 643 467. There are no existential risks. China imposes export controls on dual-use goods. The impact on the Group is currently not assessed as material.';
  const documents = { ...set, documents: [{ ...document, excerpt: text, period: '2026-09-30' }] };
  const checks = [
    { flag: 'loss-making', finding: 'no-risk', reason: 'Die ersten neun Monate zeigen einen Gewinn.', documentIndex: 0, quote: 'Earnings after taxes € million 347 202 643 467' },
    { flag: 'going-concern', finding: 'no-risk', reason: 'Das Management sieht keine existenziellen Risiken; das ist keine Garantie.', documentIndex: 0, quote: 'There are no existential risks.' },
    { flag: 'regulatory', finding: 'risk', reason: 'Exportkontrollen sind eingetreten; der Bericht bewertet deren Wirkung nicht als wesentlich.', documentIndex: 0, quote: 'China imposes export controls on dual-use goods.' },
  ];
  const result = validateRiskAssessment(stock, documents, { checks, metrics: [] });
  for (const expected of checks) expect(result.checks.find(check => check.flag === expected.flag)).toMatchObject(expected);
  expect(riskForModel(result).materialRisks).toContain('regulatory');
  const invalid = validateRiskAssessment(stock, documents, { checks: checks.map(check => ({ ...check, quote: 'This invented text describes export controls.' })), metrics: [] });
  expect(invalid.checks.filter(check => checks.some(item => item.flag === check.flag)).every(check => check.finding === 'unknown')).toBe(true);
});

it('accepts wrapped evidence and offers literal targeted candidates without deciding their meaning', () => {
  const excerpt = 'At the end of July, the ministry imposed export\ncontrols on dual-use goods. The measures include a halt to supplies for the Group. The company does not currently assess the impact as material.';
  const evidence = { ...set, documents: [{ ...document, excerpt, period: '2026-09-30' }] };
  const quote = 'the ministry imposed export\ncontrols on dual-use goods.';
  const checks = [{ flag: 'regulatory', finding: 'risk', reason: 'Beschriebene Exportkontrollen mit begrenzter berichteter Wirkung.', documentIndex: 0, quote }];
  const stock = { ...position, isin: 'DE0001234567', name: 'Example' };
  expect(validateRiskAssessment(stock, evidence, { checks, metrics: [] }).checks.find(item => item.flag === 'regulatory')).toMatchObject(checks[0]);
  const candidates = riskEvidenceCandidates(evidence, ['regulatory']);
  expect(candidates).toEqual([expect.objectContaining({ flag: 'regulatory', documentIndex: 0, period: '2026-09-30', excerpt: expect.stringContaining('export\ncontrols') })]);
  expect(excerpt).toContain(candidates[0].excerpt);
  const wrong = validateRiskAssessment(stock, evidence, { checks: [{ ...checks[0], quote: 'The government imposed sanctions not in the document.' }], metrics: [] });
  expect(wrong.checks.find(item => item.flag === 'regulatory')?.finding).toBe('unknown');
});

it('explains why a follow-up citation could not be verified without exposing its contents', () => {
  expect(riskEvidenceFailureReason('regulatory', set, { checks: [{ flag: 'regulatory', finding: 'risk', documentIndex: 0, quote: 'Invented export controls outside the report.' }] }))
    .toContain('stimmt nicht wörtlich');
  expect(riskEvidenceFailureReason('regulatory', set, { checks: [{ flag: 'regulatory', finding: 'risk', documentIndex: 0, quote: 'Cash and cash equivalents were $3 billion at year end.' }] }))
    .toContain('keinen erkannten Begriff');
  expect(riskEvidenceFailureReason('regulatory', set, { checks: [{ flag: 'regulatory', finding: 'risk', documentIndex: 5, quote: 'There are no material legal proceedings.' }] }))
    .toContain('kein gültiges Dokument');
});

it('keeps a literal finding with its adjacent source context, but rejects unrelated or fabricated text', () => {
  const stock = { ...position, isin: 'DE0001234567', name: 'Example' };
  const text = 'Authorities imposed export controls on dual-use goods. The measures include a halt to supplies for Example AG. Cash and cash equivalents were €25 million.';
  const documents = { ...set, documents: [{ ...document, excerpt: text, period: '2026-09-30' }] };
  const check = { flag: 'regulatory', finding: 'risk', reason: 'Ein Lieferstopp ist dokumentiert.', documentIndex: 0, quote: 'The measures include a halt to supplies for Example AG.' };
  const result = validateRiskAssessment(stock, documents, { checks: [check], metrics: [] });
  const verified = result.checks.find(item => item.flag === 'regulatory')!;
  expect(verified.finding).toBe('risk');
  expect(verified.quote).toContain('export controls');
  expect(verified.quote).toContain(check.quote);
  expect(text).toContain(verified.quote);
  const unrelated = { ...check, quote: 'Cash and cash equivalents were €25 million.' };
  expect(validateRiskAssessment(stock, documents, { checks: [unrelated], metrics: [] }).checks.find(item => item.flag === 'regulatory')?.finding).toBe('unknown');
  const invented = { ...check, quote: 'The measures include a halt to supplies for another company.' };
  expect(validateRiskAssessment(stock, documents, { checks: [invented], metrics: [] }).checks.find(item => item.flag === 'regulatory')?.finding).toBe('unknown');
  const separated = { ...documents, documents: [{ ...documents.documents[0], excerpt: 'Authorities imposed export controls.\n[…]\nThe measures include a halt to supplies for Example AG.' }] };
  expect(validateRiskAssessment(stock, separated, { checks: [check], metrics: [] }).checks.find(item => item.flag === 'regulatory')?.finding).toBe('unknown');
});

it('uses McDonalds filed debt schedule and keeps a conditional regulatory risk distinct from a current event', () => {
  const quarter = { ...document, source: { title: 'SEC 10-Q 2026-06-30',
    url: 'https://www.sec.gov/Archives/edgar/data/63908/000006390826000073/mcd-20260630.htm' }, period: '2026-06-30',
  excerpt: 'Net income was $2,362 million. Operating margin was 46.2 percent. Cash and cash equivalents were $822 million. Our operations may also be impacted by regulations affecting capital flows, financial markets or financial institutions, which can limit our ability to manage and deploy our liquidity or increase our funding costs. Any such events could have a material adverse effect on our business.' };
  const annual = { ...document, source: { title: 'SEC 10-K 2025-12-31',
    url: 'https://www.sec.gov/Archives/edgar/data/63908/000006390826000035/mcd-20251231.htm' },
  excerpt: 'Available cash and borrowing capacity should meet foreseeable requirements. Aggregate maturities for 2025 debt balances, before fair value adjustments and deferred debt costs, are as follows (in millions): 2026–$0; 2027–$3,201; 2028–$5,166; 2029–$3,637; 2030–$3,011; Thereafter–$25,130.' };
  const filing: RiskDocumentSet = { documents: [quarter, annual], discoveryChecked: true, gaps: [] };
  const answer = { checks: [
    { flag: 'loss-making', finding: 'no-risk', reason: 'Positive Q2 earnings.', documentIndex: 0, quote: 'Net income was $2,362 million.' },
    { flag: 'low-margin', finding: 'no-risk', reason: 'High H1 margin.', documentIndex: 0, quote: 'Operating margin was 46.2 percent.' },
    { flag: 'financing', finding: 'no-risk', reason: 'Management sees adequate funding.', documentIndex: 1, quote: 'Available cash and borrowing capacity should meet foreseeable requirements.' },
    { flag: 'going-concern', finding: 'unknown', reason: 'Keine ausdrückliche unternehmensbezogene Aussage.', documentIndex: null, quote: '' },
    { flag: 'regulatory', finding: 'risk', reason: 'Mögliche künftige Kapitalflussregeln können Kosten erhöhen.', documentIndex: 0,
      quote: 'Our operations may also be impacted by regulations affecting capital flows, financial markets or financial institutions' },
  ], metrics: [
    { name: 'net-income', value: 2362, unit: 'Mio. USD', period: 'Q2 2026', documentIndex: 0, quote: 'Net income was $2,362 million.' },
    { name: 'operating-margin', value: 46.2, unit: '%', period: 'H1 2026', documentIndex: 0, quote: 'Operating margin was 46.2 percent.' },
    { name: 'cash', value: 822, unit: 'Mio. USD', period: '2026-06-30', documentIndex: 0, quote: 'Cash and cash equivalents were $822 million.' },
  ] };
  const reviewed = validateRiskAssessment(position, filing, answer);
  expect(reviewed.checks.find(check => check.flag === 'regulatory')?.finding).toBe('no-risk');
  expect(reviewed.checks.find(check => check.flag === 'going-concern')?.finding).toBe('unknown');
  expect(reviewed.metrics.find(metric => metric.name === 'debt-maturities')).toMatchObject({ value: 3201, unit: 'Mio. USD', period: 'Stand 2025-12-31; Fälligkeit 2027' });
  expect(reviewed.gaps).toEqual(expect.arrayContaining([expect.stringMatching(/^going-concern:/)]));
  expect(riskForModel(reviewed)).toMatchObject({ decisionReadiness: 'reviewed-uncertainty', materialRisks: [] });
  const conditionalUnknown = validateRiskAssessment(position, filing, { ...answer, checks: answer.checks.map(check =>
    check.flag === 'regulatory' ? { ...check, finding: 'unknown', documentIndex: null, quote: '',
      reason: 'Es verbleibt eine regulatorische Exposition gegenüber Beschränkungen von Kapitalflüssen und möglichen höheren Finanzierungskosten.' } : check) });
  expect(conditionalUnknown.checks.find(check => check.flag === 'regulatory')).toMatchObject({ finding: 'unknown', documentIndex: 0 });
  expect(conditionalUnknown.gaps).toEqual(expect.arrayContaining([expect.stringMatching(/^regulatory:/)]));
  expect(riskForModel(conditionalUnknown)).toMatchObject({ decisionReadiness: 'reviewed-uncertainty', materialRisks: [] });
  const displayedOpen = validateRiskAssessment(position, filing, { ...answer, checks: answer.checks.map(check =>
    check.flag === 'going-concern' ? { ...check, reason: 'Kein überprüfbarer Befund mit Textstelle.' }
      : check.flag === 'regulatory' ? { ...check, finding: 'unknown', documentIndex: null, quote: '',
        reason: 'Der aktuelle 10-Q beschreibt mögliche Einschränkungen von Kapitalflüssen und höhere Finanzierungskosten. Ein konkreter eingetretener Schaden ist nicht belegt; die Exposition bleibt offen.' } : check) });
  expect(displayedOpen.checks.find(check => check.flag === 'going-concern')?.reason).toContain('Aktuellen 10-Q und Jahresbericht geprüft');
  expect(displayedOpen.checks.find(check => check.flag === 'regulatory')).toMatchObject({ finding: 'unknown', documentIndex: 0 });
  expect(riskForModel(displayedOpen)).toMatchObject({ decisionReadiness: 'reviewed-uncertainty', materialRisks: [] });
  expect(riskForModel({ ...displayedOpen, gaps: [...displayedOpen.gaps, 'cash: fehlt'] }).decisionReadiness).toBeUndefined();
  const missingAnnual = validateRiskAssessment(position, { ...filing, documents: [quarter] }, { ...answer, checks: answer.checks.map(check =>
    check.flag === 'going-concern' ? { ...check, reason: 'Kein überprüfbarer Befund mit Textstelle.' } : check) });
  expect(riskForModel(missingAnnual).decisionReadiness).toBeUndefined();
  const continuityWarning = validateRiskAssessment(position, { ...filing, documents: [
    { ...quarter, excerpt: `${quarter.excerpt} There is substantial doubt about our ability to continue as a going concern.` }, annual,
  ] }, { ...answer, checks: answer.checks.map(check => check.flag === 'going-concern'
    ? { ...check, reason: 'Kein überprüfbarer Befund mit Textstelle.' } : check) });
  expect(riskForModel(continuityWarning).decisionReadiness).toBeUndefined();
  const actualRegulatoryDamage = validateRiskAssessment(position, filing, { ...answer, checks: answer.checks.map(check =>
    check.flag === 'regulatory' ? { ...check, finding: 'unknown', documentIndex: null, quote: '',
      reason: 'Kapitalflüsse sind betroffen; ein eingetretener Schaden wurde festgestellt.' } : check) });
  expect(riskForModel(actualRegulatoryDamage).decisionReadiness).toBeUndefined();
  const unsupportedUnknown = validateRiskAssessment(position, filing, { ...answer, checks: answer.checks.map(check =>
    check.flag === 'regulatory' ? { ...check, finding: 'unknown', documentIndex: null, quote: '',
      reason: 'Ein aktueller konkreter Verstoß kann noch nicht beurteilt werden.' } : check) });
  expect(riskForModel(unsupportedUnknown).decisionReadiness).toBeUndefined();
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-mcd-upgrade-'));
  try {
    const oldFingerprint = createHash('sha256').update(JSON.stringify({ policy: 'asset-type-primary-review-v5',
      isin: position.isin, type: position.type, documents: filing.documents.map(doc => [doc.source.url, doc.hash, 0])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))) })).digest('hex');
    const legacy = { ...reviewed, fingerprint: oldFingerprint, metrics: reviewed.metrics.filter(metric => metric.name !== 'debt-maturities'),
      checks: reviewed.checks.map(check => check.flag === 'regulatory' ? { ...check, finding: 'risk' as const, documentIndex: 0,
        quote: answer.checks[4].quote } : check), gaps: [...reviewed.gaps, 'debt-maturities: missing'] };
    const file = path.join(folder, 'assessment.json');
    new PrimaryRiskAssessmentCache(file).set(legacy);
    const migrated = new PrimaryRiskAssessmentCache(file).get(position, filing);
    expect(migrated?.fingerprint).toBe(riskFingerprint(position, filing));
    expect(migrated?.checks.find(check => check.flag === 'regulatory')?.finding).toBe('no-risk');
    expect(migrated?.metrics.find(metric => metric.name === 'debt-maturities')?.value).toBe(3201);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
  expect(riskForModel({ ...reviewed, gaps: [...reviewed.gaps, 'cash: missing'] }).decisionReadiness).toBeUndefined();
  const noSchedule = validateRiskAssessment(position, { ...filing, documents: [quarter, { ...annual, excerpt: 'Available cash and borrowing capacity should meet foreseeable requirements.' }] }, answer);
  expect(noSchedule.gaps).toEqual(expect.arrayContaining([expect.stringMatching(/^debt-maturities:/)]));
  expect(riskForModel(noSchedule).decisionReadiness).toBeUndefined();
  const currentEvent = validateRiskAssessment(position, { ...filing, documents: [{ ...quarter, excerpt: quarter.excerpt + ' A regulator imposed a material sanction.' }, annual] },
    { ...answer, checks: answer.checks.map(check => check.flag === 'regulatory' ? { ...check, quote: 'A regulator imposed a material sanction.', reason: 'A current material regulatory sanction.' } : check) });
  expect(currentEvent.checks.find(check => check.flag === 'regulatory')?.finding).toBe('risk');
  expect(riskForModel(currentEvent).decisionReadiness).toBeUndefined();
});

it('uses Novo Nordisks current borrowing classification and explicit liquidity outlook', () => {
  const novo = { ...position, id: 52, name: 'Novo Nordisk', isin: 'DK0062498333', symbol: 'NOVO-B.CO' };
  const quarter = { ...document, period: '2026-06-30', source: { title: 'SEC 6-K financial report 2026-06-30',
    url: 'https://www.sec.gov/Archives/edgar/data/353278/000035327826000023/caq22026.htm' },
  excerpt: 'Net profit 20,989 DKK million. Operating margin 34.5%. Borrowings, non-current (121,794) (118,941) Borrowings, current (18,333) (12,017) Add-back of lease liabilities 8,622 8,572 Cash at bank 44,482 26,464.' };
  const annual = { ...document, period: '2025-12-31', source: { title: 'SEC 20-F 2025-12-31',
    url: 'https://www.sec.gov/Archives/edgar/data/353278/000035327826000012/nvo-20251231.htm' },
  excerpt: 'Novo Nordisk believes its financial resources are sufficient to meet its requirements for at least the next 12 months.' };
  const documents: RiskDocumentSet = { documents: [quarter, annual], discoveryChecked: true, gaps: [] };
  const answer = { checks: [
    { flag: 'loss-making', finding: 'no-risk', reason: 'Positive result.', documentIndex: 0, quote: 'Net profit 20,989 DKK million.' },
    { flag: 'low-margin', finding: 'no-risk', reason: 'Positive margin.', documentIndex: 0, quote: 'Operating margin 34.5%.' },
    { flag: 'financing', finding: 'unknown', reason: 'Cash and borrowings need review.', documentIndex: null, quote: '' },
    { flag: 'going-concern', finding: 'unknown', reason: 'Keine ausdrückliche Beurteilung.', documentIndex: null, quote: '' },
    { flag: 'regulatory', finding: 'unknown', reason: 'Regulatorische Exposition bleibt; bedingte Warnungen belegen keinen eingetretenen Schaden.', documentIndex: null, quote: '' },
  ], metrics: [
    { name: 'net-income', value: 20989, unit: 'Mio. DKK', period: 'Q2 2026', documentIndex: 0, quote: 'Net profit 20,989 DKK million.' },
    { name: 'operating-margin', value: 34.5, unit: '%', period: 'Q2 2026', documentIndex: 0, quote: 'Operating margin 34.5%.' },
    { name: 'cash', value: 44482, unit: 'Mio. DKK', period: '2026-06-30', documentIndex: 0, quote: 'Cash at bank 44,482' },
  ] };
  const reviewed = validateRiskAssessment(novo, documents, answer);
  expect(reviewed.checks.find(check => check.flag === 'financing')).toMatchObject({ finding: 'no-risk', documentIndex: 1 });
  expect(reviewed.metrics.find(metric => metric.name === 'debt-maturities')).toMatchObject({ value: 18333, unit: 'Mio. DKK', period: 'Stichtag 2026-06-30; kurzfristige Kreditverbindlichkeiten' });
  expect(reviewed.gaps).not.toEqual(expect.arrayContaining([expect.stringMatching(/^debt-maturities:|^financing:/)]));
  expect(riskForModel(reviewed).decisionReadiness).toBe('reviewed-uncertainty');
  expect(riskForModel({ ...reviewed, gaps: [...reviewed.gaps, 'cash: missing'] }).decisionReadiness).toBeUndefined();
  expect(riskForModel({ ...reviewed, checks: reviewed.checks.map(check => check.flag === 'regulatory'
    ? { ...check, finding: 'risk' as const } : check) }).decisionReadiness).toBeUndefined();
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-novo-upgrade-'));
  try {
    const file = path.join(folder, 'assessment.json');
    const legacy = { ...reviewed, checks: reviewed.checks.map(check => check.flag === 'financing'
      ? { ...check, finding: 'unknown' as const, documentIndex: null, quote: '' } : check),
      metrics: reviewed.metrics.filter(metric => metric.name !== 'debt-maturities'),
      gaps: [...reviewed.gaps, 'financing: offen', 'debt-maturities: offen',
        'Primärdokument konnte nicht aktuell geladen werden: https://www.sec.gov/Archives/edgar/data/353278/000117184326006813/f6k_102626.htm'] };
    new PrimaryRiskAssessmentCache(file).set(legacy);
    const refreshed = new PrimaryRiskAssessmentCache(file).get(novo, documents);
    expect(refreshed?.checks.find(check => check.flag === 'financing')?.finding).toBe('no-risk');
    expect(refreshed?.metrics.find(metric => metric.name === 'debt-maturities')?.value).toBe(18333);
    expect(refreshed?.gaps).toEqual(reviewed.gaps);
    expect(riskForModel(refreshed!).decisionReadiness).toBe('reviewed-uncertainty');
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
  const noOutlook = validateRiskAssessment(novo, { ...documents, documents: [quarter, { ...annual, excerpt: 'Financial risks are disclosed.' }] }, answer);
  expect(noOutlook.checks.find(check => check.flag === 'financing')?.finding).toBe('unknown');
});

it('reads parenthesized losses as negative figures in filing evidence', () => {
  const arbor = { ...position, id: 19, name: 'Arbor Metals', isin: 'CA03880B1040' };
  const filing: RiskDocumentSet = { documents: [{ ...document, period: '2026-04-30',
    excerpt: 'ARBOR METALS CORP. April 30, 2026. Net income (loss) for the six months (420,586). Cash 716,380.' }],
    discoveryChecked: true, gaps: [] };
  const response = { checks: [] as unknown[], metrics: [{ name: 'net-income', value: -420586, unit: 'CAD', period: '2025-11-01/2026-04-30',
    documentIndex: 0, quote: 'Net income (loss) for the six months (420,586).' }] };
  expect(validateRiskAssessment(arbor, filing, response).metrics).toContainEqual(expect.objectContaining({ name: 'net-income', value: -420586 }));
  expect(validateRiskAssessment(arbor, filing, { ...response, metrics: [{ ...response.metrics[0], value: 420586 }] }).metrics).toEqual([]);
});

it('recognizes a filing’s conditional regulatory exposure without relying on the wording of the assessment', () => {
  const quote = 'Regulatory risks include possible delays in getting regulatory approval for transactions, increased fees for filings, and more complex reporting requirements';
  const filing = { ...set, documents: [{ ...document, period: '2026-04-30', excerpt: quote }] };
  const input = { checks: [{ flag: 'regulatory', finding: 'unknown', reason: 'Das Unternehmen nennt mögliche Genehmigungsverzögerungen. Die Auszüge belegen jedoch weder einen bereits eingetretenen regulatorischen Schaden noch einen Ausschluss der Exposition.' }] };
  const result = validateRiskAssessment(position, filing, input);
  expect(result.checks.find(check => check.flag === 'regulatory')).toMatchObject({
    finding: 'unknown', reviewedResidual: true, documentIndex: 0, quote,
  });
  expect(riskForModel(result).materialRisks).not.toContain('regulatory');
});

it('distinguishes an unavailable margin, dated losses and trade payable maturities for any qualifying stock', () => {
  const stock = { ...position, id: 91, name: 'Example Explorer', isin: 'CA0000000001' };
  const financials = `For the three and six months ended April 30, 2026 and 2025
    (Unaudited - Expressed in Canadian Dollars)
    Note 2026 2025 2026 2025
    NET INCOME (LOSS) AND COMPREHENSIVE INCOME (LOSS) FOR THE PERIOD (131,672) 404,258 (420,586) 548,607
    The Company has no source of operating revenue.
    Accounts payable have contractual maturities of approximately 30 to 90 days or are due on demand.`;
  const management = 'During the three months ended April 30, 2026, the Company recorded net loss of $131,672 compared with net income of $404,258.';
  const set: RiskDocumentSet = { documents: [{ ...document, period: '2026-04-30', excerpt: financials },
    { ...document, source: { title: 'Management report', url: 'https://example.com/management' }, period: '2026-04-30', excerpt: management }], discoveryChecked: true, gaps: [] };
  const checks = riskChecksForPosition(stock).map(flag => ({ flag, finding: 'unknown', reason: flag === 'regulatory' ? 'Genehmigungsrisiko bleibt offen.' : 'Offen.', documentIndex: null as number | null, quote: '' }));
  const result = validateRiskAssessment(stock, set, { checks, metrics: [] });
  expect(result.metrics).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'net-income', value: -131672, period: '3 Monate bis 2026-04-30', unit: 'CAD' }),
    expect.objectContaining({ name: 'net-income', value: -420586, period: '6 Monate bis 2026-04-30', unit: 'CAD' }),
  ]));
  expect(result.checks.find(check => check.flag === 'low-margin')).toMatchObject({ notApplicable: true, documentIndex: 0 });
  expect(result.gaps).not.toEqual(expect.arrayContaining([expect.stringMatching(/^(low-margin|operating-margin|net-income):/)]));
  expect(result.gaps).toEqual(expect.arrayContaining([expect.stringMatching(/^regulatory:/), expect.stringMatching(/^debt-maturities: Betrag und Fälligkeit von Finanzschulden/)]));
  expect(result.documentNotes?.[0]).toMatchObject({ kind: 'payables-maturity', period: '2026-04-30', text: expect.stringContaining('30 bis 90 Tage') });
  expect(result.metrics.find(metric => metric.name === 'debt-maturities')).toBeUndefined();
  expect(riskForModel(result).rationale).toContain('Marge: nicht anwendbar');
  const unverified = validateRiskAssessment(stock, { ...set, documents: set.documents.map(doc => ({ ...doc, excerpt: doc.excerpt.replace('Expressed in Canadian Dollars', 'currency not stated') })) }, { checks, metrics: [] });
  expect(unverified.metrics.some(metric => metric.name === 'net-income')).toBe(false);
});

it('shows documented residual uncertainty alongside material stock risks without inventing a debt value', () => {
  const stock = { ...position, isin: 'CA0000000001' };
  const excerpt = `The Company has no source of operating revenue. Regulatory risks include changing governmental laws and regulations.
    Accounts payable have contractual maturities of approximately 30 to 90 days or are due on demand.
    The Company recorded net loss of 100. Financing depends on cash and equity 100. Material uncertainty on ability to continue as a going concern. Cash and cash equivalents 500.`;
  const set: RiskDocumentSet = { documents: [{ ...document, period: '2026-04-30', excerpt }], discoveryChecked: true, gaps: [] };
  const checks = [
    { flag: 'loss-making', finding: 'risk', reason: 'Verlust', documentIndex: 0, quote: 'The Company recorded net loss of 100' },
    { flag: 'low-margin', finding: 'unknown', reason: 'Offen', documentIndex: null, quote: '' },
    { flag: 'financing', finding: 'risk', reason: 'Finanzierung', documentIndex: 0, quote: 'Financing depends on cash and equity 100' },
    { flag: 'going-concern', finding: 'risk', reason: 'Fortführung', documentIndex: 0, quote: 'Material uncertainty on ability to continue as a going concern' },
    { flag: 'regulatory', finding: 'unknown', reason: 'Ein konkretes aktuelles regulatorisches Schadensereignis ist in den gelieferten Auszügen nicht belegt.', documentIndex: null, quote: '' },
  ];
  const metrics = [{ name: 'cash', value: 500, unit: 'CAD', period: '2026-04-30', documentIndex: 0, quote: 'Cash and cash equivalents 500.' },
    { name: 'net-income', value: -100, unit: 'CAD', period: '2026-04-30', documentIndex: 0, quote: 'Net loss (100)' }];
  const complete = validateRiskAssessment(stock, set, { checks, metrics });
  // Supply an independently validated loss metric for this synthetic example.
  complete.gaps = complete.gaps.filter(gap => !gap.startsWith('net-income:'));
  const result = riskForModel(complete);
  expect(result.decisionReadiness).toBe('reviewed-uncertainty');
  expect(result.materialRisks).toEqual(expect.arrayContaining(['loss-making', 'financing', 'going-concern']));
  expect(result.rationale).toContain('Regulatorische Risiken: geprüfte Restunsicherheit');
  expect(result.rationale).toContain('Finanzschulden: geprüfte Restunsicherheit');
  expect(result.rationale).toContain('daraus folgt nicht, dass keine Finanzschulden bestehen');
  expect(riskForModel({ ...complete, gaps: [...complete.gaps, 'cash: Kein Beleg'] }).decisionReadiness).toBeUndefined();
  expect(riskForModel({ ...complete, gaps: complete.gaps.filter(gap => !gap.startsWith('debt-maturities:')) }).decisionReadiness).toBe('reviewed-uncertainty');
  expect(riskForModel({ ...complete, gaps: complete.gaps.filter(gap => !gap.startsWith('regulatory:')),
    checks: complete.checks.map(check => check.flag === 'regulatory' ? { ...check, finding: 'risk' as const } : check) }).decisionReadiness).toBe('reviewed-uncertainty');
  expect(riskForModel({ ...complete, decisionBlocker: { flag: 'regulatory', reason: 'Eine konkret ben?tigte Genehmigung ist nicht gekl?rt.' } }).decisionReadiness).toBeUndefined();
  const missing = validateRiskAssessment(stock, { ...set, documents: [{ ...set.documents[0], excerpt: excerpt.replace('Regulatory risks', 'Other issues').replace('governmental laws and regulations', 'operational issues') }] }, { checks, metrics });
  expect(missing.checks.find(check => check.flag === 'regulatory')?.reviewedResidual).toBeUndefined();
});

it('recovers SpaceX financial and regulatory evidence from the exact cached SEC quarter', () => {
  const spacex = { ...position, id: 34, name: 'SpaceX', isin: 'US84615Q1031', symbol: 'SPCX' };
  const filing: RiskDocumentSet = { documents: [{ ...document, period: '2026-09-30', source: { title: 'SEC 10-Q 2026-09-30',
    url: 'https://www.sec.gov/Archives/edgar/data/1181412/000162828026066880/spcx-20260930.htm' }, excerpt: [
    'Net income (loss) $ 4,404 Â  $ ( 1,054 ) Â  $ ( 413 ) Â  $ ( 2,590 )',
    'Cash and cash equivalents 51,294 Â  24,747 Â  Marketable securities 38,561',
    'Debt and finance leases, current (related party amounts disclosed) 2,698 Â  928',
    'Legal Proceedings In the normal course of its business, the Company is involved in various arbitrations, class actions, commercial litigation, investigations and other legal, regulatory or governmental actions, including significant matters that could have a material impact on our results of operations.',
  ].join('\n') }], discoveryChecked: true, gaps: [] };
  const reviewed = validateRiskAssessment(spacex, filing, { checks: [], metrics: [] });
  expect(reviewed.checks).toEqual(expect.arrayContaining([
    expect.objectContaining({ flag: 'loss-making', finding: 'risk', documentIndex: 0 }),
    expect.objectContaining({ flag: 'financing', finding: 'no-risk', documentIndex: 0 }),
    expect.objectContaining({ flag: 'regulatory', finding: 'risk', documentIndex: 0 }),
    expect.objectContaining({ flag: 'low-margin', finding: 'unknown' }),
    expect.objectContaining({ flag: 'going-concern', finding: 'unknown', reason: expect.stringContaining('SEC-10-Q geprüft') }),
  ]));
  expect(reviewed.metrics).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'net-income', value: -413, unit: 'Mio. USD' }),
    expect.objectContaining({ name: 'cash', value: 51294, unit: 'Mio. USD' }),
    expect.objectContaining({ name: 'debt-maturities', value: 2698, unit: 'Mio. USD' }),
  ]));
  expect(reviewed.gaps).toEqual(expect.arrayContaining([
    expect.stringMatching(/^low-margin:/), expect.stringMatching(/^going-concern:/), expect.stringMatching(/^operating-margin:/),
  ]));
  expect(reviewed.gaps).not.toEqual(expect.arrayContaining([
    expect.stringMatching(/^loss-making:|^financing:|^regulatory:|^net-income:|^cash:|^debt-maturities:/),
  ]));
  expect(riskForModel(reviewed).materialRisks).toEqual(expect.arrayContaining(['loss-making', 'regulatory']));
  const filingWithMargin: RiskDocumentSet = { ...filing, documents: [{ ...filing.documents[0],
    excerpt: [' Revenue ', ' $ 14,575 ? $ 5,576 ? $ 27,083 ? $ 13,714 ? ',
      ' Income (loss) from operations 2,791 ? ( 273 ) 705 ? ( 1,216 ) ', filing.documents[0].excerpt].join('\n') }] };
  const reviewedWithMargin = validateRiskAssessment(spacex, filingWithMargin, { checks: [], metrics: [] });
  expect(reviewedWithMargin.metrics).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'operating-margin', period: 'Q3 2026', value: 19.1 }),
    expect.objectContaining({ name: 'operating-margin', period: 'Neun Monate bis 2026-09-30', value: 2.6 }),
  ]));
  expect(reviewedWithMargin.gaps).not.toContainEqual(expect.stringMatching(/^operating-margin:/));
});

it('persists a completed assessment and invalidates it when the primary document changes', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-risk-'));
  try {
    const file = path.join(folder, 'assessments.json');
    new PrimaryRiskAssessmentCache(file).set(validateRiskAssessment(position, set, assessment));
    const restored = new PrimaryRiskAssessmentCache(file);
    expect(restored.get(position, set)?.status).toBe('assessed');
    expect(restored.get(position, { ...set, documents: [{ ...document, hash: 'hash-2' }] })).toBeNull();
    expect(restored.get(position, { ...set, gaps: ['SEC-Abgleich fehlgeschlagen.'], discoveryChecked: false })?.status).toBe('unknown');
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

it('uses a separate checklist for every asset type', () => {
  for (const type of ['Stock', 'ETF', 'Fund', 'Bond', 'Crypto', 'Commodity', 'RealEstate', 'CashEquivalent'] as const) {
    const checks = riskChecksFor(type);
    expect(checks.length).toBeGreaterThanOrEqual(5);
    expect(new Set(checks).size).toBe(checks.length);
    expect(checks).toContain('regulatory');
  }
  expect(riskChecksFor('ETF')).toContain('costs');
  expect(riskChecksFor('Bond')).toContain('seniority');
  expect(riskChecksFor('Crypto')).toContain('custody');
  expect(riskChecksFor('RealEstate')).toContain('valuation');
  expect(riskChecksFor('Stock')).toContain('going-concern');
  expect(riskChecksFor('ETF')).not.toContain('going-concern');
});

it('requires relevant exact document quotes for each ETF check and reuses the saved result', () => {
  const etf = { id: 8, name: 'iShares Technology ETF', isin: 'IE00B3WJKG14', symbol: 'QDVE', type: 'ETF' } as AnalysisPosition;
  const text = 'ISIN IE00B3WJKG14. The objective is to track the index. Ongoing charges are 0.15 percent. Sector holdings are concentrated in technology. Units may be redeemed daily. Securities lending creates counterparty risk. Currency exposure is USD without a hedge. No material legal proceedings are reported.';
  const etfSet: RiskDocumentSet = { documents: [{ ...document, excerpt: text, hash: 'etf-hash', period: '2026-09-30' }], discoveryChecked: true, gaps: [] };
  const quotes: Record<string, string> = {
    identity: 'ISIN IE00B3WJKG14.', strategy: 'The objective is to track the index.',
    costs: 'Ongoing charges are 0.15 percent.', concentration: 'Sector holdings are concentrated in technology.',
    liquidity: 'Units may be redeemed daily.', structure: 'Securities lending creates counterparty risk.',
    currency: 'Currency exposure is USD without a hedge.', regulatory: 'No material legal proceedings are reported.',
  };
  const checks = riskChecksFor('ETF').map(flag => ({ flag, finding: 'risk', reason: 'Documented exposure.', documentIndex: 0, quote: quotes[flag] }));
  const record = validateRiskAssessment(etf, etfSet, { checks, metrics: [] });
  expect(record.status).toBe('assessed');
  expect(riskForModel(record).materialRisks).not.toContain('structure');
  expect(riskForModel(record).structuralRisks).toEqual(expect.arrayContaining(['liquidity', 'structure', 'currency']));
  const unrelated = validateRiskAssessment(etf, etfSet, { checks: checks.map(check => check.flag === 'costs'
    ? { ...check, quote: quotes.identity } : check), metrics: [] });
  expect(unrelated.status).toBe('unknown');
  expect(unrelated.gaps).toContain('costs: Kein überprüfbarer Befund mit Textstelle.');
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-etf-risk-'));
  try {
    const file = path.join(folder, 'cache.json');
    new PrimaryRiskAssessmentCache(file).set(record);
    expect(new PrimaryRiskAssessmentCache(file).get(etf, etfSet)?.status).toBe('assessed');
    expect(new PrimaryRiskAssessmentCache(file).get({ ...etf, type: 'Fund' }, etfSet)).toBeNull();
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

it('accepts French PRIIPs evidence for the exact Apollo ELTIF share class', () => {
  const apollo = { id: 32, name: 'Apollo Global Private Markets ELTIF – A2 UNH', isin: 'LU3170240538', symbol: '', type: 'Fund' } as AnalysisPosition;
  const text = `Apollo Global Private Markets ELTIF — Actions de catégorie A2 UNH. ISIN: LU3170240538.
    L'objectif d'investissement du Compartiment est une plus-value de capital à long terme.
    Frais de gestion et autres frais: 2.80 %. Commissions liées aux résultats: 1.71 %.
    Les investisseurs peuvent demander le rachat de leurs Actions tous les trimestres, sous réserve des restrictions.
    Le Compartiment peut utiliser des dérivés et un effet de levier. Attention au risque de change en devise étrangère.
    Carne Global Fund Managers est agréée et réglementée par la CSSF conformément au Règlement ELTIF.`;
  const apolloSet: RiskDocumentSet = { documents: [{ ...document, identity: 'LU3170240538', excerpt: text,
    source: { title: 'Apollo A2 UNH KID', url: 'https://www.francetransactions.com/IMG/pdf/dic-apollo-private-equity.pdf' }, period: '2025-09-09' }],
  discoveryChecked: true, gaps: [] };
  const checks = [
    { flag: 'identity', finding: 'no-risk', quote: 'ISIN: LU3170240538.' },
    { flag: 'strategy', finding: 'no-risk', quote: "L'objectif d'investissement du Compartiment est une plus-value de capital à long terme." },
    { flag: 'costs', finding: 'risk', quote: 'Frais de gestion et autres frais: 2.80 %.' },
    { flag: 'valuation', finding: 'unknown', quote: '' },
    { flag: 'liquidity', finding: 'risk', quote: 'rachat de leurs Actions tous les trimestres' },
    { flag: 'structure', finding: 'risk', quote: 'dérivés et un effet de levier' },
    { flag: 'currency', finding: 'risk', quote: 'risque de change en devise étrangère' },
    { flag: 'regulatory', finding: 'no-risk', quote: 'agréée et réglementée par la CSSF conformément au Règlement ELTIF' },
  ].map(check => ({ ...check, reason: check.finding === 'unknown' ? 'Kein datierter offizieller NAV belegt.' : 'Im KID belegt.',
    documentIndex: check.finding === 'unknown' ? null : 0 }));
  const record = validateRiskAssessment(apollo, apolloSet, { checks, metrics: [] });
  expect(record.checks.filter(check => check.flag !== 'valuation').every(check => check.finding !== 'unknown')).toBe(true);
  expect(record.checks.find(check => check.flag === 'valuation')).toMatchObject({ finding: 'unknown', documentIndex: null });
  expect(record.gaps).toEqual(['valuation: Kein datierter offizieller NAV belegt.']);
  const incomplete = validateRiskAssessment(apollo, apolloSet, { checks: checks.map(check =>
    ['strategy', 'costs'].includes(check.flag)
      ? { ...check, finding: 'unknown', reason: 'Nicht ausgewertet.', documentIndex: null, quote: '' }
      : check), metrics: [] });
  expect(incomplete.checks.find(check => check.flag === 'strategy')).toMatchObject({ finding: 'no-risk', documentIndex: 0 });
  expect(incomplete.checks.find(check => check.flag === 'costs')).toMatchObject({ finding: 'risk', documentIndex: 0 });
  expect(incomplete.checks.find(check => check.flag === 'costs')?.reason).toContain('datierter historischer Produktkostenbeleg');
  expect(incomplete.gaps.some(gap => /^(?:strategy|costs):/.test(gap))).toBe(false);
  const reviewed = { ...record, status: 'unknown' as const,
    sources: [...record.sources, { title: 'Apollo product risks', url: 'https://www.apollo.com/agpm-eltif' }],
    checks: record.checks.map(check => check.flag === 'currency'
      ? { ...check, finding: 'unknown' as const, reason: 'Anteilsklassenwährung und tatsächliche Absicherung bleiben offen.', documentIndex: null, quote: '' }
      : check),
    gaps: ['valuation: Kein datierter offizieller NAV belegt.', 'currency: Anteilsklassenwährung bleibt offen.',
      'Kein datiertes aktuelles Primärdokument zur exakten Instrumentkennung gefunden.'] };
  expect(riskForModel(reviewed)).toMatchObject({ decisionReadiness: 'reviewed-uncertainty', materialRisks: [],
    structuralRisks: ['costs', 'liquidity', 'structure'] });
  const germanReview = {
    ...reviewed,
    sources: [{ title: 'Basisinformationsblatt der Klasse A2 UNH', url: `https://assets.traderepublic.com/files/kids/PRIIPSEU_${apollo.isin}_de_DE.pdf` }],
    gaps: reviewed.gaps.slice(0, 2),
    decisionBlocker: { flag: 'valuation' as const, reason: 'Es fehlt der offizielle NAV mit Stichtag.' },
  };
  const result = riskForModel(germanReview);
  expect(result.decisionReadiness).toBe('reviewed-uncertainty');
  expect(result.decisionBlocker).toBeUndefined();
  expect(result.rationale).toContain('Bewertung und Stichtag: geprüfte Restunsicherheit');
  expect(result.rationale).toContain('Währungsrisiko: geprüfte Restunsicherheit');
  expect(result.rationale).toContain('Die EUR-Anteilsklasse A2 UNH ist nicht währungsgesichert.');
  expect(result.rationale).toContain('der Umfang möglicher Absicherungen auf Teilfondsebene sind offen.');
  const withCurrencyRisk: PrimaryRiskRecord = {
    ...germanReview,
    decisionBlocker: undefined,
    checks: germanReview.checks.map(check => check.flag === 'currency'
      ? { ...check, finding: 'risk' as const, documentIndex: 0, quote: 'Bitte beachten Sie das Währungsrisiko.' } : check),
    gaps: ['valuation: Kein datierter offizieller NAV belegt.'],
  };
  expect(riskForModel(withCurrencyRisk)).toMatchObject({
    materialRisks: ['currency'], decisionReadiness: 'reviewed-uncertainty',
    rationale: expect.stringContaining('Bewertung und Stichtag: geprüfte Restunsicherheit'),
  });
  const restrictedRedemption = { flag: 'valuation' as const,
    reason: 'Neben dem fehlenden offiziellen NAV ist die Rückgabe für diesen Bestand gesperrt.' };
  expect(riskForModel({ ...withCurrencyRisk, decisionBlocker: restrictedRedemption }).decisionBlocker)
    .toEqual(restrictedRedemption);
  expect(riskForModel({ ...withCurrencyRisk, gaps: [...withCurrencyRisk.gaps, 'Primärdokument konnte nicht aktuell geladen werden.'] })
    .decisionReadiness).toBeUndefined();
  const otherBlocker = { flag: 'liquidity' as const, reason: 'Es fehlt ein Nachweis zum Rückgaberecht.' };
  const incompleteGermanReview = riskForModel({
    ...germanReview, decisionBlocker: otherBlocker,
    checks: germanReview.checks.map(check => check.flag === otherBlocker.flag ? { ...check, finding: 'unknown' } : check),
    gaps: [...germanReview.gaps, 'liquidity: Rückgaberecht nicht belegt.'],
  });
  expect(incompleteGermanReview.decisionReadiness).toBeUndefined();
  expect(incompleteGermanReview.decisionBlocker).toEqual(otherBlocker);
});

it('records QDVE sector concentration and secondary-market access from its current issuer documents', () => {
  const etf = { id: 64, name: 'S&P 500 Information Technology', isin: 'IE00B3WJKG14', symbol: 'QDVE.DE', type: 'ETF' } as AnalysisPosition;
  const product = { ...document, period: '2026-10-23', source: { title: 'iShares QDVE',
    url: 'https://www.ishares.com/de/privatanleger/de/produkte/280510/ishares-sp-500-information-technology-sector-ucits-etf' },
  excerpt: 'ISIN IE00B3WJKG14. Das Anlagerisiko ist auf bestimmte Sektoren, Länder, Währungen oder Unternehmen konzentriert. Portfolioallokation. Halbleiter 40,07. Anzahl der Positionen 75.' };
  const kid = { ...document, period: '2026-09-03', source: { title: 'iShares KID',
    url: 'https://www.ishares.com/ch/professionals/en/literature/kiid/eu_priips-ishares-sp-500-information-technology-sector-ucits-etf-usd-acc-ch-ie00b3wjkg14-en.pdf?siteEntryPassthrough=true&switchLocale=y' },
  excerpt: 'ISIN: IE00B3WJKG14. The Manager is authorised in Ireland and regulated by the Central Bank of Ireland. The Fund tracks the S&P 500 Capped 35/20 Information Technology Index. Management fees and other administrative or operating costs 0.15% of the value of your investment per year. Transaction costs 0.00%. Performance fees There is no performance fee for this product. The Fund may also engage in short-term secured lending of its investments to certain eligible third parties. The investment manager may use financial derivative instruments. Investors who are not authorised participants can generally only buy or sell the shares on the secondary market (e.g. via a broker on a stock exchange) at the then prevailing market price. The prevailing market price at which the shares trade on the secondary market may deviate from the value of the Shares.' };
  const sourceSet: RiskDocumentSet = { documents: [product, kid], discoveryChecked: true, gaps: [] };
  const response = { checks: riskChecksFor('ETF').map(flag => ({ flag, finding: 'unknown', reason: 'Kein überprüfbarer Befund mit Textstelle.', documentIndex: null as number | null, quote: '' })), metrics: [] as unknown[] };
  const record = validateRiskAssessment(etf, sourceSet, response);
  expect(record.checks.find(check => check.flag === 'concentration')).toMatchObject({ finding: 'risk', documentIndex: 0 });
  expect(record.checks.find(check => check.flag === 'costs')).toMatchObject({ finding: 'no-risk', documentIndex: 1 });
  expect(record.checks.find(check => check.flag === 'liquidity')).toMatchObject({ finding: 'risk', documentIndex: 1 });
  expect(record.checks.find(check => check.flag === 'structure')).toMatchObject({ finding: 'risk', documentIndex: 1 });
  expect(record.checks.find(check => check.flag === 'regulatory')).toMatchObject({ finding: 'no-risk', documentIndex: 1 });
  expect(record.gaps.some(gap => /^(?:costs|concentration|liquidity|structure|regulatory):/.test(gap))).toBe(false);
  expect(riskForModel(record)).toMatchObject({
    materialRisks: ['concentration'],
    structuralRisks: ['liquidity', 'structure'],
  });
  const invalidQuotes = validateRiskAssessment(etf, sourceSet, { checks: riskChecksFor('ETF').map(flag => ({
    flag, finding: 'no-risk', reason: 'Unbelegte Aussage.', documentIndex: 0, quote: 'Diese Textstelle existiert nicht.',
  })), metrics: [] });
  expect(invalidQuotes.checks.find(check => check.flag === 'costs')?.finding).toBe('no-risk');
  expect(invalidQuotes.checks.find(check => check.flag === 'concentration')?.finding).toBe('risk');
  expect(invalidQuotes.checks.find(check => check.flag === 'liquidity')?.finding).toBe('risk');
  expect(invalidQuotes.checks.find(check => check.flag === 'structure')?.finding).toBe('risk');
  expect(invalidQuotes.checks.find(check => check.flag === 'regulatory')?.finding).toBe('no-risk');
  const kidOnly = validateRiskAssessment(etf, { ...sourceSet, documents: [kid] }, response);
  expect(kidOnly.checks.find(check => check.flag === 'concentration')).toMatchObject({ finding: 'risk', documentIndex: 0 });
  expect(kidOnly.checks.find(check => check.flag === 'regulatory')).toMatchObject({ finding: 'no-risk', documentIndex: 0 });
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-qdve-upgrade-'));
  try {
    const file = path.join(folder, 'assessment.json');
    new PrimaryRiskAssessmentCache(file).set({ ...record, checks: record.checks.map(check => ['costs', 'concentration', 'liquidity', 'structure', 'regulatory'].includes(check.flag)
      ? { ...check, finding: 'unknown' as const, documentIndex: null, quote: '' } : check),
    gaps: [...record.gaps, 'costs: offen', 'concentration: offen', 'liquidity: offen', 'structure: offen', 'regulatory: offen',
      'Primärdokument konnte nicht aktuell geladen werden: https://www.ishares.com/ch/professionals/en/literature/kiid/eu_priips-ishares-sp-500-information-technology-sector-ucits-etf-usd-acc-ch-ie00b3wjkg14-en.pdf'] });
    const refreshed = new PrimaryRiskAssessmentCache(file).get(etf, sourceSet);
    expect(refreshed?.checks.find(check => check.flag === 'concentration')?.finding).toBe('risk');
    expect(refreshed?.checks.find(check => check.flag === 'costs')?.finding).toBe('no-risk');
    expect(refreshed?.checks.find(check => check.flag === 'liquidity')?.finding).toBe('risk');
    expect(refreshed?.checks.find(check => check.flag === 'structure')?.finding).toBe('risk');
    expect(refreshed?.checks.find(check => check.flag === 'regulatory')?.finding).toBe('no-risk');
    expect(refreshed?.gaps).toEqual(record.gaps);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
  expect(validateRiskAssessment({ ...etf, isin: 'IE00OTHER' }, sourceSet, response).checks.find(check => check.flag === 'concentration')?.finding).toBe('unknown');
});

it('uses VGWD KID costs and supervision plus diversified factsheet holdings', () => {
  const etf = { id: 72, name: 'FTSE All-World High Dividend Yield USD', isin: 'IE00B8GKDB10', symbol: 'VGWD.DE', type: 'ETF' } as AnalysisPosition;
  const factsheet = { ...document, period: '2026-09-30', source: { title: 'Vanguard Factsheet',
    url: 'https://fund-docs.vanguard.com/FTSE_All-World_High_Dividend_Yield_UCITS_ETF_USD_Distributing_9506_NETH_INT_EN.pdf' },
  excerpt: 'IE00B8GKDB10. Data as at 30 September 2026. Top 10 approximately equals 12.9% of net assets. Number of stocks 2,440. Weighted exposure Financials 29.8%.' };
  const kid = { ...document, period: '2026-09-29', source: { title: 'Vanguard KID',
    url: 'https://fund-docs.vanguard.com/ie00b8gkdb10_priipskid_en.pdf' },
  excerpt: 'Product: Vanguard FTSE All-World High Dividend Yield UCITS ETF (the "Fund") - (USD) Distributing Shares. IE00B8GKDB10. This Key Information Document is dated 29/09/2026. The Fund is authorised in Ireland and has been registered for sale in other EEA Member States. VGIL is authorised in EEA Member States and regulated by the Central Bank. The Fund may engage in short term secured lending of its investments to certain eligible third parties. The Fund may use derivatives in order to reduce risk or cost. Management fees and other administrative or operating costs 0.29% of the value of your investment p.a. Transaction costs 0.04% of the value of your investment per year. Performance fees There is no performance fee for this Fund.' };
  const sourceSet: RiskDocumentSet = { documents: [factsheet, kid], discoveryChecked: true, gaps: [] };
  const result = validateRiskAssessment(etf, sourceSet, null);
  expect(result.checks.find(check => check.flag === 'identity')).toMatchObject({ finding: 'no-risk', documentIndex: 1 });
  expect(result.checks.find(check => check.flag === 'costs')).toMatchObject({ finding: 'no-risk', documentIndex: 1 });
  expect(result.checks.find(check => check.flag === 'concentration')).toMatchObject({ finding: 'no-risk', documentIndex: 0 });
  expect(result.checks.find(check => check.flag === 'structure')).toMatchObject({ finding: 'risk', documentIndex: 1 });
  expect(result.checks.find(check => check.flag === 'regulatory')).toMatchObject({ finding: 'no-risk', documentIndex: 1 });
  expect(result.gaps.some(gap => /^(?:identity|costs|concentration|structure|regulatory):/.test(gap))).toBe(false);
  expect(riskForModel(result)).toMatchObject({ materialRisks: [], structuralRisks: ['structure'] });
  const concentrated = validateRiskAssessment(etf, { ...sourceSet, documents: [{ ...factsheet,
    excerpt: factsheet.excerpt.replace('12.9%', '35.0%') }, kid] }, null);
  expect(concentrated.checks.find(check => check.flag === 'concentration')?.finding).toBe('unknown');
  const withoutKid = validateRiskAssessment(etf, { ...sourceSet, documents: [factsheet] }, null);
  expect(withoutKid.checks.find(check => check.flag === 'identity')?.finding).toBe('unknown');
  expect(withoutKid.checks.find(check => check.flag === 'costs')?.finding).toBe('unknown');
  expect(withoutKid.checks.find(check => check.flag === 'structure')?.finding).toBe('unknown');
  expect(withoutKid.checks.find(check => check.flag === 'regulatory')?.finding).toBe('unknown');
});

it('uses insurance capital and underwriting evidence for Munich Re instead of an operating margin', () => {
  const insurer = { ...position, id: 11, name: 'Munich Re', isin: 'DE0008430026', symbol: 'MUV2.DE' };
  expect(riskChecksForPosition(insurer)).toEqual(['loss-making', 'underwriting', 'solvency', 'financing', 'going-concern', 'regulatory']);
  expect(riskMetricsForPosition(insurer)).toEqual(['net-income', 'combined-ratio', 'solvency-ratio', 'cash']);
  expect(riskAssessmentSchema(insurer).properties.checks.items.properties.flag.enum).not.toContain('low-margin');
  const report = 'Munich Re. Net result was 3.925 EUR million in H1 2026. Combined ratio was 68.9 percent in H1 2026. Solvency ratio was 304 percent at 30 June 2026. Cash and cash equivalents were 5.819 EUR million at 30 June 2026. The auditor found no material uncertainty about going concern. No material regulatory proceedings were reported.';
  const insurerSet: RiskDocumentSet = { documents: [{ ...document, excerpt: report, hash: 'munich-report', period: '2026-06-30' }], discoveryChecked: true, gaps: [] };
  const quotes: Record<string, string> = {
    'loss-making': 'Net result was 3.925 EUR million in H1 2026.', underwriting: 'Combined ratio was 68.9 percent in H1 2026.',
    solvency: 'Solvency ratio was 304 percent at 30 June 2026.', financing: 'Cash and cash equivalents were 5.819 EUR million at 30 June 2026.',
    'going-concern': 'no material uncertainty about going concern.', regulatory: 'No material regulatory proceedings were reported.',
  };
  const checks = riskChecksForPosition(insurer).map(flag => ({ flag, finding: 'no-risk', reason: 'Reported finding.', documentIndex: 0, quote: quotes[flag] }));
  const metrics = [
    { name: 'net-income', value: 3925, unit: 'EUR million', period: 'H1 2026', documentIndex: 0, quote: quotes['loss-making'] },
    { name: 'combined-ratio', value: 68.9, unit: 'percent', period: 'H1 2026', documentIndex: 0, quote: quotes.underwriting },
    { name: 'solvency-ratio', value: 304, unit: 'percent', period: '2026-06-30', documentIndex: 0, quote: quotes.solvency },
    { name: 'cash', value: 5819, unit: 'EUR million', period: '2026-06-30', documentIndex: 0, quote: quotes.financing },
  ];
  const record = validateRiskAssessment(insurer, insurerSet, { checks, metrics });
  expect(record.status).toBe('assessed');
  expect(record.metrics.map(metric => metric.name)).toContain('net-income');
  expect(record.metrics.map(metric => metric.name)).toContain('cash');
  expect(riskForModel(record).rationale).toContain('Combined Ratio');
  const incomplete = validateRiskAssessment(insurer, insurerSet, { checks, metrics: metrics.filter(metric => metric.name !== 'solvency-ratio') });
  expect(incomplete.status).toBe('unknown');
  expect(incomplete.gaps).toContain('solvency-ratio: Keine periodisierte Zahl mit überprüfbarer Textstelle.');
});

it('reads Munich Re cash from the dated consolidated balance-sheet row when the AI omits it', () => {
  const insurer = { ...position, id: 11, name: 'Munich Re', isin: 'DE0008430026', symbol: 'MUV2.DE' };
  const official = { ...document, source: { title: 'Munich Re Half-Year Financial Report 2026',
    url: 'https://www.munichre.com/content/dam/munichre/mrwebsiteslaunches/2026-half-year-financial-report/MunichRe-Half-Year-Financial-Report-2026-en.pdf' },
  period: '2026-06-30', excerpt: riskExcerpt('Munich Re. Consolidated balance sheet as at 30 June 2026. €m. H. Cash and cash equivalents 5,819 5,502 317 5.8', 'Stock', true) };
  const sourceSet: RiskDocumentSet = { documents: [official], discoveryChecked: true, gaps: [] };
  const record = validateRiskAssessment(insurer, sourceSet, { checks: [], metrics: [] });
  expect(record.metrics).toContainEqual(expect.objectContaining({ name: 'cash', value: 5819, unit: 'Mio. EUR', period: '2026-06-30', documentIndex: 0 }));
  expect(record.gaps).not.toContain('cash: Keine periodisierte Zahl mit überprüfbarer Textstelle.');
  expect(record.status).toBe('unknown');
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-munich-cash-'));
  try {
    const file = path.join(folder, 'risk.json');
    new PrimaryRiskAssessmentCache(file).set({ ...record, metrics: [],
      gaps: [...record.gaps, 'cash: Keine periodisierte Zahl mit überprüfbarer Textstelle.'] });
    const migrated = new PrimaryRiskAssessmentCache(file).get(insurer, sourceSet);
    expect(migrated?.metrics.find(metric => metric.name === 'cash')?.value).toBe(5819);
    expect(new PrimaryRiskAssessmentCache(file).get(insurer, sourceSet)?.gaps).not.toContain('cash: Keine periodisierte Zahl mit überprüfbarer Textstelle.');
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
  const changed = validateRiskAssessment(insurer, { ...sourceSet, documents: [{ ...official,
    excerpt: official.excerpt.replace('5,819', '5,920') }] }, { checks: [], metrics: [] });
  expect(changed.metrics.find(metric => metric.name === 'cash')?.value).toBe(5920);
  const wrongDocument = validateRiskAssessment(insurer, { ...sourceSet, documents: [{ ...official,
    source: { ...official.source, url: 'https://example.com/report.pdf' } }] }, { checks: [], metrics: [] });
  expect(wrongDocument.metrics).toHaveLength(0);
});

it('keeps complete combined-ratio segment names', () => {
  const insurer = { ...position, id: 11, name: 'Munich Re', isin: 'DE0008430026', symbol: 'MUV2.DE' };
  const quote = 'Combined ratio was 67.9 percent for Schaden-Unfall-Rückversicherung.';
  const record = validateRiskAssessment(insurer, { documents: [{ ...document, excerpt: quote }], discoveryChecked: true, gaps: [] }, {
    checks: [], metrics: [{ name: 'combined-ratio', value: 67.9, unit: '%; Segment Schaden-Unfall-Rückversicherung',
      period: 'H1 2026', documentIndex: 0, quote }],
  });
  expect(record.metrics[0].unit).toBe('%; Segment Schaden-Unfall-Rückversicherung');
  expect(riskForModel(record).rationale).toContain('Schaden-Unfall-Rückversicherung');
});

it('rechecks Munich Re when the annual legal-risk excerpt is upgraded', () => {
  const insurer = { ...position, id: 11, name: 'Munich Re', isin: 'DE0008430026', symbol: 'MUV2.DE' };
  const annual = { ...document, source: { title: 'Annual Report',
    url: 'https://www.munichre.com/content/dam/munichre/mrwebsiteslaunches/2025-annual-report/MunichRe-Group-Annual-Report-2025-en.pdf' } };
  const oldSet: RiskDocumentSet = { documents: [annual], discoveryChecked: true, gaps: [] };
  const newSet: RiskDocumentSet = { ...oldSet, documents: [{ ...annual, excerptVersion: 1 }] };
  expect(riskFingerprint(insurer, newSet)).not.toBe(riskFingerprint(insurer, oldSet));
  expect(riskFingerprint(position, newSet)).not.toBe(riskFingerprint(position, oldSet));
});

it('does not label disclosed 2025 proceedings as a proven material regulatory risk', () => {
  const insurer = { ...position, id: 11, name: 'Munich Re', isin: 'DE0008430026', symbol: 'MUV2.DE' };
  const quote = 'Munich Re companies are involved in court, regulatory and arbitration proceedings in various countries.';
  const annual = { ...document, period: '2025-12-31', source: { title: 'Annual Report 2025',
    url: 'https://www.munichre.com/content/dam/munichre/mrwebsiteslaunches/2025-annual-report/MunichRe-Group-Annual-Report-2025-en.pdf' },
  excerpt: `Legal risks. ${quote} The outcome of those proceedings is neither certain nor predictable. However, we believe that none of these proceedings will have a significant negative effect on the financial position of Munich Re.` };
  const sourceSet: RiskDocumentSet = { documents: [annual], discoveryChecked: true, gaps: [] };
  const answer = { checks: [{ flag: 'regulatory', finding: 'risk', reason: 'Ongoing proceedings.', documentIndex: 0, quote }], metrics: [] as unknown[] };
  const reviewed = validateRiskAssessment(insurer, sourceSet, answer);
  expect(reviewed.checks.find(check => check.flag === 'regulatory')).toMatchObject({ finding: 'unknown', documentIndex: 0, quote });
  expect(riskForModel(reviewed).materialRisks).not.toContain('regulatory');
  expect(riskForModel(reviewed).rationale).toContain('fehlt eine Aktualisierung für 2026');
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-munich-legal-'));
  try {
    const file = path.join(folder, 'risk.json');
    const legacy = { ...reviewed, checks: reviewed.checks.map(check => check.flag === 'regulatory'
      ? { ...check, finding: 'risk' as const } : check), gaps: reviewed.gaps.filter(gap => !gap.startsWith('regulatory:')) };
    new PrimaryRiskAssessmentCache(file).set(legacy);
    const migrated = new PrimaryRiskAssessmentCache(file).get(insurer, sourceSet);
    expect(migrated?.checks.find(check => check.flag === 'regulatory')?.finding).toBe('unknown');
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
  const current = validateRiskAssessment(insurer, { ...sourceSet, documents: [{ ...annual, period: '2026-06-30' }] }, answer);
  expect(current.checks.find(check => check.flag === 'regulatory')?.finding).toBe('risk');
  const halfYear = { ...annual, period: '2026-06-30', source: { title: 'Half-Year Financial Report 2026',
    url: 'https://www.munichre.com/content/dam/munichre/mrwebsiteslaunches/2026-half-year-financial-report/MunichRe-Half-Year-Financial-Report-2026-en.pdf' },
  excerpt: 'The statements relating to opportunities and risks as presented in the Munich Re Group Annual Report 2025 apply unchanged.', excerptVersion: 1 };
  const updatedSet: RiskDocumentSet = { ...sourceSet, documents: [annual, halfYear] };
  const updated = validateRiskAssessment(insurer, updatedSet, answer);
  expect(updated.checks.find(check => check.flag === 'regulatory')?.finding).toBe('no-risk');
  expect(updated.gaps.some(gap => gap.startsWith('regulatory:'))).toBe(false);
  expect(riskForModel(updated).rationale).toContain('erklärt die damaligen Risikoaussagen für unverändert gültig');
  const updatedFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-munich-legal-update-'));
  try {
    const file = path.join(updatedFolder, 'risk.json');
    new PrimaryRiskAssessmentCache(file).set({ ...updated, checks: updated.checks.map(check => check.flag === 'regulatory'
      ? { ...check, finding: 'unknown' as const, reason: '2025: Laufende Gerichts-, Aufsichts- und Schiedsverfahren; Munich Re erwartet keine erhebliche negative Wirkung. In den geprüften Auszügen fehlt eine Aktualisierung für 2026.' } : check),
      gaps: [...updated.gaps, 'regulatory: Bisher nicht aktualisiert.'] });
    expect(new PrimaryRiskAssessmentCache(file).get(insurer, updatedSet)?.checks.find(check => check.flag === 'regulatory')?.finding).toBe('no-risk');
  } finally { fs.rmSync(updatedFolder, { recursive: true, force: true }); }
});

it('closes Munich Re financing only with liquidity, maturities, current cash and carried-forward risks', () => {
  const insurer = { ...position, id: 11, name: 'Munich Re', isin: 'DE0008430026', symbol: 'MUV2.DE' };
  const annual = { ...document, period: '2025-12-31', source: { title: 'Annual Report 2025',
    url: 'https://www.munichre.com/content/dam/munichre/mrwebsiteslaunches/2025-annual-report/MunichRe-Group-Annual-Report-2025-en.pdf' },
  excerpt: riskExcerpt('Munich Re. Our objective in managing liquidity risk is to ensure that we are in a position to meet our payment obligations at all times. The use of quantitative risk criteria also ensures that sufficient liquidity is available even under adverse scenarios. The overview below shows the liquidity requirements arising from our financial liabilities, divided into maturity bands. Maturity analysis of future (undiscounted) cash flows from financial liabilities. Subordinated liabilities -7,434 -242 -301.', 'Stock', true) };
  const halfYear = { ...document, period: '2026-06-30', source: { title: 'Half-Year Financial Report 2026',
    url: 'https://www.munichre.com/content/dam/munichre/mrwebsiteslaunches/2026-half-year-financial-report/MunichRe-Half-Year-Financial-Report-2026-en.pdf' },
  // The production excerpt can start inside the matched context window and omit "statements relating to".
  excerpt: riskExcerpt('Munich Re. Opportunities and risks as\npresented in the Munich Re Group Annual Report 2025\napply unchanged. Consolidated balance sheet as at 30 June 2026. €m. H. Cash and cash equivalents 5,819 5,502 317.', 'Stock', true) };
  const sourceSet: RiskDocumentSet = { documents: [annual, halfYear], discoveryChecked: true, gaps: [] };
  const result = validateRiskAssessment(insurer, sourceSet, { checks: [
    { flag: 'financing', finding: 'unknown', reason: 'To be checked.', documentIndex: null, quote: '' },
    { flag: 'going-concern', finding: 'no-risk', reason: 'Generic auditor responsibility.', documentIndex: 0,
      quote: 'The use of quantitative risk criteria also ensures that sufficient liquidity is available even under adverse scenarios.' },
  ], metrics: [] });
  expect(result.checks.find(check => check.flag === 'financing')).toMatchObject({ finding: 'no-risk', documentIndex: 0 });
  expect(result.checks.find(check => check.flag === 'going-concern')).toMatchObject({ finding: 'unknown', documentIndex: null });
  expect(result.metrics.find(metric => metric.name === 'cash')?.value).toBe(5819);
  expect(result.gaps.some(gap => gap.startsWith('financing:'))).toBe(false);
  expect(result.gaps.some(gap => gap.startsWith('going-concern:'))).toBe(true);
  const withoutMaturity = validateRiskAssessment(insurer, { ...sourceSet, documents: [
    { ...annual, excerpt: annual.excerpt.replaceAll('The overview below shows the liquidity requirements arising from our financial liabilities, divided into maturity bands.', '')
      .replaceAll('Maturity analysis of future (undiscounted) cash flows from financial liabilities. Subordinated liabilities -7,434 -242 -301.', '') }, halfYear,
  ] }, { checks: [{ flag: 'financing', finding: 'unknown', reason: 'To be checked.', documentIndex: null, quote: '' }], metrics: [] });
  expect(withoutMaturity.checks.find(check => check.flag === 'financing')?.finding).toBe('unknown');
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-munich-upgrade-'));
  try {
    const file = path.join(folder, 'assessments.json');
    const priorSet: RiskDocumentSet = { ...sourceSet, documents: [
      { ...annual, excerptVersion: 1, excerpt: 'Munich Re. Liquidity risk.' }, { ...halfYear, excerptVersion: 1 },
    ] };
    new PrimaryRiskAssessmentCache(file).set(validateRiskAssessment(insurer, priorSet, null));
    const expandedSet: RiskDocumentSet = { ...sourceSet, documents: [
      { ...annual, excerptVersion: 2 }, { ...halfYear, excerptVersion: 2 },
    ] };
    const migrated = new PrimaryRiskAssessmentCache(file).get(insurer, expandedSet);
    expect(migrated?.checks.find(check => check.flag === 'financing')?.finding).toBe('no-risk');
    expect(migrated?.fingerprint).toBe(riskFingerprint(insurer, expandedSet));
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

it('reuses reviewed but open evidence until the source changes', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-open-risk-'));
  try {
    const file = path.join(folder, 'assessments.json');
    const reviewed = validateRiskAssessment(position, set, { checks: assessment.checks.map(check =>
      check.flag === 'going-concern' ? { ...check, finding: 'unknown', reason: 'Reviewed, no statement.', documentIndex: null, quote: '' } : check),
    metrics: assessment.metrics }, Date.now() - 2 * 24 * 60 * 60 * 1000);
    new PrimaryRiskAssessmentCache(file).set(reviewed);
    const cache = new PrimaryRiskAssessmentCache(file);
    expect(cache.get(position, set)?.checks.find(check => check.flag === 'going-concern')?.finding).toBe('unknown');
    expect(cache.get(position, { ...set, documents: [{ ...document, hash: 'changed' }] })).toBeNull();
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

it('marks only reviewed Munich Re residual uncertainty as decision-ready', () => {
  const checks = riskChecksForPosition({ ...position, isin: 'DE0008430026' } as AnalysisPosition).map(flag => ({
    flag, finding: flag === 'going-concern' ? 'unknown' as const : 'no-risk' as const,
    reason: flag === 'going-concern' ? 'Verfügbare Primärberichte geprüft: ausdrückliche Aussage fehlt.' : 'Belegt.',
    documentIndex: flag === 'going-concern' ? null as number | null : 0,
    quote: flag === 'going-concern' ? '' : 'Documented company result.',
  }));
  const record = { key: '11', isin: 'DE0008430026', fingerprint: 'same', checkedAt: Date.now(), status: 'unknown' as const,
    checks, metrics: ['net-income', 'combined-ratio', 'solvency-ratio', 'cash'].map(name => ({
      name, value: 1, unit: 'Mio. EUR', period: '2026-06-30', documentIndex: 0, quote: 'Documented.' })),
    gaps: ['going-concern: geprüft'], sources: [
      { title: 'Annual', url: 'https://www.munichre.com/2025-annual-report/MunichRe-Group-Annual-Report-2025-en.pdf' },
      { title: 'Half-Year', url: 'https://www.munichre.com/2026-half-year-financial-report/MunichRe-Half-Year-Financial-Report-2026-en.pdf' },
    ] };
  expect(riskForModel(record).decisionReadiness).toBe('reviewed-uncertainty');
  expect(riskForModel({ ...record, checks: checks.map(check => check.flag === 'financing'
    ? { ...check, finding: 'unknown' as const, reason: 'Verfügbare Primärberichte geprüft: Daten fehlen.' } : check),
    gaps: ['financing: geprüft', 'going-concern: geprüft'] }).decisionReadiness).toBeUndefined();
  expect(riskForModel({ ...record, gaps: [...record.gaps, 'cash: fehlt'] }).decisionReadiness).toBeUndefined();
  expect(riskForModel({ ...record, checks: checks.map(check => check.flag === 'financing'
    ? { ...check, finding: 'risk' as const } : check) }).decisionReadiness).toBeUndefined();
});

it('uses the Lufthansa Q3 continuity statement extracted from a line-broken report', () => {
  const position = { id: 18, name: 'Lufthansa', isin: 'DE0008232125', symbol: 'LHA.DE', type: 'Stock' } as AnalysisPosition;
  const text = `Matters of significance for the interim financial statements and going concern status
Taking into account the corporate planning and the resulting liquidity planning, the further
potential funding measures and the uncertainties about the future course of business, the
Company’s Executive Board considers the Group’s liquidity to be secure for the next 18
months. The consolidated financial statements were therefore prepared on a going
concern basis.`;
  const filing = { ...document, source: { title: 'LG-QR-2026-3-e.pdf', url: 'https://investor-relations.lufthansagroup.com/fileadmin/downloads/en/financial-reports/interims-reports/LG-QR-2026-3-e.pdf' },
    period: '2026-09-30', excerpt: riskExcerpt(text, 'Stock', false, position.isin), excerptVersion: 4 };
  const reviewed = validateRiskAssessment(position, { documents: [filing], discoveryChecked: true, gaps: [] }, { checks: [], metrics: [] });
  expect(reviewed.checks.find(check => check.flag === 'going-concern')).toMatchObject({ finding: 'no-risk', documentIndex: 0, reason: expect.stringContaining('18 Monate') });
  expect(reviewed.gaps.some(gap => gap.startsWith('going-concern:'))).toBe(false);
});

it('separates reviewed Lufthansa gaps from its independently evidenced margin risk', () => {
  const checks = [
    { flag: 'loss-making', finding: 'no-risk', reason: 'Quartalsgewinn belegt.', documentIndex: 0, quote: 'Net profit attributable was EUR 123m.' },
    { flag: 'low-margin', finding: 'risk', reason: 'Die berichtete EBIT-Marge beträgt 3,1 %.', documentIndex: 0, quote: 'EBIT margin for the quarter was 3.1 percent.' },
    { flag: 'financing', finding: 'no-risk', reason: 'Liquidität und Kreditlinien belegt.', documentIndex: 0, quote: 'Available liquidity amounted to EUR 8,144m.' },
    { flag: 'going-concern', finding: 'unknown', reason: 'Kein überprüfbarer Befund mit Textstelle.', documentIndex: null, quote: '' },
    { flag: 'regulatory', finding: 'unknown', reason: 'Kein überprüfbarer Befund mit Textstelle.', documentIndex: null, quote: '' },
  ] as PrimaryRiskRecord['checks'];
  const record: PrimaryRiskRecord = { key: '18', isin: 'DE0008232125', fingerprint: 'same', checkedAt: Date.now(), status: 'unknown',
    checks, metrics: [
      { name: 'net-income', value: 123, unit: 'Mio. EUR', period: '2026-04-01/2026-06-30', documentIndex: 0, quote: 'Net profit attributable was EUR 123m.' },
      { name: 'operating-margin', value: 3.1, unit: '%', period: '2026-04-01/2026-06-30', documentIndex: 0, quote: 'EBIT margin for the quarter was 3.1 percent.' },
      { name: 'cash', value: 1799, unit: 'Mio. EUR', period: '2026-06-30', documentIndex: 0, quote: 'Cash and cash equivalents were EUR 1,799m.' },
    ], gaps: ['going-concern: offen', 'regulatory: offen', 'debt-maturities: Keine periodisierte Zahl mit überprüfbarer Textstelle.'],
    sources: [
      { title: 'LH-QR-2026-2-e.pdf', url: 'https://investor-relations.lufthansagroup.com/fileadmin/downloads/en/financial-reports/interims-reports/LH-QR-2026-2-e.pdf' },
      { title: 'LH-AR-2025-e.pdf', url: 'https://investor-relations.lufthansagroup.com/fileadmin/downloads/en/financial-reports/annual-reports/LH-AR-2025-e.pdf' },
    ] };
  expect(riskForModel(record)).toMatchObject({ decisionReadiness: 'reviewed-uncertainty', materialRisks: ['low-margin'] });
  const withRegulatoryRisk: PrimaryRiskRecord = { ...record, checks: checks.map(check => check.flag === 'regulatory'
    ? { ...check, finding: 'risk', documentIndex: 0, quote: 'US tariffs create additional costs.', reason: 'Zollkosten sind belegt.' } : check),
    gaps: record.gaps.filter(gap => !gap.startsWith('regulatory:')) };
  expect(riskForModel(withRegulatoryRisk)).toMatchObject({ decisionReadiness: 'reviewed-uncertainty', materialRisks: ['low-margin', 'regulatory'] });
  const withContinuityEvidence: PrimaryRiskRecord = { ...withRegulatoryRisk, checks: withRegulatoryRisk.checks.map(check => check.flag === 'going-concern'
    ? { ...check, finding: 'no-risk', documentIndex: 0, quote: 'The consolidated financial statements were prepared on a going concern basis.', reason: 'Fortführung belegt.' } : check),
    gaps: withRegulatoryRisk.gaps.filter(gap => !gap.startsWith('going-concern:')) };
  expect(riskForModel(withContinuityEvidence)).toMatchObject({ decisionReadiness: 'reviewed-uncertainty', materialRisks: ['low-margin', 'regulatory'] });

  expect(riskForModel({ ...record, gaps: [...record.gaps, 'cash: fehlt'] }).decisionReadiness).toBeUndefined();
  expect(riskForModel({ ...record, checks: checks.map(check => check.flag === 'financing'
    ? { ...check, finding: 'risk' as const } : check) }).decisionReadiness).toBeUndefined();
});

it('keeps Mondelez legal uncertainty visible without blocking solely on a reviewed continuity gap', () => {
  const mondelez = { ...position, id: 17, name: 'Mondelez', isin: 'US6092071058', symbol: 'MDLZ' };
  const quarter = { ...document, period: '2026-06-30', source: { title: 'SEC 10-Q 2026-06-30',
    url: 'https://www.sec.gov/Archives/edgar/data/1103982/000162828026050179/mdlz-20260630.htm' },
    excerpt: 'Net earnings attributable to Mondelez International $ 1,548. Operating income margin was 20.8 percent. Cash and cash equivalents $ 1,716. Current portion of long-term debt 2,663. The ultimate outcome of these legal proceedings and regulatory and governmental matters, individually and in the aggregate, will not materially harm our financial position, results of operations or cash flows. However, unfavorable resolutions could involve substantial fines.' };
  const annual = { ...document, period: '2025-12-31', source: { title: 'SEC 10-K 2025-12-31',
    url: 'https://www.sec.gov/Archives/edgar/data/1103982/000162828026012345/mdlz-20251231.htm' } };
  const documents: RiskDocumentSet = { documents: [quarter, annual], discoveryChecked: true, gaps: [] };
  const answer = { checks: [
    { flag: 'loss-making', finding: 'no-risk', reason: 'Positive earnings.', documentIndex: 0, quote: 'Net earnings attributable to Mondelez International $ 1,548.' },
    { flag: 'low-margin', finding: 'no-risk', reason: 'Positive margin.', documentIndex: 0, quote: 'Operating income margin was 20.8 percent.' },
    { flag: 'financing', finding: 'no-risk', reason: 'Debt service covered.', documentIndex: 0, quote: 'Cash and cash equivalents $ 1,716.' },
    { flag: 'going-concern', finding: 'unknown', reason: 'Primärberichte geprüft; ausdrückliche Aussage fehlt.', documentIndex: null, quote: '' },
    { flag: 'regulatory', finding: 'risk', reason: 'Verfahren mit möglicher Sanktion; Management erwartet derzeit keine wesentliche Beeinträchtigung.', documentIndex: 0,
      quote: 'regulatory and governmental matters' },
  ], metrics: [
    { name: 'net-income', value: 1548, unit: 'Mio. USD', period: 'Q2 2026', documentIndex: 0, quote: 'Net earnings attributable to Mondelez International $ 1,548.' },
    { name: 'operating-margin', value: 20.8, unit: '%', period: 'Q2 2026', documentIndex: 0, quote: 'Operating income margin was 20.8 percent.' },
    { name: 'cash', value: 1716, unit: 'Mio. USD', period: '2026-06-30', documentIndex: 0, quote: 'Cash and cash equivalents $ 1,716.' },
    { name: 'debt-maturities', value: 2663, unit: 'Mio. USD', period: '2026-06-30', documentIndex: 0, quote: 'Current portion of long-term debt maturities $ 2,663.' },
  ] };
  const reviewed = validateRiskAssessment(mondelez, documents, answer);
  expect(reviewed.checks.find(check => check.flag === 'regulatory')).toMatchObject({ finding: 'no-risk', documentIndex: 0 });
  expect(reviewed.checks.find(check => check.flag === 'regulatory')?.reason).toContain('Sanktionen bleiben möglich');
  expect(reviewed.status).toBe('unknown');
  expect(riskForModel(reviewed)).toMatchObject({ decisionReadiness: 'reviewed-uncertainty', materialRisks: [] });
  const incomplete = validateRiskAssessment(mondelez, documents, { ...answer,
    checks: answer.checks.map(check => check.flag === 'regulatory'
      ? { ...check, finding: 'unknown', reason: 'Verfahren und regulatorische Untersuchungen bleiben offen.', documentIndex: null, quote: '' } : check),
    metrics: answer.metrics.filter(metric => metric.name !== 'debt-maturities') });
  expect(incomplete.checks.find(check => check.flag === 'regulatory')).toMatchObject({ finding: 'no-risk', documentIndex: 0 });
  expect(incomplete.metrics.find(metric => metric.name === 'debt-maturities')).toMatchObject({ value: 2663, period: expect.stringContaining('2026-06-30') });
  expect(riskForModel(incomplete)).toMatchObject({ decisionReadiness: 'reviewed-uncertainty', materialRisks: [] });
  const q3Text = (text: string) => text.replace(/1,548/g, '1,305').replace(/20\.8/g, '17.6')
    .replace(/1,716/g, '1,628').replace(/2,663/g, '1,739');
  const q3 = { ...quarter, period: '2026-09-30', hash: 'q3-hash', excerpt: q3Text(quarter.excerpt),
    source: { title: 'SEC 10-Q 2026-09-30', url: 'https://www.sec.gov/Archives/edgar/data/1103982/000162828026068256/mdlz-20260930.htm' } };
  const q3Set = { ...documents, documents: [quarter, q3, annual] };
  const q3Answer = { checks: answer.checks.map(check => check.flag === 'regulatory'
    ? { ...check, finding: 'unknown', reason: 'Verfahren und mögliche Sanktionen bleiben offen.', documentIndex: null, quote: '' }
    : { ...check, documentIndex: check.documentIndex === null ? null : 1, quote: q3Text(check.quote) }),
  metrics: answer.metrics.filter(metric => metric.name !== 'debt-maturities').map(metric => ({ ...metric, documentIndex: 1,
    value: ({ 'net-income': 1305, 'operating-margin': 17.6, cash: 1628 } as Record<string, number>)[metric.name],
    period: 'Q3 2026', quote: q3Text(metric.quote) })) };
  const q3Reviewed = validateRiskAssessment(mondelez, q3Set, q3Answer);
  expect(q3Reviewed.checks.find(check => check.flag === 'regulatory')).toMatchObject({ finding: 'no-risk', documentIndex: 1,
    reason: expect.stringContaining('Stand 2026-09-30') });
  expect(q3Reviewed.metrics.find(metric => metric.name === 'debt-maturities')).toMatchObject({ value: 1739, documentIndex: 1 });
  expect(riskForModel(q3Reviewed).decisionReadiness).toBe('reviewed-uncertainty');
  const changedQ3 = { ...q3, excerpt: q3.excerpt.replace('will not materially harm our financial position, results of operations or cash flows', 'may materially harm our financial position') };
  const changedReview = validateRiskAssessment(mondelez, { ...q3Set, documents: [quarter, changedQ3, annual] }, q3Answer);
  expect(changedReview.checks.find(check => check.flag === 'regulatory')?.finding).toBe('unknown');
  expect(riskForModel(changedReview).decisionReadiness).toBeUndefined();
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-mondelez-risk-'));
  try {
    const cache = new PrimaryRiskAssessmentCache(path.join(folder, 'risk.json'));
    const oldQuarter = { ...quarter, excerpt: quarter.excerpt
      .replace('Current portion of long-term debt 2,663.', '')
      .replace(/The ultimate outcome of these legal proceedings[\s\S]*?substantial fines\./, 'Regulatory matters remain under review.') };
    const oldSet = { ...documents, documents: [oldQuarter, annual] };
    const old = validateRiskAssessment(mondelez, oldSet, { ...answer,
      checks: answer.checks.map(check => check.flag === 'regulatory'
        ? { ...check, finding: 'unknown', reason: 'Regulatorische Verfahren bleiben offen.', documentIndex: null, quote: '' } : check),
      metrics: answer.metrics.filter(metric => metric.name !== 'debt-maturities') });
    cache.set(old);
    const repaired = cache.get(mondelez, documents)!;
    expect(repaired.metrics.find(metric => metric.name === 'debt-maturities')?.value).toBe(2663);
    expect(repaired.checks.find(check => check.flag === 'regulatory')?.finding).toBe('no-risk');
    expect(riskForModel(repaired).decisionReadiness).toBe('reviewed-uncertainty');
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
  const noCurrentConclusion = validateRiskAssessment(mondelez, { ...documents, documents: [{ ...quarter,
    excerpt: quarter.excerpt.replace('will not materially harm our financial position, results of operations or cash flows', 'may harm our financial position') }, annual] }, answer);
  expect(noCurrentConclusion.checks.find(check => check.flag === 'regulatory')?.finding).toBe('risk');
  expect(riskForModel(noCurrentConclusion).decisionReadiness).toBeUndefined();
  expect(riskForModel({ ...reviewed, gaps: [...reviewed.gaps, 'cash: missing'] }).decisionReadiness).toBeUndefined();
});

it('shows the missing source once instead of repeating every empty check', () => {
  const empty = validateRiskAssessment(position, { documents: [], discoveryChecked: false,
    gaps: ['Kein lesbares aktuelles Primärdokument verfügbar.'] }, null);
  const summary = riskForModel(empty);
  expect(summary.status).toBe('unknown');
  expect(summary.rationale).toContain('Kein lesbares aktuelles Primärdokument');
  expect(summary.rationale).not.toContain('loss-making:');
  expect(summary.rationale).not.toContain('Gewinn oder Verlust: offen');
});

it('keeps every Munich Re review field readable when reasons are long', () => {
  const insurer = { ...position, id: 11, name: 'Munich Re', isin: 'DE0008430026', symbol: 'MUV2.DE' };
  const record = validateRiskAssessment(insurer, { documents: [document], discoveryChecked: true, gaps: [] }, null);
  const long = { ...record, checks: record.checks.map(check => ({ ...check, reason: 'Lange dokumentierte Begründung. '.repeat(25) })),
    gaps: [...record.gaps, 'cash: Keine periodisierte Zahl mit überprüfbarer Textstelle.'] };
  const summary = riskForModel(long).rationale;
  expect(summary).toContain('Regulatorische Risiken: offen');
  expect(summary).toContain('cash: Keine periodisierte Zahl mit überprüfbarer Textstelle.');
  expect(summary).not.toMatch(/\| cash: K$/);
  expect(summary.length).toBeLessThanOrEqual(3000);
});

 it('qualifies a German fund KID with wrapped lines and keeps actual use uncertain', () => {
  const etf = { id: 64, name: 'ETF', isin: 'IE00B3WJKG14', type: 'ETF' } as AnalysisPosition;
  const kid = { ...document, period: '2026-09-03', source: { title: 'KID', url: 'https://issuer.example/priips.pdf' },
    excerpt: 'Basisinformationsblatt ISIN IE00B3WJKG14. Die Verwaltungsgesellschaft ist in Irland zugelassen und wird von der Central Bank of Ireland (die ?CBI?) reguliert. Der Fonds kann auch kurzfristige besicherte Ausleihungen seiner Anlagen an bestimmte berechtigte Dritte vornehmen. Die Anlageverwaltungsgesellschaft kann derivative Finanzinstrumente einsetzen.' };
  const extractedKid = { ...kid, excerpt: riskExcerpt(kid.excerpt, 'ETF', false, etf.isin) };
  const result = validateRiskAssessment(etf, { documents: [extractedKid], discoveryChecked: true, gaps: [] }, null);
  expect(result.checks.find(check => check.flag === 'structure')).toMatchObject({ finding: 'risk', documentIndex: 0 });
  expect(result.checks.find(check => check.flag === 'structure')?.reason).toContain('tatsächliche Nutzung');
  expect(result.checks.find(check => check.flag === 'regulatory')).toMatchObject({ finding: 'no-risk', documentIndex: 0 });
  expect(validateRiskAssessment({ ...etf, isin: 'IE00OTHER' }, { documents: [kid], discoveryChecked: true, gaps: [] }, null).checks.find(check => check.flag === 'structure')?.finding).toBe('unknown');
});
