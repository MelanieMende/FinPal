/** @jest-environment node */
import { lookup } from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import { get } from 'node:https';
import { readOnlineSourceVersion } from './onlineSourceVersion';
import { visiblePublicationMatches } from './visibleNewsArticle';

jest.mock('node:dns/promises', () => ({ lookup: jest.fn() }));
jest.mock('node:https', () => ({ get: jest.fn() }));

const publicUrl = 'https://example.com/report';
const mockLookup = lookup as jest.Mock;
const mockGet = get as jest.Mock;

function serve(statusCode: number, headers: Record<string, string>, content = '') {
  mockGet.mockImplementation((_url, _options, callback) => {
    const request = new EventEmitter();
    const response = Object.assign(new EventEmitter(), { headers, statusCode, destroy: jest.fn() });
    queueMicrotask(() => {
      callback(response);
      if (content) response.emit('data', Buffer.from(content));
      response.emit('end');
    });
    return request;
  });
}

beforeEach(() => {
  jest.resetAllMocks();
  mockLookup.mockResolvedValue([{ address: '93.184.215.14', family: 4 }]);
});

it('recognizes content changes without treating changed page scripts as a new version', async () => {
  const headers = { 'content-type': 'text/html; charset=utf-8' };
  serve(200, headers, '<article><script>tracker(1)</script><p>Earnings increased.</p></article>');
  const first = await readOnlineSourceVersion(publicUrl);
  expect(first).toMatchObject({ url: publicUrl, fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) });
  serve(200, headers, '<article><script>tracker(2)</script><p>Earnings increased.</p></article>');
  expect(await readOnlineSourceVersion(publicUrl)).toEqual(first);
  serve(200, headers, '<article><p>Earnings fell.</p></article>');
  expect(await readOnlineSourceVersion(publicUrl)).not.toEqual(first);
});

it('checks where a redirect leads before downloading the next page', async () => {
  serve(302, { location: 'https://example.net/report' });
  mockLookup.mockResolvedValueOnce([{ address: '93.184.215.14', family: 4 }])
    .mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }]);
  expect(await readOnlineSourceVersion(publicUrl)).toBeUndefined();
  expect(mockLookup.mock.calls.map(([host]) => host)).toEqual(['example.com', 'example.net']);
  expect(mockGet).toHaveBeenCalledTimes(1);
});

it('reads the agency and publication time of an article in a timezone-independent way', async () => {
  const article = JSON.stringify({ '@graph': [{ '@type': 'NewsArticle', headline: 'Unternehmen veröffentlicht Geschäftszahlen',
    datePublished: '2026-12-09T08:24:44', dateModified: '2026-12-09T09:00:00+01:00',
    author: { '@type': 'Organization', name: 'Beispiel-Agentur' }, publisher: { name: 'Nachrichtenportal' } }] });
  serve(200, { 'content-type': 'text/html' }, `<script type="application/ld+json">${article}</script>
    <article><h1>Unternehmen veröffentlicht Geschäftszahlen</h1>
    <time datetime="2026-12-09T08:24:44+01:00"></time><p>Die Agentur berichtet.</p></article>`);
  expect(await readOnlineSourceVersion(publicUrl)).toMatchObject({
    headings: ['Unternehmen veröffentlicht Geschäftszahlen'],
    newsArticles: [{ headline: 'Unternehmen veröffentlicht Geschäftszahlen',
      publishedAt: Date.parse('2026-12-09T07:24:44Z'), attribution: ['Beispiel-Agentur'] }],
  });
});

