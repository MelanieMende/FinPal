import { useAppSelector, useAppDispatch } from './../hooks'
import * as appStateReducer from "./../store/appState/appState.reducer";
import * as assetsReducer from '../store/assets/assets.reducer';
import * as assetCreationReducer from '../store/assetCreation/assetCreation.reducer';
import * as transactionsReducer from '../store/transactions/transactions.reducer';
import * as transactionCreationReducer from '../store/transactionCreation/transactionCreation.reducer';
import * as dividendsReducer from '../store/dividends/dividends.reducer';
import * as dividendCreationReducer from '../store/dividendCreation/dividendCreation.reducer';
import * as cashReducer from '../store/cash/cash.reducer';
import * as cashTransactionCreationReducer from '../store/cashTransactionCreation/cashTransactionCreation.reducer';

import TopNavBar from './components/TopNavBar/TopNavBar';
import TransactionsRoute from './routes/TransactionsRoute/TransactionsRoute';
import DividendsRoute from './routes/DividendsRoute/DividendsRoute';
import AssetsRoute from './routes/AssetsRoute/AssetsRoute';
import DatabaseRoute from './routes/DatabaseRoute/DatabaseRoute';
import DashboardRoute from './routes/DashboardRoute/DashboardRoute';
import AnalysisRoute from './routes/AnalysisRoute/AnalysisRoute';
import ImportRoute from './routes/ImportRoute/ImportRoute';

import assets_sql from '../../sql/assets_sql'
import transactions_sql from '../../sql/transactions_sql'
import dividends_sql from '../../sql/dividends_sql'
import assets_v_sql from '../../sql/assets_v_sql'
import transactions_v_sql from '../../sql/transactions_v_sql'
import appState_sql from '../../sql/appState_sql';
import cash_sql, { migrateCashCreditSql, migrateCashInterestSql, migrateCashTaxRefundSql } from '../../sql/cash_sql';
import { bondDetailsSql } from '../utils/bondHoldings';
import { useEffect } from 'react';
import { useStore } from 'react-redux';
import type { RootState } from '../store';
import CashRoute from './routes/CashRoute/CashRoute';
import RealEstateRoute from './routes/RealEstateRoute/RealEstateRoute';
import MarketPriceRefresh from '../components/MarketPriceRefresh/MarketPriceRefresh';
import type { ResearchAsset } from '../utils/portfolioAnalysis';

async function checkStartupPrimaryDocuments(assets: ResearchAsset[]) {
	if (!window.API.getPortfolioPrimaryDocumentStatus || !window.API.checkPortfolioPrimaryDocumentFreshness) return;
	for (let offset = 0; offset < assets.length; offset += 100) {
		const batch = assets.slice(offset, offset + 100);
		const statuses = await window.API.getPortfolioPrimaryDocumentStatus(batch);
		for (const asset of batch) {
			const status = statuses.find(item => item.assetId === asset.id);
			if (!status?.sources.length || !status.freshnessSupported || !status.freshnessDue) continue;
			try { await window.API.checkPortfolioPrimaryDocumentFreshness(asset); }
			catch (error) { console.error('Primärberichte beim Start konnten nicht geprüft werden:', asset.name, error); }
		}
	}
}

