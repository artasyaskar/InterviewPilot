import type { OllamaResponse, GenerationMetrics } from '../../shared/types';

interface CacheEntry {
  question: string;
  response: OllamaResponse;
  timestamp: number;
}

export class ResponseCache {
  private cache: CacheEntry[] = [];
  private maxEntries = 50;

  /**
   * Get cached response if query is highly similar (> 90% similarity)
   */
  get(question: string): { response: OllamaResponse; metrics: GenerationMetrics } | null {
    const qClean = this.cleanString(question);
    if (!qClean) return null;

    let bestEntry: CacheEntry | null = null;
    let bestSimilarity = 0;

    for (const entry of this.cache) {
      const entryClean = this.cleanString(entry.question);
      const similarity = this.getSimilarity(qClean, entryClean);

      if (similarity > 0.9 && similarity > bestSimilarity) {
        bestSimilarity = similarity;
        bestEntry = entry;
      }
    }

    if (bestEntry) {
      console.log(`[Response Cache] HIT for: "${question}" (similarity: ${(bestSimilarity * 100).toFixed(1)}%)`);
      const metrics: GenerationMetrics = {
        promptSize: 0,
        retrievedChunksCount: 0,
        retrievalTimeMs: 0,
        generationTimeMs: 0,
        totalTimeMs: 20, // Instant return simulation
        cacheHit: true
      };
      
      return {
        response: { ...bestEntry.response, metrics },
        metrics
      };
    }

    return null;
  }

  /**
   * Set cache entry
   */
  set(question: string, response: OllamaResponse): void {
    if (!question.trim()) return;

    // Remove duplicates or old entries of the same query
    this.cache = this.cache.filter(c => this.getSimilarity(this.cleanString(c.question), this.cleanString(question)) < 0.95);

    this.cache.push({
      question,
      response,
      timestamp: Date.now()
    });

    // Enforce size limit (FIFO)
    if (this.cache.length > this.maxEntries) {
      this.cache.shift();
    }
  }

  /** Clear cached entries when starting a new conversation thread */
  clear(): void {
    this.cache = [];
  }

  private cleanString(str: string): string {
    return str.trim().toLowerCase().replace(/[^a-z0-9\s]/g, '');
  }

  private getSimilarity(a: string, b: string): number {
    const distance = this.getLevenshteinDistance(a, b);
    const maxLength = Math.max(a.length, b.length);
    if (maxLength === 0) return 1.0;
    return 1.0 - distance / maxLength;
  }

  private getLevenshteinDistance(a: string, b: string): number {
    const tmp = [];
    let i, j;
    if (a.length === 0) return b.length;
    if (b.length === 0) return a.length;
    
    for (i = 0; i <= a.length; i++) tmp[i] = [i];
    for (j = 0; j <= b.length; j++) tmp[0][j] = j;
    
    for (i = 1; i <= a.length; i++) {
      for (j = 1; j <= b.length; j++) {
        tmp[i][j] = Math.min(
          tmp[i - 1][j] + 1,
          tmp[i][j - 1] + 1,
          tmp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
        );
      }
    }
    return tmp[a.length][b.length];
  }
}
