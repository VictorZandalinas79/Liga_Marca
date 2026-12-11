'use client'

import { GIFEncoder, applyPalette, quantize } from 'gifenc'
import { DIVISION_IDS, divisionLabel } from '@/lib/divisions'

export interface SanctionNotificationInput {
  id: string
  type: string
  title: string
  body: string
  created_at: string
  division?: number | null
}

interface ParsedSanction {
  id: string
  userName: string
  reason: string
  division: number | null
  matchday: string | null
  isLive: boolean
}

interface DivisionGroup {
  key: string
  label: string
  division: number | null
  items: ParsedSanction[]
}

interface LayoutPreset {
  columns: 1 | 2
  divHeaderFont: number
  userFont: number
  reasonFont: number
  cardPadX: number
  cardPadY: number
  cardGap: number
  divGap: number
  maxReasonLines: number
  compactEmpty: boolean
}

interface MeasuredDivisionBlock {
  group: DivisionGroup
  height: number
  cards: {
    item: ParsedSanction
    reasonLines: string[]
    height: number
  }[]
}

const CANVAS_WIDTH = 960
const CANVAS_HEIGHT = 600
const FRAME_COUNT = 8
const FRAME_DELAY_MS = 220

const BOARD_X = 354
const BOARD_Y = 22
const BOARD_W = 584
const BOARD_H = 556
const BOARD_RADIUS = 20

const HEADER_H = 84
const BODY_PAD_X = 20
const BODY_PAD_Y = 14
const BODY_X = BOARD_X + BODY_PAD_X
const BODY_Y = BOARD_Y + HEADER_H + BODY_PAD_Y
const BODY_W = BOARD_W - BODY_PAD_X * 2
const BODY_H = BOARD_H - HEADER_H - BODY_PAD_Y * 2

const LAYOUT_PRESETS: LayoutPreset[] = [
  { columns: 1, divHeaderFont: 14, userFont: 16, reasonFont: 13.5, cardPadX: 12, cardPadY: 9, cardGap: 7, divGap: 11, maxReasonLines: 3, compactEmpty: false },
  { columns: 1, divHeaderFont: 13, userFont: 14.5, reasonFont: 12, cardPadX: 10, cardPadY: 7, cardGap: 5, divGap: 9, maxReasonLines: 3, compactEmpty: true },
  { columns: 1, divHeaderFont: 12, userFont: 13, reasonFont: 11, cardPadX: 9, cardPadY: 5.5, cardGap: 4, divGap: 7, maxReasonLines: 2, compactEmpty: true },
  { columns: 2, divHeaderFont: 12, userFont: 13, reasonFont: 11, cardPadX: 9, cardPadY: 6, cardGap: 5, divGap: 8, maxReasonLines: 3, compactEmpty: true },
  { columns: 2, divHeaderFont: 11, userFont: 11.5, reasonFont: 10, cardPadX: 7, cardPadY: 4.5, cardGap: 3.5, divGap: 6, maxReasonLines: 2, compactEmpty: true },
  { columns: 2, divHeaderFont: 10, userFont: 10.5, reasonFont: 9, cardPadX: 6, cardPadY: 3.5, cardGap: 2.5, divGap: 4, maxReasonLines: 2, compactEmpty: true },
]

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error(`No se pudo cargar la imagen ${src}`))
    img.src = src
  })
}

function parseSanction(n: SanctionNotificationInput): ParsedSanction {
  const isLive = String(n.id).startsWith('live-inf-')
  const mdMatch = n.title.match(/\bJ(\d+)\b/i)
  const colonIdx = n.title.indexOf(':')
  const userName = colonIdx >= 0 ? n.title.slice(colonIdx + 1).trim() : n.title.trim()

  return {
    id: n.id,
    userName: userName || 'Usuario',
    reason: (n.body || 'Sanción registrada').trim(),
    division: n.division ?? null,
    matchday: mdMatch ? `JORNADA ${mdMatch[1]}` : null,
    isLive,
  }
}

