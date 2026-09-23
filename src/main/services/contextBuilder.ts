import type { Profile } from '../../shared/types';
import { KnowledgeChunk } from './knowledgeService';

export type InterviewIntent = 'project' | 'behavioral' | 'career' | 'technical' | 'general';

export class ContextBuilder {
  /**
   * Resolves follow-up questions and conversational pronouns using recent chat history.
   * e.g. "Why did you use Lead-Lag instead?" after discussing the robot -> augments query with active topic!
   */
  resolveQueryWithHistory(
    question: string,
    chatHistory?: Array<{ role: 'user' | 'assistant'; content: string }>
  ): { searchQuery: string; activeTopic?: string; isFollowUp: boolean } {
    if (!chatHistory || chatHistory.length === 0) {
      return { searchQuery: question, isFollowUp: false };
    }

    const qLower = question.toLowerCase();

    // Known key project and domain subjects in Artas's knowledge base
    const knownTopics = [
      { name: 'OpportunityOS', triggers: ['opportunityos', 'opportunity', 'hackathon', 'gemini', 'vertex ai', 'revenue', 'scholarship', 'pro users'] },
      { name: 'RESOLVE 3U CubeSat', triggers: ['cubesat', 'resolve', 'satellite', 'bladerf', 'lora', 'obc', 'payload', 'sdr', 'ground station'] },
      { name: 'Autonomous Self-Balancing Robot', triggers: ['self-balancing', 'robot', 'lead-lag', 'pid', 'mpu6050', 'inverted pendulum', 'matlab', 'imu'] },
      { name: 'AI Automatic Modulation Classifier', triggers: ['modulation', 'amc', 'radioml', 'i/q', 'resnet', 'rf', 'signal classification'] },
      { name: 'AI Evaluation & Benchmarking', triggers: ['habitat', 'aqe', 'afterquery', 'evaluation', 'benchmark', 'dsa', 'golden patch'] },
      { name: 'Authenticated SaaS API Platform', triggers: ['saas', 'auth', 'jwt', 'rbac', 'rate limiting'] },
      { name: 'Local LLM Project', triggers: ['ollama', 'qwen', 'local llm', 'inference backend', 'fastapi'] },
    ];

    // Follow-up signals (pronouns, continuation phrases, short interrogatives)
    const isFollowUpPattern = /\b(that|this|it|them|there|these|the project|that project|the system|the model|the robot|the satellite|why did you|how did you|what challenges|tell me more|can you explain that|what about|any tradeoffs)\b/i;
    const isShortQuery = question.split(/\s+/).length <= 7;
    const isFollowUp = isFollowUpPattern.test(qLower) || isShortQuery;

    // Scan backwards through recent chat turns (last 2 turns: 2-4 messages)
    let activeTopic: string | undefined;
    for (let i = chatHistory.length - 1; i >= Math.max(0, chatHistory.length - 4); i--) {
      const msgText = (chatHistory[i].content || '').toLowerCase();
      for (const topic of knownTopics) {
        if (topic.triggers.some((t) => msgText.includes(t))) {
          activeTopic = topic.name;
          break;
        }
      }
      if (activeTopic) break;
    }

    let searchQuery = question;
    if (isFollowUp && activeTopic) {
      searchQuery = `${question} (Context Topic: ${activeTopic})`;
      console.log(`[ContextBuilder] Multi-Turn Context Detected: Augmented "${question}" with active topic "${activeTopic}"`);
    }

    return {
      searchQuery,
      activeTopic,
      isFollowUp,
    };
  }

