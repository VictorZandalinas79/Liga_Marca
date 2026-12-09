import { createClient } from '@/lib/supabase/client'
import type { FixtureLite } from '@/lib/locked-teams-core'
import { withoutIgnoredFixtures } from '@/lib/ignored-matchdays'

// Calendario (fixtures + league_config) compartido por todos los hooks del
// cliente que calculan bloqueos y jornadas.
//
// Antes cada hook lo pedía por su cuenta cada minuto: en el dashboard se
// montan useMatchdayLock (layout + 2 en la página), useOpenMatchdays y
// useLockedTeams, o sea 5 descargas por minuto de la tabla fixtures entera
// (~490 KB/min por pestaña, medido el 13/09/2026), que agotaban el egress del
// plan gratuito de Supabase. Ahora sale una vez por TTL_MS para toda la
// pestaña, sin el join a real_teams: los nombres de equipo no cambian y se
// piden una sola vez.

export type CalendarFixture = FixtureLite & { momento: string | null }

export type LeagueConfigRow = {
  matchday_start_hours_before: number | null
  matchday_start_hours_before_midweek: number | null
  matchday_start_hours_before_weekend: number | null
  matchday_end_hours_after: number | null
  fantasy_starting_matchday: number | null
  /** Admin → Jornadas ignoradas (migración 047). Sus partidos ya vienen quitados de `fixtures`. */
  ignored_matchdays?: unknown
}

export type Calendar = {
  fixtures: CalendarFixture[] | null
  config: LeagueConfigRow | null
}

// Algo menos que el minuto de refresco de los hooks, para que el tick de cada
// minuto vea la caché caducada y la renueve una sola vez. Solo se usa con
// partidos en juego o a punto de empezar, cuando cambian estado y marcador.
const LIVE_TTL_MS = 55 * 1000
// Fuera de esas ventanas el calendario apenas cambia (horarios, aplazamientos):
// releerlo cada minuto costaba ~18 MB/día de egress por pestaña abierta.
const IDLE_TTL_MS = 5 * 60 * 1000
// Ventana "en juego": desde 1 h antes del inicio hasta 4 h después.
const LIVE_BEFORE_MS = 60 * 60 * 1000
const LIVE_AFTER_MS = 4 * 60 * 60 * 1000

function hasFixturesInPlay(fixtures: CalendarFixture[] | null, now: number): boolean {
  return (fixtures || []).some(f => {
    if ((f.status || '').toLowerCase() === 'live') return true
    if (!f.start_time) return false
    const t = new Date(f.start_time).getTime()
    return now >= t - LIVE_BEFORE_MS && now <= t + LIVE_AFTER_MS
  })
}

function isFresh(entry: { at: number; value: Calendar }, now: number): boolean {
  // Pestaña en segundo plano: nadie mira la cuenta atrás, se sirve lo que hay.
  // Al volver a primer plano, el siguiente tick de los hooks ya la renueva.
  if (typeof document !== 'undefined' && document.hidden) return true
  const ttl = hasFixturesInPlay(entry.value.fixtures, now) ? LIVE_TTL_MS : IDLE_TTL_MS
  return now - entry.at < ttl
}

let cached: { at: number; value: Calendar } | null = null
let inFlight: Promise<Calendar> | null = null
let teamNames: Map<string, string> | null = null

/** Fuerza la relectura en la siguiente llamada (p. ej. tras cambiar la config de la liga). */
export function invalidateCalendar() {
  cached = null
}

export function loadCalendar(): Promise<Calendar> {
  if (cached && isFresh(cached, Date.now())) return Promise.resolve(cached.value)
  if (inFlight) return inFlight

  inFlight = (async () => {
    const supabase = createClient()
    const [fixturesRes, configRes, teamsRes] = await Promise.all([
      supabase
        .from('fixtures')
        .select('id, matchday, momento, start_time, status, home_team_id, away_team_id')
        .order('start_time', { ascending: true }),
      supabase
        .from('league_config')
        .select('matchday_start_hours_before, matchday_start_hours_before_midweek, matchday_start_hours_before_weekend, matchday_end_hours_after, fantasy_starting_matchday, ignored_matchdays')
        .eq('id', 1)
        .maybeSingle(),
      teamNames ? null : supabase.from('real_teams').select('id, name'),
    ])

    if (teamsRes?.data) {
      teamNames = new Map(teamsRes.data.map(t => [t.id, t.name]))
    }

    const nameOf = (id: string | null) => {
      const name = id ? teamNames?.get(id) : undefined
      return name ? { name } : undefined
    }

    // Sin config válida no sabemos qué jornadas están ignoradas (ignored_matchdays):
    // devolver los fixtures sin filtrar provocaría bloqueos falsos (p.ej. J23).
    // Si hay caché válida previa, la reutilizamos; si no, devolvemos null sin
    // cachear para que el siguiente tick lo reintente.
    if (fixturesRes.error || !fixturesRes.data || configRes.error || !configRes.data) {
      if (cached) return cached.value
      return {
        fixtures: null,
        config: (configRes.data as LeagueConfigRow | null) ?? null,
      }
    }

    // Las jornadas ignoradas no existen para el juego: sus partidos no cierran
    // el mercado, no bloquean jugadores ni cuentan como jornada en curso.
    const fixtures = withoutIgnoredFixtures(fixturesRes.data, configRes.data.ignored_matchdays).map(f => ({
      ...f,
      home_team: nameOf(f.home_team_id),
      away_team: nameOf(f.away_team_id),
    })) as CalendarFixture[]

    const value: Calendar = { fixtures, config: configRes.data as LeagueConfigRow }
    cached = { at: Date.now(), value }
    return value
  })().finally(() => {
    inFlight = null
  })

  return inFlight
}
