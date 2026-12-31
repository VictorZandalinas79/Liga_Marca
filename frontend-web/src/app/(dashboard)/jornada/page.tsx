'use client'

import { useEffect, useState, useRef, useCallback, useMemo, Fragment } from 'react'
import { Teko } from 'next/font/google'
import { createClient } from '@/lib/supabase/client'
import { Card, CardContent } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Medal, Users, ChevronLeft, ChevronRight, ChevronDown, ChevronUp, Radio, X, TrendingUp, Search, AlertTriangle, Printer, FileSpreadsheet, ArrowLeft, ArrowRight, Euro } from 'lucide-react'
import { MetricBreakdown } from '@/components/metric-breakdown'
import { applySanctionsToTeam } from '@/lib/infractions'
import { isDivisionId, loadDivisionMembership } from '@/lib/divisions'
import { useLeagueConfig } from '@/lib/league-config'
import { withoutIgnoredFixtures } from '@/lib/ignored-matchdays'
import { advancedOnlyTeamIds, hideSanctionsForMatchday, type FixtureLite } from '@/lib/locked-teams-core'
import { fetchLivePenalties } from '@/lib/live-penalties-client'
import { getMatchPhoto, swapToOriginalPhoto } from '@/lib/match-photo'
import { resolveShirtNumber } from '@/lib/shirt-number'
import { PrintView } from './PrintView'

// Puntos redondeados a 1 decimal en décimas enteras (evita errores de coma flotante)
// Tipografía de dorsal de camiseta para las filas de jugadores
const jerseyFont = Teko({ subsets: ['latin'], weight: '700' })

const toTenths = (n?: number | null) => Math.round((n || 0) * 10)

/**
 * Orden de la jornada: más puntos primero. En caso de empate gana quien tenga
 * el jugador con más puntos; si persiste, el segundo que más puntúa, y así
 * sucesivamente.
 */