  /**
   * Detect intent of the question
   */
  detectIntent(question: string, profile: Profile): InterviewIntent {
    const q = question.toLowerCase();

    // 1. Project Intent: check specific project names or general keywords
    const hasProjectKeywords =
      q.includes('project') ||
      q.includes('repo') ||
      q.includes('github') ||
      q.includes('portfolio') ||
      q.includes('build') ||
      q.includes('opportunityos') ||
      q.includes('cubesat') ||
      q.includes('robot') ||
      q.includes('hackathon');

    const matchedProjectName = profile.projects?.some((p) => p.name && q.includes(p.name.toLowerCase()));

    if (hasProjectKeywords || matchedProjectName) {
      return 'project';
    }

    // 2. Behavioral Intent: STAR questions
    const behavioralKeywords = [
      'tell me about a time', 'have you ever', 'give me an example',
      'how did you handle', 'conflict', 'challenge', 'failure',
      'situation', 'task', 'action', 'result', 'resolved', 'mistake', 'disagree'
    ];
    if (behavioralKeywords.some((keyword) => q.includes(keyword))) {
      return 'behavioral';
    }

    // 3. Career/Goals Intent
    const careerKeywords = [
      'goal', 'future', 'career', 'role', '5 years', 'short term', 'long term',
      'aspires', 'interest', 'where do you see yourself', 'why this role'
    ];
    if (careerKeywords.some((keyword) => q.includes(keyword))) {
      return 'career';
    }

    // 4. Technical Intent: standard tech keywords
    const techKeywords = [
      'react', 'fastapi', 'typescript', 'python', 'javascript', 'node', 'express',
      'sql', 'postgres', 'docker', 'kubernetes', 'aws', 'git', 'algorithm', 'data structure',
      'microprocessor', 'circuit', 'embedded', 'lora', 'sdr', 'pid', 'lead-lag', 'vertex ai', 'gemini'
    ];
    if (techKeywords.some((keyword) => q.includes(keyword))) {
      return 'technical';
    }

    return 'general';
  }

