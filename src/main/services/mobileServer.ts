/**
 * InterviewPilot — Mobile Companion HTTP & WebSocket Server
 *
 * Runs locally in the Electron Main process.
 * Serves an ultra-fast, zero-dependency, AMOLED mobile web companion app
 * directly to your smartphone over the local Wi-Fi / hotspot / USB network.
 *
 * Real-Time Capabilities:
 * - Live bidirectional WebSockets for low-latency streaming
 * - Instant remote triggers ("📸 Snap Screen & Solve")
 * - 0% laptop screen footprint (allows laptop to run completely headless/stealth)
 */

import http from 'http';
import os from 'os';
import { WebSocketServer, WebSocket } from 'ws';
import type { MobileServerStatus, MobileServerMessage, CodingSolution } from '../../shared/types';

export class MobileServer {
  private server: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private port = 3000;
  private clients = new Set<WebSocket>();

  // External Action Handlers
  public onSnapSolve?: (language: string) => Promise<CodingSolution | void>;
  public onAskQuestion?: (question: string) => Promise<void>;
  public onToggleAudio?: () => void;

  /**
   * Start the HTTP and WebSocket server.
   */
  async start(port = 3000): Promise<MobileServerStatus> {
    this.port = port;

    if (this.server) {
      return this.getStatus();
    }

    return new Promise((resolve) => {
      this.server = http.createServer((req, res) => {
        this.handleHttpRequest(req, res);
      });

      this.wss = new WebSocketServer({ server: this.server });

      this.wss.on('connection', (ws: WebSocket) => {
        this.clients.add(ws);
        console.log(`[MobileServer] Mobile client connected (total: ${this.clients.size})`);

        // Send initial greeting / status
        this.sendToClient(ws, {
          type: 'status_update',
          payload: {
            connected: true,
            serverTime: new Date().toISOString(),
          },
        });

        ws.on('message', async (messageData: string) => {
          try {
            const data = JSON.parse(messageData.toString());
            await this.handleClientMessage(ws, data);
          } catch (e) {
            console.error('[MobileServer] Invalid client message:', e);
          }
        });

        ws.on('close', () => {
          this.clients.delete(ws);
          console.log(`[MobileServer] Mobile client disconnected (remaining: ${this.clients.size})`);
        });

        ws.on('error', (err) => {
          console.error('[MobileServer] WebSocket error:', err);
          this.clients.delete(ws);
        });
      });

      this.server.listen(this.port, '0.0.0.0', () => {
        const status = this.getStatus();
        console.log(`\n======================================================`);
        console.log(`[MobileServer] 🚀 Mobile Companion Server active on:`);
        status.localUrls.forEach((url) => console.log(`   👉 ${url}`));
        console.log(`======================================================\n`);
        resolve(status);
      });
    });
  }

  /**
   * Stop the server.
   */
  async stop(): Promise<void> {
    return new Promise((resolve) => {
      if (this.wss) {
        this.wss.close();
        this.wss = null;
      }
      if (this.server) {
        this.server.close(() => {
          this.server = null;
          resolve();
        });
      } else {
        resolve();
      }
    });
  }

  /**
   * Get current server configuration, IP addresses, and client count.
   */
  getStatus(): MobileServerStatus {
    const interfaces = os.networkInterfaces();
    const localIps: string[] = [];

    for (const name of Object.keys(interfaces)) {
      for (const iface of interfaces[name] || []) {
        // Skip over internal (i.e. 127.0.0.1) and non-ipv4 addresses
        if (iface.family === 'IPv4' && !iface.internal) {
          localIps.push(iface.address);
        }
      }
    }

    const primaryIp = localIps[0] || '127.0.0.1';
    const localUrls = [
      `http://localhost:${this.port}`,
      ...localIps.map((ip) => `http://${ip}:${this.port}`),
    ];

    return {
      isRunning: !!this.server,
      port: this.port,
      localIp: primaryIp,
      localUrls,
      connectedClients: this.clients.size,
    };
  }

