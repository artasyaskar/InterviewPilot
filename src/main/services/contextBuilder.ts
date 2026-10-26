import type {
  ConversationMemorySnapshot,
  Profile,
  ScreenContextEnvelope,
} from '../../shared/types';
import { KnowledgeChunk } from './knowledgeService';
import {
  CAREER_GOALS_RE,
  IDENTITY_BIO_RE,
  PORTFOLIO_OVERVIEW_RE,
  SHORT_IDENTITY_RE,
  SKILLS_PERSONALITY_RE,
  detectNonProjectReset,
} from './topicResetDetector';
import { normalizeTechnicalTranscript } from './transcriptionService';

export type InterviewIntent = 'greeting' | 'project' | 'behavioral' | 'career' | 'technical' | 'general';

export type InterviewDomain =
  | 'frontend'
  | 'backend_ai'
  | 'fullstack'
  | 'devops_sec'
  | 'hardware_space'
  | 'general';

interface KnownTopicRule {
  name: string;
  domain: InterviewDomain;
  patterns: RegExp[];
}

export class ContextBuilder {
  // Word-boundary triggers prevent false hits from verbs like "resolve" or nouns like "opportunity"
  private readonly knownTopics: KnownTopicRule[] = [
    {
      name: 'OpportunityOS',
      domain: 'fullstack',
      patterns: [
        /\bopportunity\s*os\b/i,
        /\boppertunityos\b/i,
        /\bsop\s+generation\b/i,
        /\bbuild\s+with\s+gemini\b/i,
        /\bxprize\b/i,
        /\bvertex\s*ai\b/i,
        /\bpro\s+users\b/i,
      ],
    },
    {
      name: 'AegisFlow / GridPulse',
      domain: 'devops_sec',
      patterns: [
        /\baegis\s*flow\b/i,
        /\bgrid\s*pulse\b/i,
        /\bhash\s+chain\b/i,
        /\bgitlab\s+transcend\b/i,
        /\bchange\s+passport\b/i,
        /\brfc\s*8785\b/i,
      ],
    },
    {
      name: 'AFTERNET',
      domain: 'backend_ai',
      patterns: [
        /\bafternet\b/i,
        /\bble\s+gatt\b/i,
        /\becdsa\s*p-?256\b/i,
        /\boffline\s+emergency\s+(?:relay|mesh)\b/i,
        /\bun-?ocha\b/i,
      ],
    },
    {
      name: 'ORBIT ZERO',
      domain: 'frontend',
      patterns: [
        /\borbit\s*zero\b/i,
        /\bmeta\s*iwer\b/i,
        /\bdraw\s+calls?\b/i,
        /\bquest\s*3\b/i,
        /\bwebxr\b/i,
      ],
    },
    {
      name: 'InterviewPilot',
      domain: 'fullstack',
      patterns: [/\binterview\s*pilot\b/i, /\bwasapi\b/i, /\bwinrt\s+ocr\b/i, /\badb\s+reverse\b/i],
    },
    {
      name: 'Game Development & Graphics',
      domain: 'frontend',
      patterns: [
        /\b3d\s*dino\b/i,
        /\btic-?tac-?toe\b/i,
        /\btictacgame\b/i,
        /\bminimax\b/i,
        /\balpha-?beta\b/i,
        /\bthree\.?js\b/i,
        /\bwebgl\b/i,
        /\bpuzzleverse\b/i,
      ],
    },
    {
      name: 'RAG & Document Intelligence',
      domain: 'backend_ai',
      patterns: [
        /\brag\b/i,
        /\bretrieval[- ]augmented\b/i,
        /\bsemantic\s+search\b/i,
        /\bbible[- ]?ai\b/i,
        /\bvector\s+search\b/i,
        /\bembeddings?\b/i,
        /\bchunking\b/i,
      ],
    },
    {
      name: 'RESOLVE 3U CubeSat',
      domain: 'hardware_space',
      patterns: [
        /\bresolve\s+(?:3u|cubesat|innovation|uet|comint|lab)\b/i,
        /\b3u\s*cubesat\b/i,
        /\bcubesat\b/i,
        /\b(?:quesat|q-?sat|cue\s*sat|cubsat|kubesat)\b/i,
        /\bopenscad\b/i,
        /\blora\s*sx1276\b/i,
        /\bsuparco\b/i,
        /\bbladerf\b/i,
        /\bmlx90640\b/i,
        /\bnanosat(?:elite|_tdoa)?\b/i,
      ],
    },
    {
      name: 'Autonomous Self-Balancing Robot',
      domain: 'hardware_space',
      patterns: [/\bself[- ]balancing\b/i, /\binverted\s+pendulum\b/i, /\bmpu6050\b/i, /\blead[- ]lag\b/i],
    },
    {
      name: 'AI Automatic Modulation Classifier',
      domain: 'hardware_space',
      patterns: [/\bmodulation\s+classif/i, /\bradioml\b/i, /\b1d\s+resnet\b/i, /\bamc\b/i],
    },
    {
      name: 'Computer Vision & Gesture Recognition',
      domain: 'backend_ai',
      patterns: [/\bhandsign\b/i, /\bsign\s+language\b/i, /\bmediapipe\b/i, /\bopencv\b/i],
    },
    {
      name: 'Voice AI & Speech Recognition',
      domain: 'backend_ai',
      patterns: [/\bwhispercue\b/i, /\bjojo\b/i, /\bspeech\s+recognition\b/i, /\bmfccs?\b/i],
    },
    {
      name: 'AI Evaluation & Benchmarking',
      domain: 'backend_ai',
      patterns: [/\bharbor\b/i, /\bhabitat\b/i, /\bafterquery\b/i, /\bgolden\s+patch/i, /\badversarial\s+test/i],
    },
    {
      name: 'Authenticated SaaS & Backend Systems',
      domain: 'backend_ai',
      patterns: [/\bsaas-auth\b/i, /\bstrawberry\s+graphql\b/i, /\boauth2\b/i, /\bdistributed-task-runner\b/i],
    },
    {
      name: 'Data Validation & Pydantic',
      domain: 'backend_ai',
      patterns: [/\bpydantic\b/i, /\bdata-validation-framework\b/i],
    },
    {
      name: 'Data Science & Machine Learning',
      domain: 'backend_ai',
      patterns: [/\btaiwanese\s+bankruptcy\b/i, /\bpm2\.?5\b/i, /\bmarch\s+ml\b/i, /\bsmote\b/i],
    },
  ];

