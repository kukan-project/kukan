'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'
import { useTranslations } from 'next-intl'
import {
  Alert,
  AlertDescription,
  Button,
  Field,
  FieldControl,
  FieldLabel,
  Input,
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
  CardFooter,
} from '@kukan/ui'
import { signIn } from '@/lib/auth-client'
import { PasswordField } from '@/components/auth/password-field'
import { useSiteSettings } from '@/hooks/use-site-settings'

const signInSchema = z.object({
  email: z.email(),
  // Presence only. What length the account's password has to be was decided
  // when it was set; guessing it here would refuse a sign-in the server accepts
  password: z.string().min(1),
})

type SignInValues = z.infer<typeof signInSchema>

/** Error codes the SSO callback redirects with that the person can act on */
const SSO_ERRORS: Record<string, 'ssoAccountNotLinked' | 'ssoBootstrapPending' | 'ssoInactive'> = {
  SSO_LINK_REQUIRED: 'ssoAccountNotLinked',
  SSO_BOOTSTRAP_PENDING: 'ssoBootstrapPending',
  USER_INACTIVE: 'ssoInactive',
}

export default function SignInPage() {
  const t = useTranslations('auth')
  const [error, setError] = useState<string | null>(null)
  const { registrationEnabled, ssoSignIn, passwordSignIn } = useSiteSettings()
  const [ssoPending, setSsoPending] = useState(false)
  // Sysadmins only: the form stays behind a link for whoever runs the site
  const [showPassword, setShowPassword] = useState(false)
  const passwordForm = passwordSignIn === 'everyone' || showPassword

  // The SSO callback comes back here with ?error=<code> when it refuses
  useEffect(() => {
    const code = new URLSearchParams(window.location.search).get('error')
    if (code) setError(t(SSO_ERRORS[code] ?? 'ssoFailed'))
  }, [t])

  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<SignInValues>({
    resolver: zodResolver(signInSchema),
  })

  const onSubmit = async (values: SignInValues) => {
    setError(null)
    const result = await signIn.email({
      email: values.email,
      password: values.password,
    })
    if (result.error) {
      setError(t('invalidCredentials'))
      return
    }
    window.location.href = '/dashboard'
  }

  const onSso = async (providerId: string) => {
    setError(null)
    setSsoPending(true)
    // Absolute: Better Auth redirects to these from its own origin after the IdP
    const origin = window.location.origin
    const result = await signIn.sso({
      providerId,
      callbackURL: `${origin}/dashboard`,
      errorCallbackURL: `${origin}/auth/sign-in`,
    })
    // On success the client follows the IdP redirect and this page unloads
    if (result.error) {
      setError(t('ssoFailed'))
      setSsoPending(false)
    }
  }

  return (
    <div className="flex min-h-[calc(100vh-var(--kukan-header-height)-64px)] items-center justify-center p-4">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle>
            <h1>{t('signIn')}</h1>
          </CardTitle>
          <CardDescription>{t('signInDescription')}</CardDescription>
        </CardHeader>
        <CardContent>
          {ssoSignIn && (
            <div className="mb-4 flex flex-col gap-4">
              <Button
                type="button"
                variant="outline"
                className="w-full"
                disabled={ssoPending}
                onClick={() => onSso(ssoSignIn.providerId)}
              >
                {t('ssoSignIn', { label: ssoSignIn.label })}
              </Button>
              {passwordForm && (
                <p className="text-center text-sm text-muted-foreground">{t('or')}</p>
              )}
            </div>
          )}
          {error && (
            <Alert variant="destructive" className="mb-4">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          {passwordForm ? (
            // POST: submitted before the scripts run, a GET would put the password in the URL
            <form method="post" onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-4">
              <Field id="email" error={errors.email && t('invalidEmail')}>
                <FieldLabel>{t('email')}</FieldLabel>
                <FieldControl>
                  <Input
                    type="email"
                    placeholder="name@example.com"
                    autoComplete="email"
                    {...register('email')}
                  />
                </FieldControl>
              </Field>
              <PasswordField
                id="password"
                label={t('password')}
                autoComplete="current-password"
                error={errors.password && t('passwordRequired')}
                {...register('password')}
              />
              <Button type="submit" className="w-full" disabled={isSubmitting}>
                {isSubmitting ? t('signingIn') : t('signIn')}
              </Button>
            </form>
          ) : (
            <Button
              type="button"
              variant="link"
              className="w-full"
              onClick={() => setShowPassword(true)}
            >
              {t('adminPasswordSignIn')}
            </Button>
          )}
        </CardContent>
        {registrationEnabled && (
          <CardFooter className="justify-center">
            <p className="text-sm text-muted-foreground">
              {t('noUserYet')}{' '}
              <Link
                href="/auth/sign-up"
                className="text-primary underline-offset-4 hover:underline"
              >
                {t('signUp')}
              </Link>
            </p>
          </CardFooter>
        )}
      </Card>
    </div>
  )
}
