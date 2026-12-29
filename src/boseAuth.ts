/**
 * Bose cloud authentication.
 *
 * The soundbar's local WebSocket only accepts requests that carry a JWT issued by
 * Bose's cloud for the account that owns the device. This class gets that token the
 * same way the Bose app does (Azure AD B2C login → Bose id_token exchange), refreshes
 * it before it expires, and caches it on disk so restarts don't trigger a new login.
 *
 * Flow ported from pybose (https://github.com/cavefire/pybose, MIT). This is an
 * unofficial, reverse-engineered API — if Bose changes their login pages, the
 * full-login path is what breaks first; the refresh path is more stable.
 */
import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import type { Logging } from 'homebridge';

const B2C_BASE = 'https://myboseid.bose.com';
const TENANT = 'boseprodb2c.onmicrosoft.com';
const POLICY = 'B2C_1A_MBI_SUSI';
const CLIENT_ID = 'e284648d-3009-47eb-8e74-670c5330ae54';
const REDIRECT_URI = 'bosemusic://auth/callback';
const SCOPE = `openid email profile offline_access ${CLIENT_ID}`;
const BOSE_TOKEN_URL = `https://id.api.bose.io/id-jwt-core/idps/aad/${POLICY}/token`;
// Public app key the Bose app sends (hex-encoded "galapagos-prod-madrid-ios").
const BOSE_API_KEY = '67616C617061676F732D70726F642D6D61647269642D696F73';
const USER_AGENT = 'Bose/37362 CFNetwork/3860.200.71 Darwin/25.1.0';

/** Refresh this many seconds before the access token's exp. */
const REFRESH_MARGIN_S = 300;

interface StoredTokens {
  email: string;
  accessToken: string;
  azureRefreshToken: string;
}

export class BoseAuthError extends Error {
  /** true = credentials/refresh token rejected; false = network/service problem, retry later. */
  constructor(message: string, readonly rejected: boolean) {
    super(message);
  }
}

/** Minimal cookie jar — Azure B2C ties the login transaction to cookies. */
class CookieJar {
  private cookies = new Map<string, string>();
  clear(): void {
    this.cookies.clear();
  }
  store(res: Response): void {
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const eq = pair.indexOf('=');
      if (eq > 0) {
        this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
    }
  }
  header(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  find(substr: string): string | undefined {
    for (const [k, v] of this.cookies) {
      if (k.toLowerCase().includes(substr)) {
        return v;
      }
    }
    return undefined;
  }
}

export function jwtSecondsLeft(token: string | undefined): number {
  if (!token) {
    return 0;
  }
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    return (payload.exp ?? 0) - Math.floor(Date.now() / 1000);
  } catch {
    return 0;
  }
}

export class BoseAuth {
  private jar = new CookieJar();
  private tokens?: StoredTokens;
  private inflight?: Promise<string>;

  constructor(
    private readonly log: Logging,
    private readonly email: string,
    private readonly password: string,
    private readonly cacheFile: string,
  ) {}

  /** Returns a valid access token, refreshing or logging in as needed. Concurrent callers share one attempt. */
  async getAccessToken(forceRefresh = false): Promise<string> {
    if (!forceRefresh && this.tokens && jwtSecondsLeft(this.tokens.accessToken) > REFRESH_MARGIN_S) {
      return this.tokens.accessToken;
    }
    if (!this.inflight) {
      this.inflight = this.obtain(forceRefresh).finally(() => {
        this.inflight = undefined;
      });
    }
    return this.inflight;
  }

  /** Seconds until the current token should be refreshed (for scheduling). */
  secondsUntilRefresh(): number {
    return Math.max(30, jwtSecondsLeft(this.tokens?.accessToken) - REFRESH_MARGIN_S);
  }

  private async obtain(forceRefresh: boolean): Promise<string> {
    if (!this.tokens) {
      await this.loadCache();
    }
    if (!forceRefresh && this.tokens && jwtSecondsLeft(this.tokens.accessToken) > REFRESH_MARGIN_S) {
      return this.tokens.accessToken;
    }

    if (this.tokens?.azureRefreshToken) {
      try {
        this.log.debug('Refreshing Bose control token');
        const azure = await this.refreshAzure(this.tokens.azureRefreshToken);
        const accessToken = await this.exchangeIdToken(azure.id_token);
        await this.saveTokens({ email: this.email, accessToken, azureRefreshToken: azure.refresh_token ?? this.tokens.azureRefreshToken });
        return accessToken;
      } catch (e) {
        if (e instanceof BoseAuthError && !e.rejected) {
          throw e; // service hiccup — don't burn a full login on it
        }
        this.log.warn(`Token refresh rejected (${(e as Error).message}); logging in again`);
      }
    }

    this.log.info('Logging in to Bose account to get a control token');
    const azure = await this.login();
    const accessToken = await this.exchangeIdToken(azure.id_token);
    await this.saveTokens({ email: this.email, accessToken, azureRefreshToken: azure.refresh_token });
    this.log.info('Bose login succeeded');
    return accessToken;
  }