  /**
   * Determines the active technical domain for retrieval gating and persona calibration.
   */
  detectDomain(
    question: string,
    options?: {
      activeTopic?: string;
      screenContextText?: string;
      targetRole?: string;
    }
  ): InterviewDomain {
    const q = (question || '').toLowerCase();

    const hardwareRe =
      /\b(cubesat|satellite|nanosat|esp32|raspberry\s*pi|lora|sx1276|sdr|bladerf|rtl-?sdr|tdoa|rf\s+signal|antenna|aerospace|robot|pid\b|lead[- ]lag|mpu6050|mlx90640|embedded\s+hardware|microcontroller|suparco|icmac|hardware[- ]in[- ]the[- ]loop)\b/i;
    const frontendRe =
      /\b(frontend|front-end|react|next\.?js|tailwind|css|html|dom|component|state\s+management|hooks|useeffect|usememo|re-?render|hydration|ui\/ux|responsive|accessibility|three\.?js|webgl|webxr|browser|client-side|vite)\b/i;
    const devopsRe =
      /\b(ci\/cd|gitlab|docker|cloud\s*run|devsecops|aegisflow|gridpulse|rollback|pipeline|deployment|wif|gitleaks|pipeline)\b/i;
    const backendAiRe =
      /\b(backend|back-end|fastapi|python|postgres(?:ql)?|redis|graphql|firestore|sqlite|rag\b|llm|gemini|vertex\s*ai|opportunityos|api\b|endpoint|database|auth(?:entication)?|oauth|jwt|rbac|harbor|eval(?:uation)?|celer[yi]|microservices?)\b/i;

    if (hardwareRe.test(q)) return 'hardware_space';
    if (frontendRe.test(q) && !backendAiRe.test(q)) return 'frontend';
    if (frontendRe.test(q) && backendAiRe.test(q)) return 'fullstack';
    if (devopsRe.test(q)) return 'devops_sec';
    if (backendAiRe.test(q)) return 'backend_ai';

    // Inherit from locked active project when question is a follow-up (e.g., "how did you resolve latency?")
    if (options?.activeTopic) {
      const topicMatch = this.knownTopics.find(
        (t) =>
          t.name.toLowerCase() === options.activeTopic?.toLowerCase() ||
          options.activeTopic?.toLowerCase().includes(t.name.toLowerCase())
      );
      if (topicMatch) return topicMatch.domain;
    }

    // Inherit from live screen context (e.g., micro1 window title or React code visible in IDE)
    const screen = (options?.screenContextText || '').toLowerCase();
    if (screen) {
      if (/\b(frontend|react|next\.?js|tailwind|css|micro1.*front)\b/i.test(screen) && !hardwareRe.test(screen)) {
        return 'frontend';
      }
      if (/\b(full[- ]?stack)\b/i.test(screen)) return 'fullstack';
      if (/\b(backend|fastapi|python|ai engineer|ml engineer)\b/i.test(screen) && !hardwareRe.test(screen)) {
        return 'backend_ai';
      }
      if (hardwareRe.test(screen)) return 'hardware_space';
    }

    const role = (options?.targetRole || '').toLowerCase();
    if (/\b(frontend|react|ui)\b/i.test(role)) return 'frontend';
    if (/\b(full[- ]?stack)\b/i.test(role)) return 'fullstack';
    if (/\b(aerospace|satellite|embedded|cubesat)\b/i.test(role)) return 'hardware_space';
    if (/\b(ai|backend|software|ml)\b/i.test(role)) return 'backend_ai';

    return 'general';
  }

