import { Fragment, useState, type MouseEvent } from 'react';
import AssetAnalysisIndicator from './AssetAnalysisIndicator';
import { useAppSelector, useAppDispatch } from '../../../../../../hooks'
import * as selectors from '../../../../../../selectors';
import TableCell from '../../../../../../components/Table/TableCell/TableCell'
import { Alignment, Button, Colors, Icon } from '@blueprintjs/core';
import * as assetsSelector from '../../../../../../store/assets/assets.selectors';
import * as appStateReducer from '../../../../../../store/appState/appState.reducer';
import * as assetCreationReducer from '../../../../../../store/assetCreation/assetCreation.reducer';
import * as assetReducer from '../../../../../../store/assets/assets.reducer';
import { formatHousePriceIndexPeriod, germanHousePriceIndexSource } from '../../../../../../utils/germanHousePriceIndex';

import TradeRepublicOrderList from '../../../../../../components/TradeRepublicOrderList';
import type { TradeRepublicOpenOrder } from '../../../../../../utils/tradeRepublicOpenOrders';

export default function AssetListItem(props: {i: number, asset:Asset, hideRealizedGainLoss?: boolean; showPropertyValuationButton?: boolean;
	openOrders?: TradeRepublicOpenOrder[]; ordersFetchedAt?: string;
}) {

  const dispatch = useAppDispatch();
	const transactions = useAppSelector(state => state.transactions);
	const [showTransactions, setShowTransactions] = useState(false);
	const [isRefreshingPropertyValue, setIsRefreshingPropertyValue] = useState(false);
	const [propertyValueError, setPropertyValueError] = useState('');
	const assetTransactions = transactions
		.filter(transaction => transaction.asset_ID === props.asset.ID)
		.slice()
		.sort((a, b) => b.date.localeCompare(a.date));

	const shares_formatted = (Math.round(props.asset.current_shares * 1000) / 1000).toFixed(3)
	const current_price = (Math.round((props.asset.price || 0) * 100) / 100).toFixed(2)
	const avg_price_paid_formatted = (Math.round(props.asset.avg_price_paid * 100) / 100).toFixed(2)
	const price_comparison = props.asset.price < props.asset.avg_price_paid ? "<" : props.asset.price > props.asset.avg_price_paid ? ">" : "="
	const current_invest = Math.round((props.asset.current_invest || 0) * 100) / 100
	const current_value_formatted = (Math.round(assetsSelector.get_current_value(props.asset) * 100) / 100).toFixed(2)
	const current_profit_loss = assetsSelector.get_current_profit_loss(props.asset)
	const current_profit_loss_formatted = (Math.round(current_profit_loss * 100) / 100).toFixed(2)
	const current_profit_loss_percentage = assetsSelector.get_current_profit_loss_percentage(props.asset)
	const current_profit_loss_percentage_formatted = (current_profit_loss_percentage).toFixed(2)
	const upcoming_dividends = (Math.round(assetsSelector.get_upcoming_dividends(props.asset).value * 1000) / 1000).toFixed(3)
	const dividends_formatted = (Math.round((props.asset.dividends_earned || 0) * 100) / 100).toFixed(2)
	const realized_gain_loss = assetsSelector.get_realized_gain_loss(props.asset)
	const isPendingIpo = props.asset.type === 'IPO'
	const isRealEstate = props.asset.type === 'RealEstate'
	const currentPriceColor = isRealEstate ? 'text-white' : price_comparison === '>' ? 'text-red-500' : 'text-emerald-500'

	const options = { day: '2-digit', month: '2-digit', year: 'numeric' } as Intl.DateTimeFormatOptions;

	const exDividendDate = new Date(props.asset.exDividendDate != null ? props.asset.exDividendDate : '')
	const exDividendDateFormatted = isNaN(exDividendDate.getTime()) ? '' : exDividendDate.toLocaleDateString("de-DE", options)

	const payDividendDate = new Date(props.asset.payDividendDate ?? '')
	const payDividendDateFormatted = isNaN(payDividendDate.getTime()) ? '' : payDividendDate.toLocaleDateString("de-DE", options)
	const propertyPurchaseDate = props.asset.property_purchase_date
		? new Date(`${props.asset.property_purchase_date}T00:00:00`)
		: undefined
	const propertyPurchaseDateFormatted = propertyPurchaseDate && !isNaN(propertyPurchaseDate.getTime())
		? propertyPurchaseDate.toLocaleDateString('de-DE', options)
		: '–'

	const dividendYieldFormatted = assetsSelector.get_dividend_yield_formatted(props.asset)

	const bgColor_PriceComparison = price_comparison == "<" ? "bg-teal-600" : (price_comparison == "=" ? "bg-slate-500" : "bg-custom-red")
	
	const theme = useAppSelector(state => state.appState.theme)
	const button_text_color = selectors.get_button_text_color(theme ?? '')

  const euroFormatter = new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' });
  const shareFormatter = new Intl.NumberFormat('de-DE', { minimumFractionDigits: 3, maximumFractionDigits: 3 });

  return (
		<Fragment>
    <tr
			id={"AssetListItem_" + props.i}
			data-testid={"asset-row-" + props.asset.ID}
			aria-expanded={showTransactions}
			tabIndex={0}
			onClick={() => setShowTransactions(current => !current)}
			onKeyDown={(event) => {
				if (event.key === 'Enter' || event.key === ' ') {
					event.preventDefault();
					setShowTransactions(current => !current);
				}
			}}
			className="border-b border-white/5 last:border-0 hover:bg-white/5 transition-colors group cursor-pointer focus:outline-none focus:bg-white/5"
		>
			{/* Watch Icon */}
			<TableCell className="p-3 text-center">
				<Button
					data-testid={"toggleIsWatched_" + props.asset.ID} 
					minimal 
					small
					onClick={(event) => {
						event.stopPropagation();
						toggleIsWatched(props.asset);
					}}>
						<Icon icon={props.asset.is_watched ? "eye-open" : "eye-off"} className={props.asset.is_watched ? "text-blue-400" : "text-gray-600"} />
				</Button>
			</TableCell>

			{/* Index */}
			<TableCell className="p-3 text-gray-500 font-mono text-xs text-left">
				<div className="flex items-center gap-2">
					<Icon icon={showTransactions ? 'chevron-down' : 'chevron-right'} size={12} />
					{props.asset.ID}
				</div>
			</TableCell>

			{/* Name */}
      <TableCell className="p-3">
				<Button 
					data-testid={"openOverlayButton_" + props.asset.ID} 
					text={<span><span className="font-bold text-white group-hover:text-blue-400 transition-colors">{props.asset.name || 'Unnamed Asset'}</span>{isPendingIpo && <span className="block mt-1 text-[10px] font-bold uppercase tracking-wide text-amber-300">IPO · Zuteilung offen{props.asset.reserved_since ? ` seit ${formatDate(props.asset.reserved_since)}` : ''}</span>}</span>}
					minimal 
					fill 
					alignText={Alignment.LEFT} 
					onClick={(event) => {
						event.stopPropagation();
					openAssetOverlay();
				}} />
				<TradeRepublicOrderList orders={props.openOrders} fetchedAt={props.ordersFetchedAt} />
			</TableCell>

			{/* Last successful AI analysis */}
      <TableCell className="p-3 text-center" dataTestID={'AIRecommendation_' + props.asset.ID}>
        <AssetAnalysisIndicator assetId={props.asset.ID} />
      </TableCell>

      {/* Shares */}
			<TableCell className="p-3 text-right">
				<div data-testid={"current-shares-" + props.asset.ID} className={`font-semibold ${assetsSelector.get_current_shares_textColor(props.asset) === 'inherit' ? 'text-white' : assetsSelector.get_current_shares_textColor(props.asset)}`}>{isPendingIpo ? 'Zuteilung offen' : isRealEstate ? `${(props.asset.property_ownership_share ?? 100).toLocaleString('de-DE')} %` : shareFormatter.format(props.asset.current_shares || 0)}</div>
			</TableCell>

			{/* Avg Price Paid */}
			<TableCell className="p-3 text-right">
				<div className="text-sm font-medium text-white">
					{isPendingIpo ? '–' : isRealEstate
						? props.asset.property_purchase_price == null ? '–' : euroFormatter.format(props.asset.property_purchase_price)
						: euroFormatter.format(props.asset.avg_price_paid || 0)}
				</div>
			</TableCell>

			{/* Current Price */}
			<TableCell className="p-3 text-right">
				<div data-testid={"current-price-" + props.asset.ID} className={`text-sm font-medium uppercase ${currentPriceColor}`}>
					{isPendingIpo ? 'Noch kein Kurs' : isRealEstate
						? <span className="inline-flex items-center justify-end gap-1">
							{euroFormatter.format(props.asset.property_market_value || 0)}
							{props.showPropertyValuationButton && <Button
								small
								minimal
								icon="refresh"
								loading={isRefreshingPropertyValue}
								aria-label={`Immobilienwert für ${props.asset.name} neu berechnen`}
								title="Grobe Schätzung mit dem bundesweiten BIS-Häuserpreisindex"
								onClick={refreshPropertyValue}
								onKeyDown={event => event.stopPropagation()}
							/>}
						</span>
						: props.asset.quote?.valuationCurrency === 'unknown' ? 'Nicht bewertet' : euroFormatter.format(props.asset.price || 0)}
				</div>
				{props.showPropertyValuationButton && props.asset.property_valuation_period && <div
					className="mt-1 text-[10px] text-gray-500"
					title={props.asset.property_valuation_source || germanHousePriceIndexSource}
				>
					Index-Schätzung · {formatHousePriceIndexPeriod(props.asset.property_valuation_period)}
				</div>}
				{props.showPropertyValuationButton && propertyValueError && <div role="alert" className="mt-1 text-xs text-amber-300">{propertyValueError}</div>}
				{props.asset.quote?.error && <div className="text-xs text-amber-300">{props.asset.quote.error}</div>}
			</TableCell>

			{/* Current Invest */}
			<TableCell className="p-3 text-right">
				<div data-testid={"current-invest-" + props.asset.ID} className={`font-semibold ${assetsSelector.get_current_invest_textColor(props.asset) === 'inherit' ? 'text-blue-300' : assetsSelector.get_current_invest_textColor(props.asset)}`}>{isRealEstate ? euroFormatter.format(props.asset.property_mortgage_balance || 0) : euroFormatter.format(current_invest)}</div>
				{isPendingIpo && <div className="text-[10px] uppercase text-amber-300">Cash reserviert</div>}
			</TableCell>

			{/* Value */}
			<TableCell className="p-3 text-right">
				<div data-testid={"current-value-" + props.asset.ID} className={`font-bold ${assetsSelector.get_current_value_textColor(props.asset) === 'inherit' ? 'text-white' : assetsSelector.get_current_value_textColor(props.asset)}`}>{isPendingIpo ? euroFormatter.format(assetsSelector.get_current_value(props.asset) || 0) : !isRealEstate && props.asset.quote?.valuationCurrency === 'unknown' ? 'Nicht bewertet' : euroFormatter.format(assetsSelector.get_current_value(props.asset) || 0)}</div>
				{isPendingIpo && <div className="text-[10px] uppercase text-amber-300">Reservierter Anspruch</div>}
				{!isRealEstate && (props.asset.current_shares || 0) !== 0 && props.asset.quote?.valuationCurrency !== 'unknown' && (
					<div data-testid={"profit-loss-" + props.asset.ID} className={`mt-1 inline-flex rounded border px-2 py-0.5 text-s font-bold ${current_profit_loss >= 0 ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30' : 'bg-red-500/15 text-red-400 border-red-500/30'}`}>
						{current_profit_loss >= 0 ? '+' : ''}{euroFormatter.format(current_profit_loss || 0)} / {current_profit_loss_percentage >= 0 ? '+' : ''}{(current_profit_loss_percentage || 0).toFixed(2)}%
					</div>
				)}
			</TableCell>

			{/* Yield / Div */}
			<TableCell className="p-3 text-center">
				<div className="text-xs font-bold text-indigo-400">{isRealEstate ? euroFormatter.format(props.asset.property_monthly_rent || 0) : dividendYieldFormatted}</div>
				{!isRealEstate && <div className="text-[10px] text-indigo-300/50 uppercase">Ext. Yield</div>}
			</TableCell>

			{/* Dates */}
			<TableCell className="p-3 text-right">
				{isRealEstate ? <>
					<div className="text-xs font-medium text-white">{propertyPurchaseDateFormatted}</div>
					<div className="text-xs font-medium text-gray-400">{props.asset.property_location || '–'}</div>
				</> : <>
					<div id={`AssetListItem_${props.i}_exDividendDate`} className="text-xs font-medium text-white">{exDividendDateFormatted}</div>
					<div className="text-[10px] text-gray-500 uppercase">Ex Date</div>
					<div id={`AssetListItem_${props.i}_payDividendDate`} className="text-xs font-medium text-white">{payDividendDateFormatted}</div>
					<div className="text-[10px] text-gray-500 uppercase">Pay Date</div>
				</>}
			</TableCell>

			{/* Total Earned */}
			<TableCell className="p-3 text-right">
				<div className={`font-bold ${(isRealEstate ? props.asset.property_monthly_costs || 0 : props.asset.dividends_earned || 0) === 0 ? 'text-slate-500' : 'text-emerald-400'}`}>{euroFormatter.format(isRealEstate ? props.asset.property_monthly_costs || 0 : props.asset.dividends_earned || 0)}</div>
			</TableCell>

			{/* Realized Gain / Loss including dividends */}
			{!props.hideRealizedGainLoss && <TableCell className="p-3 text-right">
				<div data-testid={"gain-loss-" + props.asset.ID} className={`font-bold ${realized_gain_loss > 0 ? 'text-emerald-400' : realized_gain_loss < 0 ? 'text-red-400' : 'text-slate-500'}`}>
					{isRealEstate ? '–' : `${realized_gain_loss > 0 ? '+' : ''}${euroFormatter.format(realized_gain_loss)}`}
				</div>
			</TableCell>}
    </tr>
		{showTransactions && (
			<tr data-testid={"asset-transactions-" + props.asset.ID} className="bg-slate-950/50 border-b border-blue-500/20">
				<td colSpan={props.hideRealizedGainLoss ? 12 : 13} className="px-10 py-4">
					{assetTransactions.length === 0 ? (
						<div className="text-sm text-gray-500 italic">No transactions for this asset.</div>
					) : (
						<table className="w-full text-sm">
							<thead>
								<tr className="text-[10px] uppercase tracking-wider text-gray-500">
									<th className="pb-2 text-left">Date</th>
									<th className="pb-2 text-left">Type</th>
									<th className="pb-2 text-right">Shares</th>
									<th className="pb-2 text-right">Cumulated Shares</th>
									<th className="pb-2 text-right">Price</th>
									<th className="pb-2 text-right">Fee</th>
									<th className="pb-2 text-right">Tax</th>
									<th className="pb-2 text-right">Outcome</th>
								</tr>
							</thead>
							<tbody>
								{assetTransactions.map(transaction => (
									<tr key={transaction.ID} className="border-t border-white/5 text-gray-300">
										<td className="py-2 text-left font-mono">{formatDate(transaction.date)}</td>
										<td className={transaction.type === 'Buy' ? 'py-2 text-left text-emerald-400' : 'py-2 text-left text-red-400'}>{transaction.type}</td>
										<td className="py-2 text-right font-mono">{shareFormatter.format(transaction.amount || 0)}</td>
										<td className="py-2 text-right font-mono text-blue-300">{shareFormatter.format(transaction.shares_cumulated || 0)}</td>
										<td className="py-2 text-right font-mono">{euroFormatter.format(transaction.price_per_share || 0)}</td>
										<td className="py-2 text-right font-mono">{euroFormatter.format(transaction.fee || 0)}</td>
										<td className="py-2 text-right font-mono">{euroFormatter.format(transaction.solidarity_surcharge || 0)}</td>
										<td className={`py-2 text-right font-mono font-bold ${(transaction.in_out || 0) >= 0 ? 'text-emerald-400' : 'text-red-400'}`}>{euroFormatter.format(transaction.in_out || 0)}</td>
									</tr>
								))}
							</tbody>
						</table>
					)}
				</td>
			</tr>
		)}
		</Fragment>
  );

	function formatDate(date: string) {
		const parsedDate = new Date(`${date}T00:00:00`);
		return isNaN(parsedDate.getTime()) ? date : parsedDate.toLocaleDateString('de-DE');
	}

	function openAssetOverlay() {
		dispatch(appStateReducer.setAssetOverlayType(appStateReducer.AssetOverlayType.EDIT))
		dispatch(assetCreationReducer.setID(props.asset.ID))
		dispatch(assetCreationReducer.setNameInput(props.asset.name || ''))
		dispatch(assetCreationReducer.setSymbolInput(props.asset.symbol || ''))
		dispatch(assetCreationReducer.setISINInput(props.asset.isin || ''))
		dispatch(assetCreationReducer.setKGVInput(props.asset.kgv || ''))
		dispatch(assetCreationReducer.setTypeInput(props.asset.type || 'Stock'))
		dispatch(assetCreationReducer.setPropertyLocationInput(props.asset.property_location || ''))
		dispatch(assetCreationReducer.setPropertyMarketValueInput(props.asset.property_market_value == null ? '' : String(props.asset.property_market_value)))
		dispatch(assetCreationReducer.setPropertyOwnershipShareInput(String(props.asset.property_ownership_share ?? 100)))
		dispatch(assetCreationReducer.setPropertyMortgageBalanceInput(String(props.asset.property_mortgage_balance || 0)))
		dispatch(assetCreationReducer.setPropertyPurchaseDateInput(props.asset.property_purchase_date || ''))
		dispatch(assetCreationReducer.setPropertyPurchasePriceInput(props.asset.property_purchase_price == null ? '' : String(props.asset.property_purchase_price)))
		dispatch(assetCreationReducer.setPropertyMonthlyRentInput(String(props.asset.property_monthly_rent || 0)))
		dispatch(assetCreationReducer.setPropertyMonthlyCostsInput(String(props.asset.property_monthly_costs || 0)))
		dispatch(appStateReducer.setShowAssetOverlay(true))
	}

	function toggleIsWatched(asset: Asset) {
		dispatch(assetReducer.setIsWatched({asset, is_watched: !asset.is_watched}))
	}

	function refreshPropertyValue(event: MouseEvent<HTMLButtonElement>) {
		event.stopPropagation();
		setIsRefreshingPropertyValue(true);
		setPropertyValueError('');
		void dispatch(assetReducer.refreshPropertyMarketValue({ assetID: props.asset.ID }))
			.unwrap()
			.catch(error => {
				const message = error && typeof error === 'object' && 'message' in error
					? String(error.message)
					: String(error);
				setPropertyValueError(message);
			})
			.finally(() => setIsRefreshingPropertyValue(false));
	}
}