  // ---- persistence -------------------------------------------------------

  private async loadCache(): Promise<void> {
    try {
      const data = JSON.parse(await fs.readFile(this.cacheFile, 'utf8')) as StoredTokens;
      if (data.email === this.email && data.azureRefreshToken) {
        this.tokens = data;
        this.log.debug('Loaded cached Bose tokens');
      }
    } catch {
      // no cache yet
    }
  }

  private async saveTokens(t: StoredTokens): Promise<void> {
    this.tokens = t;
    try {
      await fs.writeFile(this.cacheFile, JSON.stringify(t), { mode: 0o600 });
    } catch (e) {
      this.log.warn(`Could not cache Bose tokens: ${(e as Error).message}`);
    }
  }

  // ---- HTTP helpers ------------------------------------------------------

  private async req(url: string, init: RequestInit & { followRedirects?: boolean } = {}): Promise<Response> {
    let current = url;
    for (let hop = 0; hop < 10; hop++) {
      const headers = new Headers(init.headers);
      const cookie = this.jar.header();
      if (cookie) {
        headers.set('Cookie', cookie);
      }
      let res: Response;
      try {
        res = await fetch(current, { ...init, headers, redirect: 'manual', signal: AbortSignal.timeout(20_000) });
      } catch (e) {
        throw new BoseAuthError(`Network error contacting ${new URL(current).host}: ${(e as Error).message}`, false);
      }
      this.jar.store(res);
      const loc = res.headers.get('location');
      if (init.followRedirects && res.status >= 300 && res.status < 400 && loc) {
        current = new URL(loc, current).toString();
        init = { ...init, method: 'GET', body: undefined };
        continue;
      }
      Object.defineProperty(res, 'finalUrl', { value: current });
      return res;
    }
    throw new BoseAuthError('Too many redirects during Bose login', false);
  }

  private static statusError(what: string, status: number, body?: string): BoseAuthError {
    // 400/401/403 = Bose said no; 5xx/429 = try again later.
    const rejected = status >= 400 && status < 500 && status !== 429;
    return new BoseAuthError(`${what} failed: HTTP ${status}${body ? ` ${body.slice(0, 200)}` : ''}`, rejected);
  }

  // ---- Azure AD B2C login (scrapes the hosted sign-in pages) -------------

