import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { safeStorage } from 'electron';
import extract from 'extract-zip';
import { TradeRepublicSessionRequiredError, TradeRepublicSessionStore } from './tradeRepublicSession';
import { tradeRepublicTradingWorker } from './tradeRepublicTradingWorker';
import { tradeRepublicPortfolioExport } from './tradeRepublicPortfolioExport';
import { tradeRepublicTransactionExport } from './tradeRepublicTransactionExport';
import { TradeRepublicContractDocumentStore } from './tradeRepublicContractDocuments';
import { parseOpenOrdersExport, TradeRepublicOrderExportError, type TradeRepublicOpenOrdersSnapshot, type TradeRepublicOpenOrdersState } from './tradeRepublicOpenOrders';

const UV_VERSION = '0.11.30';
const UV_WINDOWS_X64_SHA256 = 'be8d78c992312212e5cc05e9f9de3fa996db73b7c86a186dfb9231eb9f91d33e';

export interface TradeRepublicCredentials { phone: string; pin: string; }
export interface TradeRepublicRecord {
  date: string;
  type: 'Buy' | 'Sell' | 'Dividend' | 'IPO';
  assetName: string;
  isin: string;
  shares: number;
  pricePerShare: number;
  fee: number;
  tax: number;
  totalAmount: number;
}

export interface TradeRepublicCashRecord {
  date: string;
  type: 'Deposit' | 'Interest' | 'Tax Refund';
  amount: number;
}

export interface TradeRepublicUnsupportedRecord {
  date?: string;
  type?: string;
  description?: string;
  isin?: string;
  amount?: number;
  reason: string;
  sourcePreview?: string;
}

export interface TradeRepublicParseResult {
  records: TradeRepublicRecord[];
  cashRecords: TradeRepublicCashRecord[];
  unsupportedRecords: TradeRepublicUnsupportedRecord[];
  skipped: number;
}

export interface TradeRepublicQuote {
  instrumentType?: string;
  name: string;
  isin: string;
  quantity: number;
  price: number;
  averageBuyIn: number;
  netValue: number;
  quoteAsOf?: string;
  exchange?: string;
}

export interface TradeRepublicQuoteCache {
  quotes: TradeRepublicQuote[];
  fetchedAt?: string;
}

type PytrRow = Record<string, unknown>;
const stringValue = (value: unknown): string => typeof value === 'string' ? value.trim() : '';

const numberValue = (value: unknown): number => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value !== 'string') return 0;
  const compact = value.trim().replace(/\s/g, '');
  const lastComma = compact.lastIndexOf(',');
  const lastDot = compact.lastIndexOf('.');
  const normalized = lastComma >= 0 && lastDot >= 0
    ? lastComma > lastDot
      ? compact.replace(/\./g, '').replace(',', '.')
      : compact.replace(/,/g, '')
    : compact.replace(',', '.');
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : 0;
};

export function normalizeLegacyTradeRepublicQuote(quote: TradeRepublicQuote): TradeRepublicQuote {
  if (!(quote.quantity > 0) || !(quote.netValue > 0) || !(quote.price > 0)) return quote;

  const impliedPrice = quote.netValue / quote.quantity;
  const priceRatio = quote.price / impliedPrice;
  const priceWasScaled = priceRatio > 900 && priceRatio < 1100;
  const price = priceWasScaled ? quote.price / 1000 : quote.price;
  const averageBuyIn = quote.averageBuyIn > price * 100 ? quote.averageBuyIn / 1000 : quote.averageBuyIn;

  return price === quote.price && averageBuyIn === quote.averageBuyIn
    ? quote
    : { ...quote, price, averageBuyIn };
}

