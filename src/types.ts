// Credentials are resolved by the host adapter and consumed only by the direct endpoint.
export type OpenAIAuth = { type: "oauth"; access: string; accountId?: string }
export type LoadOpenAIAuth = () => Promise<OpenAIAuth | undefined>
export type ImageGenerationDetails = {
  requestedComplexity?: string
  requestedFormat?: string
  requestedBackground?: string
  requestedFrames?: number
  requestedDurationMs?: number
  editContextReady?: boolean
  editContextSent?: boolean
  hasEditState?: boolean
  receiptId?: string
  requestId?: string
  generationId?: string
  reportedSize?: string
  reportedFormat?: string
  reportedBackground?: string
  metadataConflict?: boolean
  metadataFields?: string[]
  requestedSize?: string
  requestedQuality?: string
  quality?: string
  outputTokens?: number
  requestedModel?: string
  reportedModel?: string
}

export type HostAccess = {
  tools?: () => Promise<{ registered: string[]; possibleDuplicate: string[] }>
  experimentalSvg?: boolean
  managed?: boolean
  priority?: "interactive" | "normal" | "background"
  onProgress?: (text: string) => void
  beforeSubmit?: () => void
  afterResponse?: () => void
  vision?: boolean
  verifyInput?: (file: string, bytes: Buffer) => void
  external?: (directory: string) => Promise<void>
}

export type Attachment = { name: string; base64: string }

export type Asset = {
  path: string
  width: number
  height: number
  bytes: number
  versioned: boolean
  alpha: boolean
  transparent: boolean
  diagnostics?: {
    blank: boolean
    clippedEdges: string[]
    fringe: boolean
    transparentRatio: number
    fingerprint: string
    meanRgb: number[]
  }
  format: string
}

export type Attempt = Asset & ImageGenerationDetails & { issues: string[] }

export type ImagegenResult = {
  nativeSatisfied?: boolean
  savedPath: string
  versioned: boolean
  message: string
  attempts: Attempt[]
  exported?: Asset
  previews: Attachment[]
}
