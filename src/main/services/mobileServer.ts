/**
 * InterviewPilot — Hardened Mobile Companion Server
 *
 * Security & Reliability guarantees:
 * - Binds `127.0.0.1` by default for USB `adb reverse` (`usb_localhost` mode).
 * - When `lanModeEnabled` is true, binds `0.0.0.0` (`lan_pin`) and enforces a constant-time
 *   6-digit PIN exchange (`POST /api/pair`) + Bearer token on ALL HTTP & WS endpoints.
 * - Strict CORS & WebSocket `Origin` allowlist (never `Access-Control-Allow-Origin: *`).
 * - Sliding-window PIN brute-force rate limiter (5 failures / 60s -> HTTP 429 lockout).
 * - Expiring session tokens (`expiresAt`), `POST /api/session/revoke`, and `POST /api/session/rotate-pin`.
 * - Masks API keys via `maskSettings()` and scrubs any leaked keys via `sanitizeSecrets()`.
 */

import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { WebSocketServer, WebSocket } from 'ws';
import type {
  AdbDeviceInfo,
  AnswerLengthMode,
  AnswerPivotAction,
  AudioLoopbackStatus,
  CodingSolution,
  CompanionChatMessage,
  CompanionSessionInfo,
  ConversationMemorySnapshot,
  EditorBridgeContext,
  InterviewMode,
  LiveQualityEvaluation,
  MobileServerMessage,
  MobileServerStatus,
  ScreenContextEnvelope,
  SessionDebrief,
  TurnStateSnapshot,
} from '../../shared/types';
import { maskSettings, sanitizeSecrets } from './securityUtils';

interface TokenRecord {
  createdAt: number;
  expiresAt: number;
  mode: 'usb' | 'lan';
}

interface PairAttemptState {
  timestamps: number[];
  lockedUntil: number;
}

