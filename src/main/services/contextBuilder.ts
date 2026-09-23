import type { Profile } from '../../shared/types';
import { KnowledgeChunk } from './knowledgeService';

export type InterviewIntent = 'greeting' | 'project' | 'behavioral' | 'career' | 'technical' | 'general';

export class ContextBuilder {
  // Known key project and domain subjects in Artas's knowledge base
  private readonly knownTopics = [
    {
      name: 'Game Development & Graphics',
      triggers: ['game', 'games', 'gaming', 'dino', '3d dino', 'tic-tac-toe', 'tictac', 'minimax', 'three.js', 'webgl', 'puzzle', 'puzzleverse', 'alpha-beta'],
    },
    {
      name: 'RAG & Document Intelligence',
      triggers: ['rag', 'retrieval-augmented', 'retrieval augmented', 'semantic search', 'bible-ai', 'vector search', 'embeddings', 'document intelligence', 'chunking'],
    },
    {
      name: 'OpportunityOS',
      triggers: ['opportunityos', 'opportunity', 'hackathon', 'gemini', 'vertex ai', 'revenue', 'scholarship', 'pro users', 'sop generation'],
    },
    {
      name: 'RESOLVE 3U CubeSat',
      triggers: ['cubesat', 'resolve', 'satellite', 'bladerf', 'lora', 'obc', 'payload', 'sdr', 'ground station', 'suparco'],
    },
    {
      name: 'Autonomous Self-Balancing Robot',
      triggers: ['self-balancing', 'robot', 'lead-lag', 'pid', 'mpu6050', 'inverted pendulum', 'matlab', 'imu', 'control system'],
    },
    {
      name: 'AI Automatic Modulation Classifier',
      triggers: ['modulation', 'amc', 'radioml', 'i/q', 'resnet', 'rf', 'signal classification'],
    },
    {
      name: 'Computer Vision & Gesture Recognition',
      triggers: ['vision', 'computer vision', 'handsign', 'sign language', 'gesture', 'opencv', 'mediapipe', 'landmark'],
    },
    {
      name: 'Voice AI & Speech Recognition',
      triggers: ['whisper', 'whispercue', 'jojo', 'speech recognition', 'phonetic', 'audio transcription', 'virtual assistant', 'voice assistant'],
    },
    {
      name: 'AI Evaluation & Benchmarking',
      triggers: ['habitat', 'aqe', 'afterquery', 'evaluation', 'benchmark', 'dsa', 'golden patch', 'adversarial test'],
    },
    {
      name: 'Authenticated SaaS & Backend Systems',
      triggers: ['saas', 'auth', 'jwt', 'rbac', 'rate limiting', 'distributed-task-runner', 'task queue'],
    },
    {
      name: 'Data Validation & Pydantic',
      triggers: ['pydantic', 'data validation', 'schema', 'type checking'],
    },
    {
      name: 'Data Science & Machine Learning',
      triggers: ['bankruptcy', 'pm2.5', 'pollution', 'basketball', 'march ml', 'kaggle', 'annitia', 'smote'],
    },
  ];

