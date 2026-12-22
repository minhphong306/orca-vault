/** Errors whose `code` Orca forwards to the panel as-is. */
export type CodedError = Error & { code: string }

export function invalid(message: string): CodedError {
  return Object.assign(new Error(message), { code: 'invalid_params' })
}

export function conflict(message: string): CodedError {
  return Object.assign(new Error(message), { code: 'conflict' })
}

export function unavailable(message: string): CodedError {
  return Object.assign(new Error(message), { code: 'unavailable' })
}

/** An environment-variable name: what the agent process will see. */
export const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/

/** The longest stored value accepted (64 KiB): plenty for a PEM key, small for the keyring. */
export const MAX_VALUE_LENGTH = 64 * 1024
export const MAX_NOTE_LENGTH = 500

const ENV_REF_FORMS = [
  /^\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/,
  /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/,
  /^env:([A-Za-z_][A-Za-z0-9_]*)$/
]

/** The variable name an env reference points at, or null when `ref` is not one. */
export function parseEnvRef(ref: string): string | null {
  const trimmed = ref.trim()
  for (const form of ENV_REF_FORMS) {
    const match = form.exec(trimmed)
    if (match) return match[1]
  }
  return null
}

/** Canonical form stored for every accepted spelling. */
export function canonicalEnvRef(name: string): string {
  return `\${env:${name}}`
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
