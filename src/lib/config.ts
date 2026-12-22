// Central runtime configuration for the Azure-native backend.
// See docs/adr/0001-azure-native-backend.md.
//
// Server-side settings are read at RUNTIME, from process.env; in local dev
// Astro loads .env into import.meta.env, which is read when process.env has
// nothing (readEnv, below).
//
// import.meta.env only EXISTS under Vite — the Astro app and the test runner.
// The job runner and the CLI scripts run under plain Node, where it is
// undefined and indexing it throws. So it is probed rather than assumed; every
// caller outside the web app depends on that.
//
// The server's own environment comes first (QA-32). Vite writes whatever
// .env held on the machine that ran `astro build` into the bundle, so a
// build made from a working copy with a developer's .env carried its
// DATABASE_URL and PUBLIC_APP_ENV=test to wherever it ran, and they won
// over the settings of the server it ran on: a "production" build showed
// the TEST badge, offered Reset test data, and reset the database named in
// .env. So a built server reads process.env alone; what the build carried
// is only for `astro dev`, where .env is how settings arrive at all, and
// for the browser, which has no process.env and is only ever given PUBLIC_
// values.
export function readEnv(key: string): string | undefined {
  return pickEnv(
    key,
    (globalThis as { process?: { env?: Record<string, string | undefined> } })
      .process?.env,
    (import.meta as unknown as { env?: Record<string, unknown> }).env
  );
}

// The rule itself, apart from where the two sources come from — exported
// for the tests, which cannot hold the two apart otherwise (under Vitest
// import.meta.env mirrors process.env).
export function pickEnv(
  key: string,
  runtime: Record<string, string | undefined> | undefined,
  built: Record<string, unknown> | undefined
): string | undefined {
  const runtimeVal = runtime?.[key];
  if (runtimeVal !== undefined && runtimeVal !== '') return runtimeVal;
  // A built server: nothing the build carried stands in for a setting the
  // server does not have.
  if (runtime && built?.PROD) return runtimeVal;
  const builtVal = built?.[key];
  if (typeof builtVal === 'string' && builtVal !== '') return builtVal;
  return runtimeVal;
}

export interface EntraConfig {
  // Either provide the exact OIDC metadata URL (copied from the app
  // registration's "Endpoints" panel), or the authority + tenant id, from
  // which the metadata URL is derived.
  metadataUrl?: string;
  authority?: string;
  tenantId?: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  postLogoutRedirectUri: string;
  scopes: string;
  sessionSecret: string;
}

// Microsoft Entra External ID (OIDC) configuration. Throws with a clear message
// when the backend has not been configured yet, so callers can degrade
// gracefully instead of crashing.
export function getEntraConfig(): EntraConfig {
  const metadataUrl = readEnv('ENTRA_METADATA_URL');
  const authority = readEnv('ENTRA_AUTHORITY');
  const tenantId = readEnv('ENTRA_TENANT_ID');
  const clientId = readEnv('ENTRA_CLIENT_ID');
  const clientSecret = readEnv('ENTRA_CLIENT_SECRET');
  const redirectUri = readEnv('ENTRA_REDIRECT_URI');
  const postLogoutRedirectUri =
    readEnv('ENTRA_POST_LOGOUT_REDIRECT_URI') ?? '/login';
  const scopes =
    readEnv('ENTRA_SCOPES') ?? 'openid profile email offline_access';
  const sessionSecret = readEnv('AUTH_SESSION_SECRET');

  // The OIDC endpoints come from either an explicit metadata URL or the
  // authority + tenant id pair.
  const hasEndpointSource = Boolean(metadataUrl || (authority && tenantId));

  if (
    !hasEndpointSource ||
    !clientId ||
    !clientSecret ||
    !redirectUri ||
    !sessionSecret
  ) {
    throw new Error(
      'Entra is not configured. Set ENTRA_METADATA_URL (or ENTRA_AUTHORITY + ' +
        'ENTRA_TENANT_ID), plus ENTRA_CLIENT_ID, ENTRA_CLIENT_SECRET, ' +
        'ENTRA_REDIRECT_URI and AUTH_SESSION_SECRET (see .env.example).'
    );
  }

  return {
    metadataUrl,
    authority,
    tenantId,
    clientId,
    clientSecret,
    redirectUri,
    postLogoutRedirectUri,
    scopes,
    sessionSecret,
  };
}

