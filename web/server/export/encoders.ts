import type {
  ExportEncoder,
  ExportEncoderChoice,
  ExportVideoCodec,
  FramePlan,
} from '../../src/export/contracts'

export type VideoFilterPlan = Pick<
  FramePlan,
  'viewportWidth' | 'viewportHeight' | 'deviceScaleFactor' | 'outputWidth' | 'outputHeight'
>

export interface EncoderSpec {
  readonly id: ExportEncoder
  readonly codec: ExportVideoCodec
  readonly hardware: boolean
  readonly platforms: readonly NodeJS.Platform[]
  readonly mp4Tag?: 'hvc1'
  readonly defaultWorkerCap?: number
  buildDeviceArgs(): string[]
  buildVideoFilter(plan?: VideoFilterPlan): string
  buildCodecArgs(plan: Pick<FramePlan, 'outputWidth' | 'fps'>): string[]
}

function targetBitrate(plan: Pick<FramePlan, 'outputWidth' | 'fps'>, codec: ExportVideoCodec): string {
  const is4k = plan.outputWidth >= 3840
  if (codec === 'hevc') {
    if (is4k) return plan.fps >= 60 ? '36M' : '24M'
    return plan.fps >= 60 ? '12M' : '8M'
  }
  if (is4k) return plan.fps >= 60 ? '55M' : '35M'
  return plan.fps >= 60 ? '18M' : '12M'
}

function buildBt709Filter(
  pixelFormat: 'yuv420p' | 'nv12',
  plan?: VideoFilterPlan,
  extraTail?: string
): string {
  const needsDownscale =
    plan !== undefined &&
    (plan.viewportWidth * plan.deviceScaleFactor !== plan.outputWidth ||
      plan.viewportHeight * plan.deviceScaleFactor !== plan.outputHeight)
  const scalePrefix = needsDownscale ? `scale=${plan.outputWidth}:${plan.outputHeight}:` : 'scale='
  const tail = extraTail ? `,${extraTail}` : ''
  return `${scalePrefix}flags=lanczos+accurate_rnd+full_chroma_int:out_color_matrix=bt709:out_range=tv,format=${pixelFormat}${tail}`
}

