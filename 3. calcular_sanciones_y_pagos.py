#!/usr/bin/env python3
"""
Motor de SANCIONES y PAGOS por jornada (se ejecuta al cerrar la jornada).

Para una jornada N:
  1. Calcula, por equipo de usuario, las sanciones de puntos según las reglas
     del juego (league_config) y las escribe en la tabla `penalties`.
  2. Calcula los puntos NETOS (brutos − sanciones), ordena, y reparte los pagos
     de la jornada: top 3 = pay_winner, bottom 3 = pay_loser, resto = pay_rest.
     Ajusta profiles.amount_paid (columna "Importe") con la DIFERENCIA respecto
     a lo ya aplicado (idempotente: reejecutar no cobra dos veces).

Sanciones (cada una pone a 0 los puntos de ciertos jugadores; el penalti es la
suma de esos puntos). Para no penalizar dos veces al mismo jugador, se lleva un
conjunto de jugadores ya anulados y "el mejor del resto" elige entre los que aún
puntúan.

  - JUGADOR PERTENECIENTE A OTRO EQUIPO / OVEJA DOLLY: alineas un jugador que en
    la jornada anterior tenía otro usuario y tú no (modelo de retención; en J1 no
    aplica). No puntúa ese jugador ni el mejor del resto del equipo.
  - SUPERADO Nº JUGADORES DE UN MISMO EQUIPO (> max_players_per_team): no puntúa
    el mejor de ese equipo real, ni el mejor introducido esta jornada de ese equipo.
  - SUPERADO EL PRESUPUESTO: no puntúan los dos jugadores con mayor puntuación.
  - TÁCTICA INCORRECTA (formación no permitida): no puntúa el mejor introducido
    esta jornada en la posición que rebasa el máximo, ni el mejor de los 10 restantes.

Uso:
  SANCTION_MATCHDAY=7 python "3. calcular_sanciones_y_pagos.py"
  (sin variable: procesa la última jornada con partidos ya finalizados)
"""

import os
import sys
from datetime import datetime, timedelta
from supabase import create_client
from dotenv import load_dotenv

load_dotenv()


def _clean(v):
    return v.strip().strip('"').strip("'").strip() if v else v


SUPABASE_URL = _clean(os.environ.get("SUPABASE_URL") or os.environ.get("NEXT_PUBLIC_SUPABASE_URL"))
SUPABASE_KEY = _clean(os.environ.get("SUPABASE_SERVICE_ROLE_KEY") or os.environ.get("SUPABASE_KEY"))

POS_MAP = {
    "goalkeeper": "GK", "gk": "GK",
    "defender": "DEF", "def": "DEF",
    "midfielder": "MID", "mid": "MID",
    "forward": "FWD", "attacker": "FWD", "fwd": "FWD",
}

DEFAULT_CONFIG = {
    "budget_limit": 275,
    "max_players_per_team": 4,
    "formations": ["3-5-2", "3-4-3", "4-4-2", "4-3-3", "4-5-1", "5-4-1", "5-3-2"],
    "pay_winner": 0,
    "pay_loser": 2,
    "pay_rest": 1,
}


def log(msg):
    print(msg, flush=True)


def pos_code(position):
    return POS_MAP.get((position or "").lower(), "MID")


def get_client():
    if not SUPABASE_URL or not SUPABASE_KEY:
        log("❌ Faltan SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY")
        sys.exit(1)
    return create_client(SUPABASE_URL, SUPABASE_KEY)


def load_config(sb):
    try:
        res = sb.table("league_config").select("*").eq("id", 1).limit(1).execute()
        if res.data:
            return {**DEFAULT_CONFIG, **res.data[0]}
    except Exception as e:
        log(f"⚠️ No se pudo leer league_config ({e}); uso valores por defecto")
    return dict(DEFAULT_CONFIG)


def formation_maxes(formations):
    """Máximo permitido de DEF/MID/FWD a lo largo de todas las tácticas válidas."""
    max_def = max_mid = max_fwd = 0
    valid = set()
    for f in formations:
        parts = [p.strip() for p in str(f).split("-")]
        if len(parts) != 3:
            continue
        try:
            d, m, w = int(parts[0]), int(parts[1]), int(parts[2])
        except ValueError:
            continue
        valid.add((d, m, w))
        max_def, max_mid, max_fwd = max(max_def, d), max(max_mid, m), max(max_fwd, w)
    return valid, {"DEF": max_def, "MID": max_mid, "FWD": max_fwd}


def fetch_all(sb, table, columns, eq=None):
    """Carga paginada de una tabla (Supabase limita a 1000 filas)."""
    rows, frm, size = [], 0, 1000
    while True:
        q = sb.table(table).select(columns)
        if eq:
            for k, v in eq.items():
                q = q.eq(k, v)
        page = q.range(frm, frm + size - 1).execute().data or []
        rows.extend(page)
        if len(page) < size:
            break
        frm += size
    return rows