export interface DatabaseConfig {
  connectionString: string;
  // Per-instance pool ceiling. Serverless scales by process, so the effective
  // connection count is this number times the number of warm instances — which
  // is why the default is deliberately tiny. See docs/database.md.
  poolMax: number;
  idleTimeoutMillis: number;
  connectionTimeoutMillis: number;
  // 'verify' negotiates TLS and requires the server certificate to chain to a
  // trusted CA. 'disable' opens a plaintext connection and exists only for a
  // local development cluster, which has no TLS at all — note that these are
  // genuinely different things, and that an unverified TLS handshake is not
  // offered as an option.
  sslMode: 'verify' | 'disable';
}

function readIntEnv(key: string, fallback: number): number {
  const raw = readEnv(key);
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(
      `${key} must be a positive integer; received ${JSON.stringify(raw)}.`
    );
  }
  return parsed;
}

// TLS modes that actually verify the server's certificate chain. node-postgres
// currently treats all three as verify-full; libpq does not, and pg v9 will
// adopt libpq's weaker semantics, so they are normalised rather than trusted.
const VERIFYING_SSL_MODES = new Set(['require', 'verify-ca', 'verify-full']);

// Make the application's TLS decision authoritative.
//
// node-postgres gives the connection string's sslmode precedence over the
// explicit `ssl` option: given `?sslmode=disable`, a client constructed with
// `ssl: { rejectUnauthorized: true }` still connects in PLAINTEXT, silently.
// A deployment could therefore run unencrypted while this code believed it was
// verifying. So the mode is rewritten here to match the environment's policy
// instead of being left to whoever wrote the URL.
//
// Rewriting only ever strengthens: a mode that already verifies becomes the
// explicit `verify-full` (which is what node-postgres does today, so behaviour
// is unchanged and survives the pg v9 change), and a mode that would weaken TLS
// in a deployed environment is refused rather than quietly upgraded — asking
// for plaintext in production is a misconfiguration someone must see.
export function normaliseSslMode(
  connectionString: string,
  allowInsecure: boolean
): string {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    // libpq key=value form ("host=... sslmode=..."). We cannot rewrite it
    // safely, so refuse it rather than let an unchecked sslmode through.
    if (/sslmode/i.test(connectionString)) {
      throw new Error(
        'DATABASE_URL must be a postgresql:// URL when it specifies sslmode, ' +
          'so the TLS mode can be verified (see docs/database.md).'
      );
    }
    return connectionString;
  }

  const requested = url.searchParams.get('sslmode')?.toLowerCase();

  if (allowInsecure) {
    // Local plaintext development. An explicit sslmode is meaningless here and
    // would fail against a cluster with no TLS, so it is replaced outright.
    url.searchParams.set('sslmode', 'disable');
    return url.toString();
  }

  if (requested && !VERIFYING_SSL_MODES.has(requested)) {
    throw new Error(
      `DATABASE_URL requests sslmode=${requested}, which does not verify the ` +
        'server certificate. A deployed environment must use ' +
        'sslmode=verify-full. Refusing to connect.'
    );
  }

  url.searchParams.set('sslmode', 'verify-full');
  return url.toString();
}

// Whether this deployment is production, on the one signal the app is given
// for it (PUBLIC_APP_ENV: unset on a developer's machine, "test" on the
// staging deployment, "production" in front of real members). Unset reads as
// production — the safe default for every caller that gates something
// dangerous on this, from a plaintext database connection to a full data
// wipe, is to refuse rather than to assume a value was simply forgotten.
export function isProductionEnvironment(): boolean {
  const appEnv = readEnv('PUBLIC_APP_ENV');
  return appEnv === undefined || appEnv === 'production';
}

// PostgreSQL configuration. Throws with an actionable message when the
// database has not been configured, so a missing variable surfaces as a
// deployment problem rather than an obscure driver error (S-101).
export function getDatabaseConfig(): DatabaseConfig {
  const connectionString = readEnv('DATABASE_URL');

  if (!connectionString) {
    throw new Error(
      'DATABASE_URL is not set. Provide the PostgreSQL connection string for ' +
        'this environment (see .env.example and docs/database.md).'
    );
  }

  // TLS is mandatory in a deployed environment. Local development against a
  // plaintext instance is the one exception, and it has to be asked for
  // explicitly rather than being inferred from the host name.
  const allowInsecure = readEnv('DATABASE_ALLOW_INSECURE') === 'true';

  if (allowInsecure && isProductionEnvironment()) {
    throw new Error(
      'DATABASE_ALLOW_INSECURE must never be enabled outside local ' +
        'development. Unset it, or set PUBLIC_APP_ENV to a non-production value.'
    );
  }

  return {
    connectionString: normaliseSslMode(connectionString, allowInsecure),
    poolMax: readIntEnv('DATABASE_POOL_MAX', 3),
    idleTimeoutMillis: readIntEnv('DATABASE_IDLE_TIMEOUT_MS', 60_000),
    connectionTimeoutMillis: readIntEnv('DATABASE_CONNECT_TIMEOUT_MS', 10_000),
    sslMode: allowInsecure ? 'disable' : 'verify',
  };
}

