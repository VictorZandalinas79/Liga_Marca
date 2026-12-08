import { applySanctionsToTeam } from '@/lib/infractions'
import { ignoredMatchdaySet, withoutIgnoredFixtures } from '@/lib/ignored-matchdays'
import { compareStandings } from '@/lib/standings-order'
import {
  DivisionId,
  DivisionMembership,
  DivisionTeam,
  divisionsToCompute,
  loadDivisionMembership,
  userDisplayName,
} from '@/lib/divisions'
import { loadSessionCounts, loadTablesByMatchday } from '@/lib/matchday-chunks'
import { computeOutOfOrderLocks, advancedOnlyTeamIds, resolveStartHoursBefore, type FixtureLite } from '@/lib/locked-teams-core'

export interface UserStanding {
  user_id: string
  user_name: string
  division: number
  total_points: number
  average_points: number
  current_position: number
  previous_position: number
  position_change: number
  teams_count: number
  matches_played: number
  last_3_jornadas_avg: number
  last_5_trend: 'up' | 'down' | 'stable'
  /** Posición en la clasificación de su división hace `window` jornadas y ahora. */
  trend_positions?: { from: number; to: number; window: number }
  best_change_score: number
  total_changes: number
  successful_changes: number
  change_impact_points: number
  podium_finishes: number
  bottom_finishes: number
  last_place_finishes: number
  best_matchday_points: number
  best_matchday: number
  sanctioned_matchdays: number
  kamikaze_score?: number
  app_opens?: number
  saldo?: number
  total_defenders?: number
  total_forwards?: number
  active_matchday_points?: number | null
  active_matchday_played?: number
  active_matchday_total?: number
  matchday_points?: Record<number, number>
}

export interface StandingsResult {
  standings: UserStanding[]
  lastPlayedMatchday: number
  incomplete: boolean
  matchdayPoints?: Map<string, Map<number, number>>
  leagueAverages?: Map<number, number>
}

interface LeagueConfig {
  budget_limit: number
  max_players_per_team: number
  formations: string[]
  max_changes_per_matchday: number
  fantasy_starting_matchday: number
  matchday_start_hours_before: number
  starting_balance: number
  div1_win_percent?: number
  div1_lose_percent?: number
  div2_win_percent?: number
  div2_lose_percent?: number
  div3_win_percent?: number
  div3_lose_percent?: number
  infraction_penalty_cost?: number
  pay_winner?: number
  pay_loser?: number
  pay_rest?: number
}

interface TeamPlayerRow {
  team_id: string
  player_id: string
  is_starter: boolean
  is_captain: boolean
  matchday: number
  created_at?: string
  position?: string | null
}

/** Todo lo que NO depende de la división y por tanto se carga una sola vez. */
interface SharedData {
  incomplete: boolean
  config: LeagueConfig
  fantasyStart: number
  playersInfoMap: Map<string, any>
  realTeamNames: Map<string, string>
  playerPointsByMatchday: Map<string, Map<number, number>>
  teamPlayersByMatchday: Map<string, Map<number, TeamPlayerRow[]>>
  teamMatchdayLatestChange: Map<string, Map<number, Date>>
  matchdayToDeadline: Map<number, Date>
  /** Cierre del mercado de cada jornada (cuando ya no se pueden hacer cambios). */
  matchdayToMarketClose: Map<number, Date>
  sortedPlayedMatchdays: number[]
  maxPlayed: number
  penalties: { user_id: string | null; matchday: any; points: any; description: string | null }[]
  sessionCounts: Map<string, number>
  financeByUser: Map<string, { amount_paid: number; infraction_penalties: number }>
  lastPlaceCount: Map<string, number>
  allScores: {
    player_id: string
    total_points: number
    fixture_id?: string
    matchday?: number
    minutes_played?: number
  }[]
  fixtureToMatchday: Map<string, number>
  restrictedMatchdayTeams: Map<number, Set<string>>
  /** Equipos reales cuyo partido de la jornada ya ha empezado o finalizado. */
  playedRealTeamsByMatchday: Map<number, Set<string>>
  /** Equipos reales con partido aplazado/suspendido en la jornada. */
  postponedRealTeamsByMatchday: Map<number, Set<string>>
  /** IDs de partidos aplazados, suspendidos o cancelados. */
  postponedFixtureIds: Set<string>
  /** Jornadas marcadas en Admin como ignoradas: no cuentan para el juego. */
  ignoredMatchdays: Set<number>
}

async function fetchPaginated<T>(
  supabase: any,
  table: string,
  select: string,
  filter?: (query: any) => any
): Promise<{ rows: T[]; incomplete: boolean }> {
  const rows: T[] = []
  const pageSize = 1000
  let from = 0
  while (true) {
    let query = supabase.from(table).select(select)
    if (filter) query = filter(query)
    const { data: page, error } = await query
      .order('id', { ascending: true })
      .range(from, from + pageSize - 1)
    if (error) {
      console.error(`[STANDINGS] Error cargando ${table}:`, error)
      return { rows, incomplete: true }
    }
    if (!page || page.length === 0) break
    rows.push(...(page as T[]))
    if (page.length < pageSize) break
    from += pageSize
  }
  return { rows, incomplete: false }
}

let sharedDataCache: {
  data: SharedData
  timestamp: number
} | null = null

let inFlightSharedData: Promise<SharedData> | null = null

const SHARED_DATA_TTL_MS = 45 * 1000 // 45 segundos de caché en memoria

export function invalidateStandingsCache() {
  sharedDataCache = null
  inFlightSharedData = null
}

async function loadSharedData(supabase: any): Promise<SharedData> {
  const now = Date.now()
  if (sharedDataCache && now - sharedDataCache.timestamp < SHARED_DATA_TTL_MS) {
    return sharedDataCache.data
  }

  if (inFlightSharedData) {
    return inFlightSharedData
  }

  inFlightSharedData = (async () => {
    try {
      const data = await executeLoadSharedData(supabase)
      if (!data.incomplete) {
        sharedDataCache = { data, timestamp: Date.now() }
      }
      return data
    } finally {
      inFlightSharedData = null
    }
  })()

  return inFlightSharedData
}