export class MobileServer {
  private server: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private port = 3000;
  private bindMode: 'usb_localhost' | 'lan_pin' = 'usb_localhost';
  private sessionId = `sess_${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  private startedAt = new Date().toISOString();
  private pairingPin = String(100000 + crypto.randomInt(900000));
  private tokenTtlMs: number;
  private tokenStore = new Map<string, TokenRecord>();
  private pairFailures = new Map<string, PairAttemptState>();
  private clients = new Set<WebSocket>();
  private clientTokens = new Map<WebSocket, string>();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private msgSeq = 0;

  // Rate limit constants
  private readonly maxPairFailures = 5;
  private readonly pairWindowMs = 60_000;
  private readonly pairLockoutMs = 300_000;

  // External Action Handlers injected from main process
  public onSnapSolve?: (language: string, customPrompt?: string) => Promise<CodingSolution | void>;
  public onAskQuestion?: (
    question: string,
    context?: string,
    chatHistory?: any[],
    options?: { includeScreen?: boolean; forceFreshScreen?: boolean }
  ) => Promise<any>;
  public onToggleAudio?: () => void;
  public onStartAudio?: (deviceId?: string) => void;
  public onStopAudio?: () => void;
  public getSettingsHandler?: () => Promise<any>;
  public saveSettingsHandler?: (settings: any) => Promise<any>;
  public getProfileHandler?: () => Promise<any>;
  public saveProfileHandler?: (profile: any) => Promise<any>;
  public listSessionsHandler?: () => Promise<any>;
  public saveSessionHandler?: (session: any) => Promise<any>;
  public deleteSessionHandler?: (id: string) => Promise<any>;
  public checkHealthHandler?: () => Promise<any>;
  public transcribeAudioChunkHandler?: (
    buffer: Buffer,
    meta?: { seq?: number; startMs?: number; endMs?: number }
  ) => Promise<any>;
  public syncGithubHandler?: (username: string) => Promise<any>;
  public getCaptureStatusHandler?: () => Promise<any>;
  public getScreenContextHandler?: () => ScreenContextEnvelope | null;
  public refreshScreenContextHandler?: (forceOcr?: boolean) => Promise<ScreenContextEnvelope>;
  public getScreenFrameHandler?: (screenshotId: string) => Buffer | null;
  public onEditorContextPush?: (ctx: EditorBridgeContext) => Promise<ScreenContextEnvelope>;
  public getAdbDevicesHandler?: () => { available: boolean; adbPath?: string; devices: AdbDeviceInfo[] };
  public getAiMetaHandler?: () => {
    provider: string;
    model: string;
    verifiedModels: string[];
    asrMode?: 'hybrid_free' | 'local_whisper' | 'groq_cloud';
    ragMode?: 'hybrid_bm25_minilm' | 'hybrid_bm25_ollama' | 'lexical_bm25_only';
    embeddingModel?: string;
    ragCoverage?: { embedded: number; total: number };
  };
  public getAudioLoopbackStatusHandler?: () => AudioLoopbackStatus;
  public startAudioLoopbackHandler?: (deviceIndex?: number) => Promise<AudioLoopbackStatus>;
  public stopAudioLoopbackHandler?: () => Promise<AudioLoopbackStatus>;
  public getTurnStateHandler?: () => TurnStateSnapshot;
  public setTurnPinHandler?: (pinned: boolean) => TurnStateSnapshot;
  public setTurnModeHandler?: (mode: InterviewMode) => TurnStateSnapshot;
  public setTurnLengthModeHandler?: (mode: AnswerLengthMode) => TurnStateSnapshot;
  public getMemorySnapshotHandler?: () => ConversationMemorySnapshot;
  public getLatestQualityHandler?: () => LiveQualityEvaluation | null;
  public getMetricsHandler?: () => any;
  public getChatHistoryHandler?: () => CompanionChatMessage[];
  public resetChatHandler?: () => TurnStateSnapshot;
  public pivotAnswerHandler?: (action: AnswerPivotAction) => Promise<any>;
  public generateSessionSummaryHandler?: () => Promise<SessionDebrief>;

  constructor(options?: { tokenTtlMs?: number }) {
    this.tokenTtlMs = options?.tokenTtlMs ?? 4 * 60 * 60 * 1000;
  }

  setSessionId(id: string): void {
    this.sessionId = id;
  }

  getPairingPin(): string {
    return this.pairingPin;
  }

  rotatePairingPin(revokeExisting = true): string {
    this.pairingPin = String(100000 + crypto.randomInt(900000));
    this.pairFailures.clear();
    if (revokeExisting) {
      this.revokeTokens();
    }
    this.broadcast({
      type: 'session_info',
      payload: this.getSessionInfo(),
    });
    return this.pairingPin;
  }

  revokeTokens(targetToken?: string): number {
    let revoked = 0;
    if (targetToken) {
      if (this.tokenStore.delete(targetToken)) {
        revoked = 1;
      }
      for (const [ws, tok] of this.clientTokens.entries()) {
        if (tok === targetToken) {
          this.clientTokens.delete(ws);
          this.clients.delete(ws);
          try {
            ws.close(4001, 'Session revoked');
          } catch {
            // ignore
          }
        }
      }
      return revoked;
    }

    revoked = this.tokenStore.size;
    this.tokenStore.clear();
    for (const ws of this.clients) {
      try {
        ws.close(4001, 'All sessions revoked');
      } catch {
        // ignore
      }
    }
    this.clients.clear();
    this.clientTokens.clear();
    return revoked;
  }

  async start(port = 3000, lanModeEnabled = false): Promise<MobileServerStatus> {
    this.port = port;
    this.bindMode = lanModeEnabled ? 'lan_pin' : 'usb_localhost';

    if (this.server) {
      return this.getStatus();
    }

    const bindHost = lanModeEnabled ? '0.0.0.0' : '127.0.0.1';

    return new Promise((resolve) => {
      this.server = http.createServer((req, res) => {
        void this.handleHttpRequest(req, res);
      });

      this.wss = new WebSocketServer({ server: this.server });

      this.wss.on('connection', (ws: WebSocket, req: http.IncomingMessage) => {
        const origin = req.headers.origin;
        if (origin && !this.isAllowedOrigin(origin)) {
          ws.close(1008, 'Forbidden Origin');
          return;
        }

        const authToken = this.extractTokenFromRequest(req, true);
        if (!authToken || !this.isTokenValid(authToken)) {
          ws.close(1008, 'Unauthorized: Pair via /api/pair first');
          return;
        }

        this.clients.add(ws);
        this.clientTokens.set(ws, authToken);
        console.log(`[MobileServer] Client connected (active: ${this.clients.size})`);

        this.sendToClient(ws, {
          type: 'session_info',
          payload: this.getSessionInfo(),
        });

        const latestScreen = this.getScreenContextHandler?.();
        if (latestScreen) {
          this.sendToClient(ws, {
            type: 'screen_context_update',
            payload: latestScreen,
          });
        }

        const latestTurn = this.getTurnStateHandler?.();
        if (latestTurn) {
          this.sendToClient(ws, {
            type: 'turn_state_update',
            payload: latestTurn,
          });
        }

        if (this.getChatHistoryHandler) {
          this.sendToClient(ws, {
            type: 'chat_history_sync',
            payload: this.getChatHistoryHandler(),
          });
        }

        ws.on('message', async (messageData: Buffer | string, isBinary: boolean) => {
          const tok = this.clientTokens.get(ws);
          if (!tok || !this.isTokenValid(tok)) {
            ws.close(4001, 'Session expired or revoked');
            return;
          }
          if (isBinary && Buffer.isBuffer(messageData)) {
            if (this.transcribeAudioChunkHandler) {
              try {
                await this.transcribeAudioChunkHandler(messageData);
              } catch (err: any) {
                console.error(
                  '[MobileServer] WS binary audio failed:',
                  sanitizeSecrets(err?.message || String(err))
                );
              }
            }
            return;
          }
          try {
            const data = JSON.parse(messageData.toString());
            await this.handleClientMessage(ws, data);
          } catch (e: any) {
            console.error(
              '[MobileServer] Invalid WebSocket message:',
              sanitizeSecrets(e?.message || String(e))
            );
          }
        });

        ws.on('close', () => {
          this.clients.delete(ws);
          this.clientTokens.delete(ws);
          console.log(`[MobileServer] Client disconnected (active: ${this.clients.size})`);
        });

        ws.on('error', (err) => {
          console.error(
            '[MobileServer] WebSocket error:',
            sanitizeSecrets(err?.message || String(err))
          );
          this.clients.delete(ws);
          this.clientTokens.delete(ws);
        });
      });

      this.heartbeatTimer = setInterval(() => {
        this.pruneExpiredTokens();
        this.broadcast({
          type: 'status_update',
          payload: { heartbeat: true, time: Date.now(), connectedClients: this.clients.size },
        });
      }, 5000);

      this.server.listen(this.port, bindHost, () => {
        const addr = this.server?.address() as AddressInfo | null;
        if (addr && typeof addr.port === 'number') {
          this.port = addr.port;
        }
        const status = this.getStatus();
        console.log(`\n======================================================`);
        console.log(
          `[MobileServer] Companion Server active (${this.bindMode} on ${bindHost}:${this.port})`
        );
        status.localUrls.forEach((url) => console.log(`   -> ${url}`));
        if (this.bindMode === 'lan_pin') {
          console.log(`   LAN Pairing PIN: ${this.pairingPin}`);
        }
        console.log(`======================================================\n`);
        resolve(status);
      });
    });
  }

  async stop(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.revokeTokens();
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

  private getLanIpv4Addresses(): string[] {
    const interfaces = os.networkInterfaces();
    const localIps: string[] = [];
    for (const name of Object.keys(interfaces)) {
      for (const iface of interfaces[name] || []) {
        if (iface.family === 'IPv4' && !iface.internal) {
          localIps.push(iface.address);
        }
      }
    }
    return localIps;
  }

  getStatus(): MobileServerStatus {
    const localIps = this.getLanIpv4Addresses();
    const primaryIp = localIps[0] || '127.0.0.1';
    const localUrls = [`http://localhost:${this.port}/#/companion`];
    if (this.bindMode === 'lan_pin') {
      localIps.forEach((ip) => localUrls.push(`http://${ip}:${this.port}/#/companion`));
    }

