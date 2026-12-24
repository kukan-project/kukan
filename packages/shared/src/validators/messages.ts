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
