/** @jest-environment node */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDeterministicOnlineResearchProvider } from './deterministicOnlineResearch';
import type { AnalysisPosition } from './portfolioAnalysis';

const position = { id: 7, name: 'Example AG', symbol: 'EXA.DE', isin: 'DE000EXAMPLE', type: 'Stock', shares: 4,
  price: 10, currency: 'EUR', costBasis: 20, dividendsEarned: 0, realizedGainLoss: 0 } as AnalysisPosition;

it('performs a deterministic identifier search, validates links and reuses its 24-hour cache', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-online-research-'));
  const file = path.join(dir, 'cache.json');
  const search = jest.fn().mockResolvedValue({ news: [
    { title: 'Quarterly update', publisher: 'Issuer News', link: 'https://example.com/update', providerPublishTime: new Date('2026-10-18T10:00:00Z') },
    { title: 'Unsafe result', publisher: 'Bad', link: 'javascript:alert(1)' },
  ] });
  try {
    const provider = createDeterministicOnlineResearchProvider({ search }, { cacheFile: file, now: () => Date.parse('2026-10-19T10:00:00Z') });
    const first = await provider(position);
    const second = await provider(position);
    expect(search).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledWith('EXA.DE DE000EXAMPLE Example AG', expect.objectContaining({ newsCount: 5, enableFuzzyQuery: false }));
    expect(first.cacheStatus).toBe('fresh');
    expect(second).toEqual({ ...first, cacheStatus: 'reused' });
    expect(first.sources).toContainEqual(expect.objectContaining({ title: expect.stringContaining('Quarterly update'), url: 'https://example.com/update' }));
    expect(first.sources.some(source => source.url.startsWith('javascript:'))).toBe(false);
    expect(first.text).toContain('nicht semantisch als Tatsachen oder Empfehlungen interpretiert');
    expect(fs.existsSync(file)).toBe(true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it('labels different known sources by their actual addresses without claiming they are primary sources', async () => {
  const arbor = { ...position, id: 12, name: 'Arbor Metals', isin: 'CA03880B1040', symbol: 'CA03880B1040.SG' };
  const provider = createDeterministicOnlineResearchProvider({ search: jest.fn().mockResolvedValue({ news: [] }) });
  const result = await provider(arbor);
  const known = result.sources.filter(source => source.title.startsWith('Bekannter Recherchelink:'));
  expect(known).toHaveLength(9);
  expect(new Set(known.map(source => source.title)).size).toBe(9);
  expect(known.find(source => source.url.includes('finance.yahoo.com'))?.title).not.toContain('Primärquelle');
  expect(known.find(source => source.url.includes('financialreports.eu'))?.title).toContain('financialreports.eu/financialreports/');
});

it('refreshes source versions when a search is repeated and keeps them when reusing the search cache', async () => {
  const url = 'https://example.com/update';
  const historyUrl = 'https://finance.yahoo.com/quote/EXA.DE/history/';
  const historyVersion = { url: historyUrl, fingerprint: 'history-v1' };
  const readSourceVersion = jest.fn(async (address: string) => address === url ? { url, fingerprint: 'v1' }
    : address === historyUrl ? historyVersion : undefined);
  const provider = createDeterministicOnlineResearchProvider({
    search: jest.fn().mockResolvedValue({ news: [{ title: 'Quarterly update', link: url }] }),
  }, { readSourceVersion });
  const first = await provider(position);
  expect(first.sourceVersions).toEqual({ [url]: { url, fingerprint: 'v1' }, [historyUrl]: historyVersion });
  readSourceVersion.mockClear();
  expect((await provider(position)).sourceVersions).toEqual(first.sourceVersions);
  expect(readSourceVersion).not.toHaveBeenCalled();
  readSourceVersion.mockImplementation(async address => address === url ? { url, fingerprint: 'v2' } : undefined);
  expect((await provider(position, { forceRefresh: true })).sourceVersions).toEqual({ [url]: { url, fingerprint: 'v2' } });
});

it('updates legacy source labels when returning cached research without making a search', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-online-legacy-'));
  const file = path.join(dir, 'cache.json');
  const search = jest.fn().mockResolvedValue({ news: [] });
  const clock = Date.parse('2026-10-19T10:00:00Z');
  const arbor = { ...position, id: 12, name: 'Arbor Metals', isin: 'CA03880B1040', symbol: 'CA03880B1040.SG' };
  try {
    await createDeterministicOnlineResearchProvider({ search }, { cacheFile: file, now: () => clock })(arbor);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    data.entries[0][1].sources[0].title = 'Bekannte Primärquelle für Arbor Metals';
    fs.writeFileSync(file, JSON.stringify(data));
    search.mockClear();
    const result = await createDeterministicOnlineResearchProvider({ search }, { cacheFile: file, now: () => clock })(arbor);
    expect(result.cacheStatus).toBe('reused');
    expect(result.sources[0].title).toContain('arbormetalscorp.com');
    expect(search).not.toHaveBeenCalled();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it('keeps deterministic source links and reports the gap when the online search fails', async () => {
  const search = jest.fn().mockRejectedValue(new Error('offline'));
  const provider = createDeterministicOnlineResearchProvider({ search });
  const result = await provider(position);
  expect(result.searchStatus).toBe('failed');
  expect(result.newsCount).toBe(0);
  expect(result.sources).toContainEqual(expect.objectContaining({ url: 'https://finance.yahoo.com/quote/EXA.DE/history/' }));
  expect(result.text).toContain('Nachrichtensuche ist fehlgeschlagen');
  await provider(position);
  expect(search).toHaveBeenCalledTimes(4);
});

it('omits the three excluded links for the Apollo share class from new searches', async () => {
  const excludedLink = 'https://www.apollo.com/agpm-eltif';
  const search = jest.fn().mockResolvedValue({ news: [{ title: 'Produktseite', link: excludedLink }] });
  const provider = createDeterministicOnlineResearchProvider({ search });
  const result = await provider({ ...position, name: 'Apollo A2 UNH', isin: 'LU3170240538', symbol: 'A41HPL', type: 'Fund' });

  expect(result.sources.map(source => source.url)).toEqual([
    'https://www.francetransactions.com/IMG/pdf/dic-apollo-private-equity.pdf',
  ]);
  expect(result.newsCount).toBe(0);
  expect(result.text).toContain('1 HTTPS-Links erfasst');
});

it('retries by name when the full search fails and uses the successful response', async () => {
  const search = jest.fn().mockRejectedValueOnce(new Error('provider failure')).mockResolvedValueOnce({ news: [
    { title: 'News', link: 'https://example.com/news' },
  ] });
  const result = await createDeterministicOnlineResearchProvider({ search })(position);
  expect(search.mock.calls.map(call => call[0])).toEqual(['EXA.DE DE000EXAMPLE Example AG', 'Example AG']);
  expect(result).toMatchObject({ searchStatus: 'completed', newsCount: 1 });
});

it('reports a failed name fallback without claiming that the first search failed', async () => {
  const search = jest.fn().mockResolvedValueOnce({ news: [] }).mockRejectedValueOnce(new Error('provider failure'));
  const result = await createDeterministicOnlineResearchProvider({ search })(position);
  expect(result).toMatchObject({ searchStatus: 'failed', failureReason: 'provider', failureStage: 'fallback' });
  expect(result.text).toContain('erste Suche lieferte keine nutzbaren Nachrichten');
});

it('uses independently validated news when Yahoo rejects an unrelated response schema field', async () => {
  const error = Object.assign(new Error('Failed Yahoo Schema validation'), { name: 'FailedYahooValidationError', result: { news: [
    { title: 'Nachricht', link: 'https://example.com/news', providerPublishTime: 1795600000 },
    { title: 'Unsicher', link: 'javascript:alert(1)' }, null,
  ] } });
  const result = await createDeterministicOnlineResearchProvider({ search: jest.fn().mockRejectedValue(error) })(position);
  expect(result).toMatchObject({ searchStatus: 'completed', newsCount: 1 });
  expect(result.sources).toContainEqual(expect.objectContaining({ url: 'https://example.com/news', title: expect.stringContaining('2026-11-25') }));
  expect(result.sources.some(source => source.url.startsWith('javascript:'))).toBe(false);
});

it('does not report a successful empty search when all returned news is malformed', async () => {
  const result = await createDeterministicOnlineResearchProvider({ search: jest.fn().mockResolvedValue({ news: [{ title: 'Invalid', link: 'javascript:alert(1)' }] }) })(position);
  expect(result).toMatchObject({ searchStatus: 'failed', failureReason: 'provider' });
});

it('retries by name when the full identifier query yields no usable news', async () => {
  const search = jest.fn().mockResolvedValueOnce({ news: [] }).mockResolvedValueOnce({ news: [
    { title: 'News', publisher: 'Publisher', link: 'https://example.com/news' },
  ] });
  const result = await createDeterministicOnlineResearchProvider({ search })(position);
  expect(search.mock.calls.map(call => call[0])).toEqual(['EXA.DE DE000EXAMPLE Example AG', 'Example AG']);
  expect(result.newsCount).toBe(1);
  expect(result.sources).toContainEqual(expect.objectContaining({ url: 'https://example.com/news' }));
  expect(result.text).toContain('und "Example AG"');
});
