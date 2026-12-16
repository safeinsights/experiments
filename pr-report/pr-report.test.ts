import { afterEach, describe, expect, it, vi } from 'vitest'
import { isFridayOff, parseDaysOff, prsOpened, renderReport, today, unknownLogins, window, workdays } from './pr-report'

const PAGE = `Text before any section.
- a bullet without a date outside the sections is prose

## Holidays
- 2026-11-26..2026-11-27 Thanksgiving
* 2026-12-25

## Start dates
- carol 2026-11-16 first day

## PTO
- @PhilSchatz 2026-12-21..2026-12-22, 2026-12-28 family
- alice: 2026-11-10
- @dave, 2026-11-12
`
const noDaysOff = parseDaysOff('')

describe('parseDaysOff', () => {
    it('reads holidays, start dates and per-login PTO, with ranges and comments', () => {
        const daysOff = parseDaysOff(PAGE)
        expect([...daysOff.holidays]).toEqual(['2026-11-26', '2026-11-27', '2026-12-25'])
        expect(Object.fromEntries(daysOff.starts)).toEqual({ carol: '2026-11-16' })
        expect(Object.fromEntries([...daysOff.pto].map(([login, days]) => [login, [...days]]))).toEqual({
            philschatz: ['2026-12-21', '2026-12-22', '2026-12-28'],
            alice: ['2026-11-10'],
            dave: ['2026-11-12'],
        })
        expect(daysOff.problems).toEqual([])
    })

    it('reports each bullet it cannot use, and keeps the usable dates on the same line', () => {
        const daysOff = parseDaysOff(`- 2026-01-01 before any section
## Holidays
- 2026-13-45
- 2026-02-30 is not in the calendar
## PTO
- 2026-11-11 no login
- bob 2026-11-12..2026-11-10, 2026-11-17
- erin sometime in March
## Start dates
- frank
`)
        expect(daysOff.problems).toEqual([
            '`- 2026-01-01 before any section`: not under Holidays, PTO or Start dates',
            '`- 2026-13-45`: 2026-13-45 is not a date',
            '`- 2026-02-30 is not in the calendar`: 2026-02-30 is not a date',
            '`- 2026-11-11 no login`: does not start with a GitHub login',
            '`- bob 2026-11-12..2026-11-10, 2026-11-17`: 2026-11-12..2026-11-10 ends before it starts',
            '`- erin sometime in March`: has no YYYY-MM-DD date',
            '`- frank`: has no YYYY-MM-DD date',
        ])
        expect(daysOff.holidays.size).toBe(0)
        expect(daysOff.starts.size).toBe(0)
        expect(Object.fromEntries([...daysOff.pto].map(([login, days]) => [login, [...days]]))).toEqual({
            bob: ['2026-11-17'],
        })
    })
})

describe('unknownLogins', () => {
    it('reports PTO and start dates for logins that are not members, whatever their case', () => {
        expect(unknownLogins(parseDaysOff(PAGE), ['Alice', 'philschatz', 'Carol'])).toEqual([
            '`dave`: not a safeinsights member',
        ])
    })
})

describe('the calendar', () => {
    it('takes today in Chicago and the 13 weeks before it', () => {
        expect(today(new Date('2026-11-23T03:00:00Z'))).toBe('2026-11-22')
        expect(window('2026-11-23')).toEqual({ start: '2026-08-24', end: '2026-11-22' })
    })

    it('has every other Friday off, either side of 2026-11-06', () => {
        expect(
            ['2026-10-23', '2026-10-30', '2026-11-06', '2026-11-20', '2026-12-04', '2026-12-05'].map(isFridayOff),
        ).toEqual([true, false, true, true, true, false])
    })
})

describe('workdays', () => {
    it('leaves out weekends and the two off-Fridays in four weeks', () => {
        expect(workdays('2026-10-26', '2026-11-22', noDaysOff, 'bob')).toEqual({ workdays: 18, pto: 0 })
    })

    it('leaves out holidays and that developer’s PTO, counting each day once', () => {
        const daysOff = parseDaysOff(PAGE)
        expect(workdays('2026-11-03', '2026-11-30', daysOff, 'bob')).toEqual({ workdays: 16, pto: 0 })
        expect(workdays('2026-11-03', '2026-11-30', daysOff, 'Alice')).toEqual({ workdays: 15, pto: 1 })
        // PTO on an off-Friday takes nothing more off
        daysOff.pto.get('alice')!.add('2026-11-06')
        expect(workdays('2026-11-03', '2026-11-30', daysOff, 'alice')).toEqual({ workdays: 15, pto: 1 })
    })

    it('counts from a start date inside the window, and ignores one before it', () => {
        const daysOff = parseDaysOff(PAGE)
        expect(workdays('2026-11-03', '2026-11-30', daysOff, 'Carol')).toEqual({
            workdays: 8,
            pto: 0,
            since: '2026-11-16',
        })
        expect(workdays('2026-11-17', '2026-11-30', daysOff, 'carol')).toEqual({ workdays: 7, pto: 0 })
    })
})