function groupByAllDivisions(items: ParsedSanction[]): DivisionGroup[] {
  const groups: DivisionGroup[] = DIVISION_IDS.map(divId => ({
    key: `div-${divId}`,
    label: divisionLabel(divId),
    division: divId,
    items: items.filter(i => i.division === divId),
  }))

  const generalItems = items.filter(i => i.division == null || !DIVISION_IDS.includes(i.division as 1 | 2 | 3))
  if (generalItems.length > 0) {
    groups.push({
      key: 'div-general',
      label: 'General',
      division: null,
      items: generalItems,
    })
  }

  return groups
}

function divisionColors(division: number | null): { bg: string; border: string; text: string; dot: string } {
  if (division === 1) return { bg: '#FEF3C7', border: '#F59E0B', text: '#92400E', dot: '#D97706' }
  if (division === 2) return { bg: '#DBEAFE', border: '#3B82F6', text: '#1E40AF', dot: '#2563EB' }
  if (division === 3) return { bg: '#D1FAE5', border: '#10B981', text: '#065F46', dot: '#059669' }
  return { bg: '#E2E8F0', border: '#64748B', text: '#334155', dot: '#475569' }
}

function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const radius = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + radius, y)
  ctx.arcTo(x + w, y, x + w, y + h, radius)
  ctx.arcTo(x + w, y + h, x, y + h, radius)
  ctx.arcTo(x, y + h, x, y, radius)
  ctx.arcTo(x, y, x + w, y, radius)
  ctx.closePath()
}

function truncateText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (ctx.measureText(text.slice(0, mid) + '…').width <= maxWidth) lo = mid
    else hi = mid - 1
  }
  return text.slice(0, Math.max(0, lo)).trimEnd() + '…'
}

function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number, maxLines: number): string[] {
  const words = text.split(/\s+/).filter(Boolean)
  if (words.length === 0) return ['']

  const lines: string[] = []
  let current = ''

  for (let i = 0; i < words.length; i++) {
    const word = words[i]
    const candidate = current ? `${current} ${word}` : word
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate
    } else {
      if (current) {
        lines.push(current)
        if (lines.length >= maxLines) {
          const remaining = [word, ...words.slice(i + 1)].join(' ')
          lines[maxLines - 1] = truncateText(ctx, `${lines[maxLines - 1]} ${remaining}`, maxWidth)
          return lines
        }
        current = word
      } else {
        lines.push(truncateText(ctx, word, maxWidth))
        if (lines.length >= maxLines) return lines
        current = ''
      }
    }
  }
  if (current && lines.length < maxLines) {
    lines.push(current)
  }
  return lines
}

function measureGroup(
  ctx: CanvasRenderingContext2D,
  group: DivisionGroup,
  colWidth: number,
  preset: LayoutPreset
): MeasuredDivisionBlock {
  const headerH = preset.divHeaderFont + 10
  const innerW = colWidth - preset.cardPadX * 2

  if (group.items.length === 0) {
    const emptyH = preset.compactEmpty ? preset.reasonFont + 10 : preset.reasonFont + 16
    return {
      group,
      height: headerH + 4 + emptyH,
      cards: [],
    }
  }

  ctx.font = `500 ${preset.reasonFont}px "Inter", system-ui, -apple-system, sans-serif`
  const reasonLineH = Math.ceil(preset.reasonFont * 1.25)
  const userLineH = Math.ceil(preset.userFont * 1.2)

  const cards = group.items.map(item => {
    const reasonLines = wrapText(ctx, item.reason, innerW, preset.maxReasonLines)
    const cardH = preset.cardPadY * 2 + userLineH + 3 + reasonLines.length * reasonLineH
    return { item, reasonLines, height: cardH }
  })

  const cardsTotalH = cards.reduce((sum, c, idx) => sum + c.height + (idx > 0 ? preset.cardGap : 0), 0)
  return {
    group,
    height: headerH + 5 + cardsTotalH,
    cards,
  }
}