async function executeLoadSharedData(supabase: any): Promise<SharedData> {
  const { data: configData } = await supabase.from('league_config').select('*').eq('id', 1).maybeSingle()
  const config: LeagueConfig = {
    budget_limit: configData?.budget_limit ?? 275,
    max_players_per_team: configData?.max_players_per_team ?? 4,
    formations: configData?.formations ?? ['3-5-2', '3-4-3', '4-4-2', '4-3-3', '4-5-1', '5-4-1', '5-3-2'],
    max_changes_per_matchday: configData?.max_changes_per_matchday ?? 3,
    // Nunca por debajo de 1: una jornada 0 o negativa dejaría pasar los
    // registros sin jornada asignada.
    fantasy_starting_matchday: Math.max(1, configData?.fantasy_starting_matchday ?? 1),
    matchday_start_hours_before: configData?.matchday_start_hours_before ?? 1,
    starting_balance: configData?.starting_balance ?? 40,
    div1_win_percent: configData?.div1_win_percent ?? 3,
    div1_lose_percent: configData?.div1_lose_percent ?? 3,
    div2_win_percent: configData?.div2_win_percent ?? 3,
    div2_lose_percent: configData?.div2_lose_percent ?? 3,
    div3_win_percent: configData?.div3_win_percent ?? 3,
    div3_lose_percent: configData?.div3_lose_percent ?? 3,
    infraction_penalty_cost: configData?.infraction_penalty_cost ?? 3,
    pay_winner: configData?.pay_winner ?? 0,
    pay_loser: configData?.pay_loser ?? 2,
    pay_rest: configData?.pay_rest ?? 1,
  }
  const fantasyStart = config.fantasy_starting_matchday
  const ignoredMatchdays = ignoredMatchdaySet(configData?.ignored_matchdays)

  const empty = (): SharedData => ({
    incomplete: true,
    config,
    fantasyStart,
    playersInfoMap: new Map(),
    realTeamNames: new Map(),
    playerPointsByMatchday: new Map(),
    teamPlayersByMatchday: new Map(),
    teamMatchdayLatestChange: new Map(),
    matchdayToDeadline: new Map(),
    matchdayToMarketClose: new Map(),
    sortedPlayedMatchdays: [],
    maxPlayed: 1,
    penalties: [],
    sessionCounts: new Map(),
    financeByUser: new Map(),
    lastPlaceCount: new Map(),
    allScores: [],
    fixtureToMatchday: new Map(),
    restrictedMatchdayTeams: new Map(),
    playedRealTeamsByMatchday: new Map(),
    postponedRealTeamsByMatchday: new Map(),
    postponedFixtureIds: new Set(),
    ignoredMatchdays,
  })

  // Por jornadas desde la caché (lib/matchday-chunks.ts); sin la migración 044,
  // descarga completa como antes.
  const chunks = await loadTablesByMatchday(supabase, ['team_players', 'player_scores'])
  if (chunks?.incomplete) return empty()
  const { rows: teamPlayers, incomplete: tpIncomplete } = chunks
    ? { rows: chunks.rows.team_players as TeamPlayerRow[], incomplete: false }
    : await fetchPaginated<TeamPlayerRow>(
        supabase,
        'team_players',
        'team_id, player_id, is_starter, is_captain, matchday, created_at, position'
      )
  if (tpIncomplete) return empty()
  if (teamPlayers.length === 0) return { ...empty(), incomplete: false }

  const playerIds = [...new Set(teamPlayers.map(tp => tp.player_id))]
  const playerIdSet = new Set(playerIds)

  const [{ data: playersData }, { data: realTeams }, { data: fixturesRaw }] = await Promise.all([
    supabase.from('players').select('id, position, team_id, precio, short_name, first_name').in('id', playerIds),
    supabase.from('real_teams').select('id, name'),
    supabase.from('fixtures').select('id, matchday, status, start_time, home_team_id, away_team_id'),
  ])

  // Jornadas ignoradas (Admin): sus partidos no existen para el juego. Sin
  // ellos, sus puntuaciones no se asignan a ninguna jornada, no ordenan el
  // calendario y la jornada siguiente viene de la anterior (J24 ← J22).
  const fixturesData = fixturesRaw ? withoutIgnoredFixtures(fixturesRaw as { matchday?: number | null }[], ignoredMatchdays) as any[] : fixturesRaw

  const playersInfoMap = new Map<string, any>(playersData?.map((p: any) => [p.id, p]) || [])
  const realTeamNames = new Map<string, string>(realTeams?.map((rt: any) => [rt.id, rt.name]) || [])

  const fixtureToMatchday = new Map<string, number>()
  const matchdayToDeadline = new Map<number, Date>()
  fixturesData?.forEach((f: any) => {
    if (f.id && f.matchday && f.matchday > 0) {
      fixtureToMatchday.set(f.id, f.matchday)
      if (f.start_time) {
        const st = new Date(f.start_time)
        if (!matchdayToDeadline.has(f.matchday) || st < matchdayToDeadline.get(f.matchday)!) {
          matchdayToDeadline.set(f.matchday, st)
        }
      }
    }
  })

  const lockOffsets = {
    startHoursBeforeMidweek: configData?.matchday_start_hours_before_midweek ?? config.matchday_start_hours_before ?? 1,
    startHoursBeforeWeekend: configData?.matchday_start_hours_before_weekend ?? config.matchday_start_hours_before ?? 1,
    endHoursAfter: configData?.matchday_end_hours_after ?? 2,
  }
  const allFixturesLite = (fixturesData || []) as FixtureLite[]
  const outOfOrderLocks = computeOutOfOrderLocks(allFixturesLite, lockOffsets, fantasyStart)

  // Cierre del mercado de cada jornada (cuando ya no se pueden realizar cambios en el equipo):
  // Primer partido EN ORDEN de la jornada menos las horas de antelación (1 hora antes del partido).
  // Los partidos adelantados/aplazados no cuentan como cierre general de la jornada.
  const matchdayToMarketClose = new Map<number, Date>()
  {
    const outOfOrderIds = new Set(outOfOrderLocks.map(l => l.fixtureId))
    const firstRegularKickoff = new Map<number, Date>()
    for (const f of allFixturesLite) {
      if (!f.matchday || f.matchday <= 0 || !f.start_time || outOfOrderIds.has(f.id)) continue
      const st = new Date(f.start_time)
      const cur = firstRegularKickoff.get(f.matchday)
      if (!cur || st < cur) firstRegularKickoff.set(f.matchday, st)
    }
    const hoursBefore = config.matchday_start_hours_before ?? 1
    for (const [md, kickoff] of firstRegularKickoff) {
      matchdayToMarketClose.set(md, new Date(kickoff.getTime() - hoursBefore * 60 * 60 * 1000))
    }
  }

  // Jornadas con un partido adelantado (fuera de orden cronológico) cuyo resto
  // de partidos todavía no se ha jugado: mientras dure, esa jornada solo cuenta
  // para los jugadores de los dos equipos que disputaron el adelantado, porque
  // es lo único que realmente se ha jugado de ella. Se levanta sola en cuanto
  // el resto de partidos de esa jornada terminan.
  const restrictedMatchdayTeams = new Map<number, Set<string>>()
  {
    const offsets = lockOffsets
    const allFixtures = allFixturesLite
    const mdsWithAdvanced = new Set<number>()
    outOfOrderLocks
      .filter(l => l.type === 'advanced')
      .forEach(l => mdsWithAdvanced.add(l.ownMatchday))

    for (const md of mdsWithAdvanced) {
      const restricted = advancedOnlyTeamIds(allFixtures, md, offsets, fantasyStart)
      if (restricted.size > 0) {
        restrictedMatchdayTeams.set(md, restricted)
      }
    }
  }

  const postponedFixtureIds = new Set<string>()
  const playedRealTeamsByMatchday = new Map<number, Set<string>>()
  const postponedRealTeamsByMatchday = new Map<number, Set<string>>()
  const nowMs = Date.now()
  const STARTED_OR_FINISHED = new Set(['finished', 'ft', 'completed', 'live', '1h', '2h', 'ht', 'in play', 'playing'])
  fixturesData?.forEach((f: any) => {
    if (f.id) {
      const s = (f.status || '').toLowerCase()
      if (s === 'postponed' || s === 'suspended' || s === 'cancelled') {
        postponedFixtureIds.add(f.id)
        if (f.matchday && f.matchday > 0) {
          if (!postponedRealTeamsByMatchday.has(f.matchday)) {
            postponedRealTeamsByMatchday.set(f.matchday, new Set())
          }
          const pSet = postponedRealTeamsByMatchday.get(f.matchday)!
          if (f.home_team_id) pSet.add(f.home_team_id)
          if (f.away_team_id) pSet.add(f.away_team_id)
        }
        return
      }
      if (f.matchday && f.matchday > 0) {
        const startedByTime = f.start_time ? new Date(f.start_time).getTime() <= nowMs : false
        if (STARTED_OR_FINISHED.has(s) || startedByTime) {
          if (!playedRealTeamsByMatchday.has(f.matchday)) {
            playedRealTeamsByMatchday.set(f.matchday, new Set())
          }
          const set = playedRealTeamsByMatchday.get(f.matchday)!
          if (f.home_team_id) set.add(f.home_team_id)
          if (f.away_team_id) set.add(f.away_team_id)
        }
      }
    }
  })

  const { rows: allScores, incomplete: scoresIncomplete } = chunks
    ? { rows: chunks.rows.player_scores as SharedData['allScores'], incomplete: false }
    : await fetchPaginated<SharedData['allScores'][number]>(
        supabase,
        'player_scores',
        'player_id, total_points, fixture_id, matchday, minutes_played'
      )
  if (scoresIncomplete) return empty()

  const playerPointsByMatchday = new Map<string, Map<number, number>>()
  for (const score of allScores) {
    if (!playerIdSet.has(score.player_id)) continue
    if (score.fixture_id && postponedFixtureIds.has(score.fixture_id)) continue

    let md: number | undefined = score.matchday && score.matchday > 0 ? score.matchday : undefined
    if (!md && score.fixture_id) md = fixtureToMatchday.get(score.fixture_id)

    // Las jornadas anteriores al arranque del juego no suman para nadie.
    if (!md || md < fantasyStart) continue

    // Jornada con partido adelantado sin terminar: solo cuentan los jugadores
    // de los dos equipos que ya jugaron ese partido.
    const restrictedTeamIds = restrictedMatchdayTeams.get(md)
    if (restrictedTeamIds) {
      const playerTeamId = playersInfoMap.get(score.player_id)?.team_id
      if (!playerTeamId || !restrictedTeamIds.has(playerTeamId)) continue
    }

    if (!playerPointsByMatchday.has(score.player_id)) {
      playerPointsByMatchday.set(score.player_id, new Map())
    }
    const current = playerPointsByMatchday.get(score.player_id)!.get(md) || 0
    playerPointsByMatchday.get(score.player_id)!.set(md, current + (score.total_points || 0))
  }

  const teamPlayersByMatchday = new Map<string, Map<number, TeamPlayerRow[]>>()
  const teamMatchdayLatestChange = new Map<string, Map<number, Date>>()

  for (const tp of teamPlayers) {
    const md = tp.matchday && tp.matchday > 0 ? tp.matchday : 0

    if (!teamPlayersByMatchday.has(tp.team_id)) teamPlayersByMatchday.set(tp.team_id, new Map())
    if (!teamPlayersByMatchday.get(tp.team_id)!.has(md)) teamPlayersByMatchday.get(tp.team_id)!.set(md, [])
    teamPlayersByMatchday.get(tp.team_id)!.get(md)!.push(tp)

    // Kamikaze: último guardado de la alineación ANTES del cierre del mercado,
    // solo en jornadas cuyo mercado ya ha cerrado.
    if (tp.created_at && md >= fantasyStart) {
      const created = new Date(tp.created_at)
      const close = matchdayToMarketClose.get(md)
      if (close && close.getTime() <= Date.now() && created <= close) {
        if (!teamMatchdayLatestChange.has(tp.team_id)) teamMatchdayLatestChange.set(tp.team_id, new Map())
        const currentLatest = teamMatchdayLatestChange.get(tp.team_id)!.get(md)
        if (!currentLatest || created > currentLatest) {
          teamMatchdayLatestChange.get(tp.team_id)!.set(md, created)
        }
      }
    }
  }

  // Jornadas que REALMENTE se han jugado (tienen puntuaciones en player_scores)
  const playedMatchdays = new Set<number>()
  for (const playerMds of playerPointsByMatchday.values()) {
    for (const md of playerMds.keys()) {
      if (md > 0 && !ignoredMatchdays.has(md)) playedMatchdays.add(md)
    }
  }
  const sortedPlayedMatchdays = Array.from(playedMatchdays).sort((a, b) => a - b)
  const maxPlayed =
    sortedPlayedMatchdays.length > 0 ? sortedPlayedMatchdays[sortedPlayedMatchdays.length - 1] : 1

  // Alineaciones guardadas para una jornada ignorada no cuentan: ni puntúan ni
  // sirven de once "anterior" para la siguiente.
  for (const matchdays of teamPlayersByMatchday.values()) {
    for (const md of ignoredMatchdays) matchdays.delete(md)
  }
  for (const changes of teamMatchdayLatestChange.values()) {
    for (const md of ignoredMatchdays) changes.delete(md)
  }

  // Auto-duplicar alineaciones para jornadas jugadas donde un equipo no tiene entradas.
  // Así los usuarios que no hicieron cambios tendrán sus 11 jugadores persistidos.
  for (const [teamId, matchdays] of teamPlayersByMatchday.entries()) {
    for (const playedMd of sortedPlayedMatchdays) {
      if (matchdays.has(playedMd)) continue // Ya tiene datos para esta jornada

      // Buscar la alineación más reciente anterior a esta jornada
      let activeMd = -1
      for (const savedMd of matchdays.keys()) {
        if (savedMd > 0 && savedMd <= playedMd && savedMd > activeMd) activeMd = savedMd
      }
      if (activeMd === -1) continue

      const prevPlayers = matchdays.get(activeMd) || []
      if (prevPlayers.length === 0) continue

      // Actualizar el mapa local para que el cálculo en memoria sea correcto
      // (La persistencia en base de datos ya la gestiona el cron carry_over_lineups())
      matchdays.set(playedMd, prevPlayers.map(tp => ({ ...tp, matchday: playedMd })))
    }
  }

  const { data: penaltiesData } = await supabase
    .from('penalties')
    .select('user_id, matchday, points, description')

  // Sesiones (solo desde el bloqueo de la primera jornada jugable)
  const firstDeadline = matchdayToDeadline.get(Number(fantasyStart))
  const lockTime =
    firstDeadline && !isNaN(firstDeadline.getTime())
      ? new Date(firstDeadline.getTime() - config.matchday_start_hours_before * 60 * 60 * 1000)
      : // Fallback robusto para evitar contar todas las sesiones históricas si falla el deadline
      new Date('2026-08-14T00:00:00.000Z')

  // Paginado: PostgREST corta cada respuesta en 1.000 filas y la tabla ya las
  // supera, así que una sola consulta dejaba sin contar parte de las aperturas.
  // Con la migración 044 el conteo se hace en la base de datos (una fila por
  // usuario en vez de miles de sesiones).
  let sessionCounts = await loadSessionCounts(supabase, lockTime.toISOString())
  if (!sessionCounts) {
    const { rows: sessionsData } = await fetchPaginated<{ user_id: string }>(
      supabase,
      'user_sessions',
      'user_id',
      q => q.gte('started_at', lockTime.toISOString())
    )
    sessionCounts = new Map<string, number>()
    for (const s of sessionsData ?? []) {
      sessionCounts.set(s.user_id, (sessionCounts.get(s.user_id) || 0) + 1)
    }
  }

  const { data: financeRows } = await supabase
    .from('profiles')
    .select('id, amount_paid, infraction_penalties')

  const financeByUser = new Map<string, { amount_paid: number; infraction_penalties: number }>()
  for (const f of financeRows ?? []) {
    financeByUser.set(f.id, {
      amount_paid: Number(f.amount_paid) || 0,
      infraction_penalties: Number(f.infraction_penalties) || 0,
    })
  }

  return {
    incomplete: false,
    config,
    fantasyStart,
    playersInfoMap,
    realTeamNames,
    playerPointsByMatchday,
    teamPlayersByMatchday,
    teamMatchdayLatestChange,
    matchdayToDeadline,
    matchdayToMarketClose,
    sortedPlayedMatchdays,
    maxPlayed,
    penalties: (penaltiesData ?? []) as SharedData['penalties'],
    sessionCounts,
    financeByUser,
    lastPlaceCount: new Map(),
    allScores,
    fixtureToMatchday,
    restrictedMatchdayTeams,
    playedRealTeamsByMatchday,
    postponedRealTeamsByMatchday,
    postponedFixtureIds,
    ignoredMatchdays,
  }
}

