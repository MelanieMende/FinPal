import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import fs from 'fs';
import started from 'electron-squirrel-startup';
import installExtension, { REDUX_DEVTOOLS, REACT_DEVELOPER_TOOLS } from 'electron-devtools-installer';
import { TradeRepublicTradingService, tradingProcessTransport } from './app/utils/tradeRepublicTradingService';
import type { TradeDraft } from './app/utils/tradeRepublicTrading';
import { TradeRepublicSync } from './app/utils/tradeRepublicSync';
import { ChatGptAuth } from './app/utils/chatGptAuth';
import { PortfolioAnalysisService } from './app/utils/portfolioAnalysisService';
import type { PortfolioAnalysisRequest } from './app/utils/portfolioAnalysis';
import { DivvyDiaryService } from './app/utils/divvyDiaryService';
import { fetchEuroExchangeRates } from './app/utils/euroExchangeRates';
import YahooFinance from 'yahoo-finance2';
import { createYahooMarketForecastProvider } from './app/utils/marketForecastProvider';
import { createYahooMarketHistoryResearch } from './app/utils/researchMarketHistory';
import { createYahooFundProfileResearch } from './app/utils/researchFundProfile';
import { createCandidateMarketQuoteProvider } from './app/utils/candidateMarketQuote';
import { createDeterministicOnlineResearchProvider } from './app/utils/deterministicOnlineResearch';
import { readOnlineSourceVersion } from './app/utils/onlineSourceVersion';
import { fetchGermanHousePriceIndex } from './app/utils/germanHousePriceIndex';
import { guardConsoleOutput } from './app/utils/consoleOutput';

guardConsoleOutput([process.stdout, process.stderr]);

// Handle creating/removing shortcuts on Windows when installing/uninstalling.
if (started) {
  app.quit();
}

declare const MAIN_WINDOW_VITE_DEV_SERVER_URL: string;
declare const MAIN_WINDOW_VITE_NAME: string;

// Keep a reference for dev mode
let dev = false
if (!app.isPackaged) {
  dev = true
  console.log("Executing in DEV mode!\n");
}
else {
  console.log("Executed in PROD mode!\n");
}

const dataPath = app.getPath('userData');
const filePath = path.join(dataPath, 'config.json');
const divvyDiary = new DivvyDiaryService(dataPath);
const tradeRepublicSync = new TradeRepublicSync(dataPath);
const trading = new TradeRepublicTradingService(dataPath, async () => tradingProcessTransport(await tradeRepublicSync.createTradingProcess()));
let mainRendererId: number | undefined;
let mainRendererURL: string | undefined;
const chatGptAuth = new ChatGptAuth(dataPath);
const yahooFinance = new YahooFinance({ suppressNotices: ['yahooSurvey'] });
const portfolioAnalysis = new PortfolioAnalysisService(dataPath, fetch, chatGptAuth,
  createYahooMarketForecastProvider(yahooFinance, { cacheFile: path.join(dataPath, 'portfolio-market-forecast-cache.json') }),
  createCandidateMarketQuoteProvider({ cacheFile: path.join(dataPath, 'portfolio-candidate-quote-cache.json') }),
  createDeterministicOnlineResearchProvider(yahooFinance, {
    cacheFile: path.join(dataPath, 'portfolio-online-research-cache.json'), readSourceVersion: readOnlineSourceVersion,
  }),
  async isin => {
    const process = await tradeRepublicSync.createTradingProcess(true);
    const transport = tradingProcessTransport(process);
    try { return await transport.request('readInstrument', { isin }); }
    finally { transport.close(); }
  }, createYahooMarketHistoryResearch(yahooFinance), createYahooFundProfileResearch(yahooFinance));

let appState: {
  dataPath: string;
  filePath: string;
  selectedTab: string;
  theme: string;
  database: string;
  transactions_AssetFilter: number[];
} = {
  dataPath: dataPath,
  filePath: filePath,
  selectedTab: "",
  theme: "",
  database: "",
  transactions_AssetFilter: []
}

