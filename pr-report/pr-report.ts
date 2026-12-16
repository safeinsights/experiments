import fs from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager'
import git from 'isomorphic-git'
import http from 'isomorphic-git/http/node'

const ORG = 'safeinsights'
const TEAMS = ['shrimp-devs', 'otter-devs']
// Developers to report on who are on neither team
const USERS: string[] = []
// Team members to leave out of the report
const EXCLUDE = ['gregfitch', 'malar-natarajan', 'nathanstitt', 'philschatz']
const TARGET = 1 // PRs opened per workday
const WINDOW_DAYS = 91 // 13 weeks, about three months
// Every other Friday is a day off; this is one of them
const FRIDAY_OFF = '2026-11-06'
const TIME_ZONE = 'America/Chicago'
const WIKI_URL = `https://github.com/${ORG}/experiments.wiki.git`
const CODE_URL = `https://github.com/${ORG}/experiments/tree/main/pr-report`
const DAYS_OFF_PAGE = 'PR-report-days-off'
const REPORT_PAGE = 'PR-report'

type DaysOff = {
    holidays: Set<string>
    pto: Map<string, Set<string>>
    // The first workday that counts for a developer
    starts: Map<string, string>
    // Entries on the page that were not used, each quoting what it is about
    problems: string[]
}
type Row = { login: string; prs: number; workdays: number; pto: number; since?: string }

const DAY = 86_400_000
const toDate = (day: string) => new Date(`${day}T00:00:00Z`)
const addDays = (day: string, n: number) => new Date(toDate(day).getTime() + n * DAY).toISOString().slice(0, 10)
// False for 2026-13-45, and for 2026-02-30, which Date would read as March 2
const isDay = (day: string) => {
    const time = toDate(day).getTime()
    return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === day
}

function* days(start: string, end: string) {
    for (let day = start; day <= end; day = addDays(day, 1)) yield day
}

export const today = (now = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE }).format(now)

// The 13 weeks before `day`, so a morning run only counts finished days
export const window = (day: string) => ({ start: addDays(day, -WINDOW_DAYS), end: addDays(day, -1) })

export const isFridayOff = (day: string) =>
    toDate(day).getUTCDay() === 5 && Math.round((toDate(day).getTime() - toDate(FRIDAY_OFF).getTime()) / DAY) % 14 === 0

// The days-off wiki page: bullets under "## Holidays", "## PTO" and "## Start dates" holding YYYY-MM-DD dates
// or START..END ranges, where a PTO or start-date bullet starts with the GitHub login. Anything else on a line
// is a comment. A bullet that cannot be used goes into `problems`, so the report can say it was not applied.
export function parseDaysOff(markdown: string): DaysOff {
    const daysOff: DaysOff = { holidays: new Set(), pto: new Map(), starts: new Map(), problems: [] }
    let section = ''
    for (const line of markdown.split('\n')) {
        const heading = /^#+\s*(.*)/.exec(line)
        if (heading) {
            section = heading[1].trim().toLowerCase()
            continue
        }
        const bullet = /^\s*[-*]\s+(.*)/.exec(line)
        if (!bullet) continue
        const problem = (why: string) => daysOff.problems.push(`\`${line.trim()}\`: ${why}`)
        const ranges = [...bullet[1].matchAll(/(\d{4}-\d{2}-\d{2})(?:\.\.(\d{4}-\d{2}-\d{2}))?/g)]
        const kind = (['holiday', 'pto', 'start'] as const).find((name) => section.startsWith(name))
        if (!kind) {
            // A bullet with a date under any other heading is an entry in the wrong place; without one it is prose
            if (ranges.length) problem('not under Holidays, PTO or Start dates')
            continue
        }
        const login = /^@?(?!\d{4}-)([a-z\d-]+)(?=[:,\s]|$)/i.exec(bullet[1])?.[1].toLowerCase()
        if (kind !== 'holiday' && !login) {
            problem('does not start with a GitHub login')
            continue
        }
        if (!ranges.length) problem('has no YYYY-MM-DD date')
        const dates = ranges.flatMap(([range, start, end = start]) => {
            if (!isDay(start) || !isDay(end)) problem(`${range} is not a date`)
            else if (end < start) problem(`${range} ends before it starts`)
            else return [...days(start, end)]
            return []
        })
        if (!dates.length) continue
        if (kind === 'holiday') {
            dates.forEach((day) => daysOff.holidays.add(day))
        } else if (kind === 'start') {
            daysOff.starts.set(login!, dates[0])
        } else {
            const pto = daysOff.pto.get(login!) ?? new Set()
            dates.forEach((day) => pto.add(day))
            daysOff.pto.set(login!, pto)
        }
    }
    return daysOff
}

