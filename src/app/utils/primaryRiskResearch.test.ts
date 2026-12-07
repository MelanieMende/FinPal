/** @jest-environment node */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { AnalysisPosition } from './portfolioAnalysis';
import { PrimaryRiskResearch, riskExcerpt } from './primaryRiskResearch';
import { validateRiskAssessment } from './primaryRiskAssessment';
import { TradeRepublicSessionRequiredError } from './tradeRepublicSession';
import { bitcoinMiCarSource } from './portfolioResearch';

it('matches a public Trade Republic KID to its ISIN without requesting a broker session', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-public-kid-'));
  try {
    const position = { id: 32, name: 'Testfonds', symbol: '', type: 'Fund', isin: 'LU0001234567' } as AnalysisPosition;
    const url = `https://assets.traderepublic.com/files/kids/PRIIPSEU_${position.isin}_de_DE.pdf`;
    const fetcher = jest.fn(async () => new Response(
      `%PDF-1.7
Basisinformationsblatt
ISIN: ${position.isin}. Dieses Basisinformationsblatt trägt das Datum vom: 31. März 2026.
Zusammensetzung der Kosten
Einstiegskosten 0.00 %
Ausstiegskosten 0.00 %
Verwaltungsgebühren und sonstige Verwaltungs- oder Betriebskosten 3.78 %
Transaktionskosten 0.00 %
Erfolgsgebühren 3.06 %
Wie lange sollte ich die Anlage halten?`));
    const instrument = jest.fn(async () => { throw new TradeRepublicSessionRequiredError(); });
    const research = new PrimaryRiskResearch(path.join(folder, 'documents.json'), fetcher as unknown as typeof fetch,
      () => Date.parse('2026-11-30'), undefined, undefined, instrument);
    const status = await research.checkPublicationFreshness(position, [{ title: 'Basisinformationsblatt', url: 'https://issuer.example/kid.pdf' }]);
    expect(status).toMatchObject({ publicationCheckVerified: true, newerReportAvailable: true,
      discoveredReports: [{ title: expect.stringContaining('2026-03-31'), url }] });
    expect(fetcher).toHaveBeenCalledWith(url, expect.objectContaining({ redirect: 'error' }));
    expect(instrument).not.toHaveBeenCalled();
    const set = await research.collect(position, undefined, [], true);
    const record = validateRiskAssessment(position, set, {
      checks: [{ flag: 'costs', finding: 'unknown', reason: 'Keine Kosten im Auszug gefunden.' }],
      decisionBlocker: { flag: 'costs', reason: 'Für die Entscheidung fehlen die Produktkosten.' },
    });
    expect(record.decisionBlocker).toBeUndefined();
    expect(record.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ flag: 'costs', finding: 'risk', reason: expect.stringMatching(/Einstieg 0,00 %.*Ausstieg 0,00 %.*3,78 %.*Transaktionskosten 0,00 %.*3,06 %/) }),
      expect.objectContaining({ flag: 'valuation', finding: 'unknown' }),
    ]));
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

it('stages an exact-ISIN broker KID and detects subsequent changes at the same URL', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-broker-kid-'));
  try {
    const file = path.join(folder, 'documents.json');
    const position = { id: 32, name: 'Testfonds', type: 'Fund', isin: 'LU0001234567', symbol: '' } as AnalysisPosition;
    const old = { title: 'Basisinformationsblatt', url: 'https://issuer.example/kid.pdf' };
    const url = 'https://assets.traderepublic.com/funds/kid.pdf';
    const instrument = jest.fn(async () => ({ isin: position.isin, documents: [{ type: 'KID', url }] }));
    let pdf = '%PDF-1.7 Basisinformationsblatt. ISIN: LU0001234567. Dieses Basisinformationsblatt trägt das Datum vom: 12. November 2026. Management fees 1.5%.';
    const fetcher = jest.fn(async (address: string) => address.includes('/files/kids/')
      ? new Response(null, { status: 404 }) : new Response(pdf));
    const research = new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, () => Date.parse('2026-11-30'), undefined, undefined, instrument);
    expect(await research.checkPublicationFreshness(position, [old])).toMatchObject({
      freshnessMethod: 'trade-republic-kid', newerReportAvailable: true, publicationCheckVerified: true,
    });
    expect(research.cachedSources(position, [])).toEqual([]);
    const loaded = await research.collect(position, undefined, [], true);
    expect(loaded.documents[0]).toMatchObject({ period: '2026-11-12', identity: position.isin, source: { url } });
    const sources = loaded.documents.map(document => document.source);
    expect(await research.checkPublicationFreshness(position, sources)).toMatchObject({ newerReportAvailable: false });
    pdf = pdf.replace('1.5%', '1.6%');
    expect(await research.checkPublicationFreshness(position, sources)).toMatchObject({ newerReportAvailable: true });
    const restarted = new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, () => Date.parse('2026-11-30'), undefined, undefined, instrument);
    expect((await restarted.collect(position, undefined, [], true)).documents[0].hash).not.toBe(loaded.documents[0].hash);
    pdf = pdf.replace(position.isin, 'LU0001234568');
    await expect(restarted.checkPublicationFreshness(position, sources)).rejects.toThrow('ISIN im PDF');
    expect(restarted.publicationStatus(position, sources)).toMatchObject({ publicationCheckVerified: false });
    instrument.mockRejectedValueOnce(new TradeRepublicSessionRequiredError());
    await expect(restarted.checkPublicationFreshness(position, sources)).rejects.toThrow('Mit Trade Republic verbinden');
    expect(restarted.publicationStatus(position, sources)).toMatchObject({
      publicationCheckVerified: false,
      freshnessError: expect.stringContaining('Für den Dokumentenabgleich fehlt eine gültige Sitzung'),
    });
    for (const [documents, message] of [
      [[], 'fehlt ein Link'],
      [[{ type: 'KID', url: 'https://issuer.example/kid.pdf' }], 'unterstützte HTTPS-Adresse'],
      [[{ type: 'KID', url }, { type: 'KID', url: url.replace('kid.pdf', 'other.pdf') }], 'mehrere unterschiedliche Links'],
    ] as const) {
      instrument.mockResolvedValueOnce({ isin: position.isin, documents: [...documents] });
      await expect(restarted.checkPublicationFreshness(position, sources)).rejects.toThrow(message);
      expect(restarted.publicationStatus(position, sources)).toMatchObject({
        publicationCheckVerified: false, freshnessError: expect.stringContaining(message),
      });
    }
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

