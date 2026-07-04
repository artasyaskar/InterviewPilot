import fs from 'fs';
import path from 'path';
import type { Profile, Settings } from '../../shared/types';

export interface KnowledgeChunk {
  id: string;
  source: 'resume' | 'linkedin' | 'project' | 'star_story' | 'career_goals' | 'skills_matrix';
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
   * Rebuild the local vector similarity index from the candidate's profile.
   * Compares if text content has changed to avoid redundant API embedding calls.
   */
  async syncProfile(profile: Profile): Promise<void> {
    const newChunks: KnowledgeChunk[] = [];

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
          console.warn('[Knowledge Base] Ollama embeddings API not supported by model. Falling back to keyword search for compatibility.');
          this.isEmbeddingEnabled = false;
          // Clean embeddings from newly added chunks to avoid mixed state
          chunk.embedding = undefined;
        }
      }
    }

    this.chunks = newChunks;
    this.saveIndex();
    console.log(`[Knowledge Base] Synced database. Chunks indexed: ${newChunks.length} (Vectors enabled: ${this.isEmbeddingEnabled}).`);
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
   * Search knowledge base using vector Cosine Similarity.
   */
  async search(query: string, limit = 5): Promise<KnowledgeChunk[]> {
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
      dotProduct += vecA[i] * vecB[i];
      normA += vecA[i] * vecA[i];
      normB += vecB[i] * vecB[i];
    }
    if (normA === 0 || normB === 0) return 0;
    return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
  }

  private keywordSearch(query: string, limit: number): KnowledgeChunk[] {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    const scored = this.chunks.map((chunk) => {
      const content = chunk.content.toLowerCase();
      let score = 0;
      terms.forEach((term) => {
        if (content.includes(term)) {
          score += 1;
        }
      });
      return { chunk, score };
    });
    scored.sort((a, b) => b.score - a.score);
    return scored.filter((s) => s.score > 0).slice(0, limit).map((s) => s.chunk);
  }
}
