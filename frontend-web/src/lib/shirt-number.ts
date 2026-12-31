import fotmobShirts from './fotmob-shirts.json'

// Dorsales de FotMob para quien no lo tiene en `players.shirt_number`.
// El JSON lo genera vincular_fotmob.py.
const FALLBACK = fotmobShirts as Record<string, number>

/** Dorsal de la base de datos o, si falta, el de FotMob. */
export function resolveShirtNumber(playerId: string, shirtNumber?: number | null): number | undefined {
  return shirtNumber || FALLBACK[playerId] || undefined
}
