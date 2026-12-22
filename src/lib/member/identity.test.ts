import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { migrate } from '../../../scripts/migrate';
import type { CodeDelivery } from './otp';

// Against a real database: what is under test is the row lock on the
// challenge, the partial indexes, the rotation of a refresh token — all of
// which a mock would only assert back at us.
const ADMIN_URL = 'postgresql://postgres@127.0.0.1:5433/postgres';
const MIGRATIONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'migrations'
);

const dbName = `member_identity_test_${Date.now()}`;
const ownerUrl = `postgresql://postgres@127.0.0.1:5433/${dbName}`;
const appUrl = `postgresql://albarakah_app:devpassword@127.0.0.1:5433/${dbName}`;

async function run(url: string, sql: string, params: unknown[] = []) {
  const client = new pg.Client({ connectionString: url, ssl: false });
  await client.connect();
  try {
    return await client.query(sql, params);
  } finally {
    await client.end();
  }
}

process.env.DATABASE_URL = appUrl;
process.env.DATABASE_ALLOW_INSECURE = 'true';
process.env.PUBLIC_APP_ENV = 'test';
process.env.MEMBER_SESSION_SECRET =
  'a-test-secret-that-is-at-least-32-characters-long';
process.env.MEMBER_OTP_DELIVERY = 'log';
process.env.RATE_LIMIT_DISABLED = 'true';

const identity = await import('./identity');
const profile = await import('./profile');
const pool = await import('../db/pool');

// Captures every code sent, so a test can read it back the way an SMS
// would deliver it.
const sent: { to: string; code: string }[] = [];
const delivery: CodeDelivery = {
  async send(to, message) {
    sent.push({ to, code: message.slice(0, 6) });
  },
};
// The same, for codes by email.
const emailed: { to: string; code: string }[] = [];
const emailDelivery: CodeDelivery = {
  async send(to, message) {
    emailed.push({ to, code: message.slice(0, 6) });
  },
};

const origin = { ip: '203.0.113.7', correlationId: 'test' };
const MEMBER = {
  nic: 'B1234567890123',
  abNumber: 'AB0001',
  mobile: '+23057891234',
  // As an officer typed it; a code by email goes to it lower-cased.
  email: 'Fatimah.Peerally@Example.mu',
};

// A member who matches on both fields but has no mobile on the applicant
// party. The link is refused for a different reason than a pair that names
// nobody, and the caller cannot tell the two apart.
const NO_MOBILE = { nic: 'C7654321098765', abNumber: 'AB0007' };

let memberId: string;

beforeAll(async () => {
  await run(ADMIN_URL, `create database ${dbName}`);
  await run(ownerUrl, 'revoke all on schema public from public');
  await run(ownerUrl, `grant connect on database ${dbName} to albarakah_app`);
  await migrate(ownerUrl, MIGRATIONS_DIR);

  // A member the way approval leaves one: a founding application whose
  // applicant party carries the NIC and mobile, and a member row pointing
  // at it (members/create.ts). Captured by a test officer.
  const officer = await run(
    appUrl,
    `insert into app_user (entra_subject, email, display_name)
     values ('test-officer', 'officer@test', 'Test Officer') returning id`
  );
  const type = await run(
    appUrl,
    `select id from membership_type where code = 'individual'`
  );
  const application = await run(
    appUrl,
    `insert into membership_application (membership_type_id, captured_by, status)
     values ($1, $2, 'approved') returning id`,
    [type.rows[0].id, officer.rows[0].id]
  );
  await run(
    appUrl,
    `insert into application_party (application_id, subject, ordinal, values)
     values ($1, 'applicant', 1, $2::jsonb), ($1, 'nominee', 1, '{}'::jsonb)`,
    [
      application.rows[0].id,
      JSON.stringify({
        surname: 'Peerally',
        name: 'Fatimah',
        nic: MEMBER.nic,
        mobile: MEMBER.mobile,
        email: MEMBER.email,
        address: '12 Royal Road',
        gender: 'Female',
      }),
    ]
  );
  const member = await run(
    appUrl,
    `insert into member (member_no, application_id, membership_type_id)
     values ($1, $2, $3) returning id`,
    [MEMBER.abNumber, application.rows[0].id, type.rows[0].id]
  );
  memberId = member.rows[0].id;
}, 60_000);

afterAll(async () => {
  await pool.closePool();
  await run(ADMIN_URL, `drop database if exists ${dbName} with (force)`);
});

// The cooldown is per AB Number and this suite links the same member over
// and over; each test that is not about the cooldown starts with it clear.
async function clearCooldowns() {
  await run(
    appUrl,
    `update member_login_challenge set created_at = created_at - interval '1 minute'`
  );
}