def detect_matchday(sb, ignored=frozenset()):
    """Última jornada con todos sus partidos finalizados (sin contar las ignoradas)."""
    fixtures = fetch_all(sb, "fixtures", "matchday,status")
    by_md = {}
    for f in fixtures:
        md = f.get("matchday")
        if md and md > 0 and md not in ignored:
            by_md.setdefault(md, []).append((f.get("status") or "").lower())
    finished = [md for md, st in by_md.items() if all(s == "finished" for s in st)]
    return max(finished) if finished else None


def chronological_predecessors(fixtures, cfg, fantasy_start):
    by_md = set()
    for f in fixtures:
        md = f.get("matchday")
        if md and md >= fantasy_start:
            by_md.add(md)
            
    # La anterior que existe en el calendario (sin jornadas ignoradas): J24 ← J22.
    prev = {}
    ordered = sorted(by_md)
    for i, md in enumerate(ordered):
        if md > fantasy_start:
            prev[md] = ordered[i - 1] if i > 0 else md - 1
            
    return prev


def best_player(candidates, zeroed, points):
    """Jugador con más puntos entre los candidatos que aún no han sido anulados."""
    best, best_pts = None, None
    for pid in candidates:
        if pid in zeroed:
            continue
        p = points.get(pid, 0)
        if best is None or p > best_pts:
            best, best_pts = pid, p
    return best


def meta_with_frozen_positions(player_meta, rows, team_id, matchday):
    """Catálogo con las posiciones congeladas en la alineación de esa jornada.

    `team_players.position` guarda la demarcación que tenía cada jugador en esa
    jornada: un cambio posterior en `players` no puede convertir en sanción una
    táctica que era válida. Sin snapshot (filas antiguas) vale la del catálogo.
    Mismo criterio que frontend-web/src/lib/infractions.ts.
    """
    own = [r for r in rows if r["team_id"] == team_id
           and r["matchday"] is not None and r["matchday"] <= matchday]
    if not own:
        return player_meta
    source_md = max(r["matchday"] for r in own)
    meta = dict(player_meta)
    for r in own:
        if r["matchday"] == source_md and r.get("position"):
            pid = r["player_id"]
            meta[pid] = {**meta.get(pid, {}), "position": r["position"]}
    return meta