  /**
   * Build targeted context strictly within token budget (~6,000 characters)
   * Integrates Section 34, 35, 42 grounding guidelines from myself.txt.
   */
  buildContext(
    question: string,
    intent: InterviewIntent,
    profile: Profile,
    vectorChunks: KnowledgeChunk[],
    activeTopic?: string,
    isFollowUp?: boolean
  ): { contextString: string; chunksCount: number } {
    const contextParts: string[] = [];
    let characterLength = 0;
    const MAX_CHARS = 6000;

    const addPart = (label: string, text: string) => {
      const part = `### ${label}\n${text}\n\n`;
      if (characterLength + part.length < MAX_CHARS) {
        contextParts.push(part);
        characterLength += part.length;
        return true;
      }
      return false;
    };

    // 1. Candidate Persona & Profile Anchor
    const summary = `Candidate: ${profile.name || 'Artas Yaskar'}
Degree: Electrical Engineering, UET Lahore (7th semester, Expected 2027)
Career Focus: Python Backend & AI Engineering (bridging software, embedded systems, and AI)
Featured Work: OpportunityOS (Gemini XPRIZE Top 100), RESOLVE 3U CubeSat (UET/SUPARCO), AI Model Training at Habitat/AQE
Speaking Preferences: Professional, natural, clear English; avoid corporate buzzwords; explain WHY and HOW with concrete project evidence.`;
    addPart('Candidate Core Summary', summary);

    // 2. Multi-turn Conversational Continuity Guidance
    if (isFollowUp && activeTopic) {
      const flowGuidance = `Conversational Thread: The interviewer is following up on "${activeTopic}".
Guidance:
- Maintain direct continuity from your previous turn.
- Do NOT repeat your degree, university, or background introduction.
- Directly explain the technical rationale, trade-offs, personal contribution, and lessons learned for "${activeTopic}".`;
      addPart('Active Conversational Context', flowGuidance);
    }

    // 3. Best Project Match Recommendation (from myself.txt Section 35)
    const qLower = question.toLowerCase();
    let recommendedProject = '';
    if (qLower.includes('product') || qLower.includes('hackathon') || qLower.includes('revenue') || qLower.includes('users') || qLower.includes('full-stack') || qLower.includes('startup') || qLower.includes('opportunity')) {
      recommendedProject = 'OpportunityOS (AI discovery platform, Gemini/Vertex AI, Top 100 Build with Gemini hackathon, 100+ users, 58 Pro subscribers, $1,017 revenue).';
    } else if (qLower.includes('satellite') || qLower.includes('embedded') || qLower.includes('cubesat') || qLower.includes('sdr') || qLower.includes('rf') || qLower.includes('lora') || qLower.includes('hardware') || qLower.includes('research') || qLower.includes('multidisciplinary')) {
      recommendedProject = 'RESOLVE 3U CubeSat (Research Assistant at UET Lahore, SUPARCO-backed, ESP32 OBC for avionics/LoRa + Raspberry Pi 5 for edge AI/payload + bladeRF SDR).';
    } else if (qLower.includes('control') || qLower.includes('robot') || qLower.includes('pid') || qLower.includes('lead-lag') || qLower.includes('sensor') || qLower.includes('matlab')) {
      recommendedProject = 'Autonomous Self-Balancing Robot (ESP32, MPU6050, Lead-Lag and PID controller, complementary filter, MATLAB modeling).';
    } else if (qLower.includes('eval') || qLower.includes('benchmark') || qLower.includes('dsa') || qLower.includes('test suite') || qLower.includes('edge case')) {
      recommendedProject = 'AI Evaluation Engineer at Habitat Coding Tasks & AQE (adversarial test suites, golden patches, DSA benchmarking in Python/Go/C++).';
    }

    if (recommendedProject) {
      addPart('Recommended Project to Reference', recommendedProject);
    }

    // 4. Intent-driven deep project snapshot or STAR story
    if (intent === 'project' && profile.projects) {
      const matchedProj =
        profile.projects.find(
          (p) =>
            p.name &&
            (qLower.includes(p.name.toLowerCase()) ||
              p.technologies?.some((t) => qLower.includes(t.toLowerCase())))
        ) || profile.projects[0];

      if (matchedProj) {
        const snapshot = `Project: ${matchedProj.name}
Description: ${matchedProj.description}
Problem Solved: ${matchedProj.problemSolved || ''}
Architecture: ${matchedProj.architecture || ''}
Key Challenge: ${matchedProj.challenges || ''}
Solution: ${matchedProj.solutions || ''}
Technologies: ${matchedProj.technologies?.join(', ') || ''}
Lessons Learned: ${matchedProj.lessonsLearned || ''}`;
        addPart('Featured Project Snapshot', snapshot);
      }
    } else if (intent === 'behavioral' && profile.starStories) {
      const matchedStory =
        profile.starStories.find((s) => s.tags?.some((tag) => qLower.includes(tag.toLowerCase()))) ||
        profile.starStories[0];

      if (matchedStory) {
        const storyText = `Tags: ${matchedStory.tags?.join(', ') || ''}
Situation: ${matchedStory.situation}
Task: ${matchedStory.task}
Action: ${matchedStory.action}
Result: ${matchedStory.result}
Reflection: ${matchedStory.reflection}`;
        addPart('Grounded STAR Story', storyText);
      }
    }

    // 5. Ingest top knowledge passages retrieved from knowledge base (myself.txt + resume + vector index)
    let loadedChunks = 0;
    for (const chunk of vectorChunks) {
      // Avoid duplicate STAR or project chunks if already represented
      if (intent === 'project' && chunk.source === 'project') continue;
      if (intent === 'behavioral' && chunk.source === 'star_story') continue;

      const chunkText = `Source: ${chunk.source}\nContent: ${chunk.content}`;
      if (addPart(`Knowledge Dossier Passage ${loadedChunks + 1}`, chunkText)) {
        loadedChunks++;
      } else {
        break;
      }
    }

    return {
      contextString: contextParts.join('').trim(),
      chunksCount: loadedChunks + 1,
    };
  }
}
