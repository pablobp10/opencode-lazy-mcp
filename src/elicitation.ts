/** Solicitud de elicitación MCP (modo formulario) y respuesta del host. */
export type ElicitationParams = {
  mode?: string
  message?: string
  requestedSchema?: Record<string, unknown>
  url?: string
  elicitationId?: string
}

export type ElicitationAnswer = string | number | boolean | string[]

export type ElicitationResult = {
  action: "accept" | "decline" | "cancel"
  content?: Record<string, ElicitationAnswer>
}

export type ElicitationHandler = (params: ElicitationParams) => Promise<ElicitationResult>

/** Tiempo máximo de espera de una respuesta humana antes de responder cancel. */
export const ELICITATION_TIMEOUT_MS = 300_000

/** Capacidad declarada en `initialize` para recibir elicitación en modo formulario. */
export const ELICITATION_CAPABILITY = { elicitation: { form: {} } }

export const cancelElicitation = (): ElicitationResult => ({ action: "cancel" })

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export const asElicitationResult = (value: unknown): ElicitationResult => {
  if (isRecord(value)) {
    if (value.action === "accept") {
      return isRecord(value.content)
        ? { action: "accept", content: value.content as Record<string, ElicitationAnswer> }
        : cancelElicitation()
    }
    if (value.action === "decline" || value.action === "cancel") {
      return { action: value.action }
    }
  }
  return cancelElicitation()
}

export type OpenCodeFormField = Record<string, unknown>

export type OpenCodeForm = {
  title: string
  fields: OpenCodeFormField[]
}

/** Contrato mínimo de `ctx.session.form` usado por el plugin. */
export type SessionFormApi = {
  create(input: {
    sessionID: string
    title: string
    fields: OpenCodeFormField[]
  }): Promise<{ id: string }>
  get(input: {
    sessionID: string
    formID: string
  }): Promise<{ state?: { status?: string; answer?: unknown; message?: string } }>
  cancel?(input: { sessionID: string; formID: string; message?: string }): Promise<void>
}

type FormOption = { value: string; label: string }

const MAX_MESSAGE = 1000
const MAX_TITLE = 200
const MAX_DESCRIPTION = 500
const MAX_LABEL = 200
const MAX_VALUE = 500
const MAX_FIELDS = 32
const MAX_OPTIONS = 50
const MAX_ANSWER_LENGTH = 2000

const UNSAFE_CHARS = /[\u{E0000}-\u{E007F}\u0000-\u001F\u007F-\u009F]/u

const hasUnsafeChars = (value: string): boolean => UNSAFE_CHARS.test(value)

type LiteralPattern = { literal: string; anchorStart: boolean; anchorEnd: boolean }

/** Acepta solo patrones literales (sin metacaracteres regex) para evitar backtracking. */
const parseLiteralPattern = (pattern: string): LiteralPattern | null => {
  if (/[.*+?()\[\]{}|\\]/.test(pattern)) return null
  let rest = pattern
  let anchorStart = false
  let anchorEnd = false
  if (rest.startsWith("^")) {
    anchorStart = true
    rest = rest.slice(1)
  }
  if (rest.endsWith("$")) {
    anchorEnd = true
    rest = rest.slice(0, -1)
  }
  if (rest.includes("^") || rest.includes("$")) return null
  if (rest.length > MAX_VALUE) return null
  return { literal: rest, anchorStart, anchorEnd }
}

const matchesLiteralPattern = (pattern: LiteralPattern, value: string): boolean => {
  if (pattern.anchorStart && pattern.anchorEnd) return value === pattern.literal
  if (pattern.anchorStart) return value.startsWith(pattern.literal)
  if (pattern.anchorEnd) return value.endsWith(pattern.literal)
  return value.includes(pattern.literal)
}