// Where this application is reached from outside (S-1602): the origin a
// link in an email or a WhatsApp message must carry. PUBLIC_APP_URL when set;
// otherwise the origin the sign-in redirect already names, which is the same
// deployment. Null when neither is known, in which case no link is sent.
export function getAppOrigin(): string | null {
  const explicit = readEnv('PUBLIC_APP_URL');
  if (explicit) return explicit.replace(/\/+$/, '');
  const redirect = readEnv('ENTRA_REDIRECT_URI');
  if (!redirect) return null;
  try {
    return new URL(redirect).origin;
  } catch {
    return null;
  }
}

// What signs a receipt link (S-1602): the member-facing secret, since the
// link is the member's to open — never the staff session's. Null when it is
// not configured, and then no link is sent rather than an unsigned one.
export function getReceiptLinkSecret(): string | null {
  const secret = readEnv('MEMBER_SESSION_SECRET');
  return secret && secret.length >= 32 ? secret : null;
}

export interface MemberConfig {
  // Signs the member app's access tokens. Its own secret, not
  // AUTH_SESSION_SECRET: a staff cookie and a member token must never be
  // interchangeable, and separate keys make that a property of the
  // cryptography rather than of a claim check.
  sessionSecret: string;
  accessTokenSeconds: number;
  refreshTokenDays: number;
  // How one-time codes leave the system. 'http' posts { to, message } to
  // MEMBER_OTP_WEBHOOK_URL, which is whatever SMS or WhatsApp gateway the
  // Society uses; 'whatsapp' sends them through Meta's WhatsApp Business
  // Platform, from the number notifications already use; 'log' writes the
  // code to the server log and exists for a developer's machine and the
  // test environment only.
  otpDelivery: 'http' | 'whatsapp' | 'log' | 'unconfigured';
  otpWebhookUrl?: string;
  otpWebhookToken?: string;
  // For 'whatsapp'. WhatsApp sends a business a code only as an
  // Authentication template Meta approved in advance, named here; the
  // number and token are the notifications' own (NOTIFY_WHATSAPP_*), so the
  // Society registers one WhatsApp number, not two.
  otpWhatsapp?: {
    template: string;
    language: string;
    phoneNumberId: string;
    token: string;
    baseUrl?: string;
    apiVersion?: string;
  };
  // A code every challenge accepts, for exercising the app against the test
  // environment without an SMS gateway. Refused outside non-production.
  otpFixedCode?: string;
  // How many codes a second this process hands the provider. WhatsApp takes
  // 80 from one number; the default leaves room for notifications, which go
  // from the same one. Divide it by the number of instances, if several.
  otpPerSecond: number;
}

export class MemberConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemberConfigError';
  }
}

// How much one internet address may ask for on the member app's public
// endpoints. Generous, because an address is not a person: phones on mobile
// data share a carrier's few addresses, thousands to one, so on a busy day a
// ceiling meant for one caller turns away everyone behind it. What protects
// a member is counted against that member (member/identity.ts). Changed by
// setting, not by release, for the day one of them proves wrong.
export function getMemberAddressLimits(): {
  perMinute: number;
  perHour: number;
} {
  return {
    perMinute: readIntEnv('MEMBER_ADDRESS_LIMIT_PER_MINUTE', 3000),
    perHour: readIntEnv('MEMBER_ADDRESS_LIMIT_PER_HOUR', 1000),
  };
}

