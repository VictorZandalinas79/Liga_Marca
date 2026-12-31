import type { SyntheticEvent } from 'react'
import fotmobIds from './fotmob-ids.json'

// Fotos de Partidos y Jornada: retrato de FotMob, enlazado por ID (Opta → FotMob).
// El JSON lo genera vincular_fotmob.py. El resto de la web usa `players.photo`.
const FOTMOB_IDS = fotmobIds as Record<string, string>

type PhotoPlayer = { id?: string; photo?: string | null }

/** Foto de FotMob o, si el jugador no está enlazado, la suya de siempre. */
export function getMatchPhoto(player: PhotoPlayer): string | undefined {
  const fotmobId = FOTMOB_IDS[player.id ?? '']
  return fotmobId
    ? `https://images.fotmob.com/image_resources/playerimages/${fotmobId}.png`
    : player.photo || undefined
}

/**
 * onError de la <img>: si falla FotMob prueba con la foto de siempre. Devuelve
 * false cuando ya no queda ninguna alternativa.
 */
export function swapToOriginalPhoto(e: SyntheticEvent<HTMLImageElement>, player: PhotoPlayer): boolean {
  const img = e.currentTarget
  if (!player.photo || img.getAttribute('src') === player.photo) return false
  img.src = player.photo
  return true
}