// PTO and start dates entered for a login that is not an org member, which is what a misspelled login looks like
export function unknownLogins(daysOff: DaysOff, members: string[]) {
    const known = new Set(members.map((login) => login.toLowerCase()))
    return [...new Set([...daysOff.starts.keys(), ...daysOff.pto.keys()])]
        .filter((login) => !known.has(login))
        .map((login) => `\`${login}\`: not a ${ORG} member`)
}

// A developer's workdays from `start` to `end`, counted from their start date when that is later, and the
// number of days their PTO took off
export function workdays(start: string, end: string, daysOff: DaysOff, login: string) {
    const pto = daysOff.pto.get(login.toLowerCase())
    const started = daysOff.starts.get(login.toLowerCase())
    const since = started && started > start ? started : undefined
    const open = [...days(since ?? start, end)].filter((day) => {
        const weekday = toDate(day).getUTCDay()
        return weekday > 0 && weekday < 6 && !isFridayOff(day) && !daysOff.holidays.has(day)
    })
    const off = open.filter((day) => pto?.has(day)).length
    return { workdays: open.length - off, pto: off, since }
}

export function renderReport(rows: Row[], start: string, end: string, problems: string[] = []) {
    const met = ({ prs, workdays }: Row) => prs >= TARGET * workdays
    const byLogin = (a: Row, b: Row) => a.login.localeCompare(b.login, 'en', { sensitivity: 'base' })
    // The days off that were counted for a developer, so they can check their entries; never their PRs or workdays
    const line = (mark: string, { login, pto, since }: Row) => {
        const counted = [since && `since ${since}`, pto && `${pto} PTO day${pto === 1 ? '' : 's'}`].filter(Boolean)
        return `- ${mark} ${login}${counted.length ? `: ${counted.join(', ')}` : ''}`
    }
    // Below the target comes first, lowest average first; anyone below it has workdays, so the division is safe
    const below = rows
        .filter((row) => !met(row))
        .sort((a, b) => a.prs / a.workdays - b.prs / b.workdays || byLogin(a, b))
    // A developer with no workdays meets the target with no PRs, so mark them apart from those who met it
    const lines = [
        ...below.map((row) => line('⚪', row)),
        ...rows
            .filter(met)
            .sort(byLogin)
            .map((row) => line(row.workdays === 0 ? '➖' : '✅', row)),
    ]
    return [
        '# PR report',
        '',
        `PRs opened per workday from ${start} to ${end}: ⚪ below ${TARGET}, lowest first, then ✅ at least ${TARGET}. ` +
            `Workdays leave out weekends, every other Friday, and the holidays and PTO on ` +
            `[${DAYS_OFF_PAGE}](${DAYS_OFF_PAGE}), and begin at a developer's start date there. Each line shows ` +
            `the start date and PTO days that were counted.`,
        '',
        `Generated by [pr-report](${CODE_URL}).`,
        '',
        ...lines,
        ...(problems.length
            ? [
                  '',
                  '## Problems on the days-off page',
                  '',
                  `These entries on [${DAYS_OFF_PAGE}](${DAYS_OFF_PAGE}) were not used:`,
                  '',
                  ...problems.map((problem) => `- ${problem}`),
              ]
            : []),
        '',
    ].join('\n')
}

async function github<T>(token: string, url: string): Promise<T> {
    for (let attempt = 1; ; attempt++) {
        const res = await fetch(`https://api.github.com${url}`, {
            headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
        })
        if (res.ok) return (await res.json()) as T
        const text = await res.text()
        // GitHub turns away the odd search with a secondary rate limit although the next one succeeds. It asks
        // callers to wait for `retry-after`, or a minute without one, before trying again.
        if (attempt === 3 || ![403, 429].includes(res.status) || !/rate limit/i.test(text)) {
            throw new Error(`GitHub ${url}: ${res.status} ${text}`)
        }
        const seconds = Number(res.headers.get('retry-after')) || 60
        console.warn(`GitHub ${url}: rate limited, trying again in ${seconds}s`)
        await new Promise((resolve) => setTimeout(resolve, seconds * 1000))
    }
}