function selectBestLayout(
  ctx: CanvasRenderingContext2D,
  groups: DivisionGroup[]
): { preset: LayoutPreset; col1: MeasuredDivisionBlock[]; col2: MeasuredDivisionBlock[] } {
  for (const preset of LAYOUT_PRESETS) {
    if (preset.columns === 1) {
      const blocks = groups.map(g => measureGroup(ctx, g, BODY_W, preset))
      const totalH = blocks.reduce((sum, b, idx) => sum + b.height + (idx > 0 ? preset.divGap : 0), 0)
      if (totalH <= BODY_H) {
        return { preset, col1: blocks, col2: [] }
      }
    } else {
      const colGap = 12
      const colW = (BODY_W - colGap) / 2
      const blocks = groups.map(g => measureGroup(ctx, g, colW, preset))
      // Distribuir bloques de división equilibrando altura entre las 2 columnas
      const col1: MeasuredDivisionBlock[] = []
      const col2: MeasuredDivisionBlock[] = []
      let h1 = 0
      let h2 = 0
      for (const b of blocks) {
        if (h1 <= h2) {
          h1 += b.height + (col1.length > 0 ? preset.divGap : 0)
          col1.push(b)
        } else {
          h2 += b.height + (col2.length > 0 ? preset.divGap : 0)
          col2.push(b)
        }
      }
      if (Math.max(h1, h2) <= BODY_H) {
        return { preset, col1, col2 }
      }
    }
  }

  // Fallback extremo si hubiera decenas de sanciones: último preset, repartido en 2 columnas
  const fallback = LAYOUT_PRESETS[LAYOUT_PRESETS.length - 1]
  const colW = (BODY_W - 12) / 2
  const blocks = groups.map(g => measureGroup(ctx, g, colW, fallback))
  const col1: MeasuredDivisionBlock[] = []
  const col2: MeasuredDivisionBlock[] = []
  let h1 = 0
  let h2 = 0
  for (const b of blocks) {
    if (h1 <= h2) {
      h1 += b.height + (col1.length > 0 ? fallback.divGap : 0)
      col1.push(b)
    } else {
      h2 += b.height + (col2.length > 0 ? fallback.divGap : 0)
      col2.push(b)
    }
  }
  return { preset: fallback, col1, col2 }
}

function drawBackground(ctx: CanvasRenderingContext2D, isClean: boolean, frameIdx: number) {
  const grad = ctx.createLinearGradient(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT)
  grad.addColorStop(0, '#090F1E')
  grad.addColorStop(0.55, '#111B33')
  grad.addColorStop(1, isClean ? '#0B241E' : '#1E111B')
  ctx.fillStyle = grad
  ctx.fillRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT)

  // Foco sutil detrás del árbitro
  const spotX = 165
  const spotY = 260
  const pulse = 1 + Math.sin((frameIdx / FRAME_COUNT) * Math.PI * 2) * 0.06
  const radial = ctx.createRadialGradient(spotX, spotY, 20, spotX, spotY, 260 * pulse)
  radial.addColorStop(0, isClean ? 'rgba(16, 185, 129, 0.22)' : 'rgba(239, 68, 68, 0.20)')
  radial.addColorStop(1, 'rgba(15, 23, 42, 0)')
  ctx.fillStyle = radial
  ctx.fillRect(0, 0, 440, CANVAS_HEIGHT)

  // Franja sutil de césped en la base
  const turf = ctx.createLinearGradient(0, CANVAS_HEIGHT - 36, 0, CANVAS_HEIGHT)
  turf.addColorStop(0, 'rgba(16, 185, 129, 0)')
  turf.addColorStop(1, 'rgba(16, 185, 129, 0.16)')
  ctx.fillStyle = turf
  ctx.fillRect(0, CANVAS_HEIGHT - 36, CANVAS_WIDTH, 36)
}