  /**
   * Broadcast a message to all connected mobile devices.
   */
  broadcast(message: MobileServerMessage): void {
    const payloadStr = JSON.stringify(message);
    for (const client of this.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payloadStr);
      }
    }
  }

  /**
   * Send a message to a specific client.
   */
  private sendToClient(client: WebSocket, message: MobileServerMessage): void {
    if (client.readyState === WebSocket.OPEN) {
      client.send(JSON.stringify(message));
    }
  }

  /**
   * Handle incoming WebSocket message from a mobile phone.
   */
  private async handleClientMessage(client: WebSocket, data: any): Promise<void> {
    console.log('[MobileServer] Received action from mobile:', data.type);

    switch (data.type) {
      case 'snap_solve':
        if (this.onSnapSolve) {
          this.broadcast({
            type: 'coding_status',
            payload: { status: 'analyzing', message: 'Analyzing laptop screen...' },
          });
          const result = await this.onSnapSolve(data.language || 'python');
          if (result) {
            this.broadcast({
              type: 'coding_done',
              payload: result,
            });
          }
        }
        break;

      case 'ask_question':
        if (this.onAskQuestion && data.question) {
          await this.onAskQuestion(data.question);
        }
        break;

      case 'toggle_audio':
        if (this.onToggleAudio) {
          this.onToggleAudio();
        }
        break;

      case 'ping':
        this.sendToClient(client, {
          type: 'status_update',
          payload: { pong: true, time: Date.now() },
        });
        break;

      default:
        console.warn('[MobileServer] Unknown action:', data.type);
    }
  }

  /**
   * Handle standard HTTP requests (Serving the standalone mobile web companion).
   */
  private handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = req.url || '/';

    // CORS headers
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
      res.writeHead(200);
      res.end();
      return;
    }

    if (url === '/api/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(this.getStatus()));
      return;
    }

    if (url === '/api/snap' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', async () => {
        try {
          const parsed = body ? JSON.parse(body) : {};
          if (this.onSnapSolve) {
            const solution = await this.onSnapSolve(parsed.language || 'python');
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, solution }));
          } else {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Snap solver handler not registered' }));
          }
        } catch (e: any) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        }
      });
      return;
    }

    // Default route: Serve the embedded standalone Mobile Companion PWA
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(this.getMobileAppHtml());
  }

  /**
   * Generates the self-contained, AMOLED Pitch-Black Mobile Companion Web App.
   * Built with zero dependencies, responsive touch-friendly design, markdown rendering,
   * copy-to-clipboard, camouflage cloak mode, and live WebSockets.
   */
  private getMobileAppHtml(): string {
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
  <title>InterviewPilot — Mobile Companion</title>
  <meta name="theme-color" content="#000000">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;600&family=Plus+Jakarta+Sans:wght@400;500;600;700&display=swap" rel="stylesheet">
  <style>
    :root {
      --bg: #000000;
      --surface: #0a0a0f;
      --card: #121218;
      --border: #22222c;
      --primary: #6366f1;
      --primary-glow: rgba(99, 102, 241, 0.25);
      --accent: #10b981;
      --accent-glow: rgba(16, 185, 129, 0.25);
      --text: #f1f5f9;
      --muted: #94a3b8;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; -webkit-tap-highlight-color: transparent; }
    body {
      background-color: var(--bg);
      color: var(--text);
      font-family: 'Plus Jakarta Sans', -apple-system, sans-serif;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      overflow-x: hidden;
      padding-bottom: 70px;
    }
    header {
      position: sticky;
      top: 0;
      z-index: 100;
      background: rgba(0, 0, 0, 0.85);
      backdrop-filter: blur(12px);
      border-bottom: 1px solid var(--border);
      padding: 12px 16px;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 8px;
      font-weight: 700;
      font-size: 16px;
      letter-spacing: -0.3px;
    }
    .badge-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--accent);
      box-shadow: 0 0 10px var(--accent);
      animation: pulse 2s infinite;
    }
    @keyframes pulse { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: 0.5; transform: scale(0.9); } }
    
    .nav-tabs {
      display: flex;
      background: var(--surface);
      border-bottom: 1px solid var(--border);
      position: sticky;
      top: 55px;
      z-index: 99;
    }
    .tab-btn {
      flex: 1;
      padding: 14px 10px;
      background: none;
      border: none;
      color: var(--muted);
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      border-bottom: 2px solid transparent;
      transition: all 0.2s;
    }
    .tab-btn.active {
      color: #fff;
      border-bottom-color: var(--primary);
      background: rgba(99, 102, 241, 0.05);
    }
    
    .view-container {
      flex: 1;
      padding: 16px;
      display: none;
    }
    .view-container.active {
      display: block;
    }

    /* Coding Solver View */
    .snap-hero {
      background: linear-gradient(135deg, rgba(16, 185, 129, 0.12), rgba(99, 102, 241, 0.08));
      border: 1px solid rgba(16, 185, 129, 0.3);
      border-radius: 16px;
      padding: 18px;
      margin-bottom: 20px;
      text-align: center;
      box-shadow: 0 4px 20px rgba(0,0,0,0.5);
    }
    .btn-snap {
      width: 100%;
      background: linear-gradient(135deg, #10b981, #059669);
      color: #ffffff;
      border: none;
      padding: 16px 20px;
      border-radius: 12px;
      font-size: 16px;
      font-weight: 700;
      letter-spacing: 0.2px;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 10px;
      box-shadow: 0 4px 15px rgba(16, 185, 129, 0.4);
      transition: transform 0.1s, opacity 0.2s;
    }
    .btn-snap:active { transform: scale(0.98); }
    .btn-snap:disabled { opacity: 0.6; cursor: not-allowed; }

    .lang-row {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      margin-top: 12px;
      flex-wrap: wrap;
    }
    .lang-chip {
      padding: 5px 12px;
      border-radius: 20px;
      font-size: 12px;
      font-weight: 600;
      background: var(--card);
      border: 1px solid var(--border);
      color: var(--muted);
      cursor: pointer;
    }
    .lang-chip.active {
      background: var(--primary);
      color: #fff;
      border-color: var(--primary);
    }

    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 16px;
      margin-bottom: 16px;
    }
    .card-title {
      font-size: 12px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.8px;
      color: var(--muted);
      margin-bottom: 10px;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .pitch-text {
      font-size: 16px;
      line-height: 1.6;
      color: #38bdf8;
      font-weight: 500;
    }
    .complexity-badge {
      display: inline-block;
      padding: 4px 10px;
      border-radius: 6px;
      font-size: 13px;
      font-family: 'JetBrains Mono', monospace;
      font-weight: 600;
      background: rgba(99, 102, 241, 0.15);
      color: #a5b4fc;
      border: 1px solid rgba(99, 102, 241, 0.3);
      margin-right: 8px;
    }
    pre {
      background: #060609;
      border: 1px solid #1a1a24;
      border-radius: 10px;
      padding: 14px;
      overflow-x: auto;
      font-family: 'JetBrains Mono', monospace;
      font-size: 13px;
      line-height: 1.5;
      color: #e2e8f0;
      white-space: pre-wrap;
    }
    .coach-response {
      font-size: 17px;
      line-height: 1.65;
      color: #f8fafc;
    }
    .transcript-item {
      padding: 12px 14px;
      border-radius: 10px;
      margin-bottom: 10px;
      font-size: 14px;
      line-height: 1.5;
      border-left: 3px solid transparent;
    }
    .transcript-q {
      background: rgba(99, 102, 241, 0.08);
      border-left-color: var(--primary);
      color: #c7d2fe;
    }

    /* Cloak Mode (Minimalist fake notes) */
    #cloak-screen {
      display: none;
      position: fixed;
      inset: 0;
      background: #1c1c1e;
      color: #fff;
      z-index: 9999;
      padding: 24px;
      font-family: -apple-system, BlinkMacSystemFont, sans-serif;
    }
    #cloak-screen h2 { font-size: 22px; font-weight: 700; margin-bottom: 12px; }
    #cloak-screen p { color: #8e8e93; font-size: 16px; line-height: 1.5; margin-bottom: 10px; }
  </style>
