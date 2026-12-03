import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { render } from '../../../../../../../testing/test-utils'
import AssetListItem from './AssetListItem';
import AssetsRoute from './../../../AssetsRoute';

describe('AssetsListItem component', () => {

  it.each([undefined, 0])('shows a gray dash for an unavailable market price (%s)', async price => {
    const asset = { ID: 1, name: 'Testaktie', type: 'Stock', current_shares: 1, price } as Asset;
    await act(async () => {
      render(<table><tbody><AssetListItem i={1} asset={asset} /></tbody></table>);
    });

    const placeholder = screen.getByRole('img', { name: 'Kein aktueller Kurswert' });
    expect(placeholder).toHaveTextContent('–');
    expect(placeholder).toHaveClass('text-gray-400');
    expect(screen.getByTestId('current-price-1')).toContainElement(placeholder);
  });

  it('labels an unconvertible quote and omits fictitious unrealized losses', async () => {
    const asset = { ID: 1, name: 'Unknown FX', type: 'Stock', current_shares: 2, current_invest: -500,
      quote: { valuationCurrency: 'unknown', error: 'Kein EUR-Wechselkurs.' } } as Asset;
    await act(async () => {
      render(<table><tbody><AssetListItem i={1} asset={asset} /></tbody></table>);
    });
    expect(screen.getByTestId('current-price-1')).toHaveTextContent('Nicht bewertet');
    expect(screen.getByTestId('current-value-1')).toHaveTextContent('Nicht bewertet');
    expect(screen.queryByTestId('profit-loss-1')).not.toBeInTheDocument();
  });

	it('renders', async() => {
    
    const asset = {ID: 1, type: 'Stock', name: 'test1', symbol: 'test_symbol_1', isin: 'test_isin_1', current_shares: 1, price: 50, current_invest: -50} as Asset

    const {getAllById} = render(<table><tbody><AssetListItem key={"asset-" + 1} i={1} asset={asset} /></tbody></table>) 
		
    await waitFor(() => {
			expect(getAllById('AssetListItem_1').length).toEqual(1);
		})
	});

  it('renders the overlay, after button click', async() => {

    const assets = [
      {ID: 1, type: 'Stock' as const, name: 'test1', symbol: 'test_symbol_1', isin: 'test_isin_1', current_shares: 1, price: 50, current_invest: -50, avg_price_paid: 20},   // current_profit_loss = 0
      {ID: 2, type: 'Stock' as const, name: 'test2', symbol: 'test_symbol_2', isin: 'test_isin_2', current_shares: 2, price: 100, current_invest: -50, avg_price_paid: 100}, // current_profit_loss = 150
      {ID: 3, type: 'Stock' as const, name: 'test3', symbol: 'test_symbol_3', isin: 'test_isin_3', current_shares: 3, price: 100, current_invest: -50, avg_price_paid: 150}, // current_profit_loss = 250
      {ID: 4, type: 'Stock' as const, name: 'test4', symbol: 'test_symbol_4', isin: 'test_isin_4', current_shares: 1, price: 50, current_invest: -150, avg_price_paid: 100}, // current_profit_loss = -100
    ]

    const {getAllById} = render(<AssetsRoute />, { preloadedState: { assets: assets } } )
    
    fireEvent.click(screen.getByTestId('openOverlayButton_1'));

    await waitFor(() => {
      expect(getAllById('AssetOverlay').length).toEqual(1);
		})
	});

	it('renders the current investment amount', () => {
		const asset = {ID: 1, type: 'Stock', name: 'test1', symbol: 'TST', isin: 'test_isin_1', current_shares: 1, price: 50, current_invest: -101, avg_price_paid: 50} as Asset;
		render(<table><tbody><AssetListItem i={1} asset={asset} /></tbody></table>);

		expect(screen.getByTestId('current-invest-1')).toHaveTextContent(/-101,00\s*€/);
	});

	it('renders profit and loss below current value separated by a slash', () => {
		const asset = {ID: 1, type: 'Stock', name: 'test1', symbol: 'TST', isin: 'test_isin_1', current_shares: 2, price: 50, current_invest: -80, avg_price_paid: 40} as Asset;
		render(<table><tbody><AssetListItem i={1} asset={asset} /></tbody></table>);

		expect(screen.getByTestId('profit-loss-1')).toHaveTextContent(/\+20,00\s*€ \/ \+25\.00%/);
	});

	it('renders only realized gain/loss plus dividends', () => {
		const asset = {ID: 1, type: 'Stock', name: 'test1', symbol: 'TST', isin: 'test_isin_1', current_shares: 2, price: 100, current_sum_in_out: -70, current_invest: -80, dividends_earned: 12, avg_price_paid: 40} as Asset;
		render(<table><tbody><AssetListItem i={1} asset={asset} /></tbody></table>);

		expect(screen.getByTestId('gain-loss-1')).toHaveTextContent(/\+22,00\s*€/);
	});

	it('shows household equity and property details without security performance data', () => {
		const property = {
			ID: 9, type: 'RealEstate', name: 'Family home', property_location: 'Berlin',
			property_market_value: 500000, property_ownership_share: 50, property_mortgage_balance: 150000,
			property_purchase_price: 400000, property_purchase_date: '2020-05-01',
			property_monthly_rent: 1200, property_monthly_costs: 350,
		} as Asset;
		render(<table><tbody><AssetListItem i={1} asset={property} /></tbody></table>);

		expect(screen.getByTestId('current-shares-9')).toHaveTextContent('50 %');
		expect(screen.getByTestId('current-price-9')).toHaveTextContent('500.000,00 €');
		expect(screen.getByTestId('current-invest-9')).toHaveTextContent('150.000,00 €');
		expect(screen.getByTestId('current-value-9')).toHaveTextContent('100.000,00 €');
		expect(screen.getByTestId('gain-loss-9')).toHaveTextContent('–');
		expect(screen.queryByTestId('profit-loss-9')).not.toBeInTheDocument();
	});

	it('renders zero realized gain/loss in gray', () => {
		const asset = {ID: 1, type: 'Stock', name: 'test1', symbol: 'TST', isin: 'test_isin_1', current_shares: 2, price: 100, current_sum_in_out: -80, current_invest: -80, dividends_earned: 0, avg_price_paid: 40} as Asset;
		render(<table><tbody><AssetListItem i={1} asset={asset} /></tbody></table>);

		const realized = screen.getByTestId('gain-loss-1');
		expect(realized).toHaveClass('text-slate-500');
		expect(realized.textContent).not.toMatch(/^\+/);
	});

	it.each([
		{ price: 90, average: 100, color: 'text-emerald-500' },
		{ price: 110, average: 100, color: 'text-red-500' },
		{ price: 100, average: 100, color: 'text-emerald-500' },
	])('uses the correct current price color for $price compared with $average', ({ price, average, color }) => {
		const asset = {ID: 1, type: 'Stock', name: 'test1', symbol: 'TST', isin: 'test_isin_1', current_shares: 1, price, current_invest: -100, avg_price_paid: average} as Asset;
		render(<table><tbody><AssetListItem i={1} asset={asset} /></tbody></table>);

		expect(screen.getByTestId('current-price-1')).toHaveClass(color);
	});

	it('uses a vivid badge for profit and loss below current value', () => {
		const asset = {ID: 1, type: 'Stock', name: 'test1', symbol: 'TST', isin: 'test_isin_1', current_shares: 2, price: 50, current_invest: -80, avg_price_paid: 40} as Asset;
		render(<table><tbody><AssetListItem i={1} asset={asset} /></tbody></table>);

		expect(screen.getByTestId('profit-loss-1')).toHaveClass('bg-emerald-500/15', 'text-emerald-400', 'border-emerald-500/30', 'font-bold');
	});

	it('grays out shares, current investment and current value when they are zero', () => {
		const asset = {ID: 1, type: 'Stock', name: 'test1', symbol: 'TST', isin: 'test_isin_1', current_shares: 0, price: 50, current_invest: 0, avg_price_paid: 50} as Asset;
		render(<table><tbody><AssetListItem i={1} asset={asset} /></tbody></table>);

		expect(screen.getByTestId('current-shares-1')).toHaveClass('text-slate-500');
		expect(screen.getByTestId('current-invest-1')).toHaveClass('text-slate-500');
		expect(screen.getByTestId('current-value-1')).toHaveClass('text-slate-500');
	});

	it('does not render the current value profit/loss badge when no shares are held', () => {
		const asset = {ID: 1, type: 'Stock', name: 'test1', symbol: 'TST', isin: 'test_isin_1', current_shares: 0, price: 50, current_invest: 0, avg_price_paid: 50} as Asset;
		render(<table><tbody><AssetListItem i={1} asset={asset} /></tbody></table>);

		expect(screen.getByTestId('current-value-1')).toHaveTextContent(/0,00\s*€/);
		expect(screen.queryByTestId('profit-loss-1')).not.toBeInTheDocument();
	});

	it('toggles the transactions belonging to the asset when its row is clicked', () => {
		const asset = {ID: 1, type: 'Stock', name: 'test1', symbol: 'TST', isin: 'test_isin_1', current_shares: 1, price: 50, current_invest: -50, avg_price_paid: 50} as Asset;
		const transactions = [
			{ID: 10, date: '2026-09-15', type: 'Buy', asset_ID: 1, amount: 2, shares_cumulated: 5.632, price_per_share: 50, fee: 1, solidarity_surcharge: 0, in_out: -101},
			{ID: 11, date: '2026-09-14', type: 'Buy', asset_ID: 2, amount: 3, price_per_share: 20, fee: 0, solidarity_surcharge: 0, in_out: -60},
		] as Transaction[];

		render(<table><tbody><AssetListItem i={1} asset={asset} /></tbody></table>, { preloadedState: { transactions } });
		const row = screen.getByTestId('asset-row-1');

		expect(screen.queryByTestId('asset-transactions-1')).not.toBeInTheDocument();
		fireEvent.click(row);
		expect(screen.getByTestId('asset-transactions-1')).toHaveTextContent('15.9.2026');
		expect(screen.getByTestId('asset-transactions-1')).toHaveTextContent('Cumulated Shares');
		expect(screen.getByTestId('asset-transactions-1')).toHaveTextContent('5,632');
		expect(screen.getByTestId('asset-transactions-1')).toHaveTextContent(/-101,00\s*€/);
		expect(screen.getByTestId('asset-transactions-1')).not.toHaveTextContent(/-60,00\s*€/);
		expect(row).toHaveAttribute('aria-expanded', 'true');

		fireEvent.click(row);
		expect(screen.queryByTestId('asset-transactions-1')).not.toBeInTheDocument();
		expect(row).toHaveAttribute('aria-expanded', 'false');
	});

	it('does not toggle transactions when the edit button is clicked', () => {
		const asset = {ID: 1, type: 'Stock', name: 'test1', symbol: 'TST', isin: 'test_isin_1', current_shares: 1, price: 50, current_invest: -50, avg_price_paid: 50} as Asset;
		render(<table><tbody><AssetListItem i={1} asset={asset} /></tbody></table>);

		fireEvent.click(screen.getByTestId('openOverlayButton_1'));
		expect(screen.queryByTestId('asset-transactions-1')).not.toBeInTheDocument();
	});

  it('renders the formatted ex dividend date, if there is one', async() => {

    const assets = [
      {ID: 1, type: 'Stock' as const, name: 'test1', symbol: 'test_symbol_1', isin: 'test_isin_1', current_shares: 1, price: 50, current_invest: -50, avg_price_paid: 20, exDividendDate: "2024-11-15"}
    ]

    const {getAllById} = render(<AssetsRoute />, { preloadedState: { assets: assets } } )

    await waitFor(() => {
			expect(getAllById('AssetListItem_1_exDividendDate')[0].innerHTML).toEqual('15.11.2024');
		})
	});

  it('renders "" if there is no ex dividend date', async() => {

    const assets = [
      {ID: 1, type: 'Stock' as const, name: 'test1', symbol: 'test_symbol_1', isin: 'test_isin_1', current_shares: 1, price: 50, current_invest: -50, avg_price_paid: 20}
    ]

    const {getAllById} = render(<AssetsRoute />, { preloadedState: { assets: assets} })

    await waitFor(() => {
			expect(getAllById('AssetListItem_1_exDividendDate')[0].innerHTML).toEqual('');
		})
	});

  it('renders the formatted pay dividend date, if there is one', async() => {

    const assets = [
      {ID: 1, type: 'Stock' as const, name: 'test1', symbol: 'test_symbol_1', isin: 'test_isin_1', current_shares: 1, price: 50, current_invest: -50, avg_price_paid: 20, payDividendDate: "2024-11-15"}
    ]

    const {getAllById} = render(<AssetsRoute />, { preloadedState: { assets: assets } })

    await waitFor(() => {
			expect(getAllById('AssetListItem_1_payDividendDate')[0].innerHTML).toEqual('15.11.2024');
		})
	});

  it('renders "" if there is no pay dividend date', async() => {

    const assets = [
      {ID: 1, type: 'Stock' as const, name: 'test1', symbol: 'test_symbol_1', isin: 'test_isin_1', current_shares: 1, price: 50, current_invest: -50, avg_price_paid: 20}
    ]

    const {getAllById} = render(<AssetsRoute />, { preloadedState: { assets: assets } })

    await waitFor(() => {
			expect(getAllById('AssetListItem_1_payDividendDate')[0].innerHTML).toEqual('');
		})
	});

})
