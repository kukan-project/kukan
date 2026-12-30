import type { UrlSafetyProblem } from '../url'

/**
 * The messages the shared schemas attach to their own refinements.
 *
 * English, because the API returns them as they are. The web runs the same
 * schemas in the browser and translates by looking a message up here.
 */
export const VALIDATION_MESSAGES = {
  nameFormat:
    'Name must contain only lowercase letters, numbers, hyphens, underscores, and periods',
  nameDots: 'Name cannot be ".."',
  invalidUrl: 'Invalid URL',
  httpOnly: 'Only http and https URLs are allowed',
  privateAddress: 'URL points to a private or reserved address',
  urlCredentials: 'URL must not include a user name or password',
  printableAscii: 'Must contain only printable ASCII characters',
  keyColumnEmpty: 'A key column name cannot be empty',
  keyColumnRepeated: 'Key columns must not repeat',
  settledTypeUnknown: 'Not a type a column can be settled on',
  reservedKey: 'This key is reserved',
  tooLong: 'Too long',
  extrasTooLarge: 'The custom fields are too large in total',
  tagName: 'A tag name cannot be empty, "." or ".."',
  tagComma: 'A tag name cannot contain a comma ("," or "、")',
  tagTooLong: 'A tag name is too long',
  tooManyTags: 'Too many tags',
} as const

/** What to say of a URL `checkUrlSafety` refused: its own wording is for logs */
export function urlProblemMessage({ reason }: UrlSafetyProblem): string {
  if (reason === 'invalid') return VALIDATION_MESSAGES.invalidUrl
  if (reason === 'protocol') return VALIDATION_MESSAGES.httpOnly
  return VALIDATION_MESSAGES.privateAddress
}

const KEY_BY_MESSAGE = new Map(
  Object.entries(VALIDATION_MESSAGES).map(([key, message]) => [
    message as string,
    key as keyof typeof VALIDATION_MESSAGES,
  ])
)

/** The key a message was attached under, when it is one of {@link VALIDATION_MESSAGES}. */
export function validationMessageKey(
  message: string
): keyof typeof VALIDATION_MESSAGES | undefined {
  return KEY_BY_MESSAGE.get(message)
}