export default function RootRoute() {

	const dispatch = useAppDispatch();
	const store = useStore<RootState>();

	const fetchConfig = async () => {
		const result = await window.API.getConfig();
		if (result) {
			console.log("config loaded: ", result);
			console.log("dataPath: " + result.dataPath);
			console.log("filePath: " + result.filePath);

			setTheme(result.theme, dispatch); 
			setTransactionsAssetFilter(result.transactions_AssetFilter, dispatch);

			if (result.database && result.database !== "" && window.API.dbFileExists()) {
				setDatabase(result.database, dispatch);

				const initDatabase = async () => {
					await sendToDB(appState_sql);
					await setupAssets();
					await setupTransactions();
					await setupDividends();
					await setupDividendsView();
					await setupAssetsView();
					await setupCash();
					
					await dispatch(assetsReducer.loadAssets());
					const researchAssets = store.getState().assets.filter(asset => asset.type !== 'RealEstate').map(asset => ({ id: asset.ID, name: asset.name || '',
						isin: asset.isin || '', symbol: asset.symbol || '', type: asset.type || 'Stock' }));
					if (window.API.refreshStartupResearch && researchAssets.length) {
						void window.API.refreshStartupResearch(researchAssets).catch(error => console.error('Online-Recherche beim Start fehlgeschlagen:', error));
					}
					if (researchAssets.length) {
						void checkStartupPrimaryDocuments(researchAssets).catch(error => console.error('Primärberichtstatus beim Start konnte nicht geladen werden:', error));
					}
					await dispatch(transactionsReducer.loadTransactions());
					await dispatch(cashReducer.loadCash());
				};

				initDatabase();

				if (result.selectedTab && result.selectedTab !== "databaseTab") {
					setSelectedTab(result.selectedTab, dispatch);
				} else {
					setSelectedTab("dashboardTab", dispatch);
				}
			} else {
				console.log("database: not set");
				setSelectedTab("databaseTab", dispatch);
			}
		}
	};

	useEffect(() => {
		fetchConfig();
	}, []);
	
	return (
		<div id="RootRoute" className="h-screen flex flex-col overflow-hidden">
			<MarketPriceRefresh />
 			<TopNavBar />
			<div id="Title" className={`flex items-center p-2 bg-linear-to-l from-indigo-500 from-10% via-sky-500 via-30% to-emerald-500 to-90%`}></div>
			<Content />
		</div>
	);

	async function setupAssets() {
		await sendToDB(assets_sql)
		const columns = await sendToDB('PRAGMA table_info(assets)')
		if (!Array.isArray(columns)) throw new Error(`Asset-Schema konnte nicht geladen werden: ${String(columns)}`)
		const propertyColumns: [string, string][] = [
			['property_location', 'TEXT'],
			['property_market_value', 'REAL'],
			['property_ownership_share', 'REAL DEFAULT 100'],
			['property_mortgage_balance', 'REAL DEFAULT 0'],
			['property_purchase_date', 'TEXT'],
			['property_purchase_price', 'REAL'],
			['property_monthly_rent', 'REAL DEFAULT 0'],
			['property_monthly_costs', 'REAL DEFAULT 0'],
			['property_valuation_period', 'TEXT'],
			['property_valuation_source', 'TEXT'],
		]
		for (const [name, type] of propertyColumns) {
			if (!columns.some((column: { name: string }) => column.name === name)) {
				const result = await window.API.sendToDB(`ALTER TABLE assets ADD COLUMN ${name} ${type}`)
				if (typeof result === 'string' && result.includes('SQLITE_ERROR')) throw new Error(result)
			}
		}
		let sql  = 'SELECT MAX(ID) as ID FROM assets'
		var result = await sendToDB(sql)
		var newID = 0
		if(result[0]) {
			newID = result[0].ID + 1
		}
		dispatch(assetCreationReducer.setID(newID))
	}

	async function setupTransactions() {
		await sendToDB(transactions_sql)
		const columns = await sendToDB('PRAGMA table_info(transactions)');
		if (Array.isArray(columns) && !columns.some((column: { name: string }) => column.name === 'depot')) {
			const migration = await sendToDB('ALTER TABLE transactions ADD COLUMN depot TEXT');
			if (typeof migration === 'string') throw new Error(migration);
			// All existing transactions belong to Trade Republic according to the user.
			await sendToDB("UPDATE transactions SET depot = 'Trade Republic' WHERE depot IS NULL");
		}
		let sql  = 'SELECT MAX(ID) as ID FROM transactions'
		var result = await sendToDB(sql)
		var newID = 0
		if(result && result[0]) {
			newID = result[0].ID + 1
		}
		console.log('New ID (transactions): ' + newID)
		dispatch(transactionCreationReducer.setNewID(newID))
		await sendToDB('DROP VIEW IF EXISTS transactions_v')
		result = await sendToDB(transactions_v_sql)
	}

	async function setupDividends() {
		await sendToDB(dividends_sql)
		let sql  = 'SELECT MAX(ID) as ID FROM dividends'
		var result = await sendToDB(sql)
		var newID = 0
		if(result && result[0]) {
			newID = result[0].ID + 1
		}
		console.log('New ID (dividends): ' + newID)
		dispatch(dividendCreationReducer.setNewID(newID))
		await dispatch(dividendsReducer.loadDividends())
	}

	async function setupDividendsView() {
		await sendToDB(dividends_sql)
		let sql  = `CREATE VIEW IF NOT EXISTS dividends_v AS 
									SELECT 
										d.*, 
										a.name as asset_name 
									FROM dividends d
									LEFT JOIN assets a ON d.asset_ID = a.ID;`
		var result = await sendToDB(sql)
		console.log('result - dividends_v: ', result)
	}

	async function setupAssetsView() {
		await window.API.sendToDB(bondDetailsSql);
		const columns = await window.API.sendToDB('PRAGMA table_info(assets)');
		if (Array.isArray(columns)) {
			if (!columns.some((column: { name: string }) => column.name === 'type')) {
				await window.API.sendToDB("ALTER TABLE assets ADD COLUMN type TEXT DEFAULT 'Stock'");
			}
			if (!columns.some((column: { name: string }) => column.name === 'reserved_amount')) {
				await window.API.sendToDB('ALTER TABLE assets ADD COLUMN reserved_amount REAL DEFAULT 0');
			}
			if (!columns.some((column: { name: string }) => column.name === 'reserved_since')) {
				await window.API.sendToDB('ALTER TABLE assets ADD COLUMN reserved_since TEXT');
			}
		}

		// Recreate view to include the new column
		// We drop it first to ensure the new schema is applied
		await window.API.sendToDB("DROP VIEW IF EXISTS assets_v");
		let result = await window.API.sendToDB(assets_v_sql);
		console.log('result - assets_v: ', result);
	}

	async function setupCash() {
		await sendToDB(cash_sql)
		await sendToDB(migrateCashInterestSql)
		await sendToDB(migrateCashCreditSql)
		await sendToDB(migrateCashTaxRefundSql)
		let sql  = 'SELECT MAX(ID) as ID FROM cash'
		var result = await sendToDB(sql)
		var newID = 0
		if(result && result[0]) {
			newID = result[0].ID + 1
		}
		console.log('New ID (cash): ' + newID)
		dispatch(cashTransactionCreationReducer.setNewID(newID))
	}
}