function drawBoardFrame(
  ctx: CanvasRenderingContext2D,
  logo: HTMLImageElement,
  isClean: boolean,
  matchdayLabel: string | null,
  totalCount: number,
  frameIdx: number
) {
  // Sombra del cartel
  ctx.save()
  ctx.shadowColor = 'rgba(0, 0, 0, 0.45)'
  ctx.shadowBlur = 24
  ctx.shadowOffsetY = 8
  roundRectPath(ctx, BOARD_X, BOARD_Y, BOARD_W, BOARD_H, BOARD_RADIUS)
  ctx.fillStyle = '#F8FAFC'
  ctx.fill()
  ctx.restore()

  // Borde del cartel
  ctx.save()
  roundRectPath(ctx, BOARD_X, BOARD_Y, BOARD_W, BOARD_H, BOARD_RADIUS)
  ctx.lineWidth = 3
  ctx.strokeStyle = isClean ? '#10B981' : '#EF4444'
  ctx.stroke()
  ctx.clip()

  // Cabecera oscura del cartel
  const headerGrad = ctx.createLinearGradient(BOARD_X, BOARD_Y, BOARD_X + BOARD_W, BOARD_Y + HEADER_H)
  headerGrad.addColorStop(0, '#0F172A')
  headerGrad.addColorStop(1, '#1E293B')
  ctx.fillStyle = headerGrad
  ctx.fillRect(BOARD_X, BOARD_Y, BOARD_W, HEADER_H)

  // Franja animada de acento bajo la cabecera
  const barColor = isClean ? '#10B981' : '#EF4444'
  ctx.fillStyle = barColor
  ctx.fillRect(BOARD_X, BOARD_Y + HEADER_H - 4, BOARD_W, 4)

  // Brillo deslizante en la franja de acento
  const shimmerX = BOARD_X + ((frameIdx / FRAME_COUNT) * (BOARD_W + 160)) - 80
  const shimmerGrad = ctx.createLinearGradient(shimmerX - 40, 0, shimmerX + 40, 0)
  shimmerGrad.addColorStop(0, 'rgba(255,255,255,0)')
  shimmerGrad.addColorStop(0.5, 'rgba(255,255,255,0.65)')
  shimmerGrad.addColorStop(1, 'rgba(255,255,255,0)')
  ctx.fillStyle = shimmerGrad
  ctx.fillRect(BOARD_X, BOARD_Y + HEADER_H - 4, BOARD_W, 4)

  // Logo de la app en pastilla blanca circular
  const logoCx = BOARD_X + 46
  const logoCy = BOARD_Y + HEADER_H / 2 - 1
  const logoR = 28
  ctx.beginPath()
  ctx.arc(logoCx, logoCy, logoR, 0, Math.PI * 2)
  ctx.fillStyle = '#FFFFFF'
  ctx.fill()
  ctx.lineWidth = 2
  ctx.strokeStyle = isClean ? '#34D399' : '#F87171'
  ctx.stroke()
  ctx.drawImage(logo, logoCx - 23, logoCy - 23, 46, 46)

  // Título del cartel
  ctx.fillStyle = '#FFFFFF'
  ctx.font = '800 21px "Inter", system-ui, -apple-system, sans-serif'
  ctx.textBaseline = 'middle'
  ctx.fillText('COMITÉ DE SANCIONES', BOARD_X + 86, BOARD_Y + 30)

  ctx.fillStyle = '#94A3B8'
  ctx.font = '600 12px "Inter", system-ui, -apple-system, sans-serif'
  ctx.fillText('LLIGA FANTÀSTICA VILAFRANCA · 3 DIVISIONES', BOARD_X + 86, BOARD_Y + 55)

  // Badge derecho (Jornada o estado)
  const badgeText = matchdayLabel
    ? isClean
      ? `${matchdayLabel} · 0 SANCIONES`
      : `${matchdayLabel} · ${totalCount} ${totalCount === 1 ? 'SANCIÓN' : 'SANCIONES'}`
    : isClean
      ? '0 SANCIONES'
      : `${totalCount} ${totalCount === 1 ? 'SANCIÓN' : 'SANCIONES'}`

  ctx.font = '800 12px "Inter", system-ui, -apple-system, sans-serif'
  const badgeW = ctx.measureText(badgeText).width + 20
  const badgeH = 28
  const badgeX = BOARD_X + BOARD_W - badgeW - 18
  const badgeY = BOARD_Y + (HEADER_H - badgeH) / 2 - 1

  roundRectPath(ctx, badgeX, badgeY, badgeW, badgeH, 14)
  ctx.fillStyle = isClean ? 'rgba(16, 185, 129, 0.22)' : 'rgba(239, 68, 68, 0.24)'
  ctx.fill()
  ctx.lineWidth = 1.5
  ctx.strokeStyle = isClean ? '#34D399' : '#F87171'
  ctx.stroke()

  ctx.fillStyle = isClean ? '#A7F3D0' : '#FECACA'
  ctx.textAlign = 'center'
  ctx.fillText(badgeText, badgeX + badgeW / 2, badgeY + badgeH / 2 + 0.5)
  ctx.textAlign = 'left'

  ctx.restore()
}

