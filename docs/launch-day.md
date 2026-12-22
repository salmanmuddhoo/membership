# Launch day of the member app

Thousands of members will install the app and ask for a sign-in code within
the same few hours, many in the same minute. This is what carries them, what
does not without some preparation outside this code, and what to watch.

## What was measured

`scripts/load-test-member-codes.ts` against a production build, 5,000
members in PostgreSQL 16, a stand-in for WhatsApp that keeps Meta's limit of
80 messages a second, `DATABASE_POOL_MAX=10`, one process. Every member asks
for a code, types it and loads Home, all starting at the same moment, their
phones sharing a few addresses as phones on mobile data do.

| At once | Before       | Now   | Last code sent after |
| ------- | ------------ | ----- | -------------------- |
| 300     | not measured | 300   | 5.5 s                |
| 1,000   | **0**        | 1,000 | 18 s                 |
| 1,000 ¹ | 106          | —     | —                    |
| 2,500   | not measured | 2,500 | 43 s                 |

¹ Every phone on an address of its own, which no launch day has.

What was in the way, and what was done:

- **Limits counted per address.** Twenty codes an hour and thirty requests a
  minute from one address. A mobile carrier puts thousands of phones behind a
  few addresses, so the first handful of members used up everyone's
  allowance. Addresses now have a flood limit only; what protects a member is
  counted per member (`docs/member-app.md`, "Codes: the controls").
- **Codes sent all at once.** WhatsApp refuses what comes above 80 a second,
  and a refusal was final. Codes now leave in a queue at 70 a second and are
  tried again when the provider only says "later" (`member/send-gate.ts`).

These numbers are from one machine, with 2 ms to the database. The App
Service plan and database tier in production are smaller or larger; the
rehearsal below says which.

## Before the day

Nothing in this repository can do these. The first is the one that will stop
a launch.

1. **WhatsApp's daily limit.** Meta limits how many different people a
   business may message first in 24 hours: **250** for a new business
   account, then 2,000, 10,000, 100,000 and unlimited. It is shared by every
   number of the account, and Meta's page makes no exception for sign-in
   codes. Past it, members get no code, whatever this application does. Read
   the current limit in WhatsApp Manager. To raise it, verify the business in
   Meta Business Settings; beyond 2,000 Meta raises it by itself, going by
   the quality of the messages and how much of the limit is used. That takes
   time, so start weeks before, and do not launch to more members in a day
   than the limit.
   ([Meta: messaging limits](https://developers.facebook.com/docs/whatsapp/messaging-limits))
2. **WhatsApp billing.** A payment method on the WhatsApp Business account,
   with room for one authentication message per member and some resends.
3. **Email is the narrow way.** Codes by email go from the Microsoft 365
   mailbox, which sends about **30 messages a minute** and 10,000 a day. A
   code lives five minutes, so past some 150 people choosing email in the
   same minutes the last codes arrive dead. WhatsApp is the app's first
   choice, which helps. If many members have no WhatsApp, send email through a
   bulk service instead (`NOTIFY_EMAIL_DELIVERY=http`, `docs/notifications.md`),
   such as Azure Communication Services.
   ([Microsoft: Exchange Online limits](https://learn.microsoft.com/en-us/office365/servicedescriptions/exchange-online-service-description/exchange-online-limits))
4. **Mobile numbers on record.** A code goes only to the number on the
   member's record. List members with none, or one that is not a valid
   mobile, and correct them first: each is a member who cannot get in and a
   call to the office.
5. **The servers.** For the day, an App Service plan with at least two cores
   (Premium v3 P1 or better) and Always On; a General Purpose database rather
   than Burstable, whose processor is throttled once its credits run out.
   `DATABASE_POOL_MAX=10`. With more than one instance, see below.
6. **In waves, if possible.** Announcing to a third of the members a day
   costs nothing, stays under WhatsApp's limit, and finds problems while they
   are small.

## Rehearsing

On a machine with PostgreSQL on port 5433 (as the tests use), a database
`launch_load` with the migrations applied, and the production build running
on port 4399 with `NOTIFY_WHATSAPP_BASE_URL=http://127.0.0.1:4398`:

```bash
pnpm tsx scripts/load-test-member-codes.ts --members 1000 --addresses 3
```

It makes up members, so it refuses any address that is not this machine.

## Settings that can be turned on the day

All are App Service settings; saving one restarts the application, no
release needed.

| Setting                           | Default | When to touch it                                                                                                    |
| --------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------- |
| `MEMBER_OTP_PER_SECOND`           | 70      | Running more than one instance: divide it by the number of instances. Meta raised the number's throughput: raise it |
| `MEMBER_ADDRESS_LIMIT_PER_HOUR`   | 1000    | Members report "Too many codes have been requested" on their first try: raise it                                    |
| `MEMBER_ADDRESS_LIMIT_PER_MINUTE` | 3000    | Members report "Too many attempts": raise it. The site is being flooded: lower it                                   |

## Watching it

In the application log (`docs/runbook.md`):

- `"kind":"member-otp-sent"`: a code went. `tookMs` is how long it waited;
  around 40000 means the queue is full and members are being told to try again
  in a minute.
- `[member-otp] not sent through whatsapp`: it did not, and Meta's own words
  follow. If codes are "sent" here and many members say nothing arrives, look
  at the messaging limit and the quality rating in WhatsApp Manager.
- `"kind":"rate-limit"` with a subject starting `member-public:` or
  `member-link-miss:ip:`: an address reached its limit.
- `"kind":"member-link-refused"`: a member's NIC and AB Number did not match,
  or they have no mobile on record. Many at once is a data problem.

WhatsApp accepting a message is not the phone receiving it. This application
does not hear about the second (Meta reports it to a webhook, which is not
built), so for a member who says nothing came, look at the number on their
record first, then have them choose email.
