# PR report

For each developer on the `shrimp-devs` and `otter-devs` teams: PRs opened in any `safeinsights` repo over
the last three months (13 weeks), divided by their workdays in that time. Those below 1 come first, lowest
first, marked ⚪; those at 1 or more follow, marked ✅.

Workdays are Monday to Friday minus every other Friday (2026-11-06, 2026-11-20, ...) and the holidays and
PTO on the [PR-report-days-off](https://github.com/safeinsights/experiments/wiki/PR-report-days-off) wiki
page, counted from a developer's start date when that page has one. A deployed copy replaces the
[PR-report](https://github.com/safeinsights/experiments/wiki/PR-report) wiki page daily at 07:00 Central.
The teams, excluded logins, target and Friday cycle are constants in [pr-report.ts](pr-report.ts). To
change one, edit the constant and deploy again.

The report never shows PRs or workdays. A developer's line shows the start date and the PTO days that
were counted for them, so they can check that their entries were applied.

## Holidays, start dates and PTO

Bullets hold `YYYY-MM-DD` dates or `START..END` ranges; start-date and PTO bullets start with the GitHub
login; anything else on a line is a comment. A start date is the first workday that counts for someone who
joined partway through the last three months. The wiki is public, like this repo.

```markdown
## Holidays

- 2026-11-26..2026-11-27 Thanksgiving

## Start dates

- philschatz 2026-10-19

## PTO

- philschatz 2026-12-21..2026-12-24, 2026-12-28
```

An entry that cannot be used is listed at the end of the report under "Problems on the days-off page": a
date that does not exist, a range that ends before it starts, a start-date or PTO bullet without a login or
a date, a dated bullet under any other heading, and a login that is not a `safeinsights` member.

## Run it locally

```sh
pnpm pr-report             # print the report
pnpm pr-report --publish   # also replace the wiki page
pnpm pr-report:test
```

It uses `GITHUB_TOKEN`, or `gh auth token` when that is unset. The token needs `repo` and `read:org`.

## Deploy

[stack.ts](stack.ts) deploys a Lambda, a daily schedule and a Secrets Manager secret,
`pr-report/github-token`, that holds the only credential.

```sh
AWS_PROFILE=<profile> pnpm pr-report:deploy
aws secretsmanager put-secret-value --secret-id pr-report/github-token --secret-string file://<token file>
```

A classic token with `repo` and `read:org` works. GitHub does not document whether fine-grained tokens can
push to wikis.
