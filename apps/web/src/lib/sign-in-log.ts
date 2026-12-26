export const SIGN_IN_LOG_PATH = '/dashboard/admin/users/sign-in-log'

/** The sign-in log, narrowed to one user by name */
export function signInLogHref(userName: string): string {
  return `${SIGN_IN_LOG_PATH}?${new URLSearchParams({ user: userName })}`
}
