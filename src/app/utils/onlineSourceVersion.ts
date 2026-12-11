import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { get } from 'node:https';
import { BlockList } from 'node:net';
import { isStructuredArticleBodyVisible, readVisibleNewsArticle, type VisibleNewsArticle } from './visibleNewsArticle';

type NewsArticleMetadata = { headline: string; publishedAt: number; attribution: string[]; text?: string };
type ArticlePageMetadata = { headings?: string[]; newsArticles?: NewsArticleMetadata[]; visibleArticle?: VisibleNewsArticle };
export type OnlineSourceVersion = ArticlePageMetadata & { url: string; fingerprint: string };
type DownloadedContent = ArticlePageMetadata & { bytes: Buffer };

const privateAddresses = new BlockList();
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) privateAddresses.addSubnet(address, bits);
const globalIPv6 = new BlockList();
globalIPv6.addSubnet('2000::', 3, 'ipv6');
for (const [address, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  privateAddresses.addSubnet(address, bits, 'ipv6');
}

function plainHtml(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<[^<>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

function embeddedNewsArticles(html: string, headings: string[], includeText: boolean): NewsArticleMetadata[] {
  const normalize = (value: string) => value.normalize('NFKC').toLowerCase()
    .replace(/&(?:#(?:x[\da-f]+|\d+)|[a-z]+);/gi, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const visibleHeadings = new Set(headings.map(normalize));
  const paragraphs = new Set([...html.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p\s*>/gi)].map(match => normalize(plainHtml(match[1]))));
  const articles: NewsArticleMetadata[] = [];
  for (const [, json] of html.matchAll(/<script\b[^>]*\btype\s*=\s*["']application\/json["'][^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    let data: unknown;
    try { data = JSON.parse(json); } catch { continue; }
    const nodes = [data];
    while (nodes.length) {
      const node = nodes.pop();
      if (!node || typeof node !== 'object') continue;
      for (const value of Object.values(node)) if (value && typeof value === 'object') nodes.push(value);
      const { headline, date, datePublished = date, bodyParagraphs } = node as Record<string, unknown>;
      if (typeof headline !== 'string' || !visibleHeadings.has(normalize(headline)) ||
        typeof datePublished !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(datePublished) || !Array.isArray(bodyParagraphs) ||
        !bodyParagraphs.length || !bodyParagraphs.every(p => typeof p === 'string' && paragraphs.has(normalize(plainHtml(p))))) continue;
      const publishedAt = Date.parse(datePublished);
      const agency = /^[^()\r\n]+\(([^()\r\n]+)\)\s*[-–—]\s/.exec(plainHtml(bodyParagraphs[0]))?.[1];
      if (!agency || !Number.isFinite(publishedAt)) continue;
      const text = bodyParagraphs.map(plainHtml).join('\n\n');
      articles.push({ headline, publishedAt, attribution: [agency], ...(includeText && text ? { text } : {}) });
    }
  }
  return articles;
}

function newsArticleMetadata(html: string, includeText: boolean): NewsArticleMetadata[] {
  const explicitZone = /(?:Z|[+-]\d{2}:\d{2})$/i;
  const dates = [...html.matchAll(/<time\b[^>]*\bdatetime\s*=\s*["']([^"']+)["']/gi)]
    .map(match => match[1]).filter(value => explicitZone.test(value) && Number.isFinite(Date.parse(value)));
  const readNames = (value: unknown) => (Array.isArray(value) ? value : [value]).flatMap(item => {
    const name = item && typeof item === 'object' && 'name' in item ? item.name : item;
    return typeof name === 'string' && name.trim() ? [name.trim()] : [];
  });
  const articles: NewsArticleMetadata[] = [];
  for (const [, json] of html.matchAll(/<script\b[^>]*\btype\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    let data: unknown;
    try { data = JSON.parse(json); } catch { continue; }
    const nodes = Array.isArray(data) ? data : [data];
    for (const entry of nodes) {
      if (!entry || typeof entry !== 'object') continue;
      const graph = (entry as Record<string, unknown>)['@graph'];
      for (const node of Array.isArray(graph) ? graph : [entry]) {
        if (!node || typeof node !== 'object') continue;
        const { '@type': type, headline, datePublished, author, sourceOrganization, articleBody } = node as Record<string, unknown>;
        if (!(Array.isArray(type) ? type.includes('NewsArticle') : type === 'NewsArticle')
          || typeof headline !== 'string' || typeof datePublished !== 'string') continue;
        const timestamps = explicitZone.test(datePublished) ? [Date.parse(datePublished)]
          : [...new Set(dates.filter(date => date.slice(0, 19) === datePublished.slice(0, 19)).map(date => Date.parse(date)))];
        const attribution = [...readNames(author), ...readNames(sourceOrganization)];
        if (timestamps.length === 1 && Number.isFinite(timestamps[0]) && attribution.length) {
          const text = includeText && typeof articleBody === 'string' && isStructuredArticleBodyVisible(html, headline, articleBody)
            ? articleBody.trim() : undefined;
          articles.push({ headline, publishedAt: timestamps[0], attribution, ...(text ? { text } : {}) });
        }
      }
    }
  }
  return articles;
}

async function download(url: URL, signal: AbortSignal, includeArticleText: boolean): Promise<DownloadedContent | URL> {
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hostname.startsWith('['))
    throw new Error('Unsupported source URL');
  const addresses = await lookup(url.hostname, { all: true });
  const destination = addresses.find(({ address, family }) => family === 4
    ? !privateAddresses.check(address)
    : globalIPv6.check(address, 'ipv6') && !privateAddresses.check(address, 'ipv6'));
  if (!destination) throw new Error('Source has no public address');
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    // Pin the verified address for this request, including after each redirect.
    const request = get(url, { signal, agent: false, family: destination.family, headers: { 'Accept-Encoding': 'identity' },
      lookup: (_hostname, _options, callback) => callback(null, destination.address, destination.family),
    }, response => {
      response.on('error', reject);
      if ([301, 302, 303, 307, 308].includes(response.statusCode ?? 0) && response.headers.location) {
        response.destroy();
        try { resolve(new URL(response.headers.location, url)); } catch (error) { reject(error); }
        return;
      }
      const type = response.headers['content-type']?.split(';')[0].trim();
      const maxBytes = type === 'application/pdf' ? 20_000_000 : 3_000_000;
      if (response.statusCode !== 200 || !type || !(type.startsWith('text/') || type === 'application/pdf')
        || (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity')
        || Number(response.headers['content-length']) > maxBytes) {
        response.destroy();
        reject(new Error('Source content unavailable'));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) response.destroy(new Error('Source exceeds the download limit'));
        else chunks.push(chunk);
      });
      response.on('end', () => {
        const bytes = Buffer.concat(chunks, size);
        if (type !== 'text/html') { resolve({ bytes }); return; }
        const html = bytes.toString('utf8');
        const content = /<(article|main)\b[^>]*>/i.exec(html);
        const end = content && html.toLowerCase().lastIndexOf(`</${content[1].toLowerCase()}>`);
        const text = content && end !== null && end > content.index ? html.slice(content.index + content[0].length, end) : html;
        const headings = [...new Set([...text.matchAll(/<(h[12])\b[^>]*>([\s\S]*?)<\/\1\s*>/gi)]
          .map(match => plainHtml(match[2])).filter(Boolean))].slice(0, 40);
        const newsArticles = [...newsArticleMetadata(html, includeArticleText), ...embeddedNewsArticles(html, headings, includeArticleText)];
        const visibleArticle = includeArticleText ? readVisibleNewsArticle(html) : undefined;
        resolve({ bytes: Buffer.from(plainHtml(text)), ...(headings.length ? { headings } : {}),
          ...(newsArticles.length ? { newsArticles } : {}), ...(visibleArticle ? { visibleArticle } : {}) });
      });
    });
    request.on('error', reject);
  });
}

export async function readOnlineSourceVersion(address: string, includeArticleText = false): Promise<OnlineSourceVersion | undefined> {
  const signal = AbortSignal.timeout(8_000);
  try {
    let url = new URL(address);
    for (let redirects = 0; redirects <= 3; redirects++) {
      const content = await download(url, signal, includeArticleText);
      if (content instanceof URL) { url = content; continue; }
      if (content.bytes.length) return { url: url.href, fingerprint: createHash('sha256').update(content.bytes).digest('hex'),
        ...(content.headings ? { headings: content.headings } : {}), ...(content.newsArticles ? { newsArticles: content.newsArticles } : {}),
        ...(content.visibleArticle ? { visibleArticle: content.visibleArticle } : {}) };
      return undefined;
    }
  } catch { /* An inaccessible page is still a search hit and can be checked by web research. */ }
  return undefined;
}
