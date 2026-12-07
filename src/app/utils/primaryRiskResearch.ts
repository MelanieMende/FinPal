import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { AnalysisPosition, AnalysisSource } from './portfolioAnalysis';
import { bitcoinMiCarSource, bitcoinMiningPoolSource, bitcoinPrimarySources, cryptoServiceProviderEvidence, cryptoServiceRuleEvidence, germanPrivateCryptoTaxSources,
  isBitcoinResearchPosition, knownResearchSources } from './portfolioResearch';
import { TradeRepublicContractDocumentStore } from './tradeRepublicContractDocuments';
import { TradeRepublicSessionRequiredError } from './tradeRepublicSession';
import { managementLiquidityOutlook, operatingLiquidityOutlook, workingCapitalLiquidityOutlook } from './assetRiskPolicy';

export interface RiskDocument {
  source: AnalysisSource;
  excerpt: string;
  hash: string;
  fetchedAt: number;
  freshnessCheckedAt?: number;
  period: string | null;
  identity?: string;
  excerptVersion?: number;
  sourceProvider?: 'financialfilings-period' | 'trade-republic-kid';
  evidenceContextVersion?: number;
}
export interface RiskDocumentSet {
  documents: RiskDocument[];
  discoveryChecked: boolean;
  gaps: string[];
  reviewContext?: {
    custody?: import('./investorFacts').CustodyFact;
    product?: NonNullable<import('./investorFacts').ResolvedTaxContext['product']>;
    productConfirmation?: 'broker-data' | 'investor-confirmed';
    bitcoinProductDocumentsReview?: import('./investorFacts').BitcoinProductDocumentsReview;
    taxResidencies?: import('./investorFacts').InvestorContext['taxResidencies'];
  };
}

const DAY = 24 * 60 * 60 * 1000;
const MAX_BYTES = 16_000_000;
const MAX_DOCUMENTS = 4;
/** iShares embeds the product document directory as HTML-escaped JSON. */
function iSharesDirectory(html: string, isin: string): AnalysisSource[] {
  const decoded = html.replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'");
  const entries: Array<{ label: string; material: string; url: string }> = [];
  for (const match of decoded.matchAll(/\{"label":"[^{}]*?"\}/g)) {
    try {
      const value = JSON.parse(match[0]);
      if (typeof value.label === 'string' && typeof value.url === 'string' && typeof value.material === 'string') entries.push(value);
    } catch { /* Ignore unrelated or malformed embedded data. */ }
  }
  const kid = entries.find(entry => entry.material === 'EUPRIIP' && entry.url.toUpperCase().includes(isin));
  const prospectus = entries.find(entry => entry.material === 'Prospectus' && /-prospectus-de-de\.pdf$/i.test(entry.url));
  const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const issuer = prospectus?.url.match(/\/([^/]+)-prospectus-de-de\.pdf$/i)?.[1];
  const annuals = entries.flatMap(entry => {
    const date = /-(\d{1,2})-([a-z]{3})-(\d{2,4})\.pdf$/i.exec(entry.url);
    if (entry.material !== 'Annual Report' || !date || !issuer || !entry.url.toLowerCase().includes(`/${issuer.toLowerCase()}-annual-report-`)) return [];
    const month = months.indexOf(date[2].toLowerCase());
    if (month < 0) return [];
    const year = Number(date[3]) < 100 ? 2000 + Number(date[3]) : Number(date[3]);
    const timestamp = Date.UTC(year, month, Number(date[1]));
    if (new Date(timestamp).getUTCDate() !== Number(date[1])) return [];
    return [{ entry, timestamp }];
  }).sort((a, b) => b.timestamp - a.timestamp);
  if (!kid || !prospectus || !annuals.length) throw new Error('Das iShares-Dokumentenverzeichnis ist unvollständig oder nicht eindeutig zugeordnet.');
  return [kid, prospectus, annuals[0].entry].map(entry => {
    if (!/^documents\/(?:kiid|prospectus|annual-report)\/[a-z0-9._-]+\.pdf$/i.test(entry.url))
      throw new Error('Ungültiger iShares-Dokumentenlink.');
    return { title: entry.label, url: `https://www.ishares.com/gls-download/literature/${entry.url.slice('documents/'.length)}` };
  });
}
function iSharesProductPage(sources: AnalysisSource[]): string | undefined {
  return sources.map(source => source.url).find(url => {
    try { const parsed = new URL(url); return parsed.protocol === 'https:' && parsed.hostname === 'www.ishares.com'
      && !parsed.username && !parsed.password && /\/produkte\/\d+(?:\/|$)/i.test(parsed.pathname); } catch { return false; }
  });
}
/** Read only the product's own document links and require its exact share-class ISIN. */
function vanguardDirectory(html: string, isin: string): AnalysisSource[] {
  const identity = /<meta\s+name="isin"\s+content="([A-Z0-9]{12})"/i.exec(html)?.[1];
  if (!identity || identity.toUpperCase() !== isin) throw new Error('Vanguard-Anteilsklasse nicht eindeutig zugeordnet.');
  const entries: AnalysisSource[] = [];
  for (const match of html.matchAll(/<europe-core-document-link\b[^>]*>([\s\S]*?)<\/europe-core-document-link>/gi)) {
    const href = /<a\b[^>]*\bhref="([^"]+)"/i.exec(match[1])?.[1]?.replace(/&amp;/g, '&');
    const label = /<span\b[^>]*>([^<]+)<\/span>/i.exec(match[1])?.[1]?.trim();
    if (!href || !label) continue;
    try {
      const url = new URL(href);
      if (url.protocol !== 'https:' || url.hostname !== 'fund-docs.vanguard.com' || url.username || url.password || !/\.pdf$/i.test(url.pathname)) continue;
      entries.push({ title: label, url: url.origin + url.pathname });
    } catch { /* Ignore malformed links. */ }
  }
  const select = (pattern: RegExp) => entries.filter(entry => pattern.test(entry.title));
  const kid = select(/^(?:Basisinformationsblatt|KID|PRIIPs? KID|Key Information Document)$/i)
    .filter(entry => new URL(entry.url).pathname.toUpperCase().includes(isin));
  const prospectus = select(/^(?:Prospekt|Verkaufsprospekt|Prospectus)$/i);
  const annual = select(/^(?:Jahresbericht|Annual report)$/i);
  const interim = select(/^(?:Halbjahresbericht|Zwischenbericht|Interim report|Semi.?annual report)$/i);
  if (kid.length !== 1 || prospectus.length !== 1 || annual.length !== 1 || interim.length !== 1)
    throw new Error('Das Vanguard-Dokumentenverzeichnis ist unvollständig oder nicht eindeutig zugeordnet.');
  return [kid[0], prospectus[0], annual[0], interim[0]];
}
function vanguardProductPage(sources: AnalysisSource[]): string | undefined {
  return sources.map(source => source.url).find(value => {
    try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password
      && (url.hostname === 'global.vanguard.com' || url.hostname === 'www.vanguard.co.uk')
      && /\/(?:investment-products|product)\/(?:etf|fund)\//i.test(url.pathname); } catch { return false; }
  });
}
function logSpaceX(step: string, details: Record<string, string | number | boolean | null> = {}) {
  console.info('[primary-risk:spacex]', JSON.stringify({ step, at: new Date().toISOString(), ...details }));
}
function safeSource(url: string): string {
  try { const parsed = new URL(url); return `${parsed.host}${parsed.pathname}`; }
  catch { return 'invalid-source'; }
}
async function readResponseBuffer(response: Response, maxBytes: number): Promise<Buffer> {
  if (!response.body) throw new Error('Document response has no body');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error('Document too large');
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks.map(chunk => Buffer.from(chunk)), total);
}
function loadPdfParser(): typeof import('pdf-parse') {
  // Keep the PDF.js dependency unloaded for sources that are not PDFs.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require('pdf-parse');
}
interface BitcoinMiningPoolStats {
  blockCount: number;
  pools: { name: string; blockCount: number }[];
}
function bitcoinMiningPoolExcerpt(data: Buffer, fetchedAt: number): string {
  const parsed = JSON.parse(data.toString('utf8')) as Partial<BitcoinMiningPoolStats>;
  const totalBlocks = parsed.blockCount;
  if (!parsed || typeof totalBlocks !== 'number' || !Number.isSafeInteger(totalBlocks) || totalBlocks <= 0
    || !Array.isArray(parsed.pools) || parsed.pools.length > 500) throw new Error('Invalid mining pool response');
  const names = new Set<string>();
  let allPoolBlocks = 0;
  const pools = parsed.pools.map(pool => {
    if (!pool || typeof pool.name !== 'string' || !pool.name.trim() || pool.name.length > 100
      || [...pool.name].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
      || !Number.isSafeInteger(pool.blockCount) || pool.blockCount < 0
      || names.has(pool.name.trim().toLowerCase())) throw new Error('Invalid mining pool entry');
    names.add(pool.name.trim().toLowerCase());
    allPoolBlocks += pool.blockCount;
    return { name: pool.name.trim(), blockCount: pool.blockCount };
  });
  if (!Number.isSafeInteger(allPoolBlocks) || allPoolBlocks > totalBlocks) throw new Error('Invalid mining pool block totals');

  const attributed = pools.filter(pool => !/^(?:unknown|unidentified|unattributed)(?:\b|$)/i.test(pool.name));
  const attributedBlocks = attributed.reduce((total, pool) => total + pool.blockCount, 0);
  const unattributedBlocks = totalBlocks - attributedBlocks;
  const sorted = attributed.filter(pool => pool.blockCount > 0).sort((a, b) =>
    b.blockCount - a.blockCount || a.name.localeCompare(b.name));
  const share = (count: number) => new Intl.NumberFormat('de-DE', { minimumFractionDigits: 1, maximumFractionDigits: 1 })
    .format(count / totalBlocks * 100);
  const date = new Date(fetchedAt).toISOString();
  const dateOnly = date.slice(0, 10);
  const top = sorted.slice(0, 3).map(pool => `${pool.name} ${share(pool.blockCount)} %`).join('; ') || 'keine benannten Pool-Blöcke';
  const summary = `Mining pool shares / Mining-Pool-Anteile (mempool.space, 7 Tage bis ${dateOnly}): ${top}; ${totalBlocks} Blöcke. Tatsächliche Hashing-Kontrolle bleibt offen.`;
  const details = sorted.slice(0, 8).map(pool =>
    `${pool.name}: ${pool.blockCount}/${totalBlocks} Blöcke (${share(pool.blockCount)} %)`);
  const additional = sorted.slice(8).reduce((total, pool) => total + pool.blockCount, 0);
  if (additional) details.push(`Weitere benannte Pools: ${additional}/${totalBlocks} Blöcke (${share(additional)} %)`);
  details.push(`Benannten Pools zugeordnet: ${attributedBlocks}/${totalBlocks}; nicht zugeordnet: ${unattributedBlocks}/${totalBlocks}`);
  return `${summary}\nAbruf ${date}. Einzelwerte: ${details.join('; ')}. Quelle misst gefundene Blockzuordnungen, nicht Eigentum oder Kontrolle über Hashing-Leistung.`;
}
const TREASURY_BOND_ISIN = 'US912810SQ22';
const TREASURY_OFFERING_2020 = 'https://www.treasurydirect.gov/instit/annceresult/press/preanre/2020/A_20201015_1.pdf';
const APOLLO_ELTIF_ISIN = 'LU3170240538';
const APOLLO_ELTIF_KID_ARCHIVE = 'https://www.francetransactions.com/IMG/pdf/dic-apollo-private-equity.pdf';
const APOLLO_ELTIF_PAGE = 'https://www.apollo.com/agpm-eltif';
const stockExcerptVersion = (isin: string) => 7 + (isin === 'DE0008430026' ? 4
  : isin === 'DE0008232125' ? 4
  : ['US5801351017', 'DK0062498333', 'US6701002056', 'DE0007030009', 'US6092071058'].includes(isin) ? 3
    : isin === 'US84615Q1031' ? 5 : 2);
