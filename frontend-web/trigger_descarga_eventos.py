#!/usr/bin/env python3
"""
Script para descargar eventos de un partido específico y subirlos a Supabase.
Se usa desde la UI cuando se hace click en "Sincronizar partido".

Uso: python trigger_descarga_eventos.py <fixture_id> <match_id>

El sistema de puntuación se carga desde scoring_rules.json en la raíz del proyecto.
Modifica ese archivo para cambiar las puntuaciones sin tocar este código.
"""

import os
import sys
import json
import time
import requests
import difflib
import unicodedata
from datetime import datetime
from pathlib import Path
from supabase import create_client, Client
from postgrest.types import ReturnMethod
from dotenv import load_dotenv

load_dotenv()

# Configuración
SDAPI_OUTLET_KEY = "ft1tiv1inq7v1sk3y9tv12yh5"
SUPABASE_URL = os.environ.get("SUPABASE_URL") or os.environ.get("NEXT_PUBLIC_SUPABASE_URL")
SUPABASE_KEY = os.environ.get("SUPABASE_SERVICE_ROLE_KEY") or os.environ.get("SUPABASE_ANON_KEY")
BASE_OUTPUT_PATH = Path("./data/Partidos_Individuales")

# Debug: print env vars
print(f"DEBUG: SUPABASE_URL={SUPABASE_URL}")
print(f"DEBUG: SUPABASE_KEY present={bool(SUPABASE_KEY)}")

# Mapa de posiciones (Biwenger/Opta -> codigo interno). A nivel de modulo porque
# lo necesitan tanto 'load_positions' como la promocion de provisionales.
POS_MAP = {
    'goalkeeper': 'POR', 'portero': 'POR', 'g': 'POR', 'gk': 'POR',
    'defender': 'DEF', 'defensa': 'DEF', 'd': 'DEF', 'df': 'DEF',
    'midfielder': 'MED', 'centrocampista': 'MED', 'm': 'MED', 'mf': 'MED',
    'attacker': 'DEL', 'striker': 'DEL', 'forward': 'DEL', 'delantero': 'DEL', 'a': 'DEL', 'f': 'DEL', 'fw': 'DEL'
}

# Sistema de puntuación inicial
BASE_SCORE = 0

# Qualifier IDs (se mantienen para compatibilidad con el parsing de eventos)
Q_LONG_BALL = 1
Q_CROSS = 2
Q_THROUGH_BALL = 4
Q_PLAYERS_INVOLVED = 30
Q_YELLOW = 31
Q_SECOND_YELLOW = 32
Q_RED = 33
Q_OWN_GOAL = 28
Q_PENALTY = 9
Q_HEAD = 15
Q_FREE_KICK_SHOT = 26
Q_LAST_LINE = 14
Q_DEF_BLOCK = 94
Q_LAY_OFF = 156
Q_INTENT_ASSIST = 154
Q_BIG_CHANCE = 214
Q_PULL_BACK = 195
Q_SWITCH_PLAY = 196
Q_ASSIST = 210
Q_SECOND_ASSIST = 218
Q_PASS_END_X = 140
Q_PASS_END_Y = 141
Q_BLOCKED_PASS_QF = 236
Q_BLOCKED_CROSS = 185
Q_PARRIED_SAFE = 173
Q_PARRIED_DANGER = 174
Q_FUMBLE = 381
Q_CORNER = 6
Q_FREE_KICK = 5
Q_PEN_SCORED = 186
Q_PEN_SAVED = 187
Q_PEN_MISSED = 188
Q_ERROR_LED_SHOT = 169
Q_ERROR_LED_GOAL = 170
Q_OVERRUN = 211


def load_scoring_rules_from_supabase():
    """Intenta cargar las reglas desde la tabla scoring_config en Supabase.

    Devuelve el dict de reglas o None si no hay credenciales, no existe la fila
    o falla la consulta (nunca lanza: la puntuación cae al JSON del repo)."""
    if not SUPABASE_URL or not SUPABASE_KEY:
        return None
    try:
        client = create_client(SUPABASE_URL, SUPABASE_KEY)
        response = client.table('scoring_config').select('rules').eq('id', 1).single().execute()
        rules = getattr(response, 'data', None)
        rules = rules.get('rules') if isinstance(rules, dict) else None
        if rules:
            print("✅ Reglas de puntuación cargadas desde Supabase (scoring_config)")
            print(f"   Versión: {rules.get('version', 'N/A')}")
            return rules
    except Exception as e:
        print(f"⚠️ No se pudieron leer reglas de Supabase, usando JSON local: {e}")
    return None


def load_scoring_rules():
    """Carga las reglas de puntuación: primero Supabase, luego scoring_rules.json."""
    # 1) Fuente de verdad editable desde Admin: tabla scoring_config en Supabase.
    rules = load_scoring_rules_from_supabase()
    if rules:
        return rules

    # 2) Fallback: scoring_rules.json en la raíz del proyecto.
    possible_paths = [
        Path(__file__).parent.parent / 'scoring_rules.json',
        Path(__file__).parent / 'scoring_rules.json',
        Path('scoring_rules.json'),
    ]

    for path in possible_paths:
        if path.exists():
            try:
                with open(path, 'r', encoding='utf-8') as f:
                    rules = json.load(f)
                print(f"✅ Reglas de puntuación cargadas desde: {path}")
                print(f"   Versión: {rules.get('version', 'N/A')}")
                return rules
            except Exception as e:
                print(f"⚠️ Error al cargar {path}: {e}")

    # Si no se encuentra, devolver reglas por defecto
    print("⚠️ No se encontró scoring_rules.json, usando reglas por defecto")
    return {
        "version": "default",
        "participation": {"starter_bonus": 2, "substitute_bonus": 1, "minutes_threshold": 59},
        "events": {
            "goal": {"POR": 6, "DEF": 6, "MED": 5, "DEL": 4},
            "own_goal": {"all": -2},
            "assist_goal": {"all": 3},
            "assist_no_goal": {"all": 1},
            "clean_sheet": {"POR": 4, "DEF": 3, "MED": 2, "DEL": 1, "min_minutes": 59},
            "goal_conceded": {"POR": -2, "DEF": -2, "MED": -1, "DEL": -1},
            "save_per_2": {"all": 1},
            "penalty_save": {"all": 5},
            "penalty_missed": {"all": -2},
            "penalty_won": {"all": 2},
            "penalty_conceded": {"all": -2},
            "yellow_card": {"all": -1},
            "red_card": {"all": -3}
        }
    }


def normalize_name(name):
    """Nombre comparable: sin acentos, sin puntuación, en minúsculas."""
    if not name:
        return ""
    sin_acentos = "".join(
        c for c in unicodedata.normalize("NFD", str(name))
        if unicodedata.category(c) != "Mn"
    )
    limpio = "".join(c if c.isalnum() or c.isspace() else " " for c in sin_acentos.lower())
    return " ".join(limpio.split())