  /**
   * Resolves follow-up questions and conversational pronouns using recent chat history & active memory.
   */
  resolveQueryWithHistory(
    question: string,
    chatHistory?: Array<{ role: 'user' | 'assistant'; content: string }>,
    memory?: ConversationMemorySnapshot
  ): { searchQuery: string; activeTopic?: string; isFollowUp: boolean } {
    const clean = normalizeTechnicalTranscript(question || '').correctedTranscript;

    if (this.isPureGreeting(clean)) {
      return { searchQuery: clean, isFollowUp: false };
    }

    let directTopic: string | undefined;
    let directDomain: InterviewDomain | undefined;
    for (const topic of this.knownTopics) {
      if (topic.patterns.some((re) => re.test(clean))) {
        directTopic = topic.name;
        directDomain = topic.domain;
        break;
      }
    }

    if (!directTopic) {
      const resetCheck = detectNonProjectReset(clean, memory?.activeProject);
      if (resetCheck.shouldResetProject) {
        return { searchQuery: clean, activeTopic: undefined, isFollowUp: false };
      }
    }

    // If user explicitly shifts between hardware and software domains, never chain the old project!
    const broadHardwareQuery = /\b(cubesat|satellite|esp32|lora|sdr|robot|aerospace|rf)\b/i.test(clean);
    const broadSoftwareQuery = /\b(frontend|react|next\.?js|tailwind|css|ui|backend|fastapi|api)\b/i.test(clean);
    const activeTopicRule = memory?.activeProject
      ? this.knownTopics.find((t) => t.name === memory.activeProject)
      : undefined;
    const isHardwareActive =
      memory?.activeProject === 'RESOLVE 3U CubeSat' || activeTopicRule?.domain === 'hardware_space';
    const isSoftwareActive = Boolean(memory?.activeProject) && !isHardwareActive;
    const compatibleActiveMemory =
      memory?.activeProject &&
      !(isHardwareActive && broadSoftwareQuery && !broadHardwareQuery) &&
      !(isSoftwareActive && broadHardwareQuery && !directTopic);

    const isAspectContinuationTrigger =
      /\b(matching|limitations?|trade[- ]?offs?|scale|scaling|gemini|sqlite|postgres|state|latency|performance|why\s+\w+|how did|what about|improve|it|that|this)\b/i.test(
        clean
      );

    if (
      compatibleActiveMemory &&
      memory?.activeProject &&
      (!directTopic || (directTopic === memory.activeProject && isAspectContinuationTrigger))
    ) {
      const memWordLen = clean.split(/\s+/).filter(Boolean).length;
      const isAspectFollowUp = !directTopic ? memWordLen <= 10 || isAspectContinuationTrigger : true;
      if (
        isAspectFollowUp &&
        !/\b(tell me about yourself|introduce yourself|walk me through your background)\b/i.test(clean)
      ) {
        return {
          searchQuery: `${clean} (Active Project: ${memory.activeProject})`,
          activeTopic: memory.activeProject,
          isFollowUp: true,
        };
      }
    }

    if (!chatHistory || chatHistory.length === 0) {
      return { searchQuery: clean, activeTopic: directTopic, isFollowUp: false };
    }

    const explicitFollowUpPattern =
      /\b(that project|this project|that system|that model|that robot|the satellite|the game|in that|for that|how did you solve that|why did you choose that|tell me more about it|what challenges did you face there|what was the result of that|any trade[- ]?offs? in that|why did you use that)\b/i;
    const isContinuationPhrase = /^(why\?|how so\?|what about it\?|can you elaborate\?|what happened next\?)$/i;

    const isFollowUp =
      (explicitFollowUpPattern.test(clean) || isContinuationPhrase.test(clean)) && !directTopic;

    let recentTopic: string | undefined;
    for (let i = chatHistory.length - 1; i >= Math.max(0, chatHistory.length - 4); i--) {
      const msgText = chatHistory[i].content || '';
      for (const topic of this.knownTopics) {
        if (topic.patterns.some((re) => re.test(msgText))) {
          recentTopic = topic.name;
          break;
        }
      }
      if (recentTopic) break;
    }

    void directDomain;
    const activeTopic = isFollowUp ? recentTopic : directTopic;

    let searchQuery = clean;
    if (isFollowUp && activeTopic) {
      searchQuery = `${clean} (Context Topic: ${activeTopic})`;
    }

    return {
      searchQuery,
      activeTopic,
      isFollowUp,
    };
  }

