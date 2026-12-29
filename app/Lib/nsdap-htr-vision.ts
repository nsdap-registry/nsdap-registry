import type { GroundTruthPair } from './nsdap-htr-eval'
import process from 'node:process'

export type VisionProvider = 'gemini' | 'anthropic' | 'openai'

export interface VisionReading {
  text: string
  confidence: number
  script: 'handwritten' | 'typewritten' | 'mixed' | 'unknown'
  illegible: boolean
  badCrop: boolean
  provider: VisionProvider
  model: string
}

function validConfidence(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 100
}

/** A fallback is useful for review. Only agreement above both floors can promote an ensemble. */
export function resolveVisionReading(
  vision: Pick<VisionReading, 'text' | 'confidence' | 'badCrop' | 'illegible'> | null,
  local: { text: string, confidence: number } | null,
  ensemble: boolean,
  floor: number | null,
): { text: string, promote: boolean } {
  const visible = vision && !vision.badCrop && !vision.illegible ? vision.text.trim() : ''
  const fallback = ensemble ? local?.text.trim() ?? '' : ''
  const promote = Boolean(visible && vision && validConfidence(floor)
    && validConfidence(vision.confidence) && vision.confidence >= floor
    && (!ensemble || (local && fallback === visible && validConfidence(local.confidence) && local.confidence >= floor)))
  return { text: visible || fallback, promote }
}

export interface VisionReadOptions {
  provider?: VisionProvider
  model?: string
  field: string
  exemplars?: GroundTruthPair[]
  fetchImpl?: typeof fetch
  apiKey?: string
}

const SYSTEM_INSTRUCTIONS = [
  'You are an expert German historical paleographer transcribing cropped fields from 1920-1945 NSDAP Zentralkartei and Ortsgruppenkartei microfilm index cards (NARA RG 242).',
  'Cards contain either German Kurrent/Sütterlin cursive handwriting or faded German typewriter print on dotted form lines.',
  'Rules:',
  '1. Transcribe EXACTLY what is written on the card: preserve German umlauts (ä, ö, ü, Ä, Ö, Ü), ß, nobiliary particles ("v.", "von"), and surname-first order when written that way.',
  '2. Do NOT modernize, expand abbreviations, or invent characters you cannot see.',
  '3. Ignore stray printed form labels from neighboring lines (e.g. "Geboren:", "Beruf:") and heavy black microfilm border lines.',
  '4. If the writing is genuinely unreadable, set illegible: true and text: "".',
  '5. If the crop missed or severely clipped the handwritten value, set bad_crop: true.',
  '6. Reply ONLY with compact JSON: {"text":"...","confidence":0-100,"script":"handwritten|typewritten|mixed|unknown","illegible":false,"bad_crop":false}',
].join('\n')

export function detectVisionProvider(preferred?: string): { provider: VisionProvider, apiKey: string } | null {
  const candidates: Array<{ provider: VisionProvider, key: string | undefined }> = [
    { provider: 'gemini', key: process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY },
    { provider: 'anthropic', key: process.env.ANTHROPIC_API_KEY },
    { provider: 'openai', key: process.env.OPENAI_API_KEY },
  ]

  if (preferred === 'gemini' || preferred === 'anthropic' || preferred === 'openai') {
    const match = candidates.find(c => c.provider === preferred)
    return match?.key ? { provider: match.provider, apiKey: match.key } : null
  }

  const first = candidates.find(c => Boolean(c.key))
  return first?.key ? { provider: first.provider, apiKey: first.key } : null
}

export function defaultVisionModel(provider: VisionProvider): string {
  if (provider === 'gemini') return 'gemini-2.5-flash'
  if (provider === 'anthropic') return 'claude-sonnet-4-20250514'
  return 'gpt-4o'
}

export function parseVisionJson(raw: string, provider: VisionProvider, model: string): VisionReading | null {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start === -1 || end <= start)
    return null

  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>
    const { text, illegible, bad_crop: badCrop, confidence } = parsed
    // Never manufacture a line by coercing JSON, merging rows or
    // truncating text. Compare the original score to the promotion floor.
    if (typeof text !== 'string' || typeof illegible !== 'boolean' || typeof badCrop !== 'boolean'
      || !validConfidence(confidence) || text.length > 500 || /[\r\n]/.test(text))
      return null
    const rawScript = String(parsed.script ?? 'unknown')
    const script = (rawScript === 'handwritten' || rawScript === 'typewritten' || rawScript === 'mixed')
      ? rawScript
      : 'unknown'

    return {
      text: illegible || badCrop ? '' : text.trim(),
      confidence: illegible || badCrop ? 0 : confidence,
      script,
      illegible,
      badCrop,
      provider,
      model,
    }
  }
  catch {
    return null
  }
}

async function readImageBase64(path: string): Promise<string> {
  const bytes = await Bun.file(path).arrayBuffer()
  return Buffer.from(bytes).toString('base64')
}