it('finds later-period provider reports for a stock without equating copied URLs or earnings releases', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-period-'));
  try {
    const isin = 'DE0001234567';
    const source = { title: 'Half-year', url: 'https://issuer.example/h1.pdf' };
    const file = path.join(dir, 'documents.json');
    fs.writeFileSync(file, JSON.stringify({ version: 3, documents: [{ source, excerpt: 'risk', hash: 'hash', fetchedAt: Date.now(), period: '2026-06-30' }], freshnessChecks: [] }));
    const row = (title: string, code: string, period: string, companyIsin = isin) => ({ id: { q3: 1, release: 2, wrong: 3 }[title], release_datetime: '2026-11-05', title, filing_type: { code }, period_ending_date: period, company: { name: 'Example AG', isins: [companyIsin] }, document_url: `https://cdn.financialreports.eu/${title}.pdf` });
    const fetcher = jest.fn().mockResolvedValueOnce(new Response(JSON.stringify({ count: 3, next: 'next', results: [
      row('q3', 'IR', '2026-09-30'), row('release', 'ER', '2026-09-30'),
    ] }))).mockResolvedValueOnce(new Response(JSON.stringify({ count: 3, next: null, results: [row('wrong', 'IR', '2026-09-30', 'DE0000000000')] })));
    const research = new PrimaryRiskResearch(file, fetcher, () => Date.parse('2026-11-30'), undefined, () => 'key');
    const result = await research.checkPublicationFreshness({ isin, type: 'Stock' }, [source]);
    expect(result).toMatchObject({ freshnessSupported: true, newerReportAvailable: true, publicationCheckVerified: false,
      freshnessCoverage: 'period-comparison-incomplete', discoveredReports: [{ title: 'q3 · Periode bis 2026-09-30', url: 'https://cdn.financialreports.eu/q3.pdf' }] });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(new PrimaryRiskResearch(file, fetcher, () => Date.parse('2026-11-30'), undefined, () => 'key').publicationStatus({ isin, type: 'Stock' }, [source]).newerReportAvailable).toBe(true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it('does not certify a partial period comparison when the directory is truncated', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-period-incomplete-'));
  try {
    const source = { title: 'Half-year', url: 'https://issuer.example/h1.pdf' };
    const file = path.join(dir, 'documents.json');
    fs.writeFileSync(file, JSON.stringify({ version: 3, documents: [{ source, excerpt: 'risk', hash: 'hash', fetchedAt: Date.now(), period: '2026-06-30' }], freshnessChecks: [] }));
    const fetcher = jest.fn().mockResolvedValue(new Response(JSON.stringify({ count: 2, next: null, results: [] })));
    const research = new PrimaryRiskResearch(file, fetcher, Date.now, undefined, () => 'key');
    const position = { isin: 'DE0001234567', type: 'Stock' as const };
    await expect(research.checkPublicationFreshness(position, [source])).rejects.toThrow('unvollständig');
    expect(research.publicationStatus(position, [source]).publicationCheckVerified).toBe(false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it('loads a discovered provider report only after the PDF confirms issuer and reporting period', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-provider-report-'));
  try {
    const position = { id: 81, name: 'Example', isin: 'DE0001234567', symbol: 'EX', type: 'Stock' } as AnalysisPosition;
    const source = { title: 'Half-year', url: 'https://issuer.example/h1.pdf' };
    const url = 'https://cdn.financialreports.eu/new.pdf';
    const file = path.join(dir, 'documents.json');
    const now = Date.parse('2026-11-30');
    fs.writeFileSync(file, JSON.stringify({ version: 3, documents: [{ source, excerpt: 'risk', hash: 'hash', fetchedAt: now, period: '2026-06-30' }], freshnessChecks: [] }));
    const row = { id: 1, title: 'Quarterly report', release_datetime: '2026-11-05', filing_type: { code: 'IR' }, period_ending_date: '2026-09-30', company: { name: 'Example AG', isins: [position.isin] }, document_url: url };
    let report = 'Example AG financial report 30/9/2026. Financial risks and liquidity. Revenue and cash flow financial liabilities.';
    const fetcher = jest.fn(async (address: string) => address.includes('/filings/?')
      ? new Response(JSON.stringify({ count: 1, next: null, results: [row] }))
      : new Response(report, { headers: { 'content-type': 'application/pdf' } }));
    const research = new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, () => now, undefined, () => 'key');
    await research.checkPublicationFreshness(position, [source]);
    const result = await research.collect(position, undefined, [], true);
    expect(result.documents).toEqual([expect.objectContaining({ source: expect.objectContaining({ url }), period: '2026-09-30', identity: position.isin })]);
    expect(result.discoveryChecked).toBe(true);
    report = 'Different company financial report 30/9/2026. Financial risks and liquidity.';
    fs.writeFileSync(path.join(dir, 'second.json'), JSON.stringify({ version: 3, documents: [{ source, excerpt: 'risk', hash: 'hash', fetchedAt: now, period: '2026-06-30' }], freshnessChecks: [] }));
    const second = new PrimaryRiskResearch(path.join(dir, 'second.json'), fetcher as unknown as typeof fetch, () => now, undefined, () => 'key');
    await second.checkPublicationFreshness(position, [source]);
    expect((await second.collect(position, undefined, [], true)).documents).toHaveLength(0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it('retains dated bond issuance and maturity evidence without inferring that it remains outstanding', () => {
  const text = 'Example AG quarterly report. Example AG successfully placed a €500 million bond on the capital market, maturing in May 2031 with a coupon of 3.375%. The transaction was completed in May 2026.';
  const excerpt = riskExcerpt(text, 'Stock', false, 'DE0001234567');
  expect(excerpt).toContain('placed a €500 million bond on the capital market, maturing in May 2031');
  expect(excerpt).not.toContain('outstanding');
});

it('checks an iShares directory, loads the matching fund documents and detects changes at stable URLs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-ishares-'));
  const file = path.join(dir, 'documents.json');
  const isin = 'IE00B3WJKG14';
  const position = { id: 19, name: 'S&P 500 Information Technology', symbol: 'QDVE', isin, type: 'ETF' } as AnalysisPosition;
  const page = 'https://www.ishares.com/de/privatanleger/de/produkte/280510/example';
  const entry = (label: string, material: string, url: string) => ({ label, material, url });
  const directory = [entry('PRIIP KID', 'EUPRIIP', `documents/kiid/fund-${isin.toLowerCase()}-de.pdf`),
    entry('Verkaufsprospekt', 'Prospectus', 'documents/prospectus/ishares-v-plc-prospectus-de-de.pdf'),
    entry('iShares V plc - Annual Report', 'Annual Report', 'documents/annual-report/ishares-v-plc-annual-report-de-at-de-30-nov-25.pdf'),
    entry('iShares V plc - Annual Report', 'Annual Report', 'documents/annual-report/ishares-v-plc-annual-report-de-at-de-30-nov-24.pdf')];
  const html = `<html>${isin} ${directory.map(item => JSON.stringify(item).replace(/"/g, '&quot;')).join(' ')}</html>`;
  const pageSource = { title: 'Produktseite', url: page };
  const pdf = `%PDF-1.4 iShares V plc S&P 500 Information Technology ${isin} Risiken Risiko Kursrisiko Anlageziel`;
  let changed = false;
  let broken = false;
  let wrongIsin = false;
  const fetcher = jest.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === page) return new Response(broken ? '<html>incomplete</html>' : wrongIsin ? html.split(isin.toLowerCase()).join('ie00b3wjkg15') : html, { headers: { 'content-type': 'text/html' } });
    return new Response(pdf + (changed && url.includes('/kiid/') ? ' changed' : ''), { headers: { 'content-type': 'application/pdf' } });
  });
  try {
    const now = Date.now();
    fs.writeFileSync(file, JSON.stringify({ version: 3, documents: [{ source: pageSource, excerpt: `Risk ${isin}`, hash: createHash('sha256').update(html).digest('hex'), fetchedAt: now, period: null, identity: isin },
      { source: { title: 'Altes KID', url: 'https://www.ishares.com/ch/literature/kiid/old.pdf' }, excerpt: `Risk ${isin}`,
        hash: createHash('sha256').update(pdf).digest('hex'), fetchedAt: now, period: null, identity: isin }], freshnessChecks: [] }));
    let research = new PrimaryRiskResearch(file, fetcher as typeof fetch, () => now);
    const first = await research.checkPublicationFreshness(position, [pageSource]);
    expect(first).toMatchObject({ freshnessSupported: true, freshnessMethod: 'ishares', newerReportAvailable: true, publicationCheckVerified: true });
    expect(first.discoveredReports).toHaveLength(3);
    expect(first.discoveredReports?.some(source => source.url.includes('30-nov-24'))).toBe(false);
    const loaded = await research.collect(position, undefined, [pageSource], true);
    const sources = loaded.documents.map(document => document.source);
    expect(sources).toHaveLength(4);
    research = new PrimaryRiskResearch(file, fetcher as typeof fetch, () => now);
    expect(await research.checkPublicationFreshness(position, sources)).toMatchObject({ publicationCheckVerified: true, newerReportAvailable: false });
    expect(research.cachedSources(position, sources).map(source => source.url).sort()).toEqual(sources.map(source => source.url).sort());
    changed = true;
    expect(await research.checkPublicationFreshness(position, sources)).toMatchObject({ newerReportAvailable: true,
      discoveredReports: [expect.objectContaining({ url: expect.stringContaining('/kiid/') })] });
    wrongIsin = true;
    await expect(research.checkPublicationFreshness(position, sources)).rejects.toThrow('unvollständig');
    wrongIsin = false;
    broken = true;
    await expect(research.checkPublicationFreshness(position, sources)).rejects.toThrow();
    expect(research.publicationStatus(position, sources)).toMatchObject({ freshnessCheckSucceeded: false, publicationCheckVerified: false, newerReportAvailable: true });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it('checks Vanguard fund directories by share class and compares loaded PDFs even at stable URLs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-vanguard-'));
  const file = path.join(dir, 'documents.json');
  const isin = 'IE00B8GKDB10';
  const position = { id: 72, name: 'FTSE All-World High Dividend Yield USD', isin, symbol: 'VGWD', type: 'ETF' } as AnalysisPosition;
  const page = 'https://global.vanguard.com/de-de/investment-products/etf/equities/9506/example';
  const links = [
    ['KID', `https://fund-docs.vanguard.com/${isin.toLowerCase()}_priipskid_de.pdf`],
    ['Verkaufsprospekt', 'https://fund-docs.vanguard.com/etf-prospectus-en.pdf'],
    ['Jahresbericht', 'https://fund-docs.vanguard.com/etf-annual-report.pdf'],
    ['Zwischenbericht', 'https://fund-docs.vanguard.com/etf-semiannual-report.pdf'],
  ];
  const html = `<meta name="isin" content="${isin}">` + links.map(([label, url]) => `<europe-core-document-link><a href="${url}"><span>${label}</span></a></europe-core-document-link>`).join('');
  const source = { title: 'Produktseite', url: page };
  const pdf = `%PDF-1.4 Vanguard FTSE All World High Dividend Yield ${isin} Risiken Risiko Anlageziel`;
  let changed = false;
  let badPage = false;
  const fetcher = jest.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === page) return new Response(badPage ? html.replace(isin, 'IE00B8GKDB11') : html, { headers: { 'content-type': 'text/html' } });
    return new Response(pdf + (changed && url.includes('annual-report') ? ' changed' : ''), { headers: { 'content-type': 'application/pdf' } });
  });
  try {
    const now = Date.now();
    fs.writeFileSync(file, JSON.stringify({ version: 3, documents: [{ source, excerpt: `Risk ${isin}`, hash: createHash('sha256').update(html).digest('hex'), fetchedAt: now, period: null, identity: isin }], freshnessChecks: [] }));
    let research = new PrimaryRiskResearch(file, fetcher as typeof fetch, () => now);
    expect(await research.checkPublicationFreshness(position, [source])).toMatchObject({ freshnessMethod: 'vanguard', publicationCheckVerified: true, newerReportAvailable: true, discoveredReports: expect.arrayContaining([{ title: 'KID', url: links[0][1] }]) });
    const loaded = await research.collect(position, undefined, [source], true);
    const sources = loaded.documents.map(document => document.source);
    expect(sources.map(item => item.url)).toEqual(expect.arrayContaining([page, ...links.map(item => item[1])]));
    research = new PrimaryRiskResearch(file, fetcher as typeof fetch, () => now);
    expect(await research.checkPublicationFreshness(position, sources)).toMatchObject({ publicationCheckVerified: true, newerReportAvailable: false });
    changed = true;
    expect(await research.checkPublicationFreshness(position, sources)).toMatchObject({ newerReportAvailable: true });
    badPage = true;
    await expect(research.checkPublicationFreshness(position, sources)).rejects.toThrow('Anteilsklasse');
    expect(research.publicationStatus(position, sources)).toMatchObject({ freshnessCheckSucceeded: false, publicationCheckVerified: false, newerReportAvailable: true });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it('checks Canadian filings by exact ISIN and exposes possible newer reports without claiming complete coverage', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-filings-'));
  try {
    const isin = 'CA03880B1040';
    const old = { title: 'Interim financial statements', url: 'https://cdn.financialreports.eu/old.pdf' };
    const row = (url: string, date: string, title: string) => ({ title, document_url: url, release_datetime: date, company: { isins: [isin] }, filing_type: { code: 'IR' } });
    const fetcher = jest.fn().mockResolvedValueOnce(new Response(JSON.stringify({ count: 2, next: 'page 2', results: [
      row('https://cdn.financialreports.eu/new.pdf', '2026-10-01T00:00:00Z', 'Interim financial statements'),
    ] }))).mockResolvedValueOnce(new Response(JSON.stringify({ count: 2, next: null, results: [row(old.url, '2026-06-10T00:00:00Z', old.title)] })));
    const research = new PrimaryRiskResearch(path.join(dir, 'documents.json'), fetcher, Date.now, undefined, () => 'test-key');
    const status = await research.checkPublicationFreshness({ isin, type: 'Stock' }, [old]);
    expect(status).toMatchObject({ freshnessMethod: 'financialfilings', publicationCheckVerified: true, newerReportAvailable: true,
      discoveredReports: [{ title: 'Interim financial statements', url: 'https://cdn.financialreports.eu/new.pdf' }] });
    expect(fetcher.mock.calls[0][0]).toContain('company_isin=CA03880B1040');
    expect(fetcher.mock.calls[0][1].headers['X-API-Key']).toBe('test-key');
    expect(fetcher.mock.calls[1][0]).toContain('page=2');
    fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ count: 2, next: null, results: [row('https://cdn.financialreports.eu/other.pdf', '2026-06-10', old.title)] })));
    await expect(research.checkPublicationFreshness({ isin, type: 'Stock' }, [old])).rejects.toThrow('unvollständig');
    expect(research.publicationStatus({ isin, type: 'Stock' }, [old]).publicationCheckVerified).toBe(false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it('does not classify older Canadian reports or interim certifications as newer', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-filings-periods-'));
  try {
    const isin = 'CA03880B1040';
    const old = { title: 'Interim financial statements', url: 'https://cdn.financialreports.eu/current.pdf' };
    const row = (title: string, url: string, date: string, period: string | null, code: string) => ({ title, document_url: url, release_datetime: date, period_ending_date: period, company: { isins: [isin] }, filing_type: { code } });
    const fetcher = jest.fn().mockResolvedValue(new Response(JSON.stringify({ count: 3, next: null, results: [
      row('Certification of interim filings', 'https://cdn.financialreports.eu/cert.pdf', '2026-06-11', null, 'IR'),
      row(old.title, old.url, '2026-06-10', '2026-04-30', 'IR'),
      row('Interim financial statements', 'https://cdn.financialreports.eu/older.pdf', '2026-03-20', '2026-01-31', 'IR'),
    ] })));
    const research = new PrimaryRiskResearch(path.join(dir, 'documents.json'), fetcher, Date.now, undefined, () => 'test-key');
    const status = await research.checkPublicationFreshness({ isin, type: 'Stock' }, [old]);
    expect(status).toMatchObject({ newerReportAvailable: false, discoveredReports: [], publicationCheckVerified: true });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it('accepts a matching successful FinancialFilings check, including a legacy cached check, for 24 hours', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-filings-cached-'));
  try {
    const file = path.join(dir, 'documents.json');
    const now = Date.now();
    const position = { isin: 'CA03880B1040', type: 'Stock' as const };
    const source = { title: 'Bericht', url: 'https://example.com/report.pdf' };
    fs.writeFileSync(file, JSON.stringify({ version: 3, documents: [], freshnessChecks: [{ isin: position.isin, sources: [source.url],
      checkedAt: now, newerReportAvailable: false, succeeded: true, method: 'financialfilings', coverage: 'provider-incomplete' }] }));
    const research = new PrimaryRiskResearch(file, jest.fn(), () => now + 1, undefined, () => 'test-key');
    expect(research.publicationStatus(position, [source])).toMatchObject({ publicationCheckVerified: true, newerReportAvailable: false });
    expect(research.publicationStatus(position, [{ ...source, url: source.url + '?new' }]).publicationCheckVerified).toBe(false);
    expect(new PrimaryRiskResearch(file, jest.fn(), () => now + 86400000, undefined, () => 'test-key').publicationStatus(position, [source]).publicationCheckVerified).toBe(false);
    fs.writeFileSync(file, JSON.stringify({ version: 3, documents: [], freshnessChecks: [{ isin: position.isin, sources: [source.url],
      checkedAt: now, newerReportAvailable: false, succeeded: true, method: 'manual-sedar' }] }));
    expect(new PrimaryRiskResearch(file, jest.fn(), () => now + 1, undefined, () => 'test-key').publicationStatus(position, [source]).publicationCheckVerified).toBe(false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

import { knownResearchSources } from './portfolioResearch';
import { TradeRepublicContractDocumentStore } from './tradeRepublicContractDocuments';

jest.mock('pdf-parse', () => ({ PDFParse: class {
  constructor(private readonly options: { data: Buffer }) {}
  async getText(range?: { first?: number; last?: number }) {
    const text = Buffer.from(this.options.data).toString('utf8');
    const pages = text.split(/(?=\[\[PAGE \d+\]\])/);
    if (pages.length === 1) return { text };
    return { text: pages.filter(page => {
      const number = Number(/^\[\[PAGE (\d+)\]\]/.exec(page)?.[1]);
      return Number.isInteger(number) && number >= (range?.first ?? 1) && number <= (range?.last ?? Number.MAX_SAFE_INTEGER);
    }).join('\n') };
  }
  async destroy() { /* No native resources in this fixture. */ }
} }));

it('records successful and failed SEC checks without downloading reports', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-publication-check-'));
  const file = path.join(folder, 'documents.json');
  let now = Date.parse('2026-11-19T08:00:00Z');
  const position = { isin: 'US5801351017', type: 'Stock' as const };
  const source = { title: 'SEC 10-Q', url: 'https://www.sec.gov/Archives/edgar/data/63908/000006390826000001/report.htm' };
  let accession = '0000063908-26-000001';
  const fetcher = jest.fn(async (_url: RequestInfo | URL) => new Response(JSON.stringify({ filings: { recent: {
    form: ['10-Q'], accessionNumber: [accession], primaryDocument: ['report.htm'], reportDate: ['2026-09-30'],
  } } })));
  try {
    const research = new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, () => now);
    expect(await research.checkPublicationFreshness(position, [source])).toMatchObject({ publicationCheckVerified: true, newerReportAvailable: false, freshnessCheckedAt: new Date(now).toISOString() });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(String(fetcher.mock.calls[0]?.[0] ?? '')).not.toContain('/Archives/');
    now += 3600000;
    accession = '0000063908-26-000002';
    const restarted = new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, () => now);
    expect(restarted.publicationStatus(position, [source])).toMatchObject({ publicationCheckVerified: true, newerReportAvailable: false });
    expect(await restarted.checkPublicationFreshness(position, [source])).toMatchObject({ newerReportAvailable: true, freshnessCheckedAt: new Date(now).toISOString() });
    const failed = new PrimaryRiskResearch(file, jest.fn().mockResolvedValue(new Response('', { status: 503 })), () => now + 1000);
    await expect(failed.checkPublicationFreshness(position, [source])).rejects.toThrow();
    expect(new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, () => now + 1000).publicationStatus(position, [source]))
      .toMatchObject({ newerReportAvailable: true, freshnessCheckedAt: new Date(now + 1000).toISOString(), freshnessCheckSucceeded: false, publicationCheckVerified: false });
    expect(restarted.publicationStatus(position, [{ ...source, url: source.url + '?changed' }])).toMatchObject({ freshnessCheckedAt: new Date(now).toISOString(), publicationCheckVerified: false, freshnessDue: true });
    expect(new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, () => now + 1000 + 86400000).publicationStatus(position, [source]).freshnessDue).toBe(true);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

it('finds an issuer by name only when its SEC prospectus confirms the exact ISIN', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-sec-prospectus-'));
  const file = path.join(folder, 'documents.json');
  const position = { id: 9, name: 'Example', isin: 'US0000001234', symbol: 'A12345', type: 'Stock' } as AnalysisPosition;
  const submission = { filings: { recent: { form: ['FWP'], accessionNumber: ['0000001234-26-000001'], primaryDocument: ['prospectus.htm'], reportDate: [''], filingDate: ['2026-11-12'] } } };
  let exact = true;
  const fetcher = jest.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('company_tickers')) return new Response(JSON.stringify({ 0: { cik_str: 1234, ticker: 'EXM', title: 'Example, PBC' } }));
    if (url.includes('/submissions/')) return new Response(JSON.stringify(submission));
    return new Response(`<html><p>Class A shares have ISIN ${exact ? position.isin : 'US0000009999'}.</p><p>Net loss and liquidity are discussed in this prospectus.</p></html>`, { headers: { 'content-type': 'text/html' } });
  });
  try {
    const research = new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch);
    const found = await research.collect(position, undefined, [], true);
    expect(found.discoveryChecked).toBe(true);
    expect(found.documents).toHaveLength(1);
    expect(found.documents[0].source).toMatchObject({ title: 'SEC Prospekt zur bestätigten ISIN', url: expect.stringContaining('/1234/') });
    const restarted = new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch);
    const sources = found.documents.map(doc => doc.source);
    expect(restarted.publicationStatus(position, sources).freshnessSupported).toBe(true);
    expect(await restarted.checkPublicationFreshness(position, sources)).toMatchObject({ freshnessCheckSucceeded: true, freshnessDue: false,
      publicationCheckVerified: true, newerReportAvailable: false });
    expect(new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch).publicationStatus(position, sources))
      .toMatchObject({ publicationCheckVerified: true });
    submission.filings.recent.form.unshift('10-Q');
    submission.filings.recent.accessionNumber.unshift('0000001234-26-000002');
    submission.filings.recent.primaryDocument.unshift('report.htm');
    submission.filings.recent.reportDate.unshift('2026-09-30');
    submission.filings.recent.filingDate.unshift('2026-11-20');
    expect(await restarted.checkPublicationFreshness(position, sources)).toMatchObject({ newerReportAvailable: true, freshnessCheckSucceeded: true });
    exact = false;
    const other = await new PrimaryRiskResearch(path.join(folder, 'other.json'), fetcher as unknown as typeof fetch).collect(position);
    expect(other.documents).toHaveLength(0);
    expect(other.discoveryChecked).toBe(false);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

