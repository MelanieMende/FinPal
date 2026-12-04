export {};

declare global {
  interface Window {
    API: { 
      selectFolder?():any,
      getConfig?():any,
      dbFileExists?():boolean,
      saveTheme?(theme:string):any,
      saveDatabase?(database:string):any,
      saveSelectedTab?(selectedTab:string):any,
      saveTransactionsAssetFilter?(transactions_AssetFilter:any):any,
      sendToDB(sql:string):any,
      sendToYahooFinanceAPI?(args:{symbol:string, isin?:string, type?:Asset['type']}):any,
      getGermanHousePriceIndex?():Promise<import('./app/utils/germanHousePriceIndex').HousePriceIndexObservation[]>,
      getDivvyDiaryStatus?():Promise<{hasApiKey:boolean;secureStorageAvailable:boolean}>,
      saveDivvyDiaryKey?(key:string):Promise<boolean>,
      forgetDivvyDiaryKey?():Promise<boolean>,
      openDivvyDiarySettings?():Promise<void>,
      sendToDivvyDiaryAPI?(args:{isin:string}):any,
      openFiles?():Promise<string[]>,
      parsePDF?(filePath:string):Promise<string>,
      getPathForFile?: (file: File) => string,
      getTradeRepublicTradingStatus?():Promise<import('./app/utils/tradeRepublicTrading').TradingStatus>,
      connectTradeRepublicTrading?(code?:string):Promise<import('./app/utils/tradeRepublicTrading').TradingStatus>,
      disconnectTradeRepublicTrading?(forgetSession?: boolean):Promise<boolean>,
      previewTradeRepublicOrder?(draft:import('./app/utils/tradeRepublicTrading').TradeDraft):Promise<import('./app/utils/tradeRepublicTrading').TradePreview>,
      submitTradeRepublicOrder?(id:string,confirmed:boolean):Promise<import('./app/utils/tradeRepublicTrading').TradeReceipt>,
      getTradeRepublicOrders?(accountNumber:string):Promise<{orders:unknown;receipts:import('./app/utils/tradeRepublicTrading').TradeReceipt[]}>,
      getTradeRepublicOpenOrders?():Promise<import('./app/utils/tradeRepublicOpenOrders').TradeRepublicOpenOrdersState>,
      getTradeRepublicStatus?():Promise<{runnerAvailable:boolean; hasSavedCredentials:boolean; lastSyncAt?:string;
        storedBitcoinContractDocuments?:number; contractDocumentsError?:string}>,
      syncTradeRepublic?(args:{phone?:string; pin?:string; remember?:boolean}):Promise<{
        records:import('./app/utils/tradeRepublicSync').TradeRepublicRecord[];
        cashRecords:import('./app/utils/tradeRepublicSync').TradeRepublicCashRecord[];
        unsupportedRecords:import('./app/utils/tradeRepublicSync').TradeRepublicUnsupportedRecord[];
        skipped:number; quotes:import('./app/utils/tradeRepublicSync').TradeRepublicQuote[];
        quotesFetchedAt?:string; quoteError?:string; lastSyncAt?:string;
        openOrders?:import('./app/utils/tradeRepublicOpenOrders').TradeRepublicOpenOrdersSnapshot; openOrderError?:string;
      }>,
      forgetTradeRepublicContractDocuments?():Promise<boolean>,
      getTradeRepublicQuotes?():Promise<import('./app/utils/tradeRepublicSync').TradeRepublicQuoteCache>,
      getEuroExchangeRates?():Promise<import('./app/utils/quoteMetadata').EuroExchangeRates>,
      forgetTradeRepublicCredentials?():Promise<boolean>,
      getPortfolioAIStatus?():Promise<{hasApiKey:boolean; hasFilingsKey?:boolean; secureStorageAvailable:boolean; model:string; chatGpt:import('./app/utils/chatGptAuth').ChatGptStatus}>,
      getPortfolioResearchStatus?(assets:import('./app/utils/portfolioAnalysis').ResearchAsset[]):Promise<import('./app/utils/portfolioAnalysis').AssetResearchStatus[]>,
      refreshStartupResearch?(assets:import('./app/utils/portfolioAnalysis').ResearchAsset[]):Promise<void>,
      savePortfolioAIKey?(key:string):Promise<boolean>,
      forgetPortfolioAIKey?():Promise<boolean>,
      savePortfolioFilingsKey?(key:string):Promise<boolean>,
      forgetPortfolioFilingsKey?():Promise<boolean>,
      inspectPortfolioFilings?(isin:string):Promise<import('./app/utils/filingsDiagnostic').FilingsDiagnostic>,
      signInPortfolioChatGpt?(clientId?:string):Promise<import('./app/utils/chatGptAuth').ChatGptStatus>,
      cancelPortfolioChatGptSignIn?():Promise<boolean>,
      signOutPortfolioChatGpt?():Promise<{revoked:boolean}>,
      getPortfolioChatGptModels?():Promise<import('./app/utils/chatGptAuth').ChatGptModel[]>,
      getLastPortfolioAnalysis?():Promise<import('./app/utils/portfolioAnalysis').SavedPortfolioAnalysis|null>,
      checkPortfolioPrimaryDocumentFreshness?(asset:import('./app/utils/portfolioAnalysis').ResearchAsset):Promise<import('./app/utils/portfolioAnalysis').PrimaryDocumentStatus>,
      getPortfolioPrimaryDocumentStatus?(assets:import('./app/utils/portfolioAnalysis').ResearchAsset[]):Promise<import('./app/utils/portfolioAnalysis').PrimaryDocumentStatus[]>,
      forgetLastPortfolioAnalysis?():Promise<boolean>,
      analyzePortfolio?(request:import('./app/utils/portfolioAnalysis').PortfolioAnalysisRequest,snapshot?:string):Promise<import('./app/utils/portfolioAnalysis').PortfolioAnalysisResult>,
      refreshPortfolioForecast?(request:import('./app/utils/portfolioAnalysis').PortfolioAnalysisRequest,assetId?:number,snapshot?:string):Promise<import('./app/utils/portfolioAnalysis').PortfolioForecastRefreshResult>,
      refreshPortfolioPrimaryRisk?(asset:import('./app/utils/portfolioAnalysis').ResearchAsset,investorContext:import('./app/utils/investorFacts').InvestorContext,documentsOnly?:boolean,reasoningEffort?:import('./app/utils/portfolioAnalysis').ReasoningEffort):Promise<import('./app/utils/portfolioAnalysis').PortfolioAnalysisResult>,
      refreshPortfolioResearch?(asset:import('./app/utils/portfolioAnalysis').ResearchAsset):Promise<import('./app/utils/portfolioAnalysis').PortfolioAnalysisResult | null>,
      evaluatePortfolioResearch?(asset:import('./app/utils/portfolioAnalysis').ResearchAsset,
        connection:import('./app/utils/portfolioAnalysis').ResearchEvaluationConnection):Promise<import('./app/utils/portfolioAnalysis').ResearchEvaluationResult>,
      onPortfolioAnalysisProgress?(callback:(progress:import('./app/utils/portfolioAnalysis').PortfolioAnalysisProgress)=>void):()=>void,
      openPortfolioAnalysisSource?(url:string):Promise<void>,
      quit?():any
    }
  }
}
