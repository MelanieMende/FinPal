/// <reference lib="es2022.intl" />

import { parse, type DefaultTreeAdapterTypes } from 'parse5';

type Element = DefaultTreeAdapterTypes.Element;
type Node = DefaultTreeAdapterTypes.Node;

export type VisibleNewsArticle = {
  headline: string;
  author: string;
  publication: string;
  text: string;
};

const attr = (node: Element, name: string) => node.attrs.find(entry => entry.name === name)?.value;
const hidden = (node: Element) => ['aside', 'figcaption', 'footer', 'nav', 'script', 'style', 'template', 'noscript'].includes(node.tagName)
  || attr(node, 'hidden') !== undefined || attr(node, 'aria-hidden') === 'true'
  || /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(attr(node, 'style') ?? '');
const text = (node: Node): string => {
  if (node.nodeName === '#text' && 'value' in node) return node.value;
  if ('tagName' in node && hidden(node)) return '';
  if ('tagName' in node && node.tagName === 'br') return '\n';
  return 'childNodes' in node ? node.childNodes.map(text).join('') : '';
};
const compact = (value: string) => value.replace(/\s+/g, ' ').trim();

function elements(root: Node): Element[] {
  const found: Element[] = [];
  const pending = [root];
  while (pending.length) {
    const node = pending.pop()!;
    if ('tagName' in node) {
      if (hidden(node)) continue;
      found.push(node);
    }
    if ('childNodes' in node) {
      for (let i = node.childNodes.length - 1; i >= 0; i--) pending.push(node.childNodes[i]);
    }
  }
  return found;
}

function role(node: Element, name: string) {
  return [attr(node, 'class'), attr(node, 'itemprop'), attr(node, 'rel')]
    .some(value => value?.toLowerCase().split(/[\s_-]+/).includes(name));
}

export function isStructuredArticleBodyVisible(html: string, headline: string, articleBody: string): boolean {
  const normalize = (value: string) => compact(value.normalize('NFKC'));
  const expectedHeadline = normalize(headline);
  const expectedBody = normalize(articleBody);
  if (!expectedHeadline || !expectedBody) return false;
  const page = elements(parse(html));
  const heading = page.filter(node => /^h[1-2]$/.test(node.tagName) && normalize(text(node)) === expectedHeadline);
  if (heading.length !== 1) return false;
  for (let parent = heading[0].parentNode; parent && 'tagName' in parent; parent = parent.parentNode) {
    if (parent.tagName !== 'article' && parent.tagName !== 'main') continue;
    const blocks = elements(parent);
    const paragraphs = blocks.slice(blocks.indexOf(heading[0]) + 1)
      .filter(node => /^(?:p|h[2-6])$/.test(node.tagName)).map(text);
    const visibleBody = normalize(paragraphs.join(' '));
    return ` ${visibleBody} `.includes(` ${expectedBody} `);
  }
  return false;
}

export function readVisibleNewsArticle(html: string): VisibleNewsArticle | undefined {
  const headings = elements(parse(html)).filter(node => node.tagName === 'h1');
  if (headings.length !== 1) return undefined;
  const [heading] = headings;
  const headline = compact(text(heading));
  if (!headline) return undefined;
  for (let parent = heading.parentNode; parent && 'tagName' in parent && parent.tagName !== 'body'; parent = parent.parentNode) {
    const following = elements(parent);
    const article = following.slice(following.indexOf(heading) + 1);
    const firstParagraph = article.findIndex(node => node.tagName === 'p' && compact(text(node)));
    if (firstParagraph < 0) continue;
    const metadata = article.slice(0, firstParagraph);
    const authors = new Set(metadata.filter(node => role(node, 'author') || role(node, 'byline'))
      .map(node => compact(text(node)).replace(/^(?:von|by)\s+/i, '')).filter(value => value && !value.includes(':')));
    const dates = new Set(metadata.filter(node => node.tagName === 'time' || role(node, 'date') || role(node, 'datepublished'))
      .flatMap(node => {
        const machineTimes = elements(node).filter(element => element.tagName === 'time' && compact(text(element)))
          .map(element => attr(element, 'datetime')).filter(Boolean);
        const label = compact(text(node));
        return machineTimes.length ? machineTimes : label ? [label] : [];
      }));
    if (!authors.size || !dates.size) continue;
    if (authors.size !== 1 || dates.size !== 1) return undefined;
    const paragraphs = article.slice(firstParagraph).filter(node => node.tagName === 'p')
      .map(node => text(node).split(/\n\s*\n/).map(compact).filter(Boolean).join('\n\n')).filter(Boolean);
    return { headline, author: [...authors][0], publication: [...dates][0], text: paragraphs.join('\n\n') };
  }
  return undefined;
}

const germanMonths = Array.from({ length: 12 }, (_, month) =>
  new Intl.DateTimeFormat('de-DE', { timeZone: 'UTC', month: 'long' }).format(Date.UTC(2020, month, 1)).toLowerCase());
const timeZones = ['UTC', ...Intl.supportedValuesOf('timeZone')];

export function visiblePublicationMatches(publication: string, publishedAt: number) {
  if (/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(publication)) {
    return Math.abs(Date.parse(publication) - publishedAt) < 60_000;
  }
  const germanDate = /^(\d{1,2})\.\s+(\p{L}+)\s+(\d{4})(?:,?\s+(\d{2}:\d{2})(?::\d{2})?(?:\s+Uhr)?)?$/iu.exec(publication);
  const isoDate = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}:\d{2})(?::\d{2})?)?$/.exec(publication);
  if (!germanDate && !isoDate) return false;
  const [, year, month, day, minute] = isoDate
    ?? ['', germanDate![3], String(germanMonths.indexOf(germanDate![2].toLowerCase()) + 1), germanDate![1], germanDate![4]];
  const date = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  if (!minute) return new Date(publishedAt).toISOString().slice(0, 10) === date;
  // An unlabeled local time can support a match, but it does not establish a timezone.
  return timeZones.some(timeZone => {
    const parts = new Intl.DateTimeFormat('sv-SE', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(publishedAt);
    const value = (type: Intl.DateTimeFormatPartTypes) => parts.find(part => part.type === type)?.value;
    return `${value('year')}-${value('month')}-${value('day')} ${value('hour')}:${value('minute')}` === `${date} ${minute}`;
  });
}