def compute_team_sanctions(lineup, prev_mine, held_by_others_prev, points, player_meta, cfg, valid_formations, pos_max, prev_penalties=None, lineup_prev=None, zeroed_prev=None, lineup_prev_for_changes=None):
    """Devuelve tupla (sanctions, zeroed) para un equipo."""
    sanctions = []
    zeroed = set()

    def zero(pids, label):
        gained = 0
        newly = []
        for pid in pids:
            if pid and pid not in zeroed:
                zeroed.add(pid)
                newly.append(pid)
                gained += points.get(pid, 0)
        if newly:
            sanctions.append((label, gained))

    # Identificar sanciones no resueltas de la jornada anterior
    unresolved_types = set()
    if prev_penalties and lineup_prev:
        for p in prev_penalties:
            if isinstance(p, dict):
                desc = p.get("description", "")
            else:
                desc = p[0] if p else ""
            
            # 1. Dolly rule (exclusividad)
            if desc.startswith("Jugador de "):
                # El formato es "Jugador de {owners_str}: {name}" (o con espacios en el separador)
                clean_desc = desc[:-len(" (no cambiado)")] if desc.endswith(" (no cambiado)") else desc
                parts = clean_desc.split(":")
                if len(parts) >= 2:
                    player_name = parts[-1].strip().lower()
                    # Buscar el ID de ese jugador en lineup_prev
                    offender = None
                    for pid in lineup_prev:
                        name = player_meta.get(pid, {}).get("name", "").lower()
                        if name == player_name:
                            offender = pid
                            break
                    if offender and offender in lineup:
                        # No ha cambiado el jugador que causaba la exclusividad
                        # Se vuelve a penalizar al jugador y al mejor del resto
                        rest = best_player([x for x in lineup if x != offender], zeroed, points)
                        lbl = desc if desc.endswith(" (no cambiado)") else f"{desc} (no cambiado)"
                        zero([offender, rest], lbl)
                        unresolved_types.add("exclusivity")
            
            # 2. Más de max_players_per_team
            elif "jugadores de un mismo equipo" in desc:
                # Contar qué equipo real causaba la infracción en lineup_prev
                real_team_counts_prev = {}
                for pid in lineup_prev:
                    rt = player_meta.get(pid, {}).get("real_team")
                    if rt:
                        real_team_counts_prev[rt] = real_team_counts_prev.get(rt, 0) + 1
                
                for rt, count in real_team_counts_prev.items():
                    if count > cfg["max_players_per_team"]:
                        # Verificar si sigue superando el límite en lineup
                        real_team_counts_now = {}
                        for pid in lineup:
                            rt_now = player_meta.get(pid, {}).get("real_team")
                            if rt_now:
                                real_team_counts_now[rt_now] = real_team_counts_now.get(rt_now, 0) + 1
                        
                        if real_team_counts_now.get(rt, 0) > cfg["max_players_per_team"]:
                            # No se ha resuelto
                            team_players = [pid for pid in lineup if player_meta.get(pid, {}).get("real_team") == rt]
                            best_of_lineup = best_player(lineup, zeroed, points)
                            introduced = [pid for pid in team_players if pid not in prev_mine]
                            exclude = zeroed | ({best_of_lineup} if best_of_lineup else set())
                            best_introduced = best_player(introduced or team_players, exclude, points)
                            lbl = desc if desc.endswith(" (no cambiado)") else f"{desc} (no cambiado)"
                            zero([best_of_lineup, best_introduced], lbl)
                            unresolved_types.add("max_players")
            
            # 3. Presupuesto superado
            elif "Presupuesto superado" in desc:
                total_price = sum(player_meta.get(p, {}).get("precio", 0) or 0 for p in lineup)
                if total_price > cfg["budget_limit"]:
                    # No se ha resuelto
                    first = best_player(lineup, zeroed, points)
                    second = best_player(lineup, zeroed | {first} if first else zeroed, points)
                    lbl = desc if desc.endswith(" (no cambiado)") else f"{desc} (no cambiado)"
                    zero([first, second], lbl)
                    unresolved_types.add("budget")
            
            # 4. Táctica incorrecta
            elif "Táctica incorrecta" in desc:
                counts = {"GK": 0, "DEF": 0, "MID": 0, "FWD": 0}
                for pid in lineup:
                    counts[pos_code(player_meta.get(pid, {}).get("position"))] += 1
                formation = (counts["DEF"], counts["MID"], counts["FWD"])
                if counts["GK"] != 1 or formation not in valid_formations:
                    # No se ha resuelto
                    offending_pos = None
                    for pos in ("DEF", "MID", "FWD"):
                        if counts[pos] > pos_max.get(pos, 0):
                            offending_pos = pos
                            break
                    lbl = desc if desc.endswith(" (no cambiado)") else f"{desc} (no cambiado)"
                    if offending_pos:
                        in_pos = [pid for pid in lineup if pos_code(player_meta.get(pid, {}).get("position")) == offending_pos]
                        introduced = [pid for pid in in_pos if pid not in prev_mine]
                        worst_intro = best_player(introduced or in_pos, zeroed, points)
                        rest = best_player([pid for pid in lineup if pid != worst_intro], zeroed, points)
                        zero([worst_intro, rest], lbl)
                    else:
                        first = best_player(lineup, zeroed, points)
                        rest = best_player([pid for pid in lineup if pid != first], zeroed, points)
                        zero([first, rest], lbl)
                    unresolved_types.add("tactics")

    # 1) Jugador perteneciente a otro usuario (exclusividad / retención)
    # Se evalúa de manera normal para jugadores nuevos no contemplados en el carry-over
    for pid in lineup:
        if pid in held_by_others_prev and pid not in prev_mine:
            name = player_meta.get(pid, {}).get("name", pid)
            owners = held_by_others_prev.get(pid, ["otro usuario"])
            owners_str = ", ".join(owners)
            offender = pid
            rest = best_player([p for p in lineup if p != offender], zeroed, points)
            zero([offender, rest], f"Jugador de {owners_str}: {name}")

    # 2) Superado el nº de jugadores de un mismo equipo real
    if "max_players" not in unresolved_types:
        real_team_count = {}
        for pid in lineup:
            rt = player_meta.get(pid, {}).get("real_team")
            if rt:
                real_team_count[rt] = real_team_count.get(rt, 0) + 1
        for rt, count in real_team_count.items():
            if count > cfg["max_players_per_team"]:
                team_players = [p for p in lineup if player_meta.get(p, {}).get("real_team") == rt]
                best_of_lineup = best_player(lineup, zeroed, points)
                introduced = [p for p in team_players if p not in prev_mine]
                exclude = zeroed | ({best_of_lineup} if best_of_lineup else set())
                best_introduced = best_player(introduced or team_players, exclude, points)
                zero([best_of_lineup, best_introduced],
                     f"Más de {cfg['max_players_per_team']} jugadores de un mismo equipo ({count})")

    # 3) Superado el presupuesto
    if "budget" not in unresolved_types:
        total_price = sum(player_meta.get(p, {}).get("precio", 0) or 0 for p in lineup)
        if total_price > cfg["budget_limit"]:
            first = best_player(lineup, zeroed, points)
            second = best_player(lineup, zeroed | {first} if first else zeroed, points)
            zero([first, second], f"Presupuesto superado ({total_price}M/{cfg['budget_limit']}M)")

    # 4) Táctica incorrecta
    if "tactics" not in unresolved_types:
        counts = {"GK": 0, "DEF": 0, "MID": 0, "FWD": 0}
        for pid in lineup:
            counts[pos_code(player_meta.get(pid, {}).get("position"))] += 1
        formation = (counts["DEF"], counts["MID"], counts["FWD"])
        if counts["GK"] != 1 or formation not in valid_formations:
            offending_pos = None
            for pos in ("DEF", "MID", "FWD"):
                if counts[pos] > pos_max.get(pos, 0):
                    offending_pos = pos
                    break
            if offending_pos:
                in_pos = [p for p in lineup if pos_code(player_meta.get(p, {}).get("position")) == offending_pos]
                introduced = [p for p in in_pos if p not in prev_mine]
                worst_intro = best_player(introduced or in_pos, zeroed, points)
                rest = best_player([p for p in lineup if p != worst_intro], zeroed, points)
                zero([worst_intro, rest], f"Táctica incorrecta ({counts['GK']}-{formation[0]}-{formation[1]}-{formation[2]})")
            else:
                first = best_player(lineup, zeroed, points)
                rest = best_player([p for p in lineup if p != first], zeroed, points)
                zero([first, rest], f"Táctica incorrecta ({counts['GK']}-{formation[0]}-{formation[1]}-{formation[2]})")

    # 5) Exceso de cambios (máx. 3 cambios, salvo J1 y excepción de multas previas)
    changes_base_lineup = lineup_prev_for_changes if lineup_prev_for_changes is not None else lineup_prev
    if changes_base_lineup is not None:
        new_players = {pid for pid in lineup if pid not in changes_base_lineup}
        num_changes = len(new_players)
        
        penalized_prev = zeroed_prev if zeroed_prev else set()
        replaced_penalized = {pid for pid in penalized_prev if pid not in lineup}
        replaced_penalized_count = len(replaced_penalized)
        
        allowed_changes = cfg.get("max_changes_per_matchday", 3) + replaced_penalized_count
        if num_changes > allowed_changes:
            excess = num_changes - allowed_changes
            new_players_sorted = sorted(list(new_players), key=lambda pid: points.get(pid, 0), reverse=True)
            new_players_candidates = [pid for pid in new_players_sorted if pid not in zeroed]
            to_zero = new_players_candidates[:excess]
            zero(to_zero, f"Exceso de cambios ({num_changes} cambios/máx {allowed_changes})")

    # 6) Jugadores duplicados
    player_counts = {}
    for pid in lineup:
        player_counts[pid] = player_counts.get(pid, 0) + 1
        
    has_duplicates = False
    for pid, count in player_counts.items():
        if count > 1:
            has_duplicates = True
            name = player_meta.get(pid, {}).get("name", pid)
            zero([pid], f"Jugador duplicado en la alineación: {name}")
            
    if has_duplicates:
        best_in_team = best_player(lineup, zeroed, points)
        if best_in_team:
            zero([best_in_team], "Sanción por jugador duplicado (Mejor jugador restante)")

    return sanctions, zeroed