const isLineupSanction = (desc: string): boolean => {
  const d = (desc || '').toLowerCase()
  return (
    d.startsWith('jugador de') ||
    d.startsWith('exclusividad') ||
    d.startsWith('más de') ||
    d.startsWith('exceso jugadores') ||
    d.startsWith('presupuesto') ||
    d.startsWith('táctica') ||
    d.startsWith('tactica')
  )
}

/**
 * Clasificación de UNA división, calculada como si el resto de la liga no
 * existiera: la exclusividad, los podios y los últimos puestos solo miran a los
 * equipos que se pasan aquí.
 */
function computeDivisionStandings(
  division: DivisionId,
  teams: DivisionTeam[],
  membership: DivisionMembership,
  shared: SharedData,
  activeMatchday?: number | null
): UserStanding[] {
  if (teams.length === 0) return []

  const userTeamsMap = new Map<string, { teamId: string; teamName: string }[]>()
  for (const ut of teams) {
    if (!userTeamsMap.has(ut.user_id)) userTeamsMap.set(ut.user_id, [])
    userTeamsMap.get(ut.user_id)!.push({ teamId: ut.id, teamName: ut.name })
  }

  const userIds = Array.from(userTeamsMap.keys())
  const userIdSet = new Set(userIds)

  const teamIdToUserName = new Map<string, string>()
  for (const ut of teams) {
    teamIdToUserName.set(ut.id, userDisplayName(membership.profilesById.get(ut.user_id)))
  }

  const { fantasyStart, config, playersInfoMap, realTeamNames, playerPointsByMatchday } = shared

  const userPointsByMatchday = new Map<string, Map<number, number>>()
  const userChangesCount = new Map<string, number>()
  const userChangesPointsDiff = new Map<string, number>()
  const userSanctionCount = new Map<string, number>()
  const userMatchdaysFromTeamPlayers = new Map<string, Set<number>>()
  const userDefendersCount = new Map<string, number>()
  const userForwardsCount = new Map<string, number>()

  const mdHasDbPenalties = new Set(shared.penalties.map(p => {
    return typeof p.matchday === 'string' ? parseInt(p.matchday, 10) : (p.matchday as number)
  }))

  let prevStartersByTeam = new Map<string, string[]>()
  let prevSquadByTeam = new Map<string, string[]>()

  for (const md of shared.sortedPlayedMatchdays) {
    // Exclusividad: quién tenía a cada jugador en la jornada anterior. Solo se
    // construye con los equipos de ESTA división, así que un jugador alineado
    // por alguien de otra división nunca genera sanción aquí.
    const heldByOthersPrev = new Map<string, string[]>()
    for (const [otherTeamId, pids] of prevStartersByTeam.entries()) {
      const otherName = teamIdToUserName.get(otherTeamId) || 'otro usuario'
      for (const pid of pids) {
        if (!heldByOthersPrev.has(pid)) heldByOthersPrev.set(pid, [])
        heldByOthersPrev.get(pid)!.push(otherName)
      }
    }

    const currentStartersByTeam = new Map<string, string[]>()
    const currentSquadByTeam = new Map<string, string[]>()

    // Jornada con partido adelantado (o aplazado) sin terminar: solo se ha
    // jugado un partido suelto de ella, no la jornada completa. Las sanciones
    // (y la plantilla que cuenta como "anterior" para la exclusividad) solo
    // deben calcularse sobre una jornada resuelta del todo — si no, se estaría
    // sancionando o comparando plantillas de una jornada que técnicamente aún
    // no ha pasado para casi nadie. `restrictedMatchdayTeams` ya marca (con
    // sus claves) qué jornadas están en ese estado.
    const mdUnresolved = shared.restrictedMatchdayTeams.has(md)

    for (const [userId, userTeams] of userTeamsMap.entries()) {
      if (!userPointsByMatchday.has(userId)) userPointsByMatchday.set(userId, new Map())
      if (!userMatchdaysFromTeamPlayers.has(userId)) userMatchdaysFromTeamPlayers.set(userId, new Set())

      for (const team of userTeams) {
        if (mdUnresolved) continue

        const teamMatchdays = shared.teamPlayersByMatchday.get(team.teamId)
        if (!teamMatchdays) continue

        const players = teamMatchdays.get(md) || []
        if (players.length === 0) continue

        userMatchdaysFromTeamPlayers.get(userId)!.add(md)
        if (!userPointsByMatchday.get(userId)!.has(md)) userPointsByMatchday.get(userId)!.set(md, 0)

        const startersList: any[] = []

        for (const tp of players) {
          const points = playerPointsByMatchday.get(tp.player_id)?.get(md) ?? 0
          const pInfo = playersInfoMap.get(tp.player_id)
          const teamNameStr = pInfo?.team_id ? realTeamNames.get(pInfo.team_id) : 'equipo'

          const playerObj = {
            id: tp.player_id,
            puntos: points,
            position: tp.position || pInfo?.position || '',
            team_id: pInfo?.team_id,
            valor: pInfo?.precio ?? 0,
            team: { name: teamNameStr },
            is_starter: tp.is_starter,
          }

          if (tp.is_starter) {
            startersList.push(playerObj)
            const posCode = (playerObj.position || '').toLowerCase()
            if (posCode.includes('defender') || posCode === 'def') {
              userDefendersCount.set(userId, (userDefendersCount.get(userId) || 0) + 1)
            } else if (posCode.includes('forward') || posCode === 'fwd' || posCode.includes('del')) {
              userForwardsCount.set(userId, (userForwardsCount.get(userId) || 0) + 1)
            }
          }
        }

        currentStartersByTeam.set(team.teamId, startersList.map(s => s.id))
        currentSquadByTeam.set(team.teamId, players.map(p => p.player_id))

        const prevMine = new Set<string>(prevSquadByTeam.get(team.teamId) || [])

        // Un usuario no se sanciona a sí mismo por sus propios jugadores.
        const teamHeldByOthersPrev = new Map<string, string[]>()
        for (const [pid, owners] of heldByOthersPrev.entries()) {
          const otherOwners = owners.filter(name => name !== teamIdToUserName.get(team.teamId))
          if (otherOwners.length > 0) teamHeldByOthersPrev.set(pid, otherOwners)
        }

        const sanctionResult = applySanctionsToTeam(
          startersList,
          prevMine,
          teamHeldByOthersPrev,
          config,
          false, // Clasificacion is for past matchdays
          undefined,
          undefined,
          undefined,
          md === fantasyStart
        )

        startersList.forEach(s => {
          if (sanctionResult.zeroedPlayers.has(s.id)) s.puntos = 0
        })

        if (!mdHasDbPenalties.has(md) && sanctionResult.zeroedPlayers.size > 0) {
          const uniqueReasons = new Set(sanctionResult.zeroedPlayers.values())
          userSanctionCount.set(userId, (userSanctionCount.get(userId) || 0) + uniqueReasons.size)
        }

        const prevIds = prevStartersByTeam.get(team.teamId) || []
        const currentStarterIds = startersList.map(s => s.id)

        if (prevIds.length > 0) {
          const inIds = currentStarterIds.filter(id => !prevIds.includes(id))
          const outIds = prevIds.filter(id => !currentStarterIds.includes(id))
          const numChanges = Math.min(inIds.length, outIds.length)

          if (numChanges > 0) {
            let inPoints = 0
            for (let i = 0; i < numChanges; i++) {
              const starterObj = startersList.find(s => s.id === inIds[i])
              inPoints += starterObj ? (starterObj.puntos ?? 0) : 0
            }

            let outPoints = 0
            for (let i = 0; i < numChanges; i++) {
              outPoints += playerPointsByMatchday.get(outIds[i])?.get(md) ?? 0
            }

            if (md > fantasyStart) {
              userChangesPointsDiff.set(userId, (userChangesPointsDiff.get(userId) || 0) + (inPoints - outPoints))
              userChangesCount.set(userId, (userChangesCount.get(userId) || 0) + numChanges)
            }
          }
        }

        const mdPoints = startersList.reduce((sum, s) => sum + s.puntos, 0)
        userPointsByMatchday.get(userId)!.set(md, userPointsByMatchday.get(userId)!.get(md)! + mdPoints)
      }
    }

    // Si esta jornada no está resuelta del todo, nadie ha "jugado" todavía a
    // estos efectos: se conserva la plantilla anterior de todos los equipos,
    // para que la cadena de exclusividad no se rompa cuando la jornada se
    // complete de verdad.
    if (mdUnresolved) {
      for (const [teamId, starters] of prevStartersByTeam.entries()) {
        if (!currentStartersByTeam.has(teamId)) currentStartersByTeam.set(teamId, starters)
      }
      for (const [teamId, squad] of prevSquadByTeam.entries()) {
        if (!currentSquadByTeam.has(teamId)) currentSquadByTeam.set(teamId, squad)
      }
    }

    prevStartersByTeam = currentStartersByTeam
    prevSquadByTeam = currentSquadByTeam
  }

  // Restar las SANCIONES (tabla penalties) para mostrar puntos NETOS por jornada.
  for (const pen of shared.penalties) {
    const uid = pen.user_id
    const md = typeof pen.matchday === 'string' ? parseInt(pen.matchday, 10) : (pen.matchday as number)
    const pts = typeof pen.points === 'string' ? parseFloat(pen.points) : (pen.points as number)
    if (!uid || !userIdSet.has(uid) || !md || md < fantasyStart) continue
    if (shared.ignoredMatchdays.has(md)) continue

    // Incrementar el contador total de sanciones para este usuario
    userSanctionCount.set(uid, (userSanctionCount.get(uid) || 0) + 1)

    // Si es una sanción de alineación, la ignoramos porque ya la hemos calculado y restado en JS
    if (isLineupSanction(pen.description || '')) continue

    const userMap = userPointsByMatchday.get(uid)
    if (!userMap || !userMap.has(md)) continue
    userMap.set(md, (userMap.get(md) || 0) - (pts || 0))
  }

  // Podios y colistas: dentro de la división, nunca contra toda la liga.
  const podiumCount = new Map<string, number>()
  const bottomCount = new Map<string, number>()

  let winCount = 3
  let loseCount = 3
  if (division === 1) {
    winCount = config.div1_win_percent ?? 3
    loseCount = config.div1_lose_percent ?? 3
  } else if (division === 2) {
    winCount = config.div2_win_percent ?? 3
    loseCount = config.div2_lose_percent ?? 3
  } else if (division === 3) {
    winCount = config.div3_win_percent ?? 3
    loseCount = config.div3_lose_percent ?? 3
  }

  const participantsByMatchday = new Map<number, { userId: string; points: number }[]>()
  for (const [userId, pointsMap] of userPointsByMatchday.entries()) {
    for (const [md, pts] of pointsMap.entries()) {
      if (md < fantasyStart) continue
      if (!participantsByMatchday.has(md)) participantsByMatchday.set(md, [])
      participantsByMatchday.get(md)!.push({ userId, points: pts })
    }
  }

  for (const [, participants] of participantsByMatchday.entries()) {
    const maxPoints = participants.reduce((max, p) => Math.max(max, p.points), 0)
    if (maxPoints <= 0) continue

    const sorted = [...participants].sort((a, b) => b.points - a.points)

    // Contar ganadores (podios)
    const winners = sorted.slice(0, winCount)
    for (const p of winners) {
      podiumCount.set(p.userId, (podiumCount.get(p.userId) || 0) + 1)
    }

    // Contar colistas y bacona (último)
    if (sorted.length > winCount) {
      const losers = sorted.slice(winCount).slice(-loseCount)
      for (const p of losers) {
        bottomCount.set(p.userId, (bottomCount.get(p.userId) || 0) + 1)
      }
      const absoluteLast = sorted[sorted.length - 1]
      if (absoluteLast) {
        const lastPlaceCountMap = shared.lastPlaceCount || new Map<string, number>()
        lastPlaceCountMap.set(absoluteLast.userId, (lastPlaceCountMap.get(absoluteLast.userId) || 0) + 1)
        shared.lastPlaceCount = lastPlaceCountMap
      }
    }
  }

  const userKamikazeMinutes = new Map<string, number[]>()
  for (const [userId, userTeams] of userTeamsMap.entries()) {
    const minutesBeforeArr: number[] = []
    for (const team of userTeams) {
      const latestChanges = shared.teamMatchdayLatestChange.get(team.teamId)
      if (!latestChanges) continue
      for (const [md, latestCreated] of latestChanges.entries()) {
        if (shared.ignoredMatchdays.has(md)) continue
        const close = shared.matchdayToMarketClose.get(md)
        if (close && latestCreated.getTime() <= close.getTime()) {
          const diffMins = (close.getTime() - latestCreated.getTime()) / (1000 * 60)
          minutesBeforeArr.push(diffMins)
        }
      }
    }
    userKamikazeMinutes.set(userId, minutesBeforeArr)
  }

  // Calcular pagos por jornada dinámicamente para evitar desfases de la base de datos
  const userMatchdayPaymentsTotal = new Map<string, number>()
  const payWinner = config.pay_winner ?? 0
  const payLoser = config.pay_loser ?? 2
  const payRest = config.pay_rest ?? 1

  // Indexar puntuaciones de la jornada activa para búsquedas O(1)
  const activeScoresByPlayer = new Map<string, { total_points: number, minutes_played: number }>()
  if (activeMatchday) {
    for (const s of shared.allScores) {
      if (s.fixture_id && shared.postponedFixtureIds.has(s.fixture_id)) continue
      let md: number | undefined = s.matchday && s.matchday > 0 ? s.matchday : undefined
      if (!md && s.fixture_id) md = shared.fixtureToMatchday.get(s.fixture_id)
      if (md === activeMatchday) {
        activeScoresByPlayer.set(s.player_id, {
          total_points: s.total_points || 0,
          minutes_played: s.minutes_played || 0
        })
      }
    }
  }

  for (const md of shared.sortedPlayedMatchdays) {
    const participants: { userId: string; points: number }[] = []

    for (const [userId, pointsMap] of userPointsByMatchday.entries()) {
      if (pointsMap.has(md)) {
        const userTeams = userTeamsMap.get(userId) || []
        let hasLineup = false
        for (const team of userTeams) {
          const teamMatchdays = shared.teamPlayersByMatchday.get(team.teamId)
          if (teamMatchdays && teamMatchdays.has(md) && (teamMatchdays.get(md) || []).length > 0) {
            hasLineup = true
            break
          }
        }
        if (hasLineup) {
          participants.push({ userId, points: pointsMap.get(md) || 0 })
        }
      }
    }

    if (participants.length === 0) continue

    const sorted = [...participants].sort((a, b) => b.points - a.points)

    const winners = sorted.slice(0, winCount)
    const losers = sorted.length > winCount ? sorted.slice(winCount).slice(-loseCount) : []

    const winnersSet = new Set(winners.map(w => w.userId))
    const losersSet = new Set(losers.map(l => l.userId))

    for (const p of sorted) {
      let cost = payRest
      if (winnersSet.has(p.userId)) {
        cost = payWinner
      } else if (losersSet.has(p.userId)) {
        cost = payLoser
      }
      userMatchdayPaymentsTotal.set(p.userId, (userMatchdayPaymentsTotal.get(p.userId) || 0) + cost)
    }
  }

  const result: UserStanding[] = userIds.map(userId => {
    const profile = membership.profilesById.get(userId)
    const pointsMap = userPointsByMatchday.get(userId) || new Map<number, number>()
    const teamPlayerMatchdays = userMatchdaysFromTeamPlayers.get(userId) || new Set<number>()

    let totalPoints = 0
    for (const [md, pts] of pointsMap.entries()) {
      if (md > 0) totalPoints += pts
    }

    const matchesPlayed = teamPlayerMatchdays.size
    const averagePoints = matchesPlayed > 0 ? Math.round((totalPoints / matchesPlayed) * 10) / 10 : 0

    const sortedMatchdays = Array.from(teamPlayerMatchdays).sort((a, b) => b - a)

    const last3Matchdays = sortedMatchdays.slice(0, 3)
    const last3Points = last3Matchdays.reduce((sum, md) => sum + (pointsMap.get(md) || 0), 0)
    const last3Avg = last3Matchdays.length > 0 ? Math.round((last3Points / last3Matchdays.length) * 10) / 10 : 0

    // La tendencia clasificatoria se calcula al final, cuando ya se conocen
    // los puntos de todos los usuarios de la división.
    const last5Trend: 'up' | 'down' | 'stable' = 'stable'

    let bestMatchdayPoints = 0
    let bestMatchday = 0
    for (const [md, pts] of pointsMap.entries()) {
      if (pts > bestMatchdayPoints) {
        bestMatchdayPoints = pts
        bestMatchday = md
      }
    }

    let minMinutes = Infinity
    for (const m of userKamikazeMinutes.get(userId) || []) {
      if (m < minMinutes) minMinutes = m
    }

    // Saldo: Saldo Inicial (Virtual) - amount_paid (perder/no ganar) - infraction_penalties (sanciones)
    const dynamicAmountPaid = userMatchdayPaymentsTotal.get(userId) || 0
    const dynamicInfractionPenalties = (userSanctionCount.get(userId) || 0) * (config.infraction_penalty_cost ?? 3)
    const saldo = (config.starting_balance ?? 40) - dynamicAmountPaid - dynamicInfractionPenalties

    // Calcular puntos y jugadores que ya jugaron en la jornada activa
    let activeMatchdayPoints: number | null = null
    let activeMatchdayPlayed = 0
    let activeMatchdayTotal = 0

    if (activeMatchday && activeMatchday >= fantasyStart && !shared.ignoredMatchdays.has(activeMatchday)) {
      // Si la jornada activa tiene un partido adelantado sin resolver, de
      // momento solo han jugado (o están jugando) los dos equipos reales de
      // ese partido: el "X/11" debe contar solo esos titulares, igual que
      // hace la página Jornada con restrictedTeamIds.
      const restrictedRealTeamIds = shared.restrictedMatchdayTeams.get(activeMatchday)

      const userTeams = userTeamsMap.get(userId) || []
      for (const team of userTeams) {
        const teamMatchdays = shared.teamPlayersByMatchday.get(team.teamId)
        if (teamMatchdays) {
          const availableMds = Array.from(teamMatchdays.keys()).filter(m => m <= activeMatchday)
          if (availableMds.length > 0) {
            const targetMd = Math.max(...availableMds)
            const players = teamMatchdays.get(targetMd) || []
            let starters = players.filter(tp => tp.is_starter)
            if (restrictedRealTeamIds) {
              starters = starters.filter(tp => {
                const realTeamId = shared.playersInfoMap.get(tp.player_id)?.team_id
                return realTeamId && restrictedRealTeamIds.has(realTeamId)
              })
            }

            if (starters.length > 0) {
              const playedTeamsInMd = shared.playedRealTeamsByMatchday.get(activeMatchday)
              const postponedTeamsInMd = shared.postponedRealTeamsByMatchday.get(activeMatchday)
              activeMatchdayPoints = activeMatchdayPoints || 0
              activeMatchdayTotal += starters.length
              for (const tp of starters) {
                const pScore = activeScoresByPlayer.get(tp.player_id)
                const realTeamId = shared.playersInfoMap.get(tp.player_id)?.team_id
                const isPostponedTeam = !!(realTeamId && postponedTeamsInMd?.has(realTeamId) && !playedTeamsInMd?.has(realTeamId))
                const teamPlayed = !!(realTeamId && playedTeamsInMd?.has(realTeamId))
                if (pScore) {
                  activeMatchdayPoints += pScore.total_points
                }
                if (!isPostponedTeam && ((pScore && pScore.minutes_played > 0) || teamPlayed)) {
                  activeMatchdayPlayed++
                }
              }
            }
          }
        }
      }
    }

    return {
      user_id: userId,
      user_name: userDisplayName(profile),
      division,
      total_points: totalPoints,
      average_points: averagePoints,
      matches_played: matchesPlayed,
      last_3_jornadas_avg: last3Avg,
      last_5_trend: last5Trend,
      best_change_score: 0,
      total_changes: userChangesCount.get(userId) || 0,
      successful_changes: 0,
      change_impact_points: userChangesPointsDiff.get(userId) || 0,
      podium_finishes: podiumCount.get(userId) || 0,
      bottom_finishes: bottomCount.get(userId) || 0,
      last_place_finishes: shared.lastPlaceCount?.get(userId) || 0,
      current_position: 0,
      previous_position: 0,
      position_change: 0,
      teams_count: userTeamsMap.get(userId)?.length || 0,
      best_matchday_points: bestMatchdayPoints,
      best_matchday: bestMatchday,
      sanctioned_matchdays: userSanctionCount.get(userId) ?? 0,
      kamikaze_score: minMinutes === Infinity ? 999999 : minMinutes,
      app_opens: shared.sessionCounts.get(userId) || 0,
      total_defenders: userDefendersCount.get(userId) || 0,
      total_forwards: userForwardsCount.get(userId) || 0,
      saldo,
      active_matchday_points: activeMatchdayPoints !== null ? Math.round(activeMatchdayPoints * 10) / 10 : null,
      active_matchday_played: activeMatchdayPlayed,
      active_matchday_total: activeMatchdayTotal,
      matchday_points: Object.fromEntries(Array.from(pointsMap.entries()).map(([k, v]) => [k, Math.round(v * 10) / 10])),
    }
  })

  // ── Tendencia clasificatoria ─────────────────────────────────────────────
  // Compara la posición del usuario en la clasificación acumulada de SU
  // división ahora con la que tenía hace TREND_WINDOW jornadas jugadas.
  // Subir/bajar menos de TREND_THRESHOLD puestos se considera "se mantiene".
  const TREND_WINDOW = 3
  const TREND_THRESHOLD = 2
  const trendMds = shared.sortedPlayedMatchdays.filter(md => md >= fantasyStart)

  if (trendMds.length >= 2) {
    const positionsAfter = (uptoMd: number): Map<string, number> => {
      const totals = userIds
        .map(id => {
          let t = 0
          for (const [md, pts] of userPointsByMatchday.get(id) || new Map<number, number>()) {
            if (md > 0 && md <= uptoMd) t += pts
          }
          return { id, t: Math.round(t * 10) / 10 }
        })
        .sort((a, b) => b.t - a.t)
      const pos = new Map<string, number>()
      totals.forEach((x, i) => {
        const prev = totals[i - 1]
        // Empatados comparten puesto
        pos.set(x.id, i > 0 && prev.t === x.t ? pos.get(prev.id)! : i + 1)
      })
      return pos
    }

    const lastMd = trendMds[trendMds.length - 1]
    const pastMd = trendMds[Math.max(0, trendMds.length - 1 - TREND_WINDOW)]
    const windowSize = trendMds.indexOf(lastMd) - trendMds.indexOf(pastMd)
    const nowPos = positionsAfter(lastMd)
    const pastPos = positionsAfter(pastMd)

    for (const s of result) {
      const to = nowPos.get(s.user_id)
      const from = pastPos.get(s.user_id)
      if (to == null || from == null) continue
      const gained = from - to
      s.last_5_trend = gained >= TREND_THRESHOLD ? 'up' : gained <= -TREND_THRESHOLD ? 'down' : 'stable'
      s.trend_positions = { from, to, window: windowSize }
    }
  }

  return result
}

/**
 * Clasificación de una división (`1|2|3`) o de todas a la vez (`0` / `null`).
 *
 * En la vista conjunta cada división se calcula POR SEPARADO y después se
 * mezclan los resultados: los puntos de un usuario son siempre los mismos que
 * ve en la tabla de su división. No existe ningún camino que calcule sanciones
 * mezclando divisiones.
 */
export async function getStandings(supabase: any, division?: number | null, activeMatchday?: number | null): Promise<StandingsResult> {
  const [membership, shared] = await Promise.all([
    loadDivisionMembership(supabase),
    loadSharedData(supabase),
  ])

  if (shared.incomplete) {
    return { standings: [], lastPlayedMatchday: 1, incomplete: true }
  }

  const standings: UserStanding[] = []
  for (const d of divisionsToCompute(division)) {
    standings.push(...computeDivisionStandings(d, membership.teamsByDivision.get(d) ?? [], membership, shared, activeMatchday))
  }

  standings.sort(compareStandings)
  standings.forEach((standing, index) => {
    standing.current_position = index + 1
  })

  return { standings, lastPlayedMatchday: shared.maxPlayed, incomplete: false }
}
