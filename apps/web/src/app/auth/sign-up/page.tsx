'use client'

import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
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
} from '@kukan/ui'
import { userNameSchema, passwordLengthSchema } from '@kukan/shared'
import { signUp } from '@/lib/auth-client'
import { PASSWORD_LENGTH_KEYS } from '@/lib/password-messages'
import { NewPasswordField } from '@/components/auth/password-field'
import { PasswordStrengthMeter } from '@/components/auth/password-strength-meter'
import { useSiteSettings } from '@/hooks/use-site-settings'

const signUpSchema = z.object({
  name: userNameSchema,
  email: z.email(),
  password: passwordLengthSchema(PASSWORD_LENGTH_KEYS),
})

type SignUpValues = z.infer<typeof signUpSchema>

/** The site's first user, who becomes its sysadmin; closed after that (ADR-038, ADR-079) */
export default function SignUpPage() {
  const t = useTranslations('auth')
  const tc = useTranslations('common')
  const tp = useTranslations('password')
  const [error, setError] = useState<string | null>(null)
  const router = useRouter()
  const { registrationEnabled } = useSiteSettings()
  useEffect(() => {
    if (registrationEnabled === false) router.replace('/auth/sign-in')
  }, [registrationEnabled, router])

  const {
    register,
    handleSubmit,
    watch,
    formState: { errors, isSubmitting },
  } = useForm<SignUpValues>({
    resolver: zodResolver(signUpSchema),
  })

  const account = { name: watch('name'), email: watch('email') }
  // Mounting the meter costs a settings request, so it waits for a keystroke
  const password = watch('password') ?? ''

  const refusal = (code: string | undefined): string => {
    // The strength policy is the server's call — its threshold is deployment
    // specific, so the meter advises but never blocks the submit
    if (code === 'PASSWORD_TOO_WEAK') return tp('tooWeak')
    if (code === 'INVALID_USER_NAME') return t('nameError')
    if (code === 'SIGN_UP_CLOSED') return t('signUpClosed')
    return t('signUpFailed')
  }

  const onSubmit = async (values: SignUpValues) => {
    setError(null)
    const result = await signUp.email({
      name: values.name,
      email: values.email,
      password: values.password,
    })
    if (result.error) {
      setError(refusal(result.error.code))
      return
    }
    window.location.href = '/dashboard'
  }

  if (!registrationEnabled) return null

  return (
    <div className="flex min-h-[calc(100vh-var(--kukan-header-height)-64px)] items-center justify-center p-4">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle>
            <h1>{t('signUp')}</h1>
          </CardTitle>
          <CardDescription>{t('signUpDescription')}</CardDescription>
        </CardHeader>
        <CardContent>
          <form method="post" onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-4">
            {error && (
              <Alert variant="destructive">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
            {/* The same help the organization, group and dataset forms give for
                the same slug rule — the name here is a URL identifier too. */}
            <Field id="name" description={tc('nameHelp')} error={errors.name && t('nameError')}>
              <FieldLabel>{t('name')}</FieldLabel>
              <FieldControl>
                <Input
                  type="text"
                  placeholder={t('namePlaceholder')}
                  autoComplete="username"
                  {...register('name')}
                />
              </FieldControl>
            </Field>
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
            <NewPasswordField
              id="password"
              label={t('password')}
              errorKey={errors.password?.message}
              meter={password && <PasswordStrengthMeter password={password} account={account} />}
              {...register('password')}
            />
            <Button type="submit" className="w-full" disabled={isSubmitting}>
              {isSubmitting ? t('signingUp') : t('signUpButton')}
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  )
}
