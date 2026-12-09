// Two records for one person, combined into one (officer request, 9 December
// 2026).
//
// The legacy import made a member and a non-member for the same person
// where the registers did not match them up — a minor member, say, and the
// same child as a non-member holding a Hajj Savings account, the NIC on one
// record only. Combining folds the non-member into the member:
//
// - its accounts move to the member with their own numbers, as a
//   non-member's accounts move when they join (createMemberFromApplication);
// - a detail the member has blank — the NIC — is filled from the
//   non-member's; one the member has already is kept;
// - the non-member is marked 'converted' and names the member
//   (customer.combined_into_member_id, migration 0135). Its transactions
//   stay recorded against it — a transaction's holder cannot change — and
//   are read as the member's (ledger/history.ts), as are its documents
//   (documents/directory.ts).
//
// Correcting a record this far is the same trust as correcting any detail
// of it: member.edit_all_details.
import { recordAudit } from '../access/audit';
import type { Principal } from '../access/principal';
import { query, withTransaction } from '../db/pool';
import { mayEditAllDetails } from './contact';
import { partyDetailLabel } from './labels';

export class CombineError extends Error {
  constructor(
    message: string,
    readonly reason: 'not_found' | 'forbidden' | 'conflict' = 'conflict'
  ) {
    super(message);
    this.name = 'CombineError';
  }
}

export interface NonMemberCandidate {
  id: string;
  name: string;
  // The legacy code, or the application reference.
  code: string;
  nic: string;
  accounts: string[];
}

export interface DetailToFill {
  key: string;
  label: string;
  value: string;
}

export interface DetailDifference {
  key: string;
  label: string;
  member: string;
  nonMember: string;
}

export interface CombinePreview {
  candidate: NonMemberCandidate;
  // Every account of the non-member's, closed ones too: their history moves.
  accounts: { id: string; label: string; status: string }[];
  fill: DetailToFill[];
  differences: DetailDifference[];
  // What stops it, one line each; empty when it may go ahead.
  problems: string[];
}

const NAME = `trim(coalesce(p.values->>'name', '') || ' ' || coalesce(p.values->>'surname', ''))`;

const CANDIDATE_SQL = `
  select c.id, ${NAME} as name,
         coalesce(c.legacy_code, a.reference, '') as code,
         coalesce(p.values->>'nic', '') as nic,
         coalesce((
           select array_agg(coalesce(acc.account_no, '') || ' · ' || t.name
                            order by t.sort_order)
             from account acc
             join account_type t on t.id = acc.account_type_id
            where acc.customer_id = c.id and acc.status <> 'closed'
         ), '{}') as accounts
    from customer c
    join membership_application a on a.id = c.application_id
    left join application_party p
      on p.application_id = c.application_id
     and p.subject = 'applicant' and p.ordinal = 1`;

interface CandidateRow {
  id: string;
  name: string;
  code: string;
  nic: string;
  accounts: string[];
}

const toCandidate = (r: CandidateRow): NonMemberCandidate => ({
  id: r.id,
  name: r.name,
  code: r.code,
  nic: r.nic,
  accounts: r.accounts,
});

interface MemberFacts {
  id: string;
  memberNo: string;
  status: string;
  applicationId: string | null;
  applicant: Record<string, string>;
}

async function memberFacts(memberId: string): Promise<MemberFacts> {
  const result = await query<{
    id: string;
    member_no: string;
    status: string;
    application_id: string | null;
    applicant: Record<string, string> | null;
  }>(
    `select m.id, m.member_no, m.status, m.application_id,
            p.values as applicant
       from member m
       left join application_party p
         on p.application_id = m.application_id
        and p.subject = 'applicant' and p.ordinal = 1
      where m.id = $1`,
    [memberId]
  );
  const row = result.rows[0];
  if (!row)
    throw new CombineError('That member no longer exists.', 'not_found');
  return {
    id: row.id,
    memberNo: row.member_no,
    status: row.status,
    applicationId: row.application_id,
    applicant: row.applicant ?? {},
  };
}

