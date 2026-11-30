import { inspectFilings } from './filingsDiagnostic';

beforeAll(() => { if (!AbortSignal.timeout) AbortSignal.timeout = () => new AbortController().signal; });

it('reads report metadata without treating a missing or mismatched ISIN as confirmed', async () => {
  const fetcher = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ count: 2, next: 'next', results: [
    { title: 'Q3', filing_type: { code: 'IR' }, fiscal_period: 'Q3', period_ending_date: '2026-09-30', release_datetime: '2026-11-05', document_url: 'https://example.com/q3.pdf', company: { isins: ['DE0007030009'] } },
    { title: 'Annual', company: { isins: ['DE0000000000'] } },
  ] }) });
  const result = await inspectFilings('DE0007030009', 'private-key', fetcher);
  expect(result).toMatchObject({ count: 2, more: true, reports: [
    { title: 'Q3', type: 'IR', fiscalPeriod: 'Q3', periodEnd: '2026-09-30', identity: 'ISIN bestätigt' },
    { title: 'Annual', periodEnd: '', identity: 'ISIN stimmt nicht überein' },
  ] });
  expect(fetcher.mock.calls[0][0]).toContain('company_isin=DE0007030009');
  expect(fetcher.mock.calls[0][1].headers['X-API-Key']).toBe('private-key');
});

it('reports failed requests without exposing response contents', async () => {
  await expect(inspectFilings('DE0007030009', 'secret', jest.fn().mockResolvedValue({ ok: false, status: 403 })))
    .rejects.toThrow('HTTP 403');
});