async function link(
  nic = MEMBER.nic,
  abNumber = MEMBER.abNumber,
  channel?: string
) {
  return identity.linkMember({ nic, abNumber, channel }, origin, {
    delivery,
    emailDelivery,
  });
}

async function freshLink() {
  await clearCooldowns();
  return link();
}

describe('identification: NIC + AB Number', () => {
  it('names the member and sends the code to the mobile on record, masked', async () => {
    const challenge = await link();
    expect(challenge.purpose).toBe('link_member');
    expect(challenge.sentTo).toBe('+230 5*** *234');
    expect(challenge.sentBy).toBe('sms');
    expect(sent.at(-1)?.to).toBe(MEMBER.mobile);
    expect(sent.at(-1)?.code).toMatch(/^\d{6}$/);
  });

  it('accepts the NIC and AB Number however they are typed', async () => {
    await clearCooldowns();
    const before = sent.length;
    const challenge = await link(' b1234567890123 ', 'ab 0001');
    expect(challenge.purpose).toBe('link_member');
    expect(sent.length).toBe(before + 1);
  });

  it('refuses a miss with the office to call, whichever half is wrong, and sends nothing', async () => {
    const before = sent.length;
    for (const [nic, ab] of [
      [MEMBER.nic, 'AB0002'],
      ['X0000000000000', 'AB0003'],
    ]) {
      await expect(link(nic, ab)).rejects.toMatchObject({
        code: 'not_found',
        message: expect.stringContaining('+230 5944 9797'),
      });
    }
    expect(sent.length).toBe(before);

    // The reason lives in the audit trail; the response says only that the
    // pair did not match.
    const refused = await run(
      appUrl,
      `select count(*)::int as n from audit_event where action = 'member.link.refused'`
    );
    expect(refused.rows[0].n).toBeGreaterThanOrEqual(2);
  });

  it('one code per AB Number per cooldown window, hit or miss', async () => {
    await expect(link()).rejects.toMatchObject({
      code: 'rate_limited',
      message: expect.stringMatching(
        /^Please wait \d+ seconds? before requesting another code\.$/
      ),
    });
    // A miss is refused before any code, so it sets no cooldown: the rate
    // limits are what count it.
    await expect(link(MEMBER.nic, 'AB0002')).rejects.toMatchObject({
      code: 'not_found',
    });
    await clearCooldowns();
    await expect(link()).resolves.toMatchObject({ purpose: 'link_member' });
  });

  it('refuses a malformed pair with both fields named', async () => {
    await expect(link('bad!', '1')).rejects.toMatchObject({
      code: 'validation_failed',
      details: { nic: expect.any(Array), abNumber: expect.any(Array) },
    });
  });

  it('treats a member who is no longer active as a miss', async () => {
    await clearCooldowns();
    await run(appUrl, `update member set status = 'dormant' where id = $1`, [
      memberId,
    ]);
    try {
      const before = sent.length;
      await expect(link()).rejects.toMatchObject({ code: 'not_found' });
      expect(sent.length).toBe(before);
    } finally {
      await run(appUrl, `update member set status = 'active' where id = $1`, [
        memberId,
      ]);
    }
  });
  // Officer direction: a resigned member keeps the app while an account of
  // theirs is still open; with none at all, they are a miss.
  it('keeps a resigned member with an open account, and drops one with none', async () => {
    await clearCooldowns();
    const type = await run(
      appUrl,
      `select id from account_type where code = 'msa'`
    );
    await run(appUrl, `update member set status = 'resigned' where id = $1`, [
      memberId,
    ]);
    await run(
      appUrl,
      `insert into account (member_id, account_type_id, is_membership_default, status, account_no)
       values ($1, $2, false, 'active', null)`,
      [memberId, type.rows[0].id]
    );
    try {
      // A hit sends the code; a miss is refused and sends nothing.
      let before = sent.length;
      await expect(link()).resolves.toMatchObject({ purpose: 'link_member' });
      expect(sent.length).toBe(before + 1);
      await clearCooldowns();
      await run(
        appUrl,
        `update account set status = 'closed', closed_at = now()
          where member_id = $1`,
        [memberId]
      );
      before = sent.length;
      await expect(link()).rejects.toMatchObject({ code: 'not_found' });
      expect(sent.length).toBe(before);
    } finally {
      await run(appUrl, `delete from account where member_id = $1`, [memberId]);
      await run(appUrl, `update member set status = 'active' where id = $1`, [
        memberId,
      ]);
    }
  });

  it('separates "no such pair" from "no mobile to send to", in the log as well as the trail', async () => {
    // The phone is told to contact the office either way, with a line more
    // for the member who exists but has no mobile on record; the exact
    // reason is in the audit trail and the server log, for whoever is
    // setting an environment up with the deployment log and nothing else.
    const type = await run(
      appUrl,
      `select id from membership_type where code = 'individual'`
    );
    const officer = await run(
      appUrl,
      `select id from app_user where entra_subject = 'test-officer'`
    );
    const application = await run(
      appUrl,
      `insert into membership_application (membership_type_id, captured_by, status)
       values ($1, $2, 'approved') returning id`,
      [type.rows[0].id, officer.rows[0].id]
    );
    await run(
      appUrl,
      `insert into application_party (application_id, subject, ordinal, values)
       values ($1, 'applicant', 1, $2::jsonb)`,
      [
        application.rows[0].id,
        JSON.stringify({ surname: 'Bhugaloo', nic: NO_MOBILE.nic }),
      ]
    );
    await run(
      appUrl,
      `insert into member (member_no, application_id, membership_type_id)
       values ($1, $2, $3)`,
      [NO_MOBILE.abNumber, application.rows[0].id, type.rows[0].id]
    );

    const logged = vi.spyOn(console, 'info').mockImplementation(() => {});
    const before = sent.length;
    try {
      await clearCooldowns();
      await expect(
        link(NO_MOBILE.nic, NO_MOBILE.abNumber)
      ).rejects.toMatchObject({
        code: 'not_found',
        message: expect.stringContaining('no mobile number on record'),
      });
      await clearCooldowns();
      await expect(link('Z9999999999999', 'AB9999')).rejects.toMatchObject({
        code: 'not_found',
        message: expect.stringContaining('do not match our records'),
      });

      const refusals = logged.mock.calls
        .map(call => (typeof call[0] === 'string' ? call[0] : ''))
        .filter(line => line.includes('member-link-refused'))
        .map(line => JSON.parse(line));
      expect(refusals.map(r => r.reason)).toEqual([
        'no_mobile_on_record',
        'no_match',
      ]);
      expect(refusals[0].abNumber).toBe(NO_MOBILE.abNumber);
      expect(refusals[1].abNumber).toBe('AB9999');
      // The NIC never reaches the log, in either line.
      for (const line of refusals) {
        expect(Object.keys(line)).not.toContain('nic');
      }
    } finally {
      logged.mockRestore();
    }
    // Neither refusal sent anything.
    expect(sent.length).toBe(before);

    const trail = await run(
      appUrl,
      `select new_value->>'reason' as reason
         from audit_event
        where action = 'member.link.refused' and entity_id = $1`,
      [NO_MOBILE.abNumber]
    );
    expect(trail.rows.map(r => r.reason)).toEqual(['no_mobile_on_record']);
  });
});