  private async login(): Promise<{ id_token: string; refresh_token: string }> {
    this.jar.clear();
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');

    // 1. authorize → HTML sign-in page containing csrf + tx
    const authUrl = new URL(`${B2C_BASE}/${TENANT}/oauth2/v2.0/authorize`);
    authUrl.search = new URLSearchParams({
      p: POLICY,
      response_type: 'code',
      client_id: CLIENT_ID,
      scope: SCOPE,
      code_challenge_method: 'S256',
      code_challenge: challenge,
      redirect_uri: REDIRECT_URI,
      ui_locales: 'en-us',
    }).toString();
    let res = await this.req(authUrl.toString(), { followRedirects: true });
    if (res.status !== 200) {
      throw BoseAuth.statusError('Authorize request', res.status);
    }
    let html = await res.text();
    let pageUrl = (res as Response & { finalUrl: string }).finalUrl;
    let csrf = extractCsrf(html) ?? this.jar.find('csrf');
    let tx = extractTx(html) ?? extractTx(pageUrl);
    if (!csrf || !tx) {
      throw new BoseAuthError('Bose sign-in page changed (no csrf/tx found)', false);
    }

    const ajaxHeaders = (referer: string) => ({
      'X-CSRF-TOKEN': csrf!,
      'X-Requested-With': 'XMLHttpRequest',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      Origin: B2C_BASE,
      Referer: referer,
    });
    const selfAsserted = () => `${B2C_BASE}/${TENANT}/${POLICY}/SelfAsserted?${new URLSearchParams({ tx: tx!, p: POLICY })}`;

    // 2. submit email
    res = await this.req(selfAsserted(), {
      method: 'POST',
      headers: ajaxHeaders(pageUrl),
      body: new URLSearchParams({ request_type: 'RESPONSE', email: this.email }),
    });
    if (res.status !== 200) {
      throw BoseAuth.statusError('Email submission', res.status);
    }
    assertB2COk(await res.text(), 'Email');

    // 3. confirm email → password page
    const confirmUrl = `${B2C_BASE}/${TENANT}/${POLICY}/api/CombinedSigninAndSignup/confirmed?${new URLSearchParams({
      rememberMe: 'false',
      csrf_token: csrf,
      tx,
      p: POLICY,
      diags: JSON.stringify({ pageViewId: 'hb', pageId: 'CombinedSigninAndSignup', trace: [] }),
    })}`;
    res = await this.req(confirmUrl, { followRedirects: true });
    if (res.status !== 200) {
      throw BoseAuth.statusError('Email confirmation', res.status);
    }
    html = await res.text();
    pageUrl = (res as Response & { finalUrl: string }).finalUrl;
    csrf = extractCsrf(html) ?? csrf;
    tx = extractTx(html) ?? tx;

    // 4. submit password
    res = await this.req(selfAsserted(), {
      method: 'POST',
      headers: ajaxHeaders(pageUrl),
      body: new URLSearchParams({ readonlyEmail: this.email, password: this.password, request_type: 'RESPONSE' }),
    });
    if (res.status !== 200) {
      throw BoseAuth.statusError('Password submission', res.status);
    }
    assertB2COk(await res.text(), 'Password');

    // 5. confirm password → 302 to bosemusic://auth/callback?code=...
    const confirm2Url = `${B2C_BASE}/${TENANT}/${POLICY}/api/SelfAsserted/confirmed?${new URLSearchParams({
      csrf_token: csrf,
      tx,
      p: POLICY,
      diags: JSON.stringify({ pageViewId: 'hb2', pageId: 'SelfAsserted', trace: [] }),
    })}`;
    res = await this.req(confirm2Url);
    const location = res.headers.get('location') ?? '';
    const code = res.status === 302 ? new URL(location, B2C_BASE).searchParams.get('code') : null;
    if (!code) {
      const err = new URL(location || B2C_BASE, B2C_BASE).searchParams.get('error_description');
      throw new BoseAuthError(`Bose login did not return an authorization code${err ? `: ${err}` : ` (HTTP ${res.status})`}`, true);
    }

    // 6. code → Azure tokens
    res = await this.req(`${B2C_BASE}/${TENANT}/oauth2/v2.0/token?p=${POLICY}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://www.bose.com', Referer: 'https://www.bose.com/' },
      body: new URLSearchParams({
        client_id: CLIENT_ID,
        code_verifier: verifier,
        grant_type: 'authorization_code',
        scope: SCOPE,
        redirect_uri: REDIRECT_URI,
        code,
      }),
    });
    if (res.status !== 200) {
      throw BoseAuth.statusError('Token exchange', res.status, await res.text());
    }
    return (await res.json()) as { id_token: string; refresh_token: string };
  }

  private async refreshAzure(refreshToken: string): Promise<{ id_token: string; refresh_token?: string }> {
    const res = await this.req(`${B2C_BASE}/${TENANT}/${POLICY}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'User-Agent': USER_AGENT, Accept: '*/*' },
      body: new URLSearchParams({ refresh_token: refreshToken, client_id: CLIENT_ID, grant_type: 'refresh_token' }),
    });
    if (res.status !== 200) {
      throw BoseAuth.statusError('Azure token refresh', res.status, await res.text());
    }
    return (await res.json()) as { id_token: string; refresh_token?: string };
  }

  /** Azure id_token → Bose access token (the JWT the soundbar accepts). */
  private async exchangeIdToken(idToken: string): Promise<string> {
    const res = await this.req(BOSE_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-ApiKey': BOSE_API_KEY,
        'X-Api-Version': '1',
        'X-Software-Version': '1',
        'X-Library-Version': '1',
        'User-Agent': USER_AGENT,
        Accept: '*/*',
      },
      body: JSON.stringify({ grant_type: 'id_token', id_token: idToken, client_id: CLIENT_ID, scope: SCOPE }),
    });
    if (res.status !== 200 && res.status !== 201) {
      throw BoseAuth.statusError('Bose token exchange', res.status, await res.text());
    }
    const body = (await res.json()) as { access_token?: string };
    if (!body.access_token) {
      throw new BoseAuthError('Bose token exchange returned no access_token', false);
    }
    return body.access_token;
  }
}

function extractCsrf(html: string): string | undefined {
  const patterns = [
    /x-ms-cpim-csrf["\s]*[:=]["\s]*([^";\s]+)/i,
    /"csrf"["\s]*:["\s]*"([^"]+)"/i,
    /csrf_token["\s]*[:=]["\s]*"?([^";\s]+)"?/i,
  ];
  for (const p of patterns) {
    const m = html.match(p);
    if (m) {
      return m[1];
    }
  }
  return undefined;
}

function extractTx(s: string): string | undefined {
  // B2C pages embed SETTINGS = {"transId":"StateProperties=..."}; the URL form is ?tx=StateProperties%3D...
  const m =
    s.match(/"transId"\s*:\s*"([^"]+)"/) ??
    s.match(/[?&]tx=([^&"']+)/) ??
    s.match(/"tx"["\s]*:["\s]*"([^"]+)"/);
  if (m) {
    return safeDecode(m[1]);
  }
  const sp = s.match(/StateProperties=([^&"']+)/);
  return sp ? `StateProperties=${safeDecode(sp[1])}` : undefined;
}

function safeDecode(v: string): string {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

/** SelfAsserted returns 200 with {"status":"400","message":"..."} on bad email/password. */
function assertB2COk(body: string, step: string): void {
  try {
    const j = JSON.parse(body) as { status?: string; message?: string };
    if (j.status && j.status !== '200') {
      throw new BoseAuthError(`${step} rejected by Bose: ${j.message ?? j.status}`, true);
    }
  } catch (e) {
    if (e instanceof BoseAuthError) {
      throw e;
    }
  }
}