function drawDivisionColumn(
  ctx: CanvasRenderingContext2D,
  blocks: MeasuredDivisionBlock[],
  startX: number,
  startY: number,
  colW: number,
  preset: LayoutPreset
) {
  let y = startY
  const reasonLineH = Math.ceil(preset.reasonFont * 1.25)
  const userLineH = Math.ceil(preset.userFont * 1.2)
  const headerH = preset.divHeaderFont + 10

  for (const block of blocks) {
    const colors = divisionColors(block.group.division)

    // Cabecera de la división
    roundRectPath(ctx, startX, y, colW, headerH, 6)
    ctx.fillStyle = colors.bg
    ctx.fill()
    ctx.lineWidth = 1
    ctx.strokeStyle = colors.border
    ctx.stroke()

    ctx.beginPath()
    ctx.arc(startX + 12, y + headerH / 2, 4, 0, Math.PI * 2)
    ctx.fillStyle = colors.dot
    ctx.fill()

    ctx.fillStyle = colors.text
    ctx.font = `800 ${preset.divHeaderFont}px "Inter", system-ui, -apple-system, sans-serif`
    ctx.textBaseline = 'middle'
    const countText = block.group.items.length === 0 ? 'Limpia' : `${block.group.items.length}`
    ctx.fillText(block.group.label.toUpperCase(), startX + 22, y + headerH / 2 + 0.5)

    ctx.font = `700 ${Math.max(10, preset.divHeaderFont - 1)}px "Inter", system-ui, -apple-system, sans-serif`
    ctx.textAlign = 'right'
    ctx.fillText(countText, startX + colW - 10, y + headerH / 2 + 0.5)
    ctx.textAlign = 'left'

    y += headerH + (block.cards.length === 0 ? 4 : 5)

    if (block.cards.length === 0) {
      const emptyH = preset.compactEmpty ? preset.reasonFont + 10 : preset.reasonFont + 16
      roundRectPath(ctx, startX, y, colW, emptyH, 7)
      ctx.fillStyle = '#ECFDF5'
      ctx.fill()
      ctx.lineWidth = 1
      ctx.strokeStyle = '#A7F3D0'
      ctx.stroke()

      ctx.fillStyle = '#047857'
      ctx.font = `600 ${Math.max(10.5, preset.reasonFont)}px "Inter", system-ui, -apple-system, sans-serif`
      ctx.textBaseline = 'middle'
      ctx.fillText('✓ Sin sanciones en esta división', startX + 10, y + emptyH / 2 + 0.5)
      y += emptyH + preset.divGap
      continue
    }

    for (let i = 0; i < block.cards.length; i++) {
      const card = block.cards[i]
      roundRectPath(ctx, startX, y, colW, card.height, 8)
      ctx.fillStyle = '#FFFFFF'
      ctx.fill()
      ctx.lineWidth = 1.2
      ctx.strokeStyle = card.item.isLive ? '#FCA5A5' : '#FECACA'
      ctx.stroke()

      // Barra lateral roja en la tarjeta
      ctx.save()
      roundRectPath(ctx, startX, y, 5, card.height, 4)
      ctx.fillStyle = card.item.isLive ? '#F59E0B' : '#DC2626'
      ctx.fill()
      ctx.restore()

      const textX = startX + preset.cardPadX + 3
      const maxTextW = colW - preset.cardPadX * 2 - 3
      const userY = y + preset.cardPadY + userLineH / 2

      // Etiqueta de estado (En juego / Aplicada) a la derecha del nombre
      const tagLabel = card.item.isLive ? 'EN JUEGO' : 'APLICADA'
      const tagFont = Math.max(8.5, preset.userFont - 4.5)
      ctx.font = `800 ${tagFont}px "Inter", system-ui, -apple-system, sans-serif`
      const tagW = ctx.measureText(tagLabel).width + 12
      const tagH = tagFont + 7

      roundRectPath(ctx, startX + colW - preset.cardPadX - tagW, y + preset.cardPadY - 1, tagW, tagH, 5)
      ctx.fillStyle = card.item.isLive ? '#FEF3C7' : '#FEE2E2'
      ctx.fill()
      ctx.fillStyle = card.item.isLive ? '#B45309' : '#B91C1C'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(tagLabel, startX + colW - preset.cardPadX - tagW / 2, y + preset.cardPadY - 1 + tagH / 2 + 0.5)
      ctx.textAlign = 'left'

      // Nombre de usuario
      ctx.fillStyle = '#0F172A'
      ctx.font = `800 ${preset.userFont}px "Inter", system-ui, -apple-system, sans-serif`
      ctx.textBaseline = 'middle'
      const nameMaxW = Math.max(60, maxTextW - tagW - 8)
      ctx.fillText(truncateText(ctx, card.item.userName, nameMaxW), textX, userY)

      // Motivo de la sanción
      ctx.fillStyle = '#475569'
      ctx.font = `500 ${preset.reasonFont}px "Inter", system-ui, -apple-system, sans-serif`
      let lineY = y + preset.cardPadY + userLineH + 3 + reasonLineH / 2
      for (const line of card.reasonLines) {
        ctx.fillText(line, textX, lineY)
        lineY += reasonLineH
      }

      y += card.height + (i < block.cards.length - 1 ? preset.cardGap : 0)
    }

    y += preset.divGap
  }
}

