import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { migrate } from '../../../scripts/migrate';
import { openEveryDrawer } from '../cash/drawers.testing';
import type { Principal } from '../access/principal';

// Two records for one person, combined (members/combine.ts), against real
// migrations: a minor member with no NIC on file, and the same child as a
// non-member holding a Hajj Savings account with the NIC and a nominee of
// its own.
const ADMIN_URL = 'postgresql://postgres@127.0.0.1:5433/postgres';
const MIGRATIONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'migrations'
);

const dbName = `combine_test_${Date.now()}`;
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

const configure = (sql: string) =>
  run(
    appUrl,
    `begin; set local albarakah.actor_description = 'combine.test'; ${sql}; commit;`
  );

let openPool: typeof import('../db/pool') | null = null;

async function closeOpenPool() {
  if (openPool) {
    await openPool.closePool();
    openPool = null;
  }
}

async function load() {
  await closeOpenPool();
  vi.resetModules();
  process.env.DATABASE_URL = appUrl;
  process.env.DATABASE_ALLOW_INSECURE = 'true';
  process.env.PUBLIC_APP_ENV = 'test';
  openPool = await import('../db/pool');
  return {
    combine: await import('./combine'),
    deposits: await import('../ledger/deposits'),
    history: await import('../ledger/history'),
    directory: await import('../documents/directory'),
    payouts: await import('../ledger/nominee-payouts'),
    loadMember: (await import('./create')).loadMember,
    loadCustomer: (await import('./create')).loadCustomer,
  };
}

const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
});

function principalFor(
  userId: string,
  email: string,
  permissions: string[]
): Principal {
  return {
    userId,
    entraSubject: `sub-${email}`,
    email,
    displayName: email,
    roles: ['account_officer'],
    roleNames: ['Account Officer'],
    permissions: new Set(permissions),
  };
}

let officer: Principal;
let corrector: Principal;
let types: Record<string, string>;
let memberTypeId: string;
let bankAccountId: string;

// A holder's application with an applicant and, if given, a nominee.
async function application(
  applicant: Record<string, string>,
  nominee: Record<string, string> | null
) {
  const app = await run(
    appUrl,
    `insert into membership_application (membership_type_id, captured_by, status)
     values ($1, $2, 'approved') returning id`,
    [memberTypeId, officer.userId]
  );
  const id = app.rows[0].id as string;
  await run(
    appUrl,
    `insert into application_party (application_id, subject, ordinal, values)
     values ($1, 'applicant', 1, $2)`,
    [id, JSON.stringify(applicant)]
  );
  if (nominee) {
    await run(
      appUrl,
      `insert into application_party (application_id, subject, ordinal, values)
       values ($1, 'nominee', 1, $2)`,
      [id, JSON.stringify(nominee)]
    );
  }
  return id;
}

// A non-member with a Hajj Savings account opened by their own application.
async function nonMember(
  applicant: Record<string, string>,
  accountNo: string,
  nominee: Record<string, string> | null = null
) {
  const appId = await application(applicant, nominee);
  const customer = await run(
    appUrl,
    `insert into customer (application_id) values ($1) returning id`,
    [appId]
  );
  const account = await run(
    appUrl,
    `insert into account
       (customer_id, account_type_id, account_no, status,
        opened_by_application_id, opened_via_migration)
     values ($1, $2, $3, 'active', $4, true) returning id`,
    [customer.rows[0].id, types.hsa, accountNo, appId]
  );
  return {
    id: customer.rows[0].id as string,
    hsa: account.rows[0].id as string,
  };
}

beforeAll(async () => {
  await run(ADMIN_URL, `create database ${dbName}`);
  await run(ownerUrl, 'revoke all on schema public from public');
  await run(ownerUrl, `grant connect on database ${dbName} to albarakah_app`);
  await migrate(ownerUrl, MIGRATIONS_DIR);

  const users = await run(
    appUrl,
    `insert into app_user (email, display_name)
     values ('officer@albarakah.mu', 'Officer'),
            ('corrector@albarakah.mu', 'Corrector')
     returning id, email`
  );
  const byEmail = new Map(users.rows.map(r => [r.email, r.id]));
  officer = principalFor(
    byEmail.get('officer@albarakah.mu'),
    'officer@albarakah.mu',
    [
      'transaction.capture',
      'transaction.post',
      'transaction.view',
      'member.edit_contact',
    ]
  );
  corrector = principalFor(
    byEmail.get('corrector@albarakah.mu'),
    'corrector@albarakah.mu',
    ['member.edit_all_details']
  );
  await openEveryDrawer(ownerUrl);
  await configure(
    `insert into account_type
       (code, name, category, number_prefix, sort_order, allows_withdrawal)
     values ('hsa', 'Hajj Savings', 'savings', 'HSA', 5, false)`
  );
  types = Object.fromEntries(
    (await run(appUrl, `select code, id from account_type`)).rows.map(r => [
      r.code,
      r.id,
    ])
  );
  await configure(
    `insert into bank_account (code, name, bank_name, account_number)
     values ('mcb', 'MCB current', 'MCB', '000123456789')`
  );
  bankAccountId = (
    await run(appUrl, `select id from bank_account where code = 'mcb'`)
  ).rows[0].id;
  memberTypeId = (
    await run(
      appUrl,
      `select id from membership_type where code = 'individual'`
    )
  ).rows[0].id;
}, 60_000);