async function callGemini(
  apiKey: string,
  model: string,
  targetBase64: string,
  field: string,
  exemplarData: Array<{ base64: string, field: string, transcription: string }>,
  fetchImpl: typeof fetch,
): Promise<string> {
  const parts: Array<Record<string, unknown>> = [{ text: SYSTEM_INSTRUCTIONS }]

  for (const ex of exemplarData) {
    parts.push({ text: `Example (${ex.field} field):` })
    parts.push({ inline_data: { mime_type: 'image/png', data: ex.base64 } })
    parts.push({ text: JSON.stringify({ text: ex.transcription, confidence: 100, script: 'handwritten', illegible: false, bad_crop: false }) })
  }

  parts.push({ text: `Now transcribe this ${field} crop. Respond with JSON only:` })
  parts.push({ inline_data: { mime_type: 'image/png', data: targetBase64 } })

  const res = await fetchImpl(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts }],
        generationConfig: { temperature: 0, responseMimeType: 'application/json' },
      }),
      signal: AbortSignal.timeout(30_000),
    },
  )

  if (!res.ok)
    throw new Error(`Gemini API responded ${res.status}`)

  const data = await res.json() as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> }
  return data.candidates?.[0]?.content?.parts?.map(p => p.text ?? '').join('') ?? ''
}

async function callAnthropic(
  apiKey: string,
  model: string,
  targetBase64: string,
  field: string,
  exemplarData: Array<{ base64: string, field: string, transcription: string }>,
  fetchImpl: typeof fetch,
): Promise<string> {
  const content: Array<Record<string, unknown>> = []

  for (const ex of exemplarData) {
    content.push({ type: 'text', text: `Example (${ex.field} field):` })
    content.push({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: ex.base64 } })
    content.push({ type: 'text', text: JSON.stringify({ text: ex.transcription, confidence: 100, script: 'handwritten', illegible: false, bad_crop: false }) })
  }

  content.push({ type: 'text', text: `Now transcribe this ${field} crop. Respond with JSON only:` })
  content.push({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: targetBase64 } })

  const res = await fetchImpl('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model,
      max_tokens: 256,
      temperature: 0,
      system: SYSTEM_INSTRUCTIONS,
      messages: [{ role: 'user', content }],
    }),
    signal: AbortSignal.timeout(30_000),
  })

  if (!res.ok)
    throw new Error(`Anthropic API responded ${res.status}`)

  const data = await res.json() as { content?: Array<{ text?: string }> }
  return data.content?.map(c => c.text ?? '').join('') ?? ''
}

async function callOpenAI(
  apiKey: string,
  model: string,
  targetBase64: string,
  field: string,
  exemplarData: Array<{ base64: string, field: string, transcription: string }>,
  fetchImpl: typeof fetch,
): Promise<string> {
  const content: Array<Record<string, unknown>> = []

  for (const ex of exemplarData) {
    content.push({ type: 'text', text: `Example (${ex.field} field):` })
    content.push({ type: 'image_url', image_url: { url: `data:image/png;base64,${ex.base64}`, detail: 'high' } })
    content.push({ type: 'text', text: JSON.stringify({ text: ex.transcription, confidence: 100, script: 'handwritten', illegible: false, bad_crop: false }) })
  }

  content.push({ type: 'text', text: `Now transcribe this ${field} crop. Respond with JSON only:` })
  content.push({ type: 'image_url', image_url: { url: `data:image/png;base64,${targetBase64}`, detail: 'high' } })

  const res = await fetchImpl('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0,
      max_tokens: 256,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: SYSTEM_INSTRUCTIONS },
        { role: 'user', content },
      ],
    }),
    signal: AbortSignal.timeout(30_000),
  })

  if (!res.ok)
    throw new Error(`OpenAI API responded ${res.status}`)

  const data = await res.json() as { choices?: Array<{ message?: { content?: string } }> }
  return data.choices?.[0]?.message?.content ?? ''
}

/**
 * Read one cropped field image using a multimodal vision model calibrated with
 * few-shot exemplars from the family's confirmed ground-truth readings.
 */
export async function readCropWithVision(
  imagePath: string,
  options: VisionReadOptions,
): Promise<VisionReading | null> {
  const detected = options.apiKey && options.provider
    ? { provider: options.provider, apiKey: options.apiKey }
    : detectVisionProvider(options.provider)

  if (!detected)
    return null

  const model = options.model || defaultVisionModel(detected.provider)
  const fetchImpl = options.fetchImpl ?? fetch
  const targetBase64 = await readImageBase64(imagePath)

  const exemplarData: Array<{ base64: string, field: string, transcription: string }> = []
  for (const ex of options.exemplars ?? []) {
    try {
      if (await Bun.file(ex.cropPath).exists())
        exemplarData.push({ base64: await readImageBase64(ex.cropPath), field: ex.field, transcription: ex.transcription })
    }
    catch {
      continue
    }
  }

  const raw = detected.provider === 'gemini'
    ? await callGemini(detected.apiKey, model, targetBase64, options.field, exemplarData, fetchImpl)
    : detected.provider === 'anthropic'
      ? await callAnthropic(detected.apiKey, model, targetBase64, options.field, exemplarData, fetchImpl)
      : await callOpenAI(detected.apiKey, model, targetBase64, options.field, exemplarData, fetchImpl)

  return parseVisionJson(raw, detected.provider, model)
}
