export type FilingsDiagnostic = {
  isin: string;
  count: number | null;
  more: boolean;
  reports: { title: string; type: string; fiscalYear: string; fiscalPeriod: string; periodEnd: string; released: string; url: string; sourceUrl: string; identity: string }[];
};

/** The results are observations, not proof that the provider covers every report. */
export async function inspectFilings(isin: string, key: string, requestFetch: typeof fetch): Promise<FilingsDiagnostic> {
  if (!/^[A-Z]{2}[A-Z0-9]{9}[0-9]$/.test(isin)) throw new Error('Bitte eine gültige ISIN auswählen.');
  const query = new URLSearchParams({ company_isin: isin, types: '10-K,10-K-ESEF,IR,ER', page_size: '100', view: 'full', ordering: '-release_datetime' });
  const response = await requestFetch(`https://api.financialreports.eu/filings/?${query}`, {
    headers: { 'X-API-Key': key, Accept: 'application/json' }, signal: AbortSignal.timeout(20000), redirect: 'error',
  });
  if (!response.ok) throw new Error(`FinancialFilings-Abfrage fehlgeschlagen (HTTP ${response.status}).`);
  const payload = await response.json();
  if (!Array.isArray(payload?.results)) throw new Error('Die Antwort des Berichtsverzeichnisses ist ungültig.');
  const value = (x: unknown) => typeof x === 'string' ? x.slice(0, 1000) : '';
  return { isin, count: Number.isInteger(payload.count) ? payload.count : null, more: !!payload.next,
    reports: payload.results.slice(0, 100).map((row: any) => ({
      title: value(row.title), type: value(row.filing_type?.code), fiscalYear: Number.isInteger(row.fiscal_year) ? String(row.fiscal_year) : '', fiscalPeriod: value(row.fiscal_period),
      periodEnd: value(row.period_ending_date), released: value(row.release_datetime), url: value(row.document_url ?? row.document),
      sourceUrl: value(row.source_url),
      identity: Array.isArray(row.company?.isins) ? (row.company.isins.some((item: unknown) => typeof item === 'string' && item.toUpperCase() === isin) ? 'ISIN bestätigt' : 'ISIN stimmt nicht überein') : 'ISIN in Antwort nicht enthalten',
    })) };
}
