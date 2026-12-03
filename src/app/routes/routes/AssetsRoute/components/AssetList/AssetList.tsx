import { useAppSelector } from './../../../../../hooks'

import AssetListItem from './components/AssetListItem';
import Table from '../../../../../components/Table/Table';
import TableCell from '../../../../../components/Table/TableCell/TableCell';
import * as assetsSelector from '../../../../../store/assets/assets.selectors';
import NewAssetButton from './components/NewAssetButton';
import AssetListSumRow from './components/AssetListSumRow';
import type { useTradeRepublicOpenOrders } from '../../../../../utils/useTradeRepublicOpenOrders';

export default function AnalysisRoute(props: { assets?: Asset[]; newAssetType?: Asset['type']; newAssetLabel?: string; variant?: 'realEstate'; openOrders?: ReturnType<typeof useTradeRepublicOpenOrders> }) {

	const storedAssets = useAppSelector(state => state.assets)
	const assets = props.assets ?? storedAssets
	const isRealEstateView = props.variant === 'realEstate'
	const incompleteValuation = assets.some(asset => asset.current_shares > 0 && asset.quote?.valuationCurrency === 'unknown')

	let sum_profit_lost = 0
	let sum_dividends = 0
	let sum_current_invest = 0
	let sum_current_value = 0
	let sum_gain_loss = 0
	let sum_property_purchase_price = 0
	let sum_property_market_value = 0
	let sum_property_monthly_rent = 0

	assets.forEach(asset => {
		const current_invest = isRealEstateView
			? asset.property_mortgage_balance || 0
			: asset.type === 'RealEstate' ? 0 : asset.current_invest || 0
		const dividends_earned = isRealEstateView
			? asset.property_monthly_costs || 0
			: asset.dividends_earned || 0
		const current_value = assetsSelector.get_current_value(asset)

		const current_profit_loss = assetsSelector.get_current_profit_loss(asset)
		sum_profit_lost += current_profit_loss
		sum_dividends += dividends_earned
		sum_current_invest += current_invest
		sum_current_value += current_value
		sum_gain_loss += assetsSelector.get_realized_gain_loss(asset)
		sum_property_purchase_price += asset.property_purchase_price || 0
		sum_property_market_value += asset.property_market_value || 0
		sum_property_monthly_rent += asset.property_monthly_rent || 0
	});
	
	const sum_profit_loss_percentage = sum_current_invest !== 0 ? -sum_profit_lost / sum_current_invest * 100 : 0

	const sorted_Assets = assetsSelector.selectAssetsSortedByProfitLoss(assets, 'desc')

	const euroFormatter = new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' });

	return (
    <Table className="w-full">
      <thead>
				<tr className="bg-white/5">
					<th className="p-3 text-left w-12" aria-label="Aktionen" />
					<th className="p-3 text-left w-12">ID</th>
					<th className="p-3 text-left min-w-[150px] text-[10px] uppercase font-bold text-gray-400 tracking-wider border-b border-white/10">Name</th>
          <th className="p-3 text-center w-14 text-[10px] uppercase font-bold text-gray-400 tracking-wider border-b border-white/10" title="Empfehlung aus der letzten KI-Analyse">KI</th>
					<th className="p-3 text-right text-[10px] uppercase font-bold text-gray-400 tracking-wider border-b border-white/10">{isRealEstateView ? 'Haushaltsanteil' : 'Shares'}</th>
					<th className="p-3 text-right text-[10px] uppercase font-bold text-gray-400 tracking-wider border-b border-white/10">{isRealEstateView ? 'Kaufpreis' : 'Avg Price Paid'}</th>
					<th className="p-3 text-right text-[10px] uppercase font-bold text-gray-400 tracking-wider border-b border-white/10">{isRealEstateView ? 'Immobilienwert' : 'Current Price'}</th>
					<th className="p-3 text-right text-[10px] uppercase font-bold text-gray-400 tracking-wider border-b border-white/10 text-nowrap">{isRealEstateView ? 'Restschuld' : 'Current Invest'}</th>
					<th className="p-3 text-right text-[10px] uppercase font-bold text-gray-400 tracking-wider border-b border-white/10">{isRealEstateView ? 'Eigenkapital' : 'Current Value'}</th>
					<th className="p-3 text-center text-[10px] uppercase font-bold text-gray-400 tracking-wider border-b border-white/10">{isRealEstateView ? 'Miete / Monat' : 'Yield / Div'}</th>
					<th className="p-3 text-right text-[10px] uppercase font-bold text-gray-400 tracking-wider border-b border-white/10 text-nowrap">{isRealEstateView ? 'Kaufdatum / Lage' : 'Ex / Pay Date'}</th>
					<th className="p-3 text-right text-[10px] uppercase font-bold text-gray-400 tracking-wider border-b border-white/10 text-nowrap">{isRealEstateView ? 'Laufende Kosten / Monat' : 'Dividends'}</th>
					{!isRealEstateView && <th className="p-3 text-right text-[10px] uppercase font-bold text-gray-400 tracking-wider border-b border-white/10 text-nowrap">Realized P/L + Div.</th>}
				</tr>
			</thead>
      <tbody>
				{/* Totals Row */}
				<AssetListSumRow>
					<TableCell className="p-3 text-center">*</TableCell>
					<TableCell className="p-3">Σ</TableCell>
					<TableCell className="p-3"><NewAssetButton type={props.newAssetType} text={props.newAssetLabel} /></TableCell>
          <TableCell className="p-3 text-center text-slate-500">—</TableCell>
					<TableCell className="p-3 text-right">—</TableCell>
					<TableCell className="p-3 text-right">{isRealEstateView ? euroFormatter.format(sum_property_purchase_price) : '—'}</TableCell>
					<TableCell className="p-3 text-right">{isRealEstateView ? euroFormatter.format(sum_property_market_value) : '—'}</TableCell>
					<TableCell className="p-3 text-right text-blue-300">{euroFormatter.format(sum_current_invest)}</TableCell>
					<TableCell dataTestID="CurrentValueSum" className="p-3 text-right">
						<div className="font-bold text-white">{euroFormatter.format(sum_current_value)}</div>
						{incompleteValuation ? <div className="text-xs text-amber-300">Teilsumme · Gewinn/Verlust unvollständig</div> : !isRealEstateView && <div id="TableCellSumProfitLoss" className={`mt-1 inline-flex rounded border px-2 py-0.5 text-s font-bold ${sum_profit_lost >= 0 ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30' : 'bg-red-500/15 text-red-400 border-red-500/30'}`}>
							{sum_profit_lost >= 0 ? '+' : ''}{euroFormatter.format(sum_profit_lost)} / {sum_profit_loss_percentage >= 0 ? '+' : ''}{sum_profit_loss_percentage.toFixed(2)}%
						</div>}
					</TableCell>
					<TableCell className="p-3 text-center">{isRealEstateView ? euroFormatter.format(sum_property_monthly_rent) : '—'}</TableCell>
					<TableCell className="p-3 text-right">—</TableCell>
					<TableCell className={`p-3 text-right ${sum_dividends === 0 ? 'text-slate-500' : 'text-emerald-400'}`}>{euroFormatter.format(sum_dividends)}</TableCell>
					{!isRealEstateView && <TableCell dataTestID="GainLossSum" className={`p-3 text-right font-bold ${sum_gain_loss > 0 ? 'text-emerald-400' : sum_gain_loss < 0 ? 'text-red-400' : 'text-slate-500'}`}>
						{sum_gain_loss > 0 ? '+' : ''}{euroFormatter.format(sum_gain_loss)}
					</TableCell>}
				</AssetListSumRow>
				{sorted_Assets.map((asset, index) => <AssetListItem
					key={asset.ID}
					i={index + 1}
					asset={asset}
					openOrders={props.openOrders?.byAsset.get(asset.ID)}
					ordersFetchedAt={props.openOrders?.fetchedAt}
					hideRealizedGainLoss={isRealEstateView}
					showPropertyValuationButton={isRealEstateView}
				/>)}
      </tbody>
    </Table>
	);

}

