#!/usr/bin/env python3
"""
Vincula los jugadores de la liga (ID de Opta) con su ID de FotMob usando el
registro abierto Reep (https://reep.football, CC0) y genera
frontend-web/src/lib/fotmob-ids.json, que usan Partidos y Jornada para las fotos.

Enlaza por IDs, nunca por nombre de forma automática:
  1. Reep v1: ID de Opta (proveedor "fifa") -> FotMob.
  2. Reep v0 (congelado en junio de 2026): key_opta -> key_fotmob.
  3. Reep v0 -> v1 a través de otro proveedor común (Transfermarkt, etc.).
  4. MANUAL (abajo): huecos de Reep, revisados uno a uno.
Quien no tenga enlace o foto en FotMob conserva en la web su foto de siempre.

También genera fotmob-shirts.json: el dorsal, según FotMob, de los jugadores que
no lo tienen en la base de datos (suelen ser los fichados al cierre del mercado).

Solo lee de Supabase. Ejecutar tras los mercados de fichajes:
  python vincular_fotmob.py [carpeta_cache]
"""
import csv
import gzip
import json
import os
import re
import sys
import tempfile
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor

ROOT = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(ROOT, "frontend-web", "src", "lib", "fotmob-ids.json")
OUT_SHIRTS = os.path.join(os.path.dirname(OUT), "fotmob-shirts.json")
FOTMOB = "https://www.fotmob.com"
V1_URL = "https://reep.football/downloads/csv/bridges"
V0_URL = "https://raw.githubusercontent.com/withqwerty/reep/main/data/people.csv"
IMG = "https://images.fotmob.com/image_resources/playerimages/{}.png"
UA = {"User-Agent": "Mozilla/5.0"}
# columna de v0 -> (proveedor, espacio) de v1
SHARED = {
    "key_transfermarkt": ("transfermarkt", "spieler"),
    "key_sportmonks": ("sportmonks", "player"),
    "key_api_football": ("api_football", "player"),
    "key_wyscout": ("wyscout", "player"),
    "key_sofascore": ("sofascore", "player"),
}

# Enlaces que faltan en Reep (Opta -> FotMob), revisados en las plantillas de FotMob.
MANUAL = {
    # Coinciden equipo, nombre y fecha de nacimiento
    "5uh6kxeavphp77ym3zf2kuxre": "1206583",  # Kevin Lomónaco
    "1m3kmmbxavzv5ih3t9cwal1qs": "1708842",  # Hamza Abdelkarim
    "8qcl7ywa0ye0tpf7txo4uwuwa": "1216798",  # Nathan-Dylan Saliba
    "1av9mmv19jwvc4xdr0p9owyxh": "449232",   # Andreas Christensen
    "4ggz7e009bq3yltc9o6mifbah": "940573",   # Eric García
    "9ao7l82r1xd2rjnvv5u6plcr9": "420568",   # Diego Llorente
    "5ffg76sn0ereo18m4zrfkh2c4": "1889232",  # Gnangoro Bouare
    "25q6hbx0o1l23zizt87bpamms": "1690831",  # Bil Nsongo
    "claujooxyw4dzynzmy752r3l5": "1020026",  # Sebastián Cáceres
    "cygexa4wb2fr45rs9b0eodpii": "1108863",  # David Larrubia
    "d4tdx2ctadv6kc3tbq4as8bmx": "844477",   # Sergio Gómez
    "58omi7lik71h0zl4b8d6rwdt5": "723148",   # Aliou Dieng
    # Coinciden equipo y nombre (sin fecha comparable en FotMob)
    "bx4le9yqtj8uecg467ofnoidw": "1813700",  # Alejandro Santiago
    "1fn4z3vnm8vgnijimjebl42dw": "2156233",  # Hugo Pérez
    "bw-0a463fc91f3f2a335f85": "2472759",    # Óscar González
    "bw-5f854f7b70588bf30b67": "1700562",    # Ángel Arcos
    "bw-422fb10072ec6cd31841": "1839193",    # Juani
    "2b3bz6j1mai74ny1ld1xbwvf8": "2141146",  # Marc Santos (mismo dorsal)
    "bzen7aq2kfy5e91g21u5vjlec": "1821442",  # Noé Carrillo (mismo dorsal)
}


def env():
    values = dict(os.environ)
    path = os.path.join(ROOT, "frontend-web", ".env.local")
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            for line in f:
                if "=" in line and not line.startswith("#"):
                    k, v = line.strip().split("=", 1)
                    values.setdefault(k, v.strip("\"'"))
    return values


def load_players():
    e = env()
    url, key = e["NEXT_PUBLIC_SUPABASE_URL"], e["NEXT_PUBLIC_SUPABASE_ANON_KEY"]
    rows = []
    while True:
        req = urllib.request.Request(
            f"{url}/rest/v1/players?select=id,short_name,shirt_number&order=id&limit=1000&offset={len(rows)}",
            headers={"apikey": key, "Authorization": f"Bearer {key}"})
        with urllib.request.urlopen(req, timeout=30) as r:
            page = json.load(r)
        rows += page
        if len(page) < 1000:
            return {p["id"]: p["short_name"] for p in rows}, {p["id"] for p in rows if not p["shirt_number"]}


def download(url, path):
    if not os.path.exists(path):
        with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=120) as r, \
                open(path + ".part", "wb") as f:
            while chunk := r.read(1 << 20):
                f.write(chunk)
        os.replace(path + ".part", path)
    return path