export function parsePytrJsonLines(contents: string): TradeRepublicParseResult {
  const records: TradeRepublicRecord[] = [];
  const cashRecords: TradeRepublicCashRecord[] = [];
  const unsupportedRecords: TradeRepublicUnsupportedRecord[] = [];
  for (const line of contents.split(/\r?\n/).filter(Boolean)) {
    let row: PytrRow;
    try { row = JSON.parse(line) as PytrRow; } catch {
      unsupportedRecords.push({ reason: 'Quelldaten konnten nicht gelesen werden.', sourcePreview: line.slice(0, 240) });
      continue;
    }
    const rawType = stringValue(row.Type ?? row.type).toLowerCase();
    const displayedType = stringValue(row.Type ?? row.type);
    const date = stringValue(row.Date ?? row.date).slice(0, 10);
    const signedValue = numberValue(row.Value ?? row.value);
    const description = stringValue(row.Note ?? row.note);
    const isin = stringValue(row.ISIN ?? row.isin).toUpperCase();
    const unsupported = (reason: string) => unsupportedRecords.push({
      ...(date ? { date } : {}),
      ...(displayedType ? { type: displayedType } : {}),
      ...(description ? { description } : {}),
      ...(isin ? { isin } : {}),
      ...(signedValue !== 0 ? { amount: signedValue } : {}),
      reason,
    });
    if (row.Unclassified === true) {
      unsupported(row.MissingTradeDetails === true
        ? 'Stückzahl, Entgelt oder Betrag der Ausführung fehlt in den auswertbaren Brokerdaten.'
        : 'Trade Republic hat ein Ereignis geliefert, das pytr nicht als Buchung zuordnen konnte.');
      continue;
    }
    const cashType: TradeRepublicCashRecord['type'] | null = rawType === 'deposit' ? 'Deposit'
      : rawType === 'interest' ? 'Interest'
      : rawType === 'tax refund' ? 'Tax Refund' : null;
    if (cashType) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(date) && signedValue > 0) {
        cashRecords.push({ date, type: cashType, amount: signedValue });
      } else unsupported(!/^\d{4}-\d{2}-\d{2}$/.test(date) ? 'Datum fehlt oder ist ungültig.' : 'Cash-Betrag fehlt oder ist nicht positiv.');
      continue;
    }
    let type: TradeRepublicRecord['type'] | null = rawType.includes('buy') ? 'Buy'
      : rawType.includes('sell') ? 'Sell'
      : (rawType.includes('dividend') || rawType.includes('distribution')) ? 'Dividend' : null;
    const shares = Math.abs(numberValue(row.Shares ?? row.shares));
    const fee = Math.abs(numberValue(row.Fees ?? row.fees));
    const tax = Math.abs(numberValue(row.Taxes ?? row.taxes));
    const totalAmount = Math.abs(signedValue);
	if ((type === 'Buy' || type === 'Sell') && signedValue !== 0) {
		type = signedValue < 0 ? 'Buy' : 'Sell';
	}
    if (type === 'Buy' && totalAmount > 0 && shares === 0) type = 'IPO';
    if (!type || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^[A-Z]{2}[A-Z0-9]{9}[0-9]$/.test(isin)
      || !totalAmount || (!['Dividend', 'IPO'].includes(type) && !shares)) {
      const reason = !type ? 'Buchungstyp wird noch nicht unterstützt.'
        : !/^\d{4}-\d{2}-\d{2}$/.test(date) ? 'Datum fehlt oder ist ungültig.'
        : !/^[A-Z]{2}[A-Z0-9]{9}[0-9]$/.test(isin) ? 'ISIN fehlt oder ist ungültig.'
        : !totalAmount ? 'Betrag fehlt oder ist 0.'
        : 'Stückzahl fehlt oder ist 0.';
      unsupported(reason);
      continue;
    }
    const executionPrice = numberValue(row.ExecutionPrice);
    const reconstructedTotal = type === 'Sell' ? executionPrice * shares - fee - tax : executionPrice * shares + fee + tax;
    const pricePerShare = executionPrice > 0 && Math.abs(reconstructedTotal - totalAmount) < 0.011
      ? executionPrice
      : type === 'Dividend' || type === 'IPO'
      ? 0
      : type === 'Sell'
        ? Math.max(0, (totalAmount + fee + tax) / shares)
        : Math.max(0, (totalAmount - fee - tax) / shares);
    records.push({
      date, type, assetName: description || isin, isin, shares, fee, tax, totalAmount,
      pricePerShare,
    });
  }
  return { records, cashRecords, unsupportedRecords, skipped: unsupportedRecords.length };
}

