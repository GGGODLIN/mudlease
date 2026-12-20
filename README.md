# MudLease

Mud cleanup dispatch where every claim is a lease that expires. If a volunteer team does not report a house done in time, the house goes back to the queue by itself, and its address and phone vanish from that team's screen until the next team claims it.

**Live drill:** [mudlease.amplify.app](https://mudlease.amplify.app)

## The problem

After a typhoon flood in Taiwan, mud cleanup requests pile up in volunteer group chats and shared spreadsheets. A volunteer team marks a house "assigned", then pulls out or moves to another street. Nobody takes the claim back, every other team skips the house, and the household keeps waiting. The same spreadsheet also shows every household's address and phone to anyone who has the link.

MudLease is built for two people:

- **The volunteer team leader**, who needs to know which house is theirs right now and how long they have.
- **The village officer (里幹事)**, who needs to see who holds each house, and which houses keep slipping so they can hand them to the district office.

MudLease is a drill. Everything runs on fictional data, it has not been used in a real disaster, and we have no record yet of a real cleanup delayed by a claim nobody released.

## See it in 2 minutes

1. Open the live drill and press **Start drill**. No sign-in: the server creates three temporary accounts (officer, Team A, Team B) and loads a fictional script with two houses.
2. In Team A's panel, press **Claim next house**. Team A sees one house's address and phone, and a 30-second lease countdown.
3. In Team B's panel, press **Claim next house**, type a one-line report and press **Mark done**.
4. Leave Team A alone until its countdown reaches zero. The address and phone leave Team A's panel, and the database stops letting Team A read them.
5. Press **Claim next house** in Team B's panel again. Team B gets the house Team A lost, with its address and phone.

A guide bar above the panels walks through these steps. The officer panel's **Refresh board** shows each house as Unassigned, Leased, Done, Referred to district office or Needs review, and lists conflicting reports about the same house side by side until the officer adopts one.

Every screen carries two labels:

- **DRILL | Fictional data**: all households, addresses and phone numbers are made up.
- **LIVE: real SQS and database permissions**: the lease really is an Amazon SQS visibility timeout, and address reads really go through Postgres row level security. The live site has no in-memory stand-in. When an AWS call fails, the panel shows the error code and request ID instead of pretending it worked.

The interface is in English by default; the 中文 button switches it to Traditional Chinese without reloading or resetting the drill.

## How it works

```mermaid
flowchart LR
  P["Browser: officer, Team A and Team B panels"] -- "reads with its own JWT" --> DB[("Amplify Gen 3 Postgres with row level security")]
  P -- "POST /api/drills/:action (with its JWT, except Start drill)" --> S["Next.js server route on Amplify Gen 3"]
  S -- "writes as admin: Start drill and sweep need no JWT; every other action first checks JWT, drill and role" --> DB
  S -- "receive, delete, change visibility, purge" --> Q["Amazon SQS pool: 20 work queues, each with its own dead-letter queue"]
  G["GitHub Actions"] -- "sweep (no sign-in) and daily probe" --> S
```

- **One Amplify Gen 3 app.** Next.js 16.5.1, built by `@aws-amplifygen3/adapter-nextjs` ([amplify.jsonc](/amplify.jsonc)). The home page is static; nothing reaches the backend until **Start drill**.
- **Lease = SQS visibility timeout.** Claiming a house is a `ReceiveMessage` with a 30-second visibility timeout, recorded in Postgres with the team, the receipt handle and the expiry time. If the house is not done in time, SQS makes the message visible again on its own: no scheduled job or server-side timer ends a lease (the countdown on screen only displays the expiry time the server returned). An exclusion constraint on each lease's time range keeps at most one valid lease per house.
- **3 missed leases = district office.** Each work queue redrives to its own dead-letter queue with `maxReceiveCount` 3, so the fourth receive moves the message there. Postgres stays the source of truth: when the officer refreshes, the server reads the dead-letter queue and shows "Referred to district office" if the database counts 3 missed leases, or "Needs review" if it counts fewer (for example after a failed database write), with a **Return to queue** button.
- **Address = row level security.** Addresses and phones live in their own table. Its policy lets two kinds of account read a row: the officer of the same drill, and the team holding an unexpired, unfinished lease on that house. Every table's migration grants it, turns on row level security and adds one policy per operation using `(select auth.uid())` ([migrations/](/migrations)).
- **Trust boundary.** Panels read the board and addresses with their own JWT, so the database decides what they see. Every change goes through [the drill route](/src/app/api/drills/[action]/route.ts). **Start drill** and the cleanup sweep need no sign-in; for every other action (claim and mark done for teams; refresh board, return, adopt and end for the officer) the server checks the JWT, the drill and the role, plus any precondition of that action (for example, Mark done needs the team's own unexpired lease), then writes with the admin role ([src/server/drill-http.ts](/src/server/drill-http.ts)). Browser roles have no insert, update or delete grant on any MudLease table.
- **Queue pool.** [scripts/provision-queue-pool.sh](/scripts/provision-queue-pool.sh) creates 20 queue pairs once per environment. A drill borrows one pair and purges and returns it when it ends; the app never creates or deletes queues. Messages carry only the drill ID and house ID, never an address.
- **Drill lifetime.** A drill ends 30 minutes after it starts. Row level security hides all of its rows at that moment. The cleanup endpoint `POST /api/drills/sweep` (no sign-in, clears only expired drills) deletes the temporary accounts and rows and returns the queues. Every **Start drill** also clears one expired drill first, and a scheduled job calls the sweep ([Monitoring](#monitoring)).
- **Logs.** Each server action writes one JSON line to the Amplify runtime log (drill ID, house ID, request ID, step, result, error code), never an address or phone. Every API response carries its request ID.

Built with the AWS Agent Toolkit's AWS Amplify skill, enabled for this project in [.claude/settings.json](/.claude/settings.json).

### Repository layout

| Path | What it holds |
|---|---|
| [src/core/](/src/core) | Lease coordinator, its ports, and the unit tests |
| [src/server/](/src/server) | Server side: HTTP handler, SQS pool, Amplify backend calls |
| [src/app/](/src/app), [src/components/](/src/components), [src/client/](/src/client) | Next.js pages, the three panels, and the English and Chinese text |
| [migrations/](/migrations) | Postgres schema, grants and row level security policies |
| [e2e/](/e2e) | Playwright end-to-end tests against a deployed site |
| [scripts/](/scripts) | Queue pool provisioning, scheduled checks, preview maintenance checks |
| [.github/workflows/](/.github/workflows) | Scheduled sweep and daily probe |

## Run the tests

You need Node.js 22.12 or later and npm. The unit tests need no AWS account, no network after install, and no environment file.

```bash
npm ci
npm test
```

`npm test` runs every Vitest file. To run one layer at a time:

```bash
npx vitest run lease-coordinator drill-http drill-backend
npx vitest run schema-rls drill-lifecycle
```

- **Lease coordinator and server routes** (first line): the coordinator's public functions and the HTTP handler run against a simulated SQS (visibility timeout, receive counts, duplicate delivery, redrive) and a controllable clock. A fast-check property test runs random event sequences (claims, completions, clock jumps, duplicate deliveries, failed writes, refreshes) and checks that a house never has two valid leases, is always in exactly one state, is never handed out again once done, and goes to the district office exactly when it has 3 missed leases.
- **Database** (second line): the real migrations run on PGlite, a Postgres engine compiled to WebAssembly. Queries as each kind of account check who can read an address: same-drill officer, lease holder, a team whose lease expired or is done, another drill's accounts, and anonymous. Other tests cover drill slot reservation and cleanup.
- `scripts/scheduled-checks.test.ts` covers the scheduled-check script against a fake site.

### End to end on a deployed site

```bash
npx playwright install --with-deps chromium
MUDLEASE_E2E_URL=https://your-deployment.amplify.app npx playwright test
```

These tests drive the real site: each one starts a live drill on the deployment's queue pool, one test at a time, and ends it. The full run takes about 6 minutes. The JSON report is written to `test-results/e2e.json`.

## Deploy to your own AWS account

You need the latest AWS CLI v2 (it includes `aws amplifygen3`), credentials for your account (`aws login`), `jq`, and Node.js 22.12 or later. The steps below use the app name `mudlease` from [amplify.jsonc](/amplify.jsonc) and the `preview` environment. The queues must be in the same region as the app. Replace `<region>` and `<account>` in the policies with yours.

1. Check the credentials:

   ```bash
   aws amplifygen3 app list
   ```

2. Create the queue pool, 20 work queues and 20 dead-letter queues named `mudlease-preview-pool-01` to `-20` (safe to re-run):

   ```bash
   scripts/provision-queue-pool.sh preview 20
   ```

3. Create a least-privilege role for the environment. SQS has no typed Amplify integration, so the app reaches it through a `custom` integration, which needs `full` role permissions mode. With this role in place, `full` mode exposes only the statements below. Save the trust policy as `trust.json`:

   ```json
   {"Version": "2012-10-17", "Statement": [{
     "Effect": "Allow",
     "Principal": {"Service": "amplifygen3.amazonaws.com"},
     "Action": "sts:AssumeRole",
     "Condition": {"StringEquals": {
       "aws:SourceAccount": "<account>",
       "aws:SourceArn": "arn:aws:amplifygen3:<region>:<account>:app/mudlease/environment/preview"
     }}
   }]}
   ```

   Save the permissions as `perms.json`: build and runtime logs, cache revalidation, the backend connection, and the queue pool.

   ```json
   {"Version": "2012-10-17", "Statement": [
     {"Sid": "PushLogs", "Effect": "Allow",
      "Action": ["logs:CreateLogStream", "logs:PutLogEvents"],
      "Resource": [
        "arn:aws:logs:<region>:<account>:log-group:/aws/amplifygen3/mudlease/build:log-stream:*",
        "arn:aws:logs:<region>:<account>:log-group:/aws/amplifygen3/mudlease/preview/runtime-logs.local:log-stream:*"]},
     {"Sid": "CreateLogGroups", "Effect": "Allow", "Action": "logs:CreateLogGroup",
      "Resource": [
        "arn:aws:logs:<region>:<account>:log-group:/aws/amplifygen3/mudlease/build:*",
        "arn:aws:logs:<region>:<account>:log-group:/aws/amplifygen3/mudlease/preview/runtime-logs.local:*"]},
     {"Sid": "CacheInvalidation", "Effect": "Allow",
      "Action": ["amplifygen3:StartCacheRevalidation", "amplifygen3:ResetCache"],
      "Resource": "arn:aws:amplifygen3:<region>:<account>:app/mudlease/environment/preview/deployment/*"},
     {"Sid": "BackendConnect", "Effect": "Allow", "Action": "amplifygen3:Connect",
      "Resource": "arn:aws:amplifygen3:<region>:<account>:app/mudlease/environment/preview/branch/*",
      "Condition": {"StringEquals": {"aws:ResourceAccount": "<account>"}}},
     {"Sid": "BackendDatabaseToken", "Effect": "Allow", "Action": "signin:CreateOAuth2Token",
      "Resource": "arn:aws:signin:<region>:<account>:service-principal/amplifygen3.amazonaws.com"},
     {"Sid": "QueuePool", "Effect": "Allow",
      "Action": ["sqs:SendMessage", "sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility",
                 "sqs:GetQueueAttributes", "sqs:GetQueueUrl", "sqs:PurgeQueue"],
      "Resource": "arn:aws:sqs:<region>:<account>:mudlease-preview-pool-*"}
   ]}
   ```

   ```bash
   aws iam create-role --role-name mudlease-preview-amplify --assume-role-policy-document file://trust.json
   aws iam put-role-policy --role-name mudlease-preview-amplify --policy-name baseline --policy-document file://perms.json
   ```

4. Create the app in `full` mode and give the environment your role:

   ```bash
   aws amplifygen3 create --role-permissions-mode full
   aws amplifygen3 env edit --role-arn arn:aws:iam::<account>:role/mudlease-preview-amplify --env preview
   ```

   `create` reads `amplify.jsonc`, creates the backend (Postgres and sign-in with sign-up turned off), and also makes default roles with `PowerUserAccess`. Those sit unused once each environment uses your role.

5. Tell the app where its queue pool is:

   ```bash
   aws amplifygen3 integration connect custom --name mudlease-preview-queue-pool \
     --integ-env-var MUDLEASE_QUEUE_POOL_PREFIX=mudlease-preview-pool- \
     --integ-env-var MUDLEASE_QUEUE_POOL_SIZE=20 -e preview
   ```

6. Deploy. The build runs on Amplify, applies [migrations/](/migrations), and prints the site URL on its `Visit:` line:

   ```bash
   aws amplifygen3 deploy
   ```

For production, `create` has already made the environment. Repeat steps 2, 3 and 5 and the `env edit` line of step 4 with `production` in place of `preview` (queue prefix `mudlease-production-pool-`, role `mudlease-production-amplify`, `--env production` and `-e production`), then run `aws amplifygen3 deploy -e production`. The free Basic plan allows 2 environments per app.

## Monitoring

[.github/workflows/scheduled-checks.yml](/.github/workflows/scheduled-checks.yml) runs [scripts/scheduled-checks.mjs](/scripts/scheduled-checks.mjs) against the URL in its `MUDLEASE_URL` setting:

- **Sweep, every hour:** calls `POST /api/drills/sweep` and fails if an expired drill could not be cleared. Expired drills never block new ones (each **Start drill** clears one first), so the sweep only removes leftover temporary accounts and rows; hourly keeps it from spending the free plan's backend compute.
- **Probe, once a day:** starts a drill, signs in as its officer, reads the board (every house's address must be readable through row level security), and ends the drill. It reads the backend address and publishable key from the scripts the site serves, the same values a judge's browser gets.

A failed step exits non-zero, the job fails, and GitHub notifies the account that last changed the workflow's cron lines. `MUDLEASE_URL` points at this project's live drill; a copy of the repository should change it to its own deployment (an empty value makes both jobs fail and say so). **Actions → Scheduled checks → Run workflow** runs either check on demand; its `target_url` field overrides the URL for that run, so a wrong URL there tests the alert. To run the checks by hand:

```bash
node scripts/scheduled-checks.mjs sweep https://your-deployment.amplify.app
node scripts/scheduled-checks.mjs probe https://your-deployment.amplify.app   # after npm ci
```

## Cost

The app is meant to run inside free allowances. Allowances, from the providers' own pages:

| Service | Free allowance | Source |
|---|---|---|
| AWS Amplify Gen 3, Basic plan | USD $0 a month: 5 vCPU-hours of compute, 400 GB-hours of memory, 1 million CDN requests, 100 GB of data transfer, 100 BCU-hours of backend compute per backend, up to 1 GB-month of database storage per branch; 2 environments per app | [Amplify pricing and spend limits](https://docs.aws.amazon.com/amplify/latest/userguide/pricing.html) |
| Amazon SQS | 1 million requests a month | [Amazon SQS pricing](https://aws.amazon.com/sqs/pricing/) |
| Amazon CloudWatch Logs (runtime logs, billed outside the Amplify plan) | 5 GB of log data a month | [Amplify pricing and spend limits](https://docs.aws.amazon.com/amplify/latest/userguide/pricing.html) |
| GitHub Actions | Standard runners are free in public repositories | [GitHub Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions) |

What we have measured and what we estimate:

- **Measured:** building and testing on the preview environment, launching production and recording the demo used 3.28 BCU-hours of backend compute in December 2026, both environments together, read at 2026-12-20 03:43 UTC with `aws amplifygen3 app get` (the figure lags use by about an hour).
- **Estimate:** one drill makes a few dozen SQS requests (receives, deletes, visibility changes and two purges), so 1 million requests covers well over ten thousand drills a month.
- **Estimate:** the backend goes idle after 5 minutes without requests, and idle time is not metered. The hourly sweep wakes it up to 24 times a day, which could keep it metered for up to about 2 hours a day even with no visitors. Watch `BCU-hours this month` in `aws amplifygen3 app get --app mudlease`.
- **Estimate:** the bill stays at USD $0 while usage stays within the allowances above. The account's actual AWS bill has not been checked yet.

## Known limitations

- **20 drills at once.** The pool has 20 queue pairs. When all are in use, **Start drill** answers "All drill slots are taken. Please try again shortly." Someone could fill the pool on purpose with a script; each drill frees its slot after 30 minutes, and the daily probe notices a full pool.
- **Fixed timing.** Leases last 30 seconds and drills 30 minutes, so a judge sees a hand-over quickly. A real deployment would use longer leases and a way to renew them.
- **Some failures are simulated in the browser tests.** A failed SQS call, a "Needs review" house, a hidden tab and an expired panel session cannot be triggered on demand on a live site, so the Playwright tests intercept those responses or browser events. Real SQS and database failures were exercised separately on the preview environment through a preview-only fault switch (`MUDLEASE_PREVIEW_FAULT`).
- **The database tests use a stand-in for `auth.uid()`.** PGlite runs the real migrations, but the sign-in identity function is a stand-in that reads the JWT subject. On the preview environment, real JWTs confirmed the key cases: the lease holder reads the address, a team whose lease expired does not, and another drill's accounts do not.
- **GitHub's scheduler.** Scheduled runs can be delayed when GitHub is busy, and GitHub disables schedules in a public repository after 60 days without activity ([GitHub docs](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)).
- **Free plan pauses.** On the Basic plan, Amplify pauses a backend after 7 days without use, or once it uses up the month's BCU-hours; a paused backend serves no requests until `aws amplifygen3 backend resume`. The daily probe uses the backend every day and fails if it is paused.

## License

[MIT](/LICENSE)
