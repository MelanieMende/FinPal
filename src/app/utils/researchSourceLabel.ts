import type { AnalysisSource } from './portfolioAnalysis';

export const RESEARCH_PAGE_UNAVAILABLE = 'Die KI-Websuche konnte den Seiteninhalt bei diesem Versuch nicht abrufen.';
export const RESEARCH_PAGE_UNVERIFIED = 'Die KI-Websuche konnte die Seite nicht abrufen oder dem Asset nicht eindeutig zuordnen.';
export const RESEARCH_ARTICLE_UNAVAILABLE = 'Artikel identifiziert. Die KI-Websuche konnte den Text bei diesem Versuch nicht abrufen.';
export const RESEARCH_ARTICLE_UNVERIFIED = 'Die KI-Websuche konnte den Artikel nicht abrufen oder nicht eindeutig identifizieren.';
const legacyResearchIssues = new Map([
  ['Der Seiteninhalt war nicht zugänglich.', RESEARCH_PAGE_UNAVAILABLE],
  ['Die Seite war nicht zugänglich oder ließ sich dem Asset nicht eindeutig zuordnen.', RESEARCH_PAGE_UNVERIFIED],
  ['Artikel identifiziert. Der Text war nicht zugänglich.', RESEARCH_ARTICLE_UNAVAILABLE],
  ['Artikel nicht zugänglich oder nicht eindeutig identifiziert.', RESEARCH_ARTICLE_UNVERIFIED],
]);

/** Cached findings and an older Electron process can still supply the original wording. */
export function displayResearchIssue(reason: string): string {
  return legacyResearchIssues.get(reason) ?? reason;
}

/** A URL is a discovery hint; its host and path do not establish source provenance. */
export function researchLinkLabel(url: string): string {
  try {
    const parsed = new URL(url);
    const location = `${parsed.pathname}${parsed.search}`;
    return `Bekannter Recherchelink: ${parsed.hostname}${location === '/' ? '' : location}`;
  } catch {
    return 'Bekannter Recherchelink';
  }
}

/** Older research caches used one generic title for every known URL. */
export function displayResearchSourceTitle(source: AnalysisSource): string {
  return source.title.startsWith('Bekannte Primärquelle für ') ? researchLinkLabel(source.url) : source.title;
}

export function isResearchNavigationLink(source: AnalysisSource): boolean {
  return source.discoveryOnly === true || source.title.endsWith(' (Link ungeprüft)');
}

export function researchSourceAddress(value: string): string {
  try {
    const url = new URL(value);
    url.hash = '';
    url.pathname = url.pathname.replace(/\/+$/, '') || '/';
    for (const key of [...url.searchParams.keys()]) if (key.startsWith('utm_')) url.searchParams.delete(key);
    url.searchParams.sort();
    return url.href;
  } catch { return value; }
}
