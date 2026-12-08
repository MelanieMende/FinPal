/** @jest-environment node */
import { lookup } from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import { get } from 'node:https';
import { readOnlineSourceVersion } from './onlineSourceVersion';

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