    const adbMeta = this.getAdbDevicesHandler?.();

    return {
      isRunning: !!this.server,
      port: this.port,
      localIp: primaryIp,
      localUrls,
      connectedClients: this.clients.size,
      adbDevices: adbMeta?.devices || [],
      sessionId: this.sessionId,
      bindMode: this.bindMode,
      pairingPin: this.bindMode === 'lan_pin' ? this.pairingPin : undefined,
    };
  }

  getSessionInfo(): CompanionSessionInfo {
    const adbMeta = this.getAdbDevicesHandler?.() || { available: false, devices: [] };
    const aiMeta = this.getAiMetaHandler?.() || {
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      verifiedModels: [],
    };
    this.pruneExpiredTokens();
    return {
      sessionId: this.sessionId,
      startedAt: this.startedAt,
      port: this.port,
      bindMode: this.bindMode,
      pairingPin: this.bindMode === 'lan_pin' ? this.pairingPin : undefined,
      adbAvailable: adbMeta.available,
      adbPath: adbMeta.adbPath,
      adbDevices: adbMeta.devices,
      connectedClients: this.clients.size,
      aiProvider: aiMeta.provider,
      activeModel: aiMeta.model,
      verifiedModels: aiMeta.verifiedModels,
      asrMode: aiMeta.asrMode,
      ragMode: aiMeta.ragMode,
      embeddingModel: aiMeta.embeddingModel,
      ragCoverage: aiMeta.ragCoverage,
      audioLoopback: this.getAudioLoopbackStatusHandler?.(),
      activeTokensCount: this.tokenStore.size,
    };
  }

  broadcast(message: MobileServerMessage): void {
    const envelope: MobileServerMessage = {
      ...message,
      msgId: message.msgId ?? ++this.msgSeq,
    };
    const payloadStr = JSON.stringify(envelope);
    for (const client of this.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payloadStr);
      }
    }
  }

  private sendToClient(client: WebSocket, message: MobileServerMessage): void {
    if (client.readyState === WebSocket.OPEN) {
      client.send(JSON.stringify({ ...message, msgId: message.msgId ?? ++this.msgSeq }));
    }
  }

  private isLoopback(req: http.IncomingMessage): boolean {
    const addr = req.socket.remoteAddress || '';
    return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
  }

  private getClientIpKey(req: http.IncomingMessage): string {
    return req.socket.remoteAddress || 'unknown';
  }

  public isAllowedOrigin(origin?: string): boolean {
    if (!origin) return true;
    const allowed = new Set<string>([
      `http://localhost:${this.port}`,
      `http://127.0.0.1:${this.port}`,
      'http://localhost:5173',
      'http://127.0.0.1:5173',
    ]);
    if (this.bindMode === 'lan_pin') {
      for (const ip of this.getLanIpv4Addresses()) {
        allowed.add(`http://${ip}:${this.port}`);
      }
    }
    return allowed.has(origin);
  }

  private pruneExpiredTokens(): void {
    const now = Date.now();
    for (const [tok, rec] of this.tokenStore.entries()) {
      if (now >= rec.expiresAt) {
        this.tokenStore.delete(tok);
      }
    }
  }

  private isTokenValid(token: string): boolean {
    this.pruneExpiredTokens();
    const rec = this.tokenStore.get(token);
    return Boolean(rec && Date.now() < rec.expiresAt);
  }

  private extractTokenFromRequest(req: http.IncomingMessage, allowQuery = false): string {
    const authHeader = req.headers.authorization || '';
    if (authHeader.startsWith('Bearer ')) {
      return authHeader.slice(7).trim();
    }
    if (allowQuery || (req.url || '').includes('token=')) {
      try {
        const urlObj = new URL(req.url || '/', 'http://localhost');
        return urlObj.searchParams.get('token') || '';
      } catch {
        return '';
      }
    }
    return '';
  }

  private isAuthorizedRequest(req: http.IncomingMessage, allowQueryToken = false): boolean {
    const token = this.extractTokenFromRequest(req, allowQueryToken);
    if (!token) return false;
    return this.isTokenValid(token);
  }

  private constantTimePinMatch(provided: string, expected: string): boolean {
    const a = Buffer.from(provided.trim(), 'utf8');
    const b = Buffer.from(expected.trim(), 'utf8');
    if (a.length === 0 || a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  private checkPairRateLimit(ipKey: string): { limited: boolean; retryAfterSec: number } {
    const now = Date.now();
    const rec = this.pairFailures.get(ipKey);
    if (!rec) return { limited: false, retryAfterSec: 0 };
    if (rec.lockedUntil > now) {
      return {
        limited: true,
        retryAfterSec: Math.max(1, Math.ceil((rec.lockedUntil - now) / 1000)),
      };
    }
    rec.timestamps = rec.timestamps.filter((t) => now - t < this.pairWindowMs);
    if (rec.timestamps.length === 0 && rec.lockedUntil <= now) {
      this.pairFailures.delete(ipKey);
    }
    return { limited: false, retryAfterSec: 0 };
  }

  private recordPairFailure(ipKey: string): void {
    const now = Date.now();
    const rec = this.pairFailures.get(ipKey) || { timestamps: [], lockedUntil: 0 };
    rec.timestamps = rec.timestamps.filter((t) => now - t < this.pairWindowMs);
    rec.timestamps.push(now);
    if (rec.timestamps.length >= this.maxPairFailures) {
      rec.lockedUntil = now + this.pairLockoutMs;
    }
    this.pairFailures.set(ipKey, rec);
  }

  private async handleClientMessage(client: WebSocket, data: any): Promise<void> {
    switch (data.type) {
      case 'snap_solve':
        if (this.onSnapSolve) {
          this.broadcast({
            type: 'coding_status',
            payload: { status: 'analyzing', message: 'Capturing & analyzing laptop screen...' },
          });
          const result = await this.onSnapSolve(
            data.language || data.payload?.language || 'python',
            data.customPrompt || data.payload?.customPrompt
          );
          if (result) {
            this.broadcast({ type: 'coding_done', payload: result });
          }
        }
        break;

      case 'refresh_screen':
        if (this.refreshScreenContextHandler) {
          await this.refreshScreenContextHandler(true);
        }
        break;

      case 'ask_question':
        if (this.onAskQuestion && data.question) {
          await this.onAskQuestion(data.question, data.context, data.chatHistory, data.options);
        }
        break;

      case 'start_audio':
        this.onStartAudio?.(data.deviceId);
        break;

      case 'stop_audio':
        this.onStopAudio?.();
        break;

      case 'toggle_audio':
        this.onToggleAudio?.();
        break;

      case 'ping':
        this.sendToClient(client, {
          type: 'status_update',
          payload: { pong: true, time: Date.now(), sessionId: this.sessionId },
        });
        break;

      default:
        console.warn('[MobileServer] Unknown WS action:', data.type);
    }
  }

  private sendJson(res: http.ServerResponse, status: number, body: any): void {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const rawUrl = req.url || '/';
    const cleanPath = rawUrl.split('?')[0];
    const origin = req.headers.origin;

    // Baseline security headers on every response
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');

    if (origin) {
      if (!this.isAllowedOrigin(origin)) {
        this.sendJson(res, 403, { error: 'Forbidden Origin' });
        return;
      }
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization, X-Audio-Seq, X-Audio-Start-Ms, X-Audio-End-Ms'
      );
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      // 1. Public minimal health endpoint (zero secrets or screen content)
      if (cleanPath === '/api/health' && req.method === 'GET') {
        const h = this.checkHealthHandler
          ? await this.checkHealthHandler()
          : { status: 'connected' };
        this.sendJson(res, 200, { status: h?.status || 'connected', sessionId: this.sessionId });
        return;
      }

      // 2. Rate-limited Pairing & Token Issuance
      if (cleanPath === '/api/pair' && req.method === 'POST') {
        const ipKey = this.getClientIpKey(req);
        const limitState = this.checkPairRateLimit(ipKey);
        if (limitState.limited) {
          res.setHeader('Retry-After', String(limitState.retryAfterSec));
          this.sendJson(res, 429, {
            success: false,
            error: `Too many failed PIN attempts. Locked for ${limitState.retryAfterSec}s.`,
          });
          return;
        }

        const body = await this.readRequestBody(req);
        const parsed = body ? JSON.parse(body) : {};
        const providedPin = String(parsed.pin || '').trim();
        const isUsbBootstrap =
          this.bindMode === 'usb_localhost' &&
          this.isLoopback(req) &&
          parsed.mode === 'usb_bootstrap';

        const pinValid = isUsbBootstrap || this.constantTimePinMatch(providedPin, this.pairingPin);

        if (pinValid) {
          this.pairFailures.delete(ipKey);
          const token = crypto.randomBytes(24).toString('hex');
          const now = Date.now();
          this.tokenStore.set(token, {
            createdAt: now,
            expiresAt: now + this.tokenTtlMs,
            mode: isUsbBootstrap ? 'usb' : 'lan',
          });
          this.sendJson(res, 200, {
            success: true,
            token,
            sessionId: this.sessionId,
            expiresAt: new Date(now + this.tokenTtlMs).toISOString(),
          });
        } else {
          this.recordPairFailure(ipKey);
          const afterLimit = this.checkPairRateLimit(ipKey);
          if (afterLimit.limited) {
            res.setHeader('Retry-After', String(afterLimit.retryAfterSec));
            this.sendJson(res, 429, {
              success: false,
              error: `Too many failed PIN attempts. Locked for ${afterLimit.retryAfterSec}s.`,
            });
            return;
          }
          this.sendJson(res, 401, { success: false, error: 'Invalid 6-digit pairing PIN.' });
        }
        return;
      }

      // 3. Dedicated VS Code local extension bridge (non-browser loopback only)
      if (cleanPath === '/api/editor-context' && req.method === 'POST') {
        if (!this.isLoopback(req) || Boolean(origin)) {
          this.sendJson(res, 403, { error: 'Editor context push allowed from local IDE only' });
          return;
        }
        const body = await this.readRequestBody(req);
        const ctx = JSON.parse(body) as EditorBridgeContext;
        if (this.onEditorContextPush) {
          const env = await this.onEditorContextPush(ctx);
          this.sendJson(res, 200, { ok: true, sequence_id: env.sequence_id });
        } else {
          this.sendJson(res, 200, { ok: true });
        }
        return;
      }

      // 4. Token authentication required for ALL protected /api/* routes (including frame URLs with ?token=)
      const allowQueryToken = cleanPath.startsWith('/api/screen-frame/');
      if (cleanPath.startsWith('/api/') && !this.isAuthorizedRequest(req, allowQueryToken)) {
        this.sendJson(res, 401, { error: 'Unauthorized: Valid session token required.' });
        return;
      }

      if (cleanPath === '/api/session/revoke' && req.method === 'POST') {
        const callerToken = this.extractTokenFromRequest(req, false);
        const body = await this.readRequestBody(req);
        const parsed = body ? JSON.parse(body) : {};
        const revoked = parsed.all ? this.revokeTokens() : this.revokeTokens(callerToken);
        this.sendJson(res, 200, { success: true, revoked });
        return;
      }

      if (cleanPath === '/api/session/rotate-pin' && req.method === 'POST') {
        if (!this.isLoopback(req)) {
          this.sendJson(res, 403, { error: 'PIN rotation allowed from host loopback only.' });
          return;
        }
        const body = await this.readRequestBody(req);
        const parsed = body ? JSON.parse(body) : {};
        const newPin = this.rotatePairingPin(parsed.revokeExisting !== false);
        this.sendJson(res, 200, { success: true, pairingPin: newPin });
        return;
      }

      if (cleanPath === '/api/status' && req.method === 'GET') {
        this.sendJson(res, 200, this.getStatus());
        return;
      }

      if (cleanPath === '/api/session' && req.method === 'GET') {
        this.sendJson(res, 200, this.getSessionInfo());
        return;
      }

      if (cleanPath === '/api/screen-context' && req.method === 'GET') {
        const env = this.getScreenContextHandler?.() || null;
        this.sendJson(res, 200, { ok: true, envelope: env });
        return;
      }

      if (cleanPath === '/api/capture/refresh' && req.method === 'POST') {
        if (!this.refreshScreenContextHandler) {
          this.sendJson(res, 503, { error: 'Screen capture not initialized' });
          return;
        }
        const body = await this.readRequestBody(req);
        const parsed = body ? JSON.parse(body) : {};
        const env = await this.refreshScreenContextHandler(parsed.forceOcr !== false);
        this.sendJson(res, 200, { ok: true, envelope: env });
        return;
      }

      if (cleanPath.startsWith('/api/screen-frame/') && req.method === 'GET') {
        const frameId = cleanPath.replace('/api/screen-frame/', '').trim();
        const buf = this.getScreenFrameHandler?.(frameId);
        if (!buf) {
          this.sendJson(res, 404, { error: 'Screenshot expired or not found in RAM buffer' });
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'image/jpeg',
          'Cache-Control': 'no-store',
        });
        res.end(buf);
        return;
      }

      if (cleanPath === '/api/audio/status' && req.method === 'GET') {
        const status = this.getAudioLoopbackStatusHandler
          ? this.getAudioLoopbackStatusHandler()
          : {
              active: false,
              backend: 'unavailable',
              deviceName: 'none',
              channel: 'interviewer_loopback',
              segmentsCaptured: 0,
            };
        this.sendJson(res, 200, status);
        return;
      }

      if (cleanPath === '/api/audio/loopback/start' && req.method === 'POST') {
        if (!this.startAudioLoopbackHandler) {
          this.sendJson(res, 503, { error: 'Audio loopback handler unavailable' });
          return;
        }
        const body = await this.readRequestBody(req);
        const parsed = body ? JSON.parse(body) : {};
        const status = await this.startAudioLoopbackHandler(parsed.deviceIndex);
        this.sendJson(res, 200, status);
        return;
      }

      if (cleanPath === '/api/audio/loopback/stop' && req.method === 'POST') {
        if (!this.stopAudioLoopbackHandler) {
          this.sendJson(res, 503, { error: 'Audio loopback handler unavailable' });
          return;
        }
        const status = await this.stopAudioLoopbackHandler();
        this.sendJson(res, 200, status);
        return;
      }

      if (cleanPath === '/api/turn/state' && req.method === 'GET') {
        const snap = this.getTurnStateHandler?.() || null;
        this.sendJson(res, 200, snap);
        return;
      }

      if (cleanPath === '/api/turn/pin' && req.method === 'POST') {
        const body = await this.readRequestBody(req);
        const parsed = body ? JSON.parse(body) : {};
        const snap = this.setTurnPinHandler?.(Boolean(parsed.pinned)) || null;
        this.sendJson(res, 200, snap);
        return;
      }

      if (cleanPath === '/api/turn/mode' && req.method === 'POST') {
        const body = await this.readRequestBody(req);
        const parsed = body ? JSON.parse(body) : {};
        const snap = this.setTurnModeHandler?.(parsed.mode || 'general') || null;
        this.sendJson(res, 200, snap);
        return;
      }

      if (cleanPath === '/api/turn/length' && req.method === 'POST') {
        const body = await this.readRequestBody(req);
        const parsed = body ? JSON.parse(body) : {};
        const snap = this.setTurnLengthModeHandler?.(parsed.mode || 'auto') || null;
        this.sendJson(res, 200, snap);
        return;
      }

      if (cleanPath === '/api/memory' && req.method === 'GET') {
        const mem = this.getMemorySnapshotHandler?.() || null;
        this.sendJson(res, 200, mem);
        return;
      }

      if (cleanPath === '/api/quality' && req.method === 'GET') {
        const q = this.getLatestQualityHandler?.() || null;
        this.sendJson(res, 200, q);
        return;
      }

      if (cleanPath === '/api/metrics' && req.method === 'GET') {
        const metrics = this.getMetricsHandler?.() || null;
        this.sendJson(res, 200, metrics);
        return;
      }

      if (cleanPath === '/api/chat/history' && req.method === 'GET') {
        this.sendJson(res, 200, {
          sessionId: this.sessionId,
          messages: this.getChatHistoryHandler?.() || [],
        });
        return;
      }

      if (cleanPath === '/api/chat/reset' && req.method === 'POST') {
        const snap = this.resetChatHandler?.() || null;
        this.broadcast({
          type: 'chat_reset',
          payload: { sessionId: this.sessionId },
        });
        if (snap) {
          this.broadcast({
            type: 'turn_state_update',
            payload: snap,
          });
        }
        this.sendJson(res, 200, snap || { ok: true });
        return;
      }

      if (cleanPath === '/api/turn/pivot' && req.method === 'POST') {
        if (!this.pivotAnswerHandler) {
          this.sendJson(res, 503, { error: 'Turn pivot handler unavailable' });
          return;
        }
        const body = await this.readRequestBody(req);
        const parsed = body ? JSON.parse(body) : {};
        const resp = await this.pivotAnswerHandler(parsed.action || 'shorter');
        this.sendJson(res, 200, resp);
        return;
      }

      if (cleanPath === '/api/session/summary' && req.method === 'POST') {
        if (!this.generateSessionSummaryHandler) {
          this.sendJson(res, 503, { error: 'Session summary handler unavailable' });
          return;
        }
        const debrief = await this.generateSessionSummaryHandler();
        this.sendJson(res, 200, debrief);
        return;
      }

      if (cleanPath === '/api/settings') {
        if (req.method === 'GET') {
          const s = this.getSettingsHandler ? await this.getSettingsHandler() : {};
          this.sendJson(res, 200, maskSettings(s));
          return;
        } else if (req.method === 'POST') {
          const body = await this.readRequestBody(req);
          const incoming = JSON.parse(body);
          if (typeof incoming.groqApiKey === 'string' && incoming.groqApiKey.includes('••••')) {
            delete incoming.groqApiKey;
          }
          if (typeof incoming.geminiApiKey === 'string' && incoming.geminiApiKey.includes('••••')) {
            delete incoming.geminiApiKey;
          }
          if (this.saveSettingsHandler) {
            await this.saveSettingsHandler(incoming);
          }
          this.sendJson(res, 200, { success: true });
          return;
        }
      }

      if (cleanPath === '/api/profile') {
        if (req.method === 'GET') {
          const p = this.getProfileHandler ? await this.getProfileHandler() : {};
          this.sendJson(res, 200, p);
          return;
        } else if (req.method === 'POST') {
          const body = await this.readRequestBody(req);
          if (this.saveProfileHandler) {
            await this.saveProfileHandler(JSON.parse(body));
          }
          this.sendJson(res, 200, { success: true });
          return;
        }
      }

      if (cleanPath === '/api/sessions') {
        if (req.method === 'GET') {
          const sessions = this.listSessionsHandler ? await this.listSessionsHandler() : [];
          this.sendJson(res, 200, sessions);
          return;
        } else if (req.method === 'POST') {
          const body = await this.readRequestBody(req);
          if (this.saveSessionHandler) {
            await this.saveSessionHandler(JSON.parse(body));
          }
          this.sendJson(res, 200, { success: true });
          return;
        }
      }

      if (cleanPath.startsWith('/api/sessions/') && req.method === 'DELETE') {
        const id = decodeURIComponent(cleanPath.replace('/api/sessions/', ''));
        if (this.deleteSessionHandler) {
          await this.deleteSessionHandler(id);
        }
        this.sendJson(res, 200, { success: true });
        return;
      }

      if (cleanPath === '/api/audio-chunk' && req.method === 'POST') {
        const rawBuf = await this.readRequestBuffer(req);
        if (!this.transcribeAudioChunkHandler) {
          this.sendJson(res, 503, { error: 'Transcription service unavailable' });
          return;
        }
        const seqHeader = Number(req.headers['x-audio-seq']);
        const startHeader = Number(req.headers['x-audio-start-ms']);
        const endHeader = Number(req.headers['x-audio-end-ms']);
        const rmsHeader = Number(req.headers['x-audio-rms-peak']);
        const chunkMeta = {
          seq: Number.isFinite(seqHeader) ? seqHeader : undefined,
          startMs: Number.isFinite(startHeader) ? startHeader : undefined,
          endMs: Number.isFinite(endHeader) ? endHeader : undefined,
          rmsPeak: Number.isFinite(rmsHeader) ? rmsHeader : undefined,
        };
        const tr = await this.transcribeAudioChunkHandler(rawBuf, chunkMeta);
        this.sendJson(res, 200, tr || { text: '', segments: [], language: 'en' });
        return;
      }

      if (cleanPath === '/api/github-sync' && req.method === 'POST') {
        const body = await this.readRequestBody(req);
        const parsed = body ? JSON.parse(body) : {};
        if (!this.syncGithubHandler) {
          this.sendJson(res, 503, { success: false, error: 'GitHub sync handler missing' });
          return;
        }
        const result = await this.syncGithubHandler(parsed.username || 'artasyaskar');
        this.sendJson(res, 200, result);
        return;
      }

      if (cleanPath === '/api/capture-status' && req.method === 'GET') {
        const st = this.getCaptureStatusHandler ? await this.getCaptureStatusHandler() : {};
        this.sendJson(res, 200, st);
        return;
      }

      if (cleanPath === '/api/generate' && req.method === 'POST') {
        const body = await this.readRequestBody(req);
        const parsed = JSON.parse(body);
        if (!this.onAskQuestion) {
          this.sendJson(res, 503, { error: 'AI generation handler unavailable' });
          return;
        }
        const resp = await this.onAskQuestion(
          parsed.prompt,
          parsed.context,
          parsed.chatHistory,
          parsed.options
        );
        this.sendJson(res, 200, resp || { response: '', done: true });
        return;
      }

      if (cleanPath === '/api/snap' && req.method === 'POST') {
        const body = await this.readRequestBody(req);
        const parsed = body ? JSON.parse(body) : {};
        if (!this.onSnapSolve) {
          this.sendJson(res, 503, { error: 'Snap solver unavailable' });
          return;
        }
        const sol = await this.onSnapSolve(parsed.language || 'python', parsed.customPrompt);
        this.sendJson(res, 200, { success: true, solution: sol });
        return;
      }

      // --- Serve Full Built React SPA (from dist/) ---
      const distDir = path.resolve(__dirname, '../../../dist');
      let filePath = path.join(distDir, cleanPath === '/' ? 'index.html' : cleanPath);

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
        const headers: Record<string, string> = {
          'Content-Type': mimeTypes[ext] || 'application/octet-stream',
        };
        if (ext === '.html') {
          headers['Cache-Control'] = 'no-cache, no-store, must-revalidate';
        }
        res.writeHead(200, headers);
        fs.createReadStream(filePath).pipe(res);
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<h1>InterviewPilot building... please run npm run build</h1>');
    } catch (err: any) {
      const safeErr = sanitizeSecrets(err?.message || String(err));
      console.error('[MobileServer] Request error:', safeErr);
      this.sendJson(res, 500, { error: safeErr });
    }
  }

  private readRequestBody(req: http.IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      let data = '';
      req.on('data', (chunk) => (data += chunk));
      req.on('end', () => resolve(data));
      req.on('error', (err) => reject(err));
    });
  }

  private readRequestBuffer(req: http.IncomingMessage, maxBytes = 10 * 1024 * 1024): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let rejected = false;
      req.on('data', (chunk: Buffer) => {
        if (rejected) return;
        totalBytes += chunk.length;
        if (totalBytes > maxBytes) {
          rejected = true;
          reject(new Error(`Audio upload exceeded ${maxBytes} byte safety limit`));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (!rejected) resolve(Buffer.concat(chunks));
      });
      req.on('error', (err) => {
        if (!rejected) reject(err);
      });
    });
  }
}
