/**
 * The length bounds of the password policy (`password-strength.ts`).
 *
 * Apart from the policy because every page that words an API error reads them,
 * and the policy's schemas would bring Zod into each.
 */

/** Hard floor, in code points. Anything shorter is rejected whatever it scores. */
export const PASSWORD_MIN_LENGTH = 15
/**
 * Ceiling, passed to Better Auth as `maxPasswordLength` so the two agree, and
 * refused here too — a password the meter passed and the endpoint then rejected
 * on length would surface as an unexplained failure. Counted in UTF-16 units
 * rather than code points, because that is what Better Auth counts and the
 * looser of the two readings would let through what it then refuses.
 * Scoring stops well before it — see `SCORED_LENGTH` in `password-strength.ts`.
 */
export const PASSWORD_MAX_LENGTH = 128
