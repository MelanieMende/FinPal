import fs from 'node:fs';
import path from 'node:path';
import type { AnalysisSource } from './portfolioAnalysis';
import { filterOnlineResearchSources, type buildResearchSecurities } from './portfolioResearch';
import type { OnlineSourceVersion } from './onlineSourceVersion';

export type CachedResearch = {
  text: string;
  sources: AnalysisSource[];
  fetchedAt: number;
  inputFingerprint?: string;
  sourceEvaluationIssue?: string;
  verifiedMarketHistory?: true;
  verifiedFundProfile?: true;
  sourceVersions?: Record<string, OnlineSourceVersion>;
};
export const RESEARCH_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const RESEARCH_POLICY = 'forecast-currency-evidence-v4';
const fresh = (timestamp: number, now: number) => Number.isFinite(timestamp) && timestamp <= now && now - timestamp < RESEARCH_CACHE_TTL_MS;

/** Stores research across restarts. Lookup requires freshness or a matching input fingerprint. */
export class PortfolioResearchCache {
  private readonly entries = new Map<string, CachedResearch>();
  constructor(private readonly file: string, private readonly capacity = 200) {
    try {
      if (fs.statSync(file).size > 20_000_000) return;
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (saved.version !== 1 || !Array.isArray(saved.entries)) return;
      for (const entry of saved.entries.slice(-this.capacity)) {
        if (!Array.isArray(entry) || entry.length !== 2) continue;
        const [key, value] = entry;
        let acceptsEmptySources = false;
        try {
          const input = JSON.parse(key);
          acceptsEmptySources = input.provider === 'deterministic-online' || input.scope === 'semantic-online' || input.scope === 'semantic-online-source';
        } catch { /* Legacy keys remain readable if sourced. */ }
        if (typeof key !== 'string' || !value || typeof value.text !== 'string' || !value.text.trim()
          || typeof value.fetchedAt !== 'number' || !Number.isFinite(value.fetchedAt) || value.fetchedAt > Date.now()
          || !Array.isArray(value.sources) || (!value.sources.length && !acceptsEmptySources) || !value.sources.every((source: AnalysisSource) => {
            if (!source || typeof source.title !== 'string' || typeof source.url !== 'string') return false;
            try { const url = new URL(source.url); return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password; }
            catch { return false; }
          })) continue;
        this.entries.set(key, value);
      }
    } catch { /* Missing or damaged cache must not prevent startup. */ }
  }
  get(key: string): CachedResearch | undefined {
    const value = this.entries.get(key);
    if (value && fresh(value.fetchedAt, Date.now())) return value;
    return undefined;
  }
  getMatchingInput(key: string, fingerprint: string): CachedResearch | undefined {
    const value = this.entries.get(key);
    return value?.inputFingerprint === fingerprint ? value : undefined;
  }
  findForSecurity(security: ReturnType<typeof buildResearchSecurities>[number], includeDiscovery = false, provider?: string, includeStale = false): CachedResearch | undefined {
    let latest: CachedResearch | undefined;
    for (const [key, value] of this.entries) {
      if (!includeStale && !fresh(value.fetchedAt, Date.now())) continue;
      try {
        const input = JSON.parse(key);
        if (input.researchPolicy === RESEARCH_POLICY && (includeDiscovery || input.provider !== 'deterministic-online')
          && (!provider || input.provider === provider) && Array.isArray(input.securities)
          && input.securities.some((item: unknown) => JSON.stringify(item) === JSON.stringify(security))
          && (!latest || value.fetchedAt > latest.fetchedAt)) latest = value;
      } catch { /* Ignore unrelated or malformed legacy keys. */ }
    }
    return latest && filterOnlineResearchSources(security.isin, latest);
  }
  set(key: string, value: CachedResearch): void {
    this.entries.delete(key);
    if (this.entries.size >= this.capacity) this.entries.delete(this.entries.keys().next().value);
    this.entries.set(key, value);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = this.file + '.tmp';
    try {
      fs.writeFileSync(temporary, JSON.stringify({ version: 1, entries: [...this.entries] }), { mode: 0o600 });
      fs.renameSync(temporary, this.file);
    } finally {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
  }
  clear(): void {
    this.entries.clear();
    if (fs.existsSync(this.file)) fs.unlinkSync(this.file);
  }
}