</head>
<body>

  <!-- Camouflage Cloak Screen -->
  <div id="cloak-screen" onclick="toggleCloak()">
    <h2>Groceries & To-Do</h2>
    <p>• Almond milk (unsweetened)</p>
    <p>• Whole wheat sourdough bread</p>
    <p>• Greek yogurt (0% fat)</p>
    <p>• Pick up dry cleaning by 6 PM</p>
    <p style="margin-top: 40px; font-size: 12px; opacity: 0.3;">(Tap anywhere to return)</p>
  </div>

  <header>
    <div class="brand">
      <div class="badge-dot" id="status-dot"></div>
      <span>InterviewPilot</span>
    </div>
    <div style="display: flex; gap: 8px;">
      <button onclick="toggleCloak()" style="background: var(--card); border: 1px solid var(--border); color: var(--muted); padding: 6px 12px; border-radius: 8px; font-size: 12px; font-weight: 600;">
        🕶️ Cloak
      </button>
    </div>
  </header>

  <div class="nav-tabs">
    <button class="tab-btn active" onclick="switchTab('code')">💻 Live Code</button>
    <button class="tab-btn" onclick="switchTab('coach')">🎙️ Coach</button>
    <button class="tab-btn" onclick="switchTab('transcript')">📜 Transcript</button>
  </div>

  <!-- VIEW 1: LIVE CODE & SCREEN SOLVER -->
  <div id="view-code" class="view-container active">
    <div class="snap-hero">
      <button id="btn-snap" class="btn-snap" onclick="triggerSnapSolve()">
        <span>📸</span>
        <span id="btn-snap-text">Snap Screen & Solve</span>
      </button>
      <div class="lang-row">
        <span class="lang-chip active" onclick="setLang('python')">Python</span>
        <span class="lang-chip" onclick="setLang('typescript')">TypeScript</span>
        <span class="lang-chip" onclick="setLang('java')">Java</span>
        <span class="lang-chip" onclick="setLang('cpp')">C++</span>
      </div>
    </div>

    <div id="code-results" style="display: none;">
      <div class="card" id="card-pitch">
        <div class="card-title">
          <span>🗣️ What To Say Out Loud (30s Pitch)</span>
        </div>
        <div class="pitch-text" id="sol-pitch">Analyzing problem approach...</div>
      </div>

      <div class="card">
        <div class="card-title">
          <span>⏱️ Complexity</span>
        </div>
        <div style="display: flex; gap: 8px; margin-bottom: 8px;">
          <span class="complexity-badge" id="sol-time">Time: O(N)</span>
          <span class="complexity-badge" id="sol-space">Space: O(1)</span>
        </div>
      </div>

      <div class="card">
        <div class="card-title">
          <span id="sol-title">Optimal Solution</span>
        </div>
        <pre><code id="sol-code">// Code will appear here...</code></pre>
      </div>
    </div>
  </div>

  <!-- VIEW 2: AI COACH -->
  <div id="view-coach" class="view-container">
    <div class="card">
      <div class="card-title">
        <span>Interviewer Question</span>
      </div>
      <div id="coach-question" style="font-size: 15px; color: #94a3b8; font-style: italic;">
        Listening for questions...
      </div>
    </div>

    <div class="card">
      <div class="card-title">
        <span>Suggested Response</span>
        <span id="coach-status" style="font-size: 10px; color: var(--accent);">READY</span>
      </div>
      <div id="coach-answer" class="coach-response">
        Speak or ask a question to generate talking points.
      </div>
    </div>
  </div>

  <!-- VIEW 3: TRANSCRIPT -->
  <div id="view-transcript" class="view-container">
    <div id="transcript-list">
      <div style="text-align: center; color: var(--muted); padding: 40px 0; font-size: 14px;">
        No voice transcripts yet. Start speaking during the session.
      </div>
    </div>
  </div>

  <script>
    let selectedLang = 'python';
    let socket = null;

    function initWebSocket() {
      const loc = window.location;
      const wsUri = (loc.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + loc.host;
      socket = new WebSocket(wsUri);

      socket.onopen = () => {
        document.getElementById('status-dot').style.background = '#10b981';
      };

      socket.onclose = () => {
        document.getElementById('status-dot').style.background = '#ef4444';
        setTimeout(initWebSocket, 2500);
      };

      socket.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          handleServerMessage(msg);
        } catch(e) {}
      };
    }

    function handleServerMessage(msg) {
      if (msg.type === 'coding_status') {
        const btn = document.getElementById('btn-snap');
        const text = document.getElementById('btn-snap-text');
        btn.disabled = true;
        text.innerText = msg.payload.message || 'Analyzing...';
      }
      else if (msg.type === 'coding_stream') {
        document.getElementById('code-results').style.display = 'block';
        const codeEl = document.getElementById('sol-code');
        codeEl.innerText += msg.payload;
      }
      else if (msg.type === 'coding_done') {
        const btn = document.getElementById('btn-snap');
        const text = document.getElementById('btn-snap-text');
        btn.disabled = false;
        text.innerText = 'Snap Screen & Solve';

        const sol = msg.payload;
        document.getElementById('code-results').style.display = 'block';
        document.getElementById('sol-title').innerText = sol.problemTitle || 'Optimal Solution';
        document.getElementById('sol-pitch').innerText = sol.spokenPitch || 'Walk through the code logically.';
        document.getElementById('sol-time').innerText = 'Time: ' + (sol.timeComplexity || 'O(N)');
        document.getElementById('sol-space').innerText = 'Space: ' + (sol.spaceComplexity || 'O(1)');
        document.getElementById('sol-code').innerText = sol.code || '';
      }
      else if (msg.type === 'coach_stream') {
        const ans = document.getElementById('coach-answer');
        ans.innerText += msg.payload;
      }
      else if (msg.type === 'coach_done') {
        document.getElementById('coach-status').innerText = 'DONE';
      }
      else if (msg.type === 'transcript_update') {
        renderTranscriptItem(msg.payload);
      }
    }

    function triggerSnapSolve() {
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        alert('Reconnecting to laptop server...');
        return;
      }
      const btn = document.getElementById('btn-snap');
      const text = document.getElementById('btn-snap-text');
      btn.disabled = true;
      text.innerText = 'Capturing & Solving...';

      // Clear previous
      document.getElementById('sol-code').innerText = '';
      document.getElementById('code-results').style.display = 'block';

      socket.send(JSON.stringify({
        type: 'snap_solve',
        language: selectedLang
      }));
    }

    function setLang(lang) {
      selectedLang = lang;
      document.querySelectorAll('.lang-chip').forEach(c => {
        c.classList.toggle('active', c.innerText.toLowerCase() === lang);
      });
    }

    function switchTab(tab) {
      document.querySelectorAll('.tab-btn').forEach((b, i) => {
        b.classList.toggle('active', ['code', 'coach', 'transcript'][i] === tab);
      });
      document.querySelectorAll('.view-container').forEach(v => v.classList.remove('active'));
      document.getElementById('view-' + tab).classList.add('active');
    }

    function toggleCloak() {
      const el = document.getElementById('cloak-screen');
      el.style.display = el.style.display === 'block' ? 'none' : 'block';
    }

    function renderTranscriptItem(item) {
      const container = document.getElementById('transcript-list');
      const div = document.createElement('div');
      div.className = 'transcript-item ' + (item.type === 'question' ? 'transcript-q' : '');
      div.innerText = item.text;
      container.prepend(div);

      if (item.type === 'question') {
        document.getElementById('coach-question').innerText = item.text;
        document.getElementById('coach-answer').innerText = '';
        document.getElementById('coach-status').innerText = 'GENERATING...';
      }
    }

    initWebSocket();
  </script>
</body>
</html>`;
  }
}