export function parsePytrPortfolioCsv(contents: string): TradeRepublicQuote[] {
  const lines = contents.split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return [];
  const headers = lines[0].split(';');
  const column = (name: string) => headers.indexOf(name);
  const required = ['Name', 'ISIN', 'quantity', 'price', 'avgCost', 'netValue'];
  if (required.some(name => column(name) < 0)) return [];

  return lines.slice(1).map(line => {
    const values = line.split(';');
    const timestamp = stringValue(values[column('quoteAsOf')]);
    const validTime = /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(timestamp)
      && Number.isFinite(Date.parse(timestamp)) && Date.parse(timestamp) <= Date.now();
    const exchange = stringValue(values[column('exchange')]);
    return {
      name: stringValue(values[column('Name')]),
      isin: stringValue(values[column('ISIN')]).toUpperCase(),
      quantity: numberValue(values[column('quantity')]),
      price: numberValue(values[column('price')]),
      averageBuyIn: numberValue(values[column('avgCost')]),
      netValue: numberValue(values[column('netValue')]),
      ...(validTime ? { quoteAsOf: new Date(timestamp).toISOString() } : {}),
      ...(exchange ? { exchange } : {}),
      ...(/^[a-zA-Z-]{1,40}$/.test(stringValue(values[column('instrumentType')]))
        ? { instrumentType: stringValue(values[column('instrumentType')]).toLowerCase() } : {}),
    };
  }).filter(quote => quote.name.length > 0 && quote.price > 0);
}

export class TradeRepublicSync {
  private readonly credentialsFile: string;
  private readonly tradingSession: TradeRepublicSessionStore;
  private tradingSessionGeneration = 0;
  private readonly runnerDir: string;
  private readonly quoteCacheFile: string;
  private readonly openOrdersFile: string;
  private readonly syncStatusFile: string;
  private readonly contractDocuments: TradeRepublicContractDocumentStore;
  constructor(userDataPath: string) {
    this.credentialsFile = path.join(userDataPath, 'trade-republic-credentials.bin');
    this.tradingSession = new TradeRepublicSessionStore(userDataPath, safeStorage);
    this.runnerDir = path.join(userDataPath, 'tools', `uv-${UV_VERSION}`);
    this.quoteCacheFile = path.join(userDataPath, 'trade-republic-quotes.json');
    this.openOrdersFile = path.join(userDataPath, 'trade-republic-open-orders.json');
    this.syncStatusFile = path.join(userDataPath, 'trade-republic-sync-status.json');
    this.contractDocuments = new TradeRepublicContractDocumentStore(userDataPath);
  }
  private getStoredSyncStatus(): { lastSyncAt?: string; openOrderError?: string } {
    try {
      const value = JSON.parse(fs.readFileSync(this.syncStatusFile, 'utf8'));
      return {
        lastSyncAt: typeof value.lastSyncAt === 'string' && Number.isFinite(Date.parse(value.lastSyncAt)) ? value.lastSyncAt : undefined,
        openOrderError: typeof value.openOrderError === 'string' ? value.openOrderError : undefined,
      };
    } catch { return {}; }
  }