def link(players, v1_path, v0_path):
    csv.field_size_limit(10**9)
    v0 = {}
    with open(v0_path, encoding="utf-8", newline="") as f:
        for r in csv.DictReader(f):
            if r["type"] == "player" and r["key_opta"] in players:
                v0[r["key_opta"]] = r
    wanted = {}
    for pid, r in v0.items():
        for col, provider in SHARED.items():
            if r.get(col):
                wanted[(*provider, r[col])] = pid

    direct, shared, fotmob = {}, {}, {}
    with gzip.open(v1_path, "rt", encoding="utf-8") as f:
        for line in f:
            if not line.endswith(",player\n"):
                continue
            parts = line.rstrip("\n").split(",")
            if len(parts) != 5:
                continue
            reep, provider, space, ext, _ = parts
            if provider == "fotmob":
                fotmob.setdefault(reep, set()).add(ext)
            elif provider == "fifa" and ext in players:
                direct[ext] = reep
            elif (provider, space, ext) in wanted:
                shared.setdefault(wanted[(provider, space, ext)], set()).add(reep)

    result, conflicts = {}, []
    for pid in players:
        if pid in MANUAL:
            result[pid] = MANUAL[pid]
            continue
        options = set(fotmob.get(direct.get(pid), ()))
        if v0.get(pid, {}).get("key_fotmob"):
            options.add(v0[pid]["key_fotmob"])
        if not options:
            for reep in shared.get(pid, ()):
                options |= fotmob.get(reep, set())
        if len(options) == 1:
            result[pid] = options.pop()
        elif options:
            conflicts.append((players[pid], sorted(options)))
    return result, conflicts


def has_photo(fotmob_id):
    """True/False si FotMob responde; None si no se pudo comprobar."""
    req = urllib.request.Request(IMG.format(fotmob_id), headers=UA, method="HEAD")
    for _ in range(3):
        try:
            with urllib.request.urlopen(req, timeout=10):
                return True
        except urllib.error.HTTPError as e:
            if e.code in (403, 404):
                return False
        except OSError:
            pass
    return None


def fotmob_nodes(path):
    """Todos los objetos del JSON incrustado en una página de FotMob."""
    with urllib.request.urlopen(urllib.request.Request(FOTMOB + path, headers=UA), timeout=20) as r:
        html = r.read().decode("utf-8")
    stack = [json.loads(re.search(r'<script id="__NEXT_DATA__"[^>]*>(.*?)</script>', html, re.S).group(1))]
    while stack:
        node = stack.pop()
        if isinstance(node, dict):
            yield node
            stack.extend(node.values())
        elif isinstance(node, list):
            stack.extend(node)


def fotmob_shirts():
    """ID de FotMob -> dorsal, de las plantillas de los equipos de LaLiga."""
    teams = {n["id"] for n in fotmob_nodes("/leagues/87/table/laliga")
             if n.get("id") and str(n.get("pageUrl") or "").startswith("/teams/")}
    if len(teams) != 20:
        sys.exit(f"FotMob devuelve {len(teams)} equipos en vez de 20: no se cambia nada.")
    with ThreadPoolExecutor(5) as pool:
        squads = list(pool.map(lambda t: list(fotmob_nodes(f"/teams/{t}/squad/x")), teams))
    return {str(n["id"]): int(n["shirtNumber"]) for squad in squads for n in squad
            if n.get("id") and str(n.get("shirtNumber") or "").isdigit()}


def main():
    cache = sys.argv[1] if len(sys.argv) > 1 else tempfile.mkdtemp(prefix="reep-")
    os.makedirs(cache, exist_ok=True)
    players, without_shirt = load_players()
    with ThreadPoolExecutor(2) as pool:
        v1, v0 = pool.map(lambda a: download(*a), [
            (V1_URL, os.path.join(cache, "bridges.csv.gz")),
            (V0_URL, os.path.join(cache, "people.csv"))])
    linked, conflicts = link(players, v1, v0)
    with ThreadPoolExecutor(8) as pool:
        status = dict(zip(linked, pool.map(has_photo, linked.values())))
    if any(s is None for s in status.values()):
        sys.exit("FotMob no respondió a todas las comprobaciones: no se cambia nada, reinténtalo.")
    final = {pid: linked[pid] for pid in sorted(linked) if status[pid]}
    by_fotmob = fotmob_shirts()
    shirts = {pid: by_fotmob[linked[pid]] for pid in sorted(without_shirt)
              if linked.get(pid) in by_fotmob}
    if len(final) < len(players) * 0.5:
        sys.exit(f"Solo {len(final)} de {len(players)} enlazados: algo ha cambiado en Reep, no se guarda.")
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(final, f, indent=0)
        f.write("\n")
    with open(OUT_SHIRTS, "w", encoding="utf-8") as f:
        json.dump(shirts, f, indent=0)
        f.write("\n")
    print(f"Dorsales: faltan {len(without_shirt)} en la BD, {len(shirts)} completados con FotMob")
    print("Siguen sin dorsal:", [players[p] for p in without_shirt if p not in shirts])
    print(f"{len(players)} jugadores | {len(linked)} enlazados | {len(final)} con foto en FotMob")
    print("Conflictos (se omiten):", conflicts)
    print("Enlazados sin foto:", [players[p] for p in linked if not status[p]])
    print("Sin enlace:", [n for p, n in players.items() if p not in linked])


if __name__ == "__main__":
    main()