afterAll(async () => {
  await closeOpenPool();
  await run(ADMIN_URL, `drop database if exists ${dbName} with (force)`);
});

describe('combining a non-member record into a member', () => {
  it('moves the accounts, fills the NIC, and reads the history, papers and nominee as the member’s', async () => {
    const lib = await load();
    // The member: no NIC on file.
    const memberApp = await application(
      { name: 'Aisha', surname: 'Test', address: 'Curepipe' },
      { name: 'Yusuf', surname: 'Test', nic: 'Y1234567890123' }
    );
    const m = await run(
      appUrl,
      `insert into member (application_id, membership_type_id, member_no)
       values ($1, $2, 'AB0001') returning id`,
      [memberApp, memberTypeId]
    );
    const memberId = m.rows[0].id as string;
    await run(
      appUrl,
      `insert into account
         (member_id, account_type_id, is_membership_default, status,
          opened_by_application_id)
       values ($1, $2, true, 'active', $3), ($1, $4, true, 'active', $3)`,
      [memberId, types.shares, memberApp, types.msa]
    );
    // The same child as a non-member: the NIC, and her HSA's own nominee.
    const child = await nonMember(
      {
        name: 'Aisha',
        surname: 'Test',
        nic: 'A1234567890123',
        address: 'Rose Hill',
      },
      'HSA0205',
      { name: 'Bilal', surname: 'Test', nic: 'B1234567890123' }
    );
    const deposit = await lib.deposits.recordDeposit(
      { accountId: child.hsa, amount: '2000', method: 'cash' },
      officer
    );

    // A paper on file for the non-member.
    const doc = await run(
      appUrl,
      `insert into document (document_type_id, subject, customer_id, state)
       select id, 'applicant', $1, 'under_review' from document_type
        where code = 'birth_certificate'
       returning id`,
      [child.id]
    );
    const paper = doc.rows[0].id as string;
    await run(
      appUrl,
      `insert into document_version
         (document_id, version_no, state, file_name, content_type, size_bytes,
          sharepoint_path, uploaded_by, committed_at)
       values ($1, 1, 'committed', 'birth.pdf', 'application/pdf', 1234,
               '/test/birth.pdf', $2, now())`,
      [paper, officer.userId]
    );

    // Suggested by her name.
    const candidates = await lib.combine.combineCandidates(memberId);
    expect(candidates.map(c => c.id)).toEqual([child.id]);
    expect(candidates[0].accounts).toEqual(['HSA0205 · Hajj Savings']);

    const preview = await lib.combine.combinePreview(memberId, child.id);
    expect(preview.problems).toEqual([]);
    expect(preview.accounts.map(a => a.label)).toEqual([
      'HSA0205 · Hajj Savings',
    ]);
    expect(preview.fill).toEqual([
      { key: 'nic', label: 'NIC', value: 'A1234567890123' },
    ]);
    expect(preview.differences).toEqual([
      {
        key: 'address',
        label: 'Address',
        member: 'Curepipe',
        nonMember: 'Rose Hill',
      },
    ]);

    // Only with member.edit_all_details.
    await expect(
      lib.combine.combineNonMember(memberId, child.id, officer)
    ).rejects.toThrowError(/permission/);

    await lib.combine.combineNonMember(memberId, child.id, corrector);

    const member = (await lib.loadMember(memberId))!;
    expect(member.accounts.map(a => a.accountNo)).toContain('HSA0205');
    const applicant = (
      await run(
        appUrl,
        `select values from application_party
          where application_id = $1 and subject = 'applicant'`,
        [memberApp]
      )
    ).rows[0].values;
    // The NIC filled; the member's own address kept.
    expect(applicant).toMatchObject({
      nic: 'A1234567890123',
      address: 'Curepipe',
    });
    const customer = (
      await run(
        appUrl,
        `select status, combined_into_member_id from customer where id = $1`,
        [child.id]
      )
    ).rows[0];
    expect(customer).toEqual({
      status: 'converted',
      combined_into_member_id: memberId,
    });

    // Her HSA's history shows on the member.
    const listed = await lib.history.listTransactions({ memberId });
    expect(listed.transactions.map(t => t.id)).toContain(deposit.id);

    // So do her papers.
    const papers = await lib.directory.documentsForHolder(memberId);
    expect(papers.map(d => d.documentId)).toContain(paper);

    // The HSA keeps the nominee it was opened with.
    const split = await lib.payouts.nomineePayouts(
      { memberId, customerId: null },
      '0'
    );
    expect(split.map(p => [p.claimant.name, p.amount])).toEqual([
      ['Yusuf Test', '0.00'],
      ['Bilal Test', '2000.00'],
    ]);

    // Once only.
    await expect(
      lib.combine.combineNonMember(memberId, child.id, corrector)
    ).rejects.toThrowError(/already a member’s/);
    expect(await lib.combine.combineCandidates(memberId)).toEqual([]);

    // A second HSA cannot join the one she now holds.
    const twin = await nonMember({ name: 'Aisha', surname: 'Test' }, 'HSA0300');
    expect(
      (await lib.combine.combinePreview(memberId, twin.id)).problems
    ).toEqual([
      'The member already holds HSA0205 · Hajj Savings. Close one of the two first.',
    ]);
    // Found by its account number, or by name.
    expect(
      (await lib.combine.combineCandidates(memberId, 'hsa0300')).map(c => c.id)
    ).toEqual([twin.id]);
    expect(
      (await lib.combine.combineCandidates(memberId, 'Aisha')).map(c => c.id)
    ).toEqual([twin.id]);
  });

  it('combines only the same name, with no other NIC', async () => {
    const lib = await load();
    const memberApp = await application(
      { name: 'Sara', surname: 'Test', nic: 'S1234567890123' },
      null
    );
    const m = await run(
      appUrl,
      `insert into member (application_id, membership_type_id, member_no)
       values ($1, $2, 'AB0003') returning id`,
      [memberApp, memberTypeId]
    );
    const memberId = m.rows[0].id as string;
    const otherName = await nonMember(
      { name: 'Sarah', surname: 'Test', nic: 'S1234567890123' },
      'HSA0501'
    );
    const otherNic = await nonMember(
      { name: 'Sara', surname: 'Test', nic: 'X9999999999999' },
      'HSA0502'
    );
    const same = await nonMember(
      { name: ' sara ', surname: 'TEST', nic: 's1234567890123' },
      'HSA0503'
    );

    // Neither is offered, even when searched for.
    expect(
      (await lib.combine.combineCandidates(memberId)).map(c => c.id)
    ).toEqual([same.id]);
    expect(await lib.combine.combineCandidates(memberId, 'HSA0502')).toEqual(
      []
    );
    expect(
      (await lib.combine.combinePreview(memberId, otherName.id)).problems
    ).toEqual(['The names do not match: Sarah Test is not Sara Test.']);
    expect(
      (await lib.combine.combinePreview(memberId, otherNic.id)).problems
    ).toEqual(['The NICs do not match: X9999999999999 is not S1234567890123.']);
    await expect(
      lib.combine.combineNonMember(memberId, otherNic.id, corrector)
    ).rejects.toThrowError(/NICs do not match/);
    // Case and spacing aside, it is the same person.
    expect(
      (await lib.combine.combinePreview(memberId, same.id)).problems
    ).toEqual([]);
  });

  it('waits for anything still on its way on the non-member', async () => {
    const lib = await load();
    const memberApp = await application(
      { name: 'Omar', surname: 'Test' },
      null
    );
    const m = await run(
      appUrl,
      `insert into member (application_id, membership_type_id, member_no)
       values ($1, $2, 'AB0002') returning id`,
      [memberApp, memberTypeId]
    );
    const other = await nonMember({ name: 'Omar', surname: 'Test' }, 'HSA0400');
    // A large deposit waits on its chain.
    const pending = await lib.deposits.recordDeposit(
      {
        accountId: other.hsa,
        amount: '150000',
        method: 'bank_transfer',
        methodReference: 'MCB 1',
        bankAccountId,
      },
      officer
    );
    expect(pending.status).not.toBe('posted');
    const problems = (await lib.combine.combinePreview(m.rows[0].id, other.id))
      .problems;
    expect(problems).toEqual([
      `${pending.reference} is still on its way. Finish it first.`,
    ]);
  });
});
