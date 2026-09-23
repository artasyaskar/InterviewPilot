import fs from 'fs';
import path from 'path';
import { PDFParse } from 'pdf-parse';
import type { Profile, Settings } from '../../shared/types';

export interface KnowledgeChunk {
  id: string;
  source: 'resume' | 'linkedin' | 'project' | 'star_story' | 'career_goals' | 'skills_matrix' | 'my_data_myself' | 'my_data_resume';
  content: string;
  embedding?: number[];
  meta?: any;
}

export class KnowledgeService {
  private dataPath: string;
  private chunks: KnowledgeChunk[] = [];
  private ollamaUrl = 'http://localhost:11434';
  private modelName = 'llama3.2:3b';
  private isEmbeddingEnabled = true;

  constructor(dataDir: string) {
    this.dataPath = path.join(dataDir, 'knowledge_base.json');
    this.loadIndex();
  }

  configure(settings: Settings) {
    this.ollamaUrl = settings.ollamaUrl || 'http://localhost:11434';
    this.modelName = settings.modelName || 'llama3.2:3b';
  }

  private loadIndex() {
    try {
      if (fs.existsSync(this.dataPath)) {
        this.chunks = JSON.parse(fs.readFileSync(this.dataPath, 'utf8'));
      }
    } catch (e) {
      console.error('[Knowledge Base] Failed to load index:', e);
      this.chunks = [];
    }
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
   * Ingest and parse all custom files in the `my_data` directory:
   * - `myself.txt`: Parsed section-by-section with rich metadata.
   * - `Artas__Resume.pdf`: Parsed via PDFParse.
   * - Any other .txt, .md, or .pdf files.
   */
  async syncMyDataFolder(myDataDir: string): Promise<KnowledgeChunk[]> {
    const myDataChunks: KnowledgeChunk[] = [];
    if (!fs.existsSync(myDataDir)) {
      return myDataChunks;
    }

    try {
      const files = fs.readdirSync(myDataDir);

      // 1. Process myself.txt
      const myselfFile = files.find((f) => f.toLowerCase() === 'myself.txt');
      if (myselfFile) {
        const filePath = path.join(myDataDir, myselfFile);
        const content = fs.readFileSync(filePath, 'utf8');

        // Split by major section headers (==================== N. SECTION_NAME ====================)
        const sections = content.split(/={20,}\s*(\d+\.?\s*[A-Z\s,/&_-]+)\s*={20,}/);

        if (sections.length > 1) {
          for (let i = 1; i < sections.length; i += 2) {
            const sectionTitle = sections[i].trim().replace(/\s+/g, ' ');
            const sectionBody = sections[i + 1]?.trim() || '';
            if (!sectionBody) continue;

            if (sectionBody.length <= 900) {
              myDataChunks.push({
                id: `mydata_sec_${i}`,
                source: 'my_data_myself',
                content: `### [Knowledge Dossier: ${sectionTitle}]\n${sectionBody}`,
                meta: { section: sectionTitle, sourceFile: myselfFile },
              });
            } else {
              const subChunks = this.chunkText(sectionBody, 600, 120);
              subChunks.forEach((chunkText, subIdx) => {
                myDataChunks.push({
                  id: `mydata_sec_${i}_${subIdx}`,
                  source: 'my_data_myself',
                  content: `### [Knowledge Dossier: ${sectionTitle} (Part ${subIdx + 1})]\n${chunkText}`,
                  meta: { section: sectionTitle, subPart: subIdx + 1, sourceFile: myselfFile },
                });
              });
            }
          }
        } else {
          const subChunks = this.chunkText(content, 600, 120);
          subChunks.forEach((chunkText, idx) => {
            myDataChunks.push({
              id: `mydata_myself_${idx}`,
              source: 'my_data_myself',
              content: chunkText,
              meta: { sourceFile: myselfFile },
            });
          });
        }
      }

      // 2. Process Artas__Resume.pdf
      const resumePdf = files.find((f) => f.toLowerCase().endsWith('.pdf'));
      if (resumePdf) {
        try {
          const pdfPath = path.join(myDataDir, resumePdf);
          const dataBuffer = fs.readFileSync(pdfPath);
          const parser = new PDFParse({ data: new Uint8Array(dataBuffer) });
          const textResult = await parser.getText();
          await parser.destroy();

          if (textResult && textResult.text && textResult.text.trim()) {
            const rawPdfText = textResult.text.trim();
            const pdfChunks = this.chunkText(rawPdfText, 500, 100);
            pdfChunks.forEach((chunkText, idx) => {
              myDataChunks.push({
                id: `mydata_resume_pdf_${idx}`,
                source: 'my_data_resume',
                content: `### [Resume Document (${resumePdf}) Part ${idx + 1}]\n${chunkText}`,
                meta: { sourceFile: resumePdf },
              });
            });
          }
        } catch (pdfErr) {
          console.error(`[Knowledge Base] Failed to parse PDF ${resumePdf}:`, pdfErr);
        }
      }

      // 3. Process any other text / markdown files in my_data
      for (const file of files) {
        if (file.toLowerCase() === 'myself.txt' || file.toLowerCase().endsWith('.pdf')) continue;
        if (file.endsWith('.txt') || file.endsWith('.md')) {
          const filePath = path.join(myDataDir, file);
          const text = fs.readFileSync(filePath, 'utf8').trim();
          if (text) {
            const fileChunks = this.chunkText(text, 600, 120);
            fileChunks.forEach((cText, idx) => {
              myDataChunks.push({
                id: `mydata_custom_${file.replace(/[^a-zA-Z0-9]/g, '_')}_${idx}`,
                source: 'my_data_myself',
                content: `### [Document: ${file} Part ${idx + 1}]\n${cText}`,
                meta: { sourceFile: file },
              });
            });
          }
        }
      }

      console.log(`[Knowledge Base] Extracted ${myDataChunks.length} chunks from my_data folder.`);
    } catch (e) {
      console.error('[Knowledge Base] Failed reading my_data folder:', e);
    }

    return myDataChunks;
  }

  /**
   * Rebuild the local vector similarity index from the candidate's profile and my_data files.
   * Compares if text content has changed to avoid redundant API embedding calls.
   */
  async syncProfile(profile: Profile, myDataDir?: string): Promise<void> {
    const newChunks: KnowledgeChunk[] = [];

    // Ingest my_data folder (authoritative personal dossier & updated resume)
    const targetDir = myDataDir || path.join(process.cwd(), 'my_data');
    const myDataChunks = await this.syncMyDataFolder(targetDir);
    newChunks.push(...myDataChunks);

    // 1. Resume text (chunks of ~500 chars)
    if (profile.fullResumeText) {
      const cleanResumeText = profile.fullResumeText;
      const parsedChunks = this.chunkText(cleanResumeText, 500, 100);
      parsedChunks.forEach((text, i) => {
        newChunks.push({
          id: `resume_chunk_${i}`,
          source: 'resume',
          content: text.trim(),
        });
      });
    }

    // 2. LinkedIn text
    if (profile.linkedinText) {
      const parsedChunks = this.chunkText(profile.linkedinText, 500, 100);
      parsedChunks.forEach((text, i) => {
        newChunks.push({
          id: `linkedin_chunk_${i}`,
          source: 'linkedin',
          content: text.trim(),
        });
      });
    }

    // 3. Projects
    if (profile.projects) {
      profile.projects.forEach((proj, i) => {
        const text = `Project Name: ${proj.name}\nDescription: ${proj.description}\nProblem Solved: ${proj.problemSolved || ''}\nArchitecture: ${proj.architecture || ''}\nTechnologies: ${(proj.technologies || []).join(', ')}\nChallenges: ${proj.challenges || ''}\nSolutions: ${proj.solutions || ''}\nLessons Learned: ${proj.lessonsLearned || ''}\nFuture Improvements: ${proj.futureImprovements || ''}`;
        newChunks.push({
          id: `project_${proj.name.toLowerCase().replace(/\s+/g, '_')}_${i}`,
          source: 'project',
          content: text,
          meta: { name: proj.name, tech: proj.technologies },
        });
      });
    }

    // 4. STAR Stories
    if (profile.starStories) {
      profile.starStories.forEach((story, i) => {
        const text = `STAR Story about ${story.tags.join(', ')}\nSituation: ${story.situation}\nTask: ${story.task}\nAction: ${story.action}\nResult: ${story.result}\nReflection: ${story.reflection}`;
        newChunks.push({
          id: `star_story_${story.id || i}`,
          source: 'star_story',
          content: text,
          meta: { tags: story.tags },
        });
      });
    }

    // 5. Skills Matrix
    if (profile.skillsMatrix) {
      profile.skillsMatrix.forEach((skill, i) => {
        const text = `Candidate Skill: ${skill.skillName} (Confidence Level: ${skill.confidence}/10)`;
        newChunks.push({
          id: `skill_${skill.skillName.toLowerCase().replace(/\s+/g, '_')}`,
          source: 'skills_matrix',
          content: text,
          meta: { skillName: skill.skillName, confidence: skill.confidence },
        });
      });
    }

    // 6. Career goals
    if (profile.careerGoals) {
      const goals = profile.careerGoals;
      const text = `Candidate Career Goals\nShort-Term Goals: ${goals.shortTerm}\nLong-Term Goals: ${goals.longTerm}\nTarget Roles: ${goals.targetRoles.join(', ')}\nPreferred Technologies: ${goals.preferredTech.join(', ')}`;
      newChunks.push({
        id: `career_goals`,
        source: 'career_goals',
        content: text,
      });
    }

    // Map existing embeddings to preserve them if text content matches exactly
    const chunkMap = new Map<string, number[]>();
    this.chunks.forEach((c) => {
      if (c.embedding) {
        chunkMap.set(`${c.id}::${c.content}`, c.embedding);
      }
    });

    let embeddedCount = 0;
    // Generate embeddings for new or modified chunks
    for (const chunk of newChunks) {
      const cacheKey = `${chunk.id}::${chunk.content}`;
      if (chunkMap.has(cacheKey)) {
        chunk.embedding = chunkMap.get(cacheKey);
      } else if (this.isEmbeddingEnabled) {
        try {
          chunk.embedding = await this.getEmbedding(chunk.content);
          embeddedCount++;
        } catch (e) {
          this.isEmbeddingEnabled = false;
          chunk.embedding = undefined;
        }
      }
    }

    this.chunks = newChunks;
    this.saveIndex();
    console.log(`[Knowledge Base] Synced database. Total chunks indexed: ${newChunks.length} (Vectors enabled: ${this.isEmbeddingEnabled}).`);
  }

  private chunkText(text: string, size: number, overlap: number): string[] {
    const chunks: string[] = [];
    const words = text.split(/\s+/);
    let start = 0;
    while (start < words.length) {
      const end = start + size;
      const chunkWords = words.slice(start, end);
      chunks.push(chunkWords.join(' '));
      start += size - overlap;
    }
    return chunks;
  }

  private async getEmbedding(text: string): Promise<number[]> {
    const response = await fetch(`${this.ollamaUrl}/api/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: this.modelName,
        prompt: text,
      }),
    });

    if (!response.ok) {
      throw new Error(`Embedding request failed status: ${response.status}`);
    }

    const data = await response.json() as { embedding: number[] };
    return data.embedding;
  }

  /**
   * Search knowledge base using vector Cosine Similarity or boosted keyword matching.
   */
  async search(query: string, limit = 6): Promise<KnowledgeChunk[]> {
    if (!this.isEmbeddingEnabled) {
      return this.keywordSearch(query, limit);
    }
    try {
      const queryEmbedding = await this.getEmbedding(query);
      
      const scores = this.chunks
        .map((chunk) => {
          if (!chunk.embedding) return { chunk, score: 0 };
          const score = this.cosineSimilarity(queryEmbedding, chunk.embedding);
          return { chunk, score };
        })
        .filter((item) => item.score > 0.15)
        .sort((a, b) => b.score - a.score);

      return scores.slice(0, limit).map((s) => s.chunk);
    } catch (e) {
      this.isEmbeddingEnabled = false;
      return this.keywordSearch(query, limit);
    }
  }

  private cosineSimilarity(vecA: number[], vecB: number[]): number {
    let dotProduct = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < vecA.length; i++) {
      dotProduct += vecA[i] * vecA[i];
      normA += vecA[i] * vecA[i];
      normB += vecB[i] * vecB[i];
    }
    if (normA === 0 || normB === 0) return 0;
    return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
  }

  private keywordSearch(query: string, limit: number): KnowledgeChunk[] {
    const qLower = query.toLowerCase();
    const stopwords = new Set([
      'the', 'and', 'a', 'an', 'in', 'on', 'at', 'to', 'for', 'of', 'with', 'by',
      'is', 'are', 'was', 'were', 'it', 'its', 'can', 'you', 'me', 'my', 'how',
      'what', 'why', 'when', 'where', 'tell', 'about', 'explain', 'describe'
    ]);

    const terms = qLower
      .replace(/[^a-z0-9\s_-]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !stopwords.has(w));

    const scored = this.chunks.map((chunk) => {
      const content = chunk.content.toLowerCase();
      let score = 0;

      // 1. Direct term hits
      terms.forEach((term) => {
        if (content.includes(term)) {
          score += 2;
        }
      });

      // 2. High-priority metadata boosts (Section headers, project names, tags)
      if (chunk.meta?.section) {
        const secLower = String(chunk.meta.section).toLowerCase();
        terms.forEach((term) => {
          if (secLower.includes(term)) score += 8;
        });
      }
      if (chunk.meta?.name) {
        const nameLower = String(chunk.meta.name).toLowerCase();
        terms.forEach((term) => {
          if (nameLower.includes(term)) score += 8;
        });
      }
      if (chunk.meta?.tags && Array.isArray(chunk.meta.tags)) {
        chunk.meta.tags.forEach((tag: string) => {
          if (qLower.includes(tag.toLowerCase())) score += 6;
        });
      }

      // 3. Exact 2-word phrase matches from query
      if (terms.length >= 2) {
        for (let i = 0; i < terms.length - 1; i++) {
          const bigram = `${terms[i]} ${terms[i + 1]}`;
          if (content.includes(bigram)) {
            score += 6;
          }
        }
      }

      // 4. Boost primary sources (my_data_myself, projects, updated resume)
      if (chunk.source === 'my_data_myself' || chunk.source === 'project') {
        score += 2;
      }

      return { chunk, score };
    });

    scored.sort((a, b) => b.score - a.score);
    return scored.filter((s) => s.score > 0).slice(0, limit).map((s) => s.chunk);
  }
}