def run_matchday(sb, matchday):
    cfg = load_config(sb)
    fantasy_starting_matchday = cfg.get("fantasy_starting_matchday", 1)
    valid_formations, pos_max = formation_maxes(cfg["formations"])
    log(f"⚙️  Config: presupuesto={cfg['budget_limit']}M, máx/equipo={cfg['max_players_per_team']}, "
        f"pagos(g/p/r)={cfg['pay_winner']}/{cfg['pay_loser']}/{cfg['pay_rest']}")

    # Equipos de usuario
    user_teams = fetch_all(sb, "user_teams", "id,user_id")
    team_to_user = {t["id"]: t["user_id"] for t in user_teams}

    # Perfiles de usuario para obtener nombres y división
    profiles = fetch_all(sb, "profiles", "id,full_name,email,division")
    user_names = {
        p["id"]: p.get("full_name") or (p.get("email") or "").split("@")[0] or "otro usuario"
        for p in profiles
    }
    user_divisions = {
        p["id"]: p.get("division")
        for p in profiles
    }
    team_to_username = {
        t["id"]: user_names.get(t["user_id"], "otro usuario")
        for t in user_teams
    }

    # 1. Obtener todas las alineaciones registradas hasta la jornada actual
    all_tp = fetch_all(sb, "team_players", "team_id,player_id,matchday,position")

    def get_lineup_for_matchday(tp_list, team_id, m):
        max_md = None
        for r in tp_list:
            if r["team_id"] == team_id and r["matchday"] is not None and r["matchday"] <= m:
                if max_md is None or r["matchday"] > max_md:
                    max_md = r["matchday"]
        if max_md is None:
            return []
        return [r["player_id"] for r in tp_list if r["team_id"] == team_id and r["matchday"] == max_md]

    # Catálogo de jugadores (posición, equipo real, precio, nombres)
    players = fetch_all(sb, "players", "id,position,team_id,precio,short_name,first_name")
    player_meta = {
        p["id"]: {
            "position": p.get("position"),
            "real_team": p.get("team_id"),
            "precio": p.get("precio") or 0,
            "name": p.get("short_name") or p.get("first_name") or p.get("id"),
        }
        for p in players
    }

    # Puntos por jugador en todas las jornadas hasta la jornada actual.
    # La jornada de una puntuación es la del PARTIDO en el que se logró: cada
    # partido puntúa en la suya, también los adelantados o aplazados que se
    # juegan fuera de su hueco del calendario. `player_scores.matchday` está sin
    # rellenar (siempre NULL), así que fiarse de esa columna dejaba `scores_by_md`
    # vacío y todos los equipos a 0 puntos.
    # Las jornadas ignoradas (Admin) no existen para el juego: sus partidos no
    # puntúan y la jornada siguiente viene de la anterior (J24 ← J22).
    ignored = ignored_matchdays(cfg)
    all_fixtures = [f for f in fetch_all(sb, "fixtures", "id,matchday,start_time,status")
                    if f.get("matchday") not in ignored]
    all_tp = [r for r in all_tp if r.get("matchday") not in ignored]
    fixture_md = {
        f["id"]: f["matchday"]
        for f in all_fixtures
        if f.get("id") and f.get("matchday")
    }

    scores_all = fetch_all(sb, "player_scores", "player_id,total_points,matchday,fixture_id")
    scores_by_md = {}
    for s in scores_all:
        md = s.get("matchday") or fixture_md.get(s.get("fixture_id"))
        if md is not None and md <= matchday:
            pid = s["player_id"]
            scores_by_md.setdefault(md, {})[pid] = scores_by_md.setdefault(md, {}).get(pid, 0) + (s.get("total_points") or 0)

    # 2. Calcular de manera secuencial hasta la jornada actual, DIVISIÓN A DIVISIÓN.
    #
    # Cada división es una liga independiente: la regla de exclusividad ("jugador
    # de otro usuario") solo puede mirar a los rivales de la misma tabla. Antes
    # este bucle recorría todos los equipos juntos, así que alinear a un jugador
    # que tenía alguien de otra división generaba multa y se cobraba de verdad,
    # mientras que la web —que sí calcula por división— no la mostraba.
    #
    # Los usuarios sin división asignada quedan fuera del juego: no se les
    # calculan sanciones ni entran en el reparto de pagos. Las divisiones se
    # asignan antes de la primera jornada, así que esto solo pasa por descuido.
    teams_by_division = {1: [], 2: [], 3: []}
    unassigned_teams = []
    for t in user_teams:
        div = user_divisions.get(t["user_id"])
        if div in (1, 2, 3):
            teams_by_division[div].append(t["id"])
        else:
            unassigned_teams.append(t["id"])

    if unassigned_teams:
        log(f"⚠️  {len(unassigned_teams)} equipo(s) sin división asignada: se excluyen de sanciones y pagos")

    # La jornada en la que arranca el juego no tiene "anterior" a efectos de
    # sanciones: se sale de cero aunque la liga real lleve jornadas jugadas.
    start_md = max(1, fantasy_starting_matchday)
    # De qué jornada viene cada jornada en el calendario (ver el helper).
    prev_of = chronological_predecessors(all_fixtures, cfg, start_md)
    for md in sorted(prev_of):
        if prev_of[md] != md - 1 and md <= matchday:
            log(f"📅 La J{md} viene de la J{prev_of[md]} (partido fuera de orden), no de la J{md - 1}")


    lineup_history = {}
    zeroed_history = {}
    penalties_history = {}
    for m in range(start_md - 1, matchday + 1):
        lineup_history[m] = {}
        zeroed_history[m] = {}
        penalties_history[m] = {}

    user_teams_ids = [tid for div_teams in teams_by_division.values() for tid in div_teams]

    for division, division_team_ids in teams_by_division.items():
        if not division_team_ids:
            continue

        # Estado previo al arranque: nadie arrastra plantilla ni exclusividad.
        for tid in division_team_ids:
            lineup_history[start_md - 1][tid] = []
            zeroed_history[start_md - 1][tid] = set()
            penalties_history[start_md - 1][tid] = []

        for m in range(start_md, matchday + 1):
            if m in ignored:
                # Jornada ignorada: se arrastra el estado de la anterior tal
                # cual, así la siguiente compara (cambios, exclusividad, multas
                # arrastradas) con la última jornada que sí se jugó.
                for tid in division_team_ids:
                    lineup_history[m][tid] = lineup_history[m - 1][tid]
                    zeroed_history[m][tid] = zeroed_history[m - 1][tid]
                    penalties_history[m][tid] = penalties_history[m - 1][tid]
                continue

            for tid in division_team_ids:
                lineup_history[m][tid] = get_lineup_for_matchday(all_tp, tid, m)

            # Jornada de la que viene m a efectos de PLANTILLA (cambios y
            # exclusividad). Las multas arrastradas y los jugadores anulados
            # siguen mirando a m - 1: salen de la última jornada PUNTUADA, y la
            # jornada de un partido adelantado no se puntúa hasta el final.
            prev_lineup_m = prev_of.get(m, m - 1)
            if prev_lineup_m not in lineup_history:
                lineup_history[prev_lineup_m] = {}
            for tid in division_team_ids:
                if tid in lineup_history[prev_lineup_m]:
                    continue
                # El predecesor va por delante en número (partido adelantado):
                # su once es el que se guardó para ESA jornada; si el usuario no
                # llegó a tocarla, se cae a la regla de siempre.
                exact = [r["player_id"] for r in all_tp
                         if r["team_id"] == tid and r["matchday"] == prev_lineup_m]
                lineup_history[prev_lineup_m][tid] = exact or get_lineup_for_matchday(all_tp, tid, m - 1)

            # Dueños en la jornada de la que viene m, solo entre equipos de ESTA división.
            held_by_others_prev_m = {}
            for tid in division_team_ids:
                held_by_others_prev_m[tid] = {}
                for owner_tid in division_team_ids:
                    if owner_tid == tid:
                        continue
                    owner_name = team_to_username.get(owner_tid, "otro usuario")
                    for pid in lineup_history[prev_lineup_m][owner_tid]:
                        held_by_others_prev_m[tid].setdefault(pid, []).append(owner_name)

            points_m = scores_by_md.get(m, {})
            for tid in division_team_ids:
                lineup = lineup_history[m][tid]
                if not lineup:
                    zeroed_history[m][tid] = set()
                    penalties_history[m][tid] = []
                    continue

                is_first = m == start_md
                # En la primera jornada del juego no hay plantilla previa que
                # respetar: cambios libres y libertad para alinear a cualquiera.
                prev_mine = set() if is_first else set(lineup_history[prev_lineup_m][tid])
                held_by_others_prev = {} if is_first else held_by_others_prev_m[tid]
                prev_penalties = None if is_first else penalties_history[m - 1][tid]
                lineup_prev = None if is_first else lineup_history[prev_lineup_m][tid]
                zeroed_prev = None if is_first else zeroed_history[m - 1][tid]

                prev_changes_m = start_md - 1 if is_first else (prev_lineup_m if prev_lineup_m <= m else m - 1)
                lineup_prev_for_changes = None if is_first else set(lineup_history[prev_changes_m][tid])

                sanctions, zeroed = compute_team_sanctions(
                    lineup, prev_mine, held_by_others_prev, points_m,
                    meta_with_frozen_positions(player_meta, all_tp, tid, m),
                    cfg, valid_formations, pos_max,
                    prev_penalties=prev_penalties, lineup_prev=lineup_prev, zeroed_prev=zeroed_prev,
                    lineup_prev_for_changes=lineup_prev_for_changes
                )

                zeroed_history[m][tid] = zeroed
                penalties_history[m][tid] = sanctions

    # Contar sanciones previas por usuario para aplicar delta económico
    old_pen_res = sb.table("penalties").select("user_id").eq("matchday", matchday).execute()
    old_pen_counts = {}
    if old_pen_res.data:
        for row in old_pen_res.data:
            uid = row.get("user_id")
            if uid:
                old_pen_counts[uid] = old_pen_counts.get(uid, 0) + 1

    # Limpia sanciones previas de esta jornada (idempotencia)
    try:
        sb.table("penalties").delete().eq("matchday", matchday).execute()
    except Exception as e:
        log(f"⚠️ No se pudieron borrar sanciones previas: {e}")

    results = []  # (team_id, user_id, raw, penalty, net)
    penalty_rows = []
    for team_id in user_teams_ids:
        user_id = team_to_user.get(team_id)
        lineup = lineup_history[matchday][team_id]
        if not lineup:
            continue

        points_now = scores_by_md.get(matchday, {})
        raw = sum(points_now.get(p, 0) for p in lineup)
        sanctions = penalties_history[matchday][team_id]
        penalty_total = sum(pts for _, pts in sanctions)
        for desc, pts in sanctions:
            penalty_rows.append({
                "team_id": team_id, "user_id": user_id,
                "matchday": matchday, "description": desc, "points": round(pts, 2),
                # La división se guarda con la multa para que las vistas no
                # tengan que volver a cruzar contra `profiles` para filtrarla.
                "division": user_divisions.get(user_id),
            })
        
        # Calcular diferencia de multas para este usuario
        if user_id:
            old_count = old_pen_counts.get(user_id, 0)
            new_count = len(sanctions)
            infraction_cost = cfg.get("infraction_penalty_cost", 3)
            delta_infraction = float(new_count - old_count) * float(infraction_cost)
            
            if delta_infraction != 0:
                prof = sb.table("profiles").select("infraction_penalties").eq("id", user_id).limit(1).execute()
                base_inf = float(prof.data[0]["infraction_penalties"] or 0) if prof.data else 0
                sb.table("profiles").update({"infraction_penalties": base_inf + delta_infraction}).eq("id", user_id).execute()

        results.append((team_id, user_id, raw, penalty_total, raw - penalty_total))

    # Usuarios que tenían multas en esta jornada y ya no: hay que devolverles el
    # importe. Pasa al recalcular con el aislamiento por división (multas que
    # antes se cobraban por culpa de rivales de otra tabla) y con quien se haya
    # quedado sin división asignada.
    infraction_cost = cfg.get("infraction_penalty_cost", 3)
    still_sanctioned = {uid for _, uid, _, _, _ in results if uid}
    for uid, old_count in old_pen_counts.items():
        if uid in still_sanctioned or old_count == 0:
            continue
        delta_infraction = -float(old_count) * float(infraction_cost)
        prof = sb.table("profiles").select("infraction_penalties").eq("id", uid).limit(1).execute()
        base_inf = float(prof.data[0]["infraction_penalties"] or 0) if prof.data else 0
        sb.table("profiles").update({"infraction_penalties": base_inf + delta_infraction}).eq("id", uid).execute()
        log(f"↩️  Devueltas {old_count} multa(s) a un usuario que ya no las tiene en la jornada {matchday}")

    if penalty_rows:
        sb.table("penalties").insert(penalty_rows).execute()
    log(f"⚖️  {len(penalty_rows)} sanción(es) registrada(s) en la jornada {matchday}")

    # Agrupar resultados por división para el reparto de pagos (1/4 ganan, 1/4 pierden).
    # `results` ya solo contiene equipos con división asignada.
    div_results = {1: [], 2: [], 3: []}
    for r in results:
        team_id, user_id, raw, pen, net = r
        div = user_divisions.get(user_id)
        if div in (1, 2, 3):
            div_results[div].append(r)

    for div in div_results:
        div_results[div].sort(key=lambda x: x[4], reverse=True)
    
    winners = set()
    losers = set()
    
    def get_count(perc):
        try:
            return max(0, int(perc))
        except (ValueError, TypeError):
            return 3

    # 1ª División
    r1 = div_results[1]
    n1 = len(r1)
    q1_win = get_count(cfg.get("div1_win_percent", 3))
    q1_lose = get_count(cfg.get("div1_lose_percent", 3))
    for i in range(q1_win):
        if i < n1: winners.add(r1[i][0])
    for i in range(q1_lose):
        idx = n1 - 1 - i
        if idx >= q1_win: losers.add(r1[idx][0])

    # 2ª División
    r2 = div_results[2]
    n2 = len(r2)
    q2_win = get_count(cfg.get("div2_win_percent", 3))
    q2_lose = get_count(cfg.get("div2_lose_percent", 3))
    for i in range(q2_win):
        if i < n2: winners.add(r2[i][0])
    for i in range(q2_lose):
        idx = n2 - 1 - i
        if idx >= q2_win: losers.add(r2[idx][0])

    # 3ª División
    r3 = div_results[3]
    n3 = len(r3)
    q3_win = get_count(cfg.get("div3_win_percent", 3))
    q3_lose = get_count(cfg.get("div3_lose_percent", 3))
    for i in range(q3_win):
        if i < n3: winners.add(r3[i][0])
    for i in range(q3_lose):
        idx = n3 - 1 - i
        if idx >= q3_win: losers.add(r3[idx][0])

    # El ranking general lo mantenemos para guardarlo en la base de datos
    ranked = sorted(results, key=lambda r: r[4], reverse=True)

    for rank, (team_id, user_id, raw, pen, net) in enumerate(ranked, start=1):
        if team_id in winners:
            amount = cfg["pay_winner"]
        elif team_id in losers:
            amount = cfg["pay_loser"]
        else:
            amount = cfg["pay_rest"]

        # Aplica la DIFERENCIA respecto a lo ya cobrado en esta jornada
        prev = sb.table("matchday_payments").select("amount").eq("team_id", team_id).eq("matchday", matchday).limit(1).execute()
        prev_amount = prev.data[0]["amount"] if prev.data else 0
        delta = float(amount) - float(prev_amount or 0)

        if delta != 0 and user_id:
            prof = sb.table("profiles").select("amount_paid").eq("id", user_id).limit(1).execute()
            base = float(prof.data[0]["amount_paid"] or 0) if prof.data else 0
            sb.table("profiles").update({"amount_paid": base + delta}).eq("id", user_id).execute()

        sb.table("matchday_payments").upsert({
            "team_id": team_id, "user_id": user_id, "matchday": matchday,
            "net_points": net, "rank": rank, "amount": amount,
        }, on_conflict="team_id,matchday").execute()

    log(f"💶  Pagos aplicados: {len(winners)} ganador(es), {len(losers)} perdedor(es), "
        f"{len(ranked) - len(winners) - len(losers)} resto")




