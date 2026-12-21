// Credentials are resolved by the host adapter and consumed only by the direct endpoint.
export type OpenAIAuth = { type: "oauth"; access: string; accountId?: string }
export type LoadOpenAIAuth = () => Promise<OpenAIAuth | undefined>
export type ImageGenerationDetails = { quality?: string; outputTokens?: number }

export type HostAccess = {
  vision?: boolean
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
  format: string
}

export type Attempt = Asset & ImageGenerationDetails & { issues: string[] }

export type ImagegenResult = {
  savedPath: string
  versioned: boolean
  message: string
  attempts: Attempt[]
  previews: Attachment[]
}