function drawNoSanctionsBody(ctx: CanvasRenderingContext2D, frameIdx: number) {
  const cx = BODY_X + BODY_W / 2
  const cy = BODY_Y + BODY_H / 2 - 12
  const pulse = 1 + Math.sin((frameIdx / FRAME_COUNT) * Math.PI * 2) * 0.03

  // Tarjeta central verde suave
  ctx.save()
  roundRectPath(ctx, BODY_X + 14, BODY_Y + 28, BODY_W - 28, BODY_H - 56, 18)
  ctx.fillStyle = '#ECFDF5'
  ctx.fill()
  ctx.lineWidth = 2.5
  ctx.strokeStyle = '#6EE7B7'
  ctx.stroke()
  ctx.restore()

  // Destellos animados alrededor del sello
  const sparkles = [
    { x: cx - 195, y: cy - 75, r: 9 },
    { x: cx + 195, y: cy - 68, r: 10 },
    { x: cx - 175, y: cy + 72, r: 8 },
    { x: cx + 185, y: cy + 78, r: 9 },
  ]
  sparkles.forEach((s, idx) => {
    const phase = ((frameIdx + idx * 2) % FRAME_COUNT) / FRAME_COUNT
    const scale = 0.5 + 0.65 * Math.abs(Math.sin(phase * Math.PI))
    ctx.save()
    ctx.translate(s.x, s.y)
    ctx.scale(scale, scale)
    ctx.fillStyle = idx % 2 === 0 ? '#10B981' : '#F59E0B'
    ctx.beginPath()
    for (let p = 0; p < 8; p++) {
      const angle = (p * Math.PI) / 4
      const rad = p % 2 === 0 ? s.r : s.r * 0.35
      if (p === 0) ctx.moveTo(Math.cos(angle) * rad, Math.sin(angle) * rad)
      else ctx.lineTo(Math.cos(angle) * rad, Math.sin(angle) * rad)
    }
    ctx.closePath()
    ctx.fill()
    ctx.restore()
  })

  // Sello principal "SIN SANCIONES"
  ctx.save()
  ctx.translate(cx, cy - 22)
  ctx.scale(pulse, pulse)
  const pillW = 390
  const pillH = 88
  roundRectPath(ctx, -pillW / 2, -pillH / 2, pillW, pillH, 18)
  const pillGrad = ctx.createLinearGradient(-pillW / 2, 0, pillW / 2, 0)
  pillGrad.addColorStop(0, '#059669')
  pillGrad.addColorStop(1, '#10B981')
  ctx.fillStyle = pillGrad
  ctx.fill()

  ctx.fillStyle = '#FFFFFF'
  ctx.font = '900 40px "Inter", system-ui, -apple-system, sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText('SIN SANCIONES', 0, 2)
  ctx.restore()

  // Mensaje inferior y pastillas de las 3 divisiones limpias
  ctx.fillStyle = '#065F46'
  ctx.font = '700 18px "Inter", system-ui, -apple-system, sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText('¡Juego limpio en toda la jornada!', cx, cy + 54)

  const pills = DIVISION_IDS.map(d => `${divisionLabel(d)} ✓`)
  const pillGap = 14
  const singleW = 142
  const totalW = pills.length * singleW + (pills.length - 1) * pillGap
  let px = cx - totalW / 2
  const py = cy + 92
  pills.forEach(label => {
    roundRectPath(ctx, px, py, singleW, 34, 17)
    ctx.fillStyle = '#FFFFFF'
    ctx.fill()
    ctx.lineWidth = 1.5
    ctx.strokeStyle = '#34D399'
    ctx.stroke()

    ctx.fillStyle = '#047857'
    ctx.font = '700 13px "Inter", system-ui, -apple-system, sans-serif'
    ctx.fillText(label, px + singleW / 2, py + 17.5)
    px += singleW + pillGap
  })
  ctx.textAlign = 'left'
}