export async function sendToDB(sql:string) {
	var result:any = await window.API.sendToDB(sql)
	if(result && !Array.isArray(result) && result.includes('SQLITE_ERROR')) {
		console.error(result)
	}
	else {
		console.log('result', result)
		return result
	}
}

export function setTheme(theme:string, dispatch:any) {
	if (theme) {
		console.log("theme: " + theme);
		dispatch(appStateReducer.setTheme(theme))
	}
	else {
		console.log("theme: not set");
	}
}

export function setSelectedTab(selectedTab:string, dispatch:any) {
	if (selectedTab) {
		console.log("selectedTab: " + selectedTab);
		dispatch(appStateReducer.changeSelectedTab(selectedTab))
	}
}

export function setDatabase(database:string, dispatch:any) {
	if (database) {
		console.log("database: " + database);
		dispatch(appStateReducer.setDatabase(database))
	}
}

export function setTransactionsAssetFilter(assetIDs:number[], dispatch:any) {
	const normalizedAssetIDs = Array.isArray(assetIDs)
		? assetIDs.map(Number).filter(Number.isFinite)
		: [];
	dispatch(appStateReducer.setTransactionsAssetFilter(normalizedAssetIDs))
}

export function Content() {
	const selectedTab = useAppSelector(state => state.appState.selectedTab)
	const theme = useAppSelector(state => state.appState.theme)

	let mainContent = <div className="flex flex-col items-center justify-center h-full">
		<h1 className="text-2xl font-bold mb-4">Welcome to FinPal</h1>
		<p className="text-gray-300">Please select a tab to get started.</p>
	</div>

	if(selectedTab == 'dashboardTab')
		mainContent = <DashboardRoute/>
	else if(selectedTab == 'analysisTab')
		mainContent = <AnalysisRoute/>
	else if(selectedTab == 'transactionsTab')
		mainContent = <TransactionsRoute/>
	else if(selectedTab == 'dividendsTab')
		mainContent = <DividendsRoute/>
	else if(selectedTab == 'assetsTab')
		mainContent = <AssetsRoute/>
	else if(selectedTab == 'realEstateTab')
		mainContent = <RealEstateRoute/>
	else if(selectedTab == 'databaseTab')
		mainContent = <DatabaseRoute/>
	else if(selectedTab == 'cashTab')
		mainContent = <CashRoute/>
	else if(selectedTab == 'importTab')
		mainContent = <ImportRoute/>
	

	return(
		<div id="rootContent" className={"flex flex-col flex-1 min-h-0 w-full p-[15px] overflow-auto "  + theme}>
			{mainContent}
		</div>
	)
	
}