it.each(['visible', 'hidden', 'unrelated'])('only supplies JSON-LD article text when it is visible in the matched article (%s)', async mode => {
  const headline = 'KORREKTUR: Unternehmen aktualisiert Bericht';
  const paragraphs = ['In der ersten Fassung wurde ein Name falsch angegeben.', 'Die Agentur hat die Meldung berichtigt.'];
  const articleBody = paragraphs.join('\n');
  const metadata = JSON.stringify({ '@type': 'NewsArticle', headline, articleBody,
    datePublished: '2026-11-30T18:53:08Z', author: { name: 'Beispiel-Agentur' } });
  const body = `<p>${paragraphs[0]}</p><p>${paragraphs[1]}</p>`;
  serve(200, { 'content-type': 'text/html' }, `<script type="application/ld+json">${metadata}</script>
    <main><article><h1>${headline}</h1>${mode === 'visible' ? body : '<p>Nur die Kurzmeldung ist sichtbar.</p>'}
    ${mode === 'hidden' ? `<div hidden>${body}</div>` : ''}</article>
    ${mode === 'unrelated' ? `<article><h2>Andere Meldung</h2>${body}</article>` : ''}</main>`);
  const identity = { headline, publishedAt: Date.parse('2026-11-30T18:53:08Z'), attribution: ['Beispiel-Agentur'] };
  expect((await readOnlineSourceVersion(publicUrl))?.newsArticles).toEqual([identity]);
  expect((await readOnlineSourceVersion(publicUrl, true))?.newsArticles)
    .toEqual([mode === 'visible' ? { ...identity, text: articleBody } : identity]);
});

it.each([true, false])('uses embedded article data only when its text is visible (%s)', async visible => {
  const headline = 'Unternehmen veröffentlicht Geschäftszahlen';
  const paragraphs = ['BERLIN (Beispiel-Agentur) - Das Unternehmen hat seine Zahlen vorgelegt.', 'Der Umsatz legte zu.'];
  const embedded = JSON.stringify({ data: { headline, date: '2026-12-10T16:09:17Z', bodyParagraphs: paragraphs } });
  serve(200, { 'content-type': 'text/html' }, `<script type="application/json">${embedded}</script>
    <h1>${headline}</h1><p>${paragraphs[0]}</p>${visible ? `<p>${paragraphs[1]}</p>` : ''}`);
  const metadata = { headline, publishedAt: Date.parse('2026-12-10T16:09:17Z'), attribution: ['Beispiel-Agentur'] };
  expect((await readOnlineSourceVersion(publicUrl))?.newsArticles).toEqual(visible ? [metadata] : undefined);
  expect((await readOnlineSourceVersion(publicUrl, true))?.newsArticles)
    .toEqual(visible ? [{ ...metadata, text: paragraphs.join('\n\n') }] : undefined);
});

it('reads a visible byline, local date and full text without structured metadata', async () => {
  serve(200, { 'content-type': 'text/html' }, `<main><div>
    <h1>Meldung &amp; Hintergrund</h1>
    <ul><li class="detail author">Beispiel-Agentur</li><li class="detail date">10. Dezember 2026, 15:35 Uhr</li></ul>
    <figure><figcaption class="author">Fotoagentur</figcaption></figure>
    <div><p>Erster Absatz.<br><br>Zweiter Absatz.</p><aside><p>Andere Meldung.</p></aside></div>
    </div><p>Text außerhalb des Artikels.</p></main>`);
  const result = await readOnlineSourceVersion(publicUrl, true);
  expect(result?.visibleArticle).toEqual({ headline: 'Meldung & Hintergrund', author: 'Beispiel-Agentur',
    publication: '10. Dezember 2026, 15:35 Uhr', text: 'Erster Absatz.\n\nZweiter Absatz.' });
  expect(result?.newsArticles).toBeUndefined();
  const expected = Date.parse('2026-12-10T14:35:02Z');
  expect(visiblePublicationMatches(result!.visibleArticle!.publication, expected)).toBe(true);
  expect(visiblePublicationMatches('11. Dezember 2026, 15:35 Uhr', expected)).toBe(false);
  expect(visiblePublicationMatches('10. Dezember 2026, 15:35 Uhr', expected + 60_000)).toBe(false);
  expect(visiblePublicationMatches('2026-12-10T15:35:00+02:00', expected)).toBe(false);
});