  getLastSyncAt(): string | undefined {
    return this.getStoredSyncStatus().lastSyncAt ?? this.getCachedQuotes().fetchedAt;
  }
  hasSavedCredentials(): boolean { return fs.existsSync(this.credentialsFile) && safeStorage.isEncryptionAvailable(); }
  clearTradingSession(): void { this.tradingSessionGeneration++; this.tradingSession.clear(); }
  forgetCredentials(): void { this.clearTradingSession(); if (fs.existsSync(this.credentialsFile)) fs.unlinkSync(this.credentialsFile); }
  private saveCredentials(value: TradeRepublicCredentials): void {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('Die sichere Speicherung ist auf diesem System nicht verfügbar.');
    let previous: TradeRepublicCredentials | null = null;
    try { previous = this.readCredentials(); } catch { /* A newly saved login replaces an unreadable credential file. */ }
    if (!previous || previous.phone.trim() !== value.phone.trim() || previous.pin.trim() !== value.pin.trim()) this.clearTradingSession();
    fs.writeFileSync(this.credentialsFile, safeStorage.encryptString(JSON.stringify(value)), { mode: 0o600 });
  }
  private readCredentials(): TradeRepublicCredentials | null {
    if (!this.hasSavedCredentials()) return null;
    return JSON.parse(safeStorage.decryptString(fs.readFileSync(this.credentialsFile))) as TradeRepublicCredentials;
  }
  isRunnerAvailable(): Promise<boolean> {
    return Promise.resolve(process.platform === 'win32' && process.arch === 'x64');
  }
  getCachedQuotes(): TradeRepublicQuoteCache {
    if (!fs.existsSync(this.quoteCacheFile)) return { quotes: [] };
    try {
      const cache = JSON.parse(fs.readFileSync(this.quoteCacheFile, 'utf8')) as TradeRepublicQuoteCache;
      if (!Array.isArray(cache.quotes)) return { quotes: [] };
      const quotes = cache.quotes.map(normalizeLegacyTradeRepublicQuote);
      if (quotes.some((quote, index) => quote !== cache.quotes[index])) {
        fs.writeFileSync(this.quoteCacheFile, JSON.stringify({ ...cache, quotes }));
      }
      return { ...cache, quotes };
    } catch {
      return { quotes: [] };
    }
  }
  getStoredBitcoinContractCount(): number { return this.contractDocuments.getStoredCount(); }
  forgetBitcoinContractDocuments(): void { this.contractDocuments.clear(); }
  getCachedOpenOrders(): TradeRepublicOpenOrdersSnapshot | undefined {
    try {
      const snapshot = JSON.parse(fs.readFileSync(this.openOrdersFile, 'utf8')) as TradeRepublicOpenOrdersSnapshot;
      if (Array.isArray(snapshot.orders) && Number.isFinite(Date.parse(snapshot.fetchedAt))
        && (snapshot.orders.length > 0 || (snapshot.coverage?.depots ?? 0) > 0)) return snapshot;
    } catch { /* No readable local snapshot yet. */ }
    return undefined;
  }

  getOpenOrdersState(): TradeRepublicOpenOrdersState {
    const snapshot = this.getCachedOpenOrders();
    const status = this.getStoredSyncStatus();
    const error = status.openOrderError ?? (!snapshot && status.lastSyncAt
      ? 'Für den letzten Import liegt kein bestätigter Orderstand vor.' : undefined);
    return { snapshot, error };
  }