function drawReferee(
  ctx: CanvasRenderingContext2D,
  spriteA: HTMLImageElement,
  spriteB: HTMLImageElement,
  frameIdx: number
) {
  // Alternar cada 2 frames para un gesto claro y fluido sin parpadeos bruscos
  const useSecond = Math.floor(frameIdx / 2) % 2 === 1
  const sprite = useSecond ? spriteB : spriteA
  const bobY = Math.sin((frameIdx / FRAME_COUNT) * Math.PI * 2) * 3

  const targetH = 470
  const targetW = Math.round((sprite.width / sprite.height) * targetH)
  const dx = -16
  const dy = Math.round(CANVAS_HEIGHT - targetH + 8 + bobY)

  ctx.save()
  ctx.shadowColor = 'rgba(0, 0, 0, 0.45)'
  ctx.shadowBlur = 18
  ctx.shadowOffsetX = 4
  ctx.drawImage(sprite, dx, dy, targetW, targetH)
  ctx.restore()
}

export async function generateSanctionsGif(
  sanctions: SanctionNotificationInput[],
  onProgress?: (progress: number) => void
): Promise<{ blob: Blob; filename: string }> {
  const parsed = sanctions.map(parseSanction)
  const isClean = parsed.length === 0
  const matchdayLabel = parsed.find(p => p.matchday)?.matchday ?? null
  const groups = groupByAllDivisions(parsed)

  const [logo, spriteA, spriteB] = await Promise.all([
    loadImage('/icono_lliga.png'),
    loadImage(isClean ? '/referee/happy-1.png' : '/referee/point-1.png'),
    loadImage(isClean ? '/referee/happy-2.png' : '/referee/point-2.png'),
  ])

  const canvas = document.createElement('canvas')
  canvas.width = CANVAS_WIDTH
  canvas.height = CANVAS_HEIGHT
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('No se pudo inicializar el lienzo 2D para generar el GIF')

  const layout = isClean ? null : selectBestLayout(ctx, groups)

  const renderFrame = (frameIdx: number) => {
    ctx.clearRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT)
    drawBackground(ctx, isClean, frameIdx)
    drawBoardFrame(ctx, logo, isClean, matchdayLabel, parsed.length, frameIdx)

    if (isClean) {
      drawNoSanctionsBody(ctx, frameIdx)
    } else if (layout) {
      ctx.save()
      roundRectPath(ctx, BODY_X - 4, BODY_Y - 2, BODY_W + 8, BODY_H + 4, 8)
      ctx.clip()
      if (layout.preset.columns === 1) {
        drawDivisionColumn(ctx, layout.col1, BODY_X, BODY_Y, BODY_W, layout.preset)
      } else {
        const colGap = 12
        const colW = (BODY_W - colGap) / 2
        drawDivisionColumn(ctx, layout.col1, BODY_X, BODY_Y, colW, layout.preset)
        drawDivisionColumn(ctx, layout.col2, BODY_X + colW + colGap, BODY_Y, colW, layout.preset)
      }
      ctx.restore()
    }

    drawReferee(ctx, spriteA, spriteB, frameIdx)
    return ctx.getImageData(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT).data
  }

  // Renderizar los 8 frames primero y construir una paleta global compartida
  // combinando muestras de la pose A (frame 0) y pose B (frame 2) para evitar parpadeos
  const frames: Uint8ClampedArray[] = []
  for (let f = 0; f < FRAME_COUNT; f++) {
    frames.push(renderFrame(f))
    onProgress?.(Math.round(((f + 1) / (FRAME_COUNT * 2)) * 100))
    // Ceder un tick al navegador para mantener la UI fluida
    await new Promise(r => setTimeout(r, 0))
  }

  const f0 = frames[0]
  const f2 = frames[2]
  const sampleBuffer = new Uint8Array(f0.length)
  for (let i = 0; i < f0.length; i += 8) {
    sampleBuffer[i] = f0[i]
    sampleBuffer[i + 1] = f0[i + 1]
    sampleBuffer[i + 2] = f0[i + 2]
    sampleBuffer[i + 3] = f0[i + 3]
    if (i + 7 < f2.length) {
      sampleBuffer[i + 4] = f2[i + 4]
      sampleBuffer[i + 5] = f2[i + 5]
      sampleBuffer[i + 6] = f2[i + 6]
      sampleBuffer[i + 7] = f2[i + 7]
    }
  }
  const palette = quantize(sampleBuffer, 256, { format: 'rgb565' })

  const gif = GIFEncoder()
  for (let f = 0; f < FRAME_COUNT; f++) {
    const indexed = applyPalette(frames[f], palette, 'rgb565')
    gif.writeFrame(indexed, CANVAS_WIDTH, CANVAS_HEIGHT, {
      palette: f === 0 ? palette : null,
      delay: FRAME_DELAY_MS,
      repeat: 0,
    })
    onProgress?.(50 + Math.round(((f + 1) / FRAME_COUNT) * 50))
    await new Promise(r => setTimeout(r, 0))
  }
  gif.finish()

  const bytes = gif.bytes()
  const arrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  const blob = new Blob([arrayBuffer], { type: 'image/gif' })
  const mdSlug = matchdayLabel ? matchdayLabel.toLowerCase().replace(/\s+/g, '-') : 'actual'
  const filename = isClean ? `sin-sanciones-${mdSlug}.gif` : `sanciones-${mdSlug}.gif`
  return { blob, filename }
}