it('detects a newer issuer prospectus for the same share class and loads it on request', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-sec-new-prospectus-'));
  const file = path.join(folder, 'documents.json');
  const position = { id: 9, name: 'Example', isin: 'US0000001234', symbol: 'A12345', type: 'Stock' } as AnalysisPosition;
  const recent = { form: ['FWP'], accessionNumber: ['0000001234-26-000001'], primaryDocument: ['original.htm'], reportDate: [''], filingDate: ['2026-11-12'] };
  const fetcher = jest.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('company_tickers')) return new Response(JSON.stringify({ 0: { cik_str: 1234, ticker: 'EXM', title: 'Example PBC' } }));
    if (url.includes('/submissions/')) return new Response(JSON.stringify({ filings: { recent } }));
    return new Response(url.endsWith('original.htm')
      ? '<p>Class A common stock having the ISIN US0000001234. Net loss and liquidity.</p>'
      : url.endsWith('wrong.htm') ? '<p>Offering of Class B common stock. Net loss and liquidity.</p>'
        : '<p>Offering of Class A common stock. Net loss and cash and cash equivalents are discussed.</p>', { headers: { 'content-type': 'text/html' } });
  });
  try {
    const first = new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch);
    const initial = await first.collect(position, undefined, [], true);
    const sources = initial.documents.map(document => document.source);
    expect(sources).toHaveLength(1);
    recent.form.unshift('424B4'); recent.accessionNumber.unshift('0000001234-26-000004');
    recent.primaryDocument.unshift('wrong.htm'); recent.reportDate.unshift(''); recent.filingDate.unshift('2026-11-18');
    expect(await first.checkPublicationFreshness(position, sources)).toMatchObject({ newerReportAvailable: false, publicationCheckVerified: true });
    recent.form.shift(); recent.accessionNumber.shift(); recent.primaryDocument.shift(); recent.reportDate.shift(); recent.filingDate.shift();
    recent.form.unshift('FWP'); recent.accessionNumber.unshift('0000001234-26-000003');
    recent.primaryDocument.unshift('unrelated.htm'); recent.reportDate.unshift(''); recent.filingDate.unshift('2026-11-18');
    expect(await first.checkPublicationFreshness(position, sources)).toMatchObject({ newerReportAvailable: false,
      freshnessCoverage: 'sec-prospectus-incomplete', publicationCheckVerified: false });
    recent.form.shift(); recent.accessionNumber.shift(); recent.primaryDocument.shift(); recent.reportDate.shift(); recent.filingDate.shift();
    recent.form.unshift('424B4'); recent.accessionNumber.unshift('0000001234-26-000002');
    recent.primaryDocument.unshift('new.htm'); recent.reportDate.unshift(''); recent.filingDate.unshift('2026-11-19');
    expect(await first.checkPublicationFreshness(position, sources)).toMatchObject({ newerReportAvailable: true, publicationCheckVerified: true });
    const restarted = new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch);
    const updated = await restarted.collect(position, undefined, sources, true);
    expect(updated.documents.map(document => document.source.url)).toContain('https://www.sec.gov/Archives/edgar/data/1234/000000123426000002/new.htm');
    expect(updated.documents.find(document => document.source.url.endsWith('new.htm'))?.source.title).toContain('Emittentenprospekt');
    expect(await restarted.checkPublicationFreshness(position, updated.documents.map(document => document.source)))
      .toMatchObject({ newerReportAvailable: false, publicationCheckVerified: true });
    const afterCheck = await new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch).collect(position, undefined, [], true);
    expect(afterCheck.documents.map(document => document.source.url)).toContain('https://www.sec.gov/Archives/edgar/data/1234/000000123426000002/new.htm');
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

