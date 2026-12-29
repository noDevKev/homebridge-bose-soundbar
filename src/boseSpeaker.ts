/**
 * Local control of a Bose Smart Soundbar over its WebSocket API (wss://<ip>:8082, subprotocol "eco2").
 *
 * Every message is JSON: { header: { device, method, msgtype, reqID, resource, status, token, version }, body }.
 * The soundbar speaks first after the socket opens, which tells us its device ID (GUID) — requests
 * sent before that are queued. Responses match requests by reqID; unsolicited NOTIFY messages
 * arrive for subscribed resources (e.g. volume changed with the TV remote).
 *
 * Protocol details from pybose (https://github.com/cavefire/pybose, MIT).
 */
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import type { Logging } from 'homebridge';
import { BoseAuth } from './boseAuth.js';

const PRODUCT_QUERY = 'Madrid-iOS:31019F02-F01F-4E73-B495-B96D33AD3664';
const REQUEST_TIMEOUT_MS = 10_000;
const DEVICE_ID_WAIT_MS = 10_000;
const PING_INTERVAL_MS = 30_000;
const MAX_BACKOFF_MS = 60_000;
const SUBSCRIBE = ['/audio/volume', '/audio/mode', '/system/power/control'];

/** /audio/mode — e.g. value "DIALOG" or "NORMAL"; supportedValues lists what this soundbar accepts. */
export interface AudioModeState {
  value: string;
  supportedValues: string[];
}

export interface VolumeState {
  value: number;
  muted: boolean;
  min?: number;
  max?: number;
}

interface BoseHeader {
  device?: string;
  method?: string;
  msgtype?: string;
  reqID?: number;
  resource?: string;
  status?: number;
  token?: string;
  version?: number;
}
interface BoseMessage {
  header: BoseHeader;
  body?: Record<string, unknown>;
  error?: { message?: string; status?: number };
}

interface Pending {
  resolve: (m: BoseMessage) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

export class BoseRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export declare interface BoseSpeaker {
  on(event: 'volume', listener: (v: VolumeState) => void): this;
  on(event: 'audioMode', listener: (m: AudioModeState) => void): this;
  on(event: 'connected' | 'disconnected', listener: () => void): this;
}

export class BoseSpeaker extends EventEmitter {
  private ws?: WebSocket;
  private reqId = 1;
  private pending = new Map<number, Pending>();
  private queue: string[] = [];
  private deviceIdWaiters: Array<() => void> = [];
  private reconnectTimer?: NodeJS.Timeout;
  private pingTimer?: NodeJS.Timeout;
  private backoff = 5_000;
  private stopped = false;
  private alive = false;
  private failures = 0;
  private lastError?: string;
  private modeSupported = true;
  connected = false;

  constructor(
    private readonly log: Logging,
    private readonly name: string,
    private readonly host: string,
    private readonly auth: BoseAuth,
    private deviceId?: string,
  ) {
    super();
  }

  start(): void {
    this.stopped = false;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.pingTimer);
    this.ws?.terminate();
  }

  // ---- public API --------------------------------------------------------

  async getVolume(): Promise<VolumeState> {
    return toVolume((await this.request('/audio/volume', 'GET')).body);
  }

  async setVolume(value: number): Promise<VolumeState> {
    return toVolume((await this.request('/audio/volume', 'PUT', { value: Math.round(value) })).body);
  }

  async setMuted(muted: boolean): Promise<VolumeState> {
    return toVolume((await this.request('/audio/volume', 'PUT', { muted })).body);
  }

  async getAudioMode(): Promise<AudioModeState> {
    return toAudioMode((await this.request('/audio/mode', 'GET')).body);
  }

  async setAudioMode(value: string): Promise<AudioModeState> {
    return toAudioMode((await this.request('/audio/mode', 'POST', { value })).body);
  }

  // ---- connection --------------------------------------------------------

