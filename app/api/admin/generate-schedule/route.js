import { NextResponse } from "next/server";
import { getDatabase } from "../../../../lib/database";
import { jsonError } from "../../../../lib/api";
import { requireAdmin } from "../../../../lib/auth";
import { generateSchedule, validateSchedule } from "../../../../lib/scheduler";
import {
    MIN_PREFERRED,
    MAX_UNAVAILABLE,
    START_TIMES,
    buildRecurringKey,
} from "../../../../lib/preference-rules";
import { PUBLISHED_STATUSES } from "../../../../lib/publish-schedule";
import {
    GENERATABLE_STATUSES,
    listSchedulableLeagues,
} from "../../../../lib/season-status";

// A team plays at most this many matches in one calendar week (Monday-Sunday)
const MAX_MATCHES_PER_TEAM_PER_WEEK = 1;

export async function POST(request) {
    const user = await requireAdmin(request);
    if (user instanceof NextResponse) {
        return user;
    }

    const body = await request.json();
    const { seasonId } = body;

    if (!seasonId) {
        return NextResponse.json(
            { error: "Szezon ID szükséges" },
            { status: 400 },
        );
    }

    try {
        const db = getDatabase();

        const season = db
            .prepare(`SELECT id, name, status FROM seasons WHERE id = ?`)
            .get(seasonId);

        if (!season) {
            return NextResponse.json(
                { error: "Szezon nem található" },
                { status: 404 },
            );
        }

        if (PUBLISHED_STATUSES.includes(season.status)) {
            return jsonError(
                400,
                "A publikált szezon sorsolása nem generálható újra",
            );
        }

        if (!GENERATABLE_STATUSES.includes(season.status)) {
            return jsonError(
                400,
                "Sorsolás csak a nevezés lezárása után (preferencia szakaszban) készíthető",
            );
        }

        const timeSlots = db
            .prepare(
                `SELECT id, pitch_id as pitchId, slot_date as slotDate, day_of_week as dayOfWeek, start_time as startTime, end_time as endTime
                 FROM time_slots
                 WHERE season_id = ?
                 ORDER BY slot_date IS NULL, slot_date, day_of_week, start_time`,
            )
            .all(seasonId);

        if (timeSlots.length === 0) {
            return NextResponse.json(
                { error: "Nincsenek időpontok konfigurálva" },
                { status: 400 },
            );
        }

        // Only teams registered for the season are scheduled; a league with a
        // single registered team is refused (422) instead of being skipped
        const schedulable = listSchedulableLeagues(db, seasonId);
        if (!schedulable.ok) {
            return NextResponse.json(
                { error: schedulable.error, leagues: schedulable.leagues },
                { status: schedulable.status },
            );
        }
        const leagueIds = schedulable.leagueIds;

        if (leagueIds.length === 0) {
            return NextResponse.json(
                {
                    error: "Nincs legalább két nevezett csapatot tartalmazó liga a sorsoláshoz",
                },
                { status: 400 },
            );
        }

        const allPreferences = db
            .prepare(
                `SELECT p.team_id as teamId,
                        p.time_slot_id as timeSlotId,
                        p.preference,
                        ts.day_of_week as dayOfWeek,
                        ts.start_time as startTime
                 FROM team_availability_preferences p
                 INNER JOIN time_slots ts ON ts.id = p.time_slot_id
                 WHERE p.season_id = ?`,
            )
            .all(seasonId);

        const preferencesByTeam = new Map();
        for (const preference of allPreferences) {
            if (!preferencesByTeam.has(preference.teamId)) {
                preferencesByTeam.set(preference.teamId, []);
            }
            preferencesByTeam.get(preference.teamId).push(preference);
        }

        const recurringOptionKeys = new Set();
        for (const slot of timeSlots) {
            if (
                Number.isInteger(slot.dayOfWeek) &&
                slot.dayOfWeek >= 0 &&
                slot.dayOfWeek <= 4 &&
                START_TIMES.has(slot.startTime)
            ) {
                recurringOptionKeys.add(
                    buildRecurringKey(slot.dayOfWeek, slot.startTime),
                );
            }
        }

        const requiredPreferred = Math.min(
            MIN_PREFERRED,
            recurringOptionKeys.size,
        );

        const teamsInLeague = db.prepare(
            `SELECT t.id, t.name
             FROM season_teams st
             JOIN teams t ON t.id = st.team_id
             WHERE st.season_id = ? AND t.league_id = ?
             ORDER BY t.id`,
        );
        const leagueNameById = db
            .prepare("SELECT name FROM leagues WHERE id = ?")
            .pluck();
        const archiveRuns = db.prepare(
            `UPDATE schedule_runs SET status = 'archived'
             WHERE season_id = ? AND league_id = ?`,
        );
        const insertRun = db.prepare(
            `INSERT INTO schedule_runs
             (season_id, league_id, algorithm_score, preferred_sides, unavailable_sides, total_sides, status)
             VALUES (?, ?, NULL, ?, ?, ?, 'current')`,
        );
        const insertMatch = db.prepare(
            `INSERT INTO scheduled_matches
             (schedule_run_id, home_team_id, away_team_id, time_slot_id, pitch_id, round_number)
             VALUES (?, ?, ?, ?, ?, ?)`,
        );

        // Generates and saves every league. Runs inside one transaction: any throw
        // (the typed failures below or a SQLite error) rolls back all leagues.
        const generateAllLeagues = db.transaction(() => {
            const generationResults = [];
            let currentFreeSlots = timeSlots;

            for (const leagueId of leagueIds) {
                const teams = teamsInLeague.all(seasonId, leagueId);

                const teamIds = teams.map((team) => team.id);

                const preferenceIssues = [];
                for (const team of teams) {
                    const teamPreferenceRows =
                        preferencesByTeam.get(team.id) || [];

                    const preferredRecurring = new Set();
                    const unavailableRecurring = new Set();

                    for (const pref of teamPreferenceRows) {
                        if (
                            !Number.isInteger(pref.dayOfWeek) ||
                            pref.dayOfWeek < 0 ||
                            pref.dayOfWeek > 4 ||
                            !START_TIMES.has(pref.startTime)
                        ) {
                            continue;
                        }

                        const recurringKey = buildRecurringKey(
                            pref.dayOfWeek,
                            pref.startTime,
                        );

                        if (pref.preference === "preferred") {
                            preferredRecurring.add(recurringKey);
                        }

                        if (pref.preference === "unavailable") {
                            unavailableRecurring.add(recurringKey);
                        }
                    }

                    const preferredCount = preferredRecurring.size;
                    const unavailableCount = unavailableRecurring.size;

                    if (preferredCount < requiredPreferred) {
                        preferenceIssues.push({
                            teamId: team.id,
                            teamName: team.name,
                            preferredCount,
                            requiredPreferred,
                            unavailableCount,
                        });
                        continue;
                    }

                    if (unavailableCount > MAX_UNAVAILABLE) {
                        preferenceIssues.push({
                            teamId: team.id,
                            teamName: team.name,
                            preferredCount,
                            requiredPreferred,
                            unavailableCount,
                            maxUnavailable: MAX_UNAVAILABLE,
                        });
                    }
                }

                if (preferenceIssues.length > 0) {
                    throw {
                        type: "preference-coverage",
                        leagueId,
                        issues: preferenceIssues,
                        requiredPreferred,
                        maxUnavailable: MAX_UNAVAILABLE,
                    };
                }

                const teamPreferences = new Map();
                teamIds.forEach((id) => teamPreferences.set(id, new Map()));

                allPreferences.forEach((pref) => {
                    if (!teamPreferences.has(pref.teamId)) {
                        return;
                    }
                    teamPreferences
                        .get(pref.teamId)
                        .set(pref.timeSlotId, pref.preference);
                });

                const result = generateSchedule({
                    teamIds,
                    timeSlots: currentFreeSlots,
                    teamPreferences,
                    maxMatchesPerTeamPerWeek: MAX_MATCHES_PER_TEAM_PER_WEEK,
                });

                if (!result.success) {
                    throw {
                        type: "generation-failure",
                        leagueId,
                        leagueName: leagueNameById.get(leagueId),
                        matchCount: result.matchCount,
                        reason: result.reason,
                        weekCount: result.weekCount,
                        requiredWeeks: result.requiredWeeks,
                    };
                }

                const validation = validateSchedule(
                    result.schedule,
                    currentFreeSlots,
                    {
                        teamIds,
                        maxMatchesPerTeamPerWeek: MAX_MATCHES_PER_TEAM_PER_WEEK,
                    },
                );
                if (!validation.isValid) {
                    throw {
                        type: "validation",
                        leagueId,
                        conflicts: validation.conflicts,
                    };
                }

                currentFreeSlots = currentFreeSlots.filter((slot) => {
                    return !result.schedule.some(
                        (match) => match.timeSlotId === slot.id,
                    );
                });

                archiveRuns.run(seasonId, leagueId);

                const scheduleRunId = Number(
                    insertRun.run(
                        seasonId,
                        leagueId,
                        result.preferredSides,
                        result.unavailableSides,
                        result.totalSides,
                    ).lastInsertRowid,
                );

                for (const match of result.schedule) {
                    insertMatch.run(
                        scheduleRunId,
                        match.homeTeamId,
                        match.awayTeamId,
                        match.timeSlotId,
                        match.pitchId,
                        match.roundNumber,
                    );
                }

                generationResults.push({
                    leagueId,
                    scheduleRunId,
                    matchCount: result.scheduledMatchCount,
                    preferredSides: result.preferredSides,
                    unavailableSides: result.unavailableSides,
                    totalSides: result.totalSides,
                });
            }

            db.prepare("UPDATE seasons SET status = 'generated' WHERE id = ?").run(
                seasonId,
            );

            return generationResults;
        });

        try {
            const generationResults = generateAllLeagues();

            const totalMatchCount = generationResults.reduce(
                (sum, current) => sum + current.matchCount,
                0,
            );

            return NextResponse.json(
                {
                    success: true,
                    seasonId,
                    seasonName: season.name,
                    seasonStatus: "generated",
                    generatedLeagueCount: generationResults.length,
                    totalMatchCount,
                    results: generationResults,
                },
                { status: 201 },
            );
        } catch (innerErr) {
            if (innerErr?.type === "generation-failure") {
                let errorMessage = `A(z) ${innerErr.leagueName} ligához nem sikerült sorsolást készíteni.`;
                if (innerErr.reason === "not-enough-time-slots") {
                    errorMessage = `A(z) ${innerErr.leagueName} ligához nem sikerült sorsolást készíteni: ${innerErr.matchCount} mérkőzéshez nincs elég időpont.`;
                } else if (innerErr.reason === "not-enough-weeks") {
                    errorMessage = `A(z) ${innerErr.leagueName} ligához nem sikerült sorsolást készíteni: heti ${MAX_MATCHES_PER_TEAM_PER_WEEK} mérkőzés mellett legalább ${innerErr.requiredWeeks} hét kell, a szezonban csak ${innerErr.weekCount} hét van.`;
                } else if (innerErr.reason === "no-valid-assignment-found") {
                    errorMessage = `A(z) ${innerErr.leagueName} ligához nem sikerült sorsolást készíteni: Nem található érvényes sorsolás.`;
                } else if (innerErr.reason === "search-limit-reached") {
                    errorMessage = `A(z) ${innerErr.leagueName} ligához nem sikerült sorsolást készíteni: a keresés elérte a lépéskorlátot. Adj hozzá több időpontot vagy pályát.`;
                }
                return NextResponse.json(
                    {
                        error: errorMessage,
                    },
                    { status: 422 },
                );
            }

            if (innerErr?.type === "validation") {
                return NextResponse.json(
                    {
                        error: "Sorsolási konfliktusok",
                        leagueId: innerErr.leagueId,
                        conflicts: innerErr.conflicts,
                    },
                    { status: 500 },
                );
            }

            if (innerErr?.type === "preference-coverage") {
                return NextResponse.json(
                    {
                        error: "A generálás előtt minden csapatnak teljesítenie kell a preferencia szabályokat",
                        leagueId: innerErr.leagueId,
                        requiredPreferred: innerErr.requiredPreferred,
                        maxUnavailable: innerErr.maxUnavailable,
                        issues: innerErr.issues,
                    },
                    { status: 422 },
                );
            }

            console.error(innerErr);
            return NextResponse.json(
                { error: "Hiba a sorsolás mentésekor" },
                { status: 500 },
            );
        }
    } catch (err) {
        console.error(err);
        return jsonError(500, "Hiba a sorsolás készítése során");
    }
}

export async function GET(request) {
    const user = await requireAdmin(request);
    if (user instanceof NextResponse) {
        return user;
    }

    const url = new URL(request.url);
    const seasonId = url.searchParams.get("seasonId");

    if (!seasonId) {
        return NextResponse.json(
            { error: "Szezon ID szükséges" },
            { status: 400 },
        );
    }

    try {
        const schedules = getDatabase()
            .prepare(
                `SELECT
                    sr.id,
                    sr.season_id as seasonId,
                    sr.league_id as leagueId,
                    sr.generated_at as generatedAt,
                    sr.preferred_sides as preferredSides,
                    sr.unavailable_sides as unavailableSides,
                    sr.total_sides as totalSides,
                    sr.status,
                    l.name as leagueName,
                    l.country as leagueCountry
                 FROM schedule_runs sr
                 LEFT JOIN leagues l ON l.id = sr.league_id
                 WHERE sr.season_id = ?
                 ORDER BY sr.generated_at DESC, sr.id DESC`,
            )
            .all(seasonId);

        return NextResponse.json({ schedules });
    } catch (err) {
        console.error(err);
        return jsonError(500, "Hiba a sorsolások lekérdezésekor");
    }
}