def ignored_matchdays(cfg):
    """Jornadas marcadas en Admin → Jornadas ignoradas (league_config.ignored_matchdays,
    migración 047). No cuentan para el juego: ni sanciones ni pagos."""
    out = set()
    for item in cfg.get("ignored_matchdays") or []:
        try:
            md = int((item or {}).get("matchday"))
        except (TypeError, ValueError, AttributeError):
            continue
        if md > 0:
            out.add(md)
    return out


def clear_ignored_matchday(sb, cfg, matchday):
    """Deshace lo cobrado en una jornada ignorada: devuelve multas y pagos y borra
    sus filas. Idempotente: si no hay filas no hace nada."""
    infraction_cost = float(cfg.get("infraction_penalty_cost", 3))

    pen = sb.table("penalties").select("user_id").eq("matchday", matchday).execute().data or []
    pen_counts = {}
    for row in pen:
        uid = row.get("user_id")
        if uid:
            pen_counts[uid] = pen_counts.get(uid, 0) + 1
    for uid, count in pen_counts.items():
        prof = sb.table("profiles").select("infraction_penalties").eq("id", uid).limit(1).execute()
        base = float(prof.data[0]["infraction_penalties"] or 0) if prof.data else 0
        sb.table("profiles").update({"infraction_penalties": base - count * infraction_cost}).eq("id", uid).execute()
    if pen:
        sb.table("penalties").delete().eq("matchday", matchday).execute()

    pays = sb.table("matchday_payments").select("team_id,user_id,amount").eq("matchday", matchday).execute().data or []
    paid_by_user = {}
    for row in pays:
        uid = row.get("user_id")
        if uid:
            paid_by_user[uid] = paid_by_user.get(uid, 0.0) + float(row.get("amount") or 0)
    for uid, amount in paid_by_user.items():
        if amount == 0:
            continue
        prof = sb.table("profiles").select("amount_paid").eq("id", uid).limit(1).execute()
        base = float(prof.data[0]["amount_paid"] or 0) if prof.data else 0
        sb.table("profiles").update({"amount_paid": base - amount}).eq("id", uid).execute()
    if pays:
        sb.table("matchday_payments").delete().eq("matchday", matchday).execute()

    if pen or pays:
        log(f"🚫 Jornada {matchday} ignorada: devueltas {len(pen)} multa(s) y {len(pays)} pago(s)")