  isPureGreeting(text: string): boolean {
    const q = text.toLowerCase().trim();
    const words = q.replace(/[^a-z0-9\s]/g, ' ').trim().split(/\s+/);

    const pleasantryPatterns = [
      /^(how are you|how're you|how is it going|how's it going|how have you been|how do you do|how's your day)\b/i,
      /^(good morning|good afternoon|good evening|nice to meet you|pleased to meet you)\b/i,
    ];
    if (pleasantryPatterns.some((p) => p.test(q))) {
      if (
        q.includes('?') &&
        words.length > 7 &&
        /\b(project|build|work|experience|frontend|backend|react|python)\b/i.test(q)
      ) {
        return false;
      }
      return true;
    }

    if (/^(hi|hello|hey)\b/i.test(q) && words.length <= 3 && !q.includes('?')) {
      return true;
    }

    return false;
  }

  detectIntent(question: string, profile: Profile): InterviewIntent {
    const q = normalizeTechnicalTranscript(question || '').correctedTranscript.toLowerCase().trim();

    if (this.isPureGreeting(q)) {
      return 'greeting';
    }

    if (CAREER_GOALS_RE.test(q)) {
      return 'career';
    }

    if (IDENTITY_BIO_RE.test(q)) {
      return 'general';
    }

    if (SKILLS_PERSONALITY_RE.test(q)) {
      return /\b(technical skills|tech stack)\b/i.test(q) ? 'technical' : 'general';
    }

    const projectKeywordRe =
      /\b(project|repo|github|portfolio|built|build|game|dino|tic-?tac-?toe|rag|retrieval|bible-ai|opportunity\s*os|cubesat|satellite|robot|handsign|whispercue|afternet|orbit\s*zero|aegisflow|gridpulse|hackathon|openscad|suparco)\b/i;

    const matchedProjectName = profile.projects?.some((p) => p.name && q.includes(p.name.toLowerCase()));

    if (projectKeywordRe.test(q) || matchedProjectName) {
      return 'project';
    }

    const behavioralKeywords = [
      'tell me about a time',
      'have you ever',
      'give me an example',
      'how did you handle',
      'conflict',
      'challenge',
      'failure',
      'situation',
      'task',
      'action',
      'result',
      'mistake',
      'disagree',
    ];
    if (behavioralKeywords.some((keyword) => q.includes(keyword))) {
      return 'behavioral';
    }

    const careerPattern =
      /\b(future|plans?|goals?|master'?s|masters|aerospace|graduate|phd|abroad|scholarship|career|5 years|five years|where do you see yourself|next step|aspiration|long[- ]?term|short[- ]?term|why this role)\b/i;
    if (careerPattern.test(q)) {
      return 'career';
    }

    const techRe =
      /\b(react|next\.?js|fastapi|typescript|python|javascript|node|express|sql|postgres|redis|docker|kubernetes|aws|git|algorithm|data structure|microprocessor|circuit|embedded|lora|sdr|pid|lead-lag|vertex ai|gemini|minimax|three\.js|webgl|webxr|opencv|mediapipe|whisper|tailwind|css|state)\b/i;
    if (techRe.test(q)) {
      return 'technical';
    }

    return 'general';
  }

  buildContext(
    question: string,
    intent: InterviewIntent,
    profile: Profile,
    vectorChunks: KnowledgeChunk[],
    activeTopic?: string,
    isFollowUp?: boolean,
    domain: InterviewDomain = 'general'
  ): { contextString: string; chunksCount: number } {
    const contextParts: string[] = [];
    let characterLength = 0;
    const MAX_CHARS = 5200;

    const addPart = (label: string, text: string) => {
      const part = `### ${label}\n${text}\n\n`;
      if (characterLength + part.length < MAX_CHARS) {
        contextParts.push(part);
        characterLength += part.length;
        return true;
      }
      return false;
    };

    if (intent === 'greeting') {
      addPart(
        'Conversational Greeting Guidance',
        `Interviewer Greeting: Respond warmly and confidently in 1-2 short sentences (<25 words). Never pitch projects during a greeting.`
      );
      return { contextString: contextParts.join('').trim(), chunksCount: 1 };
    }

    // 1. Domain-specific Candidate Summary (ZERO unrelated hardware dumping into Frontend/AI prompts!)
    let domainHighlightLine =
      'Featured Software & AI Builds: OpportunityOS (XPRIZE Runner-Up, Next.js + Gemini + Vertex AI), AegisFlow / GridPulse (FastAPI + React + GitLab CI/Cloud Run), AFTERNET (offline BLE GATT mesh + FastAPI gateway), and ORBIT ZERO (TypeScript/Three.js WebXR).';
    if (domain === 'frontend') {
      domainHighlightLine =
        'Featured Frontend & UI Systems: OpportunityOS (Next.js, TypeScript, Tailwind CSS, Cloud Firestore), ORBIT ZERO (TypeScript, Three.js WebGL2, tuned to 39-50 draw calls/eye, 363 automated tests), AegisFlow / GridPulse (React 18 + Vite telemetry dashboard), TicTacGame_AI (Next.js + Minimax), and ControlVerse.';
    } else if (domain === 'hardware_space' || intent === 'career') {
      domainHighlightLine =
        'Featured Work Across Hardware & AI: RESOLVE 3U CubeSat (UET Lahore Research Assistant — OpenSCAD structure, ESP32 OBC + Raspberry Pi 5 payload + LoRa SX1276, educational demonstrator), NanoSat_TDOA SDR localization, Autonomous Self-Balancing Robot (PID/Lead-Lag), OpportunityOS (XPRIZE Runner-Up), and target funded MS in Aerospace/Satellite Systems/AI.';
    } else if (domain === 'devops_sec') {
      domainHighlightLine =
        'Featured DevSecOps & Backend Systems: AegisFlow / GridPulse (GitLab Duo + CI/CD, 188 pytest + 14 Vitest, Ruff/Mypy/Gitleaks/pip-audit, RFC 8785 JCS SHA-256 hash chain, Cloud Run WIF auto-rollback), Harbor 0.18.0 containerized evals, saas-auth-api, and ai-inference-gateway.';
    }

    const summary = `Candidate: ${profile.name || 'Artas Yaskar'}
Degree: Final-year BS Electrical Engineering student at UET Lahore (Expected June 2027)
${domainHighlightLine}
Tone Rule: Answer directly and confidently in first person within this exact domain. Do NOT pivot into unrelated domains.`;
    addPart('Candidate Core Summary', summary);

    // 2. Multi-turn Conversational Continuity Guidance
    if (isFollowUp && activeTopic) {
      addPart(
        'Active Conversational Context',
        `Follow-up on "${activeTopic}". Stay anchored to "${activeTopic}" directly, explain your engineering decision and trade-offs, and do NOT repeat high-level intros.`
      );
    }

    // 3. Domain-gated Best Project Recommendation & Identity / Portfolio / Skills / Personality Grounding
    const qClean = normalizeTechnicalTranscript(question || '').correctedTranscript;
    const qLower = qClean.toLowerCase();
    let recommendedProject = '';

    if (SHORT_IDENTITY_RE.test(qLower)) {
      addPart(
        'Direct Identity Guidance',
        'Give a warm, concise 1-2 sentence answer (15-30 words): I am Artas Yaskar, a final-year Electrical Engineering student at UET Lahore (expected June 2027), focused on AI, backend software, and embedded/CubeSat systems. Do NOT pitch projects or ramble unless asked.'
      );
    } else if (IDENTITY_BIO_RE.test(qLower)) {
      addPart(
        'Grounded Candidate Profile & Positioning',
        `${profile.about || 'Final-year Electrical Engineering student at UET Lahore (expected June 2027) combining AI, backend software, embedded systems, RF/SDR, and CubeSat research.'}\nWorking Mindset: Ambitious, practical builder who turns ideas into complete, tested systems and owns the engineering trade-offs honestly (student builder and research assistant — never claim senior, principal, or flight-qualified titles).`
      );
    }

    if (PORTFOLIO_OVERVIEW_RE.test(qLower) && !activeTopic) {
      const hardwareOverview =
        domain === 'general' || domain === 'hardware_space'
          ? '\n- RESOLVE 3U CubeSat Demonstrator: Research Assistant at UET Lahore; OpenSCAD 3U PETG structure (approved for SUPARCO review), ESP32 OBC + Raspberry Pi 5 + LoRa SX1276 (educational demonstrator, NOT flight-qualified).'
          : '';
      addPart(
        'Grounded Flagship Projects Overview',
        `Highlight cohesive, real tested builds concisely:\n- OpportunityOS: AI opportunity-matching & SOP platform (Next.js, TypeScript, Firebase/Firestore, Gemini, Vertex AI; <20 days launch; XPRIZE Runner-Up — 1 of 15 sharing $50k pool; 100+ users, $1,017.78 user-reported revenue).\n- AFTERNET: Offline-first Android BLE GATT emergency relay (Kotlin/Compose, Room SQLite, ECDSA P-256, FastAPI gateway; 81/81 tests, 2-phone Realme<->Itel verified).\n- ORBIT ZERO: Seated hands-only WebXR disaster satellite-triage game (TypeScript, Three.js, Meta IWER 39-50 draw calls/eye, 363 automated tests).\n- AegisFlow / GridPulse: Evidence-gated AI DevSecOps pipeline (FastAPI, React 18, GitLab Duo/CI, RFC 8785 JCS + SHA-256 hash chain, Cloud Run auto-rollback).${hardwareOverview}`
      );
    }

    if (SKILLS_PERSONALITY_RE.test(qLower)) {
      if (
        /\b(working style|strengths|weaknesses|how do you work|how do you learn|approach learning|personality|motivates|kind of engineer|values)\b/i.test(
          qLower
        )
      ) {
        addPart(
          'Grounded Personality, Working Style & Growth Mindset',
          'Practical, persistent builder who prefers shipping complete end-to-end tested systems over isolated demos. Learns by implementing, testing, debugging, and iterating; uses AI tools thoughtfully while insisting on understanding every component, failure mode, and trade-off. Actively closing the theory-depth gap between fast prototyping and formal fundamentals by studying underlying math, protocols, and reproducible testing.'
        );
      }
      if (/\b(skills|tech stack)\b/i.test(qLower)) {
        const hwSkillsLine =
          domain === 'general' || domain === 'hardware_space'
            ? '\n- Embedded, RF & Space: ESP32, Raspberry Pi 5, OpenSCAD, LoRa SX1276, UART, RTL-SDR V3, MATLAB'
            : '';
        addPart(
          'Calibrated Technical Skills Inventory',
          `- Languages: Python, TypeScript, JavaScript, Kotlin, C/C++, SQL\n- Web & Backend: FastAPI, Node.js/Express, React, Next.js, Tailwind CSS, Three.js/WebXR, Electron\n- AI & Retrieval: Google Gemini, Vertex AI, RAG, ONNX Runtime (MiniLM-L6-v2), Ollama, llama.cpp\n- Data & DevOps: PostgreSQL, Cloud Firestore, Firebase Auth, SQLite/Room, Docker, GitLab CI/CD, Google Cloud Run, pytest, Vitest, Playwright${hwSkillsLine}\nCalibration Rule: Tie each skill to the exact project where you used it and your honest level of hands-on contribution — never claim expert or production mastery on exposure-only tools.`
        );
      }
    }

    if (
      domain === 'frontend' ||
      /\b(frontend|front-end|react|next\.?js|tailwind|css|state|component|re-?render|hydration|ui)\b/i.test(qLower)
    ) {
      recommendedProject = `Primary Frontend Projects to Cite:
- OpportunityOS (OpportunityOS-AI): Next.js, TypeScript, Tailwind CSS, Firebase Auth, Cloud Firestore. Built in <20 days; unified Knowledge Vault + interactive gap analysis + SOP editor (XPRIZE Runner-Up).
- ORBIT ZERO: TypeScript & Three.js WebGL2 cockpit tuned down from 85-104 to 39-50 draw calls/eye with zero per-frame allocations (354 Vitest + 9 Playwright E2E).
- AegisFlow / GridPulse Frontend: React 18 + Vite analytics dashboard with live /healthz probe, dispatch sliders, and 14 Vitest tests.`;
    } else if (/\b(game|dino|tic-?tac|minimax|webgl|three\.?js|puzzle)\b/i.test(qLower)) {
      recommendedProject =
        'ORBIT ZERO (Three.js/TypeScript WebXR, 39-50 draw calls/eye, 363 tests), TicTacGame_AI (Next.js + Minimax Alpha-Beta), and 3D_DinoGame (Three.js AABB collision loop).';
    } else if (/\b(rag|retrieval|semantic search|bible|chunking)\b/i.test(qLower)) {
      recommendedProject =
        'Project.Bible-Ai (Next.js + FastAPI sliding-window RAG with citations) and OpportunityOS Knowledge Vault (Vertex AI + Gemini matching over Firestore profiles).';
    } else if (/\b(opportunity\s*os|hackathon|revenue|pro users|xprize|vertex\s*ai)\b/i.test(qLower)) {
      recommendedProject =
        'OpportunityOS (Next.js, TypeScript, Firestore, Gemini/Vertex AI — built in <20 days, XPRIZE Runner-Up 1 of 15 sharing $50k pool, Top 25 of 26,345, 100+ users / 58 Pro / $1,017.78 user-reported revenue).';
    } else if (/\b(aegisflow|gridpulse|ci\/cd|gitlab|devsecops|cloud run|hash chain)\b/i.test(qLower)) {
      recommendedProject =
        'AegisFlow / GridPulse (GitLab Duo + CI/CD, FastAPI + React 18, 188 pytest + 14 Vitest, RFC 8785 JCS + SHA-256 linear hash-chain ledger, Cloud Run WIF 3-probe <1500ms auto-rollback).';
    } else if (/\b(afternet|ble|offline|emergency|mesh|ecdsa)\b/i.test(qLower)) {
      recommendedProject =
        'AFTERNET (Kotlin Jetpack Compose + Android BLE GATT + Room SQLite + FastAPI gateway + ECDSA P-256; 81/81 tests passing, 2-phone Realme<->Itel validated; SQLite encryption at rest unimplemented in MVP).';
    } else if (
      domain === 'hardware_space' &&
      /\b(satellite|embedded|cubesat|openscad|structure|suparco|sdr|rf|lora|hardware|aerospace|nanosat|tdoa)\b/i.test(qLower)
    ) {
      recommendedProject =
        'RESOLVE 3U CubeSat Engineering Demonstrator (UET Lahore RA): 100 x 100 x 340 mm 3U 3D-printed PETG structural model designed in OpenSCAD, approved by project director for SUPARCO-associated professional review (educational demonstrator — NOT flight-qualified / NOT launch-vibration or thermal-vacuum certified). Dual-computer architecture: ESP32 OBC + Raspberry Pi 5 payload over UART + 433 MHz LoRa SX1276 + MLX90640 thermal + RTL-SDR/NanoSat_TDOA RF experiments; 3x Space Camp presenter; ICMAC 2027 manuscript planned (not published).';
    } else if (/\b(robot|pid|lead-lag|mpu6050|pendulum|balance)\b/i.test(qLower)) {
      recommendedProject =
        'Autonomous Self-Balancing Robot (ESP32, MPU6050 IMU, complementary filter, hybrid PID + Lead-Lag controller modeled in MATLAB).';
    } else if (/\b(auth|jwt|rbac|saas|gateway|inference|celery|redis)\b/i.test(qLower)) {
      recommendedProject =
        'saas-auth-api (FastAPI, PostgreSQL 15, Redis 7, Elasticsearch, Strawberry GraphQL, JWT/OAuth2/2FA) & ai-inference-gateway (Celery batching, 24h Redis cache).';
    } else if (/\b(harbor|eval|benchmark|dsa|habitat|afterquery)\b/i.test(qLower)) {
      recommendedProject =
        'Harbor 0.18.0 AI Evaluations (grid-resilience-bess-decision-task: 5 data formats, 29 binary rubrics, @sha256 Docker) & Habitat / AfterQuery AI coding-task evaluation.';
    }

    if (recommendedProject) {
      addPart('Recommended Project to Reference', recommendedProject);
    }

    // 4. Intent-driven deep project snapshot or STAR story (domain-safe + activeTopic priority)
    let matchedProj: any = undefined;
    if (intent === 'project' && profile.projects && profile.projects.length > 0 && !PORTFOLIO_OVERVIEW_RE.test(qLower)) {
      if (activeTopic) {
        const activeFirstToken = activeTopic.split(/[\/\s]+/)[0].toLowerCase();
        matchedProj = profile.projects.find((p) =>
          p.name?.toLowerCase().includes(activeFirstToken)
        );
      }
      if (!matchedProj && domain !== 'hardware_space' && /\b(frontend|react|next\.?js|ui|tailwind)\b/i.test(qLower)) {
        matchedProj =
          profile.projects.find((p) => p.name.toLowerCase().includes('opportunityos')) ||
          profile.projects.find((p) => p.name.toLowerCase().includes('orbit zero'));
      } else if (!matchedProj && /\b(opportunity\s*os|xprize|scholarship)\b/i.test(qLower)) {
        matchedProj = profile.projects.find((p) => p.name.toLowerCase().includes('opportunityos'));
      } else if (
        !matchedProj &&
        /\b(cubesat|openscad|suparco|resolve\s+(?:3u|cubesat|innovation|uet|comint)|satellite|lora|sdr)\b/i.test(qLower)
      ) {
        matchedProj = profile.projects.find((p) => p.name.toLowerCase().includes('resolve') || p.name.toLowerCase().includes('cubesat'));
      } else if (!matchedProj && /\b(robot|balance|pendulum)\b/i.test(qLower)) {
        matchedProj = profile.projects.find((p) => p.name.toLowerCase().includes('balancing'));
      } else if (!matchedProj && /\b(rag|bible)\b/i.test(qLower)) {
        matchedProj = profile.projects.find((p) => p.name.toLowerCase().includes('bible'));
      }

      if (matchedProj) {
        const snapshot = `Project: ${matchedProj.name}
Description: ${matchedProj.description}
Architecture: ${matchedProj.architecture || ''}
Challenge & Solution: ${matchedProj.challenges || ''} -> ${matchedProj.solutions || ''}
Technologies: ${matchedProj.technologies?.join(', ') || ''}`;
        addPart('Featured Project Snapshot', snapshot);
      }
    } else if (intent === 'behavioral' && profile.starStories) {
      const matchedStory =
        profile.starStories.find((s) => s.tags?.some((tag) => qLower.includes(tag.toLowerCase()))) ||
        profile.starStories[0];
      if (matchedStory) {
        addPart(
          'Grounded STAR Story',
          `Situation: ${matchedStory.situation}\nTask: ${matchedStory.task}\nAction: ${matchedStory.action}\nResult: ${matchedStory.result}`
        );
      }
    } else if (intent === 'career' && profile.careerGoals) {
      const g = profile.careerGoals;
      addPart(
        "Grounded Career & Master's Study Goals",
        `Short-Term & Study Goals: ${g.shortTerm}\nLong-Term Goal: ${g.longTerm}\nTarget Pathways: ${(g.targetRoles || []).join(', ')}\nCalibration: Target Master's/research programs abroad (e.g., UIUC, Georgetown SCS, CMKL AiCE) are target outreach goals, NOT confirmed admissions; ICMAC 2027 manuscript is planned/in preparation, NOT published.`
      );
    }

    // 5. Retrieved Domain-Filtered Knowledge Passages
    const softNonHardwareDomain = domain === 'frontend' || domain === 'backend_ai' || domain === 'fullstack' || domain === 'devops_sec';
    const explicitHwInQ = /\b(cubesat|esp32|lora|sdr|bladerf|tdoa|robot|aerospace|satellite|openscad|suparco)\b/i.test(qLower);

    let loadedChunks = 0;
    for (const chunk of vectorChunks) {
      if (matchedProj && chunk.source === 'project' && chunk.meta?.name === matchedProj.name) continue;
      if (intent === 'behavioral' && chunk.source === 'star_story') continue;

      let passageText = chunk.content;
      if (softNonHardwareDomain && !explicitHwInQ) {
        // Strip stray CubeSat/ESP32/LoRa clauses from mixed multi-project bio/summary passages
        passageText = passageText
          .split(/(?<=[.!?])\s+|\n+/)
          .filter((line) => !/\b(cubesat|resolve\s*3u|esp32|lora\s*sx1276|bladerf|rtl-?sdr|mlx90640|suparco)\b/i.test(line))
          .join(' ')
          .trim();
        if (!passageText || passageText.length < 30) continue;
      }

      if (addPart(`Evidence ${loadedChunks + 1} (${chunk.meta?.section || chunk.source})`, passageText)) {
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

  /**
   * Aligns fresh screen OCR / editor context with freshly transcribed spoken audio.
   * Rejects stale screen frames and explicitly subordinates conflicting OCR so screen
   * noise never overwrites clear spoken interviewer questions.
   */
  reconcileAudioAndScreenContext(
    audioQuestion: string,
    screenEnvelope: ScreenContextEnvelope | null,
    isFresh: boolean
  ): {
    effectiveScreenText?: string;
    conflictDetected: boolean;
    resolutionNote: string;
    screenSeqUsed?: number;
  } {
    if (!screenEnvelope || !isFresh) {
      return {
        effectiveScreenText: undefined,
        conflictDetected: false,
        resolutionNote: 'stale_or_absent_screen_ignored',
      };
    }

    const regionText = (screenEnvelope.detected_regions || [])
      .map((r) => r.formatted_text)
      .filter(Boolean)
      .join('\n')
      .slice(0, 1200);
    const editorSnippet = screenEnvelope.editor_context
      ? `${screenEnvelope.editor_context.file_name}\n${screenEnvelope.editor_context.full_text.slice(0, 1200)}`
      : '';
    const screenSummary = [
      screenEnvelope.active_window?.title || '',
      screenEnvelope.uia_text || '',
      editorSnippet || regionText,
    ]
      .filter(Boolean)
      .join('\n')
      .trim();

    if (!screenSummary) {
      return {
        effectiveScreenText: undefined,
        conflictDetected: false,
        resolutionNote: 'empty_screen_content',
      };
    }

    const findTopic = (text: string) => {
      for (const topic of this.knownTopics) {
        if (topic.patterns.some((re) => re.test(text))) {
          return topic.name;
        }
      }
      return undefined;
    };

    const audioTopic = findTopic(audioQuestion);
    const screenTopic = findTopic(screenSummary);
    const conflictDetected = Boolean(audioTopic && screenTopic && audioTopic !== screenTopic);

    if (conflictDetected) {
      return {
        effectiveScreenText: `[SECONDARY CONCURRENT SCREEN CONTEXT Seq #${screenEnvelope.sequence_id} | Window="${screenEnvelope.active_window?.title || 'Desktop'}" — Screen shows "${screenTopic}", while SPOKEN AUDIO clearly asks about "${audioTopic}". Prioritize SPOKEN AUDIO and never let screen text override the spoken question.]\n${screenSummary.slice(0, 600)}`,
        conflictDetected: true,
        resolutionNote: `audio_prioritized_over_conflicting_screen (${audioTopic} vs ${screenTopic})`,
        screenSeqUsed: screenEnvelope.sequence_id,
      };
    }

    return {
      effectiveScreenText: screenSummary,
      conflictDetected: false,
      resolutionNote: 'aligned_with_audio',
      screenSeqUsed: screenEnvelope.sequence_id,
    };
  }
}
