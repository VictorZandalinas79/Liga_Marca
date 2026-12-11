declare module 'gifenc' {
  export type PaletteColor = [number, number, number] | [number, number, number, number]
  export type ColorFormat = 'rgb565' | 'rgb444' | 'rgba4444'

  export interface QuantizeOptions {
    format?: ColorFormat
    oneBitAlpha?: boolean | number
    clearAlpha?: boolean
    clearAlphaThreshold?: number
    clearAlphaColor?: number
  }

  export interface WriteFrameOptions {
    transparent?: boolean
    transparentIndex?: number
    delay?: number
    palette?: PaletteColor[] | null
    repeat?: number
    colorDepth?: number
    dispose?: number
    first?: boolean
  }

  export interface GIFEncoderInstance {
    reset: () => void
    finish: () => void
    bytes: () => Uint8Array
    bytesView: () => Uint8Array
    readonly buffer: ArrayBuffer
    writeFrame: (index: Uint8Array, width: number, height: number, opts?: WriteFrameOptions) => void
  }

  export function GIFEncoder(opt?: { initialCapacity?: number; auto?: boolean }): GIFEncoderInstance
  export function quantize(rgba: Uint8Array | Uint8ClampedArray, maxColors: number, options?: QuantizeOptions): PaletteColor[]
  export function applyPalette(rgba: Uint8Array | Uint8ClampedArray, palette: PaletteColor[], format?: ColorFormat): Uint8Array
}