if(fs.existsSync(filePath)) {

  let result = fs.readFileSync( filePath, { encoding: 'utf8', flag: 'r' } )

  if(result) {
    try {
      console.log("Parsing file " + filePath + " ...\n")
      appState = JSON.parse(result)
      appState.dataPath = dataPath
      appState.filePath = filePath
      console.log(appState)
      console.log("\n")
    } catch (e) {
      console.log("JSON.parse of " + filePath + " failed.")
    }
  }
  else {
    console.log('Config file ' + filePath + ' is empty.')
  }
}
else {
  console.log('Config file ' + filePath + ' does not exist.')
}

const createWindow = async () => {
  // Create the browser window.
  const mainWindow = new BrowserWindow({
    width: 1600,
    height: 900,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  mainWindow.on('close', () => console.log('[startup] Hauptfenster wird geschlossen.'));
  mainWindow.on('closed', () => console.log('[startup] Hauptfenster wurde geschlossen.'));
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    console.error(`[startup] Renderer beendet: ${details.reason}, Exit-Code ${details.exitCode}.`);
  });
  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, _url, isMainFrame) => {
    if (isMainFrame) console.error(`[startup] Hauptfenster konnte nicht geladen werden: ${errorCode} ${errorDescription}.`);
  });

  mainRendererId = mainWindow.webContents.id;
  const tradingRendererId = mainWindow.webContents.id;
  mainWindow.webContents.once('destroyed', () => trading.disconnect(tradingRendererId));
  // and load the index.html of the app.
  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    mainRendererURL = new URL(MAIN_WINDOW_VITE_DEV_SERVER_URL).href;
    mainWindow.loadURL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
  } else {
    mainWindow.loadFile(
      path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`),
    );
  }

  // Don't show until we are ready and loaded
  mainWindow.once('ready-to-show', () => {

    mainWindow.show()
    // DevTools are optional: opening them during startup can crash Electron.
    if (dev && process.env.FINPAL_DEVTOOLS === '1') {
      mainWindow.webContents.on('did-frame-finish-load', () => {
        mainWindow.webContents.openDevTools();
        mainWindow.webContents.once('devtools-opened', () => {
          mainWindow.focus();
        });
      });
    }
  })
    
  ipcMain.handle('dialog:openDirectory', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile'],
      filters: [{ name: 'SQLite Database', extensions: ['sqlite', 'db'] }]
    })
    if (canceled) {
      return
    } else {
      return filePaths[0]
    }
  })

  ipcMain.handle('dialog:openFiles', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'PDF Documents', extensions: ['pdf'] }]
    })
    if (canceled) {
      return []
    } else {
      return filePaths
    }
  })

  const { PDFParse } = require('pdf-parse');

  ipcMain.handle('pdf:parse', async (event, filePath: string) => {
    try {
      const dataBuffer = fs.readFileSync(filePath);
      const parser = new PDFParse({ data: dataBuffer });
      const result = await parser.getText();
      return result.text;
    } catch (error) {
      console.error('PDF parsing error:', error);
      throw error;
    }
  })
};

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
app.whenReady().then(async () => {
  console.log("Installing devtools extensions...\n");
  await installExtension([REDUX_DEVTOOLS, REACT_DEVELOPER_TOOLS])
    .then(([redux, react]) => {
      console.log(`Added Extension: ${redux.name}, ${react.name}`)
    })
    .catch((err) => console.log('An error occurred: ', err));
}).then(createWindow).catch(console.log);

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// explicitly with Cmd + Q.
app.on('window-all-closed', () => {
  console.log('[startup] Alle Fenster geschlossen.');
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', () => console.log('[startup] Anwendung wird beendet.'));

app.on('activate', () => {
  // On OS X it's common to re-create a window in the app when the
  // dock icon is clicked and there are no other windows open.
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

// In this file you can include the rest of your app's specific main process
// code. You can also put them in separate files and import them here.
ipcMain.on('check-if-db-file-exists', (event, arg) => {
  if(fs.existsSync(appState.database)) {
    event.reply('check-if-db-file-exists', true);
  }
  else {
    event.reply('check-if-db-file-exists', false);
  }

});

ipcMain.handle('get-config', async (event) => {
  console.log('get-config called in main process with filePath:', filePath);
  return appState
})

function tradingOwner(event: Electron.IpcMainInvokeEvent): number {
  if (event.sender.id !== mainRendererId || event.senderFrame !== event.sender.mainFrame) throw new Error('Handelszugriff nur aus dem FinPal-Hauptfenster.');
  const caller = new URL(event.senderFrame.url);
  const expected = new URL(mainRendererURL!);
  caller.hash = ''; caller.search = ''; expected.hash = ''; expected.search = '';
  if (caller.href !== expected.href) throw new Error('Handelszugriff nur aus der lokalen FinPal-Oberfläche.');
  return event.sender.id;
}
ipcMain.handle('trade-republic:trading-status', event => trading.status(tradingOwner(event)));
ipcMain.handle('trade-republic:trading-connect', (event, code?: string) => trading.connect(tradingOwner(event), code));
ipcMain.handle('trade-republic:trading-disconnect', (event, forgetSession?: boolean) => { trading.disconnect(tradingOwner(event)); if (forgetSession === true) tradeRepublicSync.clearTradingSession(); return true; });
ipcMain.handle('trade-republic:trading-preview', (event, draft: TradeDraft) => trading.preview(tradingOwner(event), draft));
ipcMain.handle('trade-republic:trading-submit', (event, id: string, confirmed: boolean) => trading.submit(tradingOwner(event), id, confirmed));
ipcMain.handle('trade-republic:trading-orders', (event, accountNumber: string) => trading.orders(tradingOwner(event), accountNumber));
app.on('before-quit', () => { if (mainRendererId !== undefined) trading.disconnect(mainRendererId); });

ipcMain.handle('trade-republic:status', async () => {
  const status = {
    runnerAvailable: await tradeRepublicSync.isRunnerAvailable(),
    hasSavedCredentials: tradeRepublicSync.hasSavedCredentials(),
    lastSyncAt: tradeRepublicSync.getLastSyncAt(),
  };
  try {
    return { ...status, storedBitcoinContractDocuments: tradeRepublicSync.getStoredBitcoinContractCount() };
  } catch (error) {
    return { ...status, contractDocumentsError: error instanceof Error ? error.message : 'Lokaler Dokumentbestand ist nicht lesbar.' };
  }
});

ipcMain.handle('trade-republic:sync', async (_event, args: {
  phone?: string; pin?: string; remember?: boolean;
}) => {
  const credentials = args.phone && args.pin ? { phone: args.phone, pin: args.pin } : null;
  return tradeRepublicSync.sync(credentials, !!args.remember);
});

ipcMain.handle('trade-republic:forget-contract-documents', () => {
  tradeRepublicSync.forgetBitcoinContractDocuments();
  return true;
});
ipcMain.handle('trade-republic:quotes', async () => tradeRepublicSync.getCachedQuotes());
ipcMain.handle('trade-republic:open-orders', () => tradeRepublicSync.getOpenOrdersState());
let euroRatesPromise: ReturnType<typeof fetchEuroExchangeRates> | undefined;
let euroRatesRequestedAt = 0;
ipcMain.handle('market:eur-exchange-rates', async () => {
  if (!euroRatesPromise || Date.now() - euroRatesRequestedAt > 60 * 60 * 1000) {
    euroRatesRequestedAt = Date.now();
    euroRatesPromise = fetchEuroExchangeRates().catch(error => {
      euroRatesPromise = undefined;
      throw error;
    });
  }
  return euroRatesPromise;
});

ipcMain.handle('trade-republic:forget', async event => {
  trading.disconnect(tradingOwner(event));
  tradeRepublicSync.forgetCredentials();
  return true;
});

ipcMain.handle('portfolio-ai:status', () => ({ ...portfolioAnalysis.status(), chatGpt: chatGptAuth.status() }));
ipcMain.handle('portfolio-ai:research-status', (_event, assets: import('./app/utils/portfolioAnalysis').ResearchAsset[]) => portfolioAnalysis.getResearchStatus(assets));
ipcMain.handle('portfolio-ai:startup-research', (_event, assets: import('./app/utils/portfolioAnalysis').ResearchAsset[]) => portfolioAnalysis.refreshStartupResearch(assets));
ipcMain.handle('portfolio-ai:save-key', (_event, key: string) => { portfolioAnalysis.saveKey(key); return true; });
ipcMain.handle('portfolio-ai:forget-key', () => { portfolioAnalysis.forgetKey(); return true; });
ipcMain.handle('portfolio-ai:save-filings-key', (_event, key: string) => { portfolioAnalysis.saveFilingsKey(key); return true; });
ipcMain.handle('portfolio-ai:forget-filings-key', () => { portfolioAnalysis.forgetFilingsKey(); return true; });
ipcMain.handle('portfolio-ai:inspect-filings', (_event, isin: string) => portfolioAnalysis.inspectFilings(isin));
ipcMain.handle('portfolio-ai:chatgpt-sign-in', (_event, clientId?: string) => chatGptAuth.signIn(clientId));
ipcMain.handle('portfolio-ai:chatgpt-cancel', () => { chatGptAuth.cancelSignIn(); return true; });
ipcMain.handle('portfolio-ai:chatgpt-sign-out', () => chatGptAuth.signOut());
ipcMain.handle('portfolio-ai:chatgpt-models', () => chatGptAuth.models());
ipcMain.handle('portfolio-ai:last-result', () => portfolioAnalysis.getLastResult());
ipcMain.handle('portfolio-ai:primary-document-status', (_event, assets: import('./app/utils/portfolioAnalysis').ResearchAsset[]) =>
  portfolioAnalysis.getPrimaryDocumentStatus(assets));
ipcMain.handle('portfolio-ai:check-primary-freshness', (_event, asset: import('./app/utils/portfolioAnalysis').ResearchAsset) =>
  portfolioAnalysis.checkPrimaryDocumentFreshness(asset));
ipcMain.handle('portfolio-ai:forget-result', () => { portfolioAnalysis.forgetLastResult(); return true; });
ipcMain.handle('portfolio-ai:analyze', (event, request: PortfolioAnalysisRequest, snapshot?: string) => portfolioAnalysis.analyze(request, progress => {
  if (!event.sender.isDestroyed()) event.sender.send('portfolio-ai:progress', progress);
}, snapshot));
ipcMain.handle('portfolio-ai:refresh-forecast', (_event, request: PortfolioAnalysisRequest, assetId?: number, snapshot?: string) =>
  portfolioAnalysis.refreshMarketForecast(request, assetId, snapshot));
ipcMain.handle('portfolio-ai:refresh-risk', (event, asset: import('./app/utils/portfolioAnalysis').ResearchAsset,
  investorContext: import('./app/utils/investorFacts').InvestorContext, documentsOnly?: boolean, reasoningEffort?: import('./app/utils/portfolioAnalysis').ReasoningEffort) =>
  portfolioAnalysis.refreshPrimaryRisk(asset, investorContext, progress => {
    if (!event.sender.isDestroyed()) event.sender.send('portfolio-ai:progress', progress);
  }, documentsOnly, reasoningEffort));
ipcMain.handle('portfolio-ai:refresh-research', (event, asset: import('./app/utils/portfolioAnalysis').ResearchAsset) =>
  portfolioAnalysis.refreshOnlineResearch(asset, progress => {
    if (!event.sender.isDestroyed()) event.sender.send('portfolio-ai:progress', progress);
  }, true));
ipcMain.handle('portfolio-ai:evaluate-research', (event, asset: import('./app/utils/portfolioAnalysis').ResearchAsset,
  connection: import('./app/utils/portfolioAnalysis').ResearchEvaluationConnection) =>
  portfolioAnalysis.evaluateOnlineResearch(asset, connection, progress => {
    if (!event.sender.isDestroyed()) event.sender.send('portfolio-ai:progress', progress);
  }));
ipcMain.handle('portfolio-ai:open-source', (_event, value: string) => {
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('Ungültiger Quellenlink.');
  return shell.openExternal(url.href);
});

ipcMain.on('save-theme', (event, arg) => {
  Object.assign(appState, { theme: arg });
  console.log("Saving theme: " + arg);
  fs.writeFileSync( filePath, JSON.stringify(appState))
  return event.reply('save-theme', true);
});

ipcMain.on('save-database', (event, arg) => {
  Object.assign(appState, { database: arg });
  console.log("Saving database: " + arg);
  fs.writeFileSync( filePath, JSON.stringify(appState))
  return event.reply('save-database', true);
});

ipcMain.on('save-selected-tab', (event, arg) => {
  Object.assign(appState, { selectedTab: arg });
  console.log("Saving selectedTab: " + arg);
  fs.writeFileSync( filePath, JSON.stringify(appState))
  return event.reply('save-selected-tab', true);
});

ipcMain.on('save-transactions-assetfilter', (event, assetIDs: number[]) => {
  const normalizedAssetIDs = Array.isArray(assetIDs)
    ? assetIDs.map(Number).filter(Number.isFinite)
    : [];
  Object.assign(appState, { transactions_AssetFilter: normalizedAssetIDs });
  console.log("Saving transactions asset-filter: " + normalizedAssetIDs);
  fs.writeFileSync( filePath, JSON.stringify(appState))
  return event.reply('save-transactions-assetfilter', true);
});

const sqlite3 = require('sqlite3').verbose();

ipcMain.on('async-db-message', (event, arg) => {
  const sql = arg.sql || arg;
  const replyId = arg.replyId || 'async-db-reply';
  console.log("\nReceived SQL command:\n" + sql); 
  const database = new sqlite3.Database(appState.database, (err:any) => {
    if (err) console.error('Database opening error: ', err);
  });
  
  database.all(sql, (err:any, rows:any) => {
    if(err && err.message) {
			console.error(err.message)
		}
    event.reply(replyId, (err && err.message) || rows);
  });
  database.close()
});

ipcMain.handle('yahoo-finance-api-message', async (_event, args: { symbol: string; isin?: string; type?: string }) => {
  if (args.type === 'Bond' && args.isin) {
		try {
			const response = await fetch(`https://api.boerse-frankfurt.de/v1/data/price_information/single?isin=${encodeURIComponent(args.isin)}`);
			if (!response.ok) throw new Error(`Börse Frankfurt response status: ${response.status}`);
			const quote = await response.json() as { lastPrice?: number; currency?: { originalValue?: string }; tradedInPercent?: boolean; timestampLastPrice?: string; mic?: string };
			if (typeof quote.lastPrice === 'number') {
				return {
					price: {
						regularMarketPrice: quote.lastPrice,
						currency: quote.currency?.originalValue || 'unknown',
						regularMarketTime: quote.timestampLastPrice,
					},
					source: 'boerse-frankfurt',
					tradedInPercent: quote.tradedInPercent === true,
					exchange: quote.mic,
				};
			}
		} catch (reason) {
			console.log('ERROR: boerse-frankfurt bond price: ', reason);
		}
	}

	try {
		const result = await yahooFinance.quoteSummary(args.symbol);
		return result;
	} catch (reason) {
		console.log('ERROR: yahoo-finance-api-message: ', reason);
		return null;
	}
});

ipcMain.handle('market:german-house-price-index', () => fetchGermanHousePriceIndex());
ipcMain.handle('divvy-diary:status', () => divvyDiary.status());
ipcMain.handle('divvy-diary:save-key', (_event, key: string) => divvyDiary.saveKey(key));
ipcMain.handle('divvy-diary:forget-key', () => divvyDiary.forgetKey());
ipcMain.handle('divvy-diary:settings', () => shell.openExternal('https://divvydiary.com/settings'));
ipcMain.handle('divvy-diary-api-message', (_event, args: { isin: string }) => divvyDiary.dividends(args.isin));