it('loads and persists Bitcoin network documentation without requiring an ISIN or annual report', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-bitcoin-primary-'));
  let now = Date.parse('2026-10-30T10:00:00Z');
  const body = `<html><h1>Bitcoin network</h1><p>Bitcoin's public ledger uses consensus rules and proof of work.</p>
    <p>Non-upgraded nodes may use and distribute incorrect information during both types of forks, creating several situations which could lead to financial loss.</p>
    <p>A majority of the network's hashing power can attempt a 51 percent attack.</p>
    <p>Bitcoin wallets use a private key. When a third party controls your keys, you rely on their security.</p>
    <p>Bitcoin price is volatile, with sometimes illiquid markets. Government taxes and regulations apply.</p></html>`;
  const policy = `Trade Republic Bank GmbH is a credit institution licensed in Germany and a crypto-asset services provider under Regulation (EU) 2023/1114 on Markets in Crypto-Assets (MiCAR). Trade Republic executes orders in Crypto-Assets.`;
  const micar = '<html><h1>Article 60 Provision of crypto-asset services by certain financial entities</h1><p>A <em>credit institution</em> may provide crypto-asset services if it notifies the competent authority.</p></html>';
  const bmf = '<html><h1>Einzelfragen zur ertragsteuerrechtlichen Behandlung bestimmter Kryptowerte</h1><p>BMF-Schreiben vom 06.03.2025.</p></html>';
  const estg = '<html><h1>§ 23 EStG</h1><p>Private Veräußerungsgeschäfte mit anderen Wirtschaftsgütern.</p></html>';
  const miningPools = { blockCount: 100, pools: [
    { name: 'Foundry USA', blockCount: 30 }, { name: 'AntPool', blockCount: 20 }, { name: 'Unknown', blockCount: 5 },
  ] };
  const sourceBody = (url: string) => url.includes('/mining/pools/1w') ? JSON.stringify(miningPools)
    : url.includes('EN_ExecutionPolicy.pdf') ? policy
      : url === bitcoinMiCarSource.url ? micar
        : url.includes('bundesfinanzministerium.de') ? bmf
          : url.includes('gesetze-im-internet.de') ? estg : body;
  const fetcher = jest.fn(async (url: string) => new Response(sourceBody(url),
    { headers: { 'content-type': url.includes('/mining/pools/1w') ? 'application/json'
      : url.includes('.pdf') ? 'application/pdf' : 'text/html' } }));
  const position = { id: 31, name: 'Bitcoin', isin: 'BTC', symbol: 'BTC', type: 'Crypto' } as AnalysisPosition;
  try {
    const file = path.join(folder, 'documents.json');
    const first = await new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, () => now).collect(position);
    expect(first.discoveryChecked).toBe(true);
    expect(first.gaps).toEqual([]);
    expect(first.documents).toHaveLength(9);
    expect(new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, () => now)
      .cachedStatus(position, first.documents.map(doc => doc.source)).needsRefresh).toBe(false);
    expect(first.documents.every(document => document.period === null)).toBe(true);
    expect(first.documents.filter(document => document.identity === 'bitcoin-network')).toHaveLength(4);
    expect(first.documents.find(document => document.identity === 'trade-republic-casp')?.excerpt).toContain('licensed in Germany');
    expect(first.documents.find(document => document.identity === 'eu-micar')?.excerpt).toContain('credit institution');
    expect(first.documents.find(document => document.identity === 'german-bmf-crypto-tax')?.excerpt).toContain('Kryptowerte');
    expect(first.documents.find(document => document.identity === 'german-estg-23')?.excerpt).toContain('§ 23');
    expect(first.documents.find(document => document.identity === 'bitcoin-mining-pools')?.excerpt)
      .toContain('Foundry USA 30,0 %');
    expect(first.documents.find(document => document.identity === 'bitcoin-mining-pools')?.excerpt)
      .toContain('nicht zugeordnet: 50/100');
    expect(first.documents.find(document => document.identity === 'bitcoin-mining-pools')?.excerpt)
      .toContain('Tatsächliche Hashing-Kontrolle bleibt offen');
    expect(first.documents[0].excerpt).toContain('51 percent attack');
    expect(first.documents[0].excerpt).toContain('during both types of forks');
    expect(fetcher).toHaveBeenCalledTimes(9);
    const second = await new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, () => now)
      .collect({ ...position, isin: '', symbol: 'BTC-EUR' });
    expect(second.documents.map(document => document.hash)).toEqual(first.documents.map(document => document.hash));
    expect(fetcher).toHaveBeenCalledTimes(9);
    now += 25 * 3600000;
    fetcher.mockRejectedValue(new Error('offline'));
    const fallback = await new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, () => now).collect(position);
    expect(fallback.documents).toHaveLength(4);
    expect(fallback.documents.some(document => document.identity === 'bitcoin-mining-pools')).toBe(false);
    expect(fallback.discoveryChecked).toBe(false);
    expect(fallback.gaps).toHaveLength(9);
    expect(fallback.gaps.some(gap => gap.includes('Mining-Pool-Daten'))).toBe(true);
    const providerOnlyFailure = jest.fn(async (url: string) => {
      if (url.includes('EN_ExecutionPolicy.pdf')) throw new Error('provider offline');
      return new Response(sourceBody(url),
        { headers: { 'content-type': url.includes('/mining/pools/1w') ? 'application/json' : 'text/html' } });
    });
    const partial = await new PrimaryRiskResearch(path.join(folder, 'provider-failure.json'),
      providerOnlyFailure as unknown as typeof fetch, () => now).collect(position);
    expect(partial.discoveryChecked).toBe(false);
    expect(partial.documents.filter(document => document.identity === 'bitcoin-network')).toHaveLength(4);
    expect(partial.gaps).toEqual(['Trade-Republic-Ausführungsrichtlinie konnte nicht aktuell geladen oder validiert werden: https://assets.traderepublic.com/assets/files/EN_ExecutionPolicy.pdf']);
    const micarPendingFetcher = jest.fn(async (url: string) => {
      const pending = url === bitcoinMiCarSource.url;
      return new Response(pending ? 'The request has been accepted for processing.' : sourceBody(url), {
        status: pending ? 202 : 200,
        headers: { 'content-type': url.includes('/mining/pools/1w') ? 'application/json'
          : url.includes('.pdf') ? 'application/pdf' : 'text/html' },
      });
    });
    const micarUnavailable = await new PrimaryRiskResearch(path.join(folder, 'micar-pending.json'),
      micarPendingFetcher as unknown as typeof fetch, () => now).collect(position);
    expect(micarUnavailable.discoveryChecked).toBe(false);
    expect(micarUnavailable.documents.some(document => document.identity === 'eu-micar')).toBe(false);
    expect(micarUnavailable.gaps).toContain(
      `EU-MiCAR-Primärtext konnte nicht aktuell geladen oder validiert werden: ${bitcoinMiCarSource.url}`);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