function compareTeamsByPoints(a: UserTeam, b: UserTeam): number {
  const diff = toTenths(b.puntos_totales) - toTenths(a.puntos_totales)
  if (diff !== 0) return diff
  const pa = a.jugadores.map(p => toTenths(p.puntos)).sort((x, y) => y - x)
  const pb = b.jugadores.map(p => toTenths(p.puntos)).sort((x, y) => y - x)
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const d = (pb[i] ?? 0) - (pa[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
}

function formatPlayerName(name: string | undefined | null) {
  if (!name) return ''
  const trimmed = name.trim()
  if (trimmed.length > 12 && trimmed.includes(' ')) {
    const parts = trimmed.split(' ')
    if (parts.length >= 2) {
      return `${parts[0].charAt(0).toUpperCase()}. ${parts.slice(1).join(' ')}`
    }
  }
  return trimmed
}

interface Player {
  id: string
  first_name: string
  last_name: string
  short_name: string
  position: string
  photo?: string
  shirt_number?: number
  puntos?: number
  valor?: number
  is_starter?: boolean
  is_captain?: boolean
  team_id?: string
  team?: { name: string; logo_url?: string }
  hasPlayed?: boolean
  isPlaying?: boolean
  hasSubstitutionWarning?: boolean
  hasMaxTeamWarning?: boolean
  replacedPlayer?: { id: string; short_name?: string; first_name?: string; photo?: string; team?: { name?: string; logo_url?: string } } | null
  originalPuntos?: number
  sanctionReason?: string
}

interface ChangeItem {
  inPlayer: { id: string; short_name?: string; first_name?: string; position?: string; photo?: string } | null
  outPlayer: { id: string; short_name?: string; first_name?: string; position?: string; photo?: string } | null
}

interface UserTeam {
  team_id: string
  user_id: string
  user_name: string
  team_name: string
  created_at: string
  jugadores: Player[]
  puntos_totales: number
  valor_total: number
  posicion?: number
  changes: ChangeItem[]
  hasBudgetWarning?: boolean
  hasTacticsWarning?: boolean
}

interface PlayerScoreItem {
  player_id: string
  total_points: number
}

interface MatchdayInfo {
  matchday: number       // número de jornada para mostrar (momentos remapeados)
  momento?: string
  rawMatchday: number | null  // fixtures.matchday real (null para fases/momentos)
  fixtureIds: string[]
  start_time: string
  end_time: string
  started: boolean
  live: boolean
}

// Duración aproximada de un partido (90' + descanso + añadido) para considerar
// una jornada "en directo" desde su primer partido hasta que acaba el último.
const MATCH_DURATION_MS = 2.5 * 60 * 60 * 1000

// La jornada se hace visible (y se bloquean los cambios) 1 hora antes del
// primer partido. Durante esa hora ya se ven los 11 de cada usuario.
const LOCK_LEAD_MS = 60 * 60 * 1000

type LineupRow = {
  team_id: string
  player_id: string
  is_starter: boolean
  is_captain: boolean
  matchday: number
  replaced_player_id: string | null
  position: string | null
}

const LINEUP_COLUMNS = 'team_id, player_id, is_starter, is_captain, matchday, replaced_player_id, position'

/**
 * Alineaciones de la jornada `matchday` y de la anterior para cada equipo: la
 * última guardada con jornada <= matchday (`current`) y la última con jornada
 * < matchday (`prev`).
 *
 * Antes se pedían todas las jornadas de todos los equipos de la división en dos
 * consultas (~190 KB cada una, y cortadas en 1.000 filas por PostgREST) en cada
 * refresco de 45 s. carry_over_lineups rellena todas las jornadas, así que casi
 * siempre basta con las dos últimas; solo un equipo sin filas en esa ventana
 * baja a buscar más atrás.
 */
async function fetchLineupWindow(
  supabase: ReturnType<typeof createClient>,
  teamIds: string[],
  matchday: number
): Promise<{ current: LineupRow[]; prev: LineupRow[] }> {
  const fetchAll = async (ids: string[], from: number | null, to: number) => {
    const rows: LineupRow[] = []
    const pageSize = 1000
    for (let offset = 0; ; offset += pageSize) {
      let query = supabase.from('team_players').select(LINEUP_COLUMNS).in('team_id', ids).lte('matchday', to)
      if (from !== null) query = query.gte('matchday', from)
      const { data, error } = await query
        .order('matchday', { ascending: false })
        .order('team_id', { ascending: true })
        .order('player_id', { ascending: true })
        .range(offset, offset + pageSize - 1)
      if (error || !data) return rows
      rows.push(...(data as LineupRow[]))
      if (data.length < pageSize) return rows
    }
  }

  const rows = await fetchAll(teamIds, matchday - 1, matchday)

  const latestMd = (source: LineupRow[], below: number) => {
    const map = new Map<string, number>()
    for (const r of source) {
      if (r.matchday > below) continue
      const cur = map.get(r.team_id)
      if (cur === undefined || r.matchday > cur) map.set(r.team_id, r.matchday)
    }
    return map
  }

  // En la ventana [matchday-1, matchday] la actual siempre se resuelve si el
  // equipo tiene alguna fila; la anterior solo si tiene la de matchday-1.
  const currentMd = latestMd(rows, matchday)
  const prevMd = latestMd(rows, matchday - 1)
  const missing = teamIds.filter(id => !prevMd.has(id))

  let older: LineupRow[] = []
  if (missing.length > 0) {
    older = await fetchAll(missing, null, matchday - 2)
    const olderMd = latestMd(older, matchday - 2)
    for (const id of missing) {
      const md = olderMd.get(id)
      if (md === undefined) continue
      prevMd.set(id, md)
      if (!currentMd.has(id)) currentMd.set(id, md)
    }
  }

  const all = older.length > 0 ? [...rows, ...older] : rows
  return {
    current: all.filter(r => r.matchday === currentMd.get(r.team_id)),
    prev: all.filter(r => r.matchday === prevMd.get(r.team_id)),
  }
}

export default function JornadaPage() {
  const config = useLeagueConfig()
  const [loading, setLoading] = useState(true)
  const [selectedMatchday, setSelectedMatchday] = useState<number>(0)
  const [availableMatchdays, setAvailableMatchdays] = useState<MatchdayInfo[]>([])
  const [userTeams, setUserTeams] = useState<UserTeam[]>([])
  const [sortBy, setSortBy] = useState<'sistema' | 'valor' | 'puntos' | 'promedio'>('puntos')
  const [showEquipos, setShowEquipos] = useState(false)
  const [showSanciones, setShowSanciones] = useState(false)
  const [modalPlayer, setModalPlayer] = useState<Record<string, any> | null>(null)
  const [modalLoading, setModalLoading] = useState(false)
  const [searchInputValue, setSearchInputValue] = useState('')
  const [searchQuery, setSearchQuery] = useState('')
  const [selectedRealTeamIds, setSelectedRealTeamIds] = useState<string[]>([])
  const [minPrice, setMinPrice] = useState<string>('')
  const [maxPrice, setMaxPrice] = useState<string>('')
  const [searchActiveIndex, setSearchActiveIndex] = useState(0)

  // Búsqueda fluida en tiempo real con debounce (~250ms) para móviles, tablets y teclados virtuales
  useEffect(() => {
    const trimmed = searchInputValue.trim()
    const timer = setTimeout(() => {
      setSearchQuery(trimmed)
      setSearchActiveIndex(0)
    }, 250)

    return () => clearTimeout(timer)
  }, [searchInputValue])
  const [currentUserId, setCurrentUserId] = useState<string | null>(null)
  const [matchdayInfractions, setMatchdayInfractions] = useState<any[]>([])
  const [selectedDivision, setSelectedDivision] = useState<number | null>(null)
  const [currentUserDivision, setCurrentUserDivision] = useState<number | null>(null)
  const [matchdayWinners, setMatchdayWinners] = useState<Set<string>>(new Set())
  const [matchdayLosers, setMatchdayLosers] = useState<Set<string>>(new Set())
  const [expandedTableTeamId, setExpandedTableTeamId] = useState<string | null>(null)
  const [allFixturesLite, setAllFixturesLite] = useState<FixtureLite[]>([])
  const supabase = createClient()
  const teamRefs = useRef<Record<string, HTMLDivElement | null>>({})
  const playerRefs = useRef<Record<string, HTMLDivElement | null>>({})
  const userTeamsCache = useRef<Map<string, { timestamp: number; teams: UserTeam[]; winners: Set<string>; losers: Set<string> }>>(new Map())

  const openPlayerStats = async (playerId: string, providedSanctionReason?: string) => {
    setModalLoading(true)
    setModalPlayer({})

    const info = availableMatchdays.find(m => m.matchday === selectedMatchday)

    const { data: playerData } = await supabase.from('players').select('*').eq('id', playerId).single()

    let scoresData: Record<string, any> | null = null
    // Por fixture_id primero: player_scores.matchday puede estar a null (ver loadUserTeamsForMatchday)
    if (info?.fixtureIds?.length) {
      const { data } = await supabase.from('player_scores').select('*').eq('player_id', playerId).in('fixture_id', info.fixtureIds).limit(1).maybeSingle()
      scoresData = data
    }
    if (!scoresData && info?.rawMatchday) {
      const { data } = await supabase.from('player_scores').select('*').eq('player_id', playerId).eq('matchday', info.rawMatchday).limit(1).maybeSingle()
      scoresData = data
    }

    setModalPlayer({ ...(playerData || {}), ...(scoresData || {}), sanctionReason: providedSanctionReason })
    setModalLoading(false)
  }

  // Obtener todas las jornadas disponibles (ya empezadas: en directo o finalizadas)
  const fetchMatchdays = async () => {
    if (!config._isLoaded) return
    const { data: fixturesRaw } = await supabase
      .from('fixtures')
      .select('id, matchday, momento, start_time, status, home_team_id, away_team_id')
      .order('start_time', { ascending: true })

    if (!fixturesRaw) {
      setLoading(false)
      return
    }
    // Las jornadas ignoradas (Admin) no existen para el juego: ni se listan ni
    // cuentan en el orden del calendario.
    const fixtures = withoutIgnoredFixtures(fixturesRaw, config.ignored_matchdays)

    setAllFixturesLite(fixtures as unknown as FixtureLite[])

    // Calcular el matchday numérico máximo
    const numericMatchdays = fixtures
      .filter(f => f.matchday && f.matchday > 0)
      .map(f => f.matchday as number)
    const maxNumericMatchday = numericMatchdays.length > 0 ? Math.max(...numericMatchdays) : 0

    // Agrupar por matchday/momento, guardando los fixture_ids de cada grupo
    const matchdaysMap = new Map<string, {
      matchday: number | string
      momento: string | null
      rawMatchday: number | null
      fixtureIds: string[]
      starts: number[]
    }>()

    for (const fixture of fixtures) {
      const isNumeric = fixture.matchday && fixture.matchday > 0
      const momentoName = fixture.momento || 'Unknown'
      const key = isNumeric ? `md-${fixture.matchday}` : `momento-${momentoName}`

      if (!matchdaysMap.has(key)) {
        matchdaysMap.set(key, {
          matchday: isNumeric ? (fixture.matchday as number) : momentoName,
          momento: fixture.momento,
          rawMatchday: isNumeric ? (fixture.matchday as number) : null,
          fixtureIds: [],
          starts: [],
        })
      }
      const g = matchdaysMap.get(key)!
      g.fixtureIds.push(fixture.id)
      g.starts.push(new Date(fixture.start_time).getTime())
    }

    const now = Date.now()

    const toInfo = (g: ReturnType<typeof matchdaysMap.get> & object, displayNumber: number): MatchdayInfo => {
      const first = Math.min(...g.starts)
      const last = Math.max(...g.starts)
      // Visible cuando se bloquean los cambios (según configuración de liga)
      const firstDate = new Date(first)
      const day = firstDate.getDay()
      const isMidweek = day === 2 || day === 3 || day === 4
      const hoursBefore = isMidweek
        ? (config.matchday_start_hours_before_midweek ?? config.matchday_start_hours_before ?? 1)
        : (config.matchday_start_hours_before_weekend ?? config.matchday_start_hours_before ?? 1)
      const lockLeadMs = hoursBefore * 60 * 60 * 1000
      const started = now >= first - lockLeadMs
      // "En directo" solo mientras se esté jugando de verdad algún partido de
      // esta jornada. OJO: no basta con mirar [first, last] del grupo, porque
      // un adelantado/aplazado puede dejar semanas de hueco entre su fecha y
      // el resto de la jornada (p.ej. el adelantado de la J6 el 3 sept y el
      // resto el 15-17 sept) — en ese hueco (tramo de cambios) la jornada NO
      // está en directo, aunque now caiga entre first y last.
      const live = g.starts.some(s => now >= s && now <= s + MATCH_DURATION_MS)
      return {
        matchday: displayNumber,
        momento: g.momento ?? undefined,
        rawMatchday: g.rawMatchday,
        fixtureIds: g.fixtureIds,
        start_time: new Date(first).toISOString(),
        end_time: new Date(last).toISOString(),
        started,
        live,
      }
    }

    const groups = Array.from(matchdaysMap.values())

    // Jornadas numéricas (conservan su número)
    const numericInfos = groups
      .filter(g => g.rawMatchday != null)
      .sort((a, b) => (a.rawMatchday as number) - (b.rawMatchday as number))
      .map(g => toInfo(g, g.rawMatchday as number))

    // Momentos/fases especiales: se remapean a maxNumeric + 1, + 2, ...
    const momentoInfos = groups
      .filter(g => g.rawMatchday == null)
      .sort((a, b) => Math.min(...a.starts) - Math.min(...b.starts))
      .map((g, index) => toInfo(g, maxNumericMatchday + 1 + index))

    const allInfos = [...numericInfos, ...momentoInfos]

    // Solo mostramos jornadas que YA han empezado (en directo o finalizadas)
    // y que pertenezcan a la liga oficial (>= fantasy_starting_matchday).
    // Las futuras quedan ocultas hasta su primer partido.
    const startedInfos = allInfos.filter(m => m.started && (typeof m.matchday === 'number' ? m.matchday >= (config?.fantasy_starting_matchday ?? 1) : true))

    setAvailableMatchdays(startedInfos)

    if (startedInfos.length === 0) {
      setSelectedMatchday(0)
      setUserTeams([])
      setLoading(false)
      return
    }

    // Por defecto: la jornada que se está disputando ahora mismo (en directo,
    // la más alta si hay varias). Si no hay ninguna en directo -tramo de
    // cambios- se muestra la jornada anterior. "Anterior" no es simplemente
    // "la de número más alto que ya empezó": una jornada puede figurar como
    // "empezada" solo porque tiene un adelantado ya jugado (p.ej. la J6),
    // aunque el resto de esa jornada -y jornadas intermedias como la J4- no
    // se hayan disputado. En ese caso no hay que quedarse en la J6 por
    // defecto, sino en la última jornada realmente resuelta.
    const liveOnes = startedInfos.filter(m => m.live)
    let defaultMatchday: number
    if (liveOnes.length > 0) {
      defaultMatchday = liveOnes[liveOnes.length - 1].matchday
    } else {
      const fantasyStart = config?.fantasy_starting_matchday ?? 1
      const resolvedInfos = startedInfos.filter(m =>
        typeof m.matchday !== 'number' || !hideSanctionsForMatchday(fixtures as FixtureLite[], m.matchday, {
          startHoursBeforeMidweek: config.matchday_start_hours_before_midweek ?? config.matchday_start_hours_before ?? 1,
          startHoursBeforeWeekend: config.matchday_start_hours_before_weekend ?? config.matchday_start_hours_before ?? 1,
          endHoursAfter: config.matchday_end_hours_after ?? 2,
        }, fantasyStart)
      )
      defaultMatchday = resolvedInfos.length > 0
        ? resolvedInfos[resolvedInfos.length - 1].matchday
        : startedInfos[startedInfos.length - 1].matchday
    }

    setSelectedMatchday(defaultMatchday)
  }

  // Cargar equipos y jugadores de la jornada seleccionada
  const loadUserTeamsForMatchdayInner = async (matchday: number, silent = false, force = false) => {
    const cacheKey = `${matchday}-${selectedDivision ?? 'all'}`
    const nowMs = Date.now()
    const cached = userTeamsCache.current.get(cacheKey)
    const isLive = availableMatchdays.find(m => m.matchday === matchday)?.live ?? false
    const ttl = isLive ? 30_000 : 120_000

    if (!force && cached && nowMs - cached.timestamp < ttl) {
      setUserTeams(cached.teams)
      setMatchdayWinners(cached.winners)
      setMatchdayLosers(cached.losers)
      if (!silent) setLoading(false)
      return
    }

    if (!silent) setLoading(true)

    const info = availableMatchdays.find(m => m.matchday === matchday)

    // Fechas de creación de usuarios (para mostrar el nombre correcto)
    const { data: profiles } = await supabase.from('profiles').select('id, created_at, full_name, email, division')
    const createdDates = new Map<string, string>()
    profiles?.forEach(p => createdDates.set(p.id, p.created_at))
    const usersMap = new Map(profiles?.map(u => [u.id, u]) || [])

    // Equipos de la división seleccionada. Todo lo que viene después (alineaciones,
    // exclusividad, sanciones) se calcula solo sobre este conjunto, así que la
    // división queda aislada por completo.
    const membership = await loadDivisionMembership(supabase)
    const divisionTeams = isDivisionId(selectedDivision)
      ? membership.teamsByDivision.get(selectedDivision) ?? []
      : []

    const { data: userTeamsRaw } = await supabase
      .from('user_teams')
      .select('id, user_id, name, created_at')

    const divisionTeamIds = new Set(divisionTeams.map(t => t.id))
    const userTeamsData = (userTeamsRaw ?? []).filter(t => divisionTeamIds.has(t.id))

    if (!userTeamsData || userTeamsData.length === 0) {
      setUserTeams([])
      setLoading(false)
      return
    }

    userTeamsData.forEach(t => {
      if (!createdDates.has(t.user_id)) createdDates.set(t.user_id, t.created_at)
    })

    const teamIdsUser = userTeamsData.map(t => t.id)

    // Alineación de cada equipo en su última jornada registrada <= matchday, y
    // la de su última jornada < matchday (para detectar cambios)
    const { current: teamPlayersData, prev: prevAllData } = await fetchLineupWindow(supabase, teamIdsUser, matchday)

    if (teamPlayersData.length === 0) {
      setUserTeams([])
      setLoading(false)
      return
    }

    const playerIds = [...new Set(teamPlayersData.map(tp => tp.player_id))]

    // Lineup de la jornada ANTERIOR por equipo (para detectar cambios)
    const prevStartersByTeam = new Map<string, string[]>()
    const prevSquadByTeam = new Map<string, string[]>()
    prevAllData.forEach(tp => {
      if (!prevSquadByTeam.has(tp.team_id)) prevSquadByTeam.set(tp.team_id, [])
      prevSquadByTeam.get(tp.team_id)!.push(tp.player_id)
      
      if (tp.is_starter) {
        if (!prevStartersByTeam.has(tp.team_id)) prevStartersByTeam.set(tp.team_id, [])
        prevStartersByTeam.get(tp.team_id)!.push(tp.player_id)
      }
    })

    // Equipos reales que ya han jugado o están jugando en esta jornada
    const playedTeamIds = new Set<string>()
    const liveTeamIds = new Set<string>()
    const postponedFixtureIds = new Set<string>()
    if (info && info.fixtureIds.length > 0) {
      const now = Date.now()
      const { data: fixtureDetails } = await supabase
        .from('fixtures')
        .select('id, home_team_id, away_team_id, status, start_time, current_minute')
        .in('id', info.fixtureIds)
      fixtureDetails?.forEach(f => {
        const startTime = f.start_time ? new Date(f.start_time).getTime() : 0
        const statusLower = (f.status || '').toLowerCase()
        const isPostponed = statusLower === 'postponed' || statusLower === 'suspended' || statusLower === 'cancelled'
        
        // Si el partido está suspendido/aplazado/cancelado, NUNCA cuenta como terminado ni en juego:
        // los jugadores deben figurar como que aún no han jugado.
        if (isPostponed) {
          if (f.id) postponedFixtureIds.add(f.id)
          return
        }

        const isFinished = statusLower === 'finished' || statusLower === 'ft' || statusLower === 'completed'
        const matchEnded = isFinished || (startTime > 0 && startTime + MATCH_DURATION_MS < now)
        
        if (matchEnded) {
          if (f.home_team_id) playedTeamIds.add(f.home_team_id)
          if (f.away_team_id) playedTeamIds.add(f.away_team_id)
        } else {
          // Si no ha terminado, pero ya empezó o la API dice live
          const isLive = startTime > 0 && now >= startTime
          const statusLive = statusLower === 'live' || ['1h', '2h', 'ht', 'in play', 'playing'].includes(statusLower)
          const hasMin = f.current_minute !== undefined && f.current_minute !== null && f.current_minute > 0
          
          if (isLive || statusLive || hasMin) {
            if (f.home_team_id) liveTeamIds.add(f.home_team_id)
            if (f.away_team_id) liveTeamIds.add(f.away_team_id)
          }
        }
      })
    }

    // Si esta jornada tiene un partido adelantado y aún no ha cerrado el mercado
    // del resto de sus partidos, solo se muestran los jugadores de los dos
    // equipos del adelantado: es lo único disputado, y el resto del once se está
    // editando todavía. Al cerrar ese mercado se ven los 11 de cada usuario.
    const restrictedTeamIds = info && info.rawMatchday != null && allFixturesLite.length > 0
      ? advancedOnlyTeamIds(allFixturesLite, info.rawMatchday, {
          startHoursBeforeMidweek: config.matchday_start_hours_before_midweek ?? config.matchday_start_hours_before ?? 1,
          startHoursBeforeWeekend: config.matchday_start_hours_before_weekend ?? config.matchday_start_hours_before ?? 1,
          endHoursAfter: config.matchday_end_hours_after ?? 2,
        }, config.fantasy_starting_matchday ?? 1)
      : new Set<string>()

    // Obtener sanciones de la jornada anterior
    const prevMatchday = matchday - 1
    let prevPenalties: any[] = []
    if (prevMatchday >= 1) {
      const { data } = await supabase
        .from('penalties')
        .select('team_id, description, points')
        .eq('matchday', prevMatchday)
      prevPenalties = data || []
    }

    // Sanciones y avisos ocultos mientras la jornada no cuente como normal, igual
    // que en infractions.ts (canShowInfractionsForMatchday): con un adelantado,
    // hasta que cierra el mercado del resto; con un aplazado, hasta jugarla entera.
    const isInterleavedMatchday = !!(
      info && info.rawMatchday != null && allFixturesLite.length > 0 &&
      hideSanctionsForMatchday(allFixturesLite, info.rawMatchday, {
        startHoursBeforeMidweek: config.matchday_start_hours_before_midweek ?? config.matchday_start_hours_before ?? 1,
        startHoursBeforeWeekend: config.matchday_start_hours_before_weekend ?? config.matchday_start_hours_before ?? 1,
        endHoursAfter: config.matchday_end_hours_after ?? 2,
      }, config.fantasy_starting_matchday ?? 1)
    )

    // Datos de jugadores (incluye precio para el valor del equipo)
    const { data: playersData } = await supabase
      .from('players')
      .select('id, first_name, last_name, short_name, position, photo, shirt_number, team_id, precio')
      .in('id', playerIds)

    // Equipos reales (escudos)
    const realTeamIds = [...new Set(playersData?.map(p => p.team_id).filter(Boolean) || [])]
    const { data: teamsData } = await supabase
      .from('real_teams')
      .select('id, name, logo_url')
      .in('id', realTeamIds)
    const teamsMap = new Map(teamsData?.map(t => [t.id, t]) || [])

    // Puntos de la jornada por fixture_id, no por player_scores.matchday: esa
    // columna solo la rellena el sync desde la J5, y un adelantado sincronizado
    // antes (el de la J6) la tiene a null. Filtrando por matchday, en cuanto
    // entraran puntos del resto de la jornada se perderían los del adelantado.
    let scoresData: (PlayerScoreItem & { fixture_id?: string })[] | null = null
    if (info && info.fixtureIds.length > 0) {
      const res = await supabase
        .from('player_scores')
        .select('player_id, total_points, fixture_id')
        .in('fixture_id', info.fixtureIds)
        .in('player_id', playerIds)
      scoresData = res.data as (PlayerScoreItem & { fixture_id?: string })[] | null
    } else if (info && info.rawMatchday != null) {
      const res = await supabase
        .from('player_scores')
        .select('player_id, total_points, fixture_id')
        .eq('matchday', info.rawMatchday)
        .in('player_id', playerIds)
      scoresData = res.data as (PlayerScoreItem & { fixture_id?: string })[] | null
    }

    const playerPointsMap = new Map<string, number>()
    scoresData?.forEach(s => {
      if (s.fixture_id && postponedFixtureIds.has(s.fixture_id)) return
      playerPointsMap.set(s.player_id, (playerPointsMap.get(s.player_id) || 0) + (s.total_points || 0))
    })

    // Info de alineación por (team_id, player_id)
    const teamPlayersByTeam = new Map<string, typeof teamPlayersData>()
    for (const tp of teamPlayersData) {
      if (!teamPlayersByTeam.has(tp.team_id)) teamPlayersByTeam.set(tp.team_id, [])
      teamPlayersByTeam.get(tp.team_id)!.push(tp)
    }

    const playersById = new Map(playersData?.map(p => [p.id, p]) || [])

    // Jugadores que salieron o fueron sustituidos
    const allPrevIds = [...new Set(prevAllData.map(tp => tp.player_id))]
    const replacedIds = teamPlayersData.map(tp => tp.replaced_player_id).filter(Boolean) as string[]
    const outPlayerIds = [...new Set([...allPrevIds, ...replacedIds])].filter(id => !playerIds.includes(id))
    const allPlayersById = new Map(playersById)
    if (outPlayerIds.length > 0) {
      const { data: outPlayersData } = await supabase
        .from('players')
        .select('id, first_name, last_name, short_name, position, photo, shirt_number, team_id, precio')
        .in('id', outPlayerIds)
      outPlayersData?.forEach(p => allPlayersById.set(p.id, p))
    }

    const posLabel = (pos: string) => {
      const l = (pos || '').toLowerCase()
      if (l.includes('goalkeeper')) return 'POR'
      if (l.includes('defender')) return 'DEF'
      if (l.includes('midfielder')) return 'MED'
      return 'DEL'
    }

    const teams: UserTeam[] = []

    for (const ut of userTeamsData) {
      const user = usersMap.get(ut.user_id)
      const userName = user?.full_name || user?.email?.split('@')[0] || 'Usuario'
      const userCreatedAt = createdDates.get(ut.user_id) || new Date().toISOString()

      // Todos los usuarios con equipo aparecen en la jornada independientemente de cuándo se registraron

      let teamPlayers = teamPlayersByTeam.get(ut.id) || []
      if (teamPlayers.length === 0) continue
      if (restrictedTeamIds.size > 0) {
        teamPlayers = teamPlayers.filter(tp => {
          const p = playersById.get(tp.player_id)
          return p?.team_id && restrictedTeamIds.has(p.team_id)
        })
      }

      const jugadores: Player[] = teamPlayers.map(tp => {
        const p = playersById.get(tp.player_id)
        const teamObj = p ? teamsMap.get(p.team_id) : undefined
        return {
          id: tp.player_id,
          first_name: p?.first_name || '',
          last_name: p?.last_name || '',
          short_name: p?.short_name || '',
          // Posición congelada en la jornada guardada; si esa fila no tiene
          // snapshot (alineación previa a la congelación) cae a la del jugador.
          position: tp.position || p?.position || '',
          photo: p?.photo,
          shirt_number: resolveShirtNumber(tp.player_id, p?.shirt_number),
          team_id: p?.team_id,
          team: teamObj ? { name: teamObj.name, logo_url: teamObj.logo_url } : undefined,
          puntos: playerPointsMap.get(tp.player_id) ?? 0,
          valor: p?.precio ?? 0,
          is_starter: tp.is_starter || false,
          is_captain: tp.is_captain || false,
          hasPlayed: p?.team_id ? playedTeamIds.has(p.team_id) : false,
          isPlaying: p?.team_id ? liveTeamIds.has(p.team_id) : false,
        }
      })

      // Ordenar: titulares primero, luego por posición (POR, DEF, MED, DEL)
      const positionOrder: Record<string, number> = { POR: 0, DEF: 1, MED: 2, DEL: 3 }
      jugadores.sort((a, b) => {
        if (a.is_starter && !b.is_starter) return -1
        if (!a.is_starter && b.is_starter) return 1
        const posA = getPositionLabel(a.position)
        const posB = getPositionLabel(b.position)
        const orderA = positionOrder[posA] ?? 99
        const orderB = positionOrder[posB] ?? 99
        if (orderA !== orderB) return orderA - orderB
        return (b.puntos || 0) - (a.puntos || 0)
      })

      // 1. Build prevMine for this team
      // prevMine is now used in applySanctionsToTeam, but it needs to be the WHOLE squad.
      // So we will define prevMine later based on prevSquadByTeam.

      // 2. Build heldByOthersPrev for this matchday
      // heldByOthersPrev based on WHOLE squad
      const heldByOthersPrev = new Map<string, string[]>()
      for (const [otherTeamId, pids] of prevSquadByTeam.entries()) {
        if (otherTeamId !== ut.id) {
          const otherTeam = userTeamsData.find(t => t.id === otherTeamId)
          const otherProfile = profiles?.find(p => p.id === otherTeam?.user_id)
          const otherName = otherProfile?.full_name || otherProfile?.email?.split('@')[0] || 'otro usuario'
          pids.forEach(pid => {
            if (!heldByOthersPrev.has(pid)) heldByOthersPrev.set(pid, [])
            heldByOthersPrev.get(pid)!.push(otherName)
          })
        }
      }

      // 3. Apply sanctions
      const isLiveMatchday = info ? info.live || (info.started && Date.now() < new Date(info.end_time).getTime() + MATCH_DURATION_MS) : false;
      const starters = jugadores.filter(j => j.is_starter)
      const prevMine = new Set<string>(prevSquadByTeam.get(ut.id) || [])
      
      const prevTeamPenalties = prevPenalties.filter((p: any) => p.team_id === ut.id)
      const lineupPrevSet = new Set<string>(prevSquadByTeam.get(ut.id) || [])
      const zeroedPrevSet = new Set<string>()
      prevTeamPenalties.forEach((p: any) => {
        const desc = p.description || ''
        if (desc.startsWith("Jugador de ")) {
          const parts = desc.split(":")
          if (parts.length >= 2) {
            const playerName = parts[parts.length - 1].trim().toLowerCase()
            lineupPrevSet.forEach(pid => {
              const player = allPlayersById.get(pid)
              const name = player ? (player.short_name || player.first_name || '') : ''
              if (name.toLowerCase() === playerName) {
                zeroedPrevSet.add(pid)
              }
            })
          }
        }
      })

      let sanctionResult = { zeroedPlayers: new Map<string, string>() }
      
      if (!isInterleavedMatchday) {
        sanctionResult = applySanctionsToTeam(
          starters,
          prevMine,
          heldByOthersPrev,
          config,
          isLiveMatchday,
          prevTeamPenalties,
          lineupPrevSet,
          zeroedPrevSet,
          matchday === Math.max(1, config.fantasy_starting_matchday)
        )
      }

      // 4. Update points and set sanctionReason
      jugadores.forEach(j => {
        if (j.is_starter && sanctionResult.zeroedPlayers.has(j.id)) {
          j.originalPuntos = j.puntos
          j.puntos = 0
          j.sanctionReason = sanctionResult.zeroedPlayers.get(j.id)
        }
      })

      const puntos_totales = jugadores.reduce((sum, p) => sum + Math.round((p.puntos || 0) * 10) / 10, 0)
      const valor_total = jugadores.reduce((sum, p) => sum + (p.valor || 0), 0)

      // Usar replaced_player_id directamente de la base de datos para mostrar la miniatura
      jugadores.forEach(jug => {
        const tp = teamPlayers.find(t => t.player_id === jug.id)
        if (tp && tp.replaced_player_id) {
          jug.replacedPlayer = allPlayersById.get(tp.replaced_player_id) || null
        }
      })
      

      // Calcular warning de exceso de cambios visual
      let hasBudgetWarning = false
      let hasTacticsWarning = false

      if (!isInterleavedMatchday) {
        const prevIds = prevStartersByTeam.get(ut.id) || []
        const currentStarterIds = starters.map(j => j.id)
        const inIds = currentStarterIds.filter(id => !prevIds.includes(id))
        if (inIds.length > 3) {
          jugadores.forEach(jug => {
            if (inIds.includes(jug.id)) {
              jug.hasSubstitutionWarning = true
            }
          })
        }

        // Validar Presupuesto
        const valor_starters = starters.reduce((sum, p) => sum + (p.valor || 0), 0)
        hasBudgetWarning = valor_starters > config.budget_limit

        // Validar Táctica
        const counts = { GK: 0, DEF: 0, MID: 0, FWD: 0 }
        starters.forEach(p => {
          const posLower = (p.position || '').toLowerCase()
          let code = 'MID'
          if (posLower.includes('goalkeeper') || posLower === 'gk') code = 'GK'
          else if (posLower.includes('defender') || posLower === 'def') code = 'DEF'
          else if (posLower.includes('midfielder') || posLower === 'mid') code = 'MID'
          else if (posLower.includes('forward') || posLower === 'fwd') code = 'FWD'
          counts[code as keyof typeof counts] = (counts[code as keyof typeof counts] || 0) + 1
        })
        const validFormations = config.formations.map(f => {
          const parts = f.split('-').map(n => parseInt(n.trim(), 10))
          return { defenders: parts[0], midfielders: parts[1], forwards: parts[2] }
        })
        const isFormationValid = counts.GK === 1 && validFormations.some(f => 
          f.defenders === counts.DEF && f.midfielders === counts.MID && f.forwards === counts.FWD
        )
        hasTacticsWarning = !isFormationValid

        // Validar Max Jugadores por Equipo
        const teamCounts = new Map<string, number>()
        starters.forEach(p => {
          if (p.team_id) {
            teamCounts.set(p.team_id, (teamCounts.get(p.team_id) || 0) + 1)
          }
        })
        teamCounts.forEach((count, tId) => {
          if (count > config.max_players_per_team) {
            jugadores.forEach(j => {
              if (j.is_starter && j.team_id === tId) {
                j.hasMaxTeamWarning = true
              }
            })
          }
        })
      }

      teams.push({
        team_id: ut.id,
        user_id: ut.user_id,
        user_name: userName,
        team_name: ut.name,
        created_at: userCreatedAt,
        jugadores,
        puntos_totales,
        valor_total,
        changes: [],
        hasBudgetWarning,
        hasTacticsWarning,
      })
    }

    // Ordenar por puntos y asignar posición
    teams.sort(compareTeamsByPoints)
    teams.forEach((team, index) => { team.posicion = index + 1 })

    // Determinar ganadores y perdedores visualmente para el reparto de pagos por división
    let qWinners = 0
    let qLosers = 0
    
    if (selectedDivision === 1) {
      qWinners = config.div1_win_percent ?? 3
      qLosers = config.div1_lose_percent ?? 3
    } else if (selectedDivision === 2) {
      qWinners = config.div2_win_percent ?? 3
      qLosers = config.div2_lose_percent ?? 3
    } else if (selectedDivision === 3) {
      qWinners = config.div3_win_percent ?? 3
      qLosers = config.div3_lose_percent ?? 3
    }
    const wSet = new Set<string>()
    const lSet = new Set<string>()
    for (let i = 0; i < qWinners; i++) {
      if (i < teams.length) wSet.add(teams[i].team_id)
    }
    for (let i = 0; i < qLosers; i++) {
      const idx = teams.length - 1 - i
      if (idx >= qWinners) lSet.add(teams[idx].team_id)
    }
    setMatchdayWinners(wSet)
    setMatchdayLosers(lSet)

    setUserTeams(teams)
    userTeamsCache.current.set(cacheKey, {
      timestamp: Date.now(),
      teams,
      winners: wSet,
      losers: lSet
    })
    setLoading(false)
  }

  // Envoltorio: si cualquier consulta falla a mitad de la carga, el loader se
  // quita igualmente (antes la excepción lo dejaba girando para siempre).
  const loadUserTeamsForMatchday = async (matchday: number, silent = false, force = false) => {
    try {
      await loadUserTeamsForMatchdayInner(matchday, silent, force)
    } catch (err) {
      console.error('[JORNADA] Error cargando los equipos de la jornada:', err)
      if (!silent) setLoading(false)
    }
  }

  useEffect(() => {
    fetchMatchdays().catch(err => {
      console.error('[JORNADA] Error cargando las jornadas:', err)
      setLoading(false)
    })
    const getCurrentUser = async () => {
      // Sesión local (ya validada por AuthGuard): getUser iría al servidor de
      // Auth en cada carga. Solo hace falta el id; la RLS protege los datos.
      const { data: { session } } = await supabase.auth.getSession()
      const user = session?.user
      if (user) {
        setCurrentUserId(user.id)
        const { data: profile } = await supabase
          .from('profiles')
          .select('division')
          .eq('id', user.id)
          .maybeSingle()
        const div = (profile?.division as number | null) ?? null
        setCurrentUserDivision(div)
        setSelectedDivision(prev => prev ?? (div ?? 1))
      }
    }
    getCurrentUser()
  }, [config.matchday_start_hours_before, config.fantasy_starting_matchday])

  useEffect(() => {
    let isActive = true
    if (selectedMatchday > 0 && selectedDivision != null) {
      loadUserTeamsForMatchday(selectedMatchday).then(() => {
        if (!isActive) return
        const fetchInfractions = async () => {
          const info = availableMatchdays.find(m => m.matchday === selectedMatchday)
          if (!info) return

          // Mismo criterio que las alineaciones (ver hideSanctionsForMatchday). Antes
          // se miraba si había partidos de otra jornada entre el primero y el
          // último de esta, lo que con un adelantado se cumple SIEMPRE y dejaba
          // la jornada sin sanciones incluso ya terminada.
          const hideSanctions = info.rawMatchday != null && allFixturesLite.length > 0 &&
            hideSanctionsForMatchday(allFixturesLite, info.rawMatchday, {
              startHoursBeforeMidweek: config.matchday_start_hours_before_midweek ?? config.matchday_start_hours_before ?? 1,
              startHoursBeforeWeekend: config.matchday_start_hours_before_weekend ?? config.matchday_start_hours_before ?? 1,
              endHoursAfter: config.matchday_end_hours_after ?? 2,
            }, config.fantasy_starting_matchday ?? 1)

          if (hideSanctions) {
            if (isActive) setMatchdayInfractions([])
            return
          }

          let infractionsData: any[] = []
        // 1. Siempre intentar obtener las sanciones consolidadas de la base de datos.
        //    Las multas guardan su división, así que se filtran directamente.
        let query = supabase
          .from('penalties')
          .select('id, matchday, description, points, user_id, division, profiles(full_name)')
          .eq('matchday', selectedMatchday)
          
        if (isDivisionId(selectedDivision)) {
          query = query.eq('division', selectedDivision)
        }

        const { data: dbPenalties } = await query

        const dbPenaltiesDiv = dbPenalties ?? []

        if (dbPenaltiesDiv.length > 0) {
          infractionsData = dbPenaltiesDiv
        } else if (info.started) {
          // 2. Si el mercado ya está cerrado (jornada iniciada) y no hay sanciones consolidadas, buscar las dinámicas
          infractionsData = await fetchLivePenalties(selectedMatchday, selectedDivision) as any[]
        }
        if (isActive) {
          setMatchdayInfractions(infractionsData)
        }
      }
      fetchInfractions()
    })
    }
    return () => { isActive = false }
  }, [selectedMatchday, availableMatchdays, config, selectedDivision])

  // Polling en tiempo real cuando la jornada seleccionada está en directo
  useEffect(() => {
    const info = availableMatchdays.find(m => m.matchday === selectedMatchday)
    if (!info?.live || selectedDivision == null) return

    const interval = setInterval(() => {
      // Evitar sondeos en pestañas en segundo plano o minimizadas
      if (typeof document !== 'undefined' && !document.hidden) {
        loadUserTeamsForMatchday(selectedMatchday, true, true)
      }
    }, 45000)

    const onVisible = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        loadUserTeamsForMatchday(selectedMatchday, true, true)
      }
    }
    document.addEventListener('visibilitychange', onVisible)

    return () => {
      clearInterval(interval)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [selectedMatchday, availableMatchdays, selectedDivision])

  const getPositionLabel = (position: string) => {
    const posLower = position.toLowerCase()
    if (posLower.includes('goalkeeper') || posLower === 'gk') return 'POR'
    if (posLower.includes('defender') || posLower === 'def') return 'DEF'
    if (posLower.includes('midfielder') || posLower === 'mid') return 'MED'
    if (posLower.includes('forward') || posLower === 'fwd') return 'DEL'
    return 'MED'
  }

  const getPositionColor = (position: string) => {
    const code = getPositionLabel(position)
    const colors: Record<string, string> = {
      POR: 'bg-amber-500 text-white',
      DEF: 'bg-blue-500 text-white',
      MED: 'bg-emerald-500 text-white',
      DEL: 'bg-red-500 text-white',
    }
    return colors[code] || 'bg-slate-500 text-white'
  }

  const getPositionMedal = (position: number, isLast: boolean = false) => {
    if (position === 1) return <Medal className="w-4 h-4 sm:w-5 sm:h-5 text-yellow-500 inline-block" />
    if (position === 2) return <Medal className="w-4 h-4 sm:w-5 sm:h-5 text-slate-400 inline-block" />
    if (position === 3) return <Medal className="w-4 h-4 sm:w-5 sm:h-5 text-amber-600 inline-block" />
    if (isLast) return <span className="text-xl sm:text-4xl leading-none inline-block">🐖</span>
    return <span className="text-xs sm:text-lg font-bold text-slate-600 w-4 sm:w-5 text-center block sm:inline-block">{position}</span>
  }

  const currentInfo = availableMatchdays.find(m => m.matchday === selectedMatchday)
  const getMatchdayLabel = (info?: MatchdayInfo) => {
    if (!info) return `Jornada ${selectedMatchday}`
    if (info.rawMatchday == null && info.momento) return info.momento
    return `Jornada ${info.matchday}`
  }

  // Navegación por flechas
  const currentIndex = availableMatchdays.findIndex(m => m.matchday === selectedMatchday)
  const canGoPrev = currentIndex > 0
  const canGoNext = currentIndex >= 0 && currentIndex < availableMatchdays.length - 1
  const goToAdjacent = (dir: -1 | 1) => {
    const target = availableMatchdays[currentIndex + dir]
    if (target) setSelectedMatchday(target.matchday)
  }

  const fmtValor = (v: number) => v > 0 ? `${v}M` : '-'

  // Cuenta tanto los que ya jugaron como los que están jugando ahora mismo.
  const getJugadoresJugaron = (jugadores: Player[]) => jugadores.filter(p => p.hasPlayed || p.isPlaying).length

  const getPromedio = (team: UserTeam) => {
    const jugaron = getJugadoresJugaron(team.jugadores)
    return jugaron > 0 ? team.puntos_totales / jugaron : 0
  }

  const getFormacion = (jugadores: Player[]): string => {
    const starters = jugadores.filter(p => p.is_starter)
    const gk = starters.filter(p => getPositionLabel(p.position) === 'POR').length
    const def = starters.filter(p => getPositionLabel(p.position) === 'DEF').length
    const mid = starters.filter(p => getPositionLabel(p.position) === 'MED').length
    const fwd = starters.filter(p => getPositionLabel(p.position) === 'DEL').length
    if (gk + def + mid + fwd === 0) return '-'
    return `${gk}.${def}.${mid}.${fwd}`
  }

  const sortedTeams = [...userTeams].sort((a, b) => {
    if (sortBy === 'sistema') {
      const formA = getFormacion(a.jugadores)
      const formB = getFormacion(b.jugadores)
      return formA.localeCompare(formB)
    }
    if (sortBy === 'valor') return b.valor_total - a.valor_total
    if (sortBy === 'promedio') return getPromedio(b) - getPromedio(a)
    return compareTeamsByPoints(a, b)
  })

  // Lógica de búsqueda tipo Ctrl+F: resaltar coincidencias y navegar
  const normalizeText = useCallback((text?: string | null) =>
    (text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim(), [])

  const parsePriceInput = useCallback((val: string): number => {
    const cleanVal = val.trim().toLowerCase()
    if (cleanVal.endsWith('m')) {
      return parseFloat(cleanVal.slice(0, -1)) * 1000000
    }
    if (cleanVal.endsWith('k')) {
      return parseFloat(cleanVal.slice(0, -1)) * 1000
    }
    const num = parseFloat(cleanVal.replace(/[^0-9.]/g, ''))
    if (!isNaN(num) && num > 0 && num < 1000) {
      return num * 1000000
    }
    return num
  }, [])

  const isPlayerMatch = useCallback((p: Player, team: UserTeam, q: string, realTeamIds: string[], minP: string, maxP: string): boolean => {
    if (!q && realTeamIds.length === 0 && !minP && !maxP) return false

    // 1. Filtro de búsqueda por texto (si está activo)
    if (q) {
      const shortName = normalizeText(p.short_name)
      const repShortName = normalizeText(p.replacedPlayer?.short_name)
      const nameMatch = shortName.includes(q) || (repShortName ? repShortName.includes(q) : false)

      const teamMatch = p.team?.name ? normalizeText(p.team.name).includes(q) : false
      const repTeamMatch = p.replacedPlayer?.team?.name ? normalizeText(p.replacedPlayer.team.name).includes(q) : false
      const userTeamMatch = normalizeText(team.team_name).includes(q)
      const userNameMatch = normalizeText(team.user_name).includes(q)
      const priceMatch = p.valor ? String(p.valor).includes(q) : false

      const textMatches = nameMatch || teamMatch || repTeamMatch || userTeamMatch || userNameMatch || priceMatch
      if (!textMatches) return false
    }

    // 2. Filtro de equipo real (si está activo)
    if (realTeamIds.length > 0) {
      if (!p.team_id || !realTeamIds.includes(p.team_id)) return false
    }

    // 3. Filtro de precio mínimo (si está activo)
    if (minP) {
      const minVal = parsePriceInput(minP)
      if (!isNaN(minVal) && (p.valor || 0) < minVal) return false
    }

    // 4. Filtro de precio máximo (si está activo)
    if (maxP) {
      const maxVal = parsePriceInput(maxP)
      if (!isNaN(maxVal) && (p.valor || 0) > maxVal) return false
    }

    return true
  }, [normalizeText, parsePriceInput])

  // Obtener los equipos reales disponibles en los planteles cargados para el selector
  const availableRealTeams = useMemo(() => {
    const teamsMap = new Map<string, { id: string; name: string; logo_url?: string }>()
    userTeams.forEach(ut => {
      ut.jugadores.forEach(p => {
        if (p.team_id && p.team?.name) {
          teamsMap.set(p.team_id, { id: p.team_id, name: p.team.name, logo_url: p.team.logo_url })
        }
      })
    })
    return Array.from(teamsMap.values()).sort((a, b) => a.name.localeCompare(b.name))
  }, [userTeams])

  // Lista plana de coincidencias: { teamId, playerId } para navegar
  const searchMatches = (searchQuery.trim() || selectedRealTeamIds.length > 0 || minPrice || maxPrice)
    ? sortedTeams.flatMap(team =>
        team.jugadores
          .filter(p => isPlayerMatch(p, team, normalizeText(searchQuery.trim()), selectedRealTeamIds, minPrice, maxPrice))
          .map(p => ({ teamId: team.team_id, playerId: p.id, key: `${team.team_id}-${p.id}` }))
      )
    : []

  const matchCount = searchMatches.length
  const safeActiveIndex = matchCount > 0 ? Math.min(searchActiveIndex, matchCount - 1) : 0
  const matchSet = new Set(searchMatches.map(m => m.key))
  const activeMatchKey = matchCount > 0 ? searchMatches[safeActiveIndex].key : null

  const goToMatch = useCallback((index: number) => {
    if (searchMatches.length === 0) return
    const safeIdx = ((index % searchMatches.length) + searchMatches.length) % searchMatches.length
    setSearchActiveIndex(safeIdx)
    const match = searchMatches[safeIdx]
    if (match) {
      setTimeout(() => {
        playerRefs.current[match.key]?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      }, 50)
    }
  }, [searchMatches])

  // Hacer scroll al primer resultado al cambiar la query o filtros
  useEffect(() => {
    if (searchMatches.length > 0) {
      setTimeout(() => {
        const firstMatch = searchMatches[0]
        if (firstMatch) {
          playerRefs.current[firstMatch.key]?.scrollIntoView({ behavior: 'smooth', block: 'center' })
        }
      }, 100)
    }
  }, [searchQuery, selectedRealTeamIds, minPrice, maxPrice])

  const exportToExcel = () => {
    let csv = '\uFEFFUsuario,Jugador,Posicion,Puntos,Sancion\n'
    userTeams.forEach(t => {
      t.jugadores.forEach(p => {
        csv += `"${t.user_name}","${p.short_name || ''}","${getPositionLabel(p.position)}",${p.puntos || 0},"${p.sanctionReason || ''}"\n`
      })
    })
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
    const link = document.createElement('a')
    link.href = URL.createObjectURL(blob)
    link.download = `Alineaciones_Jornada_${selectedMatchday}.csv`
    link.click()
  }
  // Convierte una <img> a data: URL (base64) para que html2canvas la pueda
  // pintar siempre, sin depender de que el servidor de origen (Biwenger,
  // Opta, Supabase Storage) mande cabeceras CORS. Si la descarga falla o
  // tarda demasiado, deja la imagen como estaba en vez de bloquear el PDF entero.
  const inlineImagesAsDataUrls = async (root: HTMLElement) => {
    const imgs = Array.from(root.querySelectorAll('img'))
    await Promise.all(imgs.map(async (img) => {
      const src = img.getAttribute('src')
      if (!src || src.startsWith('data:')) return
      try {
        const controller = new AbortController()
        const timeout = setTimeout(() => controller.abort(), 6000)
        
        let fetchUrl = src
        if (src.startsWith('http') && !src.startsWith(window.location.origin)) {
          fetchUrl = `/api/proxy-image?url=${encodeURIComponent(src)}`
        }

        const res = await fetch(fetchUrl, { signal: controller.signal, cache: 'force-cache' })
        clearTimeout(timeout)
        if (!res.ok) return
        const blob = await res.blob()
        const dataUrl: string = await new Promise((resolve, reject) => {
          const reader = new FileReader()
          reader.onloadend = () => resolve(reader.result as string)
          reader.onerror = reject
          reader.readAsDataURL(blob)
        })
        img.setAttribute('data-original-src', src)
        img.setAttribute('src', dataUrl)
      } catch {
        // Ignorar errores de carga
      }
    }))
  }

  const exportToPdf = async () => {
    const element = document.getElementById('pdf-content')
    if (!element) return

    // Hacemos el elemento visible temporalmente para renderizarlo fuera de pantalla
    const originalClasses = element.className
    element.className = "absolute left-[-9999px] top-0 flex flex-col bg-slate-50 w-[297mm] h-[210mm] overflow-hidden"

    try {
      // Importamos dinámicamente para que Next.js no falle en SSR
      const html2canvas = (await import('html2canvas-pro')).default
      const { jsPDF } = await import('jspdf')
      
      // Pequeña espera para asegurar que el navegador pinta el elemento oculto
      await new Promise(r => setTimeout(r, 150))

      // Incrusta todas las imágenes (fotos, escudos, icono de liga) como
      // base64 antes de capturar, para que salgan sí o sí en el PDF.
      await inlineImagesAsDataUrls(element)

      const canvas = await html2canvas(element, {
        scale: 2,
        useCORS: true,
        logging: false,
        backgroundColor: '#f8fafc'
      })

      const dataUrl = canvas.toDataURL('image/jpeg', 0.98)

      const pdf = new jsPDF({
        orientation: 'landscape',
        unit: 'mm',
        format: 'a4'
      })
      
      pdf.addImage(dataUrl, 'JPEG', 0, 0, 297, 210)
      const divName = selectedDivision ? `${selectedDivision}adivision` : 'conjunta'
      pdf.save(`Jornada${selectedMatchday}_${divName}.pdf`)
    } catch (e: any) {
      console.error('Error generando PDF', e)
      alert('Hubo un problema descargando el PDF de forma directa. Contacta con el administrador.')
    } finally {
      element.className = originalClasses
      // Restauramos las imágenes a su URL original
      element.querySelectorAll('img[src^="data:"]').forEach((img) => {
        const original = img.getAttribute('data-original-src')
        if (original) img.setAttribute('src', original)
      })
    }
  }

  const renderTeamCard = (team: UserTeam, displayPos: number) => {
    const isCurrentUser = currentUserId === team.user_id
    const isWinner = matchdayWinners.has(team.team_id)
    const isLoser = matchdayLosers.has(team.team_id)

    return (
      <Card
        key={team.team_id}
        ref={(el) => { teamRefs.current[team.team_id] = el; }}
        className={`bg-white border border-slate-200 shadow-sm hover:shadow-md transition-all duration-200 rounded-xl scroll-mt-20 overflow-hidden min-w-0 flex flex-col ${
          isCurrentUser ? 'ring-2 ring-emerald-500 border-emerald-500' : ''
        }`}
      >
        {/* "!": el p-6 de CardContent gana a un p-0 normal */}
        <CardContent className="!p-0">
          {/* Cabecera del equipo - Fondo blanco */}
          <div className="px-3 py-2.5 bg-white border-b border-slate-200 flex items-center gap-2.5">
            {/* Posición en verde (ganador), rojo (perdedor) o negro (resto) */}
            <div className={`w-7 h-7 sm:w-8 sm:h-8 rounded-full flex items-center justify-center shrink-0 shadow-sm ${
              isWinner ? 'bg-emerald-600 text-white' :
              isLoser ? 'bg-red-600 text-white' :
              'bg-slate-900 text-white'
            }`}>
              <span className="text-xs sm:text-sm font-extrabold">{displayPos}º</span>
            </div>
            
            {/* Info: Nombre arriba, stats abajo */}
            <div className="flex flex-col flex-1 min-w-0">
              <div className="flex items-baseline gap-2">
                <h3 className="font-extrabold text-slate-900 text-[11px] sm:text-xs uppercase leading-tight tracking-tight whitespace-nowrap truncate">{team.user_name}</h3>
              </div>
              
              <div className="flex items-center gap-2 mt-1">
                <div className="flex items-center gap-1">
                  <span className="text-[10px] font-semibold text-slate-400 leading-none">Sist</span>
                  <span className={`text-[11px] font-mono font-bold leading-none ${team.hasTacticsWarning ? 'text-red-600 animate-pulse font-black' : 'text-slate-700'}`}>{getFormacion(team.jugadores)}</span>
                </div>
                <div className="w-px h-3 bg-slate-200" />
                <span className={`text-[11px] font-bold leading-none ${team.hasBudgetWarning ? 'text-red-600 animate-pulse font-black' : 'text-slate-700'}`}>{fmtValor(team.valor_total)}</span>
                <div className="w-px h-3 bg-slate-200" />
                <div className="flex items-center gap-1">
                  <span className="text-[10px] font-semibold text-slate-400 leading-none">Pts</span>
                  <span className="text-[12px] sm:text-[13px] font-black text-emerald-600 leading-none">{(Math.round(team.puntos_totales * 10) / 10).toFixed(1)}</span>
                </div>
              </div>
            </div>
          </div>

          {/* Jugadores */}
          <div className="pl-0.5 pr-1 pb-2 pt-1">
            <div className="space-y-1">
              {(['Titulares', 'Suplentes'] as const).map((grupo) => {
                const jugadoresGrupo = team.jugadores.filter(p =>
                  grupo === 'Titulares' ? p.is_starter : !p.is_starter
                )
                if (jugadoresGrupo.length === 0) return null
                return (
                  <div key={grupo}>
                    {grupo !== 'Titulares' && (
                      <p className="text-xs font-semibold text-slate-500 uppercase mb-2 mt-2">{grupo}</p>
                    )}
                    <div className="flex flex-col gap-0">
                      {jugadoresGrupo.map((player, idx) => {
                        const matchKey = `${team.team_id}-${player.id}`
                        const isMatch = matchSet.has(matchKey)
                        const isActive = matchKey === activeMatchKey

                        let finalSanctionReason = player.sanctionReason;
                        if (!finalSanctionReason) {
                          const matchedInf = matchdayInfractions.find((inf: any) => {
                            const matchesUser = inf.user_id === team.user_id || inf.team_id === team.team_id
                            if (!matchesUser) return false

                            const descLower = (inf.description || '').toLowerCase()
                            
                            // 1. Mencion de nombre de jugador
                            const shortName = (player.short_name || '').toLowerCase().trim()
                            const firstName = (player.first_name || '').toLowerCase().trim()
                            if (shortName && descLower.includes(shortName)) return true
                            if (firstName && descLower.includes(firstName)) return true

                            // 2. Mencion de equipo real en sancion de max por equipo
                            const realTeamName = (player.team?.name || '').toLowerCase().trim()
                            if (realTeamName && descLower.includes(realTeamName) && descLower.includes('jugadores de')) {
                              return true
                            }

                            return false
                          })
                          if (matchedInf) {
                            finalSanctionReason = matchedInf.description;
                          }
                        }
                        const isPenalized = !!finalSanctionReason;

                        return (
                        <div
                          key={matchKey}
                          ref={isMatch ? (el) => { playerRefs.current[matchKey] = el; } : undefined}
                          onClick={() => openPlayerStats(player.id, finalSanctionReason)}
                          className={`flex items-center justify-between pl-0.5 pr-1.5 py-0 rounded-md transition-colors gap-1 cursor-pointer border-b border-slate-100 last:border-0 ${
                            isActive
                              ? 'ring-2 ring-orange-500 ring-offset-1 shadow-md relative z-10 scale-[1.02]'
                              : isMatch
                              ? 'ring-2 ring-amber-400 ring-offset-1'
                              : ''
                          } ${
                            isPenalized
                              ? 'bg-red-50/90 border border-red-400 animate-pulse hover:bg-red-100 text-red-950 shadow-sm'
                              : isActive
                              ? 'bg-orange-100 hover:bg-orange-200'
                              : isMatch
                              ? 'bg-amber-50 hover:bg-amber-100'
                              : player.isPlaying
                              ? 'bg-rose-50/80 border border-rose-200 animate-pulse hover:bg-rose-100 text-rose-950 shadow-sm'
                              : 'bg-white hover:bg-slate-50/90'
                          }`}
                        >
                          {/* Escudo con el dorsal de camiseta superpuesto */}
                          <div className="relative shrink-0 w-8 h-8 mr-0.5" title={player.team?.name}>
                            {player.team?.logo_url && (
                              <img src={player.team.logo_url} alt="" className="w-full h-full object-contain" />
                            )}
                            {player.shirt_number && (
                              <span className={`${jerseyFont.className} absolute -bottom-1 -right-1 text-[19px] leading-none text-white [-webkit-text-stroke:3px_#0f172a] [paint-order:stroke_fill]`}>
                                {player.shirt_number}
                              </span>
                            )}
                          </div>

                          {/* Position & Order */}
                          <div className="shrink-0 flex flex-col items-center justify-center mr-0.5 min-w-[28px]">
                            <Badge className={`text-[9px] px-1 py-0 shrink-0 leading-none ${getPositionColor(player.position)}`}>
                              {getPositionLabel(player.position)}
                            </Badge>
                            <span className="text-[10px] font-bold text-slate-400 mt-1 leading-none">{idx + 1}</span>
                          </div>

                          {/* Photo */}
                          <div className="shrink-0 mr-1 flex items-center justify-center">
                            {getMatchPhoto(player) ? (
                              <img
                                src={getMatchPhoto(player)}
                                onError={(e) => { swapToOriginalPhoto(e, player) }}
                                alt=""
                                className={`w-8 h-8 rounded-full object-cover ${
                                  player.replacedPlayer
                                    ? 'border-2 border-emerald-500 shadow-sm'
                                    : isPenalized
                                    ? 'border border-red-500'
                                    : player.hasPlayed
                                    ? 'border border-slate-300'
                                    : 'border border-slate-200'
                                }`}
                                title={player.replacedPlayer ? `Entra: ${formatPlayerName(player.short_name)}` : undefined}
                              />
                            ) : (
                              <div className={`w-8 h-8 rounded-full flex items-center justify-center text-xs font-bold ${
                                player.replacedPlayer
                                  ? 'border-2 border-emerald-500 bg-emerald-50 text-emerald-800'
                                  : isPenalized
                                  ? 'border border-red-500 bg-red-100 text-red-700'
                                  : player.hasPlayed
                                  ? 'border border-slate-400 bg-slate-400 text-slate-700'
                                  : 'border border-slate-400 bg-slate-200 text-slate-600'
                              }`}>
                                {player.shirt_number || '?'}
                              </div>
                            )}
                          </div>

                          {/* Left Side: Stacked Name + Info */}
                          <div className="flex flex-col min-w-0 flex-1 justify-center gap-0.5">
                            {player.replacedPlayer ? (
                              <>
                                {/* Incoming Player */}
                                <div className="flex items-center gap-1 w-full min-w-0">
                                  <span className={`font-extrabold truncate tracking-tight ${
                                    (player.short_name || '').length > 15
                                      ? 'text-[10px]'
                                      : (player.short_name || '').length > 11
                                      ? 'text-[12px]'
                                      : 'text-[13px]'
                                  } ${isPenalized ? 'text-red-800' : 'text-slate-900'}`}>
                                    {formatPlayerName(player.short_name)}
                                  </span>
                                  <span className="text-[10px] font-black text-emerald-600 shrink-0 leading-none" title="Entra">↑</span>
                                  {isPenalized && <AlertTriangle className="w-3 h-3 text-red-600 animate-pulse shrink-0 ml-1" />}
                                </div>
                                {/* Outgoing Player (Clean text without strikethrough) */}
                                <div className="flex items-center gap-1 w-full min-w-0 -mt-[2px]">
                                  <span className="font-semibold truncate text-[10px] text-rose-600/90 leading-[1.35]">
                                    {formatPlayerName(player.replacedPlayer.short_name)}
                                  </span>
                                  <span className="text-[9px] font-black text-rose-500 shrink-0 leading-none" title="Sale">↓</span>
                                  {player.replacedPlayer.team?.logo_url && (
                                    <img src={player.replacedPlayer.team.logo_url} alt="" className="w-2.5 h-2.5 object-contain shrink-0" />
                                  )}
                                </div>
                              </>
                            ) : (
                              <>
                                {/* Row 1: Name and badges */}
                                <div className="flex items-center gap-1.5 min-w-0 w-full">
                                  <span className={`font-semibold truncate ${
                                    (player.short_name || '').length > 15
                                      ? 'text-[10px]'
                                      : 'text-xs'
                                  } ${isPenalized ? 'text-red-800 font-extrabold' : player.hasPlayed ? 'text-slate-500' : 'text-slate-900'}`}>
                                    {formatPlayerName(player.short_name)}
                                  </span>
                                  {isPenalized && (
                                    <AlertTriangle className="w-3 h-3 text-red-600 animate-pulse shrink-0" />
                                  )}
                                </div>
                                
                                {/* Row 2: Valor */}
                                <div className="flex items-center gap-1.5 text-[10px] text-slate-500 min-w-0 w-full">
                                  <span className="shrink-0 text-[10px] text-slate-400 font-medium">{fmtValor(player.valor || 0)}</span>
                                </div>
                              </>
                            )}
                          </div>

                          {/* Right Side: Points + Replacement */}
                          <div className="flex flex-col items-end justify-center shrink-0 min-w-0 pl-1">
                            {player.replacedPlayer && (
                              <div className="flex items-center gap-1 mb-[2px] justify-end">
                                <span className="text-[10px] text-slate-500 font-bold">{fmtValor(player.valor || 0)}</span>
                              </div>
                            )}
                            {player.sanctionReason ? (
                              <div className="flex flex-col items-end justify-center leading-none">
                                <span className="text-[9px] font-bold text-red-500 line-through mb-0.5 whitespace-nowrap">
                                  {(Math.round((player.originalPuntos ?? 0) * 10) / 10).toFixed(1)} pts
                                </span>
                                <span className="text-sm font-extrabold text-red-600 whitespace-nowrap">
                                  0 pts
                                </span>
                              </div>
                            ) : (
                              <div className="flex items-baseline justify-end leading-none">
                                <span className={`text-base font-extrabold tracking-tight ${
                                  (player.puntos || 0) < 0 ? 'text-red-600' : (player.puntos || 0) >= 0 && (player.puntos || 0) < 6 ? 'text-orange-600' : 'text-emerald-600'
                                } ${player.hasPlayed ? 'opacity-70' : ''}`}>
                                  {(Math.round((player.puntos ?? 0) * 10) / 10).toFixed(1)}
                                </span>
                                <span className="text-[10px] text-slate-500 ml-0.5">pts</span>
                              </div>
                            )}
                          </div>
                        </div>
                      )})}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        </CardContent>
      </Card>
    )
  }

  if (loading) {
    return <div className="text-center py-8 text-slate-500">Cargando jornada...</div>
  }

  return (
    <>
    <div className="print:hidden flex flex-col gap-3 max-w-screen-2xl mx-auto w-full pb-4">
      {/* Cabecera con selector de jornada por flechas */}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-slate-900">Jornada</h1>
          <p className="text-slate-600 mt-1 text-xs sm:text-sm">
            Equipos, puntos y valor de cada usuario por jornada
          </p>
        </div>

        {/* Flechas */}
        {availableMatchdays.length > 0 && (
          <div className="flex items-center gap-2 self-start sm:self-auto">
            <button
              onClick={() => goToAdjacent(-1)}
              disabled={!canGoPrev}
              className="p-2 rounded-lg border border-slate-300 text-slate-600 hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <ChevronLeft className="w-5 h-5" />
            </button>

            <div className="min-w-[140px] text-center">
              <div className="flex items-center justify-center gap-2">
                <span className="text-base font-bold text-slate-900">{getMatchdayLabel(currentInfo)}</span>
                {currentInfo?.live && (
                  <Badge className="bg-red-500 text-white text-xs flex items-center gap-1 animate-pulse">
                    <Radio className="w-3 h-3" /> EN DIRECTO
                  </Badge>
                )}
              </div>
              <span className="text-xs text-slate-400">
                {currentIndex + 1} / {availableMatchdays.length}
              </span>
            </div>

            <button
              onClick={() => goToAdjacent(1)}
              disabled={!canGoNext}
              className="p-2 rounded-lg border border-slate-300 text-slate-600 hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <ChevronRight className="w-5 h-5" />
            </button>
          </div>
        )}
      </div>

      {/* Pestañas de división: cada una tiene sus jornadas y sanciones independientes */}
      <div className="flex gap-1.5 bg-slate-100 rounded-xl p-1">
        {([1, 2, 3] as const).map((d) => (
          <button
            key={d}
            onClick={() => setSelectedDivision(d)}
            className={`flex-1 px-3 py-2 rounded-lg text-sm font-semibold transition-colors ${
              selectedDivision === d ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-700'
            }`}
          >
            {d}ª División
            {currentUserDivision === d && (
              <span className="ml-1.5 text-[10px] font-bold text-emerald-600">(la tuya)</span>
            )}
          </button>
        ))}
      </div>

      {/* Botón para desplegar/ocultar las sanciones */}
      <button
        onClick={() => setShowSanciones(v => !v)}
        className="flex items-center justify-between w-full px-3 py-2 rounded-lg bg-slate-800 text-white font-semibold hover:bg-slate-700 transition-colors mt-2 text-sm"
      >
        <span className="flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-red-400" />
          Sanciones {matchdayInfractions.length > 0 ? `(${matchdayInfractions.length})` : ''}
        </span>
        {showSanciones ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
      </button>

      {/* Sanciones de la Jornada */}
      {showSanciones && (
        <Card className="!bg-red-50 border-red-200 mt-2">
          <CardContent className="p-4">
            {matchdayInfractions.length === 0 ? (
              <p className="text-xs text-slate-600 italic">No hay sanciones registradas en esta jornada.</p>
            ) : (
              <div className="space-y-2">
                {matchdayInfractions.map((inf: any) => {
                  const userName = inf.full_name || (inf.profiles ? (Array.isArray(inf.profiles) ? inf.profiles[0]?.full_name : inf.profiles.full_name) : 'Usuario')
                  const info = availableMatchdays.find(m => m.matchday === selectedMatchday)
                  const isLive = info?.live || false
                  return (
                    <div key={inf.id} className="flex justify-between items-start text-xs bg-white rounded p-2 border border-red-100 shadow-sm">
                      <div>
                        <span className="font-bold text-slate-800 mr-1">[{userName}]</span>
                        <span className="text-slate-700 font-medium">{inf.description}</span>
                      </div>
                      <span className={`font-bold shrink-0 ml-2 ${inf.is_pending || (inf.points === 0 && isLive) ? 'text-amber-600' : 'text-red-600'}`}>
                        {inf.is_pending || (inf.points === 0 && isLive) ? 'PENDIENTE' : `-${inf.points} pts`}
                      </span>
                    </div>
                  )
                })}
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* Botones de Equipos e Imprimir */}
      <div className="flex flex-wrap gap-2 mt-2">
        <button
          onClick={() => setShowEquipos(v => !v)}
          className="flex-1 flex items-center justify-center sm:justify-between px-3 py-2 rounded-lg bg-slate-800 text-white font-semibold hover:bg-slate-700 transition-colors text-sm"
        >
          <span className="flex items-center gap-2">
            <Users className="w-4 h-4 text-emerald-400" />
            <span>Equipos usuarios</span>
          </span>
          <span className="hidden sm:inline">
            {showEquipos ? <ChevronUp className="w-4 h-4 ml-2" /> : <ChevronDown className="w-4 h-4 ml-2" />}
          </span>
        </button>
        <button
          onClick={() => exportToExcel()}
          disabled={!showEquipos || userTeams.length === 0}
          className="flex-1 flex items-center justify-center gap-2 px-3 py-2 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-700 font-semibold hover:bg-emerald-100 transition-colors text-sm disabled:opacity-50 disabled:cursor-not-allowed"
          title="Exportar a Excel (CSV)"
        >
          <FileSpreadsheet className="w-4 h-4" />
          <span className="hidden sm:inline">Exportar Excel</span>
        </button>
        <button
          onClick={() => exportToPdf()}
          disabled={!showEquipos || userTeams.length === 0}
          className="flex-1 flex items-center justify-center gap-2 px-3 py-2 rounded-lg bg-white border border-slate-300 text-slate-700 font-semibold hover:bg-slate-50 transition-colors text-sm disabled:opacity-50 disabled:cursor-not-allowed"
          title="Exportar PDF"
        >
          <Printer className="w-4 h-4" />
          <span className="hidden sm:inline">Exportar PDF</span>
        </button>
      </div>

      {/* Buscador tipo Ctrl+F, Escudos y Precios Adaptables */}
      {showEquipos && userTeams.length > 0 && (
        <div className="sticky top-16 z-30 bg-white/95 backdrop-blur-md rounded-2xl border border-slate-200/90 shadow-md shadow-slate-200/50 p-3 sm:p-3.5 flex flex-col gap-2.5 transition-all">
          {/* Fila 1: Texto Buscador + Rango de Precios + Navegación */}
          <div className="flex flex-col lg:flex-row gap-2.5 items-stretch lg:items-center justify-between">
            {/* Buscador de texto */}
            <form
              onSubmit={e => {
                e.preventDefault()
                const trimmedInput = searchInputValue.trim()
                if (searchQuery !== trimmedInput) {
                  setSearchActiveIndex(0)
                  setSearchQuery(trimmedInput)
                } else if (trimmedInput) {
                  goToMatch(safeActiveIndex + 1)
                }
              }}
              className="flex-1 min-w-0 relative flex items-center"
            >
              <button
                type="submit"
                aria-label="Buscar"
                className="absolute left-2.5 p-1 text-slate-400 hover:text-emerald-600 focus:outline-none transition-colors flex items-center justify-center rounded-md cursor-pointer"
                title="Buscar o ir al siguiente"
              >
                <Search className="w-4 h-4" />
              </button>
              <input
                type="text"
                value={searchInputValue}
                onChange={e => {
                  setSearchInputValue(e.target.value)
                }}
                onBlur={() => {
                  const trimmed = searchInputValue.trim()
                  if (searchQuery !== trimmed) {
                    setSearchActiveIndex(0)
                    setSearchQuery(trimmed)
                  }
                }}
                placeholder="Buscar por jugador, equipo, usuario…"
                enterKeyHint="search"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                className="w-full bg-slate-50/90 hover:bg-slate-100/70 focus:bg-white border border-slate-200/90 rounded-xl pl-9 pr-8 py-2 text-sm text-slate-800 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-500/30 focus:border-emerald-500 transition-all font-normal"
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    const trimmedInput = searchInputValue.trim()
                    if (searchQuery !== trimmedInput) {
                      setSearchActiveIndex(0)
                      setSearchQuery(trimmedInput)
                    } else if (trimmedInput) {
                      goToMatch(e.shiftKey ? safeActiveIndex - 1 : safeActiveIndex + 1)
                    }
                  }
                }}
              />
              {searchInputValue && (
                <button
                  type="button"
                  onClick={() => {
                    setSearchInputValue('')
                    setSearchQuery('')
                    setSearchActiveIndex(0)
                  }}
                  className="absolute right-2.5 p-1 rounded-md text-slate-400 hover:text-slate-600 hover:bg-slate-200/60 transition-colors"
                  title="Borrar texto"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </form>

            {/* Rango de Precios + Presets + Navegación */}
            <div className="flex flex-wrap items-center gap-2 justify-between lg:justify-end shrink-0">
              {/* Bloque Precio Min - Max */}
              <div className="inline-flex items-center bg-slate-100/80 hover:bg-slate-100 border border-slate-200/90 rounded-xl p-1 shadow-2xs transition-colors">
                <div className="flex items-center gap-1 pl-2 pr-1 text-slate-500">
                  <Euro className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                  <span className="text-[11px] font-semibold text-slate-700 hidden sm:inline">Precio</span>
                </div>
                
                <input
                  type="text"
                  placeholder="Mín (ej. 10M)"
                  value={minPrice}
                  onChange={e => {
                    setMinPrice(e.target.value)
                    setSearchActiveIndex(0)
                  }}
                  className="w-20 sm:w-24 bg-white border border-slate-200/90 rounded-lg px-2 py-1 text-xs text-slate-800 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-500/30 focus:border-emerald-500 transition-all font-medium text-center"
                />
                
                <span className="text-slate-400 text-xs font-semibold px-1">—</span>
                
                <input
                  type="text"
                  placeholder="Máx (ej. 50M)"
                  value={maxPrice}
                  onChange={e => {
                    setMaxPrice(e.target.value)
                    setSearchActiveIndex(0)
                  }}
                  className="w-20 sm:w-24 bg-white border border-slate-200/90 rounded-lg px-2 py-1 text-xs text-slate-800 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-500/30 focus:border-emerald-500 transition-all font-medium text-center"
                />

                {(minPrice || maxPrice) && (
                  <button
                    type="button"
                    onClick={() => {
                      setMinPrice('')
                      setMaxPrice('')
                      setSearchActiveIndex(0)
                    }}
                    className="p-1 ml-0.5 rounded-md text-slate-400 hover:text-red-500 hover:bg-white transition-colors"
                    title="Limpiar precio"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              {/* Chips rápidos de precios */}
              <div className="hidden sm:flex items-center gap-1">
                {[
                  { label: '< 5M', min: '', max: '5M' },
                  { label: '5-15M', min: '5M', max: '15M' },
                  { label: '15-30M', min: '15M', max: '30M' },
                  { label: '> 30M', min: '30M', max: '' },
                ].map(preset => {
                  const isPresetActive = minPrice === preset.min && maxPrice === preset.max
                  return (
                    <button
                      key={preset.label}
                      type="button"
                      onClick={() => {
                        if (isPresetActive) {
                          setMinPrice('')
                          setMaxPrice('')
                        } else {
                          setMinPrice(preset.min)
                          setMaxPrice(preset.max)
                        }
                        setSearchActiveIndex(0)
                      }}
                      className={`px-2 py-1 text-[11px] font-medium rounded-lg transition-all ${
                        isPresetActive
                          ? 'bg-emerald-600 text-white shadow-xs font-semibold'
                          : 'bg-slate-100/90 hover:bg-slate-200/80 text-slate-600 border border-slate-200/70 hover:text-slate-900'
                      }`}
                    >
                      {preset.label}
                    </button>
                  )
                })}
              </div>

              {/* Resultados y Navegación de coincidencias (si hay algún filtro activo) */}
              {(searchQuery || selectedRealTeamIds.length > 0 || minPrice || maxPrice) && (
                <div className="flex items-center gap-1.5 pl-1 shrink-0">
                  <span className="text-xs font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200/80 px-2 py-1 rounded-lg whitespace-nowrap">
                    {matchCount > 0 ? `${safeActiveIndex + 1} / ${matchCount}` : '0 res.'}
                  </span>
                  <div className="flex items-center gap-0.5">
                    <button
                      onClick={() => goToMatch(safeActiveIndex - 1)}
                      disabled={matchCount === 0}
                      className="p-1 rounded-lg border border-slate-200 bg-white text-slate-600 hover:bg-slate-100 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                      title="Anterior coincidencia"
                    >
                      <ChevronUp className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={() => goToMatch(safeActiveIndex + 1)}
                      disabled={matchCount === 0}
                      className="p-1 rounded-lg border border-slate-200 bg-white text-slate-600 hover:bg-slate-100 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                      title="Siguiente coincidencia"
                    >
                      <ChevronDown className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  <button
                    onClick={() => {
                      setSearchInputValue('')
                      setSearchQuery('')
                      setSelectedRealTeamIds([])
                      setMinPrice('')
                      setMaxPrice('')
                      setSearchActiveIndex(0)
                    }}
                    className="p-1 rounded-lg border border-red-200 bg-red-50 text-red-500 hover:bg-red-100 transition-colors"
                    title="Limpiar todos los filtros"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Fila 2: Selector de Escudos de Equipos Reales */}
          <div className="flex items-center gap-2 pt-2 border-t border-slate-100/90">
            {/* Botón rápido "Todos" / Deseleccionar */}
            <button
              type="button"
              onClick={() => {
                setSelectedRealTeamIds([])
                setSearchActiveIndex(0)
              }}
              className={`px-2.5 py-1 sm:py-1.5 text-xs font-semibold rounded-xl shrink-0 transition-all flex items-center gap-1.5 shadow-2xs ${
                selectedRealTeamIds.length === 0
                  ? 'bg-slate-900 text-white shadow-slate-900/20'
                  : 'bg-slate-100 hover:bg-slate-200 text-slate-700 hover:text-slate-900 border border-slate-200'
              }`}
              title={selectedRealTeamIds.length > 0 ? "Quitar filtro de equipos" : "Mostrando todos los equipos"}
            >
              <span>Todos</span>
              {selectedRealTeamIds.length > 0 && (
                <span className="w-4 h-4 rounded-full bg-emerald-500 text-white text-[10px] font-bold flex items-center justify-center">
                  {selectedRealTeamIds.length}
                </span>
              )}
            </button>

            {/* Contenedor adaptable de escudos: se ajusta a la pantalla siempre sin salirse */}
            <div className="flex-1 flex flex-wrap items-center gap-1 sm:gap-1.5">
              {availableRealTeams.map(t => {
                const isSelected = selectedRealTeamIds.includes(t.id)
                const hasSelection = selectedRealTeamIds.length > 0
                return (
                  <button
                    key={t.id}
                    type="button"
                    title={t.name}
                    onClick={() => {
                      setSelectedRealTeamIds(prev =>
                        prev.includes(t.id) ? prev.filter(id => id !== t.id) : [...prev, t.id]
                      )
                      setSearchActiveIndex(0)
                    }}
                    className={`relative group shrink-0 w-7 h-7 sm:w-8 sm:h-8 rounded-xl flex items-center justify-center transition-all duration-200 ${
                      isSelected
                        ? 'bg-emerald-50 border-2 border-emerald-500 shadow-sm shadow-emerald-500/20 scale-105 ring-2 ring-emerald-400/30'
                        : hasSelection
                        ? 'bg-slate-50/70 border border-slate-200/80 opacity-40 hover:opacity-100 hover:border-slate-300 hover:scale-105'
                        : 'bg-white border border-slate-200/90 hover:border-slate-300 hover:shadow-xs hover:scale-105'
                    }`}
                  >
                    {t.logo_url ? (
                      <img
                        src={t.logo_url}
                        alt={t.name}
                        className="w-4.5 h-4.5 sm:w-5 sm:h-5 object-contain pointer-events-none drop-shadow-2xs transition-transform group-hover:scale-110"
                        loading="lazy"
                      />
                    ) : (
                      <span className="text-[10px] font-bold text-slate-600">
                        {t.name.slice(0, 3).toUpperCase()}
                      </span>
                    )}

                    {/* Pequeño indicador de selección activa */}
                    {isSelected && (
                      <span className="absolute -top-1 -right-1 w-2.5 h-2.5 bg-emerald-500 border-2 border-white rounded-full shadow-2xs" />
                    )}
                  </button>
                )
              })}
            </div>
          </div>
        </div>
      )}

      {/* Clasificación de la jornada (baja al fondo cuando se abren los equipos) */}
      {userTeams.length > 0 && (
        <Card className={`!bg-slate-800 border-slate-700 max-w-3xl mx-auto w-full ${showEquipos ? 'order-last' : ''}`}>
          <CardContent className="p-0">
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead>
                  <tr className="border-b border-slate-700">
                    <th className="text-left py-1.5 px-1.5 sm:px-3 text-[9px] sm:text-sm font-semibold text-slate-300 w-6 sm:w-10">Pos</th>
                    <th className="text-left py-1.5 px-1.5 sm:px-3 text-[9px] sm:text-sm font-semibold text-slate-300 w-[160px] sm:w-[220px]">Equipo</th>
                    <th
                      onClick={() => setSortBy('puntos')}
                      className={`text-right py-1.5 px-1.5 sm:px-3 text-[9px] sm:text-sm font-semibold cursor-pointer hover:text-white transition-colors ${sortBy === 'puntos' ? 'text-emerald-400' : 'text-slate-300'}`}
                    >
                      Pts
                    </th>
                    <th className="text-center py-1.5 px-1.5 sm:px-3 text-[9px] sm:text-sm font-semibold text-white">Jug.</th>
                    <th
                      onClick={() => setSortBy('valor')}
                      className={`hidden sm:table-cell text-right py-1.5 px-1.5 sm:px-3 text-[9px] sm:text-sm font-semibold cursor-pointer hover:text-white transition-colors ${sortBy === 'valor' ? 'text-emerald-400' : 'text-slate-300'}`}
                    >
                      Valor
                    </th>
                    <th
                      onClick={() => setSortBy('promedio')}
                      className={`text-right py-1.5 pl-1.5 sm:pl-3 pr-2 sm:pr-4 text-[9px] sm:text-sm font-semibold cursor-pointer hover:text-white transition-colors ${sortBy === 'promedio' ? 'text-emerald-400' : 'text-slate-300'}`}
                    >
                      Prom
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {sortedTeams.map((team, index) => {
                    const isLast = index === sortedTeams.length - 1
                    const pos = index + 1
                    const jugaron = getJugadoresJugaron(team.jugadores)
                    const total = team.jugadores.length
                    const promedio = getPromedio(team)
                    const isCurrentUser = currentUserId === team.user_id
                    const isWinner = matchdayWinners.has(team.team_id)
                    const isLoser = matchdayLosers.has(team.team_id)
                    const isExpanded = expandedTableTeamId === team.team_id
                    return (
                      <Fragment key={team.team_id}>
                        <tr
                          className={`border-b transition-colors cursor-pointer ${
                            isExpanded ? 'bg-slate-700/80 border-slate-600 ring-1 ring-emerald-500/50' :
                            isWinner ? 'bg-emerald-600/40 border-emerald-500 hover:bg-emerald-500/50' :
                            isLoser ? 'bg-red-900/40 border-red-700 hover:bg-red-800/60' :
                            isCurrentUser ? 'bg-emerald-900/30 animate-pulse border-slate-700' : 'border-slate-700 hover:bg-slate-700/50'
                          }`}
                          onClick={() => {
                            setExpandedTableTeamId(prev => prev === team.team_id ? null : team.team_id)
                          }}
                        >
                          <td className="py-1 px-1.5 sm:px-3">
                            {getPositionMedal(pos, isLast)}
                          </td>
                          <td className="py-1 px-1.5 sm:px-3 whitespace-nowrap">
                            <span className="font-bold text-white text-[9px] min-[360px]:text-[10px] sm:text-[15px] uppercase leading-tight flex items-center gap-1.5">
                              {team.user_name}
                              <span className="text-[10px] text-slate-400 font-normal">
                                {isExpanded ? '▲' : '▼'}
                              </span>
                            </span>
                          </td>
                          <td className="py-1 px-1.5 sm:px-3 text-right whitespace-nowrap tabular-nums">
                            <span className="text-base sm:text-xl font-bold text-emerald-400">
                              {(Math.round(team.puntos_totales * 10) / 10).toFixed(1)}
                            </span>
                            <span className="hidden sm:inline text-[8px] sm:text-[10px] text-slate-400 ml-0.5">pts</span>
                          </td>
                          <td className="py-1 px-1.5 sm:px-3 text-center whitespace-nowrap">
                            <span className="text-[10px] sm:text-xs text-white font-semibold">
                              {jugaron}/{total}
                            </span>
                          </td>
                          <td className="hidden sm:table-cell py-1 px-1.5 sm:px-3 text-right whitespace-nowrap">
                            <span className="text-[9px] sm:text-xs font-semibold text-slate-200">{fmtValor(team.valor_total)}</span>
                          </td>
                          <td className="py-1 pl-1.5 sm:pl-3 pr-2 sm:pr-4 text-right whitespace-nowrap tabular-nums">
                            <span className="text-xs sm:text-base font-bold text-white">
                              {jugaron > 0 ? (Math.round(promedio * 10) / 10).toFixed(1) : '—'}
                            </span>
                          </td>
                        </tr>
                        {isExpanded && (
                          <tr className="border-b border-slate-700 bg-slate-900/95">
                            <td colSpan={6} className="p-2 sm:p-4">
                              <div className="max-w-md mx-auto">
                                {renderTeamCard(team, pos)}
                              </div>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Equipos de usuarios - Mini tablas por usuario (desplegable) */}
      {showEquipos && (userTeams.length > 0 ? (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4 gap-4">
          {sortedTeams.map((team, index) => renderTeamCard(team, index + 1))}
        </div>
      ) : (
        <Card>
          <CardContent className="py-12 text-center">
            <Users className="w-12 h-12 text-slate-300 mx-auto mb-4" />
            {availableMatchdays.length === 0 ? (
              <>
                <h3 className="text-lg font-semibold text-slate-900 mb-2">
                  Aún no ha empezado ninguna jornada
                </h3>
                <p className="text-slate-500">
                  Cuando arranque la primera jornada verás aquí los equipos, puntos y valor de cada usuario
                </p>
              </>
            ) : (
              <>
                <h3 className="text-lg font-semibold text-slate-900 mb-2">
                  No hay equipos para esta jornada
                </h3>
                <p className="text-slate-500">
                  Los usuarios aún no han alineado jugadores para esta jornada
                </p>
              </>
            )}
          </CardContent>
        </Card>
      ))}

      {/* Modal de estadísticas del jugador */}
      {modalPlayer !== null && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
          onClick={() => setModalPlayer(null)}
        >
          <div
            className="bg-white rounded-2xl shadow-2xl w-full max-w-2xl max-h-[90vh] overflow-y-auto"
            onClick={e => e.stopPropagation()}
          >
            {/* Cabecera */}
            <div className="sticky top-0 bg-white/95 backdrop-blur-md border-b border-slate-100 p-5 flex justify-between items-start z-10">
              <div className="flex items-center gap-4">
                {getMatchPhoto(modalPlayer) ? (
                  <img key={modalPlayer.id} src={getMatchPhoto(modalPlayer)} onError={(e) => { swapToOriginalPhoto(e, modalPlayer) }} alt={modalPlayer.short_name || ''} className="w-16 h-16 rounded-full object-cover border-4 border-white shadow" />
                ) : (
                  <div className="w-16 h-16 rounded-full bg-slate-200 flex items-center justify-center text-xl font-bold text-slate-600 border-4 border-white shadow">
                    {resolveShirtNumber(modalPlayer.id, modalPlayer.shirt_number) || '?'}
                  </div>
                )}
                <div>
                  <h2 className="text-lg font-bold text-slate-900">
                    {modalPlayer.first_name} {modalPlayer.last_name}
                  </h2>
                  <p className="text-sm text-slate-500">{modalPlayer.short_name}</p>
                </div>
              </div>
              <button
                onClick={() => setModalPlayer(null)}
                className="p-2 bg-slate-100 hover:bg-slate-200 rounded-full text-slate-500 shrink-0"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Cuerpo */}
            <div className="p-4 sm:p-6">
              {modalLoading ? (
                <div className="text-center py-12 text-slate-400">Cargando estadísticas...</div>
              ) : (
                <>
                  {modalPlayer.sanctionReason && (
                    <div className="bg-red-50 border border-red-200 text-red-800 p-3 rounded-lg mb-4 flex items-start gap-3">
                      <AlertTriangle className="w-5 h-5 shrink-0 text-red-500" />
                      <div>
                        <p className="font-bold text-sm">Sanción aplicada</p>
                        <p className="text-sm">{modalPlayer.sanctionReason}</p>
                      </div>
                    </div>
                  )}
                  {!modalPlayer.total_points && modalPlayer.total_points !== 0 ? (
                    <div className="text-center py-12 text-slate-400">
                      <TrendingUp className="w-10 h-10 mx-auto mb-3 opacity-30" />
                      <p>Sin datos de partido para esta jornada</p>
                    </div>
                  ) : (
                    <>
                      {/* Resumen */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-6">
                    <div className="bg-emerald-50 p-3 rounded-xl text-center">
                      <p className="text-emerald-700 text-xs font-semibold">Puntos</p>
                      <p className="text-3xl font-bold text-emerald-600">{Math.round((modalPlayer.total_points ?? 0) * 10) / 10}</p>
                    </div>
                    <div className="bg-slate-50 p-3 rounded-xl text-center">
                      <p className="text-slate-600 text-xs font-semibold">Minutos</p>
                      <p className="text-3xl font-bold text-slate-800">{modalPlayer.minutes_played || 0}′</p>
                    </div>
                    <div className="bg-slate-50 p-3 rounded-xl text-center">
                      <p className="text-slate-600 text-xs font-semibold">Goles</p>
                      <p className="text-3xl font-bold text-slate-800">{modalPlayer.goals || 0}</p>
                    </div>
                    <div className="bg-slate-50 p-3 rounded-xl text-center">
                      <p className="text-slate-600 text-xs font-semibold">Asistencias</p>
                      <p className="text-3xl font-bold text-slate-800">{modalPlayer.assists || 0}</p>
                    </div>
                  </div>
                  <MetricBreakdown player={modalPlayer} />
                    </>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
    
    <PrintView teams={userTeams} matchday={selectedMatchday} division={selectedDivision} />
    </>
  )
}