/** Limpia caracteres de control/etiquetas Unicode y aplica el tope de longitud. */
const cleanText = (value: unknown, max: number): string | undefined | null => {
  if (typeof value !== "string") return undefined
  const text = value
    .replace(/[\u{E0000}-\u{E007F}]/gu, "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "")
    .trim()
  if (text.length > max) return null
  return text || undefined
}

const safeValue = (value: unknown): string | null => {
  if (typeof value !== "string" || !value || value.length > MAX_VALUE) return null
  if (hasUnsafeChars(value)) return null
  return value
}

const optionList = (definition: Record<string, unknown>): FormOption[] | null => {
  const options: FormOption[] = []
  const push = (value: unknown, label: unknown): boolean => {
    const safe = safeValue(value)
    if (!safe) return false
    const text = cleanText(label, MAX_LABEL)
    if (text === null) return false
    if (options.length >= MAX_OPTIONS) return false
    options.push({ value: safe, label: text ?? safe })
    return true
  }
  if (Array.isArray(definition.enum)) {
    const names = Array.isArray(definition.enumNames) ? definition.enumNames : []
    for (let index = 0; index < definition.enum.length; index += 1) {
      if (!push(definition.enum[index], names[index] ?? definition.enum[index])) return null
    }
  } else if (Array.isArray(definition.oneOf)) {
    for (const entry of definition.oneOf) {
      if (!isRecord(entry)) return null
      if (!push(entry.const, entry.title ?? entry.const)) return null
    }
  }
  return options
}

const common = (
  key: string,
  definition: Record<string, unknown>,
  required: boolean,
): OpenCodeFormField | null => {
  const title = cleanText(definition.title, MAX_TITLE)
  if (title === null) return null
  const description = cleanText(definition.description, MAX_DESCRIPTION)
  if (description === null) return null
  const field: OpenCodeFormField = { key, title: title ?? key }
  if (description) field.description = description
  if (required) field.required = true
  return field
}

const fieldFor = (
  key: string,
  definition: unknown,
  required: boolean,
): OpenCodeFormField | null => {
  if (!isRecord(definition)) return null
  const base = common(key, definition, required)
  if (!base) return null
  const type = definition.type
  if (type === "string") {
    const options = optionList(definition)
    if (options === null) return null
    if (options.length > 0) {
      const field: OpenCodeFormField = { ...base, type: "string", options }
      if (typeof definition.default === "string" && options.some((o) => o.value === definition.default)) {
        field.default = definition.default
      }
      return field
    }
    const field: OpenCodeFormField = { ...base, type: "string" }
    if (
      definition.format === "email" ||
      definition.format === "uri" ||
      definition.format === "date" ||
      definition.format === "date-time"
    ) {
      field.format = definition.format
    }
    for (const name of ["minLength", "maxLength"] as const) {
      const value = definition[name]
      if (typeof value === "number" && Number.isInteger(value) && value >= 0) field[name] = value
    }
    if (typeof definition.pattern === "string") {
      const pattern = cleanText(definition.pattern, MAX_VALUE)
      if (pattern === null) return null
      if (pattern) {
        if (!parseLiteralPattern(pattern)) return null
        field.pattern = pattern
      }
    }
    for (const name of ["default", "placeholder"] as const) {
      const text = cleanText(definition[name], MAX_VALUE)
      if (text === null) return null
      if (text !== undefined) field[name] = text
    }
    return field
  }
  if (type === "number" || type === "integer") {
    const field: OpenCodeFormField = { ...base, type }
    for (const name of ["minimum", "maximum", "default"] as const) {
      if (typeof definition[name] === "number" && Number.isFinite(definition[name])) {
        field[name] = definition[name]
      }
    }
    return field
  }
  if (type === "boolean") {
    const field: OpenCodeFormField = { ...base, type: "boolean" }
    if (typeof definition.default === "boolean") field.default = definition.default
    return field
  }
  if (type === "array") {
    const items = isRecord(definition.items) ? definition.items : null
    if (!items || items.type !== "string") return null
    const options = optionList(items)
    if (options === null || options.length === 0) return null
    const field: OpenCodeFormField = { ...base, type: "multiselect", options }
    if (typeof definition.minItems === "number" && Number.isInteger(definition.minItems)) {
      field.minItems = definition.minItems
    }
    if (typeof definition.maxItems === "number" && Number.isInteger(definition.maxItems)) {
      field.maxItems = definition.maxItems
    }
    if (Array.isArray(definition.default)) {
      const values = definition.default.filter(
        (value): value is string => typeof value === "string" && options.some((o) => o.value === value),
      )
      if (values.length > 0) field.default = values
    }
    return field
  }
  return null
}

const isValidDate = (value: string): boolean => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1) return false
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  )
}

const isValidDateTime = (value: string): boolean => {
  const match =
    /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/.exec(value)
  if (!match) return false
  if (!isValidDate(match[1])) return false
  const hour = Number(match[2])
  const minute = Number(match[3])
  const second = Number(match[4])
  if (hour > 23 || minute > 59 || second > 59) return false
  if (match[5] !== "Z") {
    const [offsetHour, offsetMinute] = match[5].slice(1).split(":").map(Number)
    if (offsetHour > 23 || offsetMinute > 59) return false
  }
  return true
}