it('adds locally stored Trade Republic crypto terms to Bitcoin research', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-tr-contract-research-'));
  try {
    const exportDirectory = path.join(folder, 'export');
    fs.mkdirSync(exportDirectory, { recursive: true });
    const pdfPath = path.join(exportDirectory, 'contract.pdf');
    fs.writeFileSync(pdfPath, Buffer.from('%PDF-1.4\nBitcoin Terms and Conditions for crypto-assets. Custody and execution rules apply.'));
    fs.writeFileSync(path.join(exportDirectory, 'events_with_documents.json'), JSON.stringify([{
      eventType: 'CRYPTO_TNC_UPDATE_2025', title: 'Crypto terms updated', timestamp: '2025-01-15T12:00:00Z',
      details: { sections: [{ type: 'documents', data: [{ title: 'Bitcoin Terms and Conditions', local_filepath: pdfPath }] }] },
    }]));
    const contractStore = new TradeRepublicContractDocumentStore(folder);
    await contractStore.importFromPytrExport(exportDirectory);

    const bodies = {
      bitcoin: '<html><p>Bitcoin network. Bitcoin public ledger and consensus rules. Bitcoin price is volatile.</p></html>',
      policy: 'Trade Republic Bank GmbH is a credit institution licensed in Germany and a crypto-asset services provider under Regulation (EU) 2023/1114 on Markets in Crypto-Assets (MiCAR).',
      micar: 'Verordnung (EU) 2023/1114. Artikel 60: Kreditinstitute dürfen Kryptowerte-Dienstleistungen erbringen.',
      bmf: 'Ertragsteuerrechtliche Behandlung von Kryptowerten.',
      estg: '§ 23 EStG: Private Veräußerungsgeschäfte.',
      pools: JSON.stringify({ blockCount: 100, pools: [{ name: 'Foundry USA', blockCount: 30 }] }),
    };
    const fetcher = jest.fn(async (url: string) => {
      const body = url.includes('/mining/pools/1w') ? bodies.pools
        : url.includes('EN_ExecutionPolicy.pdf') ? bodies.policy
          : url === bitcoinMiCarSource.url ? bodies.micar
            : url.includes('bundesfinanzministerium.de') ? bodies.bmf
              : url.includes('gesetze-im-internet.de') ? bodies.estg : bodies.bitcoin;
      return new Response(body, { headers: { 'content-type': url.includes('/mining/pools/1w') ? 'application/json' : 'text/html' } });
    });
    const position = { id: 31, name: 'Bitcoin', isin: 'BTC', symbol: 'BTC', type: 'Crypto' } as AnalysisPosition;
    const result = await new PrimaryRiskResearch(path.join(folder, 'research-cache.json'), fetcher as unknown as typeof fetch,
      Date.now, contractStore).collect(position);

    expect(result.discoveryChecked).toBe(true);
    expect(result.documents.find(document => document.identity === 'trade-republic-bitcoin-product')).toMatchObject({
      source: { title: 'Trade Republic: Crypto terms updated · Bitcoin Terms and Conditions' },
      period: '2025-01-15',
    });
    expect(result.documents.find(document => document.identity === 'trade-republic-bitcoin-product')?.excerpt)
      .toContain('Bitcoin Terms and Conditions');
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

it.each([
  [{ blockCount: 2, pools: [{ name: 'Pool A', blockCount: 3 }] }],
  [{ blockCount: 2, pools: [{ name: 'Pool A', blockCount: 1 }, { name: 'pool a', blockCount: 1 }] }],
])('leaves Bitcoin mining-pool data open when the API response is inconsistent: %j', async invalidResponse => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-bitcoin-invalid-pools-'));
  const fetcher = jest.fn(async (url: string) => new Response(url.includes('/mining/pools/1w')
    ? JSON.stringify(invalidResponse) : '<html>Bitcoin network consensus, wallet and private key.</html>',
  { headers: { 'content-type': url.includes('/mining/pools/1w') ? 'application/json' : 'text/html' } }));
  try {
    const position = { id: 31, name: 'Bitcoin', isin: 'BTC', symbol: 'BTC', type: 'Crypto' } as AnalysisPosition;
    const result = await new PrimaryRiskResearch(path.join(folder, 'documents.json'), fetcher as unknown as typeof fetch,
      () => Date.parse('2026-10-30T10:00:00Z')).collect(position);
    expect(result.discoveryChecked).toBe(false);
    expect(result.documents.some(document => document.identity === 'bitcoin-mining-pools')).toBe(false);
    expect(result.gaps).toContain('Aktuelle Bitcoin-Mining-Pool-Daten konnten nicht geladen oder validiert werden: https://mempool.space/api/v1/mining/pools/1w');
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

it('does not assign Bitcoin project sources from a name, conflicting symbol, or security ISIN', () => {
  const bitcoin = { isin: 'BTC', symbol: 'BTC', type: 'Crypto' as const };
  expect(knownResearchSources(bitcoin)).toHaveLength(9);
  expect(knownResearchSources({ ...bitcoin, isin: '', symbol: 'ETH' })).toEqual([]);
  expect(knownResearchSources({ ...bitcoin, symbol: 'BCH' })).toEqual([]);
  expect(knownResearchSources({ ...bitcoin, isin: 'DE000A27Z304' })).toEqual([]);
  expect(knownResearchSources({ ...bitcoin, type: 'ETF' })).toEqual([]);
});

it('maps the listed SpaceX Class A ISIN to its SEC CIK and loads the current filing', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-spacex-primary-'));
  const position = { id: 34, name: 'SpaceX', isin: 'US84615Q1031', symbol: 'SPCX', type: 'Stock' } as AnalysisPosition;
  const submissions = { filings: { recent: {
    form: ['10-Q', '10-Q'], accessionNumber: ['0001628280-26-066880', '0001628280-26-052535'],
    primaryDocument: ['spcx-20260930.htm', 'spcx-20260630.htm'], reportDate: ['2026-09-30', '2026-06-30'],
  } } };
  const report = `Space Exploration Technologies Corp. Net income was $1,250 million. Operating income margin was 18.2 percent.
    Cash and cash equivalents were $6,400 million. Long-term debt and maturities were disclosed. Risk Factors include launch failures,
    satellite losses, government regulation and licensing. We have sufficient liquidity and there is no substantial doubt about going concern.`;
  const fetcher = jest.fn(async (url: string) => url.includes('/submissions/CIK0001181412.json')
    ? new Response(JSON.stringify(submissions), { headers: { 'content-type': 'application/json' } })
    : new Response(report, { headers: { 'content-type': 'text/html' } }));
  try {
    const result = await new PrimaryRiskResearch(path.join(folder, 'documents.json'), fetcher as unknown as typeof fetch,
      () => Date.parse('2026-11-03T10:00:00Z')).collect(position);
    expect(result.discoveryChecked).toBe(true);
    expect(result.gaps).toEqual([]);
    expect(result.documents).toHaveLength(1);
    expect(result.documents[0]).toMatchObject({ period: '2026-09-30',
      source: { title: 'SEC 10-Q 2026-09-30', url: 'https://www.sec.gov/Archives/edgar/data/1181412/000162828026066880/spcx-20260930.htm' } });
    expect(result.documents[0].excerpt).toContain('Space Exploration Technologies Corp.');
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

it('loads the exact Apollo A2 UNH KID before accepting the gated Apollo companion page', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-apollo-eltif-'));
  const now = Date.parse('2026-11-02T10:00:00Z');
  const kid = `Document daté du 09 Septembre 2025. Apollo Global Private Markets ELTIF — Actions de catégorie A2 UNH. ISIN: LU3170240538.
    L'objectif d'investissement du Compartiment est de chercher à offrir une plus-\nvalue de capital à long terme par des investissements de capital-investissement.
    Frais de gestion et autres frais administratifs et d'exploitation: 2.80 % de la valeur de votre investissement par an.
    Commissions liées aux résultats: 1.71 %. Les investisseurs peuvent demander le rachat de leurs Actions tous les trimestres, sous réserve des restrictions.
    Une réserve de liquidité est destinée à faciliter les rachats. Le Compartiment peut utiliser des dérivés et un effet de levier.
    Attention au risque de change si vous sélectionnez une catégorie d'actions dans une devise étrangère.
    Carne Global Fund Managers est agréée et réglementée par la CSSF conformément au Règlement ELTIF. Le dépositaire du Compartiment est CACEIS Bank.`;
  const apollo = `<html><h1>Apollo Global Private Markets ELTIF</h1><p>An investment involves a high degree of risk and is illiquid.
    There are limitations on redemptions in any given quarter and redemption rights might be suspended.</p>
    <p>Retail investor suitability must be assessed under the ELTIF Regulation and MiFID II.</p></html>`;
  const fetcher = jest.fn(async (url: string) => new Response(url.includes('francetransactions') ? kid : apollo,
    { headers: { 'content-type': url.includes('francetransactions') ? 'application/pdf' : 'text/html' } }));
  try {
    const position = { id: 32, name: 'Apollo Global Private Markets ELTIF – Klasse A2 UNH', isin: 'LU3170240538',
      symbol: '', type: 'Fund' } as AnalysisPosition;
    const result = await new PrimaryRiskResearch(path.join(folder, 'documents.json'), fetcher as unknown as typeof fetch, () => now)
      .collect(position);
    expect(result.discoveryChecked).toBe(true);
    expect(result.documents).toHaveLength(2);
    expect(result.documents[0]).toMatchObject({ identity: 'LU3170240538', period: '2025-09-09',
      source: { title: expect.stringContaining('A2 UNH'), url: 'https://www.francetransactions.com/IMG/pdf/dic-apollo-private-equity.pdf' } });
    expect(result.documents[0].excerpt).toContain('LU3170240538');
    expect(result.documents[0].excerpt).toContain("L'objectif d'investissement");
    expect(result.documents[0].excerpt).toContain('2.80 %');
    expect(result.documents[0].excerpt).toContain('rachat de leurs Actions tous les trimestres');
    expect(result.documents[0].excerpt).toContain('risque de change');
    expect(result.documents[0].excerpt).not.toContain('valeur liquidative');
    expect(result.documents[1].source.title).toContain('Produkt- und Risikohinweise');
    expect(result.documents[1].excerpt).toContain('limitations on redemptions');
    expect(result.gaps).toEqual(['Kein datiertes aktuelles Primärdokument zur exakten Instrumentkennung gefunden.']);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

it('checks current SEC filings, reuses downloaded documents for 24 hours and detects changed contents', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-documents-'));
  let now = Date.parse('2026-10-21T10:00:00Z');
  let text = '<html><body>Net income was $8 billion. Cash and cash equivalents were $3 billion. Debt maturities were $1 billion.</body></html>';
  const fetcher = jest.fn(async (url: string) => url.includes('/submissions/')
    ? new Response(JSON.stringify({ filings: { recent: { form: ['10-Q'], accessionNumber: ['0000063908-26-000073'],
      primaryDocument: ['mcd-20260630.htm'], reportDate: ['2026-06-30'] } } }))
    : new Response(text, { headers: { 'content-type': 'text/html' } }));
  const position = { id: 1, name: "McDonald's", isin: 'US5801351017', symbol: 'MCD', type: 'Stock' } as AnalysisPosition;
  try {
    const file = path.join(folder, 'documents.json');
    const research = new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, () => now);
    const first = await research.collect(position);
    expect(first.discoveryChecked).toBe(true);
    expect(first.documents[0].period).toBe('2026-06-30');
    expect(first.documents[0].excerpt).toContain('Net income');
    const documentsFetched = fetcher.mock.calls.filter(([url]) => !url.includes('/submissions/')).length;
    const submissionChecks = fetcher.mock.calls.filter(([url]) => url.includes('/submissions/')).length;
    const second = await new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, () => now).collect(position);
    expect(second.documents.map(document => document.hash)).toEqual(first.documents.map(document => document.hash));
    expect(fetcher.mock.calls.filter(([url]) => !url.includes('/submissions/'))).toHaveLength(documentsFetched);
    expect(fetcher.mock.calls.filter(([url]) => url.includes('/submissions/'))).toHaveLength(submissionChecks);
    text = text.replace('$8 billion', '$7 billion');
    const forced = await research.collect(position, undefined, [], true);
    expect(forced.documents[0].hash).not.toBe(first.documents[0].hash);
    expect(fetcher.mock.calls.filter(([url]) => !url.includes('/submissions/')).length).toBeGreaterThan(documentsFetched);
    expect(fetcher.mock.calls.filter(([url]) => url.includes('/submissions/'))).toHaveLength(submissionChecks + 1);
    now += 25 * 60 * 60 * 1000;
    text = text.replace('$7 billion', '$6 billion');
    const changed = await research.collect(position);
    expect(changed.documents[0].hash).not.toBe(first.documents[0].hash);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

it('resolves ADP by its verified ISIN even when the stored listing symbol is not NASDAQ ADP', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-adp-filings-'));
  const now = Date.parse('2026-10-27T10:00:00Z');
  const fetcher = jest.fn(async (url: string) => url.includes('/submissions/')
    ? new Response(JSON.stringify({ filings: { recent: {
      form: ['10-K', '10-Q'],
      accessionNumber: ['0000008670-26-000030', '0000008670-26-000019'],
      primaryDocument: ['adp-20260630.htm', 'adp-20260331.htm'],
      reportDate: ['2026-06-30', '2026-03-31'],
    } } }))
    : new Response('<html>AUTOMATIC DATA PROCESSING, INC. Net earnings $4,413.5 million. Cash and cash equivalents $4,230.1 million.</html>',
      { headers: { 'content-type': 'text/html' } }));
  try {
    const position = { id: 65, name: 'ADP', isin: 'US0530151036', symbol: 'ADP.DE', type: 'Stock' } as AnalysisPosition;
    const result = await new PrimaryRiskResearch(path.join(folder, 'documents.json'), fetcher as unknown as typeof fetch, () => now).collect(position);
    expect(result.discoveryChecked).toBe(true);
    expect(result.gaps).toEqual([]);
    expect(result.documents[0]).toMatchObject({ period: '2026-06-30', source: { title: 'SEC 10-K 2026-06-30',
      url: 'https://www.sec.gov/Archives/edgar/data/8670/000000867026000030/adp-20260630.htm' } });
    expect(fetcher.mock.calls.some(([url]) => url === 'https://data.sec.gov/submissions/CIK0000008670.json')).toBe(true);
    expect(fetcher.mock.calls.some(([url]) => url.includes('company_tickers.json'))).toBe(false);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

it('maps Novo Nordisk B shares and ADRs to the issuer and selects the financial 6-K ahead of newer notices', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-novo-filings-'));
  const now = Date.parse('2026-10-27T10:00:00Z');
  const fetcher = jest.fn(async (url: string) => url.includes('/submissions/')
    ? new Response(JSON.stringify({ filings: { recent: {
      form: ['6-K', '6-K', '20-F'],
      accessionNumber: ['0001171843-26-005925', '0000353278-26-000023', '0000353278-26-000012'],
      primaryDocument: ['f6k_090726.htm', 'caq22026.htm', 'nvo-20251231.htm'],
      reportDate: ['2026-09-07', '2026-06-30', '2025-12-31'],
    } } }))
    : url.includes('f6k_090726.htm') ? new Response('', { status: 403 })
    : new Response('<html>Novo Nordisk A/S. Net profit was DKK 69,546 million. Cash and cash equivalents were DKK 20,000 million.</html>',
      { headers: { 'content-type': 'text/html' } }));
  try {
    for (const isin of ['DK0062498333', 'US6701002056']) {
      const position = { id: 51, name: 'Novo Nordisk', isin, symbol: isin.startsWith('DK') ? 'NOVO-B.CO' : 'NVO', type: 'Stock' } as AnalysisPosition;
      const result = await new PrimaryRiskResearch(path.join(folder, `${isin}.json`), fetcher as unknown as typeof fetch, () => now).collect(position);
      expect(result.discoveryChecked).toBe(true);
      expect(result.gaps).toEqual([]);
      expect(result.documents[0]).toMatchObject({ period: '2026-06-30', source: { title: 'SEC 6-K financial report 2026-06-30' } });
      expect(result.documents.map(document => document.source.title)).toContain('SEC 20-F 2025-12-31');
      expect(result.documents[0].source.url).toBe('https://www.sec.gov/Archives/edgar/data/353278/000035327826000023/caq22026.htm');
      if (isin === 'DK0062498333') {
        const file = path.join(folder, `${isin}.json`);
        const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        saved.submissions[0].filings.push({ title: 'SEC 6-K 2026-09-07', period: '2026-09-07',
          url: 'https://www.sec.gov/Archives/edgar/data/353278/000117184326005925/f6k_090726.htm' });
        fs.writeFileSync(file, JSON.stringify(saved));
        const reused = await new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, () => now).collect(position);
        expect(reused.gaps).toEqual([]);
        expect(reused.documents).toHaveLength(2);
      }
    }
    expect(fetcher.mock.calls.some(([url]) => url.includes('f6k_090726.htm'))).toBe(false);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

it('reloads a financial 6-K exhibit and clears the freshness warning without requiring an announcement', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-sec-exhibits-'));
  const now = Date.parse('2026-12-01T10:00:00Z');
  const position = { id: 51, name: 'JinkoSolar Holding Co Ltd DR', isin: 'US47759T1007', symbol: 'JKS', type: 'Stock' } as AnalysisPosition;
  const base = 'https://www.sec.gov/Archives/edgar/data/1481513/';
  const exhibit = base + '000110465926120431/tm2628624d1_ex99-1.htm';
  const annual = { title: 'SEC 20-F', url: base + '000110465926050737/jks-20251231x20f.htm' };
  const fetcher = jest.fn(async (url: string) => {
    if (url.includes('/submissions/')) return Response.json({ filings: { recent: {
      form: ['6-K', '6-K', '20-F'],
      accessionNumber: ['0001104659-26-120431', '0001104659-26-118304', '0001104659-26-050737'],
      primaryDocument: ['tm2628624d1_6k.htm', 'tm2628191d1_6k.htm', 'jks-20251231x20f.htm'],
      reportDate: ['2026-10-30', '2026-10-23', '2025-12-31'],
    } } });
    if (url.endsWith('tm2628624d1_6k.htm')) return new Response(
      '<a href="tm2628624d1_ex99-1.htm"><b>Jinko Holdings Announces Third Quarter 2026 Financial Results</b></a>');
    if (url.endsWith('tm2628191d1_6k.htm')) return new Response(
      '<a href="notice.htm">Jinko Holdings Schedules Release of Third Quarter 2026 Financial Results</a>');
    if (url === exhibit || url === annual.url) return new Response(
      'For the quarter ended September 30, 2026. Net loss was RMB170 million. Cash and cash equivalents were RMB20 million.');
    return new Response('', { status: 404 });
  });
  try {
    const research = new PrimaryRiskResearch(path.join(folder, 'cache.json'), fetcher as unknown as typeof fetch, () => now);
    expect(await research.checkPublicationFreshness(position, [annual])).toMatchObject({ newerReportAvailable: true });
    const loaded = await research.collect(position, undefined, [], true);
    expect(loaded.documents[0]).toMatchObject({ source: { url: exhibit }, period: '2026-09-30' });
    expect(await research.checkPublicationFreshness(position, loaded.documents.map(document => document.source)))
      .toMatchObject({ newerReportAvailable: false, publicationCheckVerified: true });
    expect(fetcher.mock.calls.some(([url]) => url.endsWith('/notice.htm'))).toBe(false);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

it('accepts only issuer-hosted product documents for the exact ISIN and keeps them for 24 hours', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-product-documents-'));
  const now = Date.parse('2026-10-22T10:00:00Z');
  const position = { id: 8, name: 'iShares Example ETF', isin: 'IE00ZZZZZZZ1', symbol: 'EXAMPLE', type: 'ETF' } as AnalysisPosition;
  const html = `<html>ISIN ${position.isin}. As of 2026-09-30. Investment objective tracks an index. Ongoing charges 0.15 percent. Securities lending and currency risk.</html>`;
  const fetcher = jest.fn(async () => new Response(html, { headers: { 'content-type': 'text/html' } }));
  try {
    const file = path.join(folder, 'documents.json');
    const hint = { title: 'iShares Example ETF', url: `https://www.ishares.com/example/${position.isin}` };
    const first = await new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, () => now).collect(position, undefined, [hint]);
    expect(first.discoveryChecked).toBe(true);
    expect(first.gaps).toEqual([]);
    expect(first.documents[0]).toMatchObject({ period: '2026-09-30' });
    expect(first.documents[0].excerpt).toContain('Ongoing charges');
    const calls = fetcher.mock.calls.length;
    const second = await new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, () => now).collect(position, undefined, [hint]);
    expect(fetcher).toHaveBeenCalledTimes(calls);
    expect(second.documents[0].hash).toBe(first.documents[0].hash);
    const wrongFetcher = jest.fn(async () => new Response(html.replaceAll(position.isin, 'IE00B4L5Y983')));
    const wrong = await new PrimaryRiskResearch(path.join(folder, 'wrong.json'), wrongFetcher as unknown as typeof fetch, () => now).collect(position, undefined, [hint]);
    expect(wrong.discoveryChecked).toBe(false);
    expect(wrong.documents).toHaveLength(0);
    expect(wrong.gaps.length).toBeGreaterThan(0);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

it('loads the dated QDVE KID and current issuer facts for the exact share class', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-qdve-documents-'));
  const now = Date.parse('2026-10-27T10:00:00Z');
  const position = { id: 64, name: 'S&P 500 Information Technology', isin: 'IE00B3WJKG14', symbol: 'QDVE.DE', type: 'ETF' } as AnalysisPosition;
  const product = '<html>ISIN IE00B3WJKG14. Anteilsklassenvermögen Per 23.Okt.2026 USD 19.506.058.168. Das Anlagerisiko ist auf bestimmte Sektoren, Länder, Währungen oder Unternehmen konzentriert. Anzahl der Positionen Per 23.Okt.2026 75. Portfolioallokation Halbleiter 40,07%. Produktstruktur Physisch. Deutsche Börse AG QDVE EUR.</html>';
  const kid = 'Key Information Document. iShares S&P 500 Information Technology Sector UCITS ETF USD Accu ISIN: IE00B3WJKG14. The Manager is authorised in Ireland and regulated by the Central Bank of Ireland. The Fund tracks the S&P 500 Capped 35/20 Information Technology Index. This document is dated 03 September 2026. Management fees and other administrative or operating costs 0.15% of the value of your investment per year. Transaction costs 0.00%. Performance fees There is no performance fee for this product. The Fund may also engage in short-term secured lending of its investments to certain eligible third parties. The manager may use financial derivative instruments. Investors buy the shares on the secondary market at the then prevailing market price. The prevailing market price at which the shares trade on the secondary market may deviate from the value of the Shares. Be aware of currency risk.';
  const fetcher = jest.fn(async (url: string) => new Response(url.includes('/literature/kiid/') ? kid : product,
    { headers: { 'content-type': url.includes('/literature/kiid/') ? 'application/pdf' : 'text/html' } }));
  try {
    const file = path.join(folder, 'documents.json');
    const oldKid = 'https://www.ishares.com/ch/professionals/en/literature/kiid/eu_priips-ishares-sp-500-information-technology-sector-ucits-etf-usd-acc-ch-ie00b3wjkg14-en.pdf';
    const result = await new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, () => now).collect(position, undefined,
      [{ title: 'Old iShares KID', url: oldKid }]);
    expect(result.gaps).toEqual([]);
    expect(result.documents).toHaveLength(2);
    expect(result.documents.map(doc => doc.period)).toEqual(['2026-10-23', '2026-09-03']);
    expect(result.documents[0].excerpt).toContain('Halbleiter 40,07%');
    expect(result.documents[0].excerpt).toContain('Das Anlagerisiko ist auf bestimmte Sektoren');
    expect(result.documents[1].excerpt).toContain('Transaction costs 0.00%');
    expect(result.documents[1].excerpt).toContain('0.15% of the value of your investment per year');
    expect(result.documents[1].excerpt).toContain('short-term secured lending');
    expect(result.documents[1].excerpt).toContain('may deviate from the value of the Shares');
    expect(result.documents[1].excerpt).toContain('regulated by the Central Bank of Ireland');
    expect(result.documents[1].source.url).toContain('siteEntryPassthrough=true');
    expect(result.documents.every(doc => doc.identity === position.isin && doc.excerptVersion === 5)).toBe(true);
    expect(fetcher.mock.calls.some(([url]) => url === oldKid)).toBe(false);
    const old = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete old.documents[0].excerptVersion;
    fs.writeFileSync(file, JSON.stringify(old));
    const calls = fetcher.mock.calls.length;
    await new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, () => now).collect(position);
    expect(fetcher.mock.calls.length).toBe(calls + 1);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

it('loads the exact VGWD KID alongside its current issuer factsheet', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-vgwd-documents-'));
  const position = { id: 72, name: 'FTSE All-World High Dividend Yield USD', isin: 'IE00B8GKDB10', symbol: 'VGWD.DE', type: 'ETF' } as AnalysisPosition;
  const product = '<html>ISIN IE00B8GKDB10. Marktwert Per 27. Okt. 2026. Anzahl Aktien 2.440. Gesamtkostenquote 0,29 %.</html>';
  const factsheet = 'Vanguard FTSE All-World High Dividend Yield UCITS ETF (USD) Distributing. IE00B8GKDB10. Data as at 30 September 2026. Top 10 approximately equals 12.9% of net assets. Number of stocks 2,440. Weighted exposure Financials 29.8%.';
  const kid = 'Key Information Document. Product: Vanguard FTSE All-World High Dividend Yield UCITS ETF (the "Fund") - (USD) Distributing Shares. IE00B8GKDB10. This Key Information Document is dated 29/09/2026. The Fund is authorised in Ireland and has been registered for sale in other EEA Member States. VGIL is authorised in EEA Member States and regulated by the Central Bank. The Fund may engage in short term secured lending of its investments to certain eligible third parties. The Fund may use derivatives in order to reduce risk or cost. Management fees and other administrative or operating costs 0.29% of the value of your investment p.a. Transaction costs 0.04% of the value of your investment per year. Performance fees There is no performance fee for this Fund.';
  const fetcher = jest.fn(async (url: string) => new Response(url.endsWith('_priipskid_en.pdf') ? kid
    : url.endsWith('_NETH_INT_EN.pdf') ? factsheet : product,
  { headers: { 'content-type': url.endsWith('.pdf') ? 'application/pdf' : 'text/html' } }));
  try {
    const documents = await new PrimaryRiskResearch(path.join(folder, 'documents.json'), fetcher as unknown as typeof fetch,
      () => Date.parse('2026-10-28T10:00:00Z')).collect(position);
    expect(documents.gaps).toEqual([]);
    expect(documents.documents).toHaveLength(3);
    expect(documents.documents.map(doc => doc.period)).toContain('2026-09-29');
    expect(documents.documents.find(doc => doc.source.url.endsWith('_priipskid_en.pdf'))?.excerpt).toContain('0.04% of the value');
    expect(documents.documents.find(doc => doc.source.url.endsWith('_priipskid_en.pdf'))?.excerpt).toContain('(USD) Distributing Shares');
    expect(documents.documents.find(doc => doc.source.url.endsWith('_priipskid_en.pdf'))?.excerpt).toContain('short term secured lending');
    expect(documents.documents.find(doc => doc.source.url.endsWith('_NETH_INT_EN.pdf'))?.excerpt).toContain('Top 10 approximately equals');
    expect(documents.documents.every(doc => doc.identity === position.isin && doc.excerptVersion === 2)).toBe(true);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

it('loads Munich Re issuer reports for its German ISIN and reuses their dated excerpts', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-munich-documents-'));
  const now = Date.parse('2026-10-22T10:00:00Z');
  const position = { id: 11, name: 'Munich Re', isin: 'DE0008430026', symbol: 'MUV2.DE', type: 'Stock' } as AnalysisPosition;
  const report = '[[PAGE 1]] Munich Re Half-Year Financial Report 2026.\n' +
    '[[PAGE 50]] Net result was 3925 EUR million. Combined ratio was 68.9 percent. Solvency ratio was 304 percent. Cash and cash equivalents were 5819 EUR million. Going concern and regulatory supervision are described.';
  const annualReport = '[[PAGE 1]] Munich Re Group Annual Report 2025. Net result was EUR 6,000 million. ' +
    `${'boilerplate '.repeat(125_001)}\n` +
    '[[PAGE 364]] Our objective in managing liquidity risk is to ensure that we are in a position to meet our payment obligations at all times. ' +
    'The use of quantitative risk criteria also ensures that sufficient liquidity is available even under adverse scenarios. ' +
    'The overview below shows the liquidity requirements arising from our financial liabilities, divided into maturity bands. ' +
    'Maturity analysis of future (undiscounted) cash flows from financial liabilities. Subordinated liabilities -7,434 -242 -301.';
  const fetcher = jest.fn(async (url: string) => new Response(url.includes('Group-Annual-Report-2025') ? annualReport : report,
    { headers: { 'content-type': 'application/pdf' } }));
  try {
    const file = path.join(folder, 'documents.json');
    const first = await new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, () => now).collect(position);
    expect(first.discoveryChecked).toBe(true);
    expect(first.gaps).toEqual([]);
    expect(first.documents).toHaveLength(4);
    expect(first.documents[0].period).toBe('2026-06-30');
    expect(first.documents[0].excerpt).toContain('Combined ratio');
    const annual = first.documents.find(doc => doc.source.url.includes('Group-Annual-Report-2025'));
    expect(annual?.excerpt).toContain('sufficient liquidity is available even under adverse scenarios');
    expect(annual?.excerpt).toMatch(/Maturity analysis of future.*Subordinated liabilities/i);
    expect(first.documents.map(doc => doc.source.url)).toEqual(knownResearchSources(position));
    expect(new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, () => now)
      .cachedStatus(position, first.documents.map(doc => doc.source))).toEqual({ loadedAt: new Date(now).toISOString(), freshnessCheckedAt: new Date(now).toISOString(), needsRefresh: false });
    expect(new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, () => now + 24 * 60 * 60 * 1000)
      .cachedStatus(position, first.documents.map(doc => doc.source)).needsRefresh).toBe(true);
    const second = await new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, () => now).collect(position);
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(second.documents.map(doc => doc.hash)).toEqual(first.documents.map(doc => doc.hash));
    const freshnessFile = path.join(folder, 'freshness.json');
    fs.copyFileSync(file, freshnessFile);
    const later = now + 25 * 60 * 60 * 1000;
    const refreshed = await new PrimaryRiskResearch(freshnessFile, fetcher as unknown as typeof fetch, () => later).collect(position, undefined, [], true);
    const sources = refreshed.documents.map(doc => doc.source);
    const restoredStatus = new PrimaryRiskResearch(freshnessFile, fetcher as unknown as typeof fetch, () => later).cachedStatus(position, sources);
    expect(restoredStatus).toMatchObject({ freshnessCheckedAt: new Date(later).toISOString(), needsRefresh: false });
    const failingFetch = jest.fn(async () => new Response('', { status: 503 }));
    await new PrimaryRiskResearch(freshnessFile, failingFetch as unknown as typeof fetch, () => later + 86400000).collect(position, undefined, [], true);
    expect(new PrimaryRiskResearch(freshnessFile, failingFetch as unknown as typeof fetch, () => later + 86400000)
      .cachedStatus(position, sources)).toMatchObject({ freshnessCheckedAt: new Date(later).toISOString(), needsRefresh: true });
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    const oldAnnual = saved.documents.find((doc: { source: { url: string } }) => doc.source.url.includes('Group-Annual-Report-2025'));
    oldAnnual.excerptVersion = 3;
    saved.version = 2;
    fs.writeFileSync(file, JSON.stringify(saved));
    const upgraded = await new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, () => now).collect(position);
    expect(fetcher).toHaveBeenCalledTimes(12);
    expect(upgraded.documents.find(doc => doc.source.url.includes('Group-Annual-Report-2025'))?.excerptVersion).toBe(11);
    const wrongFetcher = jest.fn(async () => new Response(report.replaceAll('Munich Re', 'Other Company'), { headers: { 'content-type': 'application/pdf' } }));
    const wrong = await new PrimaryRiskResearch(path.join(folder, 'wrong.json'), wrongFetcher as unknown as typeof fetch, () => now).collect(position);
    expect(wrong.discoveryChecked).toBe(false);
    expect(wrong.documents).toHaveLength(0);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

it('extracts the Lufthansa liquidity and going concern statement across PDF line breaks', () => {
  const text = `Matters of significance for the interim financial statements and going concern status
Taking into account the corporate planning and the resulting liquidity planning, the further
potential funding measures and the uncertainties about the future course of business, the
Company’s Executive Board considers the Group’s liquidity to be secure for the next 18
months. The consolidated financial statements were therefore prepared on a going
concern basis.`;
  expect(riskExcerpt(text, 'Stock', false, 'DE0008232125')).toContain('liquidity to be secure for the next 18 months. The consolidated financial statements were therefore prepared on a going concern basis.');
});

it('loads Lufthansa interim and annual reports for its verified German ISIN', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-lufthansa-documents-'));
  const now = Date.parse('2026-10-26T10:00:00Z');
  const position = { id: 18, name: 'Lufthansa', isin: 'DE0008232125', symbol: 'LHA.DE', type: 'Stock' } as AnalysisPosition;
  const report = 'Lufthansa Group 2nd Interim Report January - June 2026. Net profit/loss attributable to shareholders of Deutsche Lufthansa AG -542 EUR million. EBIT margin -0.7 percent. Cash and cash equivalents 1,799 EUR million. Opportunities and risk report.';
  const fetcher = jest.fn(async (url: string) => url.includes('financial-reports.html')
    ? new Response('<a href="/fileadmin/downloads/en/financial-reports/interims-reports/LH-QR-2026-2-e.pdf">Q2</a><a href="/fileadmin/downloads/en/financial-reports/annual-reports/LH-AR-2025-e.pdf">Annual</a>')
    : new Response(report, { headers: { 'content-type': 'application/pdf' } }));
  try {
    const file = path.join(folder, 'documents.json');
    const first = await new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, () => now).collect(position);
    expect(first.discoveryChecked).toBe(true);
    expect(first.gaps).toEqual([]);
    expect(first.documents.map(doc => doc.period)).toEqual(['2026-06-30', '2025-12-31']);
    expect(first.documents[0].excerpt).toContain('Net profit/loss attributable to shareholders');
    expect(first.documents[0].excerpt).toContain('EBIT margin');
    expect(first.documents.map(doc => doc.source.url)).toEqual(knownResearchSources(position));
    const again = await new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, () => now).collect(position);
    expect(again.documents).toHaveLength(2);
    expect(fetcher).toHaveBeenCalledTimes(4);
    const wrong = await new PrimaryRiskResearch(path.join(folder, 'wrong.json'),
      jest.fn(async (url: string) => url.includes('financial-reports.html') ? new Response('')
        : new Response(report.replaceAll('Lufthansa', 'Other Airline'), { headers: { 'content-type': 'application/pdf' } })) as unknown as typeof fetch,
      () => now).collect(position);
    expect(wrong.discoveryChecked).toBe(false);
    expect(wrong.documents).toHaveLength(0);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

it('loads Rheinmetall half-year and annual issuer reports for its verified ISIN', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-rheinmetall-documents-'));
  const now = Date.parse('2026-10-28T10:00:00Z');
  const position = { id: 77, name: 'Rheinmetall', isin: 'DE0007030009', symbol: 'RHM.DE', type: 'Stock' } as AnalysisPosition;
  const report = 'Rheinmetall AG and Rheinmetall Group. Earnings after taxes 295 EUR million. Operating result margin 15.0 percent. Cash and cash equivalents 255 EUR million. Financial liabilities and debt maturities. Update to the opportunities and risks.';
  const fetcher = jest.fn(async () => new Response(report, { headers: { 'content-type': 'application/pdf' } }));
  try {
    const file = path.join(folder, 'documents.json');
    const first = await new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, () => now).collect(position);
    expect(first.discoveryChecked).toBe(true);
    expect(first.gaps).toEqual([]);
    expect(first.documents.map(doc => doc.period)).toEqual(['2026-06-30', '2025-12-31']);
    expect(first.documents.map(doc => doc.source.url)).toEqual(knownResearchSources(position));
    expect(first.documents[0].excerpt).toContain('Earnings after taxes');
    expect(first.documents[0].excerpt).toContain('Operating result margin');
    expect(first.documents.every(doc => doc.excerptVersion === 10)).toBe(true);
    const second = await new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, () => now).collect(position);
    expect(second.documents).toHaveLength(2);
    expect(fetcher).toHaveBeenCalledTimes(2);
    const wrong = await new PrimaryRiskResearch(path.join(folder, 'wrong.json'),
      jest.fn(async () => new Response(report.replaceAll('Rheinmetall', 'Unrelated'),
        { headers: { 'content-type': 'application/pdf' } })) as unknown as typeof fetch, () => now).collect(position);
    expect(wrong.discoveryChecked).toBe(false);
    expect(wrong.documents).toHaveLength(0);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

it('uses a verified Treasury reopening when the original auction PDF is unavailable', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-treasury-bond-'));
  const position = { id: 90, name: 'US-Staatsanleihen 1,125 % bis 15.08.2040',
    isin: 'US912810SQ22', symbol: 'A281P1', type: 'Bond' } as AnalysisPosition;
  const fetcher = jest.fn(async (url: string) => {
    if (url.endsWith('/R_20200819_3.pdf')) return new Response('', { status: 503 });
    if (url.endsWith('/A_20201015_1.pdf')) return new Response('TREASURY OFFERING ANNOUNCEMENT. CUSIP Number 912810SQ2. Interest Rate 1-1/8%. Interest Payment Dates February 15 and August 15. Maturity Date August 15, 2040. Issue Date November 02, 2020.',
      { headers: { 'content-type': 'application/pdf' } });
    if (url.includes('/research-center/')) return new Response('Treasury marketable securities are direct obligations of the U.S. government that can be bought and sold in the secondary market.');
    if (url.endsWith('/marketable-securities/')) return new Response('Treasury marketable securities are backed by the full faith and credit of the United States government.');
    return new Response('To sell a Treasury marketable security before it matures, work through a bank, broker, or dealer.');
  });
  try {
    const file = path.join(folder, 'documents.json');
    const first = await new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch,
      () => Date.parse('2026-10-29T10:00:00Z')).collect(position);
    expect(first.discoveryChecked).toBe(true);
    expect(first.gaps).toEqual([]);
    expect(first.documents).toHaveLength(4);
    expect(first.documents[0].period).toBe('2020-10-15');
    expect(first.documents[0].excerpt).toContain('Interest Payment Dates February 15 and August 15');
    expect(first.documents[1].excerpt).toContain('direct obligations');
    expect(first.documents[2].excerpt).toContain('full faith and credit');
    expect(first.documents[3].excerpt).toContain('bank, broker, or dealer');
    expect(first.documents.every(document => document.identity === position.isin)).toBe(true);
    expect(first.documents.every(document => document.source.title.trim().length > 0)).toBe(true);
    const second = await new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch,
      () => Date.parse('2026-10-29T10:00:00Z')).collect(position);
    expect(second.documents).toHaveLength(4);
    expect(fetcher).toHaveBeenCalledTimes(5);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    saved.documents.find((entry: { source: { url: string } }) => entry.source.url.endsWith('/marketable-securities/')).source.title = '';
    fs.writeFileSync(file, JSON.stringify(saved));
    const repaired = await new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch,
      () => Date.parse('2026-10-29T10:00:00Z')).collect(position);
    expect(repaired.documents.every(document => document.source.title.trim().length > 0)).toBe(true);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

it('checks Treasury auction metadata by CUSIP and loads a discovered result on explicit reload', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-treasury-freshness-'));
  const position = { id: 90, name: 'US Treasury Bond', isin: 'US912810SQ22', symbol: 'A281P1', type: 'Bond' } as AnalysisPosition;
  const file = path.join(folder, 'documents.json');
  const now = () => Date.parse('2026-12-03T10:00:00Z');
  const announcement = 'A_20201015_1.pdf';
  const result = 'R_20201021_3.pdf';
  let directoryCusip = '912810SQ2';
  const fetcher = jest.fn(async (url: string) => {
    if (url.startsWith('https://api.fiscaldata.treasury.gov/')) {
      expect(new URL(url).searchParams.get('filter')).toBe('cusip:eq:912810SQ2');
      return Response.json({ data: [{ cusip: directoryCusip, auction_date: '2020-10-21',
        pdf_filenm_announcemt: announcement, pdf_filenm_comp_results: result }] });
    }
    if (url.endsWith('.pdf')) return new Response('Treasury Bond. CUSIP Number 912810SQ2. Interest Rate 1-1/8%. Maturity Date August 15, 2040.',
      { headers: { 'content-type': 'application/pdf' } });
    return new Response('Treasury marketable securities can be sold before maturity through a broker.');
  });
  try {
    const research = new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, now);
    const initial = await research.collect(position);
    const sources = initial.documents.map(document => document.source);
    expect(research.publicationStatus(position, sources)).toMatchObject({ freshnessSupported: true, freshnessDue: true });
    fetcher.mockClear();
    expect(await research.checkPublicationFreshness(position, sources)).toMatchObject({
      freshnessMethod: 'treasury-auctions', newerReportAvailable: true,
      discoveredReports: [{ url: expect.stringMatching(new RegExp(result + '$')), title: expect.stringContaining('Auktionsergebnis') }],
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    directoryCusip = '912810TE8';
    await expect(research.checkPublicationFreshness(position, sources)).rejects.toThrow('keine eindeutigen Daten zur CUSIP');
    expect(research.publicationStatus(position, sources)).toMatchObject({ freshnessCheckSucceeded: false, newerReportAvailable: true });

    directoryCusip = '912810SQ2';
    const restarted = new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, now);
    const refreshed = await restarted.collect(position, undefined, [], true);
    expect(refreshed.gaps).toEqual([]);
    expect(refreshed.documents).toEqual(expect.arrayContaining([expect.objectContaining({ period: '2020-10-21',
      source: expect.objectContaining({ title: expect.stringContaining('Auktionsergebnis') }) })]));
    const refreshedSources = refreshed.documents.map(document => document.source);
    expect(await restarted.checkPublicationFreshness(position, refreshedSources)).toMatchObject({
      freshnessDue: false, publicationCheckVerified: true, newerReportAvailable: false,
    });
    expect(restarted.reuseCached(position, refreshedSources)?.documents).toHaveLength(refreshedSources.length);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

it('prefers a newly published Lufthansa interim report from the issuer index', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-lufthansa-new-report-'));
  const now = Date.parse('2026-11-04T10:00:00Z');
  const position = { id: 18, name: 'Lufthansa', isin: 'DE0008232125', symbol: 'LHA.DE', type: 'Stock' } as AnalysisPosition;
  const report = 'Lufthansa Group. Net profit/loss -100 EUR million. EBIT margin -0.2 percent.';
  const fetcher = jest.fn(async (url: string) => url.includes('financial-reports.html')
    ? new Response('<a href="/fileadmin/downloads/en/financial-reports/interims-reports/LH-QR-2026-3-e.pdf">Q3</a>')
    : new Response(report, { headers: { 'content-type': 'application/pdf' } }));
  try {
    const result = await new PrimaryRiskResearch(path.join(folder, 'documents.json'), fetcher as unknown as typeof fetch, () => now).collect(position);
    expect(result.documents[0].period).toBe('2026-09-30');
    expect(result.documents[0].source.url).toContain('LH-QR-2026-3-e.pdf');
    expect(result.discoveryChecked).toBe(true);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

it('loads only verified Arbor Metals filing copies for its Canadian ISIN', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-arbor-documents-'));
  const now = Date.parse('2026-10-26T10:00:00Z');
  const position = { id: 19, name: 'Arbor Metals', isin: 'CA03880B1040', symbol: 'CA03880B1040.SG', type: 'Stock' } as AnalysisPosition;
  const fetcher = jest.fn(async (url: string) => new Response(`ARBOR METALS CORP. ${url.includes('2026-02-21') ? 'October 31, 2025' : 'April 30, 2026'}. Net income (loss) (420,586) CAD. Cash and cash equivalents 716,380 CAD. Material uncertainty may cast significant doubt upon the Company ability to continue as a going concern.`,
    { headers: { 'content-type': 'application/pdf' } }));
  try {
    const file = path.join(folder, 'documents.json');
    const result = await new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, () => now).collect(position);
    expect(result.discoveryChecked).toBe(true);
    expect(result.gaps).toEqual([]);
    expect(result.documents.map(doc => doc.period)).toEqual(['2026-04-30', '2026-04-30', '2025-10-31']);
    expect(result.documents[0].excerpt).toContain('Material uncertainty');
    expect(result.documents.map(doc => doc.source.url)).toEqual(knownResearchSources(position).filter(url => url.includes('cdn.financialreports.eu')));
    const again = await new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, () => now).collect(position);
    expect(again.documents).toHaveLength(3);
    expect(fetcher).toHaveBeenCalledTimes(3);
    const wrong = await new PrimaryRiskResearch(path.join(folder, 'wrong.json'),
      jest.fn(async () => new Response('OTHER METALS CORP. April 30, 2026. October 31, 2025. Cash 1,000.',
        { headers: { 'content-type': 'application/pdf' } })) as unknown as typeof fetch, () => now).collect(position);
    expect(wrong.discoveryChecked).toBe(false);
    expect(wrong.documents).toHaveLength(0);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

it('prioritizes Munich Re disclosures about actual legal and regulatory proceedings', () => {
  const legal = 'Legal risks As part of the normal course of business, Munich Re companies are involved in court, regulatory and arbitration proceedings in various countries. The outcome of those proceedings is neither certain nor predictable. However, we believe that none will have a significant negative effect on Munich Re.';
  const text = `Munich Re Group Annual Report 2025. ${'Regulatory supervision is monitored. '.repeat(200)} ${legal}`;
  const excerpt = riskExcerpt(text, 'Stock', true);
  expect(excerpt).toContain('involved in court, regulatory and arbitration proceedings');
  expect(excerpt).toContain('none will have a significant negative effect');
  const halfYear = riskExcerpt('Munich Re Half-Year Financial Report 2026. The statements relating to opportunities and risks as presented in the Munich Re Group Annual Report 2025 apply unchanged. Munich Re continues to enjoy a very solid capital base.', 'Stock', true);
  expect(halfYear).toContain('apply unchanged');
  const liquidity = riskExcerpt('Munich Re. Our objective in managing liquidity risk is to ensure that we are in a position to meet our payment obligations at all times. The use of quantitative risk criteria also ensures that sufficient liquidity is available even under adverse scenarios. The overview below shows the liquidity requirements arising from our financial liabilities, divided into maturity bands.', 'Stock', true);
  expect(liquidity).toContain('adverse scenarios');
  expect(liquidity).toContain('maturity bands');
});

it('retains Rheinmetall earnings, liquidity and risk conclusions in a long report', () => {
  const report = `Rheinmetall Group. ${'General financial risk and cash management information. '.repeat(900)}
    Earnings after taxes 295 EUR million for the first half of 2026.
    Operating result margin 15.0 percent for the first half of 2026.
    Cash and cash equivalents 255 EUR million at June 30, 2026.
    Net financial debt 2,722 EUR million at June 30, 2026.
    There are no existential risks to the Rheinmetall Group.
    The opportunities and risks relating to the expected development of the Rheinmetall Group are described in the annual report.`;
  const excerpt = riskExcerpt(report, 'Stock', false, 'DE0007030009');
  expect(excerpt.length).toBeLessThanOrEqual(18000);
  expect(excerpt).toContain('Earnings after taxes 295');
  expect(excerpt).toContain('Operating result margin 15.0');
  expect(excerpt).toContain('Cash and cash equivalents 255');
  expect(excerpt).toContain('Net financial debt 2,722');
  expect(excerpt).toContain('There are no existential risks');
});

it('extracts issuer net earnings and reported operating margin from SEC filings', () => {
  const filing = `<html><body><h2>Condensed Consolidated Statements of Earnings</h2>
    <p>For the Six Months Ended June 30, 2026</p>
    <table><tr><td>Net revenues</td><td>$</td><td>19,435</td></tr>
    <tr><td>Operating income</td><td>$</td><td>2,754</td></tr>
    <tr><td>Net earnings attributable to Mondelēz International</td><td>$</td><td>2,108</td></tr></table>
    <p>Operating income margin increased from 10.1% in the first six months of 2025 to 14.2% in the first six months of 2026.</p></body></html>`;
  const excerpt = riskExcerpt(filing);
  expect(excerpt).toContain('Net earnings attributable to Mondelēz International');
  expect(excerpt).toContain('2,108');
  expect(excerpt).toContain('Operating income margin increased');
  expect(excerpt).toContain('14.2%');
});

it('prioritizes a current SEC filing conclusion about material legal impact', () => {
  const filing = `<html><p>${'Regulatory matters are described. '.repeat(80)}</p><p>At present we believe that the ultimate outcome of these legal proceedings and regulatory and governmental matters, individually and in the aggregate, will not materially harm our financial position, results of operations or cash flows. However, legal proceedings and regulatory and governmental matters are subject to inherent uncertainties, and unfavorable resolutions could involve substantial fines.</p></html>`;
  const excerpt = riskExcerpt(filing);
  expect(excerpt).toContain('will not materially harm our financial position');
  expect(excerpt).toMatch(/unfavorable resolutions could involve substantial fines/i);
});

it('retains the period and units preceding an earnings table row', () => {
  const filing = `<p>Consolidated Statements of Operations (in millions)
    Year Ended December 31, Nine Months Ended September 30, 2025 2026</p>
    <p>${'Other financial statement rows. '.repeat(12)}</p>
    <p>Net loss $ (25,107) $ (104,039)</p>`;
  const excerpt = riskExcerpt(filing);
  expect(excerpt).toContain('Nine Months Ended September 30');
  expect(excerpt).toContain('(in millions)');
  expect(excerpt).toContain('Net loss $ (25,107) $ (104,039)');
});

it('retains dated liquidity outlook and regulatory context beyond early generic risk mentions', () => {
  const filing = `<p>${'Liquidity and regulatory boilerplate. '.repeat(500)}</p>
    <p>We believe our existing available cash and cash equivalents and short-term investments,
    together with cash generated from sales and amounts available under our credit facility,
    will be sufficient to support operating requirements for at least the next 12 months from the date of this prospectus.</p>
    <p>We are subject to rapidly evolving laws, regulations, and governmental review across multiple jurisdictions.</p>`;
  const excerpt = riskExcerpt(filing);
  expect(excerpt).toContain('the next 12 months from the date of this prospectus');
  expect(excerpt).toContain('subject to rapidly evolving laws, regulations');
});

it('retains dated credit maturity and contractual obligations beyond generic risk mentions', () => {
  const filing = `<p>${'Ordinary liquidity and debt risk. '.repeat(500)}</p>
    <p>The credit agreement provides revolving commitments of $15 billion and extended the maturity to September 2031, subject to earlier maturity under certain conditions.</p>
    <p>The following table summarizes our contractual obligations as of September 30, 2026: Payments due by year, in millions: 2027 $29,165; 2028 $44,357.</p>`;
  const excerpt = riskExcerpt(filing);
  expect(excerpt).toContain('extended the maturity to September 2031');
  expect(excerpt).toContain('contractual obligations as of September 30, 2026');
  expect(excerpt).toContain('2027 $29,165');
});

it('keeps debt maturity together with the later reporting date and outstanding amount', () => {
  const filing = `<p>${'Other financial report text. '.repeat(500)}</p>
    <p>The remaining rollover note has a principal amount of approximately $2.2 billion, maturing in March 2034.
    ${'The conversion conditions are described here. '.repeat(6)}
    As of September 30, 2026 (unaudited), the note remained outstanding with a principal amount of $2.2 billion.</p>`;
  const excerpt = riskExcerpt(filing);
  expect(excerpt).toContain('maturing in March 2034');
  expect(excerpt).toContain('As of September 30, 2026');
  expect(excerpt).toContain('remained outstanding with a principal amount');
});

it('keeps Mondelēz current debt and the legal materiality conclusion in the primary excerpt', () => {
  const filing = `<html><table><tr><td>Short-term borrowings</td><td>2,327</td></tr>
    <tr><td>Current portion of long-term debt</td><td>2,663</td></tr></table>
    <p>At present we believe that the ultimate outcome of these legal proceedings and regulatory and governmental matters, individually and in the aggregate, will not materially harm our financial position, results of operations or cash flows.</p>
    <p>Unfavorable resolutions could involve substantial fines.</p></html>`;
  const excerpt = riskExcerpt(filing, 'Stock', false, 'US6092071058');
  expect(excerpt).toMatch(/Current portion of long-term debt\s+2,663/);
  expect(excerpt).toContain('will not materially harm our financial position');
  expect(excerpt).toMatch(/unfavorable resolutions could involve substantial fines/i);
});

it('retains McDonalds maturity schedule and conditional capital-flow wording in filing excerpts', () => {
  const filing = `<html><p>${'Ordinary filing text. '.repeat(1200)}</p>
    <p>Aggregate maturities for 2025 debt balances, before fair value adjustments and deferred debt costs, are as follows (in millions): 2026–$0; 2027–$3,201; 2028–$5,166.</p>
    <p>Our operations may also be impacted by regulations affecting capital flows, financial markets or financial institutions, which can limit our ability to manage and deploy our liquidity or increase our funding costs. Any such events could have a material adverse effect on our business.</p></html>`;
  const excerpt = riskExcerpt(filing);
  expect(excerpt).toContain('2027–$3,201');
  expect(excerpt).toContain('may also be impacted by regulations affecting capital flows');
  expect(excerpt).toContain('Any such events could have a material adverse effect');
});

it('retains Novo Nordisks current borrowings and twelve-month funding statement', () => {
  const filing = `<html><p>${'Other report text. '.repeat(1200)}</p>
    <p>DKK million 30 Jun 2026 31 Dec 2025 Borrowings, non-current (121,794) (118,941) Borrowings, current (18,333) (12,017) Add-back of lease liabilities 8,622 8,572 Cash at bank 44,482 26,464.</p>
    <p>Novo Nordisk believes its financial resources are sufficient to meet its requirements for at least the next 12 months.</p></html>`;
  const excerpt = riskExcerpt(filing);
  expect(excerpt).toContain('Borrowings, current (18,333)');
  expect(excerpt).toContain('Cash at bank 44,482');
  expect(excerpt).toContain('financial resources are sufficient');
});

it('rebuilds cached stock excerpts created before the earnings and margin extraction update', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-stock-excerpt-'));
  const now = Date.parse('2026-10-26T10:00:00Z');
  const position = { id: 17, name: 'Mondelez', isin: 'US6092071058', symbol: 'MDLZ', type: 'Stock' } as AnalysisPosition;
  const fetcher = jest.fn(async (url: string) => url.includes('/submissions/')
    ? new Response(JSON.stringify({ filings: { recent: { form: ['10-Q'], accessionNumber: ['0001628280-26-050179'],
      primaryDocument: ['mdlz-20260630.htm'], reportDate: ['2026-06-30'] } } }))
    : new Response('<html>Net earnings attributable to Mondelez International $ 2,108. Operating income margin 14.2%.</html>'));
  try {
    const file = path.join(folder, 'documents.json');
    const research = new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, () => now);
    const first = await research.collect(position);
    expect(first.documents[0].excerptVersion).toBe(10);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete saved.documents[0].excerptVersion;
    saved.documents[0].excerpt = 'Old excerpt';
    fs.writeFileSync(file, JSON.stringify(saved));
    const second = await new PrimaryRiskResearch(file, fetcher as unknown as typeof fetch, () => now).collect(position);
    expect(second.documents[0].excerpt).toContain('Net earnings attributable');
    expect(second.documents[0].excerptVersion).toBe(10);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
});

it('extracts lending and derivative evidence even when fund supervision appears first', () => {
  const text = 'ISIN IE00B3WJKG14. Die Verwaltungsgesellschaft ist in Irland zugelassen und wird reguliert. ' + 'Andere Angaben. '.repeat(100)
    + 'Der Fonds kann auch kurzfristige besicherte Ausleihungen seiner Anlagen an bestimmte berechtigte Dritte vornehmen. '
    + 'Die Anlageverwaltungsgesellschaft kann derivative Finanzinstrumente einsetzen.';
  const excerpt = riskExcerpt(text, 'ETF', false, 'IE00B3WJKG14');
  expect(excerpt).toContain('kurzfristige besicherte Ausleihungen');
  expect(excerpt).toContain('derivative Finanzinstrumente');
});
