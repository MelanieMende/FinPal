import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeLegacyTradeRepublicQuote, parsePytrJsonLines, parsePytrPortfolioCsv, TradeRepublicSync } from './tradeRepublicSync';
import { assignTradeRepublicOpenOrders } from './tradeRepublicOpenOrders';

jest.mock('electron', () => ({ safeStorage: {} }));

it('does not request Trade Republic timeline documents during a regular sync', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-tr-sync-'));
  try {
    const userDataPath = path.join(root, 'user-data');
    fs.mkdirSync(userDataPath, { recursive: true });
    const sync = new TradeRepublicSync(userDataPath);
    const commands: string[][] = [];
    Object.defineProperty(sync, 'ensureRunner', { value: async () => 'uvx' });
    Object.defineProperty(sync, 'runPytrCommand', { value: async (
      _runner: string, args: string[], _isolatedHome: string, expectedFile: string,
    ) => {
      commands.push(args);
      fs.mkdirSync(path.dirname(expectedFile), { recursive: true });
      fs.writeFileSync(expectedFile, expectedFile.endsWith('.csv') ? 'Name;ISIN;quantity;price;avgCost;netValue\n' : '');
    } });

    const result = await sync.sync({ phone: '+49123456789', pin: '1234' }, false);

    expect(commands.some(args => args[1] === 'dl_docs')).toBe(false);
    expect(result).not.toHaveProperty('contractDocuments');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('preserves the local order snapshot on failure and clears it after a successful empty response', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-tr-orders-'));
  try {
    const sync = new TradeRepublicSync(root);
    const login = { phone: '+49123456789', pin: '1234' };
    const fetchedAt = '2026-12-03T10:00:00Z';
    const items = [
      { id: 'limit-sale', instrumentId: ' us0000000001 ', side: 'SELL', orderType: 'LIMIT', quantity: '2', remainingQuantity: '1.25', limit: '100', currency: 'EUR' },
      { orderId: 'no-local-asset', isin: 'US0000000002' },
      { orderId: 'ambiguous-asset', isin: 'US0000000003' },
      { orderId: 'conflicting-identifiers', isin: 'US0000000001', instrumentId: 'US0000000003' },
    ];
    let orderExport: unknown = { fetchedAt, pages: [{ orders: items }, { data: [items[0]] }], coverage: { depots: 2, ordersRead: 5 } };
    Object.defineProperty(sync, 'ensureRunner', { value: async () => 'uvx' });
    Object.defineProperty(sync, 'runPytrCommand', { value: async (
      _runner: string, _args: string[], _isolatedHome: string, expectedFile: string,
    ) => {
      if (expectedFile.endsWith('.csv')) {
        fs.writeFileSync(path.join(path.dirname(expectedFile), 'portfolio.orders.json'), JSON.stringify(orderExport));
        throw new Error('Quotes failed');
      }
      fs.writeFileSync(expectedFile, '');
    } });

    const first = await sync.sync(login, false);
    expect(first.quoteError).toBe('Quotes failed');
    expect(first.openOrderError).toBeUndefined();
    const orders = first.openOrders!.orders;
    expect(orders).toHaveLength(4);
    expect(orders[0]).toMatchObject({ side: 'sell', mode: 'limit', quantity: 2, remainingQuantity: 1.25, limit: 100, currency: 'EUR' });
    const assets = [{ ID: 1, isin: 'US0000000001' }, { ID: 2, isin: 'US0000000003' }, { ID: 3, isin: 'us0000000003' }] as Asset[];
    const assignments = assignTradeRepublicOpenOrders(orders, assets);
    expect([...assignments.byAsset.keys()]).toEqual([1]);
    expect(assignments.unassigned.map(order => order.id)).toEqual(['no-local-asset', 'ambiguous-asset', 'conflicting-identifiers']);
    expect(new TradeRepublicSync(root).getCachedOpenOrders()).toEqual(first.openOrders);

    orderExport = { fetchedAt, pages: [{ items: [] }, {}] };
    const failed = await sync.sync(login, false);
    expect(failed.openOrderError).toBeDefined();
    expect(failed.openOrders).toEqual(first.openOrders);
    expect(new TradeRepublicSync(root).getOpenOrdersState()).toEqual({ snapshot: first.openOrders, error: failed.openOrderError });

    orderExport = { error: 'orders-http-403' };
    expect((await sync.sync(login, false)).openOrderError).toContain('HTTP 403');

    const coverage = { depots: 1, ordersRead: 2 };
    orderExport = { fetchedAt: '2026-12-03T10:05:00Z', pages: [{ items: [] }], coverage };
    expect((await sync.sync(login, false)).openOrders?.orders).toEqual([]);
    expect(new TradeRepublicSync(root).getOpenOrdersState()).toEqual({ snapshot: { orders: [], fetchedAt: '2026-12-03T10:05:00Z', coverage } });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('does not present a legacy empty order snapshot as a confirmed empty order list', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-tr-legacy-orders-'));
  try {
    const lastSyncAt = '2026-12-03T10:00:00Z';
    fs.writeFileSync(path.join(root, 'trade-republic-sync-status.json'), JSON.stringify({ lastSyncAt }));
    fs.writeFileSync(path.join(root, 'trade-republic-open-orders.json'), JSON.stringify({ fetchedAt: lastSyncAt, orders: [] }));
    const state = new TradeRepublicSync(root).getOpenOrdersState();
    expect(state.snapshot).toBeUndefined();
    expect(state.error).toBeDefined();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('preserves explicit instrument types from portfolio exports without inventing types for legacy caches', () => {
  const csv = 'Name;ISIN;quantity;price;avgCost;netValue;instrumentType\nBitcoin;BTC;1;100;80;100;crypto';
  expect(parsePytrPortfolioCsv(csv)[0].instrumentType).toBe('crypto');
  expect(parsePytrPortfolioCsv(csv.replace(';instrumentType', '').replace(';crypto', ''))[0].instrumentType).toBeUndefined();
});

describe('parsePytrJsonLines', () => {
  it('preserves a broker execution price when it agrees with the settlement total', () => {
    const row = { Date: '2026-11-19', Type: 'Buy', Value: -76.66, Note: 'Example', ISIN: 'US03703U1079', Shares: 1, Fees: 1, ExecutionPrice: 75.659514 };
    expect(parsePytrJsonLines(JSON.stringify(row)).records[0]).toEqual(expect.objectContaining({ type: 'Buy', shares: 1, fee: 1, pricePerShare: 75.659514 }));
    expect(parsePytrJsonLines(JSON.stringify({ ...row, ExecutionPrice: 40 })).records[0].pricePerShare).toBeCloseTo(75.66);
  });
  it('keeps unclassified timeline events for review even if their broker type contains buy', () => {
    const result = parsePytrJsonLines(JSON.stringify({ Unclassified: true, Date: '2026-11-19', Type: 'UNKNOWN_BUY_EVENT', Value: -76.66, Note: 'Asset', ISIN: 'US03703U1079' }));
    expect(result.records).toEqual([]);
    expect(result.unsupportedRecords).toEqual([expect.objectContaining({ type: 'UNKNOWN_BUY_EVENT', isin: 'US03703U1079', reason: expect.stringContaining('pytr') })]);
  });
  it('maps supported pytr rows to FinPal transactions', () => {
    const input = [
      JSON.stringify({ Date: '2026-08-20', Type: 'Buy', Value: -101, Note: 'ACME order', ISIN: 'US0378331005', Shares: 2, Fees: 1, Taxes: 0 }),
      JSON.stringify({ Date: '2026-08-21T12:00:00', Type: 'Dividend', Value: 4.5, Note: 'ACME dividend', ISIN: 'US0378331005', Shares: null, Fees: null, Taxes: 0.5 }),
    ].join('\n');

    const result = parsePytrJsonLines(input);

    expect(result.skipped).toBe(0);
    expect(result.unsupportedRecords).toEqual([]);
    expect(result.cashRecords).toEqual([]);
    expect(result.records).toEqual([
      expect.objectContaining({ type: 'Buy', totalAmount: 101, shares: 2, pricePerShare: 50, fee: 1 }),
      expect.objectContaining({ type: 'Dividend', totalAmount: 4.5, tax: 0.5, pricePerShare: 0 }),
    ]);
  });

  it('keeps supported cash movements and skips malformed transactions', () => {
    const input = [
      JSON.stringify({ Date: '2026-08-20', Type: 'Deposit', Value: 100 }),
      '{broken',
      JSON.stringify({ Date: '2026-08-20', Type: 'Buy', Value: -10, Shares: 1 }),
    ].join('\n');

    expect(parsePytrJsonLines(input)).toEqual({
      records: [],
      cashRecords: [{ date: '2026-08-20', type: 'Deposit', amount: 100 }],
      unsupportedRecords: [
        { reason: 'Quelldaten konnten nicht gelesen werden.', sourcePreview: '{broken' },
        { date: '2026-08-20', type: 'Buy', amount: -10, reason: 'ISIN fehlt oder ist ungültig.' },
      ],
      skipped: 2,
    });
  });

  it('recognizes credits, interest and tax refunds without an ISIN', () => {
    const input = [
      { Date: '2026-08-17', Type: 'Deposit', Value: 0.87 },
      { Date: '2026-10-01', Type: 'Interest', Value: 0.03 },
      { Date: '2025-10-30', Type: 'Tax Refund', Value: 13.68 },
      { Date: '2026-03-09', Type: 'Taxes', Value: 0 },
    ].map(row => JSON.stringify(row)).join('\n');

    expect(parsePytrJsonLines(input)).toEqual({
      records: [],
      cashRecords: [
        { date: '2026-08-17', type: 'Deposit', amount: 0.87 },
        { date: '2026-10-01', type: 'Interest', amount: 0.03 },
        { date: '2025-10-30', type: 'Tax Refund', amount: 13.68 },
      ],
      unsupportedRecords: [
        { date: '2026-03-09', type: 'Taxes', reason: 'Buchungstyp wird noch nicht unterstützt.' },
      ],
      skipped: 1,
    });
  });

  it('retains review details and a concrete reason for unsupported bookings', () => {
    const result = parsePytrJsonLines(JSON.stringify({
      Date: '2026-11-01', Type: 'Card Cashback', Value: 12.34, Note: 'Saveback', ISIN: 'DE0000000001',
    }));

    expect(result.unsupportedRecords).toEqual([{
      date: '2026-11-01', type: 'Card Cashback', description: 'Saveback', isin: 'DE0000000001', amount: 12.34,
      reason: 'Buchungstyp wird noch nicht unterstützt.',
    }]);
    expect(result.skipped).toBe(1);
  });

  it('recognizes a paid IPO subscription without allocated shares', () => {
    const result = parsePytrJsonLines(JSON.stringify({
      Date: '2026-11-11', Type: 'Buy', Value: -201, Note: 'Anthropic', ISIN: 'US03703U1079', Shares: 0,
    }));

    expect(result.records).toEqual([expect.objectContaining({
      type: 'IPO', assetName: 'Anthropic', shares: 0, pricePerShare: 0, totalAmount: 201,
    })]);
    expect(result.unsupportedRecords).toEqual([]);
    expect(result.skipped).toBe(0);
  });

  it('reconstructs the gross Tesla sell price from net value, fees and taxes', () => {
    const input = JSON.stringify({
      Date: '2024-12-04', Type: 'Sell', Value: 101.72, Note: 'Tesla',
      ISIN: 'US88160R1014', Shares: 0.308928, Fees: 1, Taxes: 0.26,
    });

    const result = parsePytrJsonLines(input);

    expect(result.records[0].pricePerShare).toBeCloseTo(333.35, 2);
  });

  it('uses the cash-flow sign to recognize the Nikola row as a sell', () => {
    const input = JSON.stringify({
      Date: '2025-03-17', Type: 'Buy', Value: 0.95, Note: 'Nikola',
      ISIN: 'US6541103031', Shares: 0.532481, Fees: 1, Taxes: 0,
    });

    const result = parsePytrJsonLines(input);

    expect(result.records[0]).toEqual(expect.objectContaining({ type: 'Sell' }));
    expect(result.records[0].pricePerShare).toBeCloseTo(3.66, 2);
  });
});

describe('parsePytrPortfolioCsv', () => {
  it('preserves the exact broker price timestamp and exchange without using the sync date', () => {
    const input = 'Name;ISIN;quantity;price;avgCost;netValue;quoteAsOf;exchange\nUS Treasury;US912810SQ22;180;0.5784;0.5595;104.11;2026-10-02T17:00:11+02:00;LSX';
    expect(parsePytrPortfolioCsv(input)[0]).toMatchObject({ quoteAsOf: '2026-10-02T15:00:11.000Z', exchange: 'LSX' });
  });

  it.each(['', 'not-a-date', '2026-10-02', '2099-01-01T00:00:00Z'])('does not invent or accept an invalid price time (%s)', timestamp => {
    const input = 'Name;ISIN;quantity;price;avgCost;netValue;quoteAsOf\nApollo;LU3170240538;0.1;109.395;100;10.94;' + timestamp;
    expect(parsePytrPortfolioCsv(input)[0].quoteAsOf).toBeUndefined();
  });
  it('maps the Trade Republic portfolio export to current quotes', () => {
    const input = [
      'Name;ISIN;quantity;price;avgCost;netValue',
      'Bitcoin;BTC;0.008129;74650.0185;68482.88;606.83',
      'Apple;US0378331005;2;210.25;150.5;420.5',
    ].join('\n');

    expect(parsePytrPortfolioCsv(input)).toEqual([
      { name: 'Bitcoin', isin: 'BTC', quantity: 0.008129, price: 74650.0185, averageBuyIn: 68482.88, netValue: 606.83 },
      { name: 'Apple', isin: 'US0378331005', quantity: 2, price: 210.25, averageBuyIn: 150.5, netValue: 420.5 },
    ]);
  });

  it('keeps dot-separated values with three decimal places as decimals', () => {
    const input = [
      'Name;ISIN;quantity;price;avgCost;netValue',
      'Lufthansa;DE0008232125;4.844961;7.752;10.5202;37.56',
      'US Treasury;US912810SQ22;180;0.602;0.5595;108.36',
      'Arbor Metals;CA03880B1040;21.645021;0.048;2.3562;1.04',
    ].join('\n');

    expect(parsePytrPortfolioCsv(input)).toEqual([
      { name: 'Lufthansa', isin: 'DE0008232125', quantity: 4.844961, price: 7.752, averageBuyIn: 10.5202, netValue: 37.56 },
      { name: 'US Treasury', isin: 'US912810SQ22', quantity: 180, price: 0.602, averageBuyIn: 0.5595, netValue: 108.36 },
      { name: 'Arbor Metals', isin: 'CA03880B1040', quantity: 21.645021, price: 0.048, averageBuyIn: 2.3562, netValue: 1.04 },
    ]);
  });

  it('repairs prices and average buy-ins from caches written by the old parser', () => {
    expect(normalizeLegacyTradeRepublicQuote({
      name: 'Lufthansa', isin: 'DE0008232125', quantity: 4.844961,
      price: 7752, averageBuyIn: 10.5202, netValue: 37.56,
    })).toEqual(expect.objectContaining({ price: 7.752, averageBuyIn: 10.5202 }));

    expect(normalizeLegacyTradeRepublicQuote({
      name: 'Münchener Rück', isin: 'DE0008430026', quantity: 0.173671,
      price: 505.6, averageBuyIn: 581558, netValue: 87.81,
    })).toEqual(expect.objectContaining({ price: 505.6, averageBuyIn: 581.558 }));
  });

  it('ignores malformed portfolio output and positions without a price', () => {
    expect(parsePytrPortfolioCsv('unexpected;columns\nvalue;row')).toEqual([]);
    expect(parsePytrPortfolioCsv('Name;ISIN;quantity;price;avgCost;netValue\nBitcoin;BTC;0.1;0;50;0')).toEqual([]);
  });
});