def main():
    sb = get_client()
    cfg = load_config(sb)
    env_md = os.environ.get("SANCTION_MATCHDAY", "").strip()
    matchday = int(env_md) if env_md.isdigit() else detect_matchday(sb, ignored_matchdays(cfg))
    if not matchday:
        log("ℹ️ No hay ninguna jornada finalizada que procesar")
        return
        
    # Jornadas ignoradas: se limpian siempre (también las ya procesadas antes de
    # marcarlas), y si la que toca procesar es una de ellas no se cobra nada.
    ignored = ignored_matchdays(cfg)
    for md in sorted(ignored):
        clear_ignored_matchday(sb, cfg, md)
    if matchday in ignored:
        log(f"🚫 La jornada {matchday} está ignorada en el juego. No se calculan sanciones ni pagos.")
        return

    fantasy_starting_matchday = cfg.get("fantasy_starting_matchday", 1)
    if matchday < fantasy_starting_matchday:
        log(f"ℹ️ La jornada {matchday} es anterior al inicio de la liga ({fantasy_starting_matchday}). No se calculan sanciones ni pagos.")
        return
        
    log("=" * 60)
    log(f"🏁 Procesando sanciones y pagos de la jornada {matchday}")
    log("=" * 60)
    run_matchday(sb, matchday)
    log("✅ Hecho")

if __name__ == "__main__":
    main()
