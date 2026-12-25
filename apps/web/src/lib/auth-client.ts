import { createAuthClient } from 'better-auth/react'
import { ssoClient } from '@better-auth/sso/client'

const authClient = createAuthClient({ plugins: [ssoClient()] })

export const { signIn, signUp, signOut, changePassword } = authClient