  private saveOpenOrders(snapshot: TradeRepublicOpenOrdersSnapshot): void {
    const previous = this.getCachedOpenOrders();
    if (previous && Date.parse(previous.fetchedAt) > Date.parse(snapshot.fetchedAt)) return;
    const temporary = this.openOrdersFile + '.' + crypto.randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temporary, JSON.stringify(snapshot), { mode: 0o600 });
      fs.renameSync(temporary, this.openOrdersFile);
    } finally { fs.rmSync(temporary, { force: true }); }
  }

  async sync(credentials: TradeRepublicCredentials | null, remember: boolean): Promise<TradeRepublicParseResult & {
    quotes: TradeRepublicQuote[]; quotesFetchedAt?: string; quoteError?: string; lastSyncAt: string;
    openOrders?: TradeRepublicOpenOrdersSnapshot; openOrderError?: string;
  }> {
    const login = credentials?.phone && credentials?.pin ? credentials : this.readCredentials();
    if (!login) throw new Error('Bitte Telefonnummer und PIN eingeben.');
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-tr-'));
    const outputFile = path.join(tempDir, 'transactions.jsonl');
    const portfolioFile = path.join(tempDir, 'portfolio.csv');
    try {
      const isolatedHome = this.prepareIsolatedProfile(login, tempDir);
      const runner = await this.ensureRunner();
      const transactionHelper = path.join(tempDir, 'transactions-with-review.py');
      fs.writeFileSync(transactionHelper, tradeRepublicTransactionExport, { mode: 0o600 });
      await this.runPytrCommand(runner, [
        '--with', 'pytr', 'python', transactionHelper, 'export_transactions', '--lang', 'en', '--format', 'json', '--no-date-with-time', '--sort',
        '--store_credentials', '--v2', '--outputdir', path.dirname(outputFile), outputFile,
      ], isolatedHome, outputFile);
      const result = parsePytrJsonLines(fs.readFileSync(outputFile, 'utf8'));

      let quoteError: string | undefined;
      let freshQuotes: TradeRepublicQuote[] = [];
      try {
        const portfolioHelper = path.join(tempDir, 'portfolio-with-timestamps.py');
        fs.writeFileSync(portfolioHelper, tradeRepublicPortfolioExport, { mode: 0o600 });
        await this.runPytrCommand(runner, [
          '--with', 'pytr', 'python', portfolioHelper, 'portfolio', '--lang', 'en', '--no-decimal-localization', '--store_credentials', '--v2',
          '--output', portfolioFile,
        ], isolatedHome, portfolioFile);
        freshQuotes = parsePytrPortfolioCsv(fs.readFileSync(portfolioFile, 'utf8'));
        if (freshQuotes.length > 0) {
          const cache = { quotes: freshQuotes, fetchedAt: new Date().toISOString() };
          fs.writeFileSync(this.quoteCacheFile, JSON.stringify(cache));
        } else {
          quoteError = 'Trade Republic hat keine auswertbaren Portfolio-Kurse geliefert.';
        }
      } catch (error) {
        quoteError = error instanceof Error ? error.message : 'Trade-Republic-Kurse konnten nicht geladen werden.';
      }

      let openOrderError: string | undefined;
      try {
        const orderExport = path.join(tempDir, 'portfolio.orders.json');
        this.saveOpenOrders(parseOpenOrdersExport(JSON.parse(fs.readFileSync(orderExport, 'utf8'))));
      } catch (error) {
        openOrderError = error instanceof TradeRepublicOrderExportError
          ? error.message : 'Beim Import wurde kein auswertbarer Orderstand gespeichert.';
      }

      if (remember && credentials) this.saveCredentials(credentials);
      const quoteCache = this.getCachedQuotes();
      const lastSyncAt = new Date().toISOString();
      fs.writeFileSync(this.syncStatusFile, JSON.stringify({ lastSyncAt, openOrderError }));
      return { ...result, quotes: quoteCache.quotes, quotesFetchedAt: quoteCache.fetchedAt, quoteError, lastSyncAt,
        openOrders: this.getCachedOpenOrders(), openOrderError };
    } finally { fs.rmSync(tempDir, { recursive: true, force: true }); }
  }
  async createTradingProcess(requireStoredSession = false) {
    let login: TradeRepublicCredentials | null;
    try { login = this.readCredentials(); } catch { throw new Error('Der gespeicherte Trade-Republic-Zugang ist nicht lesbar. Bitte unter Import erneut speichern.'); }
    if (!login || typeof login.phone !== 'string' || typeof login.pin !== 'string' || !login.phone.trim() || !login.pin.trim()) throw new Error('Bitte zuerst unter Import den Trade-Republic-Zugang sicher speichern.');
    const credentials = {phone: login.phone.trim(), pin: login.pin.trim()};
    const session = this.tradingSession.load(credentials);
    if (requireStoredSession && !session) throw new TradeRepublicSessionRequiredError();
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'finpal-tr-trading-'));
    try {
      const isolatedHome = path.join(tempDir, 'profile');
      fs.mkdirSync(path.join(isolatedHome, '.pytr'), { recursive: true });
      const runner = await this.ensureRunner();
      const helper = path.join(tempDir, 'trading.py');
      fs.writeFileSync(helper, tradeRepublicTradingWorker, { mode: 0o600 });
      const child = spawn(runner, ['--with', 'pytr==0.4.10', 'python', helper], {
        windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONUNBUFFERED: '1', USERPROFILE: isolatedHome, HOME: isolatedHome },
      });
      const cleanup = () => {
        const target = path.resolve(tempDir);
        if (!target.startsWith(path.resolve(os.tmpdir()) + path.sep) || !path.basename(target).startsWith('finpal-tr-trading-')) throw new Error('Unexpected trading profile path.');
        fs.rmSync(target, { recursive: true, force: true });
      };
      child.once('close', cleanup);
      const generation = this.tradingSessionGeneration;
      return { child, credentials, session, saveSession: (cookies: unknown) => {
        const current = this.readCredentials();
        if (generation === this.tradingSessionGeneration && current && current.phone.trim() === credentials.phone && current.pin.trim() === credentials.pin) this.tradingSession.save(credentials, cookies);
      }, dispose: () => {
        if (child.exitCode !== null || child.signalCode !== null || child.killed) return;
        child.stdin.end();
        if (process.platform === 'win32' && child.pid && child.pid > 0) {
          const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
          killer.once('error', () => child.kill());
        } else child.kill();
      } };
    } catch (error) {
      const target = path.resolve(tempDir);
      if (target.startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(target).startsWith('finpal-tr-trading-')) fs.rmSync(target, { recursive: true, force: true });
      throw error;
    }
  }
  private prepareIsolatedProfile(credentials: TradeRepublicCredentials, tempDir: string): string {
    // Python's getpass reads directly from the Windows console instead of a
    // redirected stdin pipe. Give pytr an isolated, short-lived profile so it
    // can read the credentials non-interactively without exposing them in the
    // process arguments. The parent temp directory is deleted after syncing.
    const isolatedHome = path.join(tempDir, 'profile');
    const pytrDir = path.join(isolatedHome, '.pytr');
    fs.mkdirSync(pytrDir, { recursive: true });
    fs.writeFileSync(path.join(pytrDir, 'credentials'), `${credentials.phone.trim()}\n${credentials.pin.trim()}\n`, { mode: 0o600 });
    return isolatedHome;
  }
  private runPytrCommand(runner: string, args: string[], isolatedHome: string, expectedFile: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(runner, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONUNBUFFERED: '1', USERPROFILE: isolatedHome, HOME: isolatedHome },
      });
      let output = '';
      const timeout = setTimeout(() => { child.kill(); reject(new Error('Zeitüberschreitung bei der Anmeldung.')); }, 8 * 60 * 1000);
      child.stdout.on('data', chunk => { output += chunk.toString(); });
      child.stderr.on('data', chunk => { output += chunk.toString(); });
      child.once('error', error => {
        clearTimeout(timeout);
        reject(error);
      });
      child.once('exit', code => {
        clearTimeout(timeout);
        if (code === 0 && fs.existsSync(expectedFile)) resolve();
        else reject(new Error(output.trim().split(/\r?\n/).slice(-4).join('\n') || `pytr wurde mit Code ${code} beendet.`));
      });
    });
  }

  private async ensureRunner(): Promise<string> {
    if (process.platform !== 'win32' || process.arch !== 'x64') {
      throw new Error('Die automatische Trade-Republic-Synchronisierung wird derzeit nur unter Windows x64 unterstützt.');
    }
    const runner = path.join(this.runnerDir, 'uvx.exe');
    if (fs.existsSync(runner)) return runner;

    fs.mkdirSync(this.runnerDir, { recursive: true });
    const archive = path.join(this.runnerDir, 'uv.zip');
    try {
      const url = `https://releases.astral.sh/github/uv/releases/download/${UV_VERSION}/uv-x86_64-pc-windows-msvc.zip`;
      const response = await fetch(url, { redirect: 'follow' });
      if (!response.ok) throw new Error(`Download fehlgeschlagen (${response.status}).`);
      const contents = Buffer.from(await response.arrayBuffer());
      const checksum = crypto.createHash('sha256').update(contents).digest('hex');
      if (checksum !== UV_WINDOWS_X64_SHA256) throw new Error('Die Prüfsumme der Laufzeitkomponente ist ungültig.');
      fs.writeFileSync(archive, contents);
      await extract(archive, { dir: this.runnerDir });
      if (!fs.existsSync(runner)) throw new Error('Die Laufzeitkomponente konnte nicht entpackt werden.');
      return runner;
    } catch (error) {
      for (const name of ['uv.exe', 'uvx.exe']) {
        const candidate = path.join(this.runnerDir, name);
        if (fs.existsSync(candidate)) fs.unlinkSync(candidate);
      }
      throw new Error(`FinPal konnte die Synchronisierungskomponente nicht automatisch einrichten: ${error instanceof Error ? error.message : error}`);
    } finally {
      if (fs.existsSync(archive)) fs.unlinkSync(archive);
    }
  }
}