// Officer direction: only records that are plainly the same person combine
// — the same name and surname, and the same NIC where both records have
// one. A member with no NIC on file (the minor the request was about) takes
// the non-member's.
const fullName = (values: Record<string, string>) =>
  [values.name, values.surname]
    .map(part => (part ?? '').trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .toLowerCase();
const nicOf = (values: Record<string, string>) =>
  (values.nic ?? '').replace(/\s+/g, '').toUpperCase();

const SAME_PERSON_SQL = `
  lower(regexp_replace(${NAME}, '\\s+', ' ', 'g')) = $1
  and ($2 = ''
       or coalesce(p.values->>'nic', '') = ''
       or upper(regexp_replace(p.values->>'nic', '\\s+', '', 'g')) = $2)`;

/**
 * The non-members this member could be combined with: those with the same
 * name and a NIC that does not differ, narrowed by a search on name, NIC,
 * code or account number when one is given.
 */
export async function combineCandidates(
  memberId: string,
  search = ''
): Promise<NonMemberCandidate[]> {
  const member = await memberFacts(memberId);
  const name = fullName(member.applicant);
  if (!name) return [];
  const q = search.trim();
  const result = await query<CandidateRow>(
    `${CANDIDATE_SQL}
      where c.status = 'active'
        and ${SAME_PERSON_SQL}
        and ($3 = ''
             or ${NAME} ilike '%' || $3 || '%'
             or coalesce(p.values->>'nic', '') ilike $3
             or coalesce(c.legacy_code, '') ilike $3
             or a.reference ilike $3
             or exists (
               select 1 from account acc
                where acc.customer_id = c.id and acc.account_no ilike $3))
      order by name
      limit 20`,
    [name, nicOf(member.applicant), q]
  );
  return result.rows.map(toCandidate);
}

/** What combining would do, and anything that stops it. */
export async function combinePreview(
  memberId: string,
  customerId: string
): Promise<CombinePreview> {
  const member = await memberFacts(memberId);
  const found = await query<
    CandidateRow & {
      status: string;
      applicant: Record<string, string> | null;
    }
  >(
    `${CANDIDATE_SQL.replace(
      'select c.id,',
      'select c.status, p.values as applicant, c.id,'
    )}
      where c.id = $1`,
    [customerId]
  );
  const row = found.rows[0];
  if (!row) {
    throw new CombineError('That non-member no longer exists.', 'not_found');
  }
  const accounts = await query<{
    id: string;
    label: string;
    status: string;
    account_type_id: string;
    type_name: string;
  }>(
    `select a.id, coalesce(a.account_no, '') || ' · ' || t.name as label,
            a.status, a.account_type_id, t.name as type_name
       from account a
       join account_type t on t.id = a.account_type_id
      where a.customer_id = $1
      order by t.sort_order, a.opened_at`,
    [customerId]
  );

  const problems: string[] = [];
  const theirs = row.applicant ?? {};
  if (
    !fullName(member.applicant) ||
    fullName(member.applicant) !== fullName(theirs)
  ) {
    problems.push(
      `The names do not match: ${row.name || '(unnamed)'} is not ${
        [member.applicant.name, member.applicant.surname]
          .filter(Boolean)
          .join(' ') || 'the member'
      }.`
    );
  }
  if (
    nicOf(member.applicant) &&
    nicOf(theirs) &&
    nicOf(member.applicant) !== nicOf(theirs)
  ) {
    problems.push(
      `The NICs do not match: ${theirs.nic} is not ${member.applicant.nic}.`
    );
  }
  if (['resigned', 'demised'].includes(member.status)) {
    problems.push(`The member is ${member.status}.`);
  }
  if (row.status !== 'active') {
    problems.push(
      row.status === 'converted'
        ? 'This non-member record is already a member’s.'
        : `This non-member record is ${row.status}.`
    );
  }
  // One open account of a type per holder: the member's HSA and the
  // non-member's cannot both stand.
  const clashes = await query<{ label: string }>(
    `select coalesce(ma.account_no, m.member_no, '') || ' · ' || t.name as label
       from account ca
       join account ma
         on ma.account_type_id = ca.account_type_id
        and ma.member_id = $2 and ma.status <> 'closed'
       join account_type t on t.id = ca.account_type_id
       join member m on m.id = ma.member_id
      where ca.customer_id = $1 and ca.status <> 'closed'`,
    [customerId, memberId]
  );
  for (const clash of clashes.rows) {
    problems.push(
      `The member already holds ${clash.label}. Close one of the two first.`
    );
  }
  // Anything still on its way stays the non-member's to finish.
  const inFlight = await query<{ label: string }>(
    `select t.reference as label from transaction t
      where t.customer_id = $1
        and t.status in ('draft', 'submitted', 'under_review', 'approved',
                         'returned')
     union all
     select a.reference from membership_application a
      where (a.existing_customer_id = $1 or a.source_customer_id = $1)
        and a.status not in ('approved', 'rejected')
     union all
     select 'A guardian change' from guardian_change g
      where g.customer_id = $1 and g.status = 'submitted'`,
    [customerId]
  );
  for (const item of inFlight.rows) {
    problems.push(`${item.label} is still on its way. Finish it first.`);
  }
  if (!member.applicationId) {
    problems.push('The member has no details on file to combine with.');
  }

  const fill: DetailToFill[] = [];
  const differences: DetailDifference[] = [];
  for (const [key, raw] of Object.entries(theirs)) {
    const value = (raw ?? '').trim();
    if (value === '') continue;
    const mine = (member.applicant[key] ?? '').trim();
    const label = partyDetailLabel(
      key,
      key.charAt(0).toUpperCase() + key.slice(1).replace(/_/g, ' ')
    );
    if (mine === '') {
      fill.push({ key, label, value });
    } else if (mine.toLowerCase() !== value.toLowerCase()) {
      differences.push({ key, label, member: mine, nonMember: value });
    }
  }

  return {
    candidate: toCandidate(row),
    accounts: accounts.rows.map(a => ({
      id: a.id,
      label: a.label,
      status: a.status,
    })),
    fill,
    differences,
    problems,
  };
}

/**
 * Combine the non-member into the member. Checked again inside the
 * transaction's own reads: whatever the preview showed, it is what holds
 * now that goes.
 */
export async function combineNonMember(
  memberId: string,
  customerId: string,
  principal: Principal
): Promise<CombinePreview> {
  if (!mayEditAllDetails(principal)) {
    throw new CombineError(
      'You do not have permission to combine records.',
      'forbidden'
    );
  }
  const preview = await combinePreview(memberId, customerId);
  if (preview.problems.length > 0) {
    throw new CombineError(preview.problems.join(' '));
  }
  const member = await memberFacts(memberId);

  await withTransaction(async client => {
    // Held while it moves: a second combine of the same record waits, then
    // finds it converted.
    const locked = await client.query<{ status: string }>(
      `select status from customer where id = $1 for update`,
      [customerId]
    );
    if (locked.rows[0]?.status !== 'active') {
      throw new CombineError('This non-member record is already a member’s.');
    }

    for (const account of preview.accounts) {
      // Number and opening application kept: the account is carried over,
      // not opened again (see createMemberFromApplication).
      await client.query(
        `update account
            set member_id = $2, customer_id = null,
                is_membership_default = false
          where id = $1`,
        [account.id, memberId]
      );
      await recordAudit(
        {
          actorUserId: principal.userId,
          actorDescription: principal.email,
          action: 'account.transferred',
          entityType: 'account',
          entityId: account.id,
          newValue: {
            memberNo: member.memberNo,
            account: account.label,
            transferredBecause: 'records combined',
          },
        },
        client
      );
    }

    if (preview.fill.length > 0) {
      await client.query(
        `update application_party
            set values = values || $2::jsonb
          where application_id = $1 and subject = 'applicant'
            and ordinal = 1`,
        [
          member.applicationId,
          JSON.stringify(
            Object.fromEntries(preview.fill.map(f => [f.key, f.value]))
          ),
        ]
      );
    }

    await client.query(
      `update customer
          set status = 'converted', combined_into_member_id = $2,
              updated_at = now()
        where id = $1`,
      [customerId, memberId]
    );
    await recordAudit(
      {
        actorUserId: principal.userId,
        actorDescription: principal.email,
        action: 'customer.combined',
        entityType: 'customer',
        entityId: customerId,
        previousValue: { status: 'active' },
        newValue: {
          status: 'converted',
          combinedIntoMemberNo: member.memberNo,
        },
      },
      client
    );
    await recordAudit(
      {
        actorUserId: principal.userId,
        actorDescription: principal.email,
        action: 'member.combined',
        entityType: 'member',
        entityId: memberId,
        previousValue: Object.fromEntries(preview.fill.map(f => [f.key, ''])),
        newValue: {
          ...Object.fromEntries(preview.fill.map(f => [f.key, f.value])),
          combinedWith: preview.candidate.code || preview.candidate.name,
          accounts: preview.accounts.map(a => a.label).join(', '),
        },
      },
      client
    );
  });
  return preview;
}
