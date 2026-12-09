-- A non-member record combined into a member's (officer request, 9 December
-- 2026).
--
-- The legacy import made two records for one person where the registers
-- did not match them up: a minor member, say, and the same child as a
-- non-member holding a Hajj Savings account. Combining moves the
-- non-member's accounts to the member (members/combine.ts), as a
-- non-member's accounts move when they join (createMemberFromApplication),
-- and marks the non-member 'converted'. This column names the member it
-- went into, so the non-member's page can point there, and so what stays
-- filed against the non-member — its transactions, whose holder cannot
-- change once recorded, and its documents — is read as the member's.
alter table customer
    add column combined_into_member_id uuid references member(id);

create index customer_combined_into_member_idx
    on customer (combined_into_member_id)
    where combined_into_member_id is not null;

comment on column customer.combined_into_member_id is
    'The member this non-member record was combined into (members/'
    'combine.ts): its accounts moved there, and its transactions and '
    'documents are shown as the member''s. Null otherwise. Set together '
    'with status ''converted''.';