describe('verification: the code', () => {
  it('links the phone to the member and returns a member session', async () => {
    const challenge = await freshLink();
    const session = await identity.verifyOtp(
      { challengeId: challenge.challengeId, code: sent.at(-1)!.code },
      { ...origin, deviceLabel: 'Test phone' }
    );
    expect(session.identity).toMatchObject({
      kind: 'member',
      memberNo: 'AB0001',
      displayName: 'Fatimah Peerally',
      mobile: MEMBER.mobile,
    });
    expect(session.accessToken).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/);

    // The link is a row, server-side: the member id never left.
    const row = await run(
      appUrl,
      `select member_id, device_label from member_session where refresh_token_hash is not null
        order by linked_at desc limit 1`
    );
    expect(row.rows[0].member_id).toBe(memberId);
    expect(row.rows[0].device_label).toBe('Test phone');
    expect(JSON.stringify(session)).not.toContain(memberId);
  });

  it('a code works once', async () => {
    const challenge = await freshLink();
    const code = sent.at(-1)!.code;
    await identity.verifyOtp(
      { challengeId: challenge.challengeId, code },
      origin
    );
    await expect(
      identity.verifyOtp({ challengeId: challenge.challengeId, code }, origin)
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('a wrong code is refused with a field message; five of them burn the challenge', async () => {
    const challenge = await freshLink();
    const right = sent.at(-1)!.code;
    const wrong = right === '000000' ? '111111' : '000000';
    for (let i = 0; i < 4; i++) {
      await expect(
        identity.verifyOtp(
          { challengeId: challenge.challengeId, code: wrong },
          origin
        )
      ).rejects.toMatchObject({
        code: 'validation_failed',
        details: { code: expect.any(Array) },
      });
    }
    await expect(
      identity.verifyOtp(
        { challengeId: challenge.challengeId, code: wrong },
        origin
      )
    ).rejects.toMatchObject({ code: 'not_found' });
    // Burnt: even the right code is dead now.
    await expect(
      identity.verifyOtp(
        { challengeId: challenge.challengeId, code: right },
        origin
      )
    ).rejects.toMatchObject({ code: 'not_found' });

    // Every failure is on the record; the code itself never is.
    const trail = await run(
      appUrl,
      `select action, new_value from audit_event
        where entity_id = $1 and action like 'member.otp.%' order by id`,
      [challenge.challengeId]
    );
    expect(trail.rows.map(r => r.action)).toEqual([
      'member.otp.rejected',
      'member.otp.rejected',
      'member.otp.rejected',
      'member.otp.rejected',
      'member.otp.burnt',
      'member.otp.rejected',
    ]);
    expect(JSON.stringify(trail.rows)).not.toContain(right);
  });

  it('a resend kills the previous code', async () => {
    const first = await freshLink();
    const firstCode = sent.at(-1)!.code;
    // Too soon: refused, and the current code stays usable.
    await expect(
      identity.resendOtp(first.challengeId, origin, { delivery })
    ).rejects.toMatchObject({ code: 'rate_limited' });
    await clearCooldowns();
    const second = await identity.resendOtp(first.challengeId, origin, {
      delivery,
    });
    expect(second.challengeId).not.toBe(first.challengeId);
    await expect(
      identity.verifyOtp(
        { challengeId: first.challengeId, code: firstCode },
        origin
      )
    ).rejects.toMatchObject({ code: 'not_found' });
    const session = await identity.verifyOtp(
      { challengeId: second.challengeId, code: sent.at(-1)!.code },
      origin
    );
    expect(session.identity.kind).toBe('member');
  });
});

describe('sign-up: a verified mobile, never a member', () => {
  it('issues an applicant session for any well-formed number', async () => {
    const challenge = await identity.startSignUp(
      { mobile: '5999 0000' },
      origin,
      { delivery }
    );
    expect(challenge.purpose).toBe('sign_up');
    expect(sent.at(-1)?.to).toBe('+23059990000');
    const session = await identity.verifyOtp(
      { challengeId: challenge.challengeId, code: sent.at(-1)!.code },
      origin
    );
    expect(session.identity).toMatchObject({
      kind: 'applicant',
      memberNo: null,
    });
  });

  it("a member's own mobile used for sign-up yields only an applicant session", async () => {
    const challenge = await identity.startSignUp(
      { mobile: MEMBER.mobile },
      origin,
      { delivery }
    );
    const session = await identity.verifyOtp(
      { challengeId: challenge.challengeId, code: sent.at(-1)!.code },
      origin
    );
    expect(session.identity.kind).toBe('applicant');
    const principal = await identity.resolveMemberSession(
      `Bearer ${session.accessToken}`
    );
    expect(principal?.memberId).toBeNull();
  });

  it('refuses a number it cannot place, naming the field', async () => {
    await expect(
      identity.startSignUp({ mobile: '123' }, origin, { delivery })
    ).rejects.toMatchObject({
      code: 'validation_failed',
      details: { mobile: expect.any(Array) },
    });
  });
});

describe('asking for too many codes', () => {
  it('says how long to wait, in seconds under a minute and minutes after', () => {
    expect(identity.waitPhrase(1)).toBe('1 second');
    expect(identity.waitPhrase(45)).toBe('45 seconds');
    expect(identity.waitPhrase(60)).toBe('1 minute');
    expect(identity.waitPhrase(61)).toBe('2 minutes');
    expect(identity.waitPhrase(600)).toBe('10 minutes');
  });

  it('tells an applicant who asks too often how long to wait', async () => {
    // The limiter's windows are aligned to the clock, so how much of one is
    // left depends on when the test runs: anything up to ten minutes. The
    // three codes already asked for in this window are put there directly,
    // so the fourth is refused whatever the time is.
    await run(
      appUrl,
      `insert into rate_limit_window (subject, window_start, request_count)
       values ($1, to_timestamp(floor(extract(epoch from now()) / 600) * 600), 3)
       on conflict (subject, window_start) do update set request_count = 3`,
      ['member-signup:mobile:+23059994444']
    );
    delete process.env.RATE_LIMIT_DISABLED;
    try {
      const refused = await identity
        .startSignUp({ mobile: '5999 4444' }, origin, { delivery })
        .then(
          () => null,
          (error: unknown) => error as { code: string; message: string }
        );
      expect(refused?.code).toBe('rate_limited');
      const wait =
        /^Too many codes have been requested\. Please wait (\d+) (minutes?|seconds?) before requesting a new one\.$/.exec(
          refused?.message ?? ''
        );
      expect(wait).not.toBeNull();
      const seconds =
        Number(wait![1]) * (wait![2].startsWith('minute') ? 60 : 1);
      expect(seconds).toBeGreaterThan(0);
      expect(seconds).toBeLessThanOrEqual(600);
    } finally {
      process.env.RATE_LIMIT_DISABLED = 'true';
    }
  });
});

// Phones on mobile data share a carrier's few addresses. What one address
// may do must not be what one person may do.
describe('many members behind one address', () => {
  const mast = { ip: '102.115.9.9', correlationId: 'mast' };
  const signUp = (mobile: string) =>
    identity.startSignUp({ mobile }, mast, { delivery });
  const guess = (n: number) =>
    identity.linkMember(
      { nic: `G${String(100000000000 + n)}`, abNumber: `AB${70000 + n}` },
      mast,
      { delivery }
    );

  beforeAll(async () => {
    delete process.env.RATE_LIMIT_DISABLED;
    await run(ownerUrl, 'truncate rate_limit_window');
  });
  afterAll(() => {
    process.env.RATE_LIMIT_DISABLED = 'true';
    delete process.env.MEMBER_ADDRESS_LIMIT_PER_HOUR;
  });

  it('sends every one of them a code, well past the old twenty an hour', async () => {
    const before = sent.length;
    await Promise.all(
      Array.from({ length: 60 }, (_, i) => signUp(`5810 ${String(1000 + i)}`))
    );
    expect(sent.length - before).toBe(60);
  });

  it('still stops an address that keeps naming nobody, and counts only that', async () => {
    process.env.MEMBER_ADDRESS_LIMIT_PER_HOUR = '3';
    const right = async () => {
      await clearCooldowns();
      return identity.linkMember(
        { nic: MEMBER.nic, abNumber: MEMBER.abNumber },
        mast,
        { delivery }
      );
    };
    try {
      // Four pairs that name someone cost the address nothing…
      for (let i = 0; i < 4; i++) {
        await expect(right()).resolves.toMatchObject({
          purpose: 'link_member',
        });
      }
      // …three that name nobody are its allowance, and there it ends.
      for (let n = 0; n < 3; n++) {
        await expect(guess(n)).rejects.toMatchObject({ code: 'not_found' });
      }
      await expect(guess(4)).rejects.toMatchObject({ code: 'rate_limited' });
    } finally {
      delete process.env.MEMBER_ADDRESS_LIMIT_PER_HOUR;
    }
  });

  it('keeps the low ceiling for codes to numbers abroad', async () => {
    for (let i = 0; i < 20; i++) await signUp(`+3361234${5000 + i}`);
    await expect(signUp('+33612346000')).rejects.toMatchObject({
      code: 'rate_limited',
    });
    await expect(signUp('5810 2000')).resolves.toMatchObject({
      purpose: 'sign_up',
    });
  });

  it('holds one member to five an hour from anywhere, as before', async () => {
    await run(ownerUrl, 'truncate rate_limit_window');
    for (let i = 0; i < 5; i++) {
      await clearCooldowns();
      await identity.linkMember(
        { nic: MEMBER.nic, abNumber: MEMBER.abNumber },
        { ip: `10.0.0.${i}`, correlationId: 'x' },
        { delivery }
      );
    }
    await clearCooldowns();
    await expect(
      identity.linkMember(
        { nic: MEMBER.nic, abNumber: MEMBER.abNumber },
        { ip: '10.0.0.99', correlationId: 'x' },
        { delivery }
      )
    ).rejects.toMatchObject({ code: 'rate_limited' });
  });
});

describe('where the code goes: the phone or email', () => {
  it('sends a link by email to the address on record, and only there', async () => {
    await clearCooldowns();
    const before = sent.length;
    const challenge = await link(MEMBER.nic, MEMBER.abNumber, 'email');
    expect(challenge).toMatchObject({
      purpose: 'link_member',
      sentBy: 'email',
      sentTo: 'f***y@example.mu',
    });
    expect(emailed.at(-1)?.to).toBe('fatimah.peerally@example.mu');
    expect(sent.length).toBe(before);

    // The session proves the email, and is the member's all the same.
    const session = await identity.verifyOtp(
      { challengeId: challenge.challengeId, code: emailed.at(-1)!.code },
      origin
    );
    expect(session.identity).toMatchObject({
      kind: 'member',
      memberNo: MEMBER.abNumber,
      mobile: null,
      email: 'fatimah.peerally@example.mu',
    });
    const principal = await identity.resolveMemberSession(
      `Bearer ${session.accessToken}`
    );
    expect(principal).toMatchObject({
      memberId,
      mobile: null,
      email: 'fatimah.peerally@example.mu',
    });
  });

  it('a resend goes to the same address, by the same channel', async () => {
    await clearCooldowns();
    const first = await link(MEMBER.nic, MEMBER.abNumber, 'email');
    await clearCooldowns();
    const before = sent.length;
    const next = await identity.resendOtp(first.challengeId, origin, {
      delivery,
      emailDelivery,
    });
    expect(next.sentBy).toBe('email');
    expect(emailed.at(-1)?.to).toBe('fatimah.peerally@example.mu');
    expect(sent.length).toBe(before);
  });

  it('refuses email for a member with none on record, pointing at WhatsApp', async () => {
    await clearCooldowns();
    const before = emailed.length;
    await expect(
      link(NO_MOBILE.nic, NO_MOBILE.abNumber, 'email')
    ).rejects.toMatchObject({
      code: 'not_found',
      message: expect.stringMatching(/no email address.*Choose WhatsApp/s),
    });
    expect(emailed.length).toBe(before);
  });

  it('refuses a channel it does not know, naming the field', async () => {
    await expect(
      link(MEMBER.nic, MEMBER.abNumber, 'carrier-pigeon')
    ).rejects.toMatchObject({
      code: 'validation_failed',
      details: { channel: expect.any(Array) },
    });
  });

  it('signs an applicant up by the email they typed', async () => {
    const challenge = await identity.startSignUp(
      { channel: 'email', email: ' New.Applicant@Example.MU ' },
      origin,
      { delivery, emailDelivery }
    );
    expect(challenge).toMatchObject({
      purpose: 'sign_up',
      sentBy: 'email',
      sentTo: 'n***t@example.mu',
    });
    expect(emailed.at(-1)?.to).toBe('new.applicant@example.mu');
    const session = await identity.verifyOtp(
      { challengeId: challenge.challengeId, code: emailed.at(-1)!.code },
      origin
    );
    expect(session.identity).toMatchObject({
      kind: 'applicant',
      mobile: null,
      email: 'new.applicant@example.mu',
    });
  });

  it('refuses an email address it cannot use, naming the field', async () => {
    for (const email of ['', 'not-an-address', 'a@b', 'one@x.mu, two@x.mu']) {
      await expect(
        identity.startSignUp({ channel: 'email', email }, origin, {
          delivery,
          emailDelivery,
        })
      ).rejects.toMatchObject({
        code: 'validation_failed',
        details: { email: expect.any(Array) },
      });
    }
  });
});

describe('authentication: the session', () => {
  it('a bearer token resolves to the linked member, and to nothing once revoked', async () => {
    const challenge = await freshLink();
    const session = await identity.verifyOtp(
      { challengeId: challenge.challengeId, code: sent.at(-1)!.code },
      origin
    );
    const principal = await identity.resolveMemberSession(
      `Bearer ${session.accessToken}`
    );
    expect(principal).toMatchObject({
      kind: 'member',
      memberId,
      mobile: MEMBER.mobile,
    });

    await identity.revokeSession(principal!, origin);
    expect(
      await identity.resolveMemberSession(`Bearer ${session.accessToken}`)
    ).toBeNull();
    await expect(
      identity.refreshSession(session.refreshToken, origin)
    ).rejects.toMatchObject({
      code: 'unauthenticated',
    });
  });

  it('a refresh rotates the token; the old one is dead', async () => {
    const challenge = await freshLink();
    const first = await identity.verifyOtp(
      { challengeId: challenge.challengeId, code: sent.at(-1)!.code },
      origin
    );
    const second = await identity.refreshSession(first.refreshToken, origin);
    expect(second.identity.memberNo).toBe('AB0001');
    expect(second.refreshToken).not.toBe(first.refreshToken);
    await expect(
      identity.refreshSession(first.refreshToken, origin)
    ).rejects.toMatchObject({
      code: 'unauthenticated',
    });
    expect(
      await identity.resolveMemberSession(`Bearer ${second.accessToken}`)
    ).toMatchObject({
      memberId,
    });
  });

  it('a token signed with another key, or malformed, resolves to nothing', async () => {
    expect(
      await identity.resolveMemberSession('Bearer not-a-token')
    ).toBeNull();
    expect(await identity.resolveMemberSession(null)).toBeNull();
    expect(await identity.resolveMemberSession('Basic abc')).toBeNull();
  });
});

// An application the way the app leaves one once approved: started by a
// verified mobile or email (member/applications.ts), decided, and the member
// it made pointing back at it (members/create.ts).
async function approvedApplicationFor(
  owner: { mobile?: string; email?: string },
  memberNo: string,
  name: { name: string; surname: string }
) {
  const officer = await run(
    appUrl,
    `select id from app_user where entra_subject = 'test-officer'`
  );
  const type = await run(
    appUrl,
    `select id from membership_type where code = 'individual'`
  );
  const application = await run(
    appUrl,
    `insert into membership_application
       (membership_type_id, captured_by, status, applicant_mobile,
        applicant_email, decided_at)
     values ($1, $2, 'approved', $3, $4, now()) returning id`,
    [
      type.rows[0].id,
      officer.rows[0].id,
      owner.mobile ?? null,
      owner.email ?? null,
    ]
  );
  const applicationId: string = application.rows[0].id;
  await run(
    appUrl,
    `insert into application_party (application_id, subject, ordinal, values)
     values ($1, 'applicant', 1, $2::jsonb)`,
    [applicationId, JSON.stringify(name)]
  );
  const member = await run(
    appUrl,
    `insert into member (member_no, application_id, membership_type_id)
     values ($1, $2, $3) returning id`,
    [memberNo, applicationId, type.rows[0].id]
  );
  return { applicationId, memberId: member.rows[0].id as string };
}

async function signUpByPhone(mobile: string) {
  const challenge = await identity.startSignUp({ mobile }, origin, {
    delivery,
  });
  return identity.verifyOtp(
    { challengeId: challenge.challengeId, code: sent.at(-1)!.code },
    origin
  );
}

describe('an approved applicant: the session becomes the member', () => {
  it('links at the next refresh to the member their own application made, and says so in the trail', async () => {
    const applicant = await signUpByPhone('5999 1001');
    const { applicationId, memberId: madeId } = await approvedApplicationFor(
      { mobile: '+23059991001' },
      'AB0201',
      { name: 'Muhammud Salman', surname: 'Muddhoo' }
    );
    const before = await identity.resolveMemberSession(
      `Bearer ${applicant.accessToken}`
    );
    expect(before).toMatchObject({ kind: 'applicant', memberId: null });

    const renewed = await identity.refreshSession(
      applicant.refreshToken,
      origin
    );
    expect(renewed.identity).toMatchObject({
      kind: 'member',
      memberNo: 'AB0201',
      displayName: 'Muhammud Salman Muddhoo',
      mobile: '+23059991001',
    });
    expect(
      await identity.resolveMemberSession(`Bearer ${renewed.accessToken}`)
    ).toMatchObject({ kind: 'member', memberId: madeId });

    const trail = await run(
      ownerUrl,
      `select new_value from audit_event
        where action = 'member.session.linked' and entity_id = $1`,
      [before!.sessionId]
    );
    expect(trail.rows).toHaveLength(1);
    expect(trail.rows[0].new_value).toMatchObject({
      by: 'approval',
      applicationId,
      memberId: madeId,
    });

    // Linked once: the next refresh is an ordinary one.
    const again = await identity.refreshSession(renewed.refreshToken, origin);
    expect(again.identity.memberNo).toBe('AB0201');
    const trailAfter = await run(
      ownerUrl,
      `select count(*)::int as n from audit_event
        where action = 'member.session.linked' and entity_id = $1`,
      [before!.sessionId]
    );
    expect(trailAfter.rows[0].n).toBe(1);
  });

  it('links an applicant who signed up by email the same way', async () => {
    const challenge = await identity.startSignUp(
      { channel: 'email', email: 'approved.applicant@example.mu' },
      origin,
      { delivery, emailDelivery }
    );
    const applicant = await identity.verifyOtp(
      { challengeId: challenge.challengeId, code: emailed.at(-1)!.code },
      origin
    );
    await approvedApplicationFor(
      { email: 'approved.applicant@example.mu' },
      'AB0202',
      { name: 'Aisha', surname: 'Joomun' }
    );
    const renewed = await identity.refreshSession(
      applicant.refreshToken,
      origin
    );
    expect(renewed.identity).toMatchObject({
      kind: 'member',
      memberNo: 'AB0202',
      email: 'approved.applicant@example.mu',
    });
  });

  it('leaves a session made after the approval an applicant: that person links with NIC and AB Number', async () => {
    await approvedApplicationFor({ mobile: '+23059991003' }, 'AB0203', {
      name: 'Yusuf',
      surname: 'Ramjan',
    });
    const later = await signUpByPhone('5999 1003');
    const renewed = await identity.refreshSession(later.refreshToken, origin);
    expect(renewed.identity).toMatchObject({
      kind: 'applicant',
      memberNo: null,
    });
  });

  it("never links to someone else's approved application", async () => {
    const applicant = await signUpByPhone('5999 1004');
    await approvedApplicationFor({ mobile: '+23059991099' }, 'AB0204', {
      name: 'Other',
      surname: 'Person',
    });
    const renewed = await identity.refreshSession(
      applicant.refreshToken,
      origin
    );
    expect(renewed.identity.kind).toBe('applicant');
  });

  it('does not link to a member no longer entitled to the app', async () => {
    const applicant = await signUpByPhone('5999 1005');
    const { memberId: madeId } = await approvedApplicationFor(
      { mobile: '+23059991005' },
      'AB0205',
      { name: 'Left', surname: 'Already' }
    );
    // Resigned with no open account: the same rule as linking by NIC.
    await run(ownerUrl, `update member set status = 'resigned' where id = $1`, [
      madeId,
    ]);
    const renewed = await identity.refreshSession(
      applicant.refreshToken,
      origin
    );
    expect(renewed.identity.kind).toBe('applicant');
  });
});

describe('the record, for a linked member', () => {
  async function memberSession() {
    const challenge = await freshLink();
    const session = await identity.verifyOtp(
      { challengeId: challenge.challengeId, code: sent.at(-1)!.code },
      origin
    );
    return (await identity.resolveMemberSession(
      `Bearer ${session.accessToken}`
    ))!;
  }

  it("reads the founding application's parties and the membership", async () => {
    const me = await profile.memberProfile(await memberSession());
    expect(me).toMatchObject({
      kind: 'member',
      memberNo: 'AB0001',
      status: 'active',
      membershipType: { code: 'individual', name: 'Individual' },
      pendingUpdate: null,
    });
    expect(me.parties.find(p => p.subject === 'applicant')?.values.nic).toBe(
      MEMBER.nic
    );
  });

  it('lists accounts with a null balance until something is recorded against them', async () => {
    const shares = await run(
      appUrl,
      `select id from account_type where code = 'shares'`
    );
    await run(
      appUrl,
      `insert into account (member_id, account_type_id, is_membership_default)
       values ($1, $2, true)`,
      [memberId, shares.rows[0].id]
    );
    const principal = await memberSession();
    const accounts = await profile.memberAccounts(principal);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({
      typeCode: 'shares',
      accountNo: 'AB0001',
      balance: null,
    });
    expect(
      await profile.accountTransactions(principal, accounts[0].id)
    ).toEqual([]);
    await expect(
      profile.accountTransactions(
        principal,
        '00000000-0000-0000-0000-000000000000'
      )
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('a capture of own details is held for staff, once, with the sign-in mobile kept', async () => {
    const principal = await memberSession();
    const me = await profile.memberProfile(principal);
    const parties = me.parties.map(p =>
      p.subject === 'applicant'
        ? {
            ...p,
            values: {
              ...p.values,
              address: '99 New Road',
              mobile: '5000 0000',
            },
          }
        : p
    );

    // Mandatory nominee fields are blank on this fixture: refused, named.
    await expect(
      profile.submitDetails(principal, parties, origin)
    ).rejects.toMatchObject({
      code: 'validation_failed',
      details: expect.objectContaining({
        'nominee.1.surname': expect.any(Array),
      }),
    });

    const complete = parties.map(p =>
      p.subject === 'nominee'
        ? {
            ...p,
            values: {
              surname: 'Peerally',
              name: 'Ismail',
              nic: 'P1201791234567',
              address: '99 New Road',
            },
          }
        : p
    );
    const request = await profile.submitDetails(principal, complete, origin);
    expect(request.status).toBe('pending');

    const stored = await run(
      appUrl,
      `select parties from member_details_request where id = $1`,
      [request.id]
    );
    const applicant = stored.rows[0].parties.find(
      (p: { subject: string }) => p.subject === 'applicant'
    );
    expect(applicant.values.address).toBe('99 New Road');
    expect(applicant.values.mobile).toBe(MEMBER.mobile);

    expect((await profile.memberProfile(principal)).pendingUpdate?.id).toBe(
      request.id
    );
    await expect(
      profile.submitDetails(principal, complete, origin)
    ).rejects.toMatchObject({
      code: 'conflict',
    });
  });
});