export function getMemberConfig(): MemberConfig {
  const sessionSecret = readEnv('MEMBER_SESSION_SECRET');
  if (!sessionSecret || sessionSecret.length < 32) {
    throw new MemberConfigError(
      'MEMBER_SESSION_SECRET is not set (or is shorter than 32 characters). ' +
        "It signs the member app's access tokens; see .env.example."
    );
  }

  const production = isProductionEnvironment();
  const delivery = readEnv('MEMBER_OTP_DELIVERY');
  const otpWebhookUrl = readEnv('MEMBER_OTP_WEBHOOK_URL');
  const otpFixedCode = readEnv('MEMBER_OTP_FIXED_CODE');

  if (production && (delivery === 'log' || otpFixedCode)) {
    throw new MemberConfigError(
      'MEMBER_OTP_DELIVERY=log and MEMBER_OTP_FIXED_CODE are for ' +
        'non-production environments only. Unset them, or set PUBLIC_APP_ENV ' +
        'to a non-production value.'
    );
  }
  if (otpFixedCode && !/^\d{6}$/.test(otpFixedCode)) {
    throw new MemberConfigError('MEMBER_OTP_FIXED_CODE must be six digits.');
  }

  const whatsappTemplate = readEnv('MEMBER_OTP_WHATSAPP_TEMPLATE');
  const whatsappNumber = readEnv('NOTIFY_WHATSAPP_PHONE_NUMBER_ID');
  const whatsappToken = readEnv('NOTIFY_WHATSAPP_TOKEN');
  const otpWhatsapp =
    whatsappTemplate && whatsappNumber && whatsappToken
      ? {
          template: whatsappTemplate,
          language: readEnv('MEMBER_OTP_WHATSAPP_LANGUAGE') ?? 'en',
          phoneNumberId: whatsappNumber,
          token: whatsappToken,
          baseUrl: readEnv('NOTIFY_WHATSAPP_BASE_URL'),
          apiVersion: readEnv('NOTIFY_WHATSAPP_API_VERSION'),
        }
      : undefined;

  let otpDelivery: MemberConfig['otpDelivery'] = 'unconfigured';
  if (delivery === 'http' && otpWebhookUrl) otpDelivery = 'http';
  else if (delivery === 'whatsapp' && otpWhatsapp) otpDelivery = 'whatsapp';
  else if (delivery === 'log') otpDelivery = 'log';

  return {
    sessionSecret,
    accessTokenSeconds: readIntEnv('MEMBER_ACCESS_TOKEN_SECONDS', 3600),
    refreshTokenDays: readIntEnv('MEMBER_REFRESH_TOKEN_DAYS', 90),
    otpDelivery,
    otpWebhookUrl,
    otpWebhookToken: readEnv('MEMBER_OTP_WEBHOOK_TOKEN'),
    otpWhatsapp,
    otpFixedCode,
    otpPerSecond: readIntEnv('MEMBER_OTP_PER_SECOND', 70),
  };
}

// How notifications actually leave the system (S-902, S-903).
//
// The template says what to send and the channel says how; this says through
// whom — and it is the only place a provider is named. Changing provider is
// changing these variables, which is what decision 11 asked for.
export interface ChannelDelivery {
  // 'graph' sends email through the Society's Microsoft 365 mailbox, reusing
  // the GRAPH_* registration documents already use. 'cloud_api' sends
  // WhatsApp through Meta's own WhatsApp Business Platform. 'http' posts
  // { to, subject, message } to whichever gateway the Society has — the same
  // shape the member app's one-time codes already use, so one gateway can
  // carry both. 'log' writes to the server log and is non-production only.
  // 'fcm' sends push notifications to the member app through Firebase
  // Cloud Messaging, as the service account in NOTIFY_PUSH_SERVICE_ACCOUNT
  // (docs/notifications.md, "Push").
  kind: 'graph' | 'cloud_api' | 'http' | 'fcm' | 'log' | 'unconfigured';
  // The mailbox mail is sent as, for 'graph'.
  from?: string;
  webhookUrl?: string;
  webhookToken?: string;
  // For 'cloud_api': the WhatsApp Business phone number the Society sends as,
  // named by the id Meta gives it rather than by the number itself, and a
  // token with permission to send from it.
  phoneNumberId?: string;
  token?: string;
  // Overridable so a test can point the sender at a stub, and so a pinned
  // Graph API version can be moved without a release.
  baseUrl?: string;
  apiVersion?: string;
  // For 'fcm': the Firebase project and the service account that may send
  // to it, from the key file Firebase issues.
  serviceAccount?: FcmServiceAccount;
}

export interface FcmServiceAccount {
  projectId: string;
  clientEmail: string;
  privateKey: string;
}

