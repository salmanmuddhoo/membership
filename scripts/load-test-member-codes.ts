// Launch day, rehearsed: many members asking for their sign-in code at the
// same moment, against a real build of this application and a real database
// (docs/launch-day.md).
//
//   pnpm tsx scripts/load-test-member-codes.ts --members 1000 --addresses 3
//
// Each member asks for a code (link-member), reads it off the stand-in for
// WhatsApp, signs in (verify-otp) and loads what the app's Home loads. Their
// phones share a few addresses, as phones on mobile data do.
//
// The stand-in for Meta keeps Meta's published limit of 80 messages a second
// (error 130429 past it), takes as long to answer as the real one, and fails
// one message in a hundred for no reason, as the real one may.
//
// It seeds and signs in as made-up members, so it refuses any database or
// server that is not on this machine.
import { createServer } from 'node:http';
import pg from 'pg';

function option(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : fallback;
}
const MEMBERS = Number(option('members', '1000'));
const ADDRESSES = Number(option('addresses', '3'));
const OVER_SECONDS = Number(option('over', '0'));
const SEEDED = Number(option('seeded', '5000'));
const FIRST = Number(option('first', '1'));
const BASE = option('base', 'http://127.0.0.1:4399');
const META_PORT = Number(option('meta-port', '4398'));
const META_PER_SECOND = Number(option('meta-per-second', '80'));
const DATABASE = option(
  'database',
  'postgresql://postgres@127.0.0.1:5433/launch_load'
);

for (const url of [BASE, DATABASE]) {
  if (!['127.0.0.1', 'localhost'].includes(new URL(url).hostname)) {
    throw new Error(`${url} is not on this machine. This makes up members.`);
  }
}

const abNumber = (i: number) => `AB${String(90_000 + i)}`;
const nic = (i: number) => `L${String(1_000_000_000_000 + i)}`;
const mobile = (i: number) => `+2305${String(1_000_000 + i)}`;

async function seed() {
  const client = new pg.Client({ connectionString: DATABASE, ssl: false });
  await client.connect();
  const have = await client.query(
    `select count(*)::int as n from member where member_no like 'AB9____'`
  );
  if (have.rows[0].n < SEEDED) {
    await client.query('begin');
    await client.query(
      `insert into app_user (entra_subject, email, display_name)
       values ('load-officer', 'load@test', 'Load Officer') on conflict do nothing`
    );
    await client.query(
      `with who as (
         select g as i, gen_random_uuid() as application_id from generate_series(1, $1) g
       ), officer as (select id from app_user where entra_subject = 'load-officer'),
       kind as (select id from membership_type where code = 'individual'),
       app as (
         insert into membership_application (id, membership_type_id, captured_by, status, decided_at)
         select who.application_id, kind.id, officer.id, 'approved', now() from who, kind, officer
         returning id
       ), party as (
         insert into application_party (application_id, subject, ordinal, values)
         select who.application_id, 'applicant', 1, jsonb_build_object(
           'name', 'Member', 'surname', 'No' || who.i,
           'nic', 'L' || (1000000000000 + who.i), 'mobile', '+2305' || (1000000 + who.i),
           'address', '1 Royal Road')
         from who join app on app.id = who.application_id returning 1
       )
       insert into member (member_no, application_id, membership_type_id)
       select 'AB' || (90000 + who.i), who.application_id, kind.id
         from who join app on app.id = who.application_id, kind`,
      [SEEDED]
    );
    await client.query('commit');
    await client.query('analyze');
  }
  // A run starts with no limit already spent and no cooldown running.
  await client.query('truncate rate_limit_window');
  await client.query(
    `update member_login_challenge set created_at = created_at - interval '1 hour'`
  );
  await client.end();
}

// --- the stand-in for Meta -------------------------------------------------

const codes = new Map<string, string>();
const waiting = new Map<string, (code: string) => void>();
const meta = { accepted: 0, tooFast: 0, hiccup: 0, busiest: 0 };
let second = 0;
let inSecond = 0;