describe('renderReport', () => {
    const rows = [
        { login: 'bob', prs: 15, workdays: 15, pto: 1 },
        { login: 'Alice', prs: 9, workdays: 16, pto: 0 },
        { login: 'carol', prs: 0, workdays: 0, pto: 0 },
        { login: 'dave', prs: 2, workdays: 14, pto: 3, since: '2026-11-02' },
    ]

    it('lists those below the target first, lowest average first, with their days off but no PRs or workdays', () => {
        const report = renderReport(rows, '2026-10-26', '2026-11-22')
        expect(report).toContain('PRs opened per workday from 2026-10-26 to 2026-11-22')
        expect(report.split('\n').filter((line) => line.startsWith('- '))).toEqual([
            '- ⚪ dave: since 2026-11-02, 3 PTO days',
            '- ⚪ Alice',
            '- ✅ bob: 1 PTO day',
            '- ➖ carol',
        ])
        expect(report).not.toContain('Problems')
    })

    it('marks a developer with no workdays apart from those who met the target', () => {
        const report = renderReport([{ login: 'erin', prs: 0, workdays: 0, pto: 20 }], '2026-10-26', '2026-11-22')
        expect(report).toContain('- ➖ erin: 20 PTO days')
        expect(report).not.toContain('✅ erin')
    })

    it('ends with the days-off entries that were not used', () => {
        const report = renderReport(rows, '2026-10-26', '2026-11-22', ['`alcie`: not a safeinsights member'])
        expect(report.split('\n').slice(-6)).toEqual([
            '## Problems on the days-off page',
            '',
            'These entries on [PR-report-days-off](PR-report-days-off) were not used:',
            '',
            '- `alcie`: not a safeinsights member',
            '',
        ])
    })
})

describe('prsOpened', () => {
    afterEach(() => {
        vi.useRealTimers()
        vi.unstubAllGlobals()
        vi.restoreAllMocks()
    })

    const page = (logins: string[], incomplete_results = false) =>
        new Response(
            JSON.stringify({
                total_count: logins.length,
                incomplete_results,
                items: logins.map((login) => ({ user: { login } })),
            }),
        )

    it('asks again for a page GitHub returned incomplete, and counts only the complete one', async () => {
        vi.useFakeTimers()
        const fetch = vi
            .fn()
            .mockResolvedValueOnce(page(['alice'], true))
            .mockResolvedValueOnce(page(['Alice', 'bob']))
        vi.stubGlobal('fetch', fetch)
        const counts = prsOpened('token', '2026-11-16', '2026-11-22')
        await vi.runAllTimersAsync()
        expect(Object.fromEntries(await counts)).toEqual({ alice: 1, bob: 1 })
        expect(fetch).toHaveBeenCalledTimes(2)
    })

    it('waits as long as GitHub asks and tries again when a search is rate limited', async () => {
        vi.useFakeTimers()
        vi.spyOn(console, 'warn').mockImplementation(() => {})
        const limited = new Response('{"message":"You have exceeded a secondary rate limit."}', {
            status: 403,
            headers: { 'retry-after': '7' },
        })
        const fetch = vi
            .fn()
            .mockResolvedValueOnce(limited)
            .mockResolvedValueOnce(page(['alice']))
        vi.stubGlobal('fetch', fetch)
        const counts = prsOpened('token', '2026-11-16', '2026-11-22')
        // The 2 seconds before every search, then the 7 GitHub asked for
        await vi.advanceTimersByTimeAsync(8999)
        expect(fetch).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(1)
        expect(Object.fromEntries(await counts)).toEqual({ alice: 1 })
        expect(fetch).toHaveBeenCalledTimes(2)
    })

    it('fails rather than count a page that stays incomplete', async () => {
        vi.useFakeTimers()
        const fetch = vi.fn(async () => page(['alice'], true))
        vi.stubGlobal('fetch', fetch)
        const failed = expect(prsOpened('token', '2026-11-16', '2026-11-22')).rejects.toThrow('incomplete results')
        await vi.runAllTimersAsync()
        await failed
        expect(fetch).toHaveBeenCalledTimes(3)
    })
})