const apolloEltifDocumentUrl = (url: string) => url === APOLLO_ELTIF_KID_ARCHIVE;
const TREASURY_AUCTION_PDFS = 'https://www.treasurydirect.gov/instit/annceresult/press/preanre/';
const TREASURY_AUCTION_INDEX = 'https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v1/accounting/od/auctions_query';
const treasuryAuctionFile = /^([AR])_((\d{4})(\d{2})(\d{2}))_\d+\.pdf$/;
function treasuryAuctionDate(url: string): string | null {
  if (!url.startsWith(TREASURY_AUCTION_PDFS)) return null;
  const [folder, filename, extra] = url.slice(TREASURY_AUCTION_PDFS.length).split('/');
  const match = treasuryAuctionFile.exec(filename ?? '');
  if (extra !== undefined || !match || folder !== match[3]) return null;
  return `${match[3]}-${match[4]}-${match[5]}`;
}
export const treasuryAuctionUrl = (url: string) => treasuryAuctionDate(url) !== null;
export const treasuryGeneralUrl = (url: string) => [
  'https://www.treasurydirect.gov/research-center/history-of-marketable-securities/',
  'https://www.treasurydirect.gov/marketable-securities/',
  'https://www.treasurydirect.gov/marketable-securities/selling-marketable-securities/',
].includes(url);
const RHEINMETALL_ANNUAL_2025 = 'https://ir.rheinmetall.com/media/document/214a8f96-a9e5-4296-9a89-e2b65122d258/assets/Rheinmetall-Annual-Report-2025.pdf';
const munichAnnualLegalReport = (url: string) => url.includes('/2025-annual-report/MunichRe-Group-Annual-Report-2025-en.pdf');
const munichHalfYearRiskUpdateReport = (url: string) => url.includes('/2026-half-year-financial-report/MunichRe-Half-Year-Financial-Report-2026-en.pdf');
const munichRiskExcerptReport = (url: string) => munichAnnualLegalReport(url) || munichHalfYearRiskUpdateReport(url);
const LUFTHANSA_REPORT_INDEX = 'https://investor-relations.lufthansagroup.com/en/financial-reports-publications/financial-reports.html';
const lufthansaReportPeriod = (url: string): string | null => {
  const interim = /\/L[HG]-QR-(20\d{2})-([1-3])-e\.pdf$/i.exec(url);
  if (interim) return `${interim[1]}-${['03-31', '06-30', '09-30'][Number(interim[2]) - 1]}`;
  const annual = /\/LH-AR-(20\d{2})-e\.pdf$/i.exec(url);
  return annual ? `${annual[1]}-12-31` : null;
};
const lufthansaReportLinks = (html: string, baseUrl: string, now: number): string[] => [...html.matchAll(/href=["']([^"']+\/L[HG]-(?:QR-20\d{2}-[1-3]|AR-20\d{2})-e\.pdf(?:\?[^"']*)?)["']/gi)]
  .map(match => new URL(decodeEntities(match[1]), baseUrl).toString().split('?')[0])
  .filter(url => new URL(url).hostname === 'investor-relations.lufthansagroup.com'
    && new URL(url).pathname.startsWith('/fileadmin/downloads/en/financial-reports/')
    && !!lufthansaReportPeriod(url) && Date.parse(lufthansaReportPeriod(url)!) <= now);
export const SEC_CIK_BY_ISIN: Readonly<Record<string, string>> = {
  US0530151036: '0000008670',
  US5801351017: '0000063908',
  US6092071058: '0001103982',
  US47759T1007: '0001481513',
  DK0062498333: '0000353278',
  US6701002056: '0000353278',
  US84615Q1031: '0001181412',
};
const ISSUER_HOST_BY_ISIN: Record<string, string> = {
  DE0007030009: 'ir.rheinmetall.com',
  DE0008232125: 'investor-relations.lufthansagroup.com',
  DE0008430026: 'www.munichre.com',
  US47759T1007: 'ir.jinkosolar.com',
  CA03880B1040: 'arbormetalscorp.com',
};
const KNOWN_STOCK_REPORT_PERIOD = (isin: string, url: string): string | null => {
  if (isin === 'DE0007030009') {
    if (url === 'https://ir.rheinmetall.com/media/document/1bbcaadf-0e67-45bc-80df-bba822823824/assets/DE0007030009-Q2-2026-EQ-E-00.pdf') return '2026-06-30';
    if (url === RHEINMETALL_ANNUAL_2025) return '2025-12-31';
    return null;
  }
  if (isin === 'CA03880B1040') {
    if (url.endsWith('/46989_rns_2026-06-10_705e6e40-5c45-419b-96c0-21acf3219846.pdf')
      || url.endsWith('/46989_rns_2026-06-10_e4ebb3a3-86bd-496c-bbec-8c980d358494.pdf')) return '2026-04-30';
    if (url.endsWith('/46989_rns_2026-02-21_ac4032f4-a922-4eef-aac8-50a80bea9e26.pdf')) return '2025-10-31';
    return null;
  }
  if (isin === 'DE0008232125') return lufthansaReportPeriod(url);
  if (isin !== 'DE0008430026') return null;
  if (url.includes('/2026-half-year-financial-report/MunichRe-Half-Year-Financial-Report-2026-en.pdf') ||
    url.includes('/2026-half-year-financial-report/MunichRe-Media-release-Q2-2026_en.pdf')) return '2026-06-30';
  if (url.includes('/2025-annual-report/MunichRe-Group-Annual-Report-2025-en.pdf') ||
    url.includes('/SFCR-Munich-Re-Group-2025.pdf')) return '2025-12-31';
  return null;
};
const PRODUCT_HOSTS = ['ishares.com', 'blackrock.com', 'vanguard.co.uk', 'vanguard.com',
  'amundietf.com', 'amundi.com', 'etf.dws.com', 'invesco.com', 'wisdomtree.eu',
  'apollo.com', 'treasurydirect.gov'];
const officialProductHost = (host: string) => PRODUCT_HOSTS.some(domain => host === domain || host.endsWith(`.${domain}`));
const keywordGroups = [
  operatingLiquidityOutlook,
  managementLiquidityOutlook,
  workingCapitalLiquidityOutlook,
  /\b(?:issued|placed|issuance of)\b[\s\S]{0,100}?\b(?:bonds?|notes?)\b[\s\S]{0,180}?\b(?:maturing|matures?|maturity|due)\b[\s\S]{0,60}?\b20\d{2}\b/ig,
  /we believe[^.]{0,500}?(?:cash|liquidity|financial resources)[^.]{0,500}?(?:sufficient|adequate)[^.]{0,350}?(?:12|twelve)\s+months[^.]*\./ig,
  /principal amount of\s+(?:approximately\s+)?\$\s*[\d,.]+\s+(?:million|billion)\s*,?\s*maturing\s+in\s+[A-Za-z]+\s+20\d{2}/ig,
  /(?:principal (?:amount|balance)|outstanding (?:notes|debt|borrowings))[\s\S]{0,240}?\b(?:maturing|matures?|maturity|due)\b[\s\S]{0,100}?\b20\d{2}\b/ig,
  /(?:outstanding notes|convertible notes)[\s\S]{0,140}?\b(?:as of|at)\s+[A-Za-z]+\s+\d{1,2},?\s+20\d{2}/ig,
  /(?:credit agreement|credit facility)[\s\S]{0,350}?maturit(?:y|ies)/ig,
  /contractual obligations as of\s+[A-Za-z]+\s+\d{1,2},?\s+20\d{2}/ig,
  /(?:aggregate contractual obligations|(?:purchase|payment) commitments)[\s\S]{0,200}?(?:due|paid|payable)[\s\S]{0,120}?(?:12|twelve)\s+months/ig,
  /subject to[^.]{0,200}?(?:laws|regulations)[^.]{0,250}\./ig,
  /(?:future|scheduled) principal repayments?\s+(?:on|of)\s+(?:the\s+)?(?:long.term\s+)?(?:borrowings|debt|loans)/ig,
  /detained shipments|withhold release order|anti.dumping and countervailing duties/ig,
  /Borrowings, current/ig,
  /Novo Nordisk believes its financial resources are sufficient to meet its requirements for at least the next 12 months/ig,
  /Aggregate maturities for 2025 debt balances/ig,
  /operations may also be impacted by regulations affecting capital flows/ig,
  /There were no material changes to the disclosure made in the Company's Annual Report/ig,
  /opportunities and risk report|net profit\/loss attributable to shareholders|liquid funds/ig,
  /ultimate outcome of these legal proceedings and regulatory and governmental matters/ig,
  /operating (?:income |loss )?margin|EBIT margin/ig,
  /net (?:income|loss|earnings)(?: attributable to [^\n.]{1,80})?|net profit\/loss/ig,
  /operating (?:income|loss)|gross (?:profit|margin)/ig,
  /cash and cash equivalents|restricted cash|liquidity|current liabilities/ig,
  /short.term borrowings|long.term debt|credit facilit|maturit|debt obligations/ig,
  /going concern|substantial doubt/ig,
  /legal proceedings|regulator|tariff|trade restriction|anti.dump|forced labor/ig,
];
const spaceXKeywords = [
  /Revenue\s+\$\s*14,575/i,
  /Income \(loss\) from operations\s+2,791/i,
  /Revenue\s+\$\s*27,083/i,
  /Income \(loss\) from operations\s+705/i,
  /We believe that our existing sources of liquidity and other financing activities will be sufficient to meet our anticipated cash needs for at least the next twelve months/i,
];
const mondelezKeywords = [
  /Current portion of long-term debt/ig,
  /ultimate outcome of these legal proceedings and regulatory and governmental matters/ig,
  /unfavorable resolutions could involve substantial fines/ig,
];
const rheinmetallKeywords = [
  /Earnings after taxes/ig,
  /Earnings attributable to Rheinmetall AG shareholders/ig,
  /Operating result margin/ig,
  /Cash and cash equivalents/ig,
  /Net financial debt|Net liquidity/ig,
  /Financial liabilities|upcoming maturities/ig,
  /There are no existential risks/ig,
  /The opportunities and risks relating to the expected development of the Rheinmetall Group/ig,
  /F126 frigate|regulatory constraints|export control/ig,
];
const insuranceKeywords = [
  /Legal risks\s+As part of the normal course of business/ig,
  /statements relating to opportunities and risks\s+as\s+presented in the Munich Re Group Annual Report 2025\s+apply unchanged/ig,
  /Our objective in managing liquidity risk is to ensure that we\s+are in a position to meet our payment obligations at all\s+times/ig,
  /quantitative risk criteria also ensures that sufficient liquidity\s+is available even under adverse scenarios/ig,
  /The overview below shows the liquidity requirements\s+arising from our financial liabilities, divided into maturity\s+bands/ig,
  /Maturity analysis of future\s+\(undiscounted\)\s+cash flows from financial liabilities/ig,
  /net result|consolidated result|konzernergebnis/ig,
  /combined ratio|total technical result|underwriting result|versicherungstechnisch/ig,
  /solvency ratio|solvency capital requirement|eligible own funds|solvenzquote/ig,
  /cash and cash equivalents|liquidity risk|liquidit|subordinated liabilities|maturit/ig,
  /going concern|material uncertainty|fortführ/ig,
  /BaFin|supervisory authority|regulat|legal proceedings|litigation|sanction/ig,
];
const productKeywords = [
  /ISIN|CUSIP|share class|Anteilsklasse|issuer|emittent|fund name|product name/ig,
  /objective|strategy|index|benchmark|replication|investment policy|anlageziel|anlagepolitik/ig,
  /ongoing charge|total expense|TER|management fee|costs|kosten|gebühr/ig,
  /net asset value|NAV|valuation date|bewertungsstichtag|redemption|rückgabe|liquidity|liquidität/ig,
  /maturity|coupon|senior|subordinat|collateral|credit risk|fälligkeit|kupon|rang/ig,
  /concentration|holdings|sector|derivative|securities lending|hedg|currency|währung/ig,
  /custody|custodian|counterparty|protocol|governance|regulator|risk factor|risiken/ig,
  /kurzfristige\s+besicherte\s+Ausleihungen/ig,
  /derivative\s+Finanzinstrumente/ig,
  /Verwaltungsgesellschaft\s+ist\s+in\s+Irland\s+zugelassen/ig,
];
const germanFundKidKeywords = [
  /Zusammensetzung der Kosten[\s\S]{0,2400}?(?=\s+Wie lange|\s+Sonstige zweckdienliche Angaben|$)/ig,
  /Anlageziel\s+des\s+(?:Teilfonds|Fonds)|Sekundärinvestitionen|Co-Investitionen/ig,
  /Investmentgesellschaft mit variablem Kapital|alternativer Investmentfonds|Verwahrstelle|Hebelung|Fremdkapital|Derivate/ig,
  /Nettoinventarwert|Rücknahmen?\b/ig,
];
const bitcoinKeywords = [
  /Non-upgraded nodes may use and distribute incorrect information/ig,
  /Bitcoin network|Bitcoin.s public ledger/ig,
  /consensus rules|proof.of.work|majority of the network.s hashing power|51 percent attack/ig,
  /private key|recovery phrase|third party controls your keys/ig,
  /Bitcoin price is volatile|sometimes illiquid markets/ig,
  /active development|Government taxes and regulations|regulatory mandates/ig,
  /credit institution licensed in Germany and a crypto-asset services provider under Regulation \(EU\) 2023\/1114[\s\S]{0,120}?MiCAR/ig,
  /custody and administration of crypto-assets|execution of orders in Crypto-Assets/ig,
  /Article 60[\s\S]{0,500}?(?:credit institution|crypto-asset services)/ig,
  /Artikel 60[\s\S]{0,500}?(?:Kreditinstitut|Kryptowerte-Dienstleistungen)/ig,
  /Ertragsteuerrechtlich(?:e|en) Behandlung[\s\S]{0,180}?Kryptowerte/ig,
  /§\s*23[\s\S]{0,180}?private Veräußerungsgeschäfte/ig,
];
const treasuryBondKeywords = [
  /\bInterest Rate\b/ig,
  /\bInterest Payment Dates\b/ig,
  /\bMaturity Date\b/ig,
  /\bAccrued Interest\b/ig,
  /\bUniform Offering Circular\b(?=[\s\S]{0,180}?\b31\s+CFR\s+Part\s+356\b)/ig,
  /direct obligations of the U\.S\. government/ig,
  /backed by the full faith and credit of the United States government/ig,
  /sell it before it matures|sell a Treasury marketable security/ig,
  /bank, broker, or dealer/ig,
];
const qdveKeywords = [
  /IE00B3WJKG14/ig,
  /Das Anlagerisiko ist auf bestimmte Sektoren|Investment risk is concentrated in specific sectors/ig,
  /The Manager is authorised in Ireland and regulated by the Central Bank of Ireland/ig,
  /S&P 500 Capped 35\/20 Information Technology Index/ig,
  /0\.15% of the value of your investment per year|Gesamtkostenquote/ig,
  /Transaction costs\s+0\.00%/ig,
  /Performance fees\s+There is no performance fee/ig,
  /Anteilsklassenvermögen Per|Anzahl der Positionen Per|Portfolioallokation|Number of Holdings as of/ig,
  /short-term secured lending of its investments|Wertpapierleihe Überblick/ig,
  /financial derivative instruments|Product Structure|Produktstruktur/ig,
  /shares on the secondary market[\s\S]{0,160}?prevailing market price|Sekundärmarkt/ig,
  /prevailing market price[\s\S]{0,140}?may deviate from the value of the Shares/ig,
  /Be aware of currency risk|Währungsrisiko|Share Class Currency|Währung der Reihe/ig,
];
const vgwdKeywords = [
  /IE00B8GKDB10/ig,
  /Product:\s*Vanguard FTSE All-World High Dividend Yield UCITS ETF/ig,
  /short term secured lending of its investments/ig,
  /The Fund may use derivatives/ig,
  /0\.29% of the value of your investment p\.a\./ig,
  /0\.04% of the value of your investment per year/ig,
  /There is no performance fee for this Fund/ig,
  /Top 10 approximately equals\s+[\d.]+% of net assets/ig,
  /Number of stocks\s+[\d,]+/ig,
  /Weighted exposure\s*Financials|Market allocation\s*United States/ig,
  /The Fund is authorised in Ireland|regulated by the Central Bank/ig,
  /ETF Shares in the Fund can be bought or sold on a daily basis/ig,
  /Liquidity risk\. Lower liquidity|Counterparty risk\. The insolvency/ig,
];
const apolloEltifKeywords = [
  /Apollo Global Private Markets ELTIF[\s\S]{0,180}?A2 UNH[\s\S]{0,180}?LU3170240538/ig,
  /L'objectif\s+d'investissement\s+du\s+Compartiment[\s\S]{0,260}?plus-\s*value\s+de\s+capital\s+à\s+long\s+terme/ig,
  /Frais\s+de\s+gestion\s+et\s+autres\s+frais[\s\S]{0,180}?2\.80\s*%/ig,
  /Commissions\s+liées\s+aux\s+résultats[\s\S]{0,100}?1\.71\s*%/ig,
  /demander\s+le\s+rachat\s+de\s+leurs\s+Actions\s+tous\s+les\s+trimestres/ig,
  /réserve\s+de\s+liquidité[\s\S]{0,180}?rachats/ig,
  /dérivés|effet de levier|dépositaire du Compartiment/ig,
  /Attention\s+au\s+risque\s+de\s+change[\s\S]{0,180}?devise/ig,
  /Commission de Surveillance du Secteur Financier|Règlement ELTIF|réglementée par la CSSF/ig,
  /valeur liquidative|date d'évaluation|fréquence d'évaluation/ig,
];
const allowedDocumentUrl = (value: string, curated: Set<string>, issuerHost?: string, cik?: string | null) => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password &&
      ((!!cik && url.hostname === 'www.sec.gov' && url.pathname.startsWith(`/Archives/edgar/data/${Number(cik)}/`)) ||
        (issuerHost === 'arbormetalscorp.com' && url.hostname === 'cdn.financialreports.eu'
          && url.pathname.startsWith('/financialreports/media/filings/46989/') && curated.has(url.toString())) ||
        (!!issuerHost && url.hostname === issuerHost && (curated.has(url.toString()) ||
          [...curated].some(known => url.toString().startsWith(`${known}/_jcr_content/renditions/`)))));
  } catch { return false; }
};
function providerReportIdentity(text: string, issuer: string, period: string): boolean {
  const base = issuer.replace(/\b(?:AKTIENGESELLSCHAFT|AG|SE|PLC|INC|CORP|CORPORATION|LTD|LIMITED|SA|NV)\b\.?/gi, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const normalized = (value: string) => value.toLocaleUpperCase().replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ');
  if (normalized(base).length < 6 || !normalized(text).includes(normalized(base))) return false;
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(period);
  if (!parts) return false;
  const [, year, month, day] = parts;
  const d = String(Number(day)), m = String(Number(month));
  const numeric = new RegExp(`\\b0?${d}[./-]0?${m}[./-]${year}\\b|\\b${year}[./-]0?${m}[./-]0?${d}\\b`);
  const months = [['january','januar'],['february','februar'],['march','märz'],['april'],['may','mai'],['june','juni'],['july','juli'],['august'],['september'],['october','oktober'],['november'],['december','dezember']][Number(month) - 1];
  if (!months) return false;
  const words = new RegExp(`\\b0?${d}\\.?\\s+(?:${months.join('|')})\\s+${year}\\b|\\b(?:${months.join('|')})\\s+0?${d},?\\s+${year}\\b`, 'i');
  return numeric.test(text) || words.test(text);
}
const decodeEntities = (value: string) => value.replace(/&(?:nbsp|amp|lt|gt|quot|apos|#(\d+)|#x([0-9a-f]+));/gi, (match, decimal, hex) => {
  if (decimal || hex) {
    const code = parseInt(decimal || hex, hex ? 16 : 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
  }
  return ({ '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" } as Record<string, string>)[match.toLowerCase()] ?? ' ';
});
function spaceXContinuityQuote(html: string): string {
  const tail = html.slice(-1_000_000).replace(/<[^>]+>/g, ' ');
  const text = decodeEntities(tail).replace(/\s+/g, ' ');
  return /We believe that our existing sources of liquidity and other financing activities will be sufficient to meet our anticipated cash needs for at least the next twelve months/i.exec(text)?.[0] ?? '';
}
function lufthansaGoingConcernExcerpt(text: string): string {
  text = text.replace(/\s+/g, ' ');
  const conclusion = /Taking into account the corporate planning and the resulting liquidity planning, the further potential funding measures and the uncertainties about the future course of business, the Company[’']s Executive Board considers the Group[’']s liquidity to be secure for the next 18 months\.\s*The consolidated financial statements were therefore prepared on a going concern basis\./i.exec(text);
  if (!conclusion) return '';
  const heading = /Matters of significance for the interim financial statements and going concern status/i.exec(text);
  const start = heading && heading.index <= conclusion.index && conclusion.index - heading.index <= 6000
    ? heading.index : Math.max(0, conclusion.index - 1200);
  return text.slice(start, conclusion.index + conclusion[0].length).replace(/\s+/g, ' ').trim();
}
export function riskExcerpt(html: string, type: AnalysisPosition['type'] = 'Stock', insurance = false, isin = '',
  onDiagnostic?: (step: string, details?: Record<string, string | number | boolean>) => void): string {
  onDiagnostic?.('html-strip-start', { inputChars: html.length });
  const withoutBlocks = html.replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  onDiagnostic?.('html-blocks-removed', { remainingChars: withoutBlocks.length });
  const withoutTags = withoutBlocks.replace(/<\/(?:p|div|tr|table|h[1-6]|li)>/gi, '\n').replace(/<[^>]+>/g, ' ');
  onDiagnostic?.('html-tags-removed', { remainingChars: withoutTags.length });
  const decoded = decodeEntities(withoutTags);
  onDiagnostic?.('html-entities-decoded', { remainingChars: decoded.length });
  const plain = decoded.replace(/\u200B/g, '').replace(/[ \t\r]+/g, ' ').replace(/\n\s*\n/g, '\n').trim();
  onDiagnostic?.('html-normalized', { textChars: plain.length });
  const found: string[] = [];
  const qdve = type === 'ETF' && isin === 'IE00B3WJKG14';
  const vgwd = type === 'ETF' && isin === 'IE00B8GKDB10';
  const spaceX = type === 'Stock' && isin === 'US84615Q1031';
  const lufthansa = type === 'Stock' && isin === 'DE0008232125';
  const rheinmetall = type === 'Stock' && isin === 'DE0007030009';
  const mondelez = type === 'Stock' && isin === 'US6092071058';
  const treasuryBond = type === 'Bond' && /^US[A-Z0-9]{9}\d$/.test(isin)
    && (isin === TREASURY_BOND_ISIN || /\bTREASURY (?:OFFERING ANNOUNCEMENT|AUCTION RESULTS)\b/i.test(plain));
  const apolloEltif = type === 'Fund' && isin === APOLLO_ELTIF_ISIN;
  const germanFundKid = (type === 'Fund' || type === 'ETF') && /^Basisinformationsblatt\s*$/im.test(plain);
  const patterns = insurance ? insuranceKeywords : type === 'Stock'
    ? rheinmetall ? [...rheinmetallKeywords, ...keywordGroups]
      : mondelez ? [...mondelezKeywords, ...keywordGroups] : spaceX ? [...spaceXKeywords, ...keywordGroups] : keywordGroups
    : type === 'Crypto' ? [...bitcoinKeywords, ...productKeywords]
      : qdve ? [...qdveKeywords, ...productKeywords] : vgwd ? [...vgwdKeywords, ...productKeywords]
      : treasuryBond ? [new RegExp(`\\b${isin.slice(2, -1)}\\b`, 'gi'), ...treasuryBondKeywords, ...productKeywords]
        : germanFundKid ? [...germanFundKidKeywords, ...productKeywords]
        : apolloEltif ? [...apolloEltifKeywords, ...productKeywords] : productKeywords;
  if (lufthansa) {
    const excerpt = lufthansaGoingConcernExcerpt(plain);
    if (excerpt) found.push(excerpt);
  }
  for (const [patternIndex, pattern] of patterns.entries()) {
    onDiagnostic?.('keyword-pattern-start', { patternIndex, pattern: pattern.source.slice(0, 120) });
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    let count = 0;
    while ((match = pattern.exec(plain)) && count < (qdve || vgwd || rheinmetall || treasuryBond ? 1 : type === 'Stock' ? 5 : 4)) {
      count++;
      // Financial table headings contain the period and units needed to interpret
      // a reported result; they can be several rows before the matched figure.
      const start = Math.max(0, match.index - (type === 'Stock' && /net \(\?:income/.test(pattern.source) ? 900 : 160));
      const end = Math.min(plain.length, Math.max(match.index + 430, match.index + match[0].length + 500));
      const fragment = plain.slice(start, end).trim();
      if (!found.some(item => item === fragment)) found.push(fragment);
      // Non-global expressions return the same match on every exec() call.
      // Stop after their first match to avoid a synchronous main-process loop.
      if (!pattern.global) break;
      pattern.lastIndex = end;
    }
    onDiagnostic?.('keyword-pattern-complete', { patternIndex, matches: count });
  }
  if (spaceX) {
    const spacexText = decodeEntities(plain.replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<\/(?:p|div|tr|table|h[1-6]|li)>/gi, '\n').replace(/<[^>]+>/g, ' '))
      .replace(/[ \t\r]+/g, ' ').replace(/\n\s*\n/g, '\n').trim();
    // SEC table cells can be separated by inline tags or line breaks, so find
    // the reported values in order within a bounded window rather than relying
    // on a reconstructed visual row.
    const revenueMatch = /\bRevenue\b[\s\S]{0,900}?\b14,575\b[\s\S]{0,500}?\b27,083\b/i.exec(spacexText);
    const operationsMatch = /Income \(loss\) from operations\b[\s\S]{0,500}?\b2,791\b[\s\S]{0,300}?\b705\b/i.exec(spacexText);
    const liquidityMatch = /We believe that our existing sources of liquidity and other financing activities will be sufficient to meet our anticipated cash needs for at least the next twelve months\.?/i.exec(spacexText);
    const starlinkMatch = /our plans for Starlink Mobile, including our ability to obtain and maintain required regulatory approvals, licenses, and spectrum authorizations/i.exec(spacexText);
    const revenueRow = revenueMatch?.[0].replace(/\s+/g, ' ').trim();
    const operationsRow = operationsMatch?.[0].replace(/\s+/g, ' ').trim();
    const liquidityStatement = liquidityMatch?.[0].replace(/\s+/g, ' ').trim();
    const starlinkStatement = starlinkMatch?.[0].replace(/\s+/g, ' ').trim();
    onDiagnostic?.('spacex-specific-evidence', { revenueFound: !!revenueRow, operationsFound: !!operationsRow,
      liquidityFound: !!liquidityStatement, starlinkLicensingFound: !!starlinkStatement });
    for (const row of [revenueRow, operationsRow, liquidityStatement, starlinkStatement]) if (row && !found.includes(row)) found.push(row);
  }
  return found.join('\n[…]\n').slice(0, insurance ? 24000 : type === 'Stock' ? 28000 : 18000);
}
function productDocumentPeriod(text: string, now: number): string | null {
  const dates: number[] = [];
  const pattern = /(?:as of|as at|dated|date of production|stand|stichtag|daten per|Dokument wurde erstellt\s+am)\s*[:]?\s*(\d{4}-\d{2}-\d{2}|\d{1,2}[./]\d{1,2}[./]\d{4}|\d{1,2}\s+[A-Za-z]+\s+\d{4})/gi;
  for (const match of text.matchAll(pattern)) {
    const value = match[1];
    const eu = /^(\d{1,2})[./](\d{1,2})[./](\d{4})$/.exec(value);
    const parsed = Date.parse(eu ? `${eu[3]}-${eu[2].padStart(2, '0')}-${eu[1].padStart(2, '0')}`
      : /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : `${value} UTC`);
    if (Number.isFinite(parsed) && parsed <= now + DAY && parsed > now - 3 * 365 * DAY) dates.push(parsed);
  }
  const germanMonths: Record<string, string> = { jan: '01', feb: '02', 'mär': '03', mrz: '03', apr: '04', mai: '05', jun: '06', jul: '07',
    aug: '08', sep: '09', sept: '09', okt: '10', nov: '11', dez: '12' };
  for (const match of text.matchAll(/\b(?:per|zum|stand)\s+(\d{1,2})\.(Jan|Feb|Mär|Mrz|Apr|Mai|Jun|Jul|Aug|Sept?|Okt|Nov|Dez)\.?(20\d{2})/gi)) {
    const date = Date.parse(`${match[3]}-${germanMonths[match[2].toLowerCase()]}-${match[1].padStart(2, '0')}`);
    if (Number.isFinite(date) && date <= now + DAY && date > now - 3 * 365 * DAY) dates.push(date);
  }
  for (const match of text.matchAll(/\b(?:trägt das Datum vom|Datum der (?:Erstellung|Überarbeitung)(?: des Basisinformationsblatts)?)\s*:?\s*(\d{1,2})\.\s*([\p{L}]+)\.?\s+(20\d{2})/giu)) {
    const month = germanMonths[match[2].toLowerCase().slice(0, 3)];
    if (!month) continue;
    const date = Date.parse(`${match[3]}-${month}-${match[1].padStart(2, '0')}`);
    if (Number.isFinite(date) && date <= now + DAY && date > now - 3 * 365 * DAY) dates.push(date);
  }
  const frenchMonths: Record<string, string> = { janvier: '01', février: '02', fevrier: '02', mars: '03', avril: '04', mai: '05', juin: '06',
    juillet: '07', août: '08', aout: '08', septembre: '09', octobre: '10', novembre: '11', décembre: '12', decembre: '12' };
  for (const match of text.matchAll(/\b(?:daté du|date du)\s*:?\s*(\d{1,2})\s+(janvier|février|fevrier|mars|avril|mai|juin|juillet|août|aout|septembre|octobre|novembre|décembre|decembre)\s+(20\d{2})/gi)) {
    const date = Date.parse(`${match[3]}-${frenchMonths[match[2].toLowerCase()]}-${match[1].padStart(2, '0')}`);
    if (Number.isFinite(date) && date <= now + DAY && date > now - 3 * 365 * DAY) dates.push(date);
  }
  return dates.length ? new Date(Math.max(...dates)).toISOString().slice(0, 10) : null;
}

type SecSubmission = { filings?: { recent?: { form?: string[]; accessionNumber?: string[]; primaryDocument?: string[]; reportDate?: string[]; filingDate?: string[] } } };
type SecProspectus = { url: string; title: string; period: null; form: string; index: number; filedAt: string };
function secProspectusEntries(cik: string, value: SecSubmission): SecProspectus[] {
  const recent = value.filings?.recent;
  if (!recent?.form || !recent.accessionNumber || !recent.primaryDocument || !recent.filingDate) return [];
  return recent.form.flatMap((form, index) => {
    const accession = recent.accessionNumber![index]?.replace(/-/g, '');
    const document = recent.primaryDocument![index];
    const filedAt = recent.filingDate![index];
    if (!['FWP', '424B4', '424B3', 'S-1', 'S-1/A'].includes(form) || !/^\d{18}$/.test(accession ?? '')
      || !/^[A-Za-z0-9._-]+\.html?$/i.test(document ?? '') || !/^\d{4}-\d{2}-\d{2}$/.test(filedAt ?? '')) return [];
    return [{ url: `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${accession}/${document}`,
      title: `SEC ${form} – Emittentenprospekt (${filedAt})`, period: null as null, form, index, filedAt }];
  });
}
const prospectusText = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ').replace(/\s+/g, ' ').toUpperCase();
function securityClassForIsin(text: string, isin: string): string | null {
  const index = text.indexOf(isin);
  if (index < 0) return null;
  const near = text.slice(Math.max(0, index - 500), index + 500);
  const classes = [...near.matchAll(/\bCLASS\s+([A-Z0-9]{1,4})\s+(?:COMMON|ORDINARY)\s+(?:STOCK|SHARES?)\b/g)];
  const distinct = [...new Set(classes.map(match => match[1]))];
  return distinct.length === 1 ? distinct[0] : null;
}
function secProspectuses(cik: string, value: SecSubmission): { url: string; title: string; period: null }[] {
  const recent = value.filings?.recent;
  if (!recent?.form || !recent.accessionNumber || !recent.primaryDocument) return [];
  return recent.form.flatMap((form, index) => {
    if (!['FWP', '424B4', '424B3', 'S-1', 'S-1/A'].includes(form)) return [];
    const accession = recent.accessionNumber![index]?.replace(/-/g, '');
    const document = recent.primaryDocument![index];
    if (!/^\d{18}$/.test(accession ?? '') || !/^[A-Za-z0-9._-]+\.html?$/i.test(document ?? '')) return [];
    return [{ url: `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${accession}/${document}`, title: `SEC ${form} Prospekt`, period: null as null }];
  }).sort((a, b) => Number(!a.title.includes('FWP')) - Number(!b.title.includes('FWP'))).slice(0, 8);
}
type SecReport = { url: string; title: string; period: string | null };
function secUrls(cik: string, value: SecSubmission): SecReport[] {
  const recent = value.filings?.recent;
  if (!recent?.form || !recent.accessionNumber || !recent.primaryDocument) return [];
  const selected: { url: string; title: string; period: string | null }[] = [];
  const counts = new Map<string, number>();
  if (cik === '0000353278') {
    const financial = recent.form.findIndex((form, index) => form === '6-K'
      && /^caq[1-4]20\d{2}\.htm$/i.test(recent.primaryDocument?.[index] ?? '')
      && /^\d{4}-\d{2}-\d{2}$/.test(recent.reportDate?.[index] ?? '')
      && /^\d{18}$/.test(recent.accessionNumber?.[index]?.replace(/-/g, '') ?? ''));
    if (financial >= 0) {
      const accession = recent.accessionNumber[financial].replace(/-/g, '');
      selected.push({ url: `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${accession}/${recent.primaryDocument[financial]}`,
        title: `SEC 6-K financial report ${recent.reportDate?.[financial]}`, period: recent.reportDate?.[financial] ?? null });
      counts.set('6-K', 1);
    }
  }
  for (let index = 0; index < recent.form.length && selected.length < 3; index++) {
    const form = recent.form[index];
    // Novo Nordisk files frequent 6-K notices (for example weekly buyback updates).
    // Its periodized financial 6-K was selected above; keep those notices out of the mandatory risk-document set.
    if (cik === '0000353278' && form === '6-K') continue;
    if (!['10-K', '10-Q', '20-F', '6-K'].includes(form) || (counts.get(form) ?? 0) >= (form === '6-K' ? 2 : 1)) continue;
    const accession = recent.accessionNumber[index]?.replace(/-/g, '');
    const document = recent.primaryDocument[index];
    if (!/^\d{18}$/.test(accession ?? '') || !/^[A-Za-z0-9._-]+\.(?:htm|html|pdf)$/i.test(document ?? '')) continue;
    if (selected.some(filing => filing.url.endsWith(`/${accession}/${document}`))) continue;
    counts.set(form, (counts.get(form) ?? 0) + 1);
    selected.push({ url: `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${accession}/${document}`,
      title: `SEC ${form} ${recent.reportDate?.[index] ?? ''}`.trim(), period: recent.reportDate?.[index] ?? null });
  }
  return selected;
}

const kidLabel = /^(?:Basisinformationsblatt|KID|PRIIPs?[- ]KID|Key Information Document)$/i;

function brokerKidUrl(instrument: unknown, isin: string): URL {
  const record = instrument as { isin?: unknown; id?: unknown; kid?: unknown; documents?: unknown } | null;
  if (record === null) throw new TradeRepublicSessionRequiredError();
  if (!record) throw new Error('Trade Republic: Die Instrumentantwort war leer.');
  if ((record.isin ?? record.id) !== isin) throw new Error('Trade Republic: Die ISIN der Instrumentantwort konnte nicht bestätigt werden.');
  const links = new Set<string>();
  const add = (value: unknown) => {
    const url = typeof value === 'string' ? value : (value as { url?: unknown } | null)?.url;
    if (typeof url === 'string' && url.trim()) links.add(url.trim());
  };
  add(record.kid);
  if (Array.isArray(record.documents)) for (const document of record.documents) {
    if ([document?.type, document?.title, document?.name].some(value => typeof value === 'string' && kidLabel.test(value.trim()))) add(document);
  }
  if (!links.size) throw new Error('Trade Republic: In den unterstützten Feldern der Instrumentantwort fehlt ein Link zum Basisinformationsblatt. Die Aktualität bleibt offen.');
  const urls = new Map<string, URL>();
  for (const value of links) {
    try {
      const url = new URL(value);
      if (url.protocol === 'https:' && !url.username && !url.password && !url.port &&
        (url.hostname === 'traderepublic.com' || url.hostname.endsWith('.traderepublic.com'))) {
        url.hash = '';
        urls.set(url.href, url);
      }
    } catch { /* Invalid links are excluded. */ }
  }
  if (!urls.size) throw new Error('Trade Republic: Der Link zum Basisinformationsblatt verweist nicht auf eine unterstützte HTTPS-Adresse des Brokers.');
  if (urls.size > 1) throw new Error('Trade Republic: Die Instrumentantwort enthält mehrere unterschiedliche Links zum Basisinformationsblatt. Die anzuwendende Fassung ist offen.');
  return [...urls.values()][0];
}

const BROKER_KID_EXCERPT_VERSION = 4;

export class PrimaryRiskResearch {
  private readonly cache = new Map<string, RiskDocument>();
  private readonly freshnessChecks = new Map<string, { sources: string[]; checkedAt: number; newerReportAvailable: boolean; succeeded?: boolean; error?: string; method?: 'financialfilings' | 'ishares' | 'vanguard' | 'trade-republic-kid' | 'treasury-auctions'; brokerKid?: RiskDocument; discovered?: AnalysisSource[]; filings?: { source: AnalysisSource; period: string; issuer: string }[]; directory?: AnalysisSource[]; coverage?: 'sec-no-periodic-reports' | 'sec-prospectus-incomplete' | 'provider-incomplete' | 'period-comparison-incomplete' }>();
  private readonly freshnessInFlight = new Map<string, Promise<ReturnType<PrimaryRiskResearch['publicationStatus']>>>();
  private readonly submissions = new Map<string, { fetchedAt: number; filings: ReturnType<typeof secUrls> }>();
  private readonly cikCache = new Map<string, { fetchedAt: number; cik: string | null; prospectus?: string; newerProspectus?: { url: string; title: string } }>();
  private lufthansaReportIndexCache?: { fetchedAt: number; latestPeriod: string | null; verified: boolean };
  private tickerDirectory?: Promise<Array<{ cik_str: number; ticker: string; title: string }>>;
  constructor(private readonly file: string, private readonly requestFetch: typeof fetch = fetch, private readonly now = Date.now,
    private readonly tradeRepublicContractDocuments?: TradeRepublicContractDocumentStore, private readonly filingsKey?: () => string | null,
    private readonly readBrokerInstrument?: (isin: string) => Promise<unknown>) {
    try {
      if (fs.statSync(file).size > 20_000_000) return;
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (saved.version === 3 && Array.isArray(saved.freshnessChecks)) for (const entry of saved.freshnessChecks) {
        if (typeof entry?.isin === 'string' && Array.isArray(entry.sources) && entry.sources.every((source: unknown) => typeof source === 'string')
          && Number.isFinite(entry.checkedAt) && typeof entry.newerReportAvailable === 'boolean'
          && entry.method !== 'manual-sedar' && (entry.succeeded === undefined || typeof entry.succeeded === 'boolean')) this.freshnessChecks.set(entry.isin, entry);
      }
      if (saved.version === 3 && Array.isArray(saved.documents)) for (const doc of saved.documents.slice(-120)) {
        if (doc && typeof doc.source?.url === 'string' && typeof doc.excerpt === 'string' && typeof doc.hash === 'string'
          && Number.isFinite(doc.fetchedAt) && typeof doc.source?.title === 'string') this.cache.set(doc.source.url,
            doc.source.title.trim() ? doc : { ...doc, source: { ...doc.source,
              title: doc.source.url.split('/').filter(Boolean).pop() || 'Primärbericht' } });
      }
      if ([2, 3].includes(saved.version) && Array.isArray(saved.submissions)) for (const entry of saved.submissions) {
        if (entry && typeof entry.cik === 'string' && Number.isFinite(entry.fetchedAt) && Array.isArray(entry.filings))
          this.submissions.set(entry.cik, { fetchedAt: entry.fetchedAt, filings: entry.filings });
      }
      if ([2, 3].includes(saved.version) && Array.isArray(saved.identifiers)) for (const entry of saved.identifiers) {
        if (entry && typeof entry.isin === 'string' && Number.isFinite(entry.fetchedAt) &&
          (entry.cik === null || /^\d{10}$/.test(entry.cik))) this.cikCache.set(entry.isin, { fetchedAt: entry.fetchedAt, cik: entry.cik,
            ...(typeof entry.prospectus === 'string' && entry.cik && entry.prospectus.startsWith(`https://www.sec.gov/Archives/edgar/data/${Number(entry.cik)}/`) ? { prospectus: entry.prospectus } : {}),
            ...(entry.cik && typeof entry.newerProspectus?.url === 'string' && entry.newerProspectus.url.startsWith(`https://www.sec.gov/Archives/edgar/data/${Number(entry.cik)}/`)
              && typeof entry.newerProspectus.title === 'string' ? { newerProspectus: entry.newerProspectus } : {}) });
      }
    } catch { /* Missing or damaged cache is rebuilt from primary sources. */ }
  }
  private save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = this.file + '.tmp';
    try {
      fs.writeFileSync(temporary, JSON.stringify({ version: 3, documents: [...this.cache.values()].slice(-120),
        freshnessChecks: [...this.freshnessChecks].map(([isin, value]) => ({ isin, ...value })),
        submissions: [...this.submissions].map(([cik, value]) => ({ cik, ...value })),
        identifiers: [...this.cikCache].map(([isin, value]) => ({ isin, ...value })) }), { mode: 0o600 });
      fs.renameSync(temporary, this.file);
    } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
  }
  cachedSources(position: Pick<AnalysisPosition, 'isin' | 'type'>, known: AnalysisSource[]): AnalysisSource[] {
    const isin = position.isin.trim().toUpperCase();
    const knownUrls = new Set(known.map(source => source.url));
    const directory = this.freshnessChecks.get(isin);
    const selected = position.type === 'ETF' && directory?.method === 'ishares' && directory.directory?.length
      && directory.directory.every(source => knownUrls.has(source.url)) ? new Set(directory.directory.map(source => source.url)) : null;
    const isProviderDocument = (value: string) => {
      try { const url = new URL(value); return url.hostname === 'www.ishares.com' && /\/literature\/(?:kiid|prospectus|annual-report)\//i.test(url.pathname); }
      catch { return false; }
    };
    const hasBrokerKid = [...this.cache.values()].some(doc => doc.identity === isin && doc.sourceProvider === 'trade-republic-kid');
    return [...this.cache.values()].filter(doc => ((isin && doc.identity === isin) || knownUrls.has(doc.source.url))
      && !(hasBrokerKid && isin === APOLLO_ELTIF_ISIN && doc.source.url === APOLLO_ELTIF_KID_ARCHIVE)
      && (!selected || !isProviderDocument(doc.source.url)
        || selected.has(doc.source.url)))
      .map(doc => doc.source);
  }
  reuseCached(position: Pick<AnalysisPosition, 'isin' | 'type' | 'symbol'>, sources: AnalysisSource[]): RiskDocumentSet | null {
    if (!sources.length) return null;
    const isin = position.isin.trim().toUpperCase();
    const documents: RiskDocument[] = [];
    for (const source of sources) {
      const document = this.cache.get(source.url);
      if (!document || (position.type !== 'Stock' && !(position.type === 'Crypto' && isBitcoinResearchPosition(position)) && document.identity !== isin)
        || (position.type === 'Stock' && document.excerptVersion !== stockExcerptVersion(isin))
        || (position.type === 'Stock' && document.sourceProvider === 'financialfilings-period' && document.evidenceContextVersion !== 1)
        || (isin === 'IE00B3WJKG14' && document.excerptVersion !== 5)
        || (isin === 'IE00B8GKDB10' && document.excerptVersion !== 2)
        || (document.sourceProvider === 'trade-republic-kid'
          ? document.excerptVersion !== BROKER_KID_EXCERPT_VERSION
          : isin === APOLLO_ELTIF_ISIN && document.excerptVersion !== 3)) return null;
      documents.push(document);
    }
    return { documents, gaps: [], discoveryChecked: true };
  }
  /** Read the exact stored evidence for a saved review; this does not refresh or upgrade excerpts. */
  cachedForSavedReview(position: Pick<AnalysisPosition, 'isin' | 'type'>, sources: AnalysisSource[]): RiskDocumentSet | null {
    if (!sources.length) return null;
    const isin = position.isin.trim().toUpperCase();
    const documents = sources.map(source => this.cache.get(source.url));
    if (documents.some(document => !document || (document.identity && document.identity !== isin)
      || (position.type !== 'Stock' && document.identity !== isin))) return null;
    return { documents: documents as RiskDocument[], gaps: [], discoveryChecked: true };
  }
  cachedStatus(position: Pick<AnalysisPosition, 'isin' | 'type' | 'symbol'>, sources: AnalysisSource[]): { loadedAt: string | null; freshnessCheckedAt: string | null; needsRefresh: boolean } {
    const set = this.reuseCached(position, sources);
    const requiredSources = isBitcoinResearchPosition(position)
      ? [...bitcoinPrimarySources, ...germanPrivateCryptoTaxSources] : [];
    const present = sources.map(source => this.cache.get(source.url)).filter((document): document is RiskDocument => !!document);
    const loadedAt = present.length ? Math.min(...present.map(document => document.fetchedAt)) : NaN;
    // A legacy successful download is itself an actual source check.
    const checkedAt = set?.documents.length ? Math.min(...set.documents.map(document => document.freshnessCheckedAt ?? document.fetchedAt)) : NaN;
    return { loadedAt: Number.isFinite(loadedAt) ? new Date(loadedAt).toISOString() : null,
      freshnessCheckedAt: Number.isFinite(checkedAt) ? new Date(checkedAt).toISOString() : null,
      needsRefresh: !Number.isFinite(checkedAt) || checkedAt > this.now() || this.now() - checkedAt >= DAY
        || requiredSources.some(source => !set?.documents.some(document => document.source.url === source.url)) };
  }
  publicationStatus(position: Pick<AnalysisPosition, 'isin' | 'type'>, sources: AnalysisSource[]) {
    const isin = position.isin.trim().toUpperCase();
    const canadianApi = position.type === 'Stock' && /^CA[A-Z0-9]{10}$/.test(isin) && !!this.filingsKey?.();
    const periodApi = position.type === 'Stock' && /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/.test(isin) && !!this.filingsKey?.()
      && sources.some(source => /^\d{4}-\d{2}-\d{2}$/.test(this.cache.get(source.url)?.period ?? ''));
    const treasuryAuctions = position.type === 'Bond' && /^US[A-Z0-9]{9}\d$/.test(isin)
      && sources.some(source => treasuryAuctionUrl(source.url) && this.cache.get(source.url)?.identity === isin);
    const supported = treasuryAuctions || (['ETF', 'Fund'].includes(position.type) && !!vanguardProductPage(sources)) || (position.type === 'ETF' && !!iSharesProductPage(sources)) || canadianApi || periodApi || isin === 'DE0008232125' || (position.type === 'Stock' && !!(SEC_CIK_BY_ISIN[isin] || this.cikCache.get(isin)?.cik)) || this.hasBrokerKidCheck(position);
    const urls = sources.map(source => source.url).sort();
    const saved = this.freshnessChecks.get(isin);
    const matching = saved && JSON.stringify(saved.sources) === JSON.stringify(urls) ? saved : undefined;
    const fresh = !!matching && matching.checkedAt <= this.now() && this.now() - matching.checkedAt < DAY;
    const succeeded = saved ? saved.succeeded !== false : null;
    return { freshnessSupported: supported, freshnessCheckedAt: saved ? new Date(saved.checkedAt).toISOString() : null,
      ...(treasuryAuctions ? { freshnessMethod: 'treasury-auctions' as const } : matching?.method ? { freshnessMethod: matching.method } : {}),
      ...(matching?.discovered ? { discoveredReports: matching.discovered } : {}),
      ...(matching?.succeeded === false && matching.error ? { freshnessError: matching.error } : {}),
      freshnessCheckSucceeded: succeeded, freshnessDue: !fresh,
      ...(matching?.coverage && matching.coverage !== 'provider-incomplete' ? { freshnessCoverage: matching.coverage } : {}),
      newerReportAvailable: !!matching && matching.newerReportAvailable,
      publicationCheckVerified: !!matching && succeeded === true && fresh && (!matching.coverage || matching.method === 'financialfilings' && matching.coverage === 'provider-incomplete') };
  }
  private async checkTreasuryAuctions(isin: string, sources: AnalysisSource[]) {
    const cusip = isin.slice(2, -1);
    const endpoint = new URL(TREASURY_AUCTION_INDEX);
    endpoint.searchParams.set('filter', `cusip:eq:${cusip}`);
    endpoint.searchParams.set('fields', 'cusip,auction_date,pdf_filenm_announcemt,pdf_filenm_comp_results');
    endpoint.searchParams.set('sort', '-auction_date');
    const response = await this.requestFetch(endpoint.href, { redirect: 'error', signal: AbortSignal.timeout(12000) });
    if (!response.ok) throw new Error('Das Auktionsverzeichnis des US-Finanzministeriums ist nicht erreichbar.');
    const { data } = JSON.parse((await readResponseBuffer(response, 500_000)).toString('utf8')) as {
      data?: { cusip?: unknown; auction_date?: unknown; pdf_filenm_announcemt?: unknown; pdf_filenm_comp_results?: unknown }[];
    };
    if (!Array.isArray(data) || !data.length || data.some(row => row?.cusip !== cusip
      || typeof row.auction_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(row.auction_date))) {
      throw new Error('Das Auktionsverzeichnis enthält keine eindeutigen Daten zur CUSIP.');
    }
    const latest = data.sort((a, b) => String(b.auction_date).localeCompare(String(a.auction_date)))[0];
    const directory: AnalysisSource[] = [];
    for (const [prefix, filename, title] of [
      ['A', latest.pdf_filenm_announcemt, 'TreasuryDirect – Auktionsankündigung'],
      ['R', latest.pdf_filenm_comp_results, 'TreasuryDirect – Auktionsergebnis'],
    ] as const) {
      if (filename === null || filename === 'null') continue;
      const match = typeof filename === 'string' ? treasuryAuctionFile.exec(filename) : null;
      if (!match || match[1] !== prefix) throw new Error('Das Auktionsverzeichnis enthält einen ungültigen PDF-Dateinamen.');
      const url = `${TREASURY_AUCTION_PDFS}${match[3]}/${filename}`;
      directory.push({ url, title: `${title} vom ${treasuryAuctionDate(url)}` });
    }
    if (!directory.length) throw new Error('Das Auktionsverzeichnis enthält keine zugeordneten Auktionsunterlagen.');
    const known = new Set(sources.filter(source => this.cache.get(source.url)?.identity === isin).map(source => source.url));
    const discovered = directory.filter(source => !known.has(source.url));
    this.freshnessChecks.set(isin, { sources: sources.map(source => source.url).sort(), checkedAt: this.now(), succeeded: true,
      method: 'treasury-auctions', newerReportAvailable: discovered.length > 0, directory, discovered });
    this.save();
  }
  private hasBrokerKidCheck(position: Pick<AnalysisPosition, 'isin' | 'type'>) {
    return !!this.readBrokerInstrument && ['Fund', 'ETF'].includes(position.type) && /^[A-Z]{2}[A-Z0-9]{9}\d$/.test(position.isin.trim().toUpperCase());
  }
  private async checkBrokerKid(isin: string, type: AnalysisPosition['type'], sources: AnalysisSource[]) {
    const fetchKid = (url: URL) => this.requestFetch(url.href, { redirect: 'error', signal: AbortSignal.timeout(12000) });
    let url = new URL(`https://assets.traderepublic.com/files/kids/PRIIPSEU_${isin}_de_DE.pdf`);
    let response = await fetchKid(url);
    if (response.status === 404 || response.status === 410) {
      let instrument: unknown;
      try { instrument = await this.readBrokerInstrument!(isin); }
      catch (error) {
        if (error instanceof TradeRepublicSessionRequiredError) throw error;
        throw new Error('Trade Republic: Instrumentdaten nicht abrufbar. Bitte die Verbindung prüfen.');
      }
      url = brokerKidUrl(instrument, isin);
      response = await fetchKid(url);
    }
    if (!response.ok) throw new Error('Trade Republic: Das Basisinformationsblatt konnte nicht geladen werden.');
    const bytes = await readResponseBuffer(response, MAX_BYTES);
    if (bytes.subarray(0, 5).toString() !== '%PDF-') throw new Error('Trade Republic: Das Basisinformationsblatt ist kein gültiges PDF.');
    const { PDFParse } = loadPdfParser();
    const parser = new PDFParse({ data: bytes });
    let plain: string;
    try { plain = (await parser.getText()).text; } finally { await parser.destroy(); }
    if (!new RegExp(`\\bISIN\\s*:?\\s*${isin}\\b`, 'i').test(plain) ||
      !/Basisinformationsblatt|Key Information Document|Document d['’]informations clés/i.test(plain)) {
      throw new Error('Trade Republic: Dokumentart oder ISIN im PDF konnte nicht bestätigt werden.');
    }
    const now = this.now();
    const period = productDocumentPeriod(plain, now);
    const excerpt = riskExcerpt(plain, type, false, isin);
    if (!excerpt) throw new Error('Trade Republic: Das Basisinformationsblatt enthält keinen auswertbaren Textauszug.');
    const hash = createHash('sha256').update(bytes).digest('hex');
    const source = { title: `Trade Republic – Basisinformationsblatt (${isin})${period ? ` · ${period}` : ''}`, url: url.origin + url.pathname };
    const loaded = sources.map(item => this.cache.get(item.url)).filter(doc => doc?.identity === isin);
    const previousKid = loaded.find(doc => doc?.sourceProvider === 'trade-republic-kid');
    const datedKid = previousKid ?? loaded.find(doc => kidLabel.test(doc?.source.title ?? '') || doc?.source.url === APOLLO_ELTIF_KID_ARCHIVE);
    if (datedKid?.period && (!period || period < datedKid.period) && datedKid.hash !== hash)
      throw new Error('Trade Republic: Das angebotene Basisinformationsblatt ist älter oder nicht eindeutig datiert.');
    const sameVersion = loaded.find(doc => doc?.hash === hash);
    const changed = !sameVersion;
    const brokerKid: RiskDocument = { source, excerpt, hash, period, identity: isin, fetchedAt: now, freshnessCheckedAt: now,
      sourceProvider: 'trade-republic-kid', excerptVersion: BROKER_KID_EXCERPT_VERSION };
    if (sameVersion?.sourceProvider === 'trade-republic-kid' && sameVersion.excerptVersion !== BROKER_KID_EXCERPT_VERSION) {
      this.cache.set(sameVersion.source.url, { ...brokerKid, source: sameVersion.source, fetchedAt: sameVersion.fetchedAt });
    }
    this.freshnessChecks.set(isin, { sources: sources.map(item => item.url).sort(), checkedAt: now, succeeded: true,
      method: 'trade-republic-kid', newerReportAvailable: changed, ...(changed ? { brokerKid, discovered: [source] } : {}) });
    this.save();
  }
  async checkPublicationFreshness(position: Pick<AnalysisPosition, 'isin' | 'type'>, sources: AnalysisSource[]) {
    const isin = position.isin.trim().toUpperCase();
    const pending = this.freshnessInFlight.get(isin);
    if (pending) { await pending; return this.publicationStatus(position, sources); }
    const task = this.performPublicationFreshness(position, sources);
    this.freshnessInFlight.set(isin, task);
    try { return await task; } finally { this.freshnessInFlight.delete(isin); }
  }
  private async performPublicationFreshness(position: Pick<AnalysisPosition, 'isin' | 'type'>, sources: AnalysisSource[]) {
    const isin = position.isin.trim().toUpperCase();
    if (!sources.length) throw new Error('Keine gespeicherten Berichte zum Abgleich vorhanden.');
    const status = this.publicationStatus(position, sources);
    if (!status.freshnessSupported) throw new Error('Für dieses Asset ist noch keine automatische Prüfung auf neue Berichte verfügbar.');
    try {
      if (status.freshnessMethod === 'treasury-auctions') {
        await this.checkTreasuryAuctions(isin, sources);
        return this.publicationStatus(position, sources);
      }
      const productPage = position.type === 'ETF' ? iSharesProductPage(sources) : undefined;
      if (this.hasBrokerKidCheck(position) && !productPage && !vanguardProductPage(sources)) {
        await this.checkBrokerKid(isin, position.type, sources);
        return this.publicationStatus(position, sources);
      }
      if (productPage) {
        const response = await this.requestFetch(productPage, { headers: { 'User-Agent': 'FinPal Desktop/1.0 (portfolio research)' }, signal: AbortSignal.timeout(15000) });
        if (!response.ok || (response.url && !iSharesProductPage([{ title: '', url: response.url }]))) throw new Error('iShares-Produktseite nicht erreichbar.');
        const html = (await readResponseBuffer(response, 5_000_000)).toString('utf8');
        const directory = iSharesDirectory(html, isin);
        const known = new Set(sources.map(source => source.url.split('?')[0]));
        const discovered = directory.filter(source => !known.has(source.url));
        // Compare the actual bytes of every loaded provider PDF, including stable URLs.
        for (const source of sources) {
          let url: URL;
          try { url = new URL(source.url); } catch { throw new Error('Ungültige Dokumentenquelle.'); }
          if (url.hostname !== 'www.ishares.com' || !/\.pdf$/i.test(url.pathname)) continue;
          const saved = this.cache.get(source.url);
          if (!saved || saved.identity !== isin || !/^[a-f0-9]{64}$/i.test(saved.hash)) throw new Error('Ein gespeicherter Dokumentenstand ist nicht vergleichbar.');
          const document = await this.requestFetch(source.url, { headers: { 'User-Agent': 'FinPal Desktop/1.0 (portfolio research)' }, signal: AbortSignal.timeout(30000) });
          if (!document.ok || (document.url && new URL(document.url).hostname !== 'www.ishares.com')) throw new Error('iShares-Dokument nicht erreichbar.');
          const bytes = await readResponseBuffer(document, MAX_BYTES);
          if (bytes.subarray(0, 5).toString() !== '%PDF-') throw new Error('Ungültiges iShares-PDF.');
          if (createHash('sha256').update(bytes).digest('hex') !== saved.hash && !discovered.some(item => item.url === source.url)) discovered.push(source);
        }
        this.freshnessChecks.set(isin, { sources: sources.map(source => source.url).sort(), checkedAt: this.now(), newerReportAvailable: discovered.length > 0,
          succeeded: true, method: 'ishares', discovered, directory });
        this.save();
        return this.publicationStatus(position, sources);
      }
      const vanguardPage = ['ETF', 'Fund'].includes(position.type) ? vanguardProductPage(sources) : undefined;
      if (vanguardPage) {
        const response = await this.requestFetch(vanguardPage, { headers: { 'User-Agent': 'FinPal Desktop/1.0 (portfolio research)' }, signal: AbortSignal.timeout(15000) });
        if (!response.ok || (response.url && !vanguardProductPage([{ title: '', url: response.url }]))) throw new Error('Vanguard-Produktseite nicht erreichbar.');
        const directory = vanguardDirectory((await readResponseBuffer(response, 5_000_000)).toString('utf8'), isin);
        const known = new Set(sources.map(source => source.url.split('?')[0]));
        const discovered = directory.filter(source => !known.has(source.url));
        for (const source of sources) {
          const url = new URL(source.url);
          if (url.hostname !== 'fund-docs.vanguard.com' || !/\.pdf$/i.test(url.pathname)) continue;
          const saved = this.cache.get(source.url);
          if (!saved || saved.identity !== isin || !/^[a-f0-9]{64}$/i.test(saved.hash)) throw new Error('Ein gespeicherter Dokumentenstand ist nicht vergleichbar.');
          const document = await this.requestFetch(source.url, { headers: { 'User-Agent': 'FinPal Desktop/1.0 (portfolio research)' }, signal: AbortSignal.timeout(30000) });
          if (!document.ok || (document.url && new URL(document.url).hostname !== 'fund-docs.vanguard.com')) throw new Error('Vanguard-Dokument nicht erreichbar.');
          const bytes = await readResponseBuffer(document, MAX_BYTES);
          if (bytes.subarray(0, 5).toString() !== '%PDF-') throw new Error('Ungültiges Vanguard-PDF.');
          if (createHash('sha256').update(bytes).digest('hex') !== saved.hash && !discovered.some(item => item.url === source.url)) discovered.push(source);
        }
        this.freshnessChecks.set(isin, { sources: sources.map(source => source.url).sort(), checkedAt: this.now(), newerReportAvailable: discovered.length > 0,
          succeeded: true, method: 'vanguard', discovered, directory });
        this.save();
        return this.publicationStatus(position, sources);
      }
      if (position.type === 'Stock' && /^CA[A-Z0-9]{10}$/.test(isin) && this.filingsKey?.()) {
        const key = this.filingsKey();
        const known = new Set(sources.map(source => source.url));
        const rows: any[] = [];
        let complete = false;
        let expectedCount: number | undefined;
        let lastDate = Infinity;
        for (let page = 1; page <= 20; page++) {
          const url = `https://api.financialreports.eu/filings/?company_isin=${encodeURIComponent(isin)}&page_size=100&view=full&ordering=-release_datetime&page=${page}`;
          const response = await this.requestFetch(url, { headers: { 'X-API-Key': key!, Accept: 'application/json' }, signal: AbortSignal.timeout(15000), redirect: 'error' });
          if (!response.ok) throw new Error(`FinancialFilings-Abfrage fehlgeschlagen (HTTP ${response.status}).`);
          const payload = JSON.parse((await readResponseBuffer(response, 2_000_000)).toString('utf8'));
          const batch: any[] = Array.isArray(payload) ? payload : payload?.results;
          if (!Array.isArray(batch) || !batch.length || (!Array.isArray(payload) && (!Number.isInteger(payload.count) || (expectedCount !== undefined && payload.count !== expectedCount))))
            throw new Error('Das Einreichungsverzeichnis ist leer, unvollständig oder während der Prüfung geändert worden.');
          if (!Array.isArray(payload)) expectedCount = payload.count;
          for (const row of batch) {
            const date = Date.parse(row?.release_datetime);
            if (!Number.isFinite(date) || date > lastDate) throw new Error('Die Reihenfolge der Einreichungen ist unvollständig oder ungültig.');
            lastDate = date;
          }
          rows.push(...batch);
          if (!Array.isArray(payload) && (rows.length > expectedCount! || (!payload.next && rows.length !== expectedCount)))
            throw new Error('Das Einreichungsverzeichnis ist unvollständig oder während der Prüfung geändert worden.');
          const present = new Set(rows.map(row => row.document_url ?? row.document));
          if ([...known].every(url => present.has(url))) {
            const oldestLoaded = Math.min(...rows.filter(row => known.has(row.document_url ?? row.document)).map(row => Date.parse(row.release_datetime)));
            if (lastDate < oldestLoaded || (!Array.isArray(payload) && !payload.next)) { complete = true; break; }
          }
          if (Array.isArray(payload) || !payload.next) { complete = !Array.isArray(payload) && rows.length === expectedCount; break; }
        }
        if (!complete) throw new Error('Das Einreichungsverzeichnis ist unvollständig; nicht alle geladenen Berichte konnten abgeglichen werden.');
        const valid = rows.filter(row => Array.isArray(row?.company?.isins) && row.company.isins.some((value: unknown) => typeof value === 'string' && value.toUpperCase() === isin)
          && typeof row.title === 'string' && typeof (row.document_url ?? row.document) === 'string' && Number.isFinite(Date.parse(row.release_datetime)));
        if (valid.length !== rows.length || !valid.some(row => known.has(row.document_url ?? row.document)))
          throw new Error('Die Einreichungen oder geladenen Berichte konnten dem Wertpapier nicht eindeutig zugeordnet werden.');
        const kind = (row: any): string | null => {
          const title = String(row.title ?? '').toLowerCase();
          const code = String(row.filing_type?.code ?? '').toUpperCase();
          if (/certification|certificate|\b52-109\b/.test(title)) return null;
          if (code === 'MDA' || /\bmd&a\b|management.?s? discussion/.test(title))
            return /annual|year.end/.test(title) ? 'annual-mda' : /interim|quarter|half.year/.test(title) ? 'interim-mda' : null;
          if (code === '10-K' || /annual financial statements/.test(title)) return 'annual-statements';
          if (code === 'IR' || /interim financial statements/.test(title)) return 'interim-statements';
          return null;
        };
        const loaded = valid.filter(row => known.has(row.document_url ?? row.document));
        const latestLoaded = Math.max(...loaded.map(row => Date.parse(row.release_datetime)));
        const discovered: AnalysisSource[] = valid.filter(row => {
          if (known.has(row.document_url ?? row.document)) return false;
          const type = kind(row);
          if (!type) return false;
          const sameKind = loaded.filter(item => kind(item) === type);
          if (!sameKind.length) return Date.parse(row.release_datetime) > latestLoaded;
          const periods = sameKind.map(item => item.period_ending_date).filter((value: unknown) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)).sort();
          const period = typeof row.period_ending_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.period_ending_date) ? row.period_ending_date : null;
          if (period && periods.length && period !== periods[periods.length - 1]) return period > periods[periods.length - 1];
          return Date.parse(row.release_datetime) > Math.max(...sameKind.map(item => Date.parse(item.release_datetime)));
        })
          .flatMap(row => { try { const parsed = new URL(row.document_url ?? row.document); return parsed.protocol === 'https:' && parsed.hostname === 'cdn.financialreports.eu' && !parsed.username && !parsed.password ? [{ title: row.title, url: parsed.href }] : []; } catch { return []; } });
        this.freshnessChecks.set(isin, { sources: sources.map(source => source.url).sort(), checkedAt: this.now(), newerReportAvailable: discovered.length > 0,
          succeeded: true, method: 'financialfilings', discovered });
        this.save();
        return this.publicationStatus(position, sources);
      }
      if (isin === 'DE0008232125') {
        const result = await this.lufthansaReportFreshness(position, sources, true);
        if (!result.verified) throw new Error('Die Berichtsübersicht konnte nicht zuverlässig geprüft werden.');
        this.freshnessChecks.set(isin, { sources: sources.map(source => source.url).sort(), checkedAt: this.now(), newerReportAvailable: result.newerReportAvailable, succeeded: true });
        this.save();
        return this.publicationStatus(position, sources);
      }
      if (position.type === 'Stock' && !SEC_CIK_BY_ISIN[isin] && !this.cikCache.get(isin)?.cik && this.filingsKey?.()) {
        const periods = sources.map(source => this.cache.get(source.url)?.period).filter((period): period is string => !!period && /^\d{4}-\d{2}-\d{2}$/.test(period));
        if (!periods.length) throw new Error('Für die geladenen Berichte fehlt eine vergleichbare Berichtsperiode.');
        periods.sort();
        const latest = periods[periods.length - 1];
        const rows: any[] = [];
        const ids = new Set<number>();
        let lastRelease = Infinity;
        let count: number | undefined;
        let complete = false;
        for (let page = 1; page <= 5; page++) {
          const query = new URLSearchParams({ company_isin: isin, types: '10-K,10-K-ESEF,IR', page_size: '100', view: 'full', ordering: '-release_datetime', page: String(page) });
          const response = await this.requestFetch(`https://api.financialreports.eu/filings/?${query}`, { headers: { 'X-API-Key': this.filingsKey()!, Accept: 'application/json' }, signal: AbortSignal.timeout(15000), redirect: 'error' });
          if (!response.ok) throw new Error(`FinancialFilings-Abfrage fehlgeschlagen (HTTP ${response.status}).`);
          const payload = JSON.parse((await readResponseBuffer(response, 2_000_000)).toString('utf8'));
          if (!Array.isArray(payload?.results) || !Number.isInteger(payload.count) || (count !== undefined && count !== payload.count)) throw new Error('Das Einreichungsverzeichnis ist unvollständig.');
          count = payload.count;
          for (const row of payload.results) {
            const released = Date.parse(row?.release_datetime);
            if (!Number.isInteger(row?.id) || ids.has(row.id) || !Number.isFinite(released) || released > lastRelease)
              throw new Error('Das Einreichungsverzeichnis ist unvollständig oder die Reihenfolge ist ungültig.');
            ids.add(row.id);
            lastRelease = released;
          }
          rows.push(...payload.results);
          if (rows.length > count! || (payload.next && !payload.results.length)) throw new Error('Das Einreichungsverzeichnis ist unvollständig.');
          if (!payload.next) { complete = rows.length === count; break; }
        }
        if (!complete) throw new Error('Das Einreichungsverzeichnis ist unvollständig.');
        const known = new Set(sources.map(source => source.url));
        const filings: { source: AnalysisSource; period: string; issuer: string }[] = rows.flatMap(row => {
          if (!Array.isArray(row?.company?.isins) || !row.company.isins.some((item: unknown) => typeof item === 'string' && item.toUpperCase() === isin)
            || !['10-K', '10-K-ESEF', 'IR'].includes(row?.filing_type?.code) || typeof row.period_ending_date !== 'string'
            || !/^\d{4}-\d{2}-\d{2}$/.test(row.period_ending_date) || row.period_ending_date <= latest
            || Date.parse(row.period_ending_date) > this.now() || typeof row.title !== 'string' || typeof row.company?.name !== 'string') return [];
          try {
            const url = new URL(row.document_url ?? row.document);
            return url.protocol === 'https:' && url.hostname === 'cdn.financialreports.eu' && !url.username && !url.password && /\.pdf$/i.test(url.pathname) && !known.has(url.href)
              ? [{ source: { title: `${row.title} · Periode bis ${row.period_ending_date}`, url: url.href }, period: row.period_ending_date, issuer: row.company.name }] : [];
          } catch { return []; }
        });
        const discovered = filings.map(item => item.source);
        this.freshnessChecks.set(isin, { sources: sources.map(source => source.url).sort(), checkedAt: this.now(), newerReportAvailable: discovered.length > 0,
          succeeded: true, method: 'financialfilings', discovered, filings, coverage: 'period-comparison-incomplete' });
        this.save();
        return this.publicationStatus(position, sources);
      }
      let newerReportAvailable: boolean;
      let coverage: 'sec-prospectus-incomplete' | undefined;
      {
        const cik = SEC_CIK_BY_ISIN[isin] || this.cikCache.get(isin)?.cik;
        if (!cik) throw new Error('Keine verlässlich zugeordnete SEC-Kennung vorhanden.');
        const response = await this.requestFetch(`https://data.sec.gov/submissions/CIK${cik}.json`, {
          headers: { 'User-Agent': 'FinPal Desktop/1.0 (portfolio research)' }, signal: AbortSignal.timeout(10000),
        });
        if (!response.ok) throw new Error('Das SEC-Einreichungsverzeichnis konnte nicht geprüft werden.');
        const submission = await response.json() as SecSubmission;
        const filings = await this.secFinancialReports(cik, submission);
        const known = new Set(sources.map(source => source.url));
        const identity = this.cikCache.get(isin);
        const prospectus = identity?.prospectus;
        const entries = secProspectusEntries(cik, submission);
        const anchor = prospectus && entries.find(filing => filing.url === prospectus);
        if (prospectus && anchor) {
          if (!/^[A-Z0-9]{12}$/.test(isin)) throw new Error('Die ISIN ist für den Prospektabgleich ungültig.');
          const recent = submission.filings?.recent;
          const savedIndexes = recent?.accessionNumber?.flatMap((number, index) => {
            const accession = number.replace(/-/g, '');
            if (!/^\d{18}$/.test(accession)) return [];
            const directory = 'https://www.sec.gov/Archives/edgar/data/' + Number(cik) + '/' + accession + '/';
            return sources.some(source => source.url.startsWith(directory)) ? [index] : [];
          }) ?? [];
          if (!savedIndexes.length) throw new Error('Die geladenen SEC-Berichte konnten im aktuellen Verzeichnis nicht datiert werden.');
          const latestIndex = Math.min(...savedIndexes);
          const newer = entries.filter(entry => entry.index < latestIndex && !known.has(entry.url));
          if (newer.length > 12) throw new Error('Zu viele neuere SEC-Prospekte für einen vollständigen automatischen Abgleich.');
          const fetchProspectus = async (url: string) => {
            const document = await this.requestFetch(url, { headers: { 'User-Agent': 'FinPal Desktop/1.0 (portfolio research)' }, signal: AbortSignal.timeout(10000) });
            if (!document.ok || (document.url && document.url !== url)) throw new Error('Ein SEC-Prospekt konnte nicht geprüft werden.');
            return prospectusText((await readResponseBuffer(document, MAX_BYTES)).toString('utf8'));
          };
          const original = newer.length ? await fetchProspectus(prospectus) : '';
          const shareClass = original ? securityClassForIsin(original, isin) : null;
          let pending: SecProspectus | undefined;
          let ambiguous = false;
          for (const entry of newer) {
            const text = await fetchProspectus(entry.url);
            const exactIsin = new RegExp(`\\bISIN\\b.{0,200}\\b${isin}\\b`).test(text);
            const matchingClass = entry.form !== 'FWP' && shareClass !== null
              && new RegExp(`\\bCLASS\\s+${shareClass}\\s+(?:COMMON|ORDINARY)\\s+(?:STOCK|SHARES?)\\b`).test(text);
            if (exactIsin || matchingClass) { pending = entry; break; }
            if (entry.form === 'FWP' || !shareClass || !/\bCLASS\s+[A-Z0-9]{1,4}\s+(?:COMMON|ORDINARY)\s+(?:STOCK|SHARES?)\b/.test(text)) ambiguous = true;
          }
          if (pending && identity) identity.newerProspectus = { url: pending.url, title: pending.title };
          const regularNewer = filings.some(filing => {
            const accession = new URL(filing.url).pathname.split('/')[5];
            const index = recent?.accessionNumber?.findIndex(number => number.replace(/-/g, '') === accession) ?? -1;
            return index >= 0 && index < latestIndex && !known.has(filing.url);
          });
          newerReportAvailable = !!pending || regularNewer;
          if (!newerReportAvailable && ambiguous) coverage = 'sec-prospectus-incomplete';
        } else {
          if (!filings.length) throw new Error('Für den Abgleich wurden keine regelmäßigen SEC-Geschäftsberichte und kein zugeordneter Prospekt im aktuellen Verzeichnis gefunden.');
          newerReportAvailable = filings.some(filing => !known.has(filing.url));
        }
      }
      this.freshnessChecks.set(isin, { sources: sources.map(source => source.url).sort(), checkedAt: this.now(), newerReportAvailable, succeeded: true, ...(coverage ? { coverage } : {}) });
      this.save();
      return this.publicationStatus(position, sources);
    } catch (error) {
      const prior = this.freshnessChecks.get(isin);
      const currentSources = sources.map(source => source.url).sort();
      const previousFinding = prior && JSON.stringify(prior.sources) === JSON.stringify(currentSources) && prior.newerReportAvailable;
      const message = error instanceof Error && /^(FinancialFilings-Abfrage fehlgeschlagen \(HTTP \d+\)|Das Einreichungsverzeichnis|Das Auktionsverzeichnis|Die Einreichungen|Die Reihenfolge|Trade Republic:)/.test(error.message)
        ? error.message.slice(0, 300) : 'Der Abruf oder die Verarbeitung der Berichtsdaten ist fehlgeschlagen.';
      const sameSources = prior && JSON.stringify(prior.sources) === JSON.stringify(currentSources);
      this.freshnessChecks.set(isin, { sources: currentSources, checkedAt: this.now(), newerReportAvailable: !!previousFinding, succeeded: false, error: message,
        ...(sameSources && prior.method ? { method: prior.method, discovered: prior.discovered, filings: prior.filings, directory: prior.directory, coverage: prior.coverage, brokerKid: prior.brokerKid } : {}) });
      try { this.save(); } catch { /* The failed attempt remains visible during this run. */ }
      throw error;
    }
  }

  async lufthansaReportFreshness(position: Pick<AnalysisPosition, 'isin'>, sources: AnalysisSource[], force = false): Promise<{ newerReportAvailable: boolean; verified: boolean }> {
    if (position.isin.trim().toUpperCase() !== 'DE0008232125') return { newerReportAvailable: false, verified: true };
    if (!sources.length) return { newerReportAvailable: false, verified: false };
    let latestPeriod: string | null;
    const cached = this.lufthansaReportIndexCache;
    if (!force && cached && this.now() >= cached.fetchedAt && this.now() - cached.fetchedAt < DAY) {
      if (!cached.verified) return { newerReportAvailable: false, verified: false };
      latestPeriod = cached.latestPeriod;
    }
    else {
      try {
        const response = await this.requestFetch(LUFTHANSA_REPORT_INDEX, { headers: { 'User-Agent': 'FinPal Desktop/1.0 (portfolio research)' },
          signal: AbortSignal.timeout(10000) });
        if (!response.ok || Number(response.headers.get('content-length')) > 2_000_000) {
          this.lufthansaReportIndexCache = { fetchedAt: this.now(), latestPeriod: null, verified: false };
          return { newerReportAvailable: false, verified: false };
        }
        const html = await response.text();
        if (html.length > 2_000_000) {
          this.lufthansaReportIndexCache = { fetchedAt: this.now(), latestPeriod: null, verified: false };
          return { newerReportAvailable: false, verified: false };
        }
        const links = lufthansaReportLinks(html, LUFTHANSA_REPORT_INDEX, this.now());
        latestPeriod = links.map(lufthansaReportPeriod).filter((period): period is string => !!period).sort().slice(-1)[0] ?? null;
        this.lufthansaReportIndexCache = { fetchedAt: this.now(), latestPeriod, verified: !!latestPeriod };
        if (!latestPeriod) return { newerReportAvailable: false, verified: false };
      } catch {
        this.lufthansaReportIndexCache = { fetchedAt: this.now(), latestPeriod: null, verified: false };
        return { newerReportAvailable: false, verified: false };
      }
    }
    const loadedPeriod = sources.map(source => lufthansaReportPeriod(source.url)).filter((period): period is string => !!period).sort().slice(-1)[0];
    return { newerReportAvailable: !loadedPeriod || !!latestPeriod && latestPeriod > loadedPeriod, verified: true };
  }
  private async secFinancialReports(cik: string, submission: SecSubmission, signal?: AbortSignal,
    unavailable?: SecReport[]): Promise<SecReport[]> {
    const reports = await Promise.all(secUrls(cik, submission).map(async filing => {
      if (!/^SEC 6-K(?: |$)/.test(filing.title) || filing.title.startsWith('SEC 6-K financial report ')) return filing;
      try {
        const response = await this.requestFetch(filing.url, {
          headers: { 'User-Agent': 'FinPal Desktop/1.0 (portfolio research)' },
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
        });
        if (!response.ok || (response.url && response.url !== filing.url)) throw new Error('SEC 6-K unavailable');
        const html = (await readResponseBuffer(response, MAX_BYTES)).toString('utf8');
        const text = prospectusText(html);
        if (/\b(?:BALANCE SHEETS?|STATEMENTS OF FINANCIAL POSITION)\b/.test(text)
          && /\b(?:STATEMENTS? OF (?:OPERATIONS|INCOME|CASH FLOWS)|INCOME STATEMENTS?)\b/.test(text))
          return { ...filing, title: filing.title.replace('SEC 6-K', 'SEC 6-K financial report') };
        const folder = new URL('.', filing.url).href;
        for (const link of html.matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a\s*>/gi)) {
          const label = prospectusText(decodeEntities(link[2]));
          if (!/\b(?:FINANCIAL RESULTS|EARNINGS RELEASE|FINANCIAL STATEMENTS)\b/.test(label)
            || /\b(?:SCHEDULES?|PLANS? TO|WILL (?:REPORT|RELEASE|ANNOUNCE)|TO (?:REPORT|RELEASE|ANNOUNCE)|RELEASE DATE|CONFERENCE CALL)\b/.test(label)) continue;
          const url = new URL(decodeEntities(link[1]), folder).href;
          if (url !== filing.url && url.startsWith(folder) && /^[a-z0-9._-]+\.html?$/i.test(url.slice(folder.length)))
            return { url, title: 'SEC 6-K – ' + label.trim().slice(0, 180), period: null };
        }
        return null;
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        if (!unavailable) throw error;
        unavailable.push(filing);
        return null;
      }
    }));
    return reports.filter((report): report is SecReport => report !== null);
  }
  private async resolveCik(position: AnalysisPosition, signal?: AbortSignal): Promise<string | null> {
    const known = SEC_CIK_BY_ISIN[position.isin.trim().toUpperCase()];
    if (known) return known;
    if (position.type !== 'Stock' || !position.isin.trim().toUpperCase().startsWith('US')) return null;
    const isin = position.isin.trim().toUpperCase();
    const stored = this.cikCache.get(isin);
    if (stored?.cik && this.now() - stored.fetchedAt < DAY) return stored.cik;
    if (stored) this.tickerDirectory = undefined;
    const ticker = position.symbol.trim().toUpperCase().replace(/^[A-Z]+:/, '').split('.')[0];
    try {
      this.tickerDirectory ??= this.requestFetch('https://www.sec.gov/files/company_tickers.json', {
        headers: { 'User-Agent': 'FinPal Desktop/1.0 (portfolio research)' },
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
      }).then(async response => {
        if (!response.ok) throw new Error('SEC ticker directory unavailable');
        const value = await response.json() as Record<string, { cik_str: number; ticker: string; title: string }>;
        return Object.values(value).filter(item => Number.isInteger(item.cik_str) && typeof item.ticker === 'string' && typeof item.title === 'string');
      });
      const directory = await this.tickerDirectory;
      const matches = directory.filter(item => /^[A-Z]{1,6}$/.test(ticker) && item.ticker.toUpperCase() === ticker);
      const words = position.name.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/)
        .filter(word => word.length >= 4 && !['corporation', 'company', 'holding', 'holdings', 'limited', 'group', 'stock'].includes(word));
      const match = matches.length === 1 && words.length > 0 && words.slice(0, 2)
        .every(word => matches[0].title.toLowerCase().includes(word)) ? matches[0] : null;
      let cik = match ? String(match.cik_str).padStart(10, '0') : null;
      let prospectus: string | undefined;
      if (!cik && /^US[A-Z0-9]{10}$/.test(isin)) {
        const normalized = (name: string) => name.toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim().split(/\s+/)
          .filter(word => !['INC', 'INCORPORATED', 'CORP', 'CORPORATION', 'COMPANY', 'CO', 'PBC', 'PLC', 'LTD', 'LIMITED'].includes(word)).join(' ');
        const name = normalized(position.name);
        const named = name.length >= 5 ? directory.filter(item => normalized(item.title) === name) : [];
        const unique = [...new Set(named.map(item => item.cik_str))];
        if (unique.length === 1) {
          const candidate = String(unique[0]).padStart(10, '0');
          const response = await this.requestFetch(`https://data.sec.gov/submissions/CIK${candidate}.json`, {
            headers: { 'User-Agent': 'FinPal Desktop/1.0 (portfolio research)' },
            signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
          });
          if (!response.ok) throw new Error('SEC submissions unavailable');
          const submission = await response.json() as SecSubmission;
          for (const filing of secProspectuses(candidate, submission)) {
            try {
              const document = await this.requestFetch(filing.url, { headers: { 'User-Agent': 'FinPal Desktop/1.0 (portfolio research)' },
                signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000) });
              if (!document.ok || (document.url && document.url !== filing.url)) continue;
              const html = (await readResponseBuffer(document, MAX_BYTES)).toString('utf8');
              const text = html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').toUpperCase();
              const identity = new RegExp(`\\bISIN\\b.{0,200}\\b${isin}\\b`);
              if (identity.test(text)) { cik = candidate; prospectus = filing.url; break; }
            } catch { if (signal?.aborted) throw signal.reason; }
          }
        }
      }
      const sameIssuer = !!cik && cik === stored?.cik;
      const verifiedProspectus = prospectus || (sameIssuer ? stored?.prospectus : undefined);
      this.cikCache.set(isin, { fetchedAt: this.now(), cik, ...(verifiedProspectus ? { prospectus: verifiedProspectus } : {}),
        ...(sameIssuer && stored?.newerProspectus ? { newerProspectus: stored.newerProspectus } : {}) });
      try { this.save(); } catch { /* The lookup remains available during this run. */ }
      return cik;
    } catch {
      this.tickerDirectory = undefined;
      if (signal?.aborted) throw signal.reason;
      return null;
    }
  }
  private async collectBitcoin(signal?: AbortSignal, forceRefresh = false): Promise<RiskDocumentSet> {
    const documents: RiskDocument[] = [];
    const gaps: string[] = [];
    let sourceFailures = 0;
    for (const source of [...bitcoinPrimarySources, ...germanPrivateCryptoTaxSources]) {
      const stored = this.cache.get(source.url);
      const tradeRepublicPolicy = source.url === 'https://assets.traderepublic.com/assets/files/EN_ExecutionPolicy.pdf';
      const micarRegulation = source.url === bitcoinMiCarSource.url;
      const bmfTaxLetter = source.url === germanPrivateCryptoTaxSources[0].url;
      const estgTaxLaw = source.url === germanPrivateCryptoTaxSources[1].url;
      const miningPoolSource = source.url === bitcoinMiningPoolSource.url;
      const networkSource = !tradeRepublicPolicy && !micarRegulation && !bmfTaxLetter && !estgTaxLaw && !miningPoolSource;
      const identity = tradeRepublicPolicy ? 'trade-republic-casp' : micarRegulation ? 'eu-micar'
        : bmfTaxLetter ? 'german-bmf-crypto-tax' : estgTaxLaw ? 'german-estg-23'
          : miningPoolSource ? 'bitcoin-mining-pools' : 'bitcoin-network';
      const excerptVersion = miningPoolSource ? 1 : tradeRepublicPolicy || micarRegulation ? 4 : 3;
      if (!forceRefresh && stored?.identity === identity && stored.excerptVersion === excerptVersion
        && this.now() - (stored.freshnessCheckedAt ?? stored.fetchedAt) < DAY && (stored.freshnessCheckedAt ?? stored.fetchedAt) <= this.now()) {
        documents.push(stored);
        continue;
      }
      try {
        const response = await this.requestFetch(source.url, { headers: { 'User-Agent': 'FinPal Desktop/1.0 (portfolio research)',
          ...(miningPoolSource ? { Accept: 'application/json' } : {}) },
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(12000)]) : AbortSignal.timeout(12000) });
        const contentLength = response.headers.get('content-length');
        if (!response.ok || (response.url && response.url !== source.url)
          || (contentLength !== null && (!/^\d+$/.test(contentLength) || Number(contentLength) > 2_000_000)))
          throw new Error('Bitcoin documentation unavailable');
        const data = await readResponseBuffer(response, 2_000_000);
        const fetchedAt = this.now();
        let plain = data.toString('utf8');
        if (!miningPoolSource && ((response.headers.get('content-type') ?? '').toLowerCase().includes('pdf')
          || source.url.toLowerCase().endsWith('.pdf'))) {
          const { PDFParse } = loadPdfParser();
          const parser = new PDFParse({ data: new Uint8Array(data) });
          try { plain = (await parser.getText()).text; }
          finally { await parser.destroy(); }
        }
        const legalText = tradeRepublicPolicy || micarRegulation ? decodeEntities(plain
          .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
          .replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ') : '';
        const excerpt = miningPoolSource ? bitcoinMiningPoolExcerpt(data, fetchedAt)
          : tradeRepublicPolicy ? cryptoServiceProviderEvidence.exec(legalText)?.[0]
            : micarRegulation ? cryptoServiceRuleEvidence.exec(legalText)?.[0] : riskExcerpt(plain, 'Crypto');
        const evidence = `${plain}\n${excerpt}`;
        const valid = tradeRepublicPolicy || micarRegulation
          ? !!excerpt
            : bmfTaxLetter
              ? /Kryptowerte/i.test(evidence) && /ertragsteuerrechtlich(?:e|en) Behandlung/i.test(evidence)
              : estgTaxLaw
                ? /§\s*23/i.test(evidence) && /private Veräußerungsgeschäfte/i.test(evidence)
                : miningPoolSource || (/Bitcoin/i.test(excerpt)
                  && /block.?chain|wallet|consensus|private key|bitcoin price/i.test(excerpt));
        if (!excerpt || !valid) throw new Error('Bitcoin source identity or required evidence missing');
        const document: RiskDocument = { source, excerpt, hash: createHash('sha256').update(data).digest('hex'),
          fetchedAt, freshnessCheckedAt: fetchedAt, period: null, identity, excerptVersion };
        this.cache.set(source.url, document);
        documents.push(document);
        try { this.save(); } catch { /* This run can still use the downloaded document. */ }
      } catch {
        if (signal?.aborted) throw signal.reason;
        if (networkSource && stored?.identity === identity) documents.push(stored);
        sourceFailures++;
        if (tradeRepublicPolicy) gaps.push(`Trade-Republic-Ausführungsrichtlinie konnte nicht aktuell geladen oder validiert werden: ${source.url}`);
        else if (micarRegulation) gaps.push(`EU-MiCAR-Primärtext konnte nicht aktuell geladen oder validiert werden: ${source.url}`);
        else if (bmfTaxLetter) gaps.push(`BMF-Primärquelle zur Kryptobesteuerung konnte nicht aktuell geladen oder validiert werden: ${source.url}`);
        else if (estgTaxLaw) gaps.push(`§ 23 EStG konnte nicht aktuell geladen oder validiert werden: ${source.url}`);
        else if (miningPoolSource) {
          gaps.push(`Aktuelle Bitcoin-Mining-Pool-Daten konnten nicht geladen oder validiert werden: ${source.url}`);
        }
        else {
          gaps.push(`Bitcoin-Projektdokumentation konnte nicht aktuell geladen werden: ${source.url}`);
        }
      }
    }
    if (!documents.some(document => document.identity === 'bitcoin-network'))
      gaps.push('Keine lesbare Bitcoin-Projektdokumentation für die Risikoprüfung verfügbar.');
    if (this.tradeRepublicContractDocuments) {
      try {
        const storedDocuments = await this.tradeRepublicContractDocuments.loadForRiskReview();
        for (const stored of storedDocuments) {
          const excerpt = riskExcerpt(stored.text, 'Crypto', false, 'BTC');
          if (!excerpt) continue;
          documents.push({
            source: { title: `Trade Republic: ${stored.title}`, url: 'https://app.traderepublic.com/' },
            excerpt, hash: stored.hash, fetchedAt: stored.fetchedAt, period: stored.eventDate?.slice(0, 10) ?? null,
            identity: 'trade-republic-bitcoin-product', excerptVersion: 1,
          });
        }
      } catch (error) {
        sourceFailures++;
        const detail = error instanceof Error ? error.message : 'unbekannter Lesefehler';
        gaps.push(`Gespeicherte Trade-Republic-Vertragsunterlagen konnten nicht gelesen werden: ${detail}`);
      }
    }
    // Undated protocol documentation is not a financial report or current market telemetry.
    return { documents, gaps, discoveryChecked: sourceFailures === 0 };
  }
  async equityListing(position: AnalysisPosition, signal: AbortSignal) {
    const isin = position.isin.trim().toUpperCase();
    if (position.type !== 'Stock' || !/^[A-Z]{2}[A-Z0-9]{9}\d$/.test(isin)) return null;
    const url = `https://www.tradegatebsx.com/orderbuch.php?isin=${isin}`;
    try {
      const response = await this.requestFetch(url, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
        redirect: 'error',
      });
      if (!response.ok) return null;
      const bytes = await readResponseBuffer(response, 500_000);
      const charset = response.headers.get('content-type')?.match(/charset=([\w-]+)/i)?.[1]
        ?? bytes.subarray(0, 2048).toString('ascii').match(/charset=([\w-]+)/i)?.[1];
      const html = new TextDecoder(charset ?? 'utf-8').decode(bytes);
      const text = (value: string) => decodeEntities(value.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
      const name = html.match(/<h[12]\b[^>]*>([\s\S]*?)<\/h[12]>/gi)?.map(text).find(value => value && !/^Tradegate(?: BSX)?$/i.test(value));
      const rows = [...html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map(row =>
        [...row[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(cell => text(cell[1])));
      const header = rows.findIndex(row => row[0] === 'WKN' && row[2] === 'ISIN');
      const listing = header < 0 ? undefined : rows[header + 1];
      if (!name || !listing || !/^[A-Z0-9]{6}$/.test(listing[0] ?? '') || !listing[1] || listing[2] !== isin) return null;
      return { assetId: position.id, isin, name, exchangeSymbol: listing[1], wkn: listing[0],
        source: { title: `Tradegate BSX: ${name} (${isin})`, url } };
    } catch {
      if (signal.aborted) throw signal.reason;
      return null;
    }
  }

  async collect(position: AnalysisPosition, signal?: AbortSignal, sourceHints: AnalysisSource[] = [], forceRefresh = false,
    onSpaceXStep?: (step: 'sec-discovery' | 'download' | 'pdf-parse' | 'risk-excerpt') => void): Promise<RiskDocumentSet> {
    if (isBitcoinResearchPosition(position)) return this.collectBitcoin(signal, forceRefresh);
    const isin = position.isin.trim().toUpperCase();
    const spaceX = isin === 'US84615Q1031';
    const startedAt = Date.now();
    if (spaceX) logSpaceX('collect-start', { forceRefresh, aborted: !!signal?.aborted });
    // A current cached SEC filing is already the reviewed primary report. Reuse it
    // before resolving the SEC submissions directory, which otherwise adds an
    // unnecessary network dependency to every portfolio analysis.
    if (!forceRefresh && isin === 'US84615Q1031') {
      const cached = [...this.cache.values()].filter(document => document.source.url.startsWith('https://www.sec.gov/Archives/edgar/data/1181412/')
        && document.excerptVersion === stockExcerptVersion(isin) && this.now() - (document.freshnessCheckedAt ?? document.fetchedAt) < DAY
        && (document.freshnessCheckedAt ?? document.fetchedAt) <= this.now());
      if (cached.length) {
        const latest = cached.sort((a, b) => b.fetchedAt - a.fetchedAt)[0];
        if (spaceX) logSpaceX('cache-hit', { elapsedMs: Date.now() - startedAt, source: safeSource(latest.source.url) });
        return { documents: [latest], gaps: [], discoveryChecked: true };
      }
    }
    const curated = new Set(knownResearchSources(position).map(value => new URL(value).toString()));
    const issuerHost = ISSUER_HOST_BY_ISIN[position.isin.trim().toUpperCase()];
    const cik = await this.resolveCik(position, signal);
    let providerDirectory = this.freshnessChecks.get(isin);
    if (forceRefresh && position.type === 'Bond') {
      const loaded = this.cachedSources(position, []);
      const status = this.publicationStatus(position, loaded);
      if (status.freshnessMethod === 'treasury-auctions' && status.freshnessDue) {
        try { await this.checkPublicationFreshness(position, loaded); }
        catch { if (signal?.aborted) throw signal.reason; }
        providerDirectory = this.freshnessChecks.get(isin);
      }
    }
    if (forceRefresh && providerDirectory?.method === 'financialfilings' && providerDirectory.coverage === 'period-comparison-incomplete'
      && providerDirectory.newerReportAvailable && !providerDirectory.filings && this.filingsKey?.()) {
      try { await this.checkPublicationFreshness(position, providerDirectory.sources.map(url => ({ title: '', url }))); }
      catch { if (signal?.aborted) throw signal.reason; }
      providerDirectory = this.freshnessChecks.get(isin);
    }
    const providerFilings = position.type === 'Stock' && providerDirectory?.method === 'financialfilings'
      && providerDirectory.coverage === 'period-comparison-incomplete' && providerDirectory.succeeded ? providerDirectory.filings ?? [] : [];
    const providerCandidates = new Map(providerFilings.filter(item => {
      try { const url = new URL(item.source.url); return url.protocol === 'https:' && url.hostname === 'cdn.financialreports.eu'
        && !url.username && !url.password && /\.pdf$/i.test(url.pathname) && /^\d{4}-\d{2}-\d{2}$/.test(item.period)
        && typeof item.issuer === 'string' && item.issuer.length > 0; } catch { return false; }
    }).map(item => [item.source.url, item]));
    const cachedProvider = [...this.cache.values()].filter(document => position.type === 'Stock' && document.identity === isin && document.period && document.sourceProvider === 'financialfilings-period'
      && (() => { try { const url = new URL(document.source.url); return url.protocol === 'https:' && url.hostname === 'cdn.financialreports.eu' && !url.username && !url.password && /\.pdf$/i.test(url.pathname); } catch { return false; } })());
    const providerAllowed = new Set([...providerCandidates.keys(), ...cachedProvider.map(document => document.source.url)]);
    const candidates = [...curated].filter(url => allowedDocumentUrl(url, curated, issuerHost, cik) &&
      (/\.(?:htm|html|pdf)(?:$|\?|\/)/i.test(url) ||
        (position.isin.trim().toUpperCase() === 'US47759T1007' && url.includes('/news-release-details/jinkosolar-announces-'))));
    candidates.unshift(...providerCandidates.keys(), ...cachedProvider.map(document => document.source.url));
    const treasuryDirectory = position.type === 'Bond' && providerDirectory?.method === 'treasury-auctions'
      ? (providerDirectory.directory ?? []).filter(source => treasuryAuctionUrl(source.url)) : [];
    const cachedTreasurySources = position.type === 'Bond' ? [...this.cache.values()]
      .filter(document => document.identity === isin && treasuryAuctionUrl(document.source.url)).map(document => document.source) : [];
    const availableAuctions = forceRefresh ? treasuryDirectory : treasuryDirectory.filter(source => this.cache.get(source.url)?.identity === isin);
    candidates.unshift(...[...availableAuctions, ...cachedTreasurySources].map(source => source.url));
    if (position.type === 'ETF' && providerDirectory?.method === 'ishares' && providerDirectory.succeeded
      && providerDirectory.directory && iSharesProductPage(providerDirectory.sources.map(url => ({ title: '', url })))) {
      candidates.unshift(iSharesProductPage(providerDirectory.sources.map(url => ({ title: '', url })))!);
      for (const source of providerDirectory.directory.slice().reverse()) {
        try {
          const url = new URL(source.url);
          if (url.protocol === 'https:' && url.hostname === 'www.ishares.com' && !url.username && !url.password
            && /^\/gls-download\/literature\/(?:kiid|prospectus|annual-report)\/[a-z0-9._-]+\.pdf$/i.test(url.pathname)) candidates.unshift(url.href);
        } catch { /* Ignore damaged cached entries. */ }
      }
    }
    if (['ETF', 'Fund'].includes(position.type) && providerDirectory?.method === 'vanguard' && providerDirectory.succeeded && providerDirectory.directory) {
      const page = vanguardProductPage(providerDirectory.sources.map(url => ({ title: '', url })));
      if (page) {
        for (const source of providerDirectory.directory.slice().reverse()) {
          try { const url = new URL(source.url); if (url.protocol === 'https:' && url.hostname === 'fund-docs.vanguard.com'
            && !url.username && !url.password && /\.pdf$/i.test(url.pathname)) candidates.unshift(url.href); } catch { /* Ignore damaged cache entries. */ }
        }
        for (const value of providerDirectory.sources.slice().reverse()) {
          try { const url = new URL(value); if (url.protocol === 'https:' && url.hostname === 'fund-docs.vanguard.com' && !url.username && !url.password && /\.pdf$/i.test(url.pathname)) candidates.unshift(url.href); } catch { /* Ignore damaged cache entries. */ }
        }
        candidates.unshift(page);
      }
    }
    if (position.isin.trim().toUpperCase() === APOLLO_ELTIF_ISIN && curated.has(APOLLO_ELTIF_KID_ARCHIVE))
      candidates.unshift(APOLLO_ELTIF_KID_ARCHIVE);
    if (position.isin.trim().toUpperCase() === 'DE0008232125') {
      try {
        const response = await this.requestFetch(LUFTHANSA_REPORT_INDEX, { headers: { 'User-Agent': 'FinPal Desktop/1.0 (portfolio research)' },
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000) });
        if (!response.ok || Number(response.headers.get('content-length')) > 2_000_000) throw new Error('Report index unavailable');
        const html = await response.text();
        if (html.length > 2_000_000) throw new Error('Report index too large');
        const discovered = lufthansaReportLinks(html, LUFTHANSA_REPORT_INDEX, this.now());
        const newest = (pattern: RegExp) => discovered.filter(url => pattern.test(url))
          .sort((a, b) => lufthansaReportPeriod(b)!.localeCompare(lufthansaReportPeriod(a)!))[0];
        for (const url of [newest(/\/LH-AR-/), newest(/\/L[HG]-QR-/)].filter((value): value is string => !!value)) {
          curated.add(url);
          candidates.unshift(url);
        }
      } catch { if (signal?.aborted) throw signal.reason; }
    }
    if (position.type !== 'Stock') candidates.push(...[...curated].filter(url => officialProductHost(new URL(url).hostname)));
    const curatedPaths = new Set([...curated].map(value => {
      const url = new URL(value);
      return `${url.origin}${url.pathname}`;
    }));
    const identityHint = position.name.toLowerCase().split(/\W+/).find(word => word.length >= 5);
    if (position.type !== 'Stock' && position.isin.trim()) for (const hint of sourceHints
      .filter(hint => hint.url.toUpperCase().includes(position.isin.trim().toUpperCase()) ||
        (!!identityHint && hint.title.toLowerCase().includes(identityHint)) ||
        (!!position.symbol.trim() && hint.url.toLowerCase().includes(position.symbol.trim().toLowerCase())))
      .slice(0, 30)) {
      try {
        const url = new URL(hint.url);
        if (url.protocol === 'https:' && !url.username && !url.password && officialProductHost(url.hostname)
          && !curatedPaths.has(`${url.origin}${url.pathname}`)) candidates.push(url.toString());
      } catch { /* Invalid discovery link. */ }
    }
    const gaps: string[] = [];
    let discoveryChecked = false;
    const filingDetails = new Map<string, { title: string; period: string | null }>();
    if (cik) {
      try {
        let filings = this.submissions.get(cik)?.filings;
        if (cik === '0000353278' && filings) filings = filings.filter(filing =>
          /\/caq[1-4]20\d{2}\.htm$/i.test(filing.url) || /\/nvo-20\d{6}\.htm$/i.test(filing.url));
        if (forceRefresh || !filings?.length || filings.some(filing => /^SEC 6-K(?: \d{4}-\d{2}-\d{2})?$/.test(filing.title))
          || this.now() - this.submissions.get(cik)!.fetchedAt >= DAY) {
          const requestStartedAt = Date.now();
          if (spaceX) onSpaceXStep?.('sec-discovery');
          if (spaceX) logSpaceX('submissions-request-start', { source: `data.sec.gov/submissions/CIK${cik}.json`, cached: false });
          const response = await this.requestFetch(`https://data.sec.gov/submissions/CIK${cik}.json`, {
            headers: { 'User-Agent': 'FinPal Desktop/1.0 (portfolio research)' },
            signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
          });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const unavailable: SecReport[] = [];
          filings = await this.secFinancialReports(cik, await response.json(), signal, unavailable);
          for (const filing of unavailable) gaps.push('Anlagen mit Finanzzahlen konnten in der SEC-6-K-Einreichung nicht geprüft werden: ' + filing.url);
          if (spaceX) logSpaceX('submissions-request-complete', { elapsedMs: Date.now() - requestStartedAt, status: response.status, filings: filings.length });
          if (!unavailable.length) this.submissions.set(cik, { filings, fetchedAt: this.now() });
          try { this.save(); } catch { /* This run can still use the retrieved directory. */ }
        }
        const discoveredProspectus = this.cikCache.get(isin)?.newerProspectus;
        if (discoveredProspectus && !filings.some(filing => filing.url === discoveredProspectus.url))
          filings.unshift({ url: discoveredProspectus.url, title: discoveredProspectus.title, period: null });
        const verifiedProspectus = this.cikCache.get(isin)?.prospectus;
        if (verifiedProspectus && !filings.some(filing => filing.url === verifiedProspectus))
          filings.push({ url: verifiedProspectus, title: 'SEC Prospekt zur bestätigten ISIN', period: null });
        if (!filings.length) throw new Error('No current SEC financial filing');
        filings.forEach(filing => filingDetails.set(filing.url, { title: filing.title, period: filing.period }));
        candidates.unshift(...filings.map(filing => filing.url));
        discoveryChecked = true;
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        if (spaceX) logSpaceX('submissions-failed', { elapsedMs: Date.now() - startedAt,
          errorName: error instanceof Error ? error.name : 'unknown', httpStatus: error instanceof Error ? Number(error.message.match(/^HTTP (\d+)$/)?.[1] ?? 0) || null : null });
        gaps.push('Aktuelle SEC-Einreichungen konnten nicht abgeglichen werden.');
      }
    } else gaps.push('Für dieses Instrument ist noch keine verlässlich zugeordnete Primärquellenkennung hinterlegt.');
    const existingBrokerKid = [...this.cache.values()].find(doc => doc.identity === isin && doc.sourceProvider === 'trade-republic-kid');
    const staleBrokerExcerpt = [existingBrokerKid, providerDirectory?.brokerKid].some(doc =>
      doc && doc.excerptVersion !== BROKER_KID_EXCERPT_VERSION);
    if (staleBrokerExcerpt && this.hasBrokerKidCheck(position)) {
      try {
        await this.checkPublicationFreshness(position, this.cachedSources(position, sourceHints));
      } catch {
        if (signal?.aborted) throw signal.reason;
        gaps.push('Der Auszug des Trade-Republic-Basisinformationsblatts konnte nicht aktualisiert werden.');
      }
      providerDirectory = this.freshnessChecks.get(isin);
    }
    const brokerKid = (forceRefresh || staleBrokerExcerpt) && providerDirectory?.method === 'trade-republic-kid' && providerDirectory.newerReportAvailable
      && providerDirectory.brokerKid?.identity === isin
      && providerDirectory.brokerKid.excerptVersion === BROKER_KID_EXCERPT_VERSION
      ? providerDirectory.brokerKid : undefined;
    const loadedBrokerKid = brokerKid ?? [...this.cache.values()].find(doc => doc.identity === isin && doc.sourceProvider === 'trade-republic-kid');
    const documents: RiskDocument[] = loadedBrokerKid ? [loadedBrokerKid] : [];
    const documentLimit = spaceX ? 1 : position.type === 'Bond' && isin === TREASURY_BOND_ISIN ? 5
      : providerDirectory?.method === 'vanguard' && providerDirectory.succeeded ? 8 : MAX_DOCUMENTS;
    for (const url of [...new Set(candidates)].filter(item => item !== loadedBrokerKid?.source.url
      && !(loadedBrokerKid && isin === APOLLO_ELTIF_ISIN && item === APOLLO_ELTIF_KID_ARCHIVE)
      && (providerAllowed.has(item) || allowedDocumentUrl(item, curated, issuerHost, cik)
      || (position.type !== 'Stock' && officialProductHost(new URL(item).hostname))
      || (position.isin.trim().toUpperCase() === APOLLO_ELTIF_ISIN && apolloEltifDocumentUrl(item)))
      && !(position.type === 'Bond' && position.isin.trim().toUpperCase() === TREASURY_BOND_ISIN
        && item.endsWith('/R_20200819_3.pdf') && !forceRefresh
        && this.cache.has(TREASURY_OFFERING_2020)
        && this.now() - this.cache.get(TREASURY_OFFERING_2020)!.fetchedAt < DAY))
      .slice(0, documentLimit + availableAuctions.filter(source => !curated.has(source.url)).length)) {
      const stored = this.cache.get(url);
      if (!forceRefresh && stored && this.now() - (stored.freshnessCheckedAt ?? stored.fetchedAt) < DAY && (stored.freshnessCheckedAt ?? stored.fetchedAt) <= this.now() &&
        (position.type !== 'Stock' || stored.excerptVersion === stockExcerptVersion(position.isin.trim().toUpperCase())) &&
        (position.type !== 'Stock' || stored.sourceProvider !== 'financialfilings-period' || stored.evidenceContextVersion === 1) &&
        (position.isin.trim().toUpperCase() !== 'IE00B3WJKG14' || stored.excerptVersion === 5) &&
        (position.isin.trim().toUpperCase() !== 'IE00B8GKDB10' || stored.excerptVersion === 2) &&
        (position.isin.trim().toUpperCase() !== APOLLO_ELTIF_ISIN || stored.excerptVersion === 3) &&
        (position.type === 'Stock' || stored.identity === position.isin.trim().toUpperCase())) {
          documents.push(stored);
          if (spaceX) logSpaceX('document-cache-hit', { source: safeSource(url) });
          continue;
        }
      try {
        const annualRheinmetall = position.isin.trim().toUpperCase() === 'DE0007030009' && url === RHEINMETALL_ANNUAL_2025;
        const auctionDate = position.type === 'Bond' ? treasuryAuctionDate(url) : null;
        const documentTimeout = annualRheinmetall ? 30000 : 12000;
        const maxDocumentBytes = annualRheinmetall ? 40_000_000 : MAX_BYTES;
        const spaceX = position.isin.trim().toUpperCase() === 'US84615Q1031';
        const requestStartedAt = Date.now();
        if (spaceX) onSpaceXStep?.('download');
        if (spaceX) logSpaceX('document-request-start', { source: safeSource(url) });
        const response = await this.requestFetch(url, { headers: { 'User-Agent': 'FinPal Desktop/1.0 (portfolio research)' },
          ...(auctionDate ? { redirect: 'error' as const } : {}),
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(spaceX ? 8000 : documentTimeout)]) : AbortSignal.timeout(spaceX ? 8000 : documentTimeout) });
        if (spaceX) logSpaceX('document-response', { source: safeSource(url), elapsedMs: Date.now() - requestStartedAt,
          status: response.status, contentLength: response.headers.get('content-length') ?? null,
          contentType: response.headers.get('content-type')?.split(';')[0] ?? null });
        const finalUrl = response.url || url;
        if (!response.ok || (auctionDate && finalUrl !== url) || !((providerAllowed.has(url) && finalUrl === url) || allowedDocumentUrl(finalUrl, curated, issuerHost, cik)
          || (position.type !== 'Stock' && officialProductHost(new URL(finalUrl).hostname))
          || (position.isin.trim().toUpperCase() === APOLLO_ELTIF_ISIN && apolloEltifDocumentUrl(finalUrl)))) throw new Error('Document unavailable');
        const length = Number(response.headers.get('content-length'));
        if (length > (spaceX ? 8_000_000 : maxDocumentBytes)) throw new Error('Document too large');
        const downloadStartedAt = Date.now();
        const data = await readResponseBuffer(response, spaceX ? 8_000_000 : maxDocumentBytes);
        if (spaceX) logSpaceX('document-download-complete', { source: safeSource(url), elapsedMs: Date.now() - downloadStartedAt, bytes: data.length });
        if (data.length > (spaceX ? 8_000_000 : maxDocumentBytes)) throw new Error('Document too large');
        const contentType = response.headers.get('content-type') ?? '';
        let plain: string;
        let spaceXFullHtml = '';
        if (contentType.includes('pdf') || url.toLowerCase().endsWith('.pdf')) {
          const parseStartedAt = Date.now();
          if (spaceX) onSpaceXStep?.('pdf-parse');
          if (spaceX) logSpaceX('pdf-parse-start', { source: safeSource(url), bytes: data.length, allPages: true });
          const { PDFParse } = loadPdfParser();
          const parser = new PDFParse({ data });
          try {
            plain = (await parser.getText()).text;
          } finally { await parser.destroy(); }
          if (spaceX) logSpaceX('pdf-parse-complete', { source: safeSource(url), elapsedMs: Date.now() - parseStartedAt, textChars: plain.length });
        } else {
          plain = data.toString('utf8');
          if (spaceX) spaceXFullHtml = plain;
        }
        const providerFiling = providerCandidates.get(url);
        if (providerFiling && !providerReportIdentity(plain, providerFiling.issuer, providerFiling.period)) throw new Error('Issuer or report period not confirmed');
        if (providerAllowed.has(url) && !providerFiling && (!stored || createHash('sha256').update(data).digest('hex') !== stored.hash))
          throw new Error('Provider report changed without verified metadata');
        const treasuryGeneral = position.type === 'Bond' && position.isin.trim().toUpperCase() === TREASURY_BOND_ISIN
          && treasuryGeneralUrl(url) && documents.some(document => treasuryAuctionUrl(document.source.url));
        if (treasuryGeneral && !/Treasury marketable securit(?:y|ies)|Treasury Bonds/i.test(plain)) throw new Error('Treasury context not confirmed');
        const apolloCompanion = position.isin.trim().toUpperCase() === APOLLO_ELTIF_ISIN && url === APOLLO_ELTIF_PAGE
          && /Apollo Global Private Markets ELTIF/i.test(plain)
          && (!!loadedBrokerKid || documents.some(document => document.identity === APOLLO_ELTIF_ISIN && document.source.url === APOLLO_ELTIF_KID_ARCHIVE));
        // Umbrella reports may identify the fund and management company but omit class ISINs.
        // Accept only the exact documents from the previously verified product directory,
        // and independently confirm both names in the document itself.
        const directoryEntry = providerDirectory?.method === 'ishares' && providerDirectory.succeeded
          ? providerDirectory.directory?.find(item => item.url === url) : undefined;
        const annualTitle = providerDirectory?.directory?.find(item => /\/annual-report\//.test(item.url))?.title;
        const issuerName = annualTitle?.split(' - ')[0]?.trim() ?? '';
        const normalize = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, '');
        const fundName = normalize(position.name);
        const vanguardEntry = providerDirectory?.method === 'vanguard' && providerDirectory.succeeded
          && providerDirectory.directory?.find(item => item.url === url && /^(?:Prospekt|Verkaufsprospekt|Prospectus|Jahresbericht|Annual report|Halbjahresbericht|Zwischenbericht|Interim report|Semi.?annual report)$/i.test(item.title));
        const nameTokens = position.name.toUpperCase().replace(/\b(?:USD|EUR|ETF|UCITS|DIST|ACC)\b/g, ' ').match(/[A-Z0-9]+/g) ?? [];
        const vanguardFundName = nameTokens.length >= 3 && normalize(plain).includes(nameTokens.join(''));
        const vanguardUmbrella = !!vanguardEntry && vanguardFundName;
        const umbrellaDocument = !!directoryEntry && /\/(?:prospectus|annual-report)\//.test(new URL(url).pathname)
          && normalize(issuerName).length >= 8 && fundName.length >= 12
          && normalize(plain).includes(normalize(issuerName)) && normalize(plain).includes(fundName);
        const cusip = auctionDate && /^US[A-Z0-9]{9}\d$/.test(isin) ? new RegExp(`\\b${isin.slice(2, -1)}\\b`, 'i') : null;
        if (auctionDate && !cusip?.test(plain)) throw new Error('Treasury auction CUSIP not confirmed');
        if (position.type !== 'Stock' && !treasuryGeneral && !apolloCompanion && !umbrellaDocument && !vanguardUmbrella && !plain.toUpperCase().includes(isin)
          && !(position.type === 'Bond' && plain.toUpperCase().includes(isin.slice(2, -1)))) throw new Error('Instrument identity not confirmed');
        if (position.isin.trim().toUpperCase() === 'DE0008430026' && !/Munich Re|Münchener Rückversicherungs/i.test(plain))
          throw new Error('Issuer identity not confirmed');
        if (position.isin.trim().toUpperCase() === 'DE0008232125' && !/Lufthansa Group|Deutsche Lufthansa AG/i.test(plain))
          throw new Error('Issuer identity not confirmed');
        if (position.isin.trim().toUpperCase() === 'DE0007030009' && !/Rheinmetall AG|Rheinmetall Group/i.test(plain))
          throw new Error('Issuer identity not confirmed');
        if (position.isin.trim().toUpperCase() === 'CA03880B1040' && !/ARBOR METALS CORP\.?/i.test(plain))
          throw new Error('Issuer identity not confirmed');
        if (position.isin.trim().toUpperCase() === 'CA03880B1040'
          && !(KNOWN_STOCK_REPORT_PERIOD(position.isin.trim().toUpperCase(), url) === '2026-04-30'
            ? /April\s+30,?\s+2026/i.test(plain) : /October\s+31,?\s+2025/i.test(plain)))
          throw new Error('Report period not confirmed');
        if (spaceX) { onSpaceXStep?.('risk-excerpt'); logSpaceX('risk-excerpt-start', { textChars: plain.length }); }
        let excerpt = riskExcerpt(plain, position.type, position.isin.trim().toUpperCase() === 'DE0008430026', position.isin.trim().toUpperCase(),
          spaceX ? (step, details = {}) => logSpaceX(step, details) : undefined);
        if (vanguardUmbrella && excerpt) excerpt = `Anbieterzuordnung: ${isin}; Fonds ${position.name}. Dieses Dokument betrifft den Fonds und belegt für sich keine Anteilsklassen-ISIN.\n${excerpt}`;
        if (umbrellaDocument && excerpt) excerpt = `Anbieterzuordnung: ${isin}; Fonds ${position.name}; Fondsgesellschaft ${issuerName}. Dieses Dokument betrifft den Fonds oder die Fondsgesellschaft und belegt für sich keine Anteilsklassen-ISIN.\n${excerpt}`;
        if (spaceX && spaceXFullHtml) {
          const continuity = spaceXContinuityQuote(spaceXFullHtml);
          if (continuity && !excerpt.includes(continuity)) excerpt += `\n${continuity}`;
          logSpaceX('continuity-evidence', { found: !!continuity, excerptChars: excerpt.length });
        }
        if (spaceX) logSpaceX('risk-excerpt-complete', { excerptChars: excerpt.length });
        if (!excerpt) throw new Error('No risk evidence');
        if (position.type !== 'Stock' && !treasuryGeneral && !apolloCompanion && !excerpt.toUpperCase().includes(isin)
          && !(position.type === 'Bond' && excerpt.toUpperCase().includes(isin.slice(2, -1))))
          throw new Error('Instrument identity absent from risk excerpt');
        const filing = filingDetails.get(url);
        const exhibitPeriodText = filing?.title.startsWith('SEC 6-K – ')
          ? /\b(?:quarter|months?|year|period) ended\s+([a-z]+\s+\d{1,2},?\s+20\d{2})\b/i.exec(decodeEntities(prospectusText(plain).slice(0, 5000)))?.[1]
          : undefined;
        const exhibitPeriod = exhibitPeriodText ? Date.parse(exhibitPeriodText + ' UTC') : NaN;
        const period = providerFiling?.period ?? (providerAllowed.has(url) ? stored?.period : undefined) ?? filing?.period
          ?? (Number.isFinite(exhibitPeriod) && exhibitPeriod <= this.now() ? new Date(exhibitPeriod).toISOString().slice(0, 10) : null)
          ?? KNOWN_STOCK_REPORT_PERIOD(position.isin.trim().toUpperCase(), url)
          ?? auctionDate
          ?? (position.type === 'Stock' ? null : productDocumentPeriod(plain, this.now()));
        const apolloTitle = position.isin.trim().toUpperCase() === APOLLO_ELTIF_ISIN && url === APOLLO_ELTIF_KID_ARCHIVE
          ? 'Apollo Global Private Markets ELTIF A2 UNH – PRIIPs-KID 09.09.2025 (Archivkopie)'
          : position.isin.trim().toUpperCase() === APOLLO_ELTIF_ISIN && url === APOLLO_ELTIF_PAGE
            ? 'Apollo: Apollo Global Private Markets ELTIF – Produkt- und Risikohinweise' : '';
        const documentTitle = providerFiling?.source.title || (providerAllowed.has(url) ? stored?.source.title : undefined) || filingDetails.get(url)?.title || apolloTitle
          || treasuryDirectory.find(source => source.url === url)?.title
          || (position.isin.trim().toUpperCase() === TREASURY_BOND_ISIN && treasuryGeneralUrl(url)
            ? url.includes('/research-center/') ? 'TreasuryDirect: Staatsanleihen als direkte US-Verpflichtungen'
              : url.includes('/selling-marketable-securities/') ? 'TreasuryDirect: Verkauf vor Fälligkeit'
                : 'TreasuryDirect: Marktgängige US-Staatsanleihen'
            : decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || new URL(url).hostname));
        const document: RiskDocument = { source: { title: documentTitle, url }, excerpt,
          hash: createHash('sha256').update(data).digest('hex'), fetchedAt: this.now(), freshnessCheckedAt: this.now(), period,
          ...(providerFiling || stored?.sourceProvider === 'financialfilings-period' ? { sourceProvider: 'financialfilings-period' as const } : {}),
          ...(position.type === 'Stock' && (providerFiling || stored?.sourceProvider === 'financialfilings-period') ? { evidenceContextVersion: 1 } : {}),
          ...(position.type === 'Stock' ? { excerptVersion: stockExcerptVersion(position.isin.trim().toUpperCase()) } : {}),
          ...(position.isin.trim().toUpperCase() === 'IE00B3WJKG14' ? { excerptVersion: 5 } : {}),
          ...(position.isin.trim().toUpperCase() === 'IE00B8GKDB10' ? { excerptVersion: 2 } : {}),
          ...(position.isin.trim().toUpperCase() === APOLLO_ELTIF_ISIN ? { excerptVersion: 3 } : {}),
          ...(position.isin.trim() ? { identity: position.isin.trim().toUpperCase() } : {}) };
        this.cache.set(url, document);
        documents.push(document);
        try { this.save(); } catch { /* Keep the successful fetch for this run. */ }
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        if (spaceX) logSpaceX('document-failed', { source: safeSource(url), elapsedMs: Date.now() - startedAt,
          errorName: error instanceof Error ? error.name : 'unknown', httpStatus: error instanceof Error ? Number(error.message.match(/^HTTP (\d+)$/)?.[1] ?? 0) || null : null,
          timedOut: error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name) });
        if (stored && (position.type === 'Stock' || stored.identity === position.isin.trim().toUpperCase())) documents.push(stored);
        gaps.push(stored ? `Primärdokument konnte nicht aktuell geladen werden; der gespeicherte Stand wird weiterverwendet: ${url}`
          : `Primärdokument konnte nicht aktuell geladen werden: ${url}`);
      }
    }
    if (!cik && documents.length && ((issuerHost || documents.some(document => providerAllowed.has(document.source.url))) && position.type === 'Stock'
      || ['ETF', 'Fund', 'Bond', 'Commodity', 'CashEquivalent', 'RealEstate'].includes(position.type))) {
      discoveryChecked = true;
      const index = gaps.findIndex(gap => gap.includes('Primärquellenkennung'));
      if (index >= 0) gaps.splice(index, 1);
    }
    if (position.type === 'Bond' && position.isin.trim().toUpperCase() === TREASURY_BOND_ISIN
      && documents.some(document => treasuryAuctionUrl(document.source.url))) {
      for (let index = gaps.length - 1; index >= 0; index--) {
        const failedUrl = gaps[index].replace(/^Primärdokument konnte nicht aktuell geladen werden: /, '');
        if (curated.has(failedUrl) && treasuryAuctionUrl(failedUrl)) gaps.splice(index, 1);
      }
    }
    if (!cik && documents.length && !documents.some(document => document.period &&
      this.now() - Date.parse(document.period) < 400 * DAY)
      && !(position.type === 'Bond' && documents.some(document => treasuryAuctionUrl(document.source.url))))
      gaps.push('Kein datiertes aktuelles Primärdokument zur exakten Instrumentkennung gefunden.');
    if (!documents.length) gaps.push('Kein lesbares aktuelles Primärdokument für die Risikoprüfung verfügbar.');
    if (brokerKid && providerDirectory && this.freshnessChecks.get(isin) === providerDirectory) {
      for (const [url, document] of this.cache) {
        if (document.identity === isin && document.sourceProvider === 'trade-republic-kid' && url !== brokerKid.source.url) this.cache.delete(url);
      }
      this.cache.set(brokerKid.source.url, brokerKid);
      this.freshnessChecks.set(isin, { ...providerDirectory, sources: documents.map(doc => doc.source.url).sort(),
        newerReportAvailable: false, brokerKid: undefined, discovered: undefined });
      try { this.save(); } catch { /* Keep the verified document for this run. */ }
    }
    if (spaceX) logSpaceX('collect-complete', { elapsedMs: Date.now() - startedAt, documents: documents.length,
      gaps: gaps.length, discoveryChecked, aborted: !!signal?.aborted });
    return { documents, discoveryChecked, gaps };
  }
}
