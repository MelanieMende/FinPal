import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { render } from '../../../../testing/test-utils'
import AssetsRoute, { ASSET_TYPE_FILTER_KEY } from './AssetsRoute';
import { MARKET_PRICE_UPDATED_AT_KEY, MARKET_PRICE_UPDATED_EVENT } from '../../../utils/syncTimestamps';

describe('AssetsRoute component', () => {
	const originalSaveSelectedTab = window.API.saveSelectedTab;
	const originalGetTradeRepublicQuotes = window.API.getTradeRepublicQuotes;
	const originalGetTradeRepublicOpenOrders = window.API.getTradeRepublicOpenOrders;
	beforeEach(() => localStorage.removeItem(ASSET_TYPE_FILTER_KEY));
	afterEach(() => {
		localStorage.removeItem(ASSET_TYPE_FILTER_KEY);
		window.API.saveSelectedTab = originalSaveSelectedTab;
		window.API.getTradeRepublicQuotes = originalGetTradeRepublicQuotes;
		window.API.getTradeRepublicOpenOrders = originalGetTradeRepublicOpenOrders;
	});

	it('shows open orders and market prices at the matching asset before the first purchase', async () => {
		const getOpenOrders = jest.fn().mockResolvedValue({ snapshot: { fetchedAt: '2026-12-03T10:00:00Z', orders: [
			{ id: 'buy', isin: 'US0000000001', side: 'buy', mode: 'limit', remainingQuantity: 2, limit: 80, currency: 'EUR' },
			{ id: 'other', isin: 'US0000000002' },
		] } });
		window.API.getTradeRepublicOpenOrders = getOpenOrders;
		const { store } = render(<AssetsRoute />, { preloadedState: { assets: [
			{ ID: 2, name: 'Verkauft', type: 'Stock', isin: 'US0000000003', current_shares: 0, price: 95 },
			{ ID: 1, name: 'Kaufziel', type: 'Stock', isin: 'US0000000001', current_shares: 0, price: 90 },
			{ ID: 3, name: 'Gehalten', type: 'Stock', isin: 'US0000000004', current_shares: 1, price: 110 },
		] as Asset[] } });
		const row = screen.getByRole('row', { name: /Kaufziel/ });
		expect(await within(row).findByText(/Kauf · Limitorder · 2 offen · Limit 80,00/)).toBeInTheDocument();
		expect(screen.getByRole('region', { name: 'Offene Orders ohne eindeutige Asset-Zuordnung' })).toHaveTextContent('US0000000002');
		expect(screen.getByTestId('current-price-1')).toHaveTextContent('90,00 €');
		expect(screen.getByTestId('current-price-2')).toHaveTextContent('–');
		expect(screen.getByTestId('current-price-3')).toHaveTextContent('110,00 €');
		const assetRowOrder = () => screen.getAllByTestId(/^asset-row-/).map(item => item.getAttribute('data-testid'));
		expect(assetRowOrder()).toEqual(['asset-row-3', 'asset-row-1', 'asset-row-2']);

		getOpenOrders.mockResolvedValue({ snapshot: { fetchedAt: '2026-12-03T10:15:00Z', orders: [] } });
		await act(async () => fireEvent.focus(window));
		expect(screen.getByTestId('current-price-1')).toHaveTextContent('–');
		expect(assetRowOrder()).toEqual(['asset-row-3', 'asset-row-2', 'asset-row-1']);
		expect(store.getState().assets.find(asset => asset.ID === 1)?.price).toBe(90);
	});

	it('shows why the order list could not be updated', async () => {
		window.API.getTradeRepublicOpenOrders = jest.fn().mockResolvedValue({ error: 'Zeitüberschreitung beim Abrufen offener Orders.' });
		render(<AssetsRoute />, { preloadedState: { assets: [] } });
		expect(await screen.findByText('Zeitüberschreitung beim Abrufen offener Orders.')).toHaveAttribute('role', 'status');
	});

	it('shows broker positions plus cash and places the cash card before the asset types', async () => {
		window.API.getTradeRepublicQuotes = jest.fn().mockResolvedValue({ fetchedAt: '2026-11-20T12:00:00Z', quotes: [
			{ name: 'A', isin: 'US0000000001', netValue: 120 }, { name: 'B', isin: 'US0000000002', netValue: 80 },
		] });
		render(<AssetsRoute />, { preloadedState: { assets: [], transactions: [], dividends: [], cash: [{ ID: 1, date: '2026-11-20', type: 'Deposit', amount: 50 }] } });
		const total = screen.getByTestId('asset-total-wealth');
		const overview = total.parentElement!;
		expect(Array.from(overview.children).map(element => element.getAttribute('data-testid'))).toEqual([
			'asset-total-wealth', 'asset-trade-republic-value', 'asset-type-value-RealEstate',
		]);
		expect(await within(screen.getByTestId('asset-trade-republic-value')).findByText('250,00 €')).toBeInTheDocument();
		const assetTypeRow = screen.getByTestId('asset-type-row');
		const cashCard = within(assetTypeRow).getByTestId('asset-cash-value');
		expect(assetTypeRow.firstElementChild).toBe(cashCard);
		expect(cashCard).toHaveTextContent('50,00');
		expect(within(assetTypeRow).getByTestId('asset-type-value-Stock')).toBeInTheDocument();
		expect(within(assetTypeRow).queryByTestId('asset-type-value-RealEstate')).not.toBeInTheDocument();
	});

	it.each(['click', 'Enter', ' '])('opens the Cash tab via %s without changing the asset filter', async (activation) => {
		window.API.saveSelectedTab = jest.fn().mockResolvedValue(undefined);
		localStorage.setItem(ASSET_TYPE_FILTER_KEY, 'Stock');
		const { store } = render(<AssetsRoute />, { preloadedState: {
			assets: [], transactions: [], dividends: [],
			cash: [{ ID: 1, date: '2026-10-09', type: 'Deposit', amount: 125 }],
		} });
		const card = screen.getByRole('link', { name: /Cash/ });
		expect(card).toHaveTextContent(/125,00/);
		await act(async () => {
			if (activation === 'click') fireEvent.click(card);
			else fireEvent.keyDown(card, { key: activation });
		});
		expect(store.getState().appState.selectedTab).toBe('cashTab');
		expect(window.API.saveSelectedTab).toHaveBeenCalledWith('cashTab');
		expect(localStorage.getItem(ASSET_TYPE_FILTER_KEY)).toBe('Stock');
		expect(screen.getByTestId('asset-type-value-Stock')).toHaveAttribute('aria-pressed', 'true');
	});

	it('shows total wealth first, including liquidity and cash equivalent positions once, regardless of the filter', async () => {
		const assets = [
			{ ID: 1, type: 'Stock', name: 'Stock', symbol: 'STK', isin: 'STOCK', current_shares: 2, price: 50 },
			{ ID: 2, type: 'CashEquivalent', name: 'Cash equivalent', symbol: 'CE', isin: 'CASH', current_shares: 5, price: 10 },
		] as Asset[];
		await act(async () => {
			render(<AssetsRoute />, { preloadedState: {
				assets,
				cash: [
					{ ID: 1, date: '2026-10-09', type: 'Deposit', amount: 300, fee: 2 },
					{ ID: 2, date: '2026-10-09', type: 'Withdrawal', amount: 20 },
					{ ID: 3, date: '2026-10-09', type: 'Interest', amount: 5 },
				],
				transactions: [{ ID: 1, asset_ID: 1, in_out: -100 }] as Transaction[],
				dividends: [{ ID: 1, asset_ID: 1, income: 7 }] as Dividend[],
			} });
		});
		// Positions 150 + liquidity (300 - 2 - 20 + 5 - 100 + 7) = 340.
		const total = screen.getByTestId('asset-total-wealth');
		expect(total.parentElement?.firstElementChild).toBe(total);
		expect(total).toHaveTextContent('Gesamtvermögen');
		expect(total).toHaveTextContent(/340,00/);
		await act(async () => fireEvent.click(screen.getByTestId('asset-type-value-Stock')));
		expect(total).toHaveTextContent(/340,00/);
		expect(screen.getByTestId('TableCellCurrentValueSum')).toHaveTextContent(/100,00/);
	});

	it('includes negative liquidity even when there are no positions', async () => {
		await act(async () => {
			render(<AssetsRoute />, { preloadedState: {
				assets: [], transactions: [], dividends: [],
				cash: [{ ID: 1, date: '2026-10-09', type: 'Withdrawal', amount: 25 }],
			} });
		});
		expect(screen.getByTestId('asset-total-wealth')).toHaveTextContent(/-25,00/);
	});

	it('keeps an IPO reservation in wealth while removing it from available cash', async () => {
		const ipo = { ID: 12, type: 'IPO', name: 'Anthropic', symbol: 'ANTH', isin: 'US03703U1079',
			current_shares: 0, reserved_amount: 201, reserved_since: '2026-11-11' } as Asset;
		await act(async () => {
			render(<AssetsRoute />, { preloadedState: {
				assets: [ipo], transactions: [], dividends: [],
				cash: [{ ID: 1, date: '2026-11-01', type: 'Deposit', amount: 1000 }],
			} });
		});
		expect(screen.getByTestId('asset-total-wealth')).toHaveTextContent(/1\.000,00/);
		expect(screen.getByTestId('asset-cash-value')).toHaveTextContent(/799,00/);
		expect(screen.getByTestId('asset-type-value-IPO')).toHaveTextContent(/201,00/);
		expect(screen.getByText(/IPO · Zuteilung offen/)).toBeInTheDocument();
		expect(screen.getByTestId('current-shares-12')).toHaveTextContent('Zuteilung offen');
	});

	it('shows IPO positions before other positions', async () => {
		const assets = [
			{ ID: 1, type: 'Stock', name: 'Stock', current_shares: 1, price: 100 },
			{ ID: 2, type: 'IPO', name: 'IPO', current_shares: 0, reserved_amount: 50 },
		] as Asset[];
		await act(async () => {
			render(<AssetsRoute />, { preloadedState: { assets, transactions: [], dividends: [], cash: [] } });
		});

		expect(screen.getAllByTestId(/^asset-row-/).map(row => row.getAttribute('data-testid')))
			.toEqual(['asset-row-2', 'asset-row-1']);
	});

	it('shows a saved market price time and updates it when a new quote arrives', async () => {
		localStorage.setItem(MARKET_PRICE_UPDATED_AT_KEY, '2026-10-01T10:30:00.000Z');
		await act(async () => {
			render(<AssetsRoute />, { preloadedState: { assets: [] } });
		});
		expect(screen.getByTestId('market-price-updated-at')).toHaveTextContent('01.10.26');
		act(() => window.dispatchEvent(new CustomEvent(MARKET_PRICE_UPDATED_EVENT, { detail: '2026-10-02T10:30:00.000Z' })));
		expect(screen.getByTestId('market-price-updated-at')).toHaveTextContent('02.10.26');
		localStorage.removeItem(MARKET_PRICE_UPDATED_AT_KEY);
	});

	it('groups current values by asset type with German labels', async () => {
		const assets = [
			{ ID: 1, type: 'Stock', current_shares: 2, price: 50 },
			{ ID: 2, type: 'Stock', current_shares: 3, price: 25 },
			{ ID: 3, type: 'ETF', current_shares: 4, price: 20 },
			{ ID: 4, type: 'Bond', current_shares: 2, price: 30 },
			{ ID: 5, type: 'Crypto', current_shares: 0.5, price: 200 },
			{ ID: 6, type: 'Commodity', current_shares: 3, price: 10 },
			{ ID: 7, type: 'RealEstate', current_shares: 2, price: 500, current_value: 1000 },
			{ ID: 8, type: 'CashEquivalent', current_shares: 5, price: 1 },
			{ ID: 9, type: 'Stock', current_shares: 0, price: 1000 },
			{ ID: 10, type: 'ETF', current_shares: 10 },
			{ ID: 32, type: 'Fund', current_shares: 0.1, price: 109 },
			{ ID: 33, type: 'IPO', current_shares: 0, reserved_amount: 201 },
		].map(asset => ({ ...asset, name: `Asset ${asset.ID}`, symbol: `A${asset.ID}`, isin: `ISIN${asset.ID}` })) as Asset[];
		await act(async () => {
			render(<AssetsRoute />, { preloadedState: { assets } });
		});

		const expected: [string, string, number, string | null][] = [
			['Stock', 'Aktie', 175, 'chart'], ['ETF', 'ETF', 80, 'pie-chart'], ['Bond', 'Anleihe', 60, 'bank-account'],
			['Fund', 'Fonds', 10.9, 'briefcase'],
			['Crypto', 'Krypto', 100, null], ['Commodity', 'Rohstoff', 30, 'cube'],
			['RealEstate', 'Immobilien', 0, 'home'], ['CashEquivalent', 'Geldmarkt', 5, 'dollar'],
			['IPO', 'IPO', 201, 'time'],
		];
		for (const [type, label, value, icon] of expected) {
			const cardElement = screen.getByTestId(`asset-type-value-${type}`);
			const card = within(cardElement);
			expect(card.getByText(label)).toBeInTheDocument();
			const formattedValue = new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' }).format(value).replace(/\u00a0/g, ' ').trim();
			expect(card.getByText((_, element) => element?.textContent?.replace(/\u00a0/g, ' ').trim() === formattedValue)).toBeInTheDocument();
			if (icon) expect(cardElement.querySelector(`[data-icon="${icon}"]`)).toBeInTheDocument();
		}
		expect(screen.getByTestId('asset-type-symbol-Crypto')).toHaveTextContent('₿');
		expect(screen.queryByText('Total Gain/Loss')).not.toBeInTheDocument();
	});

	it('filters the asset list when an asset type card is toggled', async () => {
		const assets = [
			{ ID: 1, type: 'Stock', name: 'Stock Asset', symbol: 'STK', isin: 'STOCK', current_shares: 2, price: 50 },
			{ ID: 2, type: 'Crypto', name: 'Crypto Asset', symbol: 'CRY', isin: 'CRYPTO', current_shares: 1, price: 75 },
		] as Asset[];
		await act(async () => {
			render(<AssetsRoute />, { preloadedState: { assets } });
		});

		const cryptoCard = screen.getByTestId('asset-type-value-Crypto');
		await act(async () => {
			fireEvent.click(cryptoCard);
		});
		expect(cryptoCard).toHaveAttribute('aria-pressed', 'true');
		expect(localStorage.getItem(ASSET_TYPE_FILTER_KEY)).toBe('Crypto');
		expect(cryptoCard).toHaveClass('!bg-indigo-500/30', '!border-indigo-400/70');
		expect(screen.queryByTestId('asset-row-1')).not.toBeInTheDocument();
		expect(screen.getByTestId('asset-row-2')).toBeInTheDocument();
		expect(screen.getByText('1 Active')).toBeInTheDocument();

		await act(async () => {
			fireEvent.click(cryptoCard);
		});
		expect(cryptoCard).toHaveAttribute('aria-pressed', 'false');
		expect(localStorage.getItem(ASSET_TYPE_FILTER_KEY)).toBeNull();
		expect(cryptoCard).not.toHaveClass('!bg-indigo-500/30', '!border-indigo-400/70');
		expect(screen.getByTestId('asset-row-1')).toBeInTheDocument();
		expect(screen.getByTestId('asset-row-2')).toBeInTheDocument();
	});

	it('opens the separate real estate tab from its card and omits properties from the holdings list', async () => {
		window.API.saveSelectedTab = jest.fn().mockResolvedValue(undefined);
		const { store } = render(<AssetsRoute />, { preloadedState: {
			assets: [
				{ ID: 1, type: 'Stock', name: 'Aktie', symbol: 'ABC', current_shares: 1, price: 20 },
				{ ID: 2, type: 'RealEstate', name: 'Wohnung', property_market_value: 250000 },
			] as Asset[],
			transactions: [], dividends: [], cash: [],
		} });

		expect(screen.getByTestId('asset-row-1')).toBeInTheDocument();
		expect(screen.queryByTestId('asset-row-2')).not.toBeInTheDocument();
		const propertyCard = screen.getByTestId('asset-type-value-RealEstate');
		expect(propertyCard).toHaveAttribute('role', 'link');
		await act(async () => {
			fireEvent.click(propertyCard);
		});
		expect(store.getState().appState.selectedTab).toBe('realEstateTab');
		expect(window.API.saveSelectedTab).toHaveBeenCalledWith('realEstateTab');
	});


	it('restores the saved filter, rows and totals when the view is reopened', async () => {
		const assets = [
			{ ID: 1, type: 'Stock', name: 'Stock Asset', symbol: 'STK', isin: 'STOCK', current_shares: 2, price: 50 },
			{ ID: 2, type: 'Crypto', name: 'Crypto Asset', symbol: 'CRY', isin: 'CRYPTO', current_shares: 1, price: 75 },
		] as Asset[];
		const first = render(<AssetsRoute />, { preloadedState: { assets } });
		await act(async () => {
			fireEvent.keyDown(screen.getByTestId('asset-type-value-Crypto'), { key: 'Enter' });
		});
		first.unmount();
		await act(async () => {
			render(<AssetsRoute />, { preloadedState: { assets } });
		});
		expect(screen.getByTestId('asset-type-value-Crypto')).toHaveAttribute('aria-pressed', 'true');
		expect(screen.queryByTestId('asset-row-1')).not.toBeInTheDocument();
		expect(screen.getByTestId('asset-row-2')).toBeInTheDocument();
		expect(screen.getByTestId('TableCellCurrentValueSum')).toHaveTextContent(/75,00/);
		await act(async () => {
			fireEvent.click(screen.getByTestId('asset-type-value-Stock'));
		});
		expect(localStorage.getItem(ASSET_TYPE_FILTER_KEY)).toBe('Stock');
		expect(screen.getByTestId('asset-type-value-Crypto')).toHaveAttribute('aria-pressed', 'false');
	});

	it('ignores an invalid saved asset type instead of hiding all assets', async () => {
		localStorage.setItem(ASSET_TYPE_FILTER_KEY, 'InvalidType');
		await act(async () => {
			render(<AssetsRoute />, { preloadedState: {
				assets: [{ ID: 1, type: 'Stock', name: 'Stock Asset', symbol: 'STK', isin: 'STOCK' }] as Asset[],
			} });
		});
		expect(screen.getByTestId('asset-row-1')).toBeInTheDocument();
		expect(localStorage.getItem(ASSET_TYPE_FILTER_KEY)).toBeNull();
	});

	it('renders', async() => {
    const {getAllById} = render(<AssetsRoute />) 
		await waitFor(() => {
			expect(getAllById('AssetsRoute').length).toEqual(1);
		})
	});

  it('renders assets', async() => {

    const assets = [
      {ID: 1, name: 'test1', symbol: 'test_symbol_1', isin: 'test_isin_1', current_shares: 1, price: 50, current_invest: -50},
      {ID: 2, name: 'test2', symbol: 'test_symbol_2', isin: 'test_isin_2', current_shares: 2, price: 100, current_invest: -50},
      {ID: 3, name: 'test3', symbol: 'test_symbol_3', isin: 'test_isin_3', current_shares: 3, price: 100, current_invest: -50},
    ] as Asset[]

    const {getAllById} = render(<AssetsRoute />, { preloadedState: { assets: assets } })

    await waitFor(() => {
      const { getByText } = within(getAllById('TableCellSumProfitLoss')[0])
      expect(getByText(/\+400,00\s*€ \/ \+266\.67%/)).toBeDefined()
    })
  });

  it('sums current value from the shares and current price of every asset', async () => {
    const assets = [
      {ID: 1, name: 'Asset 1', symbol: 'A1', isin: 'ISIN1', current_shares: 2, price: 50, current_invest: -80},
      {ID: 2, name: 'Asset 2', symbol: 'A2', isin: 'ISIN2', current_shares: 3, price: 25, current_invest: -60},
    ] as Asset[];

    await act(async () => {
      render(<AssetsRoute />, { preloadedState: { assets } });
    });

    expect(screen.getByTestId('TableCellCurrentValueSum')).toHaveTextContent(/175,00\s*€/);
  });

	 it('sums only realized gain/loss including dividends for every asset', async () => {
		const assets = [
			{ID: 1, name: 'Asset 1', symbol: 'A1', isin: 'ISIN1', current_shares: 2, price: 500, current_sum_in_out: -80, current_invest: -100, dividends_earned: 10},
			{ID: 2, name: 'Asset 2', symbol: 'A2', isin: 'ISIN2', current_shares: 0, price: 25, current_sum_in_out: 25, current_invest: 0, dividends_earned: 5},
		] as Asset[];

		await act(async () => {
			render(<AssetsRoute />, { preloadedState: { assets } });
		});

		expect(screen.getByTestId('TableCellGainLossSum')).toHaveTextContent(/\+60,00\s*€/);
	 });

  it('renders correctly with empty assets', async () => {
    const assets: Asset[] = [];

    const { getAllById } = render(<AssetsRoute />, { preloadedState: { assets: assets } });

    await waitFor(() => {
      expect(getAllById('AssetsRoute').length).toEqual(1);
      expect(screen.queryByText('400.00 €')).toBeNull();
	  expect(screen.getByTestId('TableCellGainLossSum')).toHaveClass('text-slate-500');
	  expect(screen.getByTestId('TableCellGainLossSum').textContent).not.toMatch(/^\+/);
    });
  });

})