  /**
   * Resolves follow-up questions and conversational pronouns using recent chat history.
   * e.g. "Why did you use Lead-Lag instead?" after discussing the robot -> augments query with active topic!
   * BUT never locks greetings or completely new topic inquiries into an old topic.
   */
  resolveQueryWithHistory(
    question: string,
    chatHistory?: Array<{ role: 'user' | 'assistant'; content: string }>
  ): { searchQuery: string; activeTopic?: string; isFollowUp: boolean } {
    const qLower = question.toLowerCase().trim();

    // 1. Greetings & Pleasantries are NEVER follow-ups and must never be topic-augmented
    if (this.isPureGreeting(question)) {
      return { searchQuery: question, isFollowUp: false };
    }

    // 2. Check if current question explicitly introduces its OWN distinct topic
    let directTopic: string | undefined;
    for (const topic of this.knownTopics) {
      if (topic.triggers.some((t) => qLower.includes(t))) {
        directTopic = topic.name;
        break;
      }
    }

    if (!chatHistory || chatHistory.length === 0) {
      return { searchQuery: question, activeTopic: directTopic, isFollowUp: false };
    }

    // 3. Strict follow-up signals: requires explicit anaphoric reference or continuation phrase
    const explicitFollowUpPattern = /\b(that project|this project|that system|that model|that robot|the satellite|the game|in that|for that|how did you solve that|why did you choose that|tell me more about it|what challenges did you face there|what was the result of that|any tradeoffs? in that|why did you use that)\b/i;
    const isContinuationPhrase = /^(why\?|how so\?|what about it\?|can you elaborate\?|what happened next\?)$/i;

    // A follow-up ONLY exists if there are explicit continuity pronouns AND no new domain topic was specified
    const isFollowUp = (explicitFollowUpPattern.test(qLower) || isContinuationPhrase.test(qLower)) && !directTopic;

    // Scan backwards through recent chat turns (last 2 turns: 2-4 messages) for recent topic
    let recentTopic: string | undefined;
    for (let i = chatHistory.length - 1; i >= Math.max(0, chatHistory.length - 4); i--) {
      const msgText = (chatHistory[i].content || '').toLowerCase();
      for (const topic of this.knownTopics) {
        if (topic.triggers.some((t) => msgText.includes(t))) {
          recentTopic = topic.name;
          break;
        }
      }
      if (recentTopic) break;
    }

    const activeTopic = isFollowUp ? recentTopic : directTopic;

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
   * Evaluates if an utterance is purely a greeting / icebreaker, or an introduction containing a substantive question.
   */
  isPureGreeting(text: string): boolean {
    const q = text.toLowerCase().trim();
    const words = q.replace(/[^a-z0-9\s]/g, ' ').trim().split(/\s+/);

    const pleasantryPatterns = [
      /^(how are you|how're you|how is it going|how's it going|how have you been|how do you do|how's your day)\b/i,
      /^(good morning|good afternoon|good evening|nice to meet you|pleased to meet you)\b/i,
    ];
    if (pleasantryPatterns.some((p) => p.test(q))) {
      // If it also contains a substantive technical inquiry, it's not a pure greeting
      if (q.includes('?') && words.length > 7 && (q.includes('project') || q.includes('build') || q.includes('work') || q.includes('experience'))) {
        return false;
      }
      return true;
    }

    // Short salutations without questions (e.g. "Hi", "Hello", "Hi Artas")
    if (/^(hi|hello|hey)\b/i.test(q) && words.length <= 3 && !q.includes('?')) {
      return true;
    }

    return false;
  }

  /**
   * Detect intent of the question
   */
  detectIntent(question: string, profile: Profile): InterviewIntent {
    const q = question.toLowerCase().trim();

    // 0. Greeting / Opening small talk
    if (this.isPureGreeting(question)) {
      return 'greeting';
    }

    // 1. Project Intent: check specific project names or general keywords
    const hasProjectKeywords =
      q.includes('project') ||
      q.includes('repo') ||
      q.includes('github') ||
      q.includes('portfolio') ||
      q.includes('build') ||
      q.includes('game') ||
      q.includes('dino') ||
      q.includes('tic-tac-toe') ||
      q.includes('tictac') ||
      q.includes('rag') ||
      q.includes('retrieval') ||
      q.includes('bible-ai') ||
      q.includes('opportunityos') ||
      q.includes('cubesat') ||
      q.includes('satellite') ||
      q.includes('robot') ||
      q.includes('handsign') ||
      q.includes('whispercue') ||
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
      'aspires', 'interest', 'where do you see yourself', 'why this role', 'plans'
    ];
    if (careerKeywords.some((keyword) => q.includes(keyword))) {
      return 'career';
    }

    // 4. Technical Intent: standard tech keywords
    const techKeywords = [
      'react', 'fastapi', 'typescript', 'python', 'javascript', 'node', 'express',
      'sql', 'postgres', 'docker', 'kubernetes', 'aws', 'git', 'algorithm', 'data structure',
      'microprocessor', 'circuit', 'embedded', 'lora', 'sdr', 'pid', 'lead-lag', 'vertex ai', 'gemini',
      'minimax', 'three.js', 'webgl', 'opencv', 'mediapipe', 'whisper'
    ];
    if (techKeywords.some((keyword) => q.includes(keyword))) {
      return 'technical';
    }

    return 'general';
  }

  /**
   * Build targeted context strictly within token budget (~6,000 characters)
   * Integrates Section 34, 35, 42, 43 grounding guidelines from myself.txt.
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

    // 0. Greeting Intent: Short, warm, natural icebreaker guidance
    if (intent === 'greeting') {
      const greetingGuidance = `Interviewer Greeting / Icebreaker:
- The interviewer is greeting you or making opening small talk (e.g. "How are you?").
- Respond warmly, naturally, and professionally in 1-2 brief sentences (under 30 words).
- Example: "I'm doing great, thank you for asking! I'm really excited to be speaking with you today and looking forward to discussing my background in AI and backend engineering."
- CRITICAL: Never launch into a project pitch, do not mention OpportunityOS or CubeSat, and do not recite your resume for a simple greeting!`;
      addPart('Conversational Greeting Guidance', greetingGuidance);
      return { contextString: contextParts.join('').trim(), chunksCount: 1 };
    }

    // 1. Candidate Persona & Profile Anchor
    const summary = `Candidate: ${profile.name || 'Artas Yaskar'}
Degree: Electrical Engineering, UET Lahore (7th semester, Expected 2027)
Career Focus: Python Backend & AI Engineering (bridging software, embedded systems, and AI)
Featured Work: OpportunityOS (Gemini XPRIZE Top 100), RESOLVE 3U CubeSat (UET/SUPARCO), AI Model Training at Habitat/AQE, Interactive Games (3D Dino & AI Tic-Tac-Toe)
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

    // 3. Best Project Match Recommendation across Artas's full portfolio
    const qLower = question.toLowerCase();
    let recommendedProject = '';

    if (qLower.includes('game') || qLower.includes('dino') || qLower.includes('tic') || qLower.includes('minimax') || qLower.includes('three.js') || qLower.includes('webgl') || qLower.includes('puzzle')) {
      recommendedProject = `Games & Interactive Graphics:
- Futuristic AI Tic-Tac-Toe (TicTacGame_AI): Built with Next.js, TypeScript, and Tailwind CSS. Employs the Minimax decision algorithm with Alpha-Beta pruning to evaluate recursive board state trees in real time.
- 3D Dino Game (3D_DinoGame): Three.js and WebGL browser endless runner. Features a 60 FPS requestAnimationFrame render loop, 3D AABB bounding-box collision detection, and procedural obstacle generation.`;
    } else if (qLower.includes('rag') || qLower.includes('retrieval') || qLower.includes('semantic search') || qLower.includes('bible') || qLower.includes('chunking')) {
      recommendedProject = `RAG & Document Intelligence Projects:
- Project.Bible-Ai: Full-stack RAG document intelligence platform (TypeScript/Next.js frontend + Python FastAPI NLP backend) designed to semantically chunk, query, and summarize large textual corpora with context-bounded LLM generation and exact verse citations.
- OpportunityOS RAG Pipeline: Ingests unstructured international student CVs/transcripts (GPA, test scores, research papers) and cross-matches them against indexed opportunity databases using Vertex AI & Gemini with strict schema grounding, dynamically generating tailored Statements of Purpose (SOPs).`;
    } else if (qLower.includes('vision') || qLower.includes('gesture') || qLower.includes('hand') || qLower.includes('sign language') || qLower.includes('opencv') || qLower.includes('mediapipe')) {
      recommendedProject = 'Handsign Detection Project (OpenCV, Google MediaPipe 21-point hand landmark tracking, real-time 30+ FPS sign language translation on CPU).';
    } else if (qLower.includes('voice') || qLower.includes('whisper') || qLower.includes('speech') || qLower.includes('assistant') || qLower.includes('acoustic')) {
      recommendedProject = 'WhisperCue AI & JOJO Virtual Assistant (Whisper API/local STT, prompt pipelines, voice task automation) and Children\'s Speech Recognition Challenge (MFCCs, Mel-spectrograms).';
    } else if (qLower.includes('product') || qLower.includes('hackathon') || qLower.includes('revenue') || qLower.includes('users') || qLower.includes('full-stack') || qLower.includes('startup') || qLower.includes('opportunity')) {
      recommendedProject = 'OpportunityOS (AI discovery platform, Gemini/Vertex AI, Top 100 Build with Gemini hackathon, 100+ users, 58 Pro subscribers, $1,017 revenue).';
    } else if (qLower.includes('satellite') || qLower.includes('embedded') || qLower.includes('cubesat') || qLower.includes('sdr') || qLower.includes('rf') || qLower.includes('lora') || qLower.includes('hardware') || qLower.includes('research') || qLower.includes('aerospace')) {
      recommendedProject = 'RESOLVE 3U CubeSat (Research Assistant at UET Lahore, SUPARCO-backed, ESP32 OBC for avionics/LoRa + Raspberry Pi 5 for edge AI/payload + bladeRF SDR).';
    } else if (qLower.includes('control') || qLower.includes('robot') || qLower.includes('pid') || qLower.includes('lead-lag') || qLower.includes('sensor') || qLower.includes('matlab') || qLower.includes('pendulum') || qLower.includes('balance')) {
      recommendedProject = 'Autonomous Self-Balancing Robot (ESP32, MPU6050, Lead-Lag and PID controller, complementary filter, MATLAB modeling).';
    } else if (qLower.includes('amc') || qLower.includes('modulation') || qLower.includes('radioml') || qLower.includes('i/q')) {
      recommendedProject = 'AI Automatic Modulation Classifier (AMC) (1D ResNet with Squeeze-and-Excitation attention mechanisms trained on RadioML 2018.01A raw I/Q samples).';
    } else if (qLower.includes('auth') || qLower.includes('jwt') || qLower.includes('rbac') || qLower.includes('saas')) {
      recommendedProject = 'SaaS Auth API (Python, FastAPI, JWT with refresh rotation, RBAC) & Distributed Task Runner (multiprocessing worker queue).';
    } else if (qLower.includes('eval') || qLower.includes('benchmark') || qLower.includes('dsa') || qLower.includes('test suite') || qLower.includes('edge case')) {
      recommendedProject = 'AI Evaluation Engineer at Habitat Coding Tasks & AQE (adversarial test suites, golden patches, DSA benchmarking in Python/Go/C++).';
    }

    if (recommendedProject) {
      addPart('Recommended Project to Reference', recommendedProject);
    }

    // 4. Intent-driven deep project snapshot or STAR story
    if (intent === 'project' && profile.projects && profile.projects.length > 0) {
      let matchedProj: any = undefined;

      if (qLower.includes('game') || qLower.includes('dino') || qLower.includes('tic') || qLower.includes('puzzle')) {
        matchedProj = profile.projects.find((p) => p.name.toLowerCase().includes('tictac') || p.name.toLowerCase().includes('dino'));
      } else if (qLower.includes('rag') || qLower.includes('retrieval') || qLower.includes('semantic search') || qLower.includes('bible')) {
        matchedProj = profile.projects.find((p) => p.name.toLowerCase().includes('bible')) || profile.projects.find((p) => p.name.toLowerCase().includes('opportunityos'));
      } else if (qLower.includes('vision') || qLower.includes('gesture') || qLower.includes('hand') || qLower.includes('opencv')) {
        matchedProj = profile.projects.find((p) => p.name.toLowerCase().includes('handsign'));
      } else if (qLower.includes('voice') || qLower.includes('whisper') || qLower.includes('speech')) {
        matchedProj = profile.projects.find((p) => p.name.toLowerCase().includes('whispercue') || p.name.toLowerCase().includes('jojo'));
      } else if (qLower.includes('robot') || qLower.includes('balance') || qLower.includes('pendulum')) {
        matchedProj = profile.projects.find((p) => p.name.toLowerCase().includes('balancing'));
      } else if (qLower.includes('satellite') || qLower.includes('cubesat') || qLower.includes('lora') || qLower.includes('sdr')) {
        matchedProj = profile.projects.find((p) => p.name.toLowerCase().includes('resolve') || p.name.toLowerCase().includes('cubesat'));
      } else if (qLower.includes('amc') || qLower.includes('modulation') || qLower.includes('radioml')) {
        matchedProj = profile.projects.find((p) => p.name.toLowerCase().includes('modulation'));
      } else if (qLower.includes('auth') || qLower.includes('jwt') || qLower.includes('rbac')) {
        matchedProj = profile.projects.find((p) => p.name.toLowerCase().includes('saas-auth'));
      } else if (qLower.includes('pydantic') || qLower.includes('validation')) {
        matchedProj = profile.projects.find((p) => p.name.toLowerCase().includes('validation') || p.name.toLowerCase().includes('pydantic'));
      } else if (qLower.includes('opportunity') || qLower.includes('hackathon') || qLower.includes('scholarship')) {
        matchedProj = profile.projects.find((p) => p.name.toLowerCase().includes('opportunityos'));
      } else {
        matchedProj = profile.projects.find(
          (p) =>
            p.name &&
            (qLower.includes(p.name.toLowerCase()) ||
              p.technologies?.some((t) => qLower.includes(t.toLowerCase())))
        );
      }

      // ONLY add a project snapshot if there was a real match. Do NOT blindly fall back to OpportunityOS!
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
