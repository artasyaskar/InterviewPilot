/**
 * InterviewPilot — Mobile Companion Full-Featured Server
 *
 * Runs locally in the Electron Main process.
 * Serves the ACTUAL, COMPLETE InterviewPilot React Web Application
 * to smartphones and external browsers over the local network,
 * while providing all REST and WebSocket backend APIs.
 */

import http from 'http';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { WebSocketServer, WebSocket } from 'ws';
import type { MobileServerStatus, MobileServerMessage, CodingSolution } from '../../shared/types';

export class MobileServer {
  private server: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private port = 3000;
  private clients = new Set<WebSocket>();

  // External Action Handlers injected from main process
  public onSnapSolve?: (language: string) => Promise<CodingSolution | void>;
  public onAskQuestion?: (question: string, context?: string, chatHistory?: any[]) => Promise<any>;
  public onToggleAudio?: () => void;
  public onStartAudio?: (deviceId?: string) => void;
  public onStopAudio?: () => void;
  public getSettingsHandler?: () => Promise<any>;
  public saveSettingsHandler?: (settings: any) => Promise<any>;
  public getProfileHandler?: () => Promise<any>;
  public saveProfileHandler?: (profile: any) => Promise<any>;
  public listSessionsHandler?: () => Promise<any>;
  public saveSessionHandler?: (session: any) => Promise<any>;
  public checkHealthHandler?: () => Promise<any>;
  public transcribeAudioChunkHandler?: (buffer: Buffer) => Promise<any>;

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
        console.log(`[MobileServer] Client connected (active: ${this.clients.size})`);

        this.sendToClient(ws, {
          type: 'status_update',
          payload: { connected: true, serverTime: new Date().toISOString() },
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
          console.log(`[MobileServer] Client disconnected (active: ${this.clients.size})`);
        });

        ws.on('error', (err) => {
          console.error('[MobileServer] WebSocket error:', err);
          this.clients.delete(ws);
        });
      });

      this.server.listen(this.port, '0.0.0.0', () => {
        const status = this.getStatus();
        console.log(`\n======================================================`);
        console.log(`[MobileServer] 🚀 Full InterviewPilot Web App active on:`);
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
   * Broadcast a message to all connected mobile / browser devices.
   */
  broadcast(message: MobileServerMessage): void {
    const payloadStr = JSON.stringify(message);
    for (const client of this.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payloadStr);
      }
    }
  }

  private sendToClient(client: WebSocket, message: MobileServerMessage): void {
    if (client.readyState === WebSocket.OPEN) {
      client.send(JSON.stringify(message));
    }
  }

  /**
   * Handle incoming WebSocket messages.
   */
  private async handleClientMessage(client: WebSocket, data: any): Promise<void> {
    switch (data.type) {
      case 'snap_solve':
        if (this.onSnapSolve) {
          this.broadcast({
            type: 'coding_status',
            payload: { status: 'analyzing', message: 'Analyzing laptop screen...' },
          });
          const result = await this.onSnapSolve(data.language || 'python');
          if (result) {
            this.broadcast({ type: 'coding_done', payload: result });
          }
        }
        break;

      case 'ask_question':
        if (this.onAskQuestion && data.question) {
          await this.onAskQuestion(data.question, data.context, data.chatHistory);
        }
        break;

      case 'start_audio':
        if (this.onStartAudio) {
          this.onStartAudio(data.deviceId);
        }
        break;

      case 'stop_audio':
        if (this.onStopAudio) {
          this.onStopAudio();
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
   * Handle HTTP requests: Serves REST APIs and the full React SPA.
   */
  private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = req.url || '/';

    // Enable CORS
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

    if (req.method === 'OPTIONS') {
      res.writeHead(200);
      res.end();
      return;
    }

    // --- REST API Handlers ---

    if (url === '/api/status' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(this.getStatus()));
      return;
    }

    if (url === '/api/settings') {
      if (req.method === 'GET') {
        const s = this.getSettingsHandler ? await this.getSettingsHandler() : {};
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(s));
        return;
      } else if (req.method === 'POST') {
        const body = await this.readRequestBody(req);
        if (this.saveSettingsHandler) {
          await this.saveSettingsHandler(JSON.parse(body));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
        return;
      }
    }

    if (url === '/api/profile') {
      if (req.method === 'GET') {
        const p = this.getProfileHandler ? await this.getProfileHandler() : {};
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(p));
        return;
      } else if (req.method === 'POST') {
        const body = await this.readRequestBody(req);
        if (this.saveProfileHandler) {
          await this.saveProfileHandler(JSON.parse(body));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
        return;
      }
    }

    if (url === '/api/sessions') {
      if (req.method === 'GET') {
        const sessions = this.listSessionsHandler ? await this.listSessionsHandler() : [];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(sessions));
        return;
      } else if (req.method === 'POST') {
        const body = await this.readRequestBody(req);
        if (this.saveSessionHandler) {
          await this.saveSessionHandler(JSON.parse(body));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true }));
        return;
      }
    }

    if (url === '/api/health' && req.method === 'GET') {
      const h = this.checkHealthHandler ? await this.checkHealthHandler() : { status: 'connected' };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(h));
      return;
    }

    if (url === '/api/generate' && req.method === 'POST') {
      const body = await this.readRequestBody(req);
      const parsed = JSON.parse(body);
      if (this.onAskQuestion) {
        const resp = await this.onAskQuestion(parsed.prompt, parsed.context, parsed.chatHistory);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(resp || { response: '', done: true }));
        return;
      }
    }

    if (url === '/api/snap' && req.method === 'POST') {
      const body = await this.readRequestBody(req);
      const parsed = body ? JSON.parse(body) : {};
      if (this.onSnapSolve) {
        const sol = await this.onSnapSolve(parsed.language || 'python');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, solution: sol }));
        return;
      }
    }

    // --- Serve Full Built React App (from dist/) ---

    const distDir = path.resolve(__dirname, '../../../dist');
    let filePath = path.join(distDir, url.split('?')[0]);

    // If file doesn't exist or is root route, fall back to index.html (SPA routing)
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(distDir, 'index.html');
    }

    if (fs.existsSync(filePath)) {
      const ext = path.extname(filePath).toLowerCase();
      const mimeTypes: Record<string, string> = {
        '.html': 'text/html; charset=utf-8',
        '.js': 'text/javascript; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.json': 'application/json; charset=utf-8',
        '.svg': 'image/svg+xml',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.ico': 'image/x-icon',
        '.woff2': 'font/woff2',
      };

      const contentType = mimeTypes[ext] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': contentType });
      fs.createReadStream(filePath).pipe(res);
      return;
    }

    // Fallback if dist doesn't exist yet
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<h1>InterviewPilot building... please run npm run build</h1>');
  }

  private readRequestBody(req: http.IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      let data = '';
      req.on('data', (chunk) => (data += chunk));
      req.on('end', () => resolve(data));
      req.on('error', (err) => reject(err));
    });
  }
}
