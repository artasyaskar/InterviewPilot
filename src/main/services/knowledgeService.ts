import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { PDFParse } from 'pdf-parse';
import type { Profile, Settings } from '../../shared/types';
import { LocalEmbeddingService } from './localEmbeddingService';

export type RagChunkDomain = 'frontend' | 'software_ai' | 'hardware_space' | 'general';

export interface KnowledgeChunk {
  id: string;
  source:
    | 'resume'
    | 'linkedin'
    | 'project'
    | 'star_story'
    | 'career_goals'
    | 'skills_matrix'
    | 'my_data_myself'
    | 'my_data_portfolio'
    | 'my_data_resume';
  content: string;
  contentHash?: string;
  embedding?: number[];
  meta?: {
    section?: string;
    sourceFile?: string;
    factStatus?: string;
    privacy?: 'professional' | 'personal';
    domain?: RagChunkDomain;
    name?: string;
    tags?: string[];
    tech?: string[];
    [key: string]: any;
  };
}

export interface RagSearchOptions {
  domain?: string;
  activeProject?: string;
}

export type RagRetrievalMode = 'hybrid_bm25_minilm' | 'hybrid_bm25_ollama' | 'lexical_bm25_only';

export class KnowledgeService {
  private dataPath: string;
  private chunks: KnowledgeChunk[] = [];
  private ollamaUrl = 'http://localhost:11434';
  private modelName = 'llama3.2:3b';
  private isOllamaEmbeddingEnabled = false;
  private localEmbedding = new LocalEmbeddingService();
  private retrievalMode: RagRetrievalMode = 'lexical_bm25_only';

  constructor(dataDir: string) {
    this.dataPath = path.join(dataDir, 'knowledge_base.json');
    this.loadIndex();
    this.recomputeRetrievalMode();
  }

  configure(settings: Partial<Settings>) {
    this.ollamaUrl = settings.ollamaUrl || 'http://localhost:11434';
    this.modelName = settings.modelName || 'llama3.2:3b';
    this.isOllamaEmbeddingEnabled = settings.aiProvider === 'ollama';
    this.localEmbedding.configure(settings.pythonPath);
    this.recomputeRetrievalMode();
  }