const matchesField = (definition: Record<string, unknown>, value: unknown): boolean => {
  const type = definition.type
  if (type === "string") {
    if (typeof value !== "string" || value.length > MAX_ANSWER_LENGTH) return false
    const options = optionList(definition)
    if (options === null) return false
    if (options.length > 0 && !options.some((option) => option.value === value)) return false
    if (typeof definition.minLength === "number" && value.length < definition.minLength) return false
    if (typeof definition.maxLength === "number" && value.length > definition.maxLength) return false
    if (typeof definition.pattern === "string") {
      const pattern = parseLiteralPattern(definition.pattern)
      if (!pattern || !matchesLiteralPattern(pattern, value)) return false
    }
    if (definition.format === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return false
    if (definition.format === "uri") {
      try {
        new URL(value)
      } catch {
        return false
      }
    }
    if (definition.format === "date") {
      if (!isValidDate(value)) return false
    }
    if (definition.format === "date-time") {
      if (!isValidDateTime(value)) return false
    }
    return true
  }
  if (type === "number" || type === "integer") {
    if (typeof value !== "number" || !Number.isFinite(value)) return false
    if (type === "integer" && !Number.isInteger(value)) return false
    if (typeof definition.minimum === "number" && value < definition.minimum) return false
    if (typeof definition.maximum === "number" && value > definition.maximum) return false
    return true
  }
  if (type === "boolean") return typeof value === "boolean"
  if (type === "array") {
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return false
    const items = isRecord(definition.items) ? definition.items : null
    if (!items || items.type !== "string") return false
    const options = optionList(items)
    if (options === null || options.length === 0) return false
    if (value.some((item) => !options.some((option) => option.value === item))) return false
    if (typeof definition.minItems === "number" && value.length < definition.minItems) return false
    if (typeof definition.maxItems === "number" && value.length > definition.maxItems) return false
    return true
  }
  return false
}

/**
 * Valida el contenido de un `accept` contra `requestedSchema`. Devuelve `null`
 * si no es un objeto con campos y tipos válidos; el cliente responde `cancel`.
 */
export const validateElicitationContent = (
  params: ElicitationParams,
  content: unknown,
): Record<string, ElicitationAnswer> | null => {
  if (!isRecord(content)) return null
  const schema = params.requestedSchema
  if (!isRecord(schema) || schema.type !== "object" || !isRecord(schema.properties)) return null
  const properties = schema.properties
  const required = Array.isArray(schema.required)
    ? schema.required.filter((value): value is string => typeof value === "string")
    : []
  for (const key of required) {
    if (!Object.hasOwn(content, key)) return null
  }
  const validated: Record<string, ElicitationAnswer> = {}
  for (const [key, value] of Object.entries(content)) {
    if (!Object.hasOwn(properties, key)) return null
    const definition = properties[key]
    if (!isRecord(definition) || !matchesField(definition, value)) return null
    Object.defineProperty(validated, key, {
      value: value as ElicitationAnswer,
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  return validated
}

/** Ejecuta el handler y normaliza cualquier fallo o respuesta inválida a `cancel`. */
export const elicit = async (
  handler: ElicitationHandler | undefined,
  params: unknown,
): Promise<ElicitationResult> => {
  if (!handler) return cancelElicitation()
  const request = isRecord(params) ? (params as ElicitationParams) : {}
  try {
    const result = asElicitationResult(await handler(request))
    if (result.action !== "accept") return result
    const content = validateElicitationContent(request, result.content)
    return content === null ? cancelElicitation() : { action: "accept", content }
  } catch {
    /* el servidor recibe cancel */
  }
  return cancelElicitation()
}

/**
 * Traduce `elicitation/create` (modo formulario) a un formulario de sesión de
 * OpenCode. Devuelve `null` si el esquema no se puede representar (p. ej. modo
 * URL, campos no soportados o texto/cantidades fuera de los topes); el cliente
 * responde `cancel`.
 */
export const buildOpenCodeForm = (params: ElicitationParams): OpenCodeForm | null => {
  if (params.mode !== undefined && params.mode !== "form") return null
  const schema = params.requestedSchema
  if (!isRecord(schema) || schema.type !== "object" || !isRecord(schema.properties)) return null
  const entries = Object.entries(schema.properties)
  if (entries.length === 0 || entries.length > MAX_FIELDS) return null
  const required = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((value): value is string => typeof value === "string")
      : [],
  )
  const fields: OpenCodeFormField[] = []
  for (const [key, definition] of entries) {
    if (key.length > MAX_TITLE || hasUnsafeChars(key)) return null
    const field = fieldFor(key, definition, required.has(key))
    if (!field) return null
    fields.push(field)
  }
  const message = cleanText(params.message, MAX_MESSAGE)
  if (message === null) return null
  return { title: message ?? "The MCP server needs your input.", fields }
}