export interface NotificationConfig {
  email: ChannelDelivery;
  whatsapp: ChannelDelivery;
  push: ChannelDelivery;
}

// The service account key as Firebase hands it out — a JSON file — pasted
// as is or base64-encoded, since a multi-line value is awkward in some
// environments' settings. Anything that does not parse to the three fields
// the sender needs reads as absent, and the channel as unconfigured.
export function parseServiceAccount(
  raw: string | undefined
): FcmServiceAccount | undefined {
  if (!raw) return undefined;
  const text = raw.trim().startsWith('{')
    ? raw
    : Buffer.from(raw, 'base64').toString('utf8');
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const projectId = parsed.project_id;
    const clientEmail = parsed.client_email;
    const privateKey = parsed.private_key;
    if (
      typeof projectId !== 'string' ||
      typeof clientEmail !== 'string' ||
      typeof privateKey !== 'string' ||
      !projectId ||
      !clientEmail ||
      !privateKey.includes('PRIVATE KEY')
    ) {
      return undefined;
    }
    return { projectId, clientEmail, privateKey };
  } catch {
    return undefined;
  }
}

export class NotificationConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotificationConfigError';
  }
}

// Read one channel's settings. Anything incomplete reads as 'unconfigured'
// rather than half-configured: a channel that cannot say who it sends as, or
// where it posts to, has no way to deliver, and saying so here is what makes
// the delivery log (S-904) show a configuration problem instead of a silent
// success.
function channelDelivery(
  prefix: string,
  allowed: ReadonlySet<ChannelDelivery['kind']>
): ChannelDelivery {
  const requested = readEnv(`${prefix}_DELIVERY`);
  const from = readEnv(`${prefix}_FROM`);
  const webhookUrl = readEnv(`${prefix}_WEBHOOK_URL`);
  const webhookToken = readEnv(`${prefix}_WEBHOOK_TOKEN`);
  const phoneNumberId = readEnv(`${prefix}_PHONE_NUMBER_ID`);
  const token = readEnv(`${prefix}_TOKEN`);
  const serviceAccount = parseServiceAccount(
    readEnv(`${prefix}_SERVICE_ACCOUNT`)
  );

  let kind: ChannelDelivery['kind'] = 'unconfigured';
  if (requested === 'graph' && allowed.has('graph') && from) kind = 'graph';
  else if (requested === 'fcm' && allowed.has('fcm') && serviceAccount) {
    kind = 'fcm';
  } else if (
    requested === 'cloud_api' &&
    allowed.has('cloud_api') &&
    phoneNumberId &&
    token
  ) {
    kind = 'cloud_api';
  } else if (requested === 'http' && webhookUrl) kind = 'http';
  else if (requested === 'log') kind = 'log';

  return {
    kind,
    from,
    webhookUrl,
    webhookToken,
    phoneNumberId,
    token,
    baseUrl: readEnv(`${prefix}_BASE_URL`),
    apiVersion: readEnv(`${prefix}_API_VERSION`),
    serviceAccount,
  };
}

/**
 * Where each channel sends.
 *
 * Unlike getMemberConfig this never throws: a notification must not be able to
 * break the approval that caused it, so a channel with nothing configured is
 * reported as such and refused at send time — where the refusal is recorded
 * against the notification and visible in the delivery log.
 */
export function getNotificationConfig(): NotificationConfig {
  const production = isProductionEnvironment();

  // 'log' is a developer's channel: it reports success while telling the
  // member nothing. In production that is the worst possible failure mode, so
  // it is not an available kind there at all.
  const demote = (channel: ChannelDelivery): ChannelDelivery =>
    production && channel.kind === 'log'
      ? { ...channel, kind: 'unconfigured' }
      : channel;

  return {
    email: demote(
      channelDelivery('NOTIFY_EMAIL', new Set(['graph', 'http', 'log']))
    ),
    // No 'graph': Microsoft 365 sends mail, not WhatsApp.
    whatsapp: demote(
      channelDelivery('NOTIFY_WHATSAPP', new Set(['cloud_api', 'http', 'log']))
    ),
    // The member app's phones: Firebase, or a gateway of the Society's own
    // that takes { channel: 'push', to: <token>, subject, message, data }.
    push: demote(
      channelDelivery('NOTIFY_PUSH', new Set(['fcm', 'http', 'log']))
    ),
  };
}