class MatchEventDownloader:
    def __init__(self, fixture_id: str, match_id: str):
        self.fixture_id = fixture_id
        self.match_id = match_id
        self.supabase = create_client(SUPABASE_URL, SUPABASE_KEY)

        # Cargar reglas de puntuación desde JSON
        self.scoring_rules = load_scoring_rules()
        self.participation_rules = self.scoring_rules.get('participation', {})
        self.events_rules = self.scoring_rules.get('events', {})

        self.positions_table = {}
        self.players_team = {}
        self.player_names = {}
        self.entry_minutes = {}
        self.total_minutes = {}
        self.on_pitch = set()
        self.bench_players = set()  # Suplentes convocados que no han entrado al campo
        self.teams = set()
        self.points = {}
        self.stats = {}
        self.team_total_events = {} # NUEVO: Para calcular el % de participación
        self.processed_events = set()
        self.provisional_players = {} # team_id -> [prov_players]
        self.event_seq = 0 # Secuencia global de eventos procesados
        self.shots_by_event_id = {} # Mapeo eventId -> (x, y) para tracking de Calidad Parada
        self.player_calidad_parada = {} # player_id -> valor acumulado (Relevo)
        self.team_goals_conceded = {}
        self.team_goals_scored = {}
        self.player_positions_map = {}
        self.sub_events = {} # NUEVO: eventId -> playerId (para cruzar suplentes y titulares)
        self.opta_players_meta = {} # Mapeo pid -> {dateOfBirth, shirtNumber, name, ...}
        self._db_ids = None     # ids de players ya en BD (precarga de upload_to_supabase)
        self._by_external = {}  # external_id -> players.id
        self.home_team_id = None
        self.away_team_id = None
        self.matchday = None

    def get_position_points(self, rule_key: str, position: str) -> float:
        """Obtiene los puntos para una regla y posición específicas."""
        # 1) Buscar en self.events_rules (ej. goal, own_goal, assist_goal, save, clearances, etc.)
        rule = self.events_rules.get(rule_key)
        if rule is not None:
            if isinstance(rule, dict):
                val = rule.get(position, rule.get('all', 0.0))
                return float(val) if val is not None else 0.0
            return float(rule)

        # 2) Buscar en self.scoring_rules['penalties_per_X'] (ej. lost_balls)
        penalties = self.scoring_rules.get('penalties_per_X', {})
        if rule_key in penalties:
            p_rule = penalties.get(rule_key, {})
            pos_rule = p_rule.get(position, p_rule.get('all', {}))
            if isinstance(pos_rule, dict):
                val = pos_rule.get('points', 0.0)
                return float(val) if val is not None else 0.0
            return float(pos_rule)

        # 3) Fallback para ball_recoveries u otras métricas no definidas en el JSON
        defaults = {
            'lost_balls': -0.1,
            'ball_recoveries': 0.1,
            'clearances': 0.5,
            'shots_on_target': 0.3,
            'takeons_won': 0.5,
            'box_entries': 0.1,
            'save': 0.5
        }
        return float(defaults.get(rule_key, 0.0))

    def load_headers(self):
        headers_path = Path('backend-engine/headers/headers.json')
        if headers_path.exists():
            try:
                with open(headers_path, 'r', encoding='utf-8') as f:
                    headers = json.load(f)
                headers = {k: v for k, v in headers.items() if not k.startswith(':')}
                for k in ['Host', 'Authority', 'authority', 'host']:
                    headers.pop(k, None)
                return headers
            except Exception as e:
                print(f"⚠️ Error al cargar headers: {e}")
        return {
            'Referer': 'https://www.scoresway.com/',
            'User-Agent': 'Mozilla/5.0'
        }

    def download_squads(self):
        print(f"\n📥 Descargando squads para el partido {self.match_id}...")
        squads_dir = BASE_OUTPUT_PATH / self.match_id / "squads"
        squads_dir.mkdir(parents=True, exist_ok=True)
        headers = self.load_headers()

        url_match = (f"https://api.performfeeds.com/soccerdata/matchevent/"
                     f"{SDAPI_OUTLET_KEY}/{self.match_id}"
                     f"?_fmt=jsonp&_rt=c&_lcl=en&sps=widgets&_clbk=callback")
        try:
            res = requests.get(url_match, headers=headers, timeout=15)
            content = res.text
            start = content.find('{')
            end = content.rfind('}')
            if start == -1 or end == -1:
                self.load_teams_from_db()
                return False

            data = json.loads(content[start:end+1])
            if "errorCode" in data:
                self.load_teams_from_db()
                return False

            # El feed matchevent usa la clave 'matchInfo' (no 'match') y los
            # equipos vienen en 'contestant' con position 'home'/'away'.
            match_info = data.get('matchInfo') or data.get('match', {})
            season_id = (
                match_info.get('tournamentCalendar', {}).get('id')
                or match_info.get('season', {}).get('id')
                or match_info.get('competition', {}).get('currentSeason', {}).get('id')
                or match_info.get('tournamentSeasonId')
            )

            teams = []
            # Estructura nueva: matchInfo.contestant = [{id, name, position}]
            for c in match_info.get('contestant', []):
                cid = c.get('id')
                if not cid:
                    continue
                teams.append({'id': cid, 'name': c.get('name', 'Unknown')})
                if c.get('position') == 'home':
                    self.home_team_id = cid
                elif c.get('position') == 'away':
                    self.away_team_id = cid

            # Estructura antigua (fallback): matchInfo.home / matchInfo.away
            if not teams:
                if match_info.get('home', {}).get('id'):
                    teams.append({'id': match_info['home']['id'], 'name': match_info['home'].get('name', 'Home')})
                    self.home_team_id = match_info['home']['id']
                if match_info.get('away', {}).get('id'):
                    teams.append({'id': match_info['away']['id'], 'name': match_info['away'].get('name', 'Away')})
                    self.away_team_id = match_info['away']['id']

            if not teams:
                self.load_teams_from_db()
                return False
        except Exception as e:
            self.load_teams_from_db()
            return False

        if not season_id: season_id = teams[0]['id']

        downloaded = 0
        page = 1
        page_size = 100

        while True:
            try:
                url_squad = (f"https://api.performfeeds.com/soccerdata/squads/{SDAPI_OUTLET_KEY}/"
                             f"?_fmt=jsonp&_rt=c&_lcl=en&sps=widgets&_clbk=callback&tmcl={season_id}&detailed=yes&_pgSz={page_size}&_pgNm={page}")
                res = requests.get(url_squad, headers=headers, timeout=15)
                content = res.text
                start = content.find('{')
                end = content.rfind('}')
                if start == -1 or end == -1: break

                squad_data = json.loads(content[start:end+1])
                items = squad_data.get('squad') or squad_data.get('person') or squad_data.get('contestant') or squad_data.get('teams') or []
                if not items: break

                for item in items:
                    team_name, team_id = "Unknown", None
                    if 'contestant' in item and isinstance(item['contestant'], dict):
                        team_name, team_id = item['contestant'].get('name', 'Unknown'), item['contestant'].get('id')
                    elif 'contestantName' in item:
                        team_name, team_id = item.get('contestantName'), item.get('contestantId')

                    players = item.get('squad') or item.get('person') or item.get('players') or item.get('athlete') or []

                    if team_id and team_name != 'Unknown' and any(t['id'] == team_id for t in teams):
                        safe_name = team_name.replace('/', '-').replace('\\', '-')
                        with open(squads_dir / f"{safe_name}_{team_id}.json", 'w', encoding='utf-8') as f:
                            json.dump({"team": {"id": team_id, "name": team_name}, "players": players}, f, indent=2, ensure_ascii=False)
                        downloaded += 1

                if len(items) < page_size: break
                page += 1
            except Exception: break

        print(f"\n✅ {downloaded} squads descargados en: {squads_dir}")
        return downloaded > 0

    def load_teams_from_db(self):
        """Obtiene los IDs de local y visitante desde la tabla fixtures en Supabase."""
        print(f"   🔄 Obteniendo equipos desde la base de datos...")
        try:
            response = self.supabase.table('fixtures').select('home_team_id, away_team_id, matchday').eq('id', self.fixture_id).single().execute()
            if response.data:
                self.home_team_id = response.data['home_team_id']
                self.away_team_id = response.data['away_team_id']
                self.matchday = response.data.get('matchday')
                print(f"   ✅ Equipos cargados: Local={self.home_team_id}, Visitante={self.away_team_id} (jornada {self.matchday})")
                
                # Cargar jugadores provisionales de ambos equipos
                self.provisional_players = {self.home_team_id: [], self.away_team_id: []}
                for t_id in [self.home_team_id, self.away_team_id]:
                    if t_id:
                        prov_res = self.supabase.table('players').select('id, short_name, first_name, last_name, team_id, date_of_birth, shirt_number').eq('team_id', t_id).or_('id.like.prov_%,id.like.bw_%,is_provisional.eq.true').execute()
                        if prov_res.data:
                            self.provisional_players[t_id] = prov_res.data
                            print(f"   ℹ️  Encontrados {len(prov_res.data)} jugadores provisionales en equipo {t_id}")

            else:
                print(f"   ⚠️ No se encontraron equipos para el fixture {self.fixture_id}")
        except Exception as e:
            print(f"   ⚠️ Error cargando equipos desde BD: {e}")

    def load_positions(self):
        pos_map = POS_MAP
        squads_path = BASE_OUTPUT_PATH / self.match_id / "squads"
        loaded = 0
        
        # 1. Fallback: cargar del JSON de Opta
        if squads_path.exists():
            for squad_file in squads_path.glob("*.json"):
                try:
                    with open(squad_file, 'r', encoding='utf-8') as f:
                        squad_data = json.load(f)
                    for player in squad_data.get('players', []):
                        pid = str(player.get('id'))
                        if pid:
                            pos = pos_map.get(player.get('position', '').lower().strip(), 'MED')
                            self.positions_table[pid] = pos
                            self.player_positions_map[pid] = pos
                            # Nombre de la plantilla: el evento de alineacion (typeId 34)
                            # solo trae IDs, asi que sin esto 'find_player_id' llega con
                            # nombre vacio y no puede emparejar a los provisionales.
                            name = (player.get('matchName') or player.get('knownName')
                                    or f"{player.get('firstName') or ''} {player.get('lastName') or ''}".strip())
                            if name:
                                self.player_names.setdefault(pid, name)
                            self.opta_players_meta[pid] = {
                                'dateOfBirth': player.get('dateOfBirth'),
                                'shirtNumber': player.get('shirtNumber'),
                                'name': name
                            }
                            loaded += 1
                except Exception: pass

        # 2. Prioritario: Sobrescribir con posiciones oficiales de Supabase (Biwenger)
        if self.supabase:
            try:
                teams_to_fetch = []
                if self.home_team_id: teams_to_fetch.append(self.home_team_id)
                if self.away_team_id: teams_to_fetch.append(self.away_team_id)
                if teams_to_fetch:
                    res = self.supabase.table('players').select('id, position').in_('team_id', teams_to_fetch).execute()
                    if res.data:
                        for p in res.data:
                            pid = str(p['id'])
                            pos_raw = (p.get('position') or '').lower().strip()
                            if pos_raw:
                                pos = pos_map.get(pos_raw, 'MED')
                                self.positions_table[pid] = pos
                                self.player_positions_map[pid] = pos
                                loaded += 1
                        print(f"   ✅ Cargadas {len(res.data)} posiciones desde Supabase (Biwenger)")
            except Exception as e:
                print(f"   ⚠️ Error cargando posiciones desde Supabase: {e}")

        return loaded > 0

    def get_qualifier(self, event, qual_id):
        for q in event.get('qualifier', []):
            if q.get('qualifierId') == qual_id: return q.get('value', True)
        return False

    def has_qualifier(self, event, qual_id):
        return any(q.get('qualifierId') == qual_id for q in event.get('qualifier', []))

    def get_qualifier_float(self, event, qual_id, default=None):
        val = self.get_qualifier(event, qual_id)
        if val in [False, True]: return default
        try: return float(val)
        except (TypeError, ValueError): return default

    def init_player_stats_if_none(self, player_id):
        """Inicializa los contadores a 0 la primera vez que el jugador hace algo."""
        if player_id not in self.stats:
            self.stats[player_id] = {
                'goals': 0, 'own_goals': 0,
                'assists': 0, 'fantasy_assist': 0, 'recoveries_high': 0, 'recoveries_med': 0, 'recoveries_low': 0,
                'punches_ok': 0, 'punches_fail': 0, 
                'claims': 0, 'sweepers': 0,
                'penalties_missed': 0, 'penalties_saved': 0, 'penalties_won': 0, 'penalties_conceded': 0,
                'goals_conceded': 0, 'clean_sheet': 0, 'saves': 0,
                'yellow_cards': 0, 'second_yellow_cards': 0, 'red_cards': 0,
                'shots_on_target': 0, 'shots_off_target': 0, 'shots_hit_woodwork': 0,
                'big_chances_created': 0, 'big_chances_missed': 0,
                'clearances': 0, 'clearances_last_line': 0, 'blocked_crosses': 0,
                'interceptions': 0, 'interceptions_high': 0, 'interceptions_med': 0, 'interceptions_low': 0,
                'tackles_won': 0, 'tackles_lost': 0,
                'blocked_shots': 0, 'blocked_passes': 0, 'ball_recoveries': 0,
                'offsides_provoked': 0, 'challenges_lost': 0,
                'errors_leading_to_shot': 0, 'errors_leading_to_goal': 0,
                'passes_completed': 0, 'passes_attempted': 0,
                'progressive_passes': 0, 'passes_into_final_third': 0,
                'passes_into_box': 0, 'through_balls': 0,
                'crosses_completed': 0, 'crosses_attempted': 0,
                'switch_plays': 0, 'pull_backs': 0,
                'long_balls_completed': 0, 'lay_offs': 0,
                'offside_passes': 0,
                # Nuevas métricas v3.0 RELEVO
                'forward_passes': 0,
                'set_pieces_taken': 0,
                'successful_crosses': 0,
                'takeons_won': 0, 'takeons_lost': 0, 'takeons_overrun': 0,
                'good_skills': 0, 'dispossessed': 0, 'bad_touches': 0,
                'aerials_won': 0, 'aerials_lost': 0,
                'fouls_committed': 0, 'fouls_won': 0,
                # Internos y Puntos RELEVO
                'pass_opp_half': 0,
                'box_entries': 0,
                'total_events': 0,
                'pass_opp_half_attempted': 0,
                'pass_opp_half_completed': 0,
                'shots_total': 0,
                'relevo_points': 0,
                # Métricas RELEVO v4 (réplica exacta de analizar_metricas_relevo.py)
                'relevo_saves_gte_07': 0,
                'relevo_def_actions_12_8_49_42_7': 0,
                'relevo_def_actions_opp_half_12_8_49_42_7': 0,
                'relevo_off_actions_3_4_outcome_1': 0,
                'relevo_off_actions_opp_half_outcome_1': 0,
                'relevo_intercept_recup_3_4': 0,
                'relevo_recoveries_49': 0,
            }
            if player_id not in self.points:
                self.points[player_id] = BASE_SCORE

    def apply_points(self, player_id, stat_key, multiplier=1, current_min=0):
        """Suma al contador y automáticamente recalcula los puntos en tiempo real."""
        self.init_player_stats_if_none(player_id)
        
        if stat_key != 'MIN_PLAYED':
            self.stats[player_id][stat_key] = self.stats[player_id].get(stat_key, 0) + int(multiplier)
            
        self.recalculate_player_points(player_id, current_min)

    def calculate_relevo_points(self, player_id, mins_played, pos):
        """Calcula los Puntos RELEVO (-1 a 4) basados en las reglas estáticas (v3.0)"""
        stats = self.stats[player_id]
        team_id = self.players_team.get(player_id)
        breakdown = {'block_1_pts': 0.0, 'block_2_pts': 0.0, 'block_3_pts': 0.0, 'block_4_pts': 0.0}
        if not team_id or mins_played <= 0:
            breakdown['total'] = 0.0
            return breakdown

        completed_blocks = 0

        # Mínimo exigido para una métrica acumulativa: la tasa configurada
        # (por minuto jugado) escalada a los minutos que ha jugado.
        def req(rate):
            return (rate * mins_played) / 90.0

        rules = self.scoring_rules.get('relevo_limits', {}).get(pos, {})

        if pos == 'POR':
            passes_completed = stats.get('passes_completed', 0)
            saves = stats.get('saves', 0)

            # B1 (Muy fácil): Pases comp./min >= 0.18 O Paradas/min >= 0.01
            passes_per_min = (passes_completed / mins_played) if mins_played > 0 else 0
            saves_per_min = (saves / mins_played) if mins_played > 0 else 0
            if (passes_per_min >= rules.get('pass_completed_per_min', 0.18)) or (saves_per_min >= rules.get('saves_per_min', 0.01)):
                completed_blocks += 1; breakdown['block_1_pts'] = 1.0

            # B2 (Fácil): Calidad de parada acumulada > (saves / 3.0)
            calidad = self.player_calidad_parada.get(player_id, 0.0)
            if calidad > (saves / rules.get('calidad_parada_divisor', 3.0)):
                completed_blocks += 1; breakdown['block_2_pts'] = 1.0

            # B3 (Difícil): Pases largos completados >= 6 O (claims+punches)/min >= 0.02 O (sweepers+cubrir)/min >= 0.02
            long_passes = stats.get('long_balls_completed', 0)
            blocajes = stats.get('claims', 0)
            punches = stats.get('punches_ok', 0) + stats.get('punches_fail', 0)
            salidas = stats.get('sweepers', 0)
            cubrir = stats.get('relevo_cubrir_blocar', 0)
            cond_a = long_passes >= rules.get('long_passes_flat', 6)
            cond_b = mins_played > 0 and ((blocajes + punches) / mins_played) >= rules.get('block_punch_per_min', 0.02)
            cond_c = mins_played > 0 and ((salidas + cubrir) / mins_played) >= rules.get('sweeper_cover_per_min', 0.02)
            if cond_a or cond_b or cond_c:
                completed_blocks += 1; breakdown['block_3_pts'] = 1.0

            # B4 (Muy difícil): Paradas calidad>=0.7 >= 2 O (saves/min > 0.03 Y conceded==0 Y saves>=2)
            goals = stats.get('goals', 0)
            saves_07 = stats.get('relevo_saves_gte_07', 0)
            conceded = stats.get('goals_conceded', 0)
            cond_d = saves_07 >= rules.get('saves_gte_07_count', 2)
            cond_e = (saves_per_min > rules.get('saves_per_min_b4', 0.03)) and (conceded == 0) and (saves >= 2)
            if cond_d or cond_e or (goals >= rules.get('goals_count', 1)):
                completed_blocks += 1; breakdown['block_4_pts'] = 1.0

        elif pos == 'DEF':
            def_actions = stats.get('relevo_def_actions_12_8_49_42_7', 0)
            def_actions_per_min = (def_actions / mins_played) if mins_played > 0 else 0
            passes_completed = stats.get('passes_completed', 0)
            passes_attempted = stats.get('passes_attempted', 0)
            pass_pct = (passes_completed / passes_attempted * 100) if passes_attempted > 0 else 0

            # B1: Acciones defensivas/min >= 0.07 O % pases buenos > 70%
            if (def_actions_per_min >= rules.get('def_actions_per_min', 0.07)) or (pass_pct > rules.get('pass_pct', 70)):
                completed_blocks += 1; breakdown['block_1_pts'] = 1.0

            # B2: Pases largos/min >= 0.03 (mín 3) O Pases adelante/min >= 0.03 (mín 3) O % duelos suelo > 55% (mín 3) O % duelos aéreos >= 75% (mín 3)
            long_balls = stats.get('long_balls_completed', 0)
            fwd_passes = stats.get('forward_passes', 0)
            long_per_min = (long_balls / mins_played) if mins_played > 0 else 0
            fwd_per_min = (fwd_passes / mins_played) if mins_played > 0 else 0
            g_won = stats.get('relevo_ground_duels_won', 0); g_tot = stats.get('relevo_ground_duels_total', 0)
            g_pct = (g_won / g_tot * 100) if g_tot >= 3 else 0
            a_won = stats.get('aerials_won', 0); a_lost = stats.get('aerials_lost', 0)
            a_tot = a_won + a_lost
            a_pct = (a_won / a_tot * 100) if a_tot >= 3 else 0
            if (long_balls >= 3 and long_per_min >= rules.get('long_passes_per_min', 0.03)) or (fwd_passes >= 3 and fwd_per_min >= rules.get('forward_passes_per_min', 0.03)) or (g_tot >= 3 and g_pct > rules.get('ground_duels_pct', 55)) or (a_tot >= 3 and a_pct >= rules.get('aerials_pct', 75)):
                completed_blocks += 1; breakdown['block_2_pts'] = 1.0

            # B3: Recuperaciones/min >= 0.10 O Remates ABP/min >= 0.01 O Centros buenos/min >= 0.02 (mín 2)
            recov_per_min = (stats.get('relevo_recoveries_49', 0) / mins_played) if mins_played > 0 else 0
            abp_per_min = (stats.get('relevo_abp_remates', 0) / mins_played) if mins_played > 0 else 0
            successful_crosses = stats.get('successful_crosses', 0)
            crosses_per_min = (successful_crosses / mins_played) if mins_played > 0 else 0
            if (recov_per_min >= rules.get('recoveries_per_min', 0.10)) or (abp_per_min >= rules.get('abp_remates_per_min', 0.01)) or (successful_crosses >= 2 and crosses_per_min >= rules.get('crosses_per_min', 0.02)):
                completed_blocks += 1; breakdown['block_3_pts'] = 1.0

            # B4: Acciones ofensivas buenas en 3/4/min >= 0.30 O % duelos totales > 90% (mín 10)
            goals = stats.get('goals', 0)
            off34_per_min = (stats.get('relevo_off_actions_3_4_outcome_1', 0) / mins_played) if mins_played > 0 else 0
            total_duels_tot = g_tot + a_tot
            total_duels_pct = ((g_won + a_won) / total_duels_tot * 100) if total_duels_tot >= 10 else 0
            if (off34_per_min >= rules.get('off_actions_3_4_per_min', 0.20)) or (total_duels_tot >= 10 and total_duels_pct > rules.get('total_duels_pct', 90)) or (goals >= rules.get('goals_count', 1)):
                completed_blocks += 1; breakdown['block_4_pts'] = 1.0

        elif pos == 'MED':
            def_opp = stats.get('relevo_def_actions_opp_half_12_8_49_42_7', 0)
            def_opp_per_min = (def_opp / mins_played) if mins_played > 0 else 0
            passes_completed = stats.get('passes_completed', 0)
            passes_attempted = stats.get('passes_attempted', 0)
            pass_pct = (passes_completed / passes_attempted * 100) if passes_attempted > 0 else 0

            # B1: Acciones def. campo rival/min >= 0.01 O % pases buenos >= 66%
            if (def_opp_per_min >= rules.get('def_actions_opp_per_min', 0.01)) or (pass_pct >= rules.get('pass_pct', 66)):
                completed_blocks += 1; breakdown['block_1_pts'] = 1.0

            # B2: % duelos aéreos >= 45% (mín 3) O Recuperaciones campo rival/min >= 0.03 O % pases adelante+largos > 10%
            a_won = stats.get('aerials_won', 0); a_lost = stats.get('aerials_lost', 0)
            a_tot = a_won + a_lost
            a_pct = (a_won / a_tot * 100) if a_tot >= 3 else 0
            recup_opp_per_min = (stats.get('relevo_recup_campo_rival', 0) / mins_played) if mins_played > 0 else 0
            fwd_long_pct = ((stats.get('forward_passes', 0) + stats.get('long_balls_completed', 0)) / passes_attempted * 100) if passes_attempted > 0 else 0
            if (a_tot >= 3 and a_pct >= rules.get('aerials_pct', 45)) or (recup_opp_per_min >= rules.get('recoveries_opp_per_min', 0.03)) or (fwd_long_pct > rules.get('fwd_long_pct', 10)):
                completed_blocks += 1; breakdown['block_2_pts'] = 1.0

            # B3: % remates a puerta > 66% (mín 2) O Acciones of. campo rival completadas/min >= 0.85 O (intercept+recup 3/4)/min >= 0.02
            shots_on = stats.get('shots_on_target', 0); shots_tot = stats.get('shots_total', 0)
            s_pct = (shots_on / shots_tot * 100) if shots_tot >= 2 else 0
            off_opp_total = stats.get('relevo_off_actions_opp_half_outcome_1', 0)
            off_opp_per_min = (off_opp_total / mins_played) if mins_played > 0 else 0
            intercept_recup_total = stats.get('relevo_intercept_recup_3_4', 0)
            intercept_recup_per_min = (intercept_recup_total / mins_played) if mins_played > 0 else 0
            if (shots_tot >= 2 and s_pct > rules.get('shots_on_pct', 66)) or (off_opp_total >= 5 and off_opp_per_min >= rules.get('off_actions_opp_per_min', 0.85)) or (intercept_recup_total >= 3 and intercept_recup_per_min >= rules.get('intercept_recup_3_4_per_min', 0.02)):
                completed_blocks += 1; breakdown['block_3_pts'] = 1.0

            # B4: Goles >= 1 O Asistencias totales >= 3 O % regates completados > 75% (mín 2)
            goals = stats.get('goals', 0)
            assists_tot = stats.get('assists', 0) + stats.get('fantasy_assist', 0)
            t_won = stats.get('takeons_won', 0); t_lost = stats.get('takeons_lost', 0)
            t_tot = t_won + t_lost
            t_pct = (t_won / t_tot * 100) if t_tot >= 2 else 0
            if (goals >= rules.get('goals_count', 1)) or (assists_tot >= rules.get('assists_total', 3)) or (t_tot >= 2 and t_pct > rules.get('takeons_pct', 75)):
                completed_blocks += 1; breakdown['block_4_pts'] = 1.0

        elif pos == 'DEL':
            final_third_events = stats.get('relevo_del_final_third_events', 0)
            final_third_per_min = (final_third_events / mins_played) if mins_played > 0 else 0
            recup_opp_per_min = (stats.get('relevo_recup_campo_rival', 0) / mins_played) if mins_played > 0 else 0

            # B1: Participaciones 3/4/min >= 0.09 O Recuperaciones campo rival/min >= 0.009
            if (final_third_per_min >= rules.get('final_third_events_per_min', 0.09)) or (recup_opp_per_min >= rules.get('recoveries_opp_per_min', 0.009)):
                completed_blocks += 1; breakdown['block_1_pts'] = 1.0

            # B2: % duelos aéreos > 40% (mín 3) O Tiros a puerta >= 1
            a_won = stats.get('aerials_won', 0); a_lost = stats.get('aerials_lost', 0)
            a_tot = a_won + a_lost
            a_pct = (a_won / a_tot * 100) if a_tot >= 3 else 0
            shots_on = stats.get('shots_on_target', 0); shots_tot = stats.get('shots_total', 0)
            if (a_tot >= 3 and a_pct > rules.get('aerials_pct', 40)) or (shots_on >= rules.get('shots_on_target_count', 1)):
                completed_blocks += 1; breakdown['block_2_pts'] = 1.0

            # B3: % remates a puerta > 70% (mín 3) O % regates completados > 75% (mín 2)
            s_pct = (shots_on / shots_tot * 100) if shots_tot >= 3 else 0
            t_won = stats.get('takeons_won', 0); t_lost = stats.get('takeons_lost', 0)
            t_tot = t_won + t_lost
            t_pct = (t_won / t_tot * 100) if t_tot >= 2 else 0
            if (shots_tot >= 3 and s_pct > rules.get('shots_on_pct', 70)) or (t_tot >= 2 and t_pct > rules.get('takeons_pct', 75)):
                completed_blocks += 1; breakdown['block_3_pts'] = 1.0

            # B4: Goles >= 1 O Asistencias totales >= 3 O Acciones of. campo rival completadas/min >= 0.40
            goals = stats.get('goals', 0)
            assists_tot = stats.get('assists', 0) + stats.get('fantasy_assist', 0)
            off_opp_per_min = (stats.get('relevo_off_actions_opp_half_outcome_1', 0) / mins_played) if mins_played > 0 else 0
            if (goals >= rules.get('goals_count', 1)) or (assists_tot >= rules.get('assists_total', 3)) or (off_opp_per_min >= rules.get('off_actions_opp_per_min', 0.40)):
                completed_blocks += 1; breakdown['block_4_pts'] = 1.0

        if completed_blocks == 0:
            total_pts = -1 if mins_played >= 10 else 0
        else:
            total_pts = completed_blocks
        breakdown['total'] = float(total_pts)
        return breakdown

    def recalculate_player_points(self, player_id, current_min):
        """Motor que calcula los puntos totales del jugador en tiempo real usando las reglas del JSON."""
        stats = self.stats[player_id]
        pos = self.player_positions_map.get(player_id, 'MED')

        mins_played = self.total_minutes.get(player_id, 0)
        if player_id in self.on_pitch:
            mins_played += max(0, current_min - self.entry_minutes.get(player_id, current_min))

        points = 0
        rules = self.events_rules
        part_rules = self.participation_rules

        # --- PARTICIPACIÓN ---
        if mins_played > 0:
            threshold = part_rules.get('minutes_threshold', 60)
            if mins_played >= threshold:
                points += part_rules.get('starter_bonus', 2)
            else:
                points += part_rules.get('substitute_bonus', 1)

            # Bonos de resultado final del partido (Victoria / Empate):
            # se aplican a cualquier jugador que haya jugado, sin importar los minutos.
            player_team = self.players_team.get(player_id)
            opp_team = next((t for t in set(self.players_team.values()) if t and t != player_team), None)

            if player_team and opp_team and mins_played >= threshold:
                team_goals = self.team_goals_scored.get(player_team, 0)
                opp_goals = self.team_goals_scored.get(opp_team, 0)

                if team_goals > opp_goals:
                    win_bonus = part_rules.get('win_bonus_60', 1)
                    points += win_bonus
                    self.stats[player_id]['win_bonus'] = win_bonus
                    self.stats[player_id]['draw_bonus'] = 0
                elif team_goals == opp_goals:
                    draw_bonus = part_rules.get('draw_bonus_60', 0.5)
                    points += draw_bonus
                    self.stats[player_id]['draw_bonus'] = draw_bonus
                    self.stats[player_id]['win_bonus'] = 0
                else:
                    self.stats[player_id]['win_bonus'] = 0
                    self.stats[player_id]['draw_bonus'] = 0
            else:
                self.stats[player_id]['win_bonus'] = 0
                self.stats[player_id]['draw_bonus'] = 0

        # --- GOLES ---
        goals = stats.get('goals', 0)
        if goals > 0:
            points += goals * self.get_position_points('goal', pos)

        # Gol en propia puerta
        own_goals = stats.get('own_goals', 0)
        if own_goals > 0:
            points += own_goals * self.get_position_points('own_goal', pos)

        # --- ASISTENCIAS ---
        assists = stats.get('assists', 0)
        if assists > 0:
            points += assists * self.get_position_points('assist_goal', pos)

        fantasy_assists = stats.get('fantasy_assist', 0)
        if fantasy_assists > 0:
            points += fantasy_assists * self.get_position_points('assist_no_goal', pos)

        # --- PORTERÍA A CERO ---
        goals_conc = stats.get('goals_conceded', 0)
        clean_sheet_min = rules.get('clean_sheet', {}).get('min_minutes', 59)

        if mins_played >= clean_sheet_min and goals_conc == 0:
            self.stats[player_id]['clean_sheet'] = 1
            points += self.get_position_points('clean_sheet', pos)
        else:
            self.stats[player_id]['clean_sheet'] = 0

        # --- GOLES RECIBIDOS (a partir del 2º gol) ---
        if goals_conc >= 2:
            gc_rule = self.get_position_points('goal_conceded', pos)
            points += goals_conc * gc_rule

        # --- PENALTIS ---
        pen_missed = stats.get('penalties_missed', 0)
        if pen_missed > 0:
            points += pen_missed * self.get_position_points('penalty_missed', pos)

        pen_saved = stats.get('penalties_saved', 0)
        if pen_saved > 0:
            points += pen_saved * self.get_position_points('penalty_save', pos)

        pen_won = stats.get('penalties_won', 0)
        if pen_won > 0:
            points += pen_won * self.get_position_points('penalty_won', pos)
            
        pen_conceded = stats.get('penalties_conceded', 0)
        if pen_conceded > 0:
            points += pen_conceded * self.get_position_points('penalty_conceded', pos)

        # --- TARJETAS ---
        yellow = stats.get('yellow_cards', 0)
        if yellow > 0:
            points += yellow * self.get_position_points('yellow_card', pos)

        second_yellow = stats.get('second_yellow_cards', 0)
        if second_yellow > 0:
            points += second_yellow * self.get_position_points('second_yellow_card', pos)

        red = stats.get('red_cards', 0)
        if red > 0:
            points += red * self.get_position_points('red_card', pos)

        # --- PARADAS PORTERO Y ACCIONES NUEVAS ---
        saves = stats.get('saves', 0)
        points += saves * self.get_position_points('save', pos)
        
        points += stats.get('clearances', 0) * self.get_position_points('clearances', pos)
        points += stats.get('shots_on_target', 0) * self.get_position_points('shots_on_target', pos)
        points += stats.get('takeons_won', 0) * self.get_position_points('takeons_won', pos)
        points += stats.get('box_entries', 0) * self.get_position_points('box_entries', pos)
        points += stats.get('ball_recoveries', 0) * self.get_position_points('ball_recoveries', pos)

        # ============================================
        # === PENALIZACIONES ===
        # ============================================
        lost_balls = stats.get('dispossessed', 0) + stats.get('bad_touches', 0) + stats.get('takeons_lost', 0)
        points += lost_balls * self.get_position_points('lost_balls', pos)

        # ============================================
        # === APLICAR PUNTOS RELEVO AL TOTAL ===
        # ============================================
        relevo_breakdown = self.calculate_relevo_points(player_id, mins_played, pos)
        relevo_points = relevo_breakdown['total']
        # Guardamos en stats para subirlo opcionalmente a base de datos
        self.stats[player_id]['relevo_points'] = relevo_points 
        self.stats[player_id].update(relevo_breakdown)
        
        # Sumar los puntos Relevo al total
        points += relevo_points

        self.points[player_id] = round(points, 2)

    def init_player(self, player_id, team_id, current_min):
        self.on_pitch.add(player_id)
        self.players_team[player_id] = team_id
        self.entry_minutes[player_id] = current_min
        self.apply_points(player_id, 'MIN_PLAYED', 0, current_min)

    def remove_player(self, player_id, current_min):
        if player_id in self.on_pitch:
            self.on_pitch.remove(player_id)
            # Asegurar que el jugador está inicializado antes de acceder
            self.init_player_stats_if_none(player_id)
            mins_played = max(0, current_min - self.entry_minutes.get(player_id, current_min))
            self.total_minutes.setdefault(player_id, 0)
            self.total_minutes[player_id] += mins_played
            self.apply_points(player_id, 'MIN_PLAYED', 0, current_min)

    def process_event(self, event, current_min):
        event_id = event.get('id')
        if event_id in self.processed_events: return False
        self.processed_events.add(event_id)

        type_id = event.get('typeId')
        player_id = event.get('playerId')
        if player_id and event.get('playerName'):
            self.player_names[player_id] = event['playerName']

        # Procesar lineup primero para tener los equipos y jugadores cargados
        if type_id == 34:
            result = self._handle_lineup(event, current_min)
            return result

        # Si no hay equipos cargados aún, intentar cargarlos desde el evento
        if not self.teams and self.home_team_id and self.away_team_id:
            self.teams.add(self.home_team_id)
            self.teams.add(self.away_team_id)
            self.team_goals_conceded.setdefault(self.home_team_id, 0)
            self.team_goals_conceded.setdefault(self.away_team_id, 0)
            self.team_goals_scored.setdefault(self.home_team_id, 0)
            self.team_goals_scored.setdefault(self.away_team_id, 0)
            print(f"   📋 Equipos cargados desde BD: {self.home_team_id}, {self.away_team_id}")

        if type_id == 18: return self._handle_sub_off(event, current_min)
        if type_id == 19: return self._handle_sub_on(event, current_min)

        if not player_id: return False

        # --- Contabilizador de eventos para % de participación ---
        self.init_player_stats_if_none(player_id)
        self.stats[player_id]['total_events'] += 1
        team_id = event.get('contestantId') or self.players_team.get(player_id)
        if team_id:
            self.team_total_events[team_id] = self.team_total_events.get(team_id, 0) + 1
        # ---------------------------------------------------------

        # --- RELEVO Generic Tracking ---
        if self.has_qualifier(event, 14):
            self.apply_points(player_id, 'relevo_def_action_last_man', 1, current_min)

        # Participación en 3/4 de campo (x > 66.6): Pass, Offside Pass, Take On, Miss,
        # Post, Attempt Saved, Goal, Good Skill, Dispossessed, Ball Touch (bloque 1 DEL)
        if type_id in [1, 2, 3, 13, 14, 15, 16, 42, 50, 61] and event.get('x', 0) > 66.6:
            self.apply_points(player_id, 'relevo_del_final_third_events', 1, current_min)

        if type_id in [3, 4, 7, 54]: # Duelos por el suelo
            self.apply_points(player_id, 'relevo_ground_duels_total', 1, current_min)
            if event.get('outcome') == 1:
                self.apply_points(player_id, 'relevo_ground_duels_won', 1, current_min)

        if type_id == 54: # Cubrir balón y blocar (portero, bloque 4)
            self.apply_points(player_id, 'relevo_cubrir_blocar', 1, current_min)
                
        if type_id in [13, 14, 15, 16]:
            # NUEVO: Lógica de Asistencias por qualifier 55
            related_event_id = next((str(q.get('value')) for q in event.get('qualifier', []) if q.get('qualifierId') == 55), None)
            if related_event_id:
                related_key = (event.get('contestantId'), related_event_id)
                related_event = self.event_dict.get(related_key)
                if related_event and related_event.get('playerId'):
                    related_pid = related_event.get('playerId')
                    # Si es Gol (16) -> Asistencia de gol
                    if type_id == 16:
                        self.apply_points(related_pid, 'assists', 1, current_min)
                    else:
                        # Si es Ocasión Clara (214) -> Asistencia sin gol
                        if self.has_qualifier(event, 214):
                            self.apply_points(related_pid, 'fantasy_assist', 1, current_min)

            if self.has_qualifier(event, 24) or self.has_qualifier(event, 25): # Remate ABP
                self.apply_points(player_id, 'relevo_abp_remates', 1, current_min)
                
        if type_id in [13, 14, 15, 16, 24] and self.has_qualifier(event, 15): # Remates de cabeza
            self.apply_points(player_id, 'relevo_remates_cabeza', 1, current_min)
            
        if type_id in (49, 8) and event.get('x', 0) > 50: # Recuperación campo rival
            self.apply_points(player_id, 'relevo_recup_campo_rival', 1, current_min)

        # Acciones defensivas agrupadas (12,8,49,42,7) - RELEVO v4
        if type_id in [12, 8, 49, 42, 7]:
            self.apply_points(player_id, 'relevo_def_actions_12_8_49_42_7', 1, current_min)
            if event.get('x', 0) >= 50:
                self.apply_points(player_id, 'relevo_def_actions_opp_half_12_8_49_42_7', 1, current_min)

        # Acciones ofensivas agrupadas: pase/regate completados (1,3 outcome=1) o
        # cualquier remate (13,14,15,16), en 3/4 de campo (x>66.6) y en campo rival (x>=50)
        if type_id in [1, 3, 13, 14, 15, 16]:
            is_good = (type_id in [1, 3] and event.get('outcome', 1) == 1) or (type_id in [13, 14, 15, 16])
            if is_good:
                x_off = event.get('x', 0)
                if x_off > 66.6:
                    self.apply_points(player_id, 'relevo_off_actions_3_4_outcome_1', 1, current_min)
                if x_off >= 50:
                    self.apply_points(player_id, 'relevo_off_actions_opp_half_outcome_1', 1, current_min)

        # Interceptaciones + recuperaciones en 3/4 (x > 66.6)
        if type_id in [8, 49] and event.get('x', 0) > 66.6:
            self.apply_points(player_id, 'relevo_intercept_recup_3_4', 1, current_min)
        # -------------------------------

        handlers = {
            1: self._handle_pass,
            2: self._handle_offside_pass,
            3: self._handle_takeon,
            4: self._handle_foul,
            7: self._handle_tackle,
            8: self._handle_interception,
            10: self._handle_save,
            11: self._handle_claim,    
            12: self._handle_clearance,
            13: self._handle_shot_miss,
            14: self._handle_shot_post,
            15: self._handle_shot_target,
            16: self._handle_goal,
            17: self._handle_card,
            41: self._handle_punch,    
            44: self._handle_aerial,
            49: self._handle_recovery,
            50: self._handle_dispossessed,
            52: self._handle_keeper_pickup,
            58: self._handle_penalty_faced,
            59: self._handle_sweeper,  
            61: self._handle_ball_touch,
        }
        handler = handlers.get(type_id)
        if handler:
            handler(event, current_min)
            return True
        return False

    def _handle_lineup(self, event, current_min):
        team_id = event.get('contestantId')
        if team_id:
            self.teams.add(team_id)
            self.team_goals_conceded.setdefault(team_id, 0)
            self.team_goals_scored.setdefault(team_id, 0)
        q30 = self.get_qualifier(event, Q_PLAYERS_INVOLVED)
        if q30 and isinstance(q30, str):
            player_ids = [p.strip() for p in q30.split(',') if p.strip()]
            for pid in player_ids[:11]:
                self.init_player(pid, team_id, 0)
            # Resto de la convocatoria: suplentes que aún no han entrado (banquillo).
            # Se registran con 0 puntos/minutos para que aparezcan en player_scores
            # y el frontend pueda mostrarlos en el banquillo hasta que entren.
            for pid in player_ids[11:]:
                self.init_player_stats_if_none(pid)
                self.players_team[pid] = team_id
                self.points.setdefault(pid, 0)
                self.bench_players.add(pid)
        return True

    def _handle_sub_off(self, event, current_min):
        pid = event.get('playerId')
        event_id = str(event.get('eventId'))
        if pid: 
            self.remove_player(pid, event.get('timeMin', current_min))
            self.sub_events[event_id] = pid
            
            # Cruzar con el suplente si ya se procesó
            q55 = self.get_qualifier(event, 55)
            if q55 and str(q55) in self.sub_events:
                sub_on_pid = self.sub_events[str(q55)]
                self.init_player_stats_if_none(sub_on_pid)
                self.stats[sub_on_pid]['replaced_player_id'] = pid
        return True

    def _handle_sub_on(self, event, current_min):
        pid = event.get('playerId')
        team_id = event.get('contestantId')
        event_id = str(event.get('eventId'))
        if pid: 
            self.init_player(pid, team_id, event.get('timeMin', current_min))
            self.sub_events[event_id] = pid
            
            # Cruzar con el titular que sale si ya se procesó
            q55 = self.get_qualifier(event, 55)
            if q55 and str(q55) in self.sub_events:
                sub_off_pid = self.sub_events[str(q55)]
                self.init_player_stats_if_none(pid)
                self.stats[pid]['replaced_player_id'] = sub_off_pid
        return True

    def _handle_recovery(self, event, current_min):
        pid = event.get('playerId')
        self.apply_points(pid, 'ball_recoveries', 1, current_min)

    def _handle_pass(self, event, current_min):
        pid = event.get('playerId')
        outcome = event.get('outcome', 1)
        x_coord = event.get('x', 0)
        y_coord = event.get('y', 0)
        is_opp_half = x_coord >= 50
        is_long = self.has_qualifier(event, Q_LONG_BALL)

        self.apply_points(pid, 'passes_attempted', 1, current_min)
        if is_opp_half: self.apply_points(pid, 'pass_opp_half_attempted', 1, current_min)
        if self.has_qualifier(event, Q_CROSS): self.apply_points(pid, 'crosses_attempted', 1, current_min)

        # Lógica Balón Parado
        is_corner = self.has_qualifier(event, Q_CORNER)
        is_free_kick = self.has_qualifier(event, Q_FREE_KICK)

        # Falta (si X > 60) o Córner
        if is_corner or (is_free_kick and x_coord > 60):
            self.apply_points(pid, 'set_pieces_taken', 1, current_min)

        if outcome == 1:
            self.apply_points(pid, 'passes_completed', 1, current_min)
            if is_opp_half: self.apply_points(pid, 'pass_opp_half_completed', 1, current_min)

            end_x = self.get_qualifier_float(event, Q_PASS_END_X)
            end_y = self.get_qualifier_float(event, Q_PASS_END_Y)

            if end_x is not None and end_y is not None:
                # Pase hacia adelante: distance X > 20, distance Y entre -35 y 35
                if (end_x - x_coord) > 20 and -35 <= (end_y - y_coord) <= 35:
                    self.apply_points(pid, 'forward_passes', 1, current_min)

                if end_x >= 50:
                    self.apply_points(pid, 'pass_opp_half', 1, current_min)

            if is_long:
                self.apply_points(pid, 'long_balls_completed', 1, current_min)

            is_cross = self.has_qualifier(event, Q_CROSS)
            
            is_through_ball_into_box = False
            if self.has_qualifier(event, Q_THROUGH_BALL):
                if end_x is not None and end_y is not None:
                    if end_x >= 83 and 21.1 <= end_y <= 78.9:
                        is_through_ball_into_box = True

            if is_cross or is_through_ball_into_box:
                self.apply_points(pid, 'successful_crosses', 1, current_min)
                self.apply_points(pid, 'box_entries', 1, current_min)
                
            if is_cross:
                self.apply_points(pid, 'crosses_completed', 1, current_min)

        else:
            self.apply_points(pid, 'dispossessed', 1, current_min)

    def _handle_offside_pass(self, event, current_min):
        pid = event.get('playerId')
        if event.get('outcome', 1) == 0:
            self.apply_points(pid, 'dispossessed', 1, current_min)

    def _handle_takeon(self, event, current_min):
        pid = event.get('playerId')
        if event.get('outcome', 0) == 1:
            self.apply_points(pid, 'takeons_won', 1, current_min)
        else:
            self.apply_points(pid, 'takeons_lost', 1, current_min)

    def _handle_dispossessed(self, event, current_min):
        pid = event.get('playerId')
        if event.get('outcome', 1) == 1:
            self.apply_points(pid, 'dispossessed', 1, current_min)

    def _handle_ball_touch(self, event, current_min):
        if event.get('outcome', 1) == 0:
            self.apply_points(event.get('playerId'), 'bad_touches', 1, current_min)

    def _handle_foul(self, event, current_min):
        pid = event.get('playerId')
        if event.get('outcome', 0) == 1:
            self.apply_points(pid, 'fouls_won', 1, current_min)
            if self.has_qualifier(event, Q_PENALTY):
                self.apply_points(pid, 'penalties_won', 1, current_min)
        else:
            self.apply_points(pid, 'fouls_committed', 1, current_min)
            if self.has_qualifier(event, Q_PENALTY):
                self.apply_points(pid, 'penalties_conceded', 1, current_min)

    def _handle_tackle(self, event, current_min):
        pid = event.get('playerId')
        if event.get('outcome', 0) == 1:
            self.apply_points(pid, 'tackles_won', 1, current_min)
        else:
            self.apply_points(pid, 'tackles_lost', 1, current_min)

    def _handle_interception(self, event, current_min):
        pid = event.get('playerId')
        x_coord = event.get('x', 0)

        # Lógica de zonas para interceptaciones (igual que recuperaciones)
        if x_coord > 66.6:
            self.apply_points(pid, 'interceptions_high', 1, current_min)
        elif 33.3 <= x_coord <= 66.6:
            self.apply_points(pid, 'interceptions_med', 1, current_min)
        else:
            self.apply_points(pid, 'interceptions_low', 1, current_min)

        # Contador agregado (para estadísticas)
        self.apply_points(pid, 'interceptions', 1, current_min)
        self.apply_points(pid, 'ball_recoveries', 1, current_min)

    def _handle_recovery(self, event, current_min):
        pid = event.get('playerId')
        self.apply_points(pid, 'ball_recoveries', 1, current_min)
        self.apply_points(pid, 'relevo_recoveries_49', 1, current_min)


    def _handle_clearance(self, event, current_min):
        self.apply_points(event.get('playerId'), 'clearances', 1, current_min)

    def _handle_aerial(self, event, current_min):
        pid = event.get('playerId')
        self.apply_points(pid, 'aerials_total', 1, current_min)
        if event.get('outcome', 0) == 1:
            self.apply_points(pid, 'aerials_won', 1, current_min)
        else:
            self.apply_points(pid, 'aerials_lost', 1, current_min)

    def _handle_save(self, event, current_min):
        if not self.has_qualifier(event, Q_DEF_BLOCK):
            player_id = event.get('playerId')
            self.apply_points(player_id, 'saves', 1, current_min)
            
            # Lógica Calidad Parada (Relevo) usando qualifier 233
            closest_shot = None
            q_233 = next((q for q in event.get('qualifier', []) if q.get('qualifierId') == 233), None)
            if q_233 and q_233.get('value'):
                try:
                    shot_event_id = int(q_233.get('value'))
                    if shot_event_id in self.shots_by_event_id:
                        closest_shot = self.shots_by_event_id[shot_event_id]
                except ValueError:
                    pass
            
            if closest_shot:
                sx, sy = closest_shot
                val = 0.1
                if sx >= 94.2 and 36.8 <= sy <= 63.2: val = 0.9
                elif 83 <= sx < 94.2 and 36.8 <= sy <= 63.2: val = 0.7
                elif sx < 83: val = 0.2
                elif sx >= 83 and ((21.1 <= sy < 36.8) or (63.2 < sy <= 78.9)): val = 0.4
                self.player_calidad_parada[player_id] = self.player_calidad_parada.get(player_id, 0.0) + val
                # Espejo en stats para poder subirlo a player_scores.
                self.stats[player_id]['calidad_parada'] = self.player_calidad_parada[player_id]
                if val >= 0.7:
                    self.stats[player_id]['relevo_saves_gte_07'] = self.stats[player_id].get('relevo_saves_gte_07', 0) + 1
                self.recalculate_player_points(player_id, current_min)


    def _handle_claim(self, event, current_min):
        player_id = event.get('playerId')
        self.apply_points(player_id, 'claims', 1, current_min)
        pos = self.player_positions_map.get(player_id, 'MED')
        if pos == 'POR' and event.get('outcome', 0) == 1:
            self.apply_points(player_id, 'ball_recoveries', 1, current_min)

    def _handle_keeper_pickup(self, event, current_min):
        player_id = event.get('playerId')
        pos = self.player_positions_map.get(player_id, 'MED')
        if pos == 'POR':
            self.apply_points(player_id, 'ball_recoveries', 1, current_min)

    def _handle_punch(self, event, current_min):
        if event.get('outcome', 0) == 1:
            self.apply_points(event.get('playerId'), 'punches_ok', 1, current_min)
        else:
            self.apply_points(event.get('playerId'), 'punches_fail', 1, current_min)

    def _handle_sweeper(self, event, current_min):
        self.apply_points(event.get('playerId'), 'sweepers', 1, current_min)

    def _handle_penalty_faced(self, event, current_min):
        if self.has_qualifier(event, Q_PEN_SAVED):
            self.apply_points(event.get('playerId'), 'penalties_saved', 1, current_min)

    def _handle_shot_target(self, event, current_min):
        self.apply_points(event.get('playerId'), 'shots_total', 1, current_min)
        if not self.has_qualifier(event, 82):
            self.apply_points(event.get('playerId'), 'shots_on_target', 1, current_min)
        
        x = event.get('x', 50.0)
        y = event.get('y', 50.0)
        self.shots_by_event_id[event.get('eventId')] = (x, y)
        
        # typeId 15 = "Attempt Saved": si es un penalti a puerta (no gol), lo ha
        # parado el portero -> cuenta como penalti fallado para el lanzador.
        if self.has_qualifier(event, Q_PENALTY):
            self.apply_points(event.get('playerId'), 'penalties_missed', 1, current_min)

    def _handle_shot_miss(self, event, current_min):
        self.apply_points(event.get('playerId'), 'shots_total', 1, current_min)
        if self.has_qualifier(event, Q_PENALTY):
            self.apply_points(event.get('playerId'), 'penalties_missed', 1, current_min)

    def _handle_shot_post(self, event, current_min):
        self.apply_points(event.get('playerId'), 'shots_total', 1, current_min)
        if self.has_qualifier(event, Q_PENALTY):
            self.apply_points(event.get('playerId'), 'penalties_missed', 1, current_min)

    def _handle_goal(self, event, current_min):
        pid = event.get('playerId')
        team_id = event.get('contestantId')
        player_name = event.get('playerName', 'Unknown')
        is_own_goal = self.has_qualifier(event, Q_OWN_GOAL)
        
        # Todo gol cuenta como tiro a puerta (y por tanto tiro total) excepto si es propia puerta
        if not is_own_goal:
            self.apply_points(pid, 'shots_total', 1, current_min)
            self.apply_points(pid, 'shots_on_target', 1, current_min)
            
            x = event.get('x', 50.0)
            y = event.get('y', 50.0)
            self.shots_by_event_id[event.get('eventId')] = (x, y)

        if is_own_goal:
            self.apply_points(pid, 'own_goals', 1, current_min)
            # En propia meta: el equipo que marca es el rival del que hizo la propia
            scoring_team = next((t for t in self.teams if t != team_id), None)
            if scoring_team:
                self.team_goals_scored[scoring_team] = self.team_goals_scored.get(scoring_team, 0) + 1
                print(f"   ⚽ GOLE EN PROPIA: {player_name} ({team_id}) → Gol para {scoring_team}")
            else:
                print(f"   ⚠️ GOLE EN PROPIA: No se encontró scoring_team. team_id={team_id}, teams={self.teams}")
            # El equipo que hizo la propia recibe el gol en contra
            self.team_goals_conceded[team_id] = self.team_goals_conceded.get(team_id, 0) + 1
        else:
            self.apply_points(pid, 'goals', 1, current_min)
            # Gol normal: el equipo que marca es el del jugador
            self.team_goals_scored[team_id] = self.team_goals_scored.get(team_id, 0) + 1
            print(f"   ⚽ GOL: {player_name} ({team_id}) → Goles marcados: {self.team_goals_scored[team_id]}")
            # El equipo rival recibe el gol en contra
            conceding_team = next((t for t in self.teams if t != team_id), None)
            if conceding_team:
                self.team_goals_conceded[conceding_team] = self.team_goals_conceded.get(conceding_team, 0) + 1

        # Actualizar puntos de todos los jugadores del equipo que recibe el gol
        conceding_team = team_id if is_own_goal else next((t for t in self.teams if t != team_id), None)
        if conceding_team:
            for p_on in list(self.on_pitch):
                if self.players_team.get(p_on) == conceding_team:
                    self.apply_points(p_on, 'goals_conceded', 1, current_min)

    def _handle_card(self, event, current_min):
        pid = event.get('playerId')
        t_min = event.get('timeMin', current_min)
        if self.has_qualifier(event, Q_RED):
            self.apply_points(pid, 'red_cards', 1, current_min)
            self.remove_player(pid, t_min)
        elif self.has_qualifier(event, Q_SECOND_YELLOW):
            self.apply_points(pid, 'second_yellow_cards', 1, current_min)
            self.remove_player(pid, t_min)
        elif self.has_qualifier(event, Q_YELLOW):
            self.apply_points(pid, 'yellow_cards', 1, current_min)

    def get_player_position(self, player_id):
        return self.player_positions_map.get(player_id, 'MED')

    def find_player_id(self, api_player_id: str, team_id: str, player_name: str):
        """
        Busca el ID del jugador en la tabla players por ID (Opta ID = ID en BD).
        No usa coincidencia por nombre para evitar mapeos incorrectos.
        """
        # Con la precarga de 'preload_player_ids' se resuelve en memoria: antes eran
        # de 1 a 3 peticiones por jugador y pasada, que en día de partido multiplicaban
        # por 40 la ingesta de logs de Supabase.
        if self._db_ids is not None:
            if api_player_id.startswith('cult_'):
                if api_player_id in self._db_ids:
                    return api_player_id
                if api_player_id.replace('cult_', '') in self._by_external:
                    return self._by_external[api_player_id.replace('cult_', '')]
            if api_player_id in self._db_ids:
                return api_player_id
            if api_player_id in self._by_external:
                return self._by_external[api_player_id]
        # Estrategia 0: Si el api_player_id empieza por 'cult_', buscar por external_id
        elif api_player_id.startswith('cult_'):
            response = self.supabase.table('players').select('id').eq('id', api_player_id).execute()
            if response.data:
                return api_player_id
            response = self.supabase.table('players').select('id').eq('external_id', api_player_id.replace('cult_', '')).execute()
            if response.data:
                return response.data[0]['id']

        # Estrategia principal: buscar por Opta ID directo en 'id' o en 'external_id'
        if self._db_ids is None:
            response_direct = self.supabase.table('players').select('id').or_(f"id.eq.{api_player_id},external_id.eq.{api_player_id}").execute()
            if response_direct.data:
                return response_direct.data[0]['id']

        # Si llegamos aquí, el jugador no está en la BD. 
        # Intentamos buscar si es un jugador provisional del equipo
        if team_id in self.provisional_players and self.provisional_players[team_id]:
            norm_name = normalize_name(player_name)
            opta_info = self.opta_players_meta.get(api_player_id, {})
            opta_dob = str(opta_info.get('dateOfBirth') or '').strip()

            # 1. Comprobar si hay jugadores con la misma fecha de nacimiento en este equipo
            dob_matches = []
            if opta_dob:
                dob_matches = [
                    p for p in self.provisional_players[team_id]
                    if str(p.get('date_of_birth') or '').strip() == opta_dob
                ]

            # 2. Definir candidatos:
            # - Si hay coincidentes por fecha, evaluar y desempatar por nombre entre ellos.
            # - Si no hay ninguno con fecha coincidente, evaluar por nombre entre todos los provisionales.
            candidates = dob_matches if len(dob_matches) > 0 else self.provisional_players[team_id]
            has_dob_match = len(dob_matches) > 0

            best_match = None
            best_score = 0.0
            best_reason = ""
            
            for prov in candidates:
                prov_display = prov.get('short_name') or f"{prov.get('first_name') or ''} {prov.get('last_name') or ''}".strip()
                norm_prov = normalize_name(prov_display)
                name_score = difflib.SequenceMatcher(None, norm_name, norm_prov).ratio()
                
                # Coincidencia por apellido si el nombre viene abreviado (ej. "N. Gudelj" vs "Nemanja Gudelj")
                name_words = norm_name.split()
                prov_words = norm_prov.split()
                if name_words and prov_words and name_words[-1] == prov_words[-1] and len(name_words[-1]) > 3:
                    name_score = max(name_score, 0.90)

                reasons = [f"nombre: {name_score:.2f}"]

                if has_dob_match:
                    # Coincidencia en fecha: desempate por nombre entre los coincidentes de fecha
                    final_score = 0.90 + (0.10 * name_score)
                    reasons.append("fecha nacimiento coincidente")
                else:
                    final_score = name_score

                if final_score > best_score:
                    best_score = final_score
                    best_match = prov
                    best_reason = ", ".join(reasons)
            
            if best_match and best_score >= 0.80:
                prov_id = best_match['id']
                prov_display = best_match.get('short_name') or f"{best_match.get('first_name') or ''} {best_match.get('last_name') or ''}".strip()
                print(f"   🔄 Promoviendo provisional '{prov_display}' ({prov_id}) -> '{player_name}' ({api_player_id}) con {best_score:.2f} similitud [{best_reason}]")
                self.promote_provisional_player(best_match, api_player_id)
                
                # Lo quitamos de la lista para no volver a emparejarlo
                self.provisional_players[team_id] = [p for p in self.provisional_players[team_id] if p['id'] != prov_id]
                return api_player_id

        # No encontrado por ID — omitir este jugador
        print(f"      ⚠️ Jugador no encontrado en BD por ID: {api_player_id} ({player_name})")
        return api_player_id

    def promote_provisional_player(self, prov_player, real_id):
        """Duplica la fila del jugador con el ID real, actualiza dependencias y borra el provisional."""
        prov_id = prov_player['id']
        try:
            # 1. Obtener la fila completa
            res = self.supabase.table('players').select('*').eq('id', prov_id).execute()
            if not res.data:
                return
            row = res.data[0]
            row['id'] = real_id
            # Ya no es provisional: si se quedara marcado, seguiria entrando en la
            # lista de candidatos a emparejar por nombre en partidos siguientes y
            # podria robarle el ID a otro jugador desconocido de nombre parecido.
            if 'is_provisional' in row:
                row['is_provisional'] = False

            # 2. Insertar nueva fila con el real_id
            self.supabase.table('players').upsert(row).execute()
            if self._db_ids is not None:
                self._db_ids.add(real_id)

            # 'load_positions' indexa por players.id, y en esta pasada la fila aun
            # tenia el ID provisional, asi que la posicion de Biwenger no se le
            # aplico y mandaria la de Opta. Biwenger manda: la reasignamos ya.
            pos_raw = (row.get('position') or '').lower().strip()
            if pos_raw:
                pos = POS_MAP.get(pos_raw, 'MED')
                self.positions_table[real_id] = pos
                self.player_positions_map[real_id] = pos
            
            # 3. Mover referencias en team_players, player_scores, match_events
            for table in ["team_players", "player_scores", "match_events"]:
                try:
                    filas = self.supabase.table(table).select('*').eq('player_id', prov_id).execute().data or []
                    for f in filas:
                        if table == "team_players":
                            # Una alineacion es POR JORNADA: el mismo equipo tiene una
                            # fila de este jugador en CADA jornada en la que lo alinea.
                            # Sin filtrar por `matchday`, al repuntar la primera fila las
                            # demas veian "ya existe" y se BORRABAN, dejando onces de 10
                            # jugadores (y su sancion por tactica incorrecta detras).
                            # El UNIQUE(team_id, player_id) que justificaba el borrado ya
                            # no existe: lo quito 023_allow_duplicate_players.sql.
                            q = self.supabase.table(table).select('id') \
                                .eq('team_id', f['team_id']).eq('player_id', real_id)
                            md = f.get('matchday')
                            q = q.is_('matchday', 'null') if md is None else q.eq('matchday', md)
                            if q.execute().data:
                                # Colision de verdad: el provisional y el jugador real
                                # estan en el MISMO once. Solo ahi sobra la fila.
                                print(f"      ⚠️ {prov_id} y {real_id} coinciden en la J{md} del equipo {f['team_id']}: se borra la fila provisional")
                                self.supabase.table(table).delete().eq('id', f['id']).execute()
                                continue
                        self.supabase.table(table).update({'player_id': real_id}).eq('id', f['id']).execute()
                except Exception as e:
                    print(f"      ⚠️ Error moviendo referencias en {table}: {e}")
            
            # 4. Borrar el provisional
            self.supabase.table('players').delete().eq('id', prov_id).execute()
            print(f"      ✅ Jugador provisional {prov_id} promovido a {real_id} exitosamente.")
        except Exception as e:
            print(f"      ❌ Fallo promocionando {prov_id} a {real_id}: {e}")

    @staticmethod
    def resolve_match_status(data, events, saw_collection_end, match_started):
        """Decide el estado del partido a partir del feed de Opta.

        Devuelve (match_status, match_ended, match_started).

        Lo que dice Opta en liveData.matchDetails:
          - matchStatus: Fixture / Playing / Played / Suspended / Postponed /
            Cancelled. Es la fuente de verdad del estado.
          - period[].suspension[]: cada parada con start/end/reason.

        El typeId 37 (fin de la recogida de datos) NO significa "partido
        terminado": Opta lo emite también al suspender definitivamente. El
        10/10/2026 el Rayo-Athletic (J8) se suspendió en el 24', el feed trajo
        un 37 en el periodId 14 y el motor lo marcó 'finished', con lo que la
        J8 se cerró y se calcularon pagos y sanciones con 24 minutos jugados.
        Y al reanudarse otro día ese 37 antiguo seguiría en el feed.

        Suspensión temporal (tormenta, incidente, "clock affecting") frente a
        definitiva: en la temporal la parada acaba teniendo `end` y no hay 37;
        en la definitiva queda abierta con reason "early end" o Opta cierra la
        recogida (37) estando en Suspended. Solo la definitiva pasa a
        'postponed'; la temporal sigue 'live' para que el cron la refresque.
        """
        details = (data.get('liveData') or {}).get('matchDetails') or {}
        raw = str(details.get('matchStatus') or '').strip().lower()

        open_suspensions = [
            s for p in (details.get('period') or [])
            for s in (p.get('suspension') or [])
            if not s.get('end')
        ]
        early_end = any(
            'early end' in str(s.get('reason') or '').lower() for s in open_suspensions
        )

        # Respaldo heredado: qualifierId 227 fuera del anuncio de alineación
        # (typeId 34 usa q227 para listas de ceros, no es suspensión).
        # Cuando el partido ya se ha reanudado o terminado según Opta
        # (Playing/Played/Awarded), un q227 histórico de la suspensión previa
        # no debe volver a dejarlo atascado en 'postponed'.
        has_q227 = raw not in ('playing', 'played', 'awarded') and any(
            e.get('typeId') != 34 and any(q.get('qualifierId') == 227 for q in e.get('qualifier', []))
            for e in events
        )

        if raw == 'cancelled':
            print("   ❌ Partido cancelado en Opta (matchStatus = Cancelled)")
            return 'cancelled', False, match_started
        if raw == 'postponed' or (raw == 'suspended' and (saw_collection_end or early_end)) or has_q227:
            print(f"   🌧️ Partido suspendido/aplazado (matchStatus = {raw or '-'}, "
                  f"early end = {early_end}, typeId 37 = {saw_collection_end}, q227 = {has_q227}). "
                  f"Queda 'postponed' hasta que se reanude.")
            return 'postponed', False, match_started
        if raw == 'suspended':
            print("   ⏸️ Parada temporal (matchStatus = Suspended sin cierre): sigue en vivo")
            return None, False, match_started

        if raw:
            # Con matchStatus presente, solo 'Played' (o 'Awarded', resultado
            # dado en los despachos) cierra el partido. Un
            # 'Fixture' con eventos es un partido suspendido que ya tiene nueva
            # fecha pero aún no se ha reanudado: no se toca su estado.
            return None, raw in ('played', 'awarded'), match_started and raw != 'fixture'

        # Feed sin matchStatus: se mantiene el criterio antiguo (typeId 37).
        return None, saw_collection_end, match_started

    def update_match_score(self, match_ended=False, current_minute=0, match_started=True, match_status=None):
        """Actualiza el marcador del partido en la tabla fixtures.

        match_ended=True solo cuando Opta da el partido por jugado (ver
        resolve_match_status). Mientras el partido sigue en juego dejamos status='live'
        para que el sincronizador automático lo siga refrescando cada pocos
        minutos; al terminar lo marcamos 'finished' y el cron deja de tocarlo.

        match_started=False cuando la única cosa que ha publicado la API son
        las alineaciones (periodId 16, pre-partido). El cron ya sincroniza
        desde 30 min antes del pitido inicial, así que sin esta comprobación el
        partido se marcaba 'live' con un 0-0 media hora antes de empezar y la
        página Partidos lo pintaba "En Juego". En ese caso NO se toca el
        estado: se queda como esté (scheduled) hasta que ruede el balón.
        """
        print("\n📊 Actualizando marcador del partido...")

        if not self.home_team_id or not self.away_team_id:
            print("⚠️ No se pueden calcular goles: faltan IDs de equipos")
            return

        # Los goles de cada equipo son los que MARCÓ (no los que recibió)
        home_goals = self.team_goals_scored.get(self.home_team_id, 0)
        away_goals = self.team_goals_scored.get(self.away_team_id, 0)

        if match_status and match_status in ('postponed', 'suspended', 'cancelled'):
            new_status = match_status
        elif match_ended:
            new_status = 'finished'
        elif match_started:
            new_status = 'live'
        else:
            new_status = None  # Pre-partido: no se toca el estado

        print(f"   Marcador calculado: Local ({self.home_team_id}) {home_goals} - {away_goals} Visitante ({self.away_team_id})")
        print(f"   (Local marcó: {home_goals}, Visitante marcó: {away_goals}) → status={new_status or 'sin cambios (aún no ha empezado)'}")

        payload = {
            'home_score': home_goals,
            'away_score': away_goals,
            'current_minute': current_minute,
        }
        if new_status:
            payload['status'] = new_status

        # Actualizar la tabla fixtures
        try:
            response = self.supabase.table('fixtures').update(payload).eq('id', self.fixture_id).execute()

            if response.data:
                print(f"   ✅ Marcador actualizado en fixtures")
            else:
                print(f"   ⚠️ No se pudo actualizar el marcador")
        except Exception as e:
            print(f"   ❌ Error actualizando marcador: {e}")

    def preload_player_ids(self, api_ids):
        """Carga de una vez qué jugadores del partido existen en 'players' (por id o
        external_id), para que find_player_id no consulte la BD jugador a jugador.
        Si falla, se deja _db_ids en None y find_player_id vuelve a consultar uno a uno."""
        wanted = set(api_ids) | {i.replace('cult_', '') for i in api_ids if i.startswith('cult_')}
        wanted = sorted(wanted)
        db_ids, by_external = set(), {}
        try:
            for i in range(0, len(wanted), 100):
                lista = ','.join(f'"{x}"' for x in wanted[i:i + 100])
                rows = self.supabase.table('players').select('id, external_id') \
                    .or_(f"id.in.({lista}),external_id.in.({lista})").execute().data or []
                for r in rows:
                    db_ids.add(r['id'])
                    if r.get('external_id') is not None:
                        by_external.setdefault(str(r['external_id']), r['id'])
        except Exception as e:
            print(f"   ⚠️ No se pudo precargar jugadores ({e}); se consultarán uno a uno")
            return
        self._db_ids, self._by_external = db_ids, by_external

    def _write_scores(self, rows, existing):
        """Escribe los player_scores en bloque, con el mismo reintento de antes si la
        BD no tiene alguna columna. Las filas ya existentes van por upsert sobre su
        'id' (dispara igual el trigger de updated_at) y las nuevas en un insert."""
        with_id = [dict(p, id=row_id) for p in rows for row_id in existing.get(p['player_id'], [])]
        new = [p for p in rows if p['player_id'] not in existing]
        written = set()
        for batch, op in ((with_id, 'upsert'), (new, 'insert')):
            while batch:
                try:
                    # returning=minimal: sin esto PostgREST devuelve cada fila
                    # escrita entera (~2,8 KB, 128 columnas) y eso es egress de
                    # Supabase en cada pasada del sync en vivo. Si la petición
                    # no falla, se han escrito todas las filas del lote.
                    getattr(self.supabase.table('player_scores'), op)(batch, returning=ReturnMethod.minimal).execute()
                    written.update(p['player_id'] for p in batch)
                    break
                except Exception as e:
                    import re
                    msg = getattr(e, 'message', None) or (e.args[0].get('message') if e.args and isinstance(e.args[0], dict) else None) or str(e)
                    match = re.search(r"Could not find the '([^']+)' column", msg)
                    if match and match.group(1) in batch[0]:
                        missing_col = match.group(1)
                        print(f"   ⚠️ Column '{missing_col}' not found in DB schema. Removing from payload and retrying...")
                        batch = [{k: v for k, v in p.items() if k != missing_col} for p in batch]
                        continue
                    print(f"  ❌ Error subiendo player_scores ({op} de {len(batch)} filas): {e}")
                    break
        return written

    def upload_to_supabase(self):
        """Sube los player_scores a Supabase usando los nombres de columnas correctos."""
        print("\n📤 Subiendo datos a Supabase...")

        self.preload_player_ids([pid for pid in self.points if self.players_team.get(pid)])
        pending = []  # (player_id, total_points, payload)

        for player_id, total_points in self.points.items():
            team_id = self.players_team.get(player_id)
            if not team_id: continue

            # Buscar el ID real del jugador en la BD
            db_player_id = self.find_player_id(player_id, team_id, self.player_names.get(player_id, ''))

            # Si no se encontró el jugador, saltar este registro
            if db_player_id == player_id:
                # Verificar que el jugador existe en la BD (solo por ID, sin restricción de equipo:
                # un jugador puede estar en BD con team_id de club pero jugar en selección nacional)
                if self._db_ids is not None:
                    found = player_id in self._db_ids
                else:
                    found = bool(self.supabase.table('players').select('id').eq('id', player_id).execute().data)
                if not found:
                    print(f"   ⚠️ Saltando {self.player_names.get(player_id, player_id)}: no encontrado en BD")
                    continue
                print(f"   ✓ Usando mismo ID: {player_id}")

            stats = self.stats.get(player_id, {})
            pos = self.get_player_position(player_id)
            mins_played = self.total_minutes.get(player_id, 0)

            # Pases: pass_ok -> passes_completed, pass_total -> passes_attempted
            passes_completed = stats.get('passes_completed', 0)
            passes_attempted = stats.get('passes_attempted', 0)
            pass_accuracy = (passes_completed / passes_attempted * 100) if passes_attempted > 0 else 0

            # Duelos aéreos
            aerials_won = stats.get('aerials_won', 0)
            aerials_lost = stats.get('aerials_lost', 0)
            aerials_total = aerials_won + aerials_lost
            aerial_success_rate = (aerials_won / aerials_total * 100) if aerials_total > 0 else 0

            is_starter = self.entry_minutes.get(player_id, 999) == 0
            clean_sheet_min = self.events_rules.get('clean_sheet', {}).get('min_minutes', 59)
            clean_sheet = mins_played >= clean_sheet_min and stats.get('goals_conceded', 0) == 0

            player_score_data = {
                'player_id': db_player_id,  # Usar ID local mapeado
                'fixture_id': self.fixture_id,
                'match_id': self.match_id,
                'matchday': self.matchday,
                'team_id': team_id,
                'position': pos,
                'is_starter': is_starter,
                'minutes_played': mins_played,
                'total_points': total_points,
                'win_bonus': stats.get('win_bonus', 0),
                'draw_bonus': stats.get('draw_bonus', 0),
                

                # Goles
                'goals': stats.get('goals', 0),
                'own_goals': stats.get('own_goals', 0),
                'goals_conceded': stats.get('goals_conceded', 0),
                'clean_sheet': clean_sheet,

                # Asistencias
                'assists': stats.get('assists', 0),
                'intent_assists': stats.get('fantasy_assist', 0),
                'second_assists': stats.get('second_assists', 0),
                'key_passes': stats.get('key_passes', 0),

                # Tiros
                'shots_on_target': stats.get('shots_on_target', 0),
                'shots_off_target': stats.get('shots_off_target', 0),
                'shots_hit_woodwork': stats.get('shots_hit_woodwork', 0),
                'big_chances_created': stats.get('big_chances_created', 0),
                'big_chances_missed': stats.get('big_chances_missed', 0),

                # Penaltis
                'penalties_scored': stats.get('penalties_scored', 0),
                'penalties_missed': stats.get('penalties_missed', 0),
                'penalties_won': stats.get('penalties_won', 0),
                'penalties_conceded': stats.get('penalties_conceded', 0),

                # Portero
                'saves': stats.get('saves', 0),
                'penalty_saves': stats.get('penalties_saved', 0),
                'claims_ok': stats.get('claims', 0),
                'claims_fail': stats.get('claims_fail', 0),
                'fumbles': stats.get('fumbles', 0),
                'crosses_not_claimed': stats.get('crosses_not_claimed', 0),
                'punches_ok': stats.get('punches_ok', 0),
                'punches_fail': stats.get('punches_fail', 0),
                'smothers': stats.get('smothers', 0),
                'sweepers_ok': stats.get('sweepers', 0),
                'sweepers_fail': stats.get('sweepers_fail', 0),
                'cubrir_balon_blocar': stats.get('relevo_cubrir_blocar', 0),
                'parries_safe': stats.get('parries_safe', 0),
                'parries_danger': stats.get('parries_danger', 0),

                # Defensa
                'clearances': stats.get('clearances', 0),
                'clearances_last_line': stats.get('clearances_last_line', 0),
                'blocked_crosses': stats.get('blocked_crosses', 0),
                'interceptions': stats.get('interceptions', 0),
                'interceptions_high': stats.get('interceptions_high', 0),
                'interceptions_med': stats.get('interceptions_med', 0),
                'interceptions_low': stats.get('interceptions_low', 0),
                'tackles_won': stats.get('tackles_won', 0),
                'tackles_lost': stats.get('tackles_lost', 0),
                'blocked_shots': stats.get('blocked_shots', 0),
                'blocked_passes': stats.get('blocked_passes', 0),
                'ball_recoveries': stats.get('ball_recoveries', 0),
                'recoveries_high': stats.get('recoveries_high', 0),
                'recoveries_med': stats.get('recoveries_med', 0),
                'recoveries_low': stats.get('recoveries_low', 0),
                'offsides_provoked': stats.get('offsides_provoked', 0),
                'challenges_lost': stats.get('challenges_lost', 0),
                'errors_leading_to_shot': stats.get('errors_leading_to_shot', 0),
                'errors_leading_to_goal': stats.get('errors_leading_to_goal', 0),

                # Pases
                'passes_completed': passes_completed,
                'passes_attempted': passes_attempted,
                'pass_accuracy': round(pass_accuracy, 2),
                'progressive_passes': stats.get('progressive_passes', 0),
                'passes_into_final_third': stats.get('passes_into_final_third', 0),
                'passes_into_box': stats.get('passes_into_box', 0),
                'through_balls': stats.get('through_balls', 0),
                'crosses_completed': stats.get('crosses_completed', 0),
                'crosses_attempted': stats.get('crosses_attempted', 0),
                'switch_plays': stats.get('switch_plays', 0),
                'pull_backs': stats.get('pull_backs', 0),
                'long_balls_completed': stats.get('long_balls_completed', 0),
                'lay_offs': stats.get('lay_offs', 0),
                'offside_passes': stats.get('offside_passes', 0),
                # Nuevas métricas v3.0 RELEVO
                'forward_passes': stats.get('forward_passes', 0),
                'set_pieces_taken': stats.get('set_pieces_taken', 0),
                'successful_crosses': stats.get('successful_crosses', 0),
                'box_entries': stats.get('box_entries', 0),

                # Regates
                'takeons_won': stats.get('takeons_won', 0),
                'takeons_lost': stats.get('takeons_lost', 0),
                'takeons_overrun': stats.get('takeons_overrun', 0),
                'good_skills': stats.get('good_skills', 0),
                'dispossessed': stats.get('dispossessed', 0),
                'bad_touches': stats.get('bad_touches', 0),

                # Duelos aéreos
                'aerials_won': aerials_won,
                'aerials_lost': aerials_lost,
                'aerial_success_rate': round(aerial_success_rate, 2),

                # Faltas y tarjetas
                'fouls_committed': stats.get('fouls_committed', 0),
                'fouls_won': stats.get('fouls_won', 0),
                'yellow_cards': stats.get('yellow_cards', 0),
                'second_yellow_cards': stats.get('second_yellow_cards', 0),
                'red_cards': stats.get('red_cards', 0),
                
                # RELEVO: total y punto obtenido en cada uno de los 4 bloques.
                'relevo_points': stats.get('relevo_points', 0),
                'relevo_block_1_pts': stats.get('block_1_pts', 0.0),
                'relevo_block_2_pts': stats.get('block_2_pts', 0.0),
                'relevo_block_3_pts': stats.get('block_3_pts', 0.0),
                'relevo_block_4_pts': stats.get('block_4_pts', 0.0),

                # RELEVO: métricas crudas que alimentan los bloques.
                'calidad_parada': round(stats.get('calidad_parada', 0.0), 2),
                'pass_opp_half_attempted': stats.get('pass_opp_half_attempted', 0),
                'pass_opp_half_completed': stats.get('pass_opp_half_completed', 0),
                'ground_duels_won': stats.get('relevo_ground_duels_won', 0),
                'ground_duels_total': stats.get('relevo_ground_duels_total', 0),
                'def_actions_last_man': stats.get('relevo_def_action_last_man', 0),
                'set_piece_shots': stats.get('relevo_abp_remates', 0),
                'header_shots': stats.get('relevo_remates_cabeza', 0),
                'recoveries_opp_half': stats.get('relevo_recup_campo_rival', 0),
                'shots_total': stats.get('shots_total', 0),
                'final_third_events': stats.get('relevo_del_final_third_events', 0),

                # RELEVO v4: nuevas métricas crudas de apoyo a los bloques
                'saves_gte_07': stats.get('relevo_saves_gte_07', 0),
                'def_actions_12_8_49_42_7': stats.get('relevo_def_actions_12_8_49_42_7', 0),
                'def_actions_opp_half_12_8_49_42_7': stats.get('relevo_def_actions_opp_half_12_8_49_42_7', 0),
                'off_actions_3_4_outcome_1': stats.get('relevo_off_actions_3_4_outcome_1', 0),
                'off_actions_opp_half_outcome_1': stats.get('relevo_off_actions_opp_half_outcome_1', 0),
                'intercept_recup_3_4': stats.get('relevo_intercept_recup_3_4', 0),
                'recoveries_49': stats.get('relevo_recoveries_49', 0),
                'replaced_player_id': stats.get('replaced_player_id', None),
            }

            pending.append((player_id, total_points, player_score_data))

        if not pending:
            return

        # Una fila por jugador de BD: si dos IDs de Opta acaban en el mismo jugador,
        # gana la última, como pasaba antes al actualizar la misma fila dos veces.
        rows = list({p['player_id']: p for _, _, p in pending}.values())

        existing = {}
        try:
            for r in self.supabase.table('player_scores').select('id, player_id') \
                    .eq('fixture_id', self.fixture_id).execute().data or []:
                existing.setdefault(r['player_id'], []).append(r['id'])
        except Exception as e:
            print(f"  ❌ Error leyendo player_scores del partido: {e}")
            return

        written = self._write_scores(rows, existing)

        for player_id, total_points, payload in pending:
            if payload['player_id'] in written:
                player_name = self.player_names.get(player_id, player_id)
                relevo_pts = self.stats.get(player_id, {}).get('relevo_points', 0)
                mins_played = self.total_minutes.get(player_id, 0)
                print(f"  ✅ {player_name}: {int(total_points)} pts (Relevo: {relevo_pts}) ({mins_played}')")

    def run(self):
        print(f"\n{'='*60}")
        print(f"📥 DESCARGA DE EVENTOS - Partido {self.match_id}")
        print(f"{'='*60}")

        if not self.download_squads(): print("⚠️ No se pudieron descargar los squads, continuando...")
        # Siempre, tambien cuando los squads bajan bien: 'download_squads' solo
        # llamaba a 'load_teams_from_db' en sus ramas de error, asi que en el caso
        # normal nos quedabamos sin 'matchday' (se subia null) y sin la lista de
        # provisionales, y los fichajes recientes (fila 'bw-...') nunca se promovian:
        # sus titulares se saltaban y el once aparecia incompleto en el frontend.
        self.load_teams_from_db()
        self.load_positions()
        headers = self.load_headers()

        print(f"\n⏳ Obteniendo eventos del partido...")
        current_minute = 0
        match_ended = False

        url = (f"https://api.performfeeds.com/soccerdata/matchevent/{SDAPI_OUTLET_KEY}/{self.match_id}?_fmt=jsonp&_rt=c&_lcl=en&sps=widgets&_clbk=callback")

        try:
            res = requests.get(url, headers=headers, timeout=30)
            content = res.text
            start = content.find('{')
            end = content.rfind('}')
            if start == -1 or end == -1: return

            data = json.loads(content[start:end+1])
            if "errorCode" in data: return

            events_dir = BASE_OUTPUT_PATH / self.match_id / "events"
            events_dir.mkdir(parents=True, exist_ok=True)
            archivo_salida = events_dir / f"{self.match_id}.json"

            with open(archivo_salida, 'w', encoding='utf-8') as f:
                json.dump(data, f, indent=4, ensure_ascii=False)

            events = data.get('liveData', {}).get('event', [])
            # IMPORTANTE: los eventos de alineación (typeId 34) llegan con
            # periodId 16 (pre-partido). Si se ordena solo por periodId numérico,
            # quedan DESPUÉS de la 1ª/2ª parte y los goles se procesan con
            # on_pitch vacío -> nadie recibe gol encajado -> portería a cero
            # falsa para todos. Forzamos que el pre-partido (16) vaya primero.
            events.sort(key=lambda x: (
                -1 if x.get('periodId') == 16 else x.get('periodId', 0),
                x.get('timeMin', 0), x.get('timeSec', 0), x.get('id', 0)
            ))

            self.events = events
            # ¿Ha empezado de verdad? Los eventos de pre-partido llegan con
            # periodId 16 (alineaciones); cualquier periodId de juego (1ª/2ª
            # parte, prórroga, penaltis) significa que el balón ya rueda.
            match_started = any(e.get('periodId') in (1, 2, 3, 4, 5) for e in events)
            self.event_dict = {(e.get('contestantId'), str(e.get('eventId'))): e for e in events}
            
            # Pre-populamos las coordenadas de los disparos para asegurar su disponibilidad
            # en las paradas del mismo segundo que se procesen antes en el loop.
            for e in events:
                type_id = e.get('typeId')
                if type_id in (13, 14, 15, 16):
                    if type_id == 16:
                        # Gol en propia puerta no cuenta como tiro a puerta
                        is_own_goal = any(q.get('qualifierId') == Q_OWN_GOAL for q in e.get('qualifier', []))
                        if is_own_goal:
                            continue
                    x = e.get('x', 50.0)
                    y = e.get('y', 50.0)
                    self.shots_by_event_id[e.get('eventId')] = (x, y)

            self.event_seq = 0
            for event in events:
                self.event_seq += 1
                t_min = event.get('timeMin', 0)
                if t_min > current_minute: current_minute = t_min
                self.process_event(event, current_minute)
                if event.get('typeId') == 37:
                    match_ended = True
            
            for pid in list(self.on_pitch):
                self.remove_player(pid, current_minute)

            # Recalculo final: un jugador sustituido/expulsado antes de un gol
            # posterior (p.ej. el empate en el descuento) se queda con el
            # win_bonus/draw_bonus de cuando salió del campo, porque solo se
            # recalcula al recibir un evento propio. Forzamos un recalculo con
            # el marcador ya definitivo para todos los jugadores con stats.
            for pid in list(self.stats.keys()):
                self.recalculate_player_points(pid, current_minute)

            self.upload_to_supabase()

            match_status_to_pass, match_ended, match_started = self.resolve_match_status(
                data, events, match_ended, match_started
            )

            # Actualizar marcador del partido (solo 'finished' si Opta lo da por jugado)
            self.update_match_score(
                match_ended=match_ended,
                current_minute=current_minute,
                match_started=match_started,
                match_status=match_status_to_pass,
            )

            print(f"\n{'='*60}")
            print(f"✅ Descarga completada - Minuto {current_minute}'")
            if match_ended: print("🏁 Partido finalizado")
            print(f"{'='*60}")

        except Exception as e:
            import traceback
            print(f"❌ Error: {e}")
            print(f"   Traceback: {traceback.format_exc()}")

def main():
    if len(sys.argv) < 3:
        print("❌ Uso: python trigger_descarga_eventos.py <fixture_id> <match_id>")
        sys.exit(1)

    downloader = MatchEventDownloader(sys.argv[1], sys.argv[2])
    downloader.run()

if __name__ == "__main__":
    main()