import React, { useState, useEffect } from 'react';
import { Button, Card, H3, HTMLTable, Icon, Intent, NonIdealState, Spinner, Callout, Tag, Alert } from '@blueprintjs/core';
import { useAppDispatch, useAppSelector } from './../../../hooks';
import { loadFiles, removeRecord, setPendingRecords } from './../../../store/import/import.reducer';
import * as assetsReducer from './../../../store/assets/assets.reducer';
import * as transactionsReducer from './../../../store/transactions/transactions.reducer';
import * as dividendsReducer from './../../../store/dividends/dividends.reducer';
import * as cashReducer from './../../../store/cash/cash.reducer';
import * as assetCreationReducer from './../../../store/assetCreation/assetCreation.reducer';
import * as appStateReducer from './../../../store/appState/appState.reducer';
import CreateAndEditAssetOverlay from '../AssetsRoute/components/CreateAndEditAssetOverlay';
import { isImportedRecord } from '../../../utils/isImportedRecord';
import { normalizePendingRecord } from '../../../utils/normalizePendingRecord';
import { selectAssetsSortedByName } from '../../../store/assets/assets.selectors';
import { getImportTransactionValues } from '../../../utils/getImportTransactionValues';
import { formatSyncTime } from '../../../utils/syncTimestamps';
import { recordImportActivity } from '../../../utils/importActivity';
import { importTradeRepublicCash } from '../../../utils/importTradeRepublicCash';
import type { TradeRepublicUnsupportedRecord } from '../../../utils/tradeRepublicSync';
import { assignTradeRepublicOpenOrders } from '../../../utils/tradeRepublicOpenOrders';
import './ImportRoute.css';