const stub = createServer((request, response) => {
  let raw = '';
  request.on('data', chunk => (raw += chunk));
  request.on('end', () => {
    const answer = (status: number, body: unknown) =>
      setTimeout(
        () => {
          response.writeHead(status, { 'content-type': 'application/json' });
          response.end(JSON.stringify(body));
        },
        200 + Math.random() * 400
      );
    const now = Math.floor(Date.now() / 1000);
    if (now !== second) [second, inSecond] = [now, 0];
    inSecond += 1;
    meta.busiest = Math.max(meta.busiest, inSecond);
    if (inSecond > META_PER_SECOND) {
      meta.tooFast += 1;
      return answer(429, {
        error: { code: 130429, message: '(#130429) Rate limit hit' },
      });
    }
    if (Math.random() < 0.01) {
      meta.hiccup += 1;
      return answer(500, {
        error: { code: 131000, message: 'Something went wrong' },
      });
    }
    meta.accepted += 1;
    const message = JSON.parse(raw);
    const to = `+${message.to}`;
    const code = message.template.components[0].parameters[0].text;
    codes.set(to, code);
    setTimeout(() => waiting.get(to)?.(code), 500);
    return answer(200, { messages: [{ id: 'wamid.test' }] });
  });
});

function codeFor(to: string): Promise<string> {
  const had = codes.get(to);
  if (had) return Promise.resolve(had);
  return new Promise((resolve, reject) => {
    waiting.set(to, resolve);
    setTimeout(() => reject(new Error('the code never arrived')), 60_000);
  });
}

// --- a member ----------------------------------------------------------------

const times: Record<string, number[]> = {};
const failures = new Map<string, number>();

async function call(
  step: string,
  path: string,
  init: { body?: unknown; token?: string; address: string }
) {
  const began = Date.now();
  const response = await fetch(`${BASE}/api/v1/member${path}`, {
    method: init.body ? 'POST' : 'GET',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': init.address,
      ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(120_000),
  });
  const answer = (await response.json()) as {
    data?: Record<string, never>;
    error?: { code: string; message: string };
  };
  (times[step] ??= []).push(Date.now() - began);
  if (!answer.data) {
    throw new Error(
      `${step}: ${response.status} ${answer.error?.message ?? ''}`
    );
  }
  return answer.data as Record<string, string>;
}

async function member(i: number) {
  const shared = i % ADDRESSES;
  const address = `102.${115 + (shared >> 8)}.${shared & 255}.7`;
  const began = Date.now();
  const challenge = await call('code asked for', '/auth/link-member', {
    body: { nic: nic(i), abNumber: abNumber(i) },
    address,
  });
  const code = await codeFor(mobile(i));
  (times['code in hand'] ??= []).push(Date.now() - began);
  const session = await call('signed in', '/auth/verify-otp', {
    body: { challengeId: challenge.challengeId, code },
    address,
  });
  const token = session.accessToken;
  await Promise.all(
    [
      '/me',
      '/me/accounts',
      '/applications',
      '/promotions',
      '/outlets',
      '/reference',
    ].map(path => call('home', path, { token, address }))
  );
}

function share(list: number[], of: number): string {
  const sorted = [...list].sort((a, b) => a - b);
  const at =
    sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * of))];
  return `${(at / 1000).toFixed(1)}s`;
}

await seed();
await new Promise<void>(ready => stub.listen(META_PORT, '127.0.0.1', ready));
const began = Date.now();
let through = 0;
await Promise.all(
  Array.from({ length: MEMBERS }, async (_, n) => {
    if (OVER_SECONDS > 0) {
      await new Promise(r =>
        setTimeout(r, Math.random() * OVER_SECONDS * 1000)
      );
    }
    try {
      await member(FIRST + n);
      through += 1;
    } catch (error) {
      const why = (
        error instanceof Error ? error.message : String(error)
      ).replace(/\d+ (second|minute)s?/, 'N $1s');
      failures.set(why, (failures.get(why) ?? 0) + 1);
    }
  })
);

console.log(
  `\n${through} of ${MEMBERS} members signed in, from ${ADDRESSES} shared address(es), ` +
    `${OVER_SECONDS ? `arriving over ${OVER_SECONDS}s` : 'all at once'}, in ${((Date.now() - began) / 1000).toFixed(1)}s`
);
for (const [step, list] of Object.entries(times)) {
  console.log(
    `  ${step.padEnd(15)} half within ${share(list, 0.5)}, 95% within ${share(list, 0.95)}, slowest ${share(list, 1)}`
  );
}
console.log(
  `  WhatsApp: ${meta.accepted} accepted, ${meta.tooFast} refused as too fast, ${meta.hiccup} hiccups, busiest second ${meta.busiest}`
);
for (const [why, n] of [...failures].sort((a, b) => b[1] - a[1])) {
  console.log(`  ✗ ${n} × ${why}`);
}
stub.close();
process.exit(through === MEMBERS ? 0 : 1);