async function developers(token: string) {
    const teams = await Promise.all(
        TEAMS.map((team) => github<{ login: string }[]>(token, `/orgs/${ORG}/teams/${team}/members?per_page=100`)),
    )
    const logins = [...teams.flat().map((member) => member.login), ...USERS]
    return [...new Map(logins.map((login) => [login.toLowerCase(), login])).values()].filter(
        (login) => !EXCLUDE.includes(login.toLowerCase()),
    )
}

async function orgMembers(token: string) {
    const logins: string[] = []
    for (let page = 1; ; page++) {
        const members = await github<{ login: string }[]>(token, `/orgs/${ORG}/members?per_page=100&page=${page}`)
        logins.push(...members.map((member) => member.login))
        if (members.length < 100) return logins
    }
}

type Search = { total_count: number; incomplete_results: boolean; items: { user: { login: string } | null }[] }

// One page of a search, asked again when GitHub timed out and returned only part of it: counting a partial
// page would lower everyone's PRs with nothing to show that it had
async function search(token: string, url: string) {
    for (let attempt = 1; ; attempt++) {
        // Search allows 30 requests a minute and three months of PRs takes about 26, so space them out
        await new Promise((resolve) => setTimeout(resolve, 2000))
        const result = await github<Search>(token, url)
        if (!result.incomplete_results) return result
        if (attempt === 3) throw new Error(`GitHub ${url}: incomplete results, ${attempt} times`)
    }
}

// PRs opened in the org per author (lowercased), from org-wide searches tallied by author rather than an
// `author:` search per developer: GitHub refuses `author:` for some accounts it keeps out of search, yet
// still returns their PRs here. Week-long slices keep each search under its 1000-result cap. The dates are
// read as UTC, which shifts the window's edges by a few hours, too little to matter over three months.
export async function prsOpened(token: string, start: string, end: string) {
    const counts = new Map<string, number>()
    for (let from = start; from <= end; from = addDays(from, 7)) {
        const to = addDays(from, 6) < end ? addDays(from, 6) : end
        const q = encodeURIComponent(`is:pr org:${ORG} created:${from}..${to}`)
        for (let page = 1; ; page++) {
            const { total_count, items } = await search(token, `/search/issues?q=${q}&per_page=100&page=${page}`)
            if (total_count > 1000) throw new Error(`${total_count} PRs from ${from} to ${to}: over the search cap`)
            for (const { user } of items) {
                const login = user?.login.toLowerCase() ?? ''
                counts.set(login, (counts.get(login) ?? 0) + 1)
            }
            if (items.length < 100) break
        }
    }
    return counts
}

// Builds the report from the days-off page on the experiments wiki and, when publishing, commits it to the
// wiki as the report page. GitHub has no API for wiki pages, so both go through git.
export async function run({ token, publish }: { token: string; publish: boolean }) {
    const { start, end } = window(today())
    const onAuth = () => ({ username: 'x-access-token', password: token })
    const dir = await mkdtemp(path.join(os.tmpdir(), 'pr-report-'))
    try {
        await git.clone({ fs, http, dir, url: WIKI_URL, depth: 1, singleBranch: true, onAuth })
        const daysOff = parseDaysOff(await readFile(path.join(dir, `${DAYS_OFF_PAGE}.md`), 'utf8'))
        const prs = await prsOpened(token, start, end)
        const rows = (await developers(token)).map((login) => ({
            login,
            prs: prs.get(login.toLowerCase()) ?? 0,
            ...workdays(start, end, daysOff, login),
        }))
        const problems = [...daysOff.problems, ...unknownLogins(daysOff, [...(await orgMembers(token)), ...USERS])]
        const report = renderReport(rows, start, end, problems)
        if (publish) {
            await writeFile(path.join(dir, `${REPORT_PAGE}.md`), report)
            await git.add({ fs, dir, filepath: `${REPORT_PAGE}.md` })
            await git.commit({
                fs,
                dir,
                message: `PR report ${start} to ${end}`,
                author: { name: 'pr-report', email: 'pr-report@users.noreply.github.com' },
            })
            await git.push({ fs, http, dir, onAuth })
        }
        return report
    } finally {
        await rm(dir, { recursive: true, force: true })
    }
}

export async function handler() {
    const secret = await new SecretsManagerClient({}).send(
        new GetSecretValueCommand({ SecretId: process.env.SECRET_ID }),
    )
    await run({ token: secret.SecretString!, publish: true })
}