export default function ImportRoute() {
    const pendingImportStorageKey = 'finpal.pendingTradeRepublicImport.v1';
    const unsupportedImportStorageKey = 'finpal.unsupportedTradeRepublicImport.v1';
    const dispatch = useAppDispatch();
    const assets = useAppSelector(state => state.assets);
    const sortedAssets = selectAssetsSortedByName(assets, 'asc');
    const transactions = useAppSelector(state => state.transactions);
    const dividends = useAppSelector(state => state.dividends);
    const { pendingRecords, isLoading, error } = useAppSelector(state => state.import);
    const [mappings, setMappings] = useState<{ [key: string]: number }>({});
    const [importing, setImporting] = useState(false);
    const [importingRecordIndex, setImportingRecordIndex] = useState<number | null>(null);
    const [isDragging, setIsDragging] = useState(false);
    const [showSuccessAlert, setShowSuccessAlert] = useState(false);
    const [showErrorAlert, setShowErrorAlert] = useState(false);
    const [trStatus, setTrStatus] = useState<{ runnerAvailable: boolean; hasSavedCredentials: boolean; lastSyncAt?: string;
        storedBitcoinContractDocuments?: number; contractDocumentsError?: string } | null>(null);
    const [trPhone, setTrPhone] = useState('');
    const [trPin, setTrPin] = useState('');
    const [rememberTr, setRememberTr] = useState(true);
    const [syncingTr, setSyncingTr] = useState(false);
    const [trMessage, setTrMessage] = useState<string | null>(null);
    const [pendingCacheReady, setPendingCacheReady] = useState(false);
    const [showDuplicates, setShowDuplicates] = useState(false);
    const [unsupportedRecords, setUnsupportedRecords] = useState<TradeRepublicUnsupportedRecord[]>(() => {
        try {
            const stored = JSON.parse(localStorage.getItem(unsupportedImportStorageKey) || '[]');
            return Array.isArray(stored) ? stored : [];
        } catch {
            localStorage.removeItem(unsupportedImportStorageKey);
            return [];
        }
    });

    const recordMappingKey = (record: typeof pendingRecords[number]) => JSON.stringify([
        record.date,
        record.type,
        record.isin,
        record.assetName,
        record.shares,
        record.totalAmount,
    ]);
    useEffect(() => {
        if (pendingRecords.length > 0) { setPendingCacheReady(true); return; }
        try {
            const storedRecords = JSON.parse(localStorage.getItem(pendingImportStorageKey) || '[]');
            if (Array.isArray(storedRecords) && storedRecords.length > 0) dispatch(setPendingRecords(storedRecords));
        } catch {
            localStorage.removeItem(pendingImportStorageKey);
        } finally {
            setPendingCacheReady(true);
        }
    }, []);

    useEffect(() => {
        if (!pendingCacheReady) return;
        if (pendingRecords.length > 0) localStorage.setItem(pendingImportStorageKey, JSON.stringify(pendingRecords));
        else localStorage.removeItem(pendingImportStorageKey);
    }, [pendingRecords, pendingCacheReady]);

    useEffect(() => {
        const normalizedRecords = pendingRecords.map(normalizePendingRecord);
        if (normalizedRecords.some((record, index) => record !== pendingRecords[index])) {
            dispatch(setPendingRecords(normalizedRecords));
        }
    }, [pendingRecords]);

    useEffect(() => {
        window.API.getTradeRepublicStatus?.().then(setTrStatus).catch(() => setTrStatus({ runnerAvailable: false, hasSavedCredentials: false }));
    }, []);

    const isDuplicate = (record: typeof pendingRecords[number], assetID?: number) => {
        if (record.type === 'IPO' && assetID) {
            const asset = assets.find(candidate => candidate.ID === assetID);
            if (asset && asset.type !== 'IPO' && (asset.current_shares ?? 0) > 0) return true;
            return asset?.type === 'IPO' && asset.reserved_since === record.date
                && Math.abs((asset.reserved_amount || 0) - record.totalAmount) < 0.005;
        }
        return isImportedRecord(record, assetID, transactions, dividends);
    };

    const importableCount = pendingRecords.filter(record =>
        !!mappings[recordMappingKey(record)] && !isDuplicate(record, mappings[recordMappingKey(record)])
    ).length;
    const duplicateCount = pendingRecords.filter(record =>
        isDuplicate(record, mappings[recordMappingKey(record)])
    ).length;

    const handleDragOver = (e: React.DragEvent) => {
        e.preventDefault();
        e.stopPropagation();
        setIsDragging(true);
    };

    const handleDragLeave = (e: React.DragEvent) => {
        e.preventDefault();
        e.stopPropagation();
        setIsDragging(false);
    };

    const handleDrop = (e: React.DragEvent) => {
        e.preventDefault();
        e.stopPropagation();
        setIsDragging(false);

        const files = Array.from(e.dataTransfer.files)
            .filter(file => file.name.toLowerCase().endsWith('.pdf'))
            .map(file => window.API.getPathForFile?.(file) ?? '')
            .filter(path => !!path);

        if (files.length > 0) {
            dispatch(loadFiles(files));
        }
    };

    // Initial mapping based on ISIN or Name
    useEffect(() => {
        setMappings(currentMappings => {
            const newMappings = { ...currentMappings };
            let changed = false;
            pendingRecords.forEach(record => {
                const mappingKey = recordMappingKey(record);
                if (newMappings[mappingKey] !== undefined) return;
                const foundAsset = assets.find(a => (a.isin && a.isin === record.isin) || (a.name?.toLowerCase() === record.assetName?.toLowerCase() && a.name));
                if (foundAsset) {
                    newMappings[mappingKey] = foundAsset.ID;
                    changed = true;
                }
            });
            return changed ? newMappings : currentMappings;
        });
    }, [pendingRecords, assets]);

    const handleSelectFiles = async () => {
        const files = await window.API.openFiles?.() ?? [];
        if (files && files.length > 0) {
            dispatch(loadFiles(files));
        }
    };

    const handleAssetMappingChange = (mappingKey: string, value: string) => {
        setMappings(currentMappings => {
            const newMappings = { ...currentMappings };
            if (value === '') delete newMappings[mappingKey];
            else newMappings[mappingKey] = Number(value);
            return newMappings;
        });
    };

    const handleTradeRepublicSync = async () => {
        setSyncingTr(true);
        setTrMessage('FinPal richtet beim ersten Mal die Synchronisierung ein. Bestätige anschließend die Anmeldung in deiner Trade-Republic-App.');
        try {
            if (!window.API.syncTradeRepublic) throw new Error('Die Trade-Republic-Schnittstelle ist nicht verfügbar.');
            const result = await window.API.syncTradeRepublic({
                phone: trStatus?.hasSavedCredentials && !trPhone && !trPin ? undefined : trPhone,
                pin: trStatus?.hasSavedCredentials && !trPhone && !trPin ? undefined : trPin,
                remember: rememberTr,
            });
            if (result.quotes.length > 0) {
                // Refresh the remaining asset data in the background. Trade Republic
                // has already completed at this point, and unrelated currency/dividend
                // APIs must not keep the sync button in its loading state.
                void dispatch(assetsReducer.loadPricesAndDividends(undefined));
            }
            const cashRecords = result.cashRecords ?? [];
            const nextUnsupportedRecords = result.unsupportedRecords ?? [];
            const orderCount = result.openOrders?.orders.length ?? 0;
            const orderCoverage = result.openOrders?.coverage;
            const unassignedCount = result.openOrders ? assignTradeRepublicOpenOrders(result.openOrders.orders, assets).unassigned.length : 0;
            const orderMessage = result.openOrderError
                ? ` ${result.openOrderError}${result.openOrders ? ' Letzter Orderstand vom ' + formatSyncTime(result.openOrders.fetchedAt) + '.' : ''}`
                : result.openOrders ? orderCoverage?.ordersRead === 0
                    ? ` Trade Republic hat für ${orderCoverage.depots === 1 ? 'ein Depot' : `${orderCoverage.depots} Depots`} keine Orderdaten geliefert.`
                    : ` ${orderCount === 1 ? '1 offene Order' : `${orderCount} offene Orders`} abgerufen${unassignedCount ? `, davon ${unassignedCount} ohne eindeutige Asset-Zuordnung` : ''}.`
                : '';
            if (!result.records.length && !result.quotes.length && !cashRecords.length && !nextUnsupportedRecords.length && (!result.openOrders || result.openOrderError)) {
                throw new Error(`Keine importierbaren Transaktionen empfangen (${result.skipped} Buchungen übersprungen). Die bisherige Liste bleibt erhalten.${orderMessage}`);
            }
            // Persist before updating Redux so a renderer reload between both
            // operations cannot lose an otherwise successful broker response.
            const merged = [...pendingRecords];
            const counts = new Map<string, number>();
            for (const record of pendingRecords) {
                const key = recordMappingKey(record);
                counts.set(key, (counts.get(key) ?? 0) + 1);
            }
            const seen = new Map<string, number>();
            for (const record of result.records) {
                const key = recordMappingKey(record);
                const occurrence = (seen.get(key) ?? 0) + 1;
                seen.set(key, occurrence);
                if (occurrence > (counts.get(key) ?? 0)) merged.push(record);
            }
            if (merged.length) localStorage.setItem(pendingImportStorageKey, JSON.stringify(merged));
            else localStorage.removeItem(pendingImportStorageKey);
            dispatch(setPendingRecords(merged));
            setUnsupportedRecords(nextUnsupportedRecords);
            if (nextUnsupportedRecords.length > 0) localStorage.setItem(unsupportedImportStorageKey, JSON.stringify(nextUnsupportedRecords));
            else localStorage.removeItem(unsupportedImportStorageKey);
            const cashImport = await importTradeRepublicCash(cashRecords, sql => Promise.resolve(window.API.sendToDB(sql)));
            if (cashImport.imported > 0) await dispatch(cashReducer.loadCash());
            recordImportActivity();
            setTrPin('');
            setTrStatus({ runnerAvailable: true, hasSavedCredentials: rememberTr || !!trStatus?.hasSavedCredentials,
                lastSyncAt: result.lastSyncAt,
                storedBitcoinContractDocuments: trStatus?.storedBitcoinContractDocuments,
                contractDocumentsError: trStatus?.contractDocumentsError });
			const quoteMessage = result.quoteError
				? ` ${result.quoteError}${result.quotes.length ? ' Der letzte gespeicherte Trade-Republic-Kurs bleibt aktiv.' : ' Yahoo Finance bleibt als Kursquelle aktiv.'}`
				: ` ${result.quotes.length} Trade-Republic-Kurs(e) aktualisiert.`;
            setTrMessage(`${result.records.length} Transaktion(en) geladen${result.skipped ? `, ${result.skipped} nicht unterstützte Buchung(en) übersprungen` : ''}. ${cashImport.imported} Cash-Umsätze automatisch importiert${cashImport.existing ? `, ${cashImport.existing} bereits vorhanden` : ''}.${quoteMessage}${orderMessage}`);
        } catch (syncError) {
            setTrMessage(syncError instanceof Error ? syncError.message : 'Synchronisierung fehlgeschlagen.');
        } finally {
            setSyncingTr(false);
        }
    };

    const forgetTradeRepublicCredentials = async () => {
        await window.API.forgetTradeRepublicCredentials?.();
        setTrStatus(current => ({ runnerAvailable: current?.runnerAvailable ?? true, hasSavedCredentials: false, lastSyncAt: current?.lastSyncAt }));
        setTrMessage('Gespeicherte Zugangsdaten wurden gelöscht.');
    };

    const forgetTradeRepublicContractDocuments = async () => {
        try {
            if (!window.API.forgetTradeRepublicContractDocuments) throw new Error('Das Löschen der Vertragsunterlagen ist nicht verfügbar.');
            await window.API.forgetTradeRepublicContractDocuments();
            setTrStatus(current => current ? { ...current, storedBitcoinContractDocuments: 0, contractDocumentsError: undefined } : current);
            setTrMessage('Die lokal gespeicherten Bitcoin-/Krypto-Vertragsunterlagen wurden gelöscht. Bei der nächsten Risikoprüfung werden sie nicht mehr berücksichtigt.');
        } catch (error) {
            setTrMessage(error instanceof Error ? error.message : 'Die Vertragsunterlagen konnten nicht gelöscht werden.');
        }
    };

    const importRecord = async (record: typeof pendingRecords[number], assetID: number) => {
        if (record.type === 'IPO') {
            const result = await window.API.sendToDB(`UPDATE assets SET type = 'IPO', reserved_amount = ${record.totalAmount}, reserved_since = '${record.date}', is_watched = 0 WHERE ID = ${assetID}`);
            if (typeof result === 'string') throw new Error(result);
            return;
        }
        if (record.type === 'Dividend') {
            const sql = `INSERT INTO dividends (date, asset_ID, income) VALUES ('${record.date}', ${assetID}, ${record.totalAmount})`;
            const result = await window.API.sendToDB(sql);
            if (typeof result === 'string') throw new Error(result);
            return;
        }

        const mappedAsset = assets.find(asset => asset.ID === assetID);
        const isBond = mappedAsset?.type === 'Bond';
        const transactionValues = getImportTransactionValues(record, isBond);
        const type = record.type === 'Buy' ? 'Buy' : 'Sell';
        const sql = `INSERT INTO transactions (date, type, asset_ID, amount, price_per_share, fee, solidarity_surcharge, depot) VALUES ('${record.date}', '${type}', ${assetID}, ${transactionValues.shares}, ${transactionValues.pricePerShare}, ${record.fee}, ${record.tax}, 'Trade Republic')`;
        const result = await window.API.sendToDB(sql);
        if (typeof result === 'string') throw new Error(result);
        if (record.type === 'Buy' && mappedAsset?.type === 'IPO') {
            const allocationResult = await window.API.sendToDB(`UPDATE assets SET type = 'Stock', reserved_amount = 0, reserved_since = NULL, is_watched = 1 WHERE ID = ${assetID}`);
            if (typeof allocationResult === 'string') throw new Error(allocationResult);
        }
    };

    const reloadPortfolioData = async () => {
        await dispatch(assetsReducer.loadAssets(undefined));
        await dispatch(transactionsReducer.loadTransactions(undefined));
        await dispatch(dividendsReducer.loadDividends());
    };

    const handleImportOne = async (index: number) => {
        const record = pendingRecords[index];
        const assetID = record ? mappings[recordMappingKey(record)] : undefined;
        if (!record || !assetID || isDuplicate(record, assetID)) {
            setShowErrorAlert(true);
            return;
        }

        setImportingRecordIndex(index);
        try {
            await importRecord(record, assetID);
            recordImportActivity();
            await reloadPortfolioData();

            dispatch(setPendingRecords(pendingRecords.filter((_pendingRecord, oldIndex) => oldIndex !== index)));
        } catch (error) {
            console.error('Import failed:', error);
            setShowErrorAlert(true);
        } finally {
            setImportingRecordIndex(null);
        }
    };

    const handleImportAll = async () => {
        if (!importableCount) {
            setShowErrorAlert(true);
            return;
        }
        setImporting(true);
        try {
            const importedIndices = new Set<number>();
            for (let i = 0; i < pendingRecords.length; i++) {
                const record = pendingRecords[i];
                const assetID = mappings[recordMappingKey(record)];
                
                if (!assetID || isDuplicate(record, assetID)) continue;

                await importRecord(record, assetID);
                importedIndices.add(i);
                recordImportActivity();
            }

            await reloadPortfolioData();
            
            const remainingRecords = pendingRecords.filter((_record, index) => !importedIndices.has(index));
            dispatch(setPendingRecords(remainingRecords));
            setMappings(currentMappings => Object.fromEntries(
                remainingRecords
                    .map(record => recordMappingKey(record))
                    .filter(mappingKey => currentMappings[mappingKey] !== undefined)
                    .map(mappingKey => [mappingKey, currentMappings[mappingKey]])
            ));
            setShowSuccessAlert(true);
        } catch (e) {
            console.error('Import failed:', e);
            setShowErrorAlert(true);
        } finally {
            setImporting(false);
        }
    };

    return (
        <div 
            id="ImportRoute" 
            className="relative w-full h-full p-4 animate-in fade-in duration-500"
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
        >
            {isDragging && (
                <div className="absolute inset-4 z-50 flex flex-col items-center justify-center bg-blue-600/20 backdrop-blur-md border-2 border-dashed border-blue-400 rounded-2xl pointer-events-none animate-in zoom-in duration-300">
                    <Icon icon="cloud-upload" size={64} className="text-blue-400 mb-4" />
                    <H3 className="text-white">Drop PDFs here to import</H3>
                    <p className="text-blue-200">Release to start parsing Trade Republic documents</p>
                </div>
            )}
            <div className="import-header mb-8 flex justify-between items-center gap-4 flex-wrap">
                <div>
                    <H3 className="text-3xl font-bold bg-clip-text text-transparent bg-gradient-to-r from-blue-400 to-indigo-500">
                        Import Data
                    </H3>
                    <p className="text-gray-400 font-medium">Upload your Trade Republic PDFs to sync your transactions.</p>
                </div>
                <div className="flex gap-2">
                    <Button 
                        icon="document-open" 
                        large 
                        intent={Intent.PRIMARY} 
                        onClick={handleSelectFiles}
                        className="glass-button"
                    >
                        Select PDFs
                    </Button>
                    {pendingRecords.length > 0 && (
                        <Button 
                            icon="cloud-upload" 
                            large 
                            intent={Intent.SUCCESS} 
                            onClick={handleImportAll}
                            loading={importing}
                            className="glass-button"
                        >
                            {importableCount} importieren
                        </Button>
                    )}
                </div>
            </div>

            <Card className="glass-card mb-6 p-5">
                <div className="flex flex-wrap justify-between gap-4">
                    <div className="import-sync-description flex-1">
                        <H3 className="m-0 mb-1 text-lg">Trade Republic automatisch synchronisieren</H3>
                        <p className="text-xs text-gray-400" data-testid="trade-republic-last-sync">Letzter erfolgreicher Sync: {formatSyncTime(trStatus?.lastSyncAt) ?? 'noch nicht'}</p>
                        <p className="text-gray-400 mb-4">FinPal lädt die strukturierten Umsatzdaten über den lokalen pytr-Client. Gutschriften, Zinsen und Steuererstattungen werden automatisch im Cash Management ergänzt.</p>
                        {!!trStatus?.storedBitcoinContractDocuments || !!trStatus?.contractDocumentsError ? <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded border border-white/10 p-2 text-xs text-gray-300" data-testid="stored-tr-contract-documents">
                            <span>{trStatus.contractDocumentsError || `${trStatus.storedBitcoinContractDocuments ?? 0} passende Vertrags-PDF(s) lokal gespeichert`}</span>
                            <Button small minimal intent={Intent.DANGER} disabled={syncingTr} onClick={forgetTradeRepublicContractDocuments}>
                                Lokale PDFs löschen
                            </Button>
                        </div> : null}
                        {trStatus?.runnerAvailable === false && <Callout intent={Intent.WARNING}>Diese Funktion wird derzeit nur unter Windows x64 unterstützt.</Callout>}
                        {trStatus?.runnerAvailable && <p className="text-xs text-gray-500">Die benötigte Laufzeitkomponente wird beim ersten Start automatisch und geprüft eingerichtet.</p>}
                        {trMessage && <Callout className="mt-3" intent={trMessage.includes('fehl') || trMessage.includes('Bitte Telefonnummer') ? Intent.DANGER : Intent.PRIMARY}>{trMessage}</Callout>}
                    </div>
                    <div className="w-full max-w-md space-y-3">
                        {!trStatus?.hasSavedCredentials && (
                            <>
                                <input aria-label="Trade Republic Telefonnummer" type="tel" placeholder="Telefonnummer, z. B. +491701234567" value={trPhone} onChange={event => setTrPhone(event.target.value)} className="w-full bg-gray-900 border border-gray-600 rounded px-3 py-2" />
                                <input aria-label="Trade Republic PIN" type="password" placeholder="PIN" value={trPin} onChange={event => setTrPin(event.target.value)} className="w-full bg-gray-900 border border-gray-600 rounded px-3 py-2" />
                                <label className="flex items-center gap-2 text-sm text-gray-300">
                                    <input type="checkbox" checked={rememberTr} onChange={event => setRememberTr(event.target.checked)} />
                                    Lokal mit Windows-DPAPI verschlüsselt speichern
                                </label>
                            </>
                        )}
                        <div className="flex gap-2 justify-end flex-wrap">
                            {trStatus?.hasSavedCredentials && <Button minimal intent={Intent.DANGER} onClick={forgetTradeRepublicCredentials}>Zugangsdaten löschen</Button>}
                            <Button icon="refresh" intent={Intent.SUCCESS} loading={syncingTr} disabled={syncingTr || !pendingCacheReady} onClick={handleTradeRepublicSync}>
                                Jetzt synchronisieren
                            </Button>
                        </div>
                    </div>
                </div>
            </Card>

            {unsupportedRecords.length > 0 && (
                <Card className="glass-card mb-6 p-5 unsupported-records-card">
                    <details>
                        <summary className="unsupported-records-summary">
                            <span className="flex items-center gap-2">
                                <Icon icon="warning-sign" intent={Intent.WARNING} />
                                <strong>{unsupportedRecords.length} nicht unterstützte {unsupportedRecords.length === 1 ? 'Buchung' : 'Buchungen'} prüfen</strong>
                            </span>
                            <span className="text-sm text-gray-400">Nicht automatisch importiert</span>
                        </summary>
                        <div className="flex justify-between items-start gap-3 flex-wrap mt-4 mb-3">
                            <p className="text-sm text-gray-400 m-0 max-w-3xl">Diese Buchungen wurden nicht verändert oder importiert. Prüfe den angegebenen Grund und gleiche sie bei Bedarf direkt mit Trade Republic ab.</p>
                            <Button
                                icon="trash"
                                minimal
                                intent={Intent.DANGER}
                                onClick={() => {
                                    setUnsupportedRecords([]);
                                    localStorage.removeItem(unsupportedImportStorageKey);
                                }}
                            >
                                Prüfliste löschen
                            </Button>
                        </div>
                        <div className="unsupported-records-scroll">
                            <HTMLTable striped className="unsupported-records-table">
                                <thead><tr><th>Datum</th><th>Typ</th><th>Beschreibung</th><th>ISIN</th><th className="text-right">Betrag</th><th>Prüfgrund</th></tr></thead>
                                <tbody>
                                    {unsupportedRecords.map((record, index) => (
                                        <tr key={`${record.date ?? 'unknown'}-${record.type ?? 'unknown'}-${index}`}>
                                            <td className="text-nowrap">{record.date ?? '–'}</td>
                                            <td>{record.type ?? '–'}</td>
                                            <td>{record.description ?? record.sourcePreview ?? '–'}</td>
                                            <td className="font-mono text-sm text-nowrap">{record.isin ?? '–'}</td>
                                            <td className="font-mono text-right text-nowrap">{record.amount === undefined ? '–' : `${record.amount.toFixed(2)} €`}</td>
                                            <td><Tag intent={Intent.WARNING} minimal>{record.reason}</Tag></td>
                                        </tr>
                                    ))}
                                </tbody>
                            </HTMLTable>
                        </div>
                    </details>
                </Card>
            )}

            {isLoading ? (
                <div className="flex flex-col items-center justify-center h-64">
                    <Spinner size={50} />
                    <p className="mt-4 text-gray-400">Parsing documents...</p>
                </div>
            ) : pendingRecords.length === 0 ? (
                <Card className="glass-card flex flex-col items-center justify-center p-12 text-center">
                    <NonIdealState
                        icon="document"
                        title="No files selected"
                        description="Select one or more Trade Republic PDF statements to begin the import process."
                        action={<Button icon="plus" text="Add Files" onClick={handleSelectFiles} />}
                    />
                </Card>
            ) : (
                <div className="space-y-4">
                    {error && <Callout intent={Intent.DANGER} icon="error" title="Error">{error}</Callout>}
                    
                    <Card className="glass-card p-0 overflow-hidden">
                        <div className="p-4 border-b border-white/5 bg-white/5 flex items-center justify-between gap-3 flex-wrap">
                            <H3 className="m-0 text-sm font-bold uppercase tracking-wider text-gray-300">Review Transactions</H3>
                            <Button
                                small
                                minimal
                                icon={showDuplicates ? 'eye-off' : 'eye-open'}
                                active={!showDuplicates}
                                disabled={duplicateCount === 0}
                                onClick={() => setShowDuplicates(value => !value)}
                            >
                                {showDuplicates ? `Bereits importierte ausblenden (${duplicateCount})` : `Bereits importierte einblenden (${duplicateCount})`}
                            </Button>
                        </div>
                        <div className="import-table-scroll" tabIndex={0} role="region" aria-label="Importierte Transaktionen prüfen">
                        <HTMLTable interactive striped className="import-table w-full text-left">
                            <thead>
                                <tr>
                                    <th>Date</th>
                                    <th>Type</th>
                                    <th>ISIN</th>
                                    <th>Asset (from PDF)</th>
                                    <th>Mapped To</th>
                                    <th style={{ textAlign: 'right' }}>Shares</th>
                                    <th style={{ textAlign: 'right' }}>Price</th>
                                    <th style={{ textAlign: 'right' }}>Fee</th>
                                    <th style={{ textAlign: 'right' }}>Tax</th>
                                    <th style={{ textAlign: 'right' }}>Total</th>
                                    <th></th>
                                </tr>
                            </thead>
                            <tbody>
                                {pendingRecords.map((record, index) => ({ record, index }))
                                    .filter(({ record }) => showDuplicates || !isDuplicate(record, mappings[recordMappingKey(record)]))
                                    .map(({ record, index }) => {
                                    const mappingKey = recordMappingKey(record);
                                    const mappedAsset = assets.find(a => a.ID === mappings[mappingKey]);
                                    const isAutoMatched = !!mappedAsset;
                                    const previewValues = getImportTransactionValues(record, mappedAsset?.type === 'Bond');
                                    
                                    // Duplicate Detection
                                    const assetID = mappings[mappingKey];
                                    const duplicate = isDuplicate(record, assetID);

                                    return (
                                        <tr key={index} className={duplicate ? "bg-orange-500/10 border-l-4 border-orange-500/50" : ""}>
                                            <td className="p-3 text-gray-400 font-mono text-sm">
                                                <div className="flex flex-col gap-1 items-start text-nowrap">
                                                    {record.date}
                                                    {duplicate && (
                                                        <Tag 
                                                            intent={Intent.WARNING} 
                                                            minimal 
                                                            round 
                                                            large
                                                            className="animate-pulse shadow-sm"
                                                        >
                                                            <Icon icon="duplicate" size={10} className="mr-1" />
                                                            BEREITS IMPORTIERT
                                                        </Tag>
                                                    )}
                                                </div>
                                            </td>
                                            <td>
                                                <Tag 
                                                    intent={record.type === 'Buy' ? Intent.SUCCESS : record.type === 'Sell' ? Intent.DANGER : Intent.PRIMARY}
                                                    minimal
                                                    round
                                                >
                                                    {record.type}
                                                </Tag>
                                            </td>
                                            <td className="text-gray-400 font-mono text-sm">{record.isin}</td>
                                            <td className="font-semibold text-white">{record.assetName}</td>
                                            <td>
                                                <div className="flex items-center gap-2">
                                                    <Tag
                                                        intent={isAutoMatched ? Intent.SUCCESS : Intent.WARNING}
                                                        minimal
                                                        icon={isAutoMatched ? 'tick-circle' : 'warning-sign'}
                                                        title={isAutoMatched ? 'Asset zugeordnet' : 'Zuordnung fehlt'}
                                                    />
                                                    <select
                                                        aria-label="Asset-Zuordnung ändern"
                                                        value={mappings[mappingKey] || ''}
                                                        className="bg-gray-800 border border-gray-600 rounded text-xs p-1"
                                                        onChange={(e) => handleAssetMappingChange(mappingKey, e.target.value)}
                                                    >
												<option value="">No asset selected</option>
                                                        {sortedAssets.map(a => <option key={a.ID} value={a.ID}>{a.name}</option>)}
                                                    </select>
                                                    {!isAutoMatched && (
                                                        <Button 
                                                            icon="plus" 
                                                            minimal 
                                                            small 
                                                            intent={Intent.PRIMARY}
                                                            onClick={() => {
                                                                dispatch(assetCreationReducer.prefillFromISIN({ isin: record.isin, fallbackName: record.assetName, type: record.type === 'IPO' ? 'IPO' : 'Stock' }));
                                                                dispatch(appStateReducer.setAssetOverlayType(appStateReducer.AssetOverlayType.NEW));
                                                                dispatch(appStateReducer.setShowAssetOverlay(true));
                                                            }}
                                                        >
                                                            Create
                                                        </Button>
                                                    )}
                                                </div>
                                            </td>
                                            <td style={{ textAlign: 'right' }} className="font-mono text-blue-300">{previewValues.shares ? previewValues.shares.toFixed(6) : '-'}</td>
                                            <td style={{ textAlign: 'right' }} className="font-mono text-gray-300 text-nowrap">{previewValues.pricePerShare ? previewValues.pricePerShare.toFixed(2) + ' €' : '-'}</td>
                                            <td style={{ textAlign: 'right' }} className="font-mono text-orange-300 text-nowrap">{record.fee ? record.fee.toFixed(2) + ' €' : '0,00 €'}</td>
                                            <td style={{ textAlign: 'right' }} className="font-mono text-red-300 text-nowrap">{record.tax ? record.tax.toFixed(2) + ' €' : '0,00 €'}</td>
                                            <td style={{ textAlign: 'right' }} className="font-bold text-white font-mono text-nowrap">{record.totalAmount.toFixed(2)} €</td>
                                            <td className="text-right">
                                                <div className="flex justify-end gap-1">
                                                    {!duplicate && (
                                                        <Button
                                                            icon={assetID ? 'cloud-upload' : 'warning-sign'}
                                                            text={assetID ? 'Importieren' : 'Zuordnung fehlt'}
                                                            title={!assetID ? 'Zuerst Asset zuordnen' : 'Einzeln importieren'}
                                                            intent={assetID ? Intent.SUCCESS : Intent.NONE}
                                                            small
                                                            loading={importingRecordIndex === index}
                                                            disabled={importing || importingRecordIndex !== null || !assetID}
                                                            onClick={() => handleImportOne(index)}
                                                            className={assetID
                                                                ? 'w-36 justify-center font-semibold'
                                                                : 'w-36 justify-center font-semibold !bg-gray-700 !text-gray-400 !border-gray-600 disabled:opacity-70'
                                                            }
                                                        />
                                                    )}
                                                    <Button
                                                        icon="trash"
                                                        intent={Intent.DANGER}
                                                        minimal
                                                        disabled={importing || importingRecordIndex !== null}
                                                        onClick={() => dispatch(removeRecord(index))}
                                                    />
                                                </div>
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </HTMLTable>
                        </div>
                    </Card>
                </div>
            )}

            <Alert
                isOpen={showSuccessAlert}
                onClose={() => setShowSuccessAlert(false)}
                intent={Intent.SUCCESS}
                icon="tick-circle"
                confirmButtonText="Great!"
                className="glass-card !p-8"
            >
                <div className="text-center py-4">
                    <H3 className="text-emerald-400 mb-2">Import Successful</H3>
                    <p className="text-gray-300">Your Trade Republic transactions have been successfully added to your portfolio.</p>
                </div>
            </Alert>

            <Alert
                isOpen={showErrorAlert}
                onClose={() => setShowErrorAlert(false)}
                intent={Intent.DANGER}
                icon="error"
                confirmButtonText="Dismiss"
                className="glass-card !p-8"
            >
                <div className="text-center py-4">
                    <H3 className="text-red-400 mb-2">Import Failed</H3>
                    <p className="text-gray-300">Something went wrong while importing your transactions. Please check the console for logs.</p>
                </div>
            </Alert>
            <CreateAndEditAssetOverlay />
        </div>
    );
}