  private async connect(): Promise<void> {
    if (this.stopped) {
      return;
    }
    try {
      await this.auth.getAccessToken(); // fail fast on auth problems before opening the socket
    } catch (e) {
      this.log.error(`[${this.name}] Bose login failed: ${(e as Error).message}`);
      return this.scheduleReconnect();
    }

    const url = `wss://${this.host}:8082/?product=${PRODUCT_QUERY}`;
    this.log.debug(`[${this.name}] Connecting to ${url}`);
    // The soundbar uses a self-signed certificate.
    const ws = new WebSocket(url, ['eco2'], { rejectUnauthorized: false, handshakeTimeout: 10_000 });
    this.ws = ws;

    ws.on('open', () => {
      this.log.info(`[${this.name}] Connected to soundbar at ${this.host}`);
      this.backoff = 5_000;
      this.failures = 0;
      this.lastError = undefined;
      this.alive = true;
      clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (!this.alive) {
          this.log.warn(`[${this.name}] Soundbar stopped answering pings; reconnecting`);
          ws.terminate();
          return;
        }
        this.alive = false;
        ws.ping();
      }, PING_INTERVAL_MS);
      void this.onOpen();
    });
    ws.on('pong', () => {
      this.alive = true;
    });
    ws.on('message', (data) => this.onMessage(data.toString()));
    ws.on('error', (err) => {
      this.lastError = err.message || (err as NodeJS.ErrnoException).code || String(err);
      this.log.debug(`[${this.name}] WebSocket error: ${this.lastError}`);
    });
    ws.on('unexpected-response', (_req, res) => {
      this.lastError = `soundbar answered HTTP ${res.statusCode} instead of opening the WebSocket`;
      ws.terminate();
    });
    ws.on('close', () => {
      clearInterval(this.pingTimer);
      if (this.ws !== ws) {
        return;
      }
      const wasConnected = this.connected;
      this.connected = false;
      this.queue = [];
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error('Connection closed'));
      }
      this.pending.clear();
      if (wasConnected) {
        this.log.warn(`[${this.name}] Disconnected from soundbar`);
        this.emit('disconnected');
      } else {
        this.failures++;
        // Say so on the first failure and then every ~10 minutes, not every retry.
        if (this.failures === 1 || this.failures % 10 === 0) {
          this.log.warn(
            `[${this.name}] Can't reach soundbar at ${this.host}:8082 (${this.lastError ?? 'no response'}); ` +
            `retrying${this.failures > 1 ? ` — ${this.failures} attempts so far` : ''}`,
          );
        }
      }
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped) {
      return;
    }
    clearTimeout(this.reconnectTimer);
    this.log.debug(`[${this.name}] Reconnecting in ${this.backoff / 1000}s`);
    this.reconnectTimer = setTimeout(() => void this.connect(), this.backoff);
    this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF_MS);
  }

  private async onOpen(): Promise<void> {
    try {
      if (!this.deviceId) {
        await this.waitForDeviceId();
      }
      await this.request('/subscription', 'PUT', {
        notifications: SUBSCRIBE.map((resource) => ({ resource, version: 1 })),
      }, 2);
      this.connected = true;
      this.emit('connected');
      this.emit('volume', await this.getVolume());
      if (this.modeSupported) {
        try {
          const mode = await this.getAudioMode();
          this.log.debug(`[${this.name}] Audio mode ${mode.value} (supported: ${mode.supportedValues.join(', ') || 'not listed'})`);
          this.emit('audioMode', mode);
        } catch (e) {
          // Don't let a missing optional feature take the whole connection down.
          if (e instanceof BoseRequestError) {
            this.modeSupported = false;
          }
          this.log.warn(`[${this.name}] Couldn't read audio mode, so the Dialogue Mode switch won't work: ${(e as Error).message}`);
        }
      }
    } catch (e) {
      this.log.error(`[${this.name}] Soundbar setup failed: ${(e as Error).message}`);
      this.ws?.terminate();
    }
  }

  private waitForDeviceId(): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.deviceIdWaiters = this.deviceIdWaiters.filter((w) => w !== done);
        reject(new Error('Soundbar never sent its device ID — set "deviceId" in the config'));
      }, DEVICE_ID_WAIT_MS);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      this.deviceIdWaiters.push(done);
    });
  }

  private onMessage(raw: string): void {
    let msg: BoseMessage;
    try {
      msg = JSON.parse(raw) as BoseMessage;
    } catch {
      this.log.debug(`[${this.name}] Non-JSON message: ${raw.slice(0, 200)}`);
      return;
    }
    const h = msg.header ?? {};
    this.log.debug(`[${this.name}] ⇐ ${h.msgtype} ${h.method ?? ''} ${h.resource} (${h.status})`);

    if (h.device && !this.deviceId) {
      this.deviceId = h.device;
      this.log.info(`[${this.name}] Soundbar device ID: ${this.deviceId}`);
      for (const q of this.queue.splice(0)) {
        const m = JSON.parse(q) as BoseMessage;
        m.header.device = this.deviceId;
        this.ws?.send(JSON.stringify(m));
      }
      this.deviceIdWaiters.splice(0).forEach((w) => w());
    }

    if (h.msgtype === 'RESPONSE' && h.reqID !== undefined) {
      const p = this.pending.get(h.reqID);
      if (p) {
        this.pending.delete(h.reqID);
        clearTimeout(p.timer);
        p.resolve(msg);
      }
      return;
    }

    if (h.resource === '/audio/volume' && msg.body) {
      this.emit('volume', toVolume(msg.body));
    } else if (h.resource === '/audio/mode' && msg.body && typeof msg.body.value === 'string') {
      this.emit('audioMode', toAudioMode(msg.body));
    }
  }

  private async request(
    resource: string,
    method: string,
    body: Record<string, unknown> = {},
    version = 1,
    retried = false,
  ): Promise<BoseMessage> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error('Not connected to soundbar');
    }
    const token = await this.auth.getAccessToken();
    const reqID = this.reqId++;
    const msg: BoseMessage = {
      header: { device: this.deviceId, method, msgtype: 'REQUEST', reqID, resource, status: 200, token, version },
      body,
    };

    const response = await new Promise<BoseMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqID);
        reject(new Error(`Timed out waiting for ${method} ${resource}`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(reqID, { resolve, reject, timer });
      const text = JSON.stringify(msg);
      if (this.deviceId) {
        ws.send(text);
      } else {
        this.queue.push(text);
      }
      this.log.debug(`[${this.name}] ⇒ ${method} ${resource} #${reqID}`);
    });

    const status = response.header.status ?? 999;
    if (status === 200) {
      return response;
    }
    const message = response.error?.message ?? `status ${status}`;
    if (status === 401 && !retried) {
      // "not before" = soundbar clock behind a fresh token; otherwise the token was rejected → refresh.
      if (/not before/i.test(message)) {
        await new Promise((r) => setTimeout(r, 2_000));
      } else {
        this.log.debug(`[${this.name}] Token rejected (${message}); refreshing`);
        await this.auth.getAccessToken(true);
      }
      return this.request(resource, method, body, version, true);
    }
    throw new BoseRequestError(`${method} ${resource} failed: ${message}`, status);
  }
}

function toVolume(body: Record<string, unknown> | undefined): VolumeState {
  const b = body ?? {};
  return {
    value: typeof b.value === 'number' ? b.value : 0,
    muted: b.muted === true,
    min: typeof b.min === 'number' ? b.min : undefined,
    max: typeof b.max === 'number' ? b.max : undefined,
  };
}

function toAudioMode(body: Record<string, unknown> | undefined): AudioModeState {
  const b = body ?? {};
  const props = (b.properties ?? {}) as { supportedValues?: unknown };
  return {
    value: typeof b.value === 'string' ? b.value : '',
    supportedValues: Array.isArray(props.supportedValues) ? props.supportedValues.filter((v): v is string => typeof v === 'string') : [],
  };
}