  private hashContent(content: string): string {
    return crypto.createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 16);
  }

  private recomputeRetrievalMode(): void {
    const miniCount = this.chunks.filter(
      (c) => Array.isArray(c.embedding) && c.embedding.length === 384
    ).length;
    if (miniCount > 0 && miniCount === this.chunks.length) {
      this.retrievalMode = 'hybrid_bm25_minilm';
    } else if (
      this.isOllamaEmbeddingEnabled &&
      this.chunks.some((c) => Array.isArray(c.embedding) && c.embedding.length > 0)
    ) {
      this.retrievalMode = 'hybrid_bm25_ollama';
    } else {
      this.retrievalMode = 'lexical_bm25_only';
    }
  }

  getRetrievalMeta(): {
    ragMode: RagRetrievalMode;
    embeddingModel: string;
    ragCoverage: { embedded: number; total: number };
  } {
    const total = this.chunks.length;
    const embedded =
      this.retrievalMode === 'hybrid_bm25_minilm'
        ? this.chunks.filter((c) => Array.isArray(c.embedding) && c.embedding.length === 384).length
        : this.retrievalMode === 'hybrid_bm25_ollama'
        ? this.chunks.filter((c) => Array.isArray(c.embedding) && c.embedding.length > 0).length
        : 0;
    return {
      ragMode: this.retrievalMode,
      embeddingModel:
        this.retrievalMode === 'hybrid_bm25_minilm'
          ? this.localEmbedding.getModelName()
          : this.retrievalMode === 'hybrid_bm25_ollama'
          ? this.modelName
          : 'none (BM25 lexical)',
      ragCoverage: { embedded, total },
    };
  }

  dispose(): void {
    this.localEmbedding.dispose();
  }

  private loadIndex() {
    try {
      if (fs.existsSync(this.dataPath)) {
        this.chunks = JSON.parse(fs.readFileSync(this.dataPath, 'utf8'));
        for (const chunk of this.chunks) {
          if (!chunk.meta) chunk.meta = {};
          if (!chunk.meta.domain) {
            chunk.meta.domain = this.classifyChunkDomain(
              chunk.meta.section || chunk.meta.name || '',
              chunk.meta.sourceFile || '',
              chunk.content
            );
          }
        }
      }
    } catch (e) {
      console.error('[Knowledge Base] Failed to load index:', e);
      this.chunks = [];
    }
  }

  private classifyChunkDomain(section: string, sourceFile: string, content: string): RagChunkDomain {
    const fileLower = (sourceFile || '').toLowerCase();
    const secLower = (section || '').toLowerCase();
    const textLower = `${section}\n${content}`.toLowerCase();

    if (fileLower.includes('space_embedded')) return 'hardware_space';
    if (fileLower.includes('software_ai')) return 'software_ai';

    const hardwareScore = (
      textLower.match(
        /\b(cubesat|resolve\s*3u|esp32|lora\s*sx1276|bladerf|rtl-?sdr|tdoa|mlx90640|nanosat|mpu6050|self-balancing|lead-lag|suparco|modulation\s+classif|radioml|embedded\s+and\s+hardware|rf,\s*sdr|robotics,\s*and\s+aerospace)\b/gi
      ) || []
    ).length;

    const softwareScore = (
      textLower.match(
        /\b(opportunity\s*os|next\.?js|react\b|tailwind|aegis\s*flow|grid\s*pulse|fastapi|harbor|saas-auth|postgres|redis|graphql|bible-ai|orbit\s*zero|webxr|three\.js|tictacgame|afternet|ble\s+gatt|backend\s+and\s+apis|frontend\s+and\s+web)\b/gi
      ) || []
    ).length;

    const frontendSignal = /\b(next\.?js|react\b|tailwind|three\.js|webxr|orbit\s*zero|tictacgame|controlverse|frontend)\b/i.test(
      `${secLower}\n${textLower.slice(0, 500)}`
    );

    if (/which project to use|concise professional|verified public profiles|hackathon and competition portfolio/i.test(secLower)) {
      return 'general';
    }
    if (/career\s*goals|star\s*story|identity\s+and\s+education|personal\s+motivation|ambiguities/i.test(secLower)) {
      return 'general';
    }
    if (hardwareScore >= 2 && hardwareScore > softwareScore) return 'hardware_space';
    if (frontendSignal && softwareScore >= hardwareScore) return 'frontend';
    if (softwareScore >= 1) return 'software_ai';
    if (hardwareScore >= 1) return 'hardware_space';
    return 'general';
  }

  private saveIndex() {
    try {
      const dir = path.dirname(this.dataPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(this.dataPath, JSON.stringify(this.chunks, null, 2), 'utf8');
    } catch (e) {
      console.error('[Knowledge Base] Failed to save index:', e);
    }
  }

  /**
   * Ingest and parse personal knowledge files in `my_data/`:
   * - `myself_updated.txt` (or `myself.txt` fallback): Section-aware chunking with factStatus & privacy tags.
   * - `SYNCED_GITHUB_DEVPOST_PORTFOLIO.md`: Header-aware repo-verified dossier chunking.
   * - ALL `.pdf` resumes (Software/AI + Space/Embedded).
   * - Explicitly EXCLUDES build guides (`RAG_INTERVIEW_ASSISTANT_BUILD_GUIDE.md`, `README.md`) to prevent spec leakage.
   */
  async syncMyDataFolder(myDataDir: string): Promise<KnowledgeChunk[]> {
    const myDataChunks: KnowledgeChunk[] = [];
    if (!fs.existsSync(myDataDir)) {
      return myDataChunks;
    }

    try {
      const files = fs.readdirSync(myDataDir);

      // 1. Authoritative personal dossier: myself_updated.txt (fallback myself.txt)
      const myselfFile =
        files.find((f) => f.toLowerCase() === 'myself_updated.txt') ||
        files.find((f) => f.toLowerCase() === 'myself.txt');

      if (myselfFile) {
        const filePath = path.join(myDataDir, myselfFile);
        const content = fs.readFileSync(filePath, 'utf8');
        const sections = content.split(/={20,}\s*(\d+\.?\s*[^\r\n=]+)\s*={20,}/);

        if (sections.length > 1) {
          for (let i = 1; i < sections.length; i += 2) {
            const sectionTitle = sections[i].trim().replace(/\s+/g, ' ');
            const sectionBody = sections[i + 1]?.trim() || '';
            if (!sectionBody) continue;

            const isSection2 = /^2\./.test(sectionTitle) && /motivation|values|working style/i.test(sectionTitle);
            const factStatus = this.inferFactStatus(sectionTitle, sectionBody);

            if (isSection2) {
              const paragraphs = sectionBody
                .split(/\r?\n\s*\r?\n/)
                .map((p) => p.trim())
                .filter(Boolean);
              const faithParagraphs: string[] = [];
              const professionalParagraphs: string[] = [];

              for (const para of paragraphs) {
                if (
                  /\b(christian\s+faith|keeping\s+god\s+first|staying\s+close\s+to\s+christ|grace\s+of\s+god|faith\s+is\s+personal)\b/i.test(
                    para
                  )
                ) {
                  faithParagraphs.push(para);
                } else {
                  professionalParagraphs.push(para);
                }
              }

              if (faithParagraphs.length > 0) {
                const faithText = faithParagraphs.join('\n\n');
                myDataChunks.push({
                  id: `mydata_myself_${i}_faith`,
                  source: 'my_data_myself',
                  content: `[${sectionTitle} - Personal Faith | status=${factStatus}]\n${faithText}`,
                  meta: {
                    section: `${sectionTitle} (Personal Faith)`,
                    subPart: 1,
                    sourceFile: myselfFile,
                    factStatus,
                    privacy: 'personal',
                  },
                });
              }

              if (professionalParagraphs.length > 0) {
                const profBody = professionalParagraphs.join('\n\n');
                const profParts = profBody.length <= 1050 ? [profBody] : this.chunkText(profBody, 380, 70);
                profParts.forEach((chunkText, subIdx) => {
                  myDataChunks.push({
                    id: `mydata_myself_${i}_work_${subIdx}`,
                    source: 'my_data_myself',
                    content: `[${sectionTitle} - Working Style | status=${factStatus}]\n${chunkText}`,
                    meta: {
                      section: `${sectionTitle} (Working Style)`,
                      subPart: subIdx + 1,
                      sourceFile: myselfFile,
                      factStatus,
                      privacy: 'professional',
                    },
                  });
                });
              }
              continue;
            }

            const isPersonal = /faith/i.test(sectionTitle);
            const parts =
              sectionBody.length <= 1050 ? [sectionBody] : this.chunkText(sectionBody, 380, 70);

            parts.forEach((chunkText, subIdx) => {
              myDataChunks.push({
                id: `mydata_myself_${i}_${subIdx}`,
                source: 'my_data_myself',
                content: `[${sectionTitle} | status=${factStatus}]\n${chunkText}`,
                meta: {
                  section: sectionTitle,
                  subPart: subIdx + 1,
                  sourceFile: myselfFile,
                  factStatus,
                  privacy: isPersonal ? 'personal' : 'professional',
                },
              });
            });
          }
        }
      }

      // 2. Synced GitHub / Devpost Portfolio Dossier
      const portfolioFile = files.find(
        (f) => f.toLowerCase() === 'synced_github_devpost_portfolio.md'
      );
      if (portfolioFile) {
        const text = fs.readFileSync(path.join(myDataDir, portfolioFile), 'utf8').trim();
        const mdSections = text.split(/\n(?=###?\s+)/);
        mdSections.forEach((sec, idx) => {
          const clean = sec.trim();
          if (!clean) return;
          const titleMatch = clean.match(/^###?\s+([^\r\n]+)/);
          const secTitle = titleMatch ? titleMatch[1].trim() : `Portfolio Part ${idx + 1}`;
          const parts = clean.length <= 1050 ? [clean] : this.chunkText(clean, 380, 60);
          parts.forEach((p, subIdx) => {
            myDataChunks.push({
              id: `mydata_portfolio_${idx}_${subIdx}`,
              source: 'my_data_portfolio',
              content: `[GitHub/Devpost Verified: ${secTitle}]\n${p}`,
              meta: {
                section: secTitle,
                sourceFile: portfolioFile,
                factStatus: 'repo_verified',
                privacy: 'professional',
              },
            });
          });
        });
      }

      // 3. Parse ALL PDF resumes in my_data/ (Software/AI AND Space/Embedded)
      const pdfFiles = files.filter((f) => f.toLowerCase().endsWith('.pdf'));
      for (const resumePdf of pdfFiles) {
        try {
          const pdfPath = path.join(myDataDir, resumePdf);
          const dataBuffer = fs.readFileSync(pdfPath);
          const parser = new PDFParse({ data: new Uint8Array(dataBuffer) });
          const textResult = await parser.getText();
          await parser.destroy();

          if (textResult?.text?.trim()) {
            const pdfChunks = this.chunkText(textResult.text.trim(), 340, 60);
            const safeId = resumePdf.replace(/[^a-zA-Z0-9]/g, '_');
            pdfChunks.forEach((chunkText, idx) => {
              myDataChunks.push({
                id: `mydata_pdf_${safeId}_${idx}`,
                source: 'my_data_resume',
                content: `[Resume: ${resumePdf} Part ${idx + 1}]\n${chunkText}`,
                meta: {
                  section: resumePdf,
                  sourceFile: resumePdf,
                  factStatus: 'confirmed_record',
                  privacy: 'professional',
                },
              });
            });
          }
        } catch (pdfErr) {
          console.error(`[Knowledge Base] Failed to parse PDF ${resumePdf}:`, pdfErr);
        }
      }

      // 4. Other custom .txt / .md files — explicitly EXCLUDE architecture build guides
      const excludedFiles = new Set([
        'myself.txt',
        'myself_updated.txt',
        'synced_github_devpost_portfolio.md',
        'rag_interview_assistant_build_guide.md',
        'readme.md',
      ]);

      for (const file of files) {
        const lower = file.toLowerCase();
        if (excludedFiles.has(lower) || lower.endsWith('.pdf')) continue;
        if (lower.endsWith('.txt') || lower.endsWith('.md')) {
          const text = fs.readFileSync(path.join(myDataDir, file), 'utf8').trim();
          if (text) {
            const fileChunks = this.chunkText(text, 360, 60);
            fileChunks.forEach((cText, idx) => {
              myDataChunks.push({
                id: `mydata_custom_${file.replace(/[^a-zA-Z0-9]/g, '_')}_${idx}`,
                source: 'my_data_myself',
                content: `[Document: ${file}]\n${cText}`,
                meta: {
                  sourceFile: file,
                  factStatus: 'user_reported',
                  privacy: 'professional',
                },
              });
            });
          }
        }
      }

      console.log(
        `[Knowledge Base] Ingested ${myDataChunks.length} grounded chunks from my_data/ (${pdfFiles.length} PDFs, build guide excluded).`
      );
    } catch (e) {
      console.error('[Knowledge Base] Failed reading my_data folder:', e);
    }

    return myDataChunks;
  }

  private inferFactStatus(title: string, body: string): string {
    const titleLower = title.toLowerCase();
    if (/research,\s*scholarship,\s*and\s*international\s*study\s*goals/.test(titleLower)) {
      return 'planned';
    }
    if (/professional\s*direction\s*and\s*career\s*goals/.test(titleLower)) {
      return 'confirmed_record';
    }
    const combined = `${title}\n${body}`.toLowerCase();
    if (/icmac 2027|proposed|adaptivespace|planned/.test(combined)) return 'planned';
    if (/needs confirmation|ambiguities|cgpa/.test(combined)) return 'needs_confirmation';
    if (/experimental|tdoa|94%/.test(combined)) return 'experimental';
    if (/prototype|demonstrator|afternet|orbit zero|aegisflow/.test(combined)) {
      return 'project_prototype';
    }
    if (/user-reported|revenue|100\+/.test(combined)) return 'user_reported';
    return 'confirmed_record';
  }

  async syncProfile(profile: Profile, myDataDir?: string): Promise<void> {
    const newChunks: KnowledgeChunk[] = [];
    const targetDir = myDataDir || path.join(process.cwd(), 'my_data');
    const myDataChunks = await this.syncMyDataFolder(targetDir);
    newChunks.push(...myDataChunks);

    if (profile.projects) {
      profile.projects.forEach((proj, i) => {
        const text = `Project: ${proj.name}\nDescription: ${proj.description}\nProblem: ${proj.problemSolved || ''}\nArchitecture: ${proj.architecture || ''}\nTech: ${(proj.technologies || []).join(', ')}\nChallenges: ${proj.challenges || ''}\nSolutions: ${proj.solutions || ''}\nLessons: ${proj.lessonsLearned || ''}`;
        newChunks.push({
          id: `project_${proj.name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}_${i}`,
          source: 'project',
          content: text,
          meta: {
            name: proj.name,
            tech: proj.technologies,
            factStatus: 'user_reported',
            privacy: 'professional',
          },
        });
      });
    }

    if (profile.starStories) {
      profile.starStories.forEach((story, i) => {
        const text = `STAR Story (${story.tags.join(', ')})\nSituation: ${story.situation}\nTask: ${story.task}\nAction: ${story.action}\nResult: ${story.result}\nReflection: ${story.reflection}`;
        newChunks.push({
          id: `star_story_${story.id || i}`,
          source: 'star_story',
          content: text,
          meta: { tags: story.tags, factStatus: 'user_reported', privacy: 'professional' },
        });
      });
    }

    if (profile.careerGoals) {
      const g = profile.careerGoals;
      newChunks.push({
        id: 'career_goals',
        source: 'career_goals',
        content: `Career Goals\nShort-Term: ${g.shortTerm}\nLong-Term: ${g.longTerm}\nTarget Roles: ${g.targetRoles.join(', ')}`,
        meta: { factStatus: 'confirmed_record', privacy: 'professional' },
      });
    }

    // Preserve cached embeddings by contentHash or id::content
    const hashCache = new Map<string, number[]>();
    const ollamaCache = new Map<string, number[]>();
    this.chunks.forEach((c) => {
      if (Array.isArray(c.embedding) && c.embedding.length === 384) {
        const h = c.contentHash || this.hashContent(c.content);
        hashCache.set(h, c.embedding);
      } else if (Array.isArray(c.embedding) && c.embedding.length > 0) {
        ollamaCache.set(`${c.id}::${c.content}`, c.embedding);
      }
    });

    newChunks.forEach((chunk) => {
      chunk.contentHash = this.hashContent(chunk.content);
      if (!chunk.meta) chunk.meta = {};
      if (!chunk.meta.domain) {
        chunk.meta.domain = this.classifyChunkDomain(
          chunk.meta.section || chunk.meta.name || '',
          chunk.meta.sourceFile || '',
          chunk.content
        );
      }
    });

    if (this.isOllamaEmbeddingEnabled) {
      for (const chunk of newChunks) {
        const cacheKey = `${chunk.id}::${chunk.content}`;
        if (ollamaCache.has(cacheKey)) {
          chunk.embedding = ollamaCache.get(cacheKey);
        } else {
          try {
            chunk.embedding = await this.getEmbedding(chunk.content);
          } catch {
            this.isOllamaEmbeddingEnabled = false;
            chunk.embedding = undefined;
            break;
          }
        }
      }
    }

    // Populate 384-dim MiniLM embeddings locally when Ollama embeddings aren't used
    if (!this.isOllamaEmbeddingEnabled) {
      const missingIndices: number[] = [];
      newChunks.forEach((chunk, idx) => {
        const cached = hashCache.get(chunk.contentHash!);
        if (cached) {
          chunk.embedding = cached;
        } else {
          missingIndices.push(idx);
        }
      });

      if (missingIndices.length > 0) {
        const workerReady = await this.localEmbedding.ensureReady(120_000);
        if (workerReady) {
          for (let start = 0; start < missingIndices.length; start += 32) {
            const batchIndices = missingIndices.slice(start, start + 32);
            const batchTexts = batchIndices.map((idx) => newChunks[idx].content);
            const vecs = await this.localEmbedding.embedBatch(batchTexts);
            batchIndices.forEach((chunkIdx, i) => {
              const vec = vecs[i];
              if (Array.isArray(vec) && vec.length === 384) {
                newChunks[chunkIdx].embedding = vec;
              }
            });
          }
        } else {
          console.warn(
            `[Knowledge Base] MiniLM unavailable (${this.localEmbedding.getUnavailableReason()}); falling back to BM25 lexical mode.`
          );
        }
      }
    }

    this.chunks = newChunks;
    this.recomputeRetrievalMode();
    this.saveIndex();
    const meta = this.getRetrievalMeta();
    console.log(
      `[Knowledge Base] Synced ${newChunks.length} chunks | mode=${meta.ragMode} | embedded=${meta.ragCoverage.embedded}/${meta.ragCoverage.total}.`
    );
  }

  private chunkText(text: string, maxWords: number, overlapWords: number): string[] {
    const chunks: string[] = [];
    const words = text.split(/\s+/);
    let start = 0;
    while (start < words.length) {
      const end = start + maxWords;
      chunks.push(words.slice(start, end).join(' '));
      if (end >= words.length) break;
      start += Math.max(1, maxWords - overlapWords);
    }
    return chunks;
  }

  private async getEmbedding(text: string): Promise<number[]> {
    const response = await fetch(`${this.ollamaUrl}/api/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: this.modelName, prompt: text }),
    });
    if (!response.ok) throw new Error(`Embedding HTTP ${response.status}`);
    const data = (await response.json()) as { embedding: number[] };
    return data.embedding;
  }

  private filterEligibleChunks(query: string, options?: RagSearchOptions): KnowledgeChunk[] {
    const includePersonal = /\b(faith|christian|religion|god|personal motivation|values)\b/i.test(query);
    let eligible = this.chunks.filter((c) => includePersonal || c.meta?.privacy !== 'personal');

    const explicitHardwareAsk =
      /\b(cubesat|satellite|nanosat|esp32|lora|sx1276|sdr|bladerf|rtl-?sdr|tdoa|rf\s+signal|antenna|aerospace|robot|pid\b|lead[- ]lag|mpu6050|mlx90640|suparco|embedded\s+hardware)\b/i.test(
        query
      );

    const softDomains = new Set(['frontend', 'backend_ai', 'fullstack', 'devops_sec']);
    if (options?.domain && softDomains.has(options.domain) && !explicitHardwareAsk) {
      const nonHardware = eligible.filter((c) => {
        const dom =
          c.meta?.domain ||
          this.classifyChunkDomain(c.meta?.section || c.meta?.name || '', c.meta?.sourceFile || '', c.content);
        if (dom === 'hardware_space') return false;
        // Also guard Space_Embedded_Resume chunks or direct CubeSat dossier sections from leaking into software interviews
        if ((c.meta?.sourceFile || '').toLowerCase().includes('space_embedded')) return false;
        return true;
      });
      if (nonHardware.length >= 2) {
        eligible = nonHardware;
      }
    }

    return eligible;
  }

  /**
   * Pure lexical BM25 search (for deterministic testing and fallback).
   */
  searchBm25Only(query: string, limit = 6, options?: RagSearchOptions): KnowledgeChunk[] {
    const eligible = this.filterEligibleChunks(query, options);
    return this.bm25Search(query, eligible, limit, options);
  }

  /**
   * True Hybrid Search: Okapi BM25 + Dense Vector Cosine (MiniLM-L6-v2 or Ollama) fused via RRF.
   */
  async search(query: string, limit = 6, options?: RagSearchOptions): Promise<KnowledgeChunk[]> {
    const eligible = this.filterEligibleChunks(query, options);
    const bm25Ranked = this.bm25Search(query, eligible, limit * 3, options);

    // Try local 384-dim MiniLM dense vectors first
    const hasMiniLmVectors = eligible.some(
      (c) => Array.isArray(c.embedding) && c.embedding.length === 384
    );

    if (hasMiniLmVectors) {
      const queryVec = await this.localEmbedding.embed(query);
      if (queryVec && queryVec.length === 384) {
        const denseRanked = eligible
          .map((c) => ({
            chunk: c,
            score:
              c.embedding && c.embedding.length === 384
                ? this.cosineSimilarity(queryVec, c.embedding)
                : 0,
          }))
          .filter((x) => x.score > 0.26)
          .sort((a, b) => b.score - a.score)
          .slice(0, limit * 3)
          .map((x) => x.chunk);

        if (denseRanked.length > 0) {
          this.retrievalMode = 'hybrid_bm25_minilm';
          return this.fuseWithRrf(bm25Ranked, denseRanked, limit, 1.0, 1.15, options);
        }
      }
      this.retrievalMode = 'lexical_bm25_only';
      return bm25Ranked.slice(0, limit);
    }

    if (!this.isOllamaEmbeddingEnabled) {
      this.retrievalMode = 'lexical_bm25_only';
      return bm25Ranked.slice(0, limit);
    }

    try {
      const queryVec = await this.getEmbedding(query);
      const denseRanked = eligible
        .map((c) => ({
          chunk: c,
          score: c.embedding ? this.cosineSimilarity(queryVec, c.embedding) : 0,
        }))
        .filter((x) => x.score > 0.2)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit * 2)
        .map((x) => x.chunk);

      return this.fuseWithRrf(bm25Ranked, denseRanked, limit, 1.2, 1.0, options);
    } catch {
      this.isOllamaEmbeddingEnabled = false;
      this.retrievalMode = 'lexical_bm25_only';
      return bm25Ranked.slice(0, limit);
    }
  }

  private getProjectMatchMultiplier(chunk: KnowledgeChunk, options?: RagSearchOptions): number {
    let mult = 1.0;
    if (options?.domain === 'frontend') {
      if (chunk.meta?.domain === 'frontend') mult *= 1.35;
      else if (chunk.meta?.domain === 'software_ai') mult *= 1.15;
    }

    const active = (options?.activeProject || '').trim().toLowerCase();
    if (!active) return mult;

    const hay = `${chunk.meta?.section || ''} ${chunk.meta?.name || ''} ${chunk.content.slice(0, 320)}`.toLowerCase();
    const activeToken = active.split(/[\/\s]+/)[0];
    const isUmbrellaChunk = /which project to use|concise professional|verified public profiles/i.test(
      chunk.meta?.section || ''
    );
    if (isUmbrellaChunk) {
      return mult * 0.25;
    }
    if (activeToken && hay.includes(activeToken)) {
      return mult * 1.65;
    }

    const competingFlagships = ['opportunityos', 'afternet', 'aegisflow', 'gridpulse', 'orbit zero', 'cubesat', 'self-balancing'];
    if (competingFlagships.some((name) => name !== activeToken && hay.includes(name))) {
      return mult * 0.35;
    }
    return mult;
  }

  private fuseWithRrf(
    bm25Ranked: KnowledgeChunk[],
    denseRanked: KnowledgeChunk[],
    limit: number,
    bm25Weight: number,
    denseWeight: number,
    options?: RagSearchOptions
  ): KnowledgeChunk[] {
    const rrfScores = new Map<string, { chunk: KnowledgeChunk; score: number }>();
    const addList = (list: KnowledgeChunk[], weight: number) => {
      list.forEach((chunk, rank) => {
        const prev = rrfScores.get(chunk.id) || { chunk, score: 0 };
        const authorityMultiplier =
          chunk.source === 'my_data_myself' ||
          chunk.source === 'my_data_portfolio' ||
          chunk.source === 'my_data_resume'
            ? 1.12
            : 1.0;
        const domainProjectMultiplier = this.getProjectMatchMultiplier(chunk, options);
        prev.score += (weight * authorityMultiplier * domainProjectMultiplier) / (60 + rank);
        rrfScores.set(chunk.id, prev);
      });
    };
    addList(bm25Ranked, bm25Weight);
    addList(denseRanked, denseWeight);

    return Array.from(rrfScores.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((x) => x.chunk);
  }

  private cosineSimilarity(vecA: number[], vecB: number[]): number {
    if (vecA.length !== vecB.length || vecA.length === 0) return 0;
    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < vecA.length; i++) {
      dot += vecA[i] * vecB[i];
      normA += vecA[i] * vecA[i];
      normB += vecB[i] * vecB[i];
    }
    if (normA === 0 || normB === 0) return 0;
    return dot / (Math.sqrt(normA) * Math.sqrt(normB));
  }

  private bm25Search(
    query: string,
    corpus: KnowledgeChunk[],
    limit: number,
    options?: RagSearchOptions
  ): KnowledgeChunk[] {
    if (corpus.length === 0) return [];
    const qLower = query.toLowerCase();
    const stopwords = new Set([
      'the', 'and', 'a', 'an', 'in', 'on', 'at', 'to', 'for', 'of', 'with', 'by',
      'is', 'are', 'was', 'were', 'it', 'its', 'can', 'you', 'me', 'my', 'how',
      'what', 'why', 'when', 'where', 'tell', 'about', 'explain', 'describe', 'your',
    ]);

    const tokenize = (s: string) =>
      s
        .toLowerCase()
        .replace(/[^a-z0-9_+.-]+/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 2 && !stopwords.has(w));

    const queryTerms = tokenize(qLower);
    if (queryTerms.length === 0) return corpus.slice(0, limit);

    const N = corpus.length;
    const docTokens = corpus.map((c) => tokenize(c.content));
    const avgDl = docTokens.reduce((sum, t) => sum + t.length, 0) / N || 1;

    // Document frequency per query term
    const df = new Map<string, number>();
    for (const term of new Set(queryTerms)) {
      let count = 0;
      for (const toks of docTokens) {
        if (toks.includes(term)) count++;
      }
      df.set(term, count);
    }

    const k1 = 1.5;
    const b = 0.75;

    const scored = corpus.map((chunk, idx) => {
      const toks = docTokens[idx];
      const dl = toks.length || 1;
      const tfMap = new Map<string, number>();
      for (const t of toks) tfMap.set(t, (tfMap.get(t) || 0) + 1);

      let score = 0;
      for (const term of queryTerms) {
        const tf = tfMap.get(term) || 0;
        if (tf === 0) continue;
        const nqi = df.get(term) || 0;
        const idf = Math.log(1 + (N - nqi + 0.5) / (nqi + 0.5));
        const num = tf * (k1 + 1);
        const den = tf + k1 * (1 - b + (b * dl) / avgDl);
        score += idf * (num / den);
      }

      // Metadata & Source Authority Boosts
      const secLower = String(chunk.meta?.section || '').toLowerCase();
      const nameLower = String(chunk.meta?.name || '').toLowerCase();
      for (const term of queryTerms) {
        if (secLower.includes(term)) score += 3.5;
        if (nameLower.includes(term)) score += 4.0;
      }
      if (chunk.source === 'my_data_myself' || chunk.source === 'my_data_portfolio') {
        score += 0.6;
      }
      score *= this.getProjectMatchMultiplier(chunk, options);
      return { chunk, score };
    });

    return scored
      .filter((s) => s.score > 0.6)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((s) => s.chunk);
  }
}