const ENCODER_REGISTRY: Record<ExportEncoder, EncoderSpec> = {
  libx264: {
    id: 'libx264',
    codec: 'h264',
    hardware: false,
    platforms: ['darwin', 'linux', 'win32'],
    buildDeviceArgs: () => [],
    buildVideoFilter: (plan) => buildBt709Filter('yuv420p', plan),
    buildCodecArgs: () => [
      '-c:v',
      'libx264',
      '-preset',
      'medium',
      '-crf',
      '14',
      '-x264-params',
      'open-gop=0:scenecut=0',
      '-profile:v',
      'high',
      '-bf',
      '0',
      '-pix_fmt',
      'yuv420p',
    ],
  },

  h264_videotoolbox: {
    id: 'h264_videotoolbox',
    codec: 'h264',
    hardware: true,
    platforms: ['darwin'],
    buildDeviceArgs: () => [],
    buildVideoFilter: (plan) => buildBt709Filter('yuv420p', plan),
    buildCodecArgs: (plan) => [
      '-c:v',
      'h264_videotoolbox',
      '-b:v',
      targetBitrate(plan, 'h264'),
      '-allow_sw',
      '1',
      '-profile:v',
      'high',
      '-bf',
      '0',
      '-pix_fmt',
      'yuv420p',
    ],
  },

  h264_nvenc: {
    id: 'h264_nvenc',
    codec: 'h264',
    hardware: true,
    platforms: ['linux', 'win32'],
    defaultWorkerCap: 1,
    buildDeviceArgs: () => [],
    buildVideoFilter: (plan) => buildBt709Filter('yuv420p', plan),
    buildCodecArgs: () => [
      '-c:v',
      'h264_nvenc',
      '-preset',
      'p4',
      '-rc',
      'vbr',
      '-cq',
      '18',
      '-b:v',
      '0',
      '-profile:v',
      'high',
      '-bf',
      '0',
      '-forced-idr',
      '1',
      '-pix_fmt',
      'yuv420p',
    ],
  },

  h264_qsv: {
    id: 'h264_qsv',
    codec: 'h264',
    hardware: true,
    platforms: ['linux', 'win32'],
    defaultWorkerCap: 1,
    buildDeviceArgs: () => [],
    buildVideoFilter: (plan) => buildBt709Filter('nv12', plan),
    buildCodecArgs: (plan) => [
      '-c:v',
      'h264_qsv',
      '-preset',
      'medium',
      '-b:v',
      targetBitrate(plan, 'h264'),
      '-profile:v',
      'high',
      '-bf',
      '0',
      '-pix_fmt',
      'nv12',
    ],
  },

  h264_vaapi: {
    id: 'h264_vaapi',
    codec: 'h264',
    hardware: true,
    platforms: ['linux'],
    defaultWorkerCap: 1,
    buildDeviceArgs: () => [
      '-vaapi_device',
      process.env.FERMATA_VAAPI_DEVICE?.trim() || '/dev/dri/renderD128',
    ],
    buildVideoFilter: (plan) => buildBt709Filter('nv12', plan, 'hwupload'),
    buildCodecArgs: (plan) => [
      '-c:v',
      'h264_vaapi',
      '-b:v',
      targetBitrate(plan, 'h264'),
      '-profile:v',
      'high',
      '-bf',
      '0',
    ],
  },

  libx265: {
    id: 'libx265',
    codec: 'hevc',
    hardware: false,
    platforms: ['darwin', 'linux', 'win32'],
    mp4Tag: 'hvc1',
    defaultWorkerCap: 2,
    buildDeviceArgs: () => [],
    buildVideoFilter: (plan) => buildBt709Filter('yuv420p', plan),
    buildCodecArgs: (plan) => [
      '-c:v',
      'libx265',
      '-preset',
      'fast',
      '-crf',
      '18',
      '-x265-params',
      `log-level=error:open-gop=0:scenecut=0:bframes=0:keyint=${plan.fps * 2}`,
      '-profile:v',
      'main',
      '-tag:v',
      'hvc1',
      '-pix_fmt',
      'yuv420p',
    ],
  },

  hevc_videotoolbox: {
    id: 'hevc_videotoolbox',
    codec: 'hevc',
    hardware: true,
    platforms: ['darwin'],
    mp4Tag: 'hvc1',
    buildDeviceArgs: () => [],
    buildVideoFilter: (plan) => buildBt709Filter('yuv420p', plan),
    buildCodecArgs: (plan) => [
      '-c:v',
      'hevc_videotoolbox',
      '-b:v',
      targetBitrate(plan, 'hevc'),
      '-allow_sw',
      '1',
      '-profile:v',
      'main',
      '-bf',
      '0',
      '-tag:v',
      'hvc1',
      '-pix_fmt',
      'yuv420p',
    ],
  },

  hevc_nvenc: {
    id: 'hevc_nvenc',
    codec: 'hevc',
    hardware: true,
    platforms: ['linux', 'win32'],
    mp4Tag: 'hvc1',
    defaultWorkerCap: 1,
    buildDeviceArgs: () => [],
    buildVideoFilter: (plan) => buildBt709Filter('yuv420p', plan),
    buildCodecArgs: () => [
      '-c:v',
      'hevc_nvenc',
      '-preset',
      'p4',
      '-rc',
      'vbr',
      '-cq',
      '20',
      '-b:v',
      '0',
      '-profile:v',
      'main',
      '-bf',
      '0',
      '-forced-idr',
      '1',
      '-tag:v',
      'hvc1',
      '-pix_fmt',
      'yuv420p',
    ],
  },
}

const ORDERED_IDS: readonly ExportEncoder[] = [
  'libx264',
  'h264_videotoolbox',
  'h264_nvenc',
  'h264_qsv',
  'h264_vaapi',
  'libx265',
  'hevc_videotoolbox',
  'hevc_nvenc',
]

export function getEncoderSpec(encoder: ExportEncoder): EncoderSpec {
  return ENCODER_REGISTRY[encoder]
}

export function listCandidateEncodersForPlatform(
  ffmpegEncodersOutput: string,
  platform: NodeJS.Platform = process.platform
): ExportEncoder[] {
  const out: ExportEncoder[] = []
  for (const id of ORDERED_IDS) {
    const spec = ENCODER_REGISTRY[id]
    if (!spec.platforms.includes(platform)) continue
    if (new RegExp(`\\b${id}\\b`).test(ffmpegEncodersOutput)) {
      out.push(id)
    }
  }
  return out
}

/**
 * Resolve `encoder: 'auto' | ExportEncoder` into a single concrete encoder before chunk 0 starts.
 * `auto` prefers the host's verified hardware H.264 encoder for speed, falling back to `libx264`.
 */
export function resolveConcreteEncoder(
  choice: ExportEncoderChoice,
  availableEncoders: readonly ExportEncoder[]
): ExportEncoder {
  if (choice !== 'auto') {
    if (!availableEncoders.includes(choice)) {
      throw new Error(
        `Requested encoder "${choice}" is not available on this host (available: ${availableEncoders.join(', ')}).`
      )
    }
    return choice
  }
  const preferredOrder: ExportEncoder[] = [
    'h264_videotoolbox',
    'h264_nvenc',
    'h264_qsv',
    'h264_vaapi',
    'libx264',
  ]
  for (const cand of preferredOrder) {
    if (availableEncoders.includes(cand)) return cand
  }
  if (availableEncoders[0]) return availableEncoders[0]
  throw new Error('No supported video encoder is available on this host.')
}
