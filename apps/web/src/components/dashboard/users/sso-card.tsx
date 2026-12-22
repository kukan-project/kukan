'use client'

import { Fragment, useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  Alert,
  AlertDescription,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Field,
  FieldControl,
  FieldDescription,
  FieldLabel,
  Input,
} from '@kukan/ui'
import { PasswordField } from '@/components/auth/password-field'
import { CopyButton } from '@/components/resource/code-block'
import { SwitchField } from '@/components/switch-field'
import { clientFetch, readProblem } from '@/lib/client-api'

interface Endpoints {
  authorization: string
  token: string
  jwks: string
  userInfo?: string
}

interface Provider {
  providerId: string
  issuer: string
  clientId: string
  label: string
  enabled: boolean
  passwordSysadminOnly: boolean
  linkDomains: string[]
  scopes: string[]
  emailClaim: string
  claimsFromUserInfo: boolean
  endpoints: Endpoints
  endpointsEntered: boolean
}

interface Form {
  issuer: string
  clientId: string
  clientSecret: string
  label: string
  enabled: boolean
  passwordSysadminOnly: boolean
  linkDomains: string
  scopes: string
  emailClaim: string
  claimsFromUserInfo: boolean
  enterEndpoints: boolean
  authorization: string
  token: string
  jwks: string
  userInfo: string
}

const EMPTY: Form = {
  issuer: '',
  clientId: '',
  clientSecret: '',
  label: '',
  enabled: false,
  passwordSysadminOnly: false,
  linkDomains: '',
  scopes: 'openid email profile',
  emailClaim: 'email',
  claimsFromUserInfo: false,
  enterEndpoints: false,
  authorization: '',
  token: '',
  jwks: '',
  userInfo: '',
}

type TextKey = Exclude<
  keyof Form,
  'enabled' | 'passwordSysadminOnly' | 'claimsFromUserInfo' | 'enterEndpoints'
>

const ENDPOINT_FIELDS = [
  { key: 'authorization', label: 'ssoAuthorizationEndpoint' },
  { key: 'token', label: 'ssoTokenEndpoint' },
  { key: 'jwks', label: 'ssoJwksEndpoint' },
  { key: 'userInfo', label: 'ssoUserInfoEndpoint' },
] as const

function toForm(provider: Provider | null): Form {
  if (!provider) return EMPTY
  const entered = provider.endpointsEntered ? provider.endpoints : undefined
  return {
    issuer: provider.issuer,
    clientId: provider.clientId,
    clientSecret: '',
    label: provider.label,
    enabled: provider.enabled,
    passwordSysadminOnly: provider.passwordSysadminOnly,
    linkDomains: provider.linkDomains.join(' '),
    scopes: provider.scopes.join(' '),
    emailClaim: provider.emailClaim,
    claimsFromUserInfo: provider.claimsFromUserInfo,
    enterEndpoints: provider.endpointsEntered,
    authorization: entered?.authorization ?? '',
    token: entered?.token ?? '',
    jwks: entered?.jwks ?? '',
    userInfo: entered?.userInfo ?? '',
  }
}

/** The site's OIDC IdP (ADR-076 §1). Saving asks for the password again. */
export function SsoCard() {
  const t = useTranslations('dashboard.adminSite')
  const tc = useTranslations('common')

  const [loaded, setLoaded] = useState(false)
  const [provider, setProvider] = useState<Provider | null>(null)
  const [callbackUrl, setCallbackUrl] = useState('')
  const [form, setForm] = useState<Form>(EMPTY)
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    ;(async () => {
      try {
        const res = await clientFetch('/api/v1/admin/sso')
        if (res.ok) {
          const data: { provider: Provider | null; callbackUrl: string } = await res.json()
          setProvider(data.provider)
          setForm(toForm(data.provider))
          setCallbackUrl(data.callbackUrl)
          setLoaded(true)
        }
      } catch {
        // ignore — card stays hidden
      }
    })()
  }, [])

  if (!loaded) return null

  function edit(patch: Partial<Form>) {
    setForm((current) => ({ ...current, ...patch }))
    setSaved(false)
  }

  // A new app registration has no saved secret to keep
  const newRegistration =
    !provider || provider.issuer !== form.issuer || provider.clientId !== form.clientId
  const complete =
    form.issuer.trim() &&
    form.clientId.trim() &&
    form.label.trim() &&
    (!newRegistration || form.clientSecret) &&
    (!form.enterEndpoints || (form.authorization && form.token && form.jwks)) &&
    password

  async function send(method: 'PUT' | 'DELETE', body: object) {
    setBusy(true)
    setSaved(false)
    setError(null)
    try {
      const res = await clientFetch('/api/v1/admin/sso', {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, currentPassword: password }),
      })
      if (!res.ok) {
        const problem = await readProblem(res)
        setError(
          problem?.title === 'INVALID_PASSWORD'
            ? t('ssoCurrentPasswordIncorrect')
            : t('ssoSaveFailed', { detail: problem?.detail ?? res.status })
        )
        return
      }
      const next: Provider | null = method === 'PUT' ? await res.json() : null
      setProvider(next)
      setForm(toForm(next))
      setPassword('')
      setSaved(true)
    } finally {
      setBusy(false)
    }
  }

  function save() {
    return send('PUT', {
      issuer: form.issuer.trim(),
      clientId: form.clientId.trim(),
      ...(form.clientSecret && { clientSecret: form.clientSecret }),
      label: form.label.trim(),
      enabled: form.enabled,
      passwordSysadminOnly: form.passwordSysadminOnly,
      linkDomains: form.linkDomains.split(/[\s,]+/).filter(Boolean),
      scopes: form.scopes.split(/\s+/).filter(Boolean),
      emailClaim: form.emailClaim.trim(),
      claimsFromUserInfo: form.claimsFromUserInfo,
      endpoints: form.enterEndpoints
        ? {
            authorization: form.authorization.trim(),
            token: form.token.trim(),
            jwks: form.jwks.trim(),
            ...(form.userInfo.trim() && { userInfo: form.userInfo.trim() }),
          }
        : null,
    })
  }

  function text(id: TextKey, label: string, description?: string) {
    return (
      <Field id={`sso-${id}`}>
        <FieldLabel>{label}</FieldLabel>
        <FieldControl>
          <Input
            value={form[id]}
            onChange={(e) => edit({ [id]: e.target.value })}
            disabled={busy}
            autoComplete="off"
          />
        </FieldControl>
        {description && <FieldDescription>{description}</FieldDescription>}
      </Field>
    )
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t('ssoTitle')}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="text-sm text-muted-foreground">{t('ssoDescription')}</p>
        <p className="text-sm font-medium">
          {!provider ? t('ssoStatusNone') : provider.enabled ? t('ssoStatusOn') : t('ssoStatusOff')}
        </p>

        <SwitchField
          label={t('ssoEnabled')}
          checked={form.enabled}
          onCheckedChange={(checked) => edit({ enabled: checked })}
        />

        {/* The settings only while it is on; turned off, they stay saved */}
        {form.enabled && (
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1 text-sm">
              <span className="font-medium">{t('ssoCallbackUrl')}</span>
              <div className="flex items-center gap-1">
                <code className="w-fit rounded bg-muted px-2 py-1 font-mono text-xs break-all">
                  {callbackUrl}
                </code>
                <CopyButton text={callbackUrl} className="shrink-0" />
              </div>
              <span className="text-muted-foreground">{t('ssoCallbackUrlHelp')}</span>
            </div>

            {text('issuer', t('ssoIssuer'), t('ssoIssuerHelp'))}
            {text('clientId', t('ssoClientId'))}
            <div className="flex flex-col gap-1">
              <PasswordField
                id="sso-clientSecret"
                label={t('ssoClientSecret')}
                value={form.clientSecret}
                onChange={(e) => edit({ clientSecret: e.target.value })}
                disabled={busy}
                autoComplete="off"
              />
              {provider && !newRegistration && (
                <p className="text-sm text-muted-foreground">{t('ssoClientSecretKeep')}</p>
              )}
            </div>
            {text('label', t('ssoLabel'), t('ssoLabelHelp'))}
            {text('scopes', t('ssoScopes'))}
            {text('emailClaim', t('ssoEmailClaim'))}
            {text('linkDomains', t('ssoLinkDomains'), t('ssoLinkDomainsHelp'))}

            <SwitchField
              label={t('ssoEnterEndpoints')}
              checked={form.enterEndpoints}
              onCheckedChange={(checked) => edit({ enterEndpoints: checked })}
            />
            {form.enterEndpoints && (
              <div className="flex flex-col gap-4 border-l pl-4">
                {ENDPOINT_FIELDS.map(({ key, label }) => (
                  <Fragment key={key}>{text(key, t(label))}</Fragment>
                ))}
              </div>
            )}
            {/* Entered endpoints decide by whether UserInfo was entered */}
            {!form.enterEndpoints && (
              <>
                <SwitchField
                  label={t('ssoClaimsFromUserInfo')}
                  checked={form.claimsFromUserInfo}
                  onCheckedChange={(checked) => edit({ claimsFromUserInfo: checked })}
                />
                <p className="-mt-2 text-sm text-muted-foreground">
                  {t('ssoClaimsFromUserInfoHelp')}
                </p>
              </>
            )}

            {provider && (
              <div className="rounded-md border p-3 text-sm">
                <p className="mb-2 font-medium">
                  {provider.endpointsEntered
                    ? t('ssoEndpointsEntered')
                    : t('ssoEndpointsDiscovered')}
                </p>
                <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-muted-foreground">
                  {ENDPOINT_FIELDS.map(({ key, label }) =>
                    provider.endpoints[key] ? (
                      <Fragment key={key}>
                        <dt>{t(label)}</dt>
                        <dd className="font-mono text-xs break-all">{provider.endpoints[key]}</dd>
                      </Fragment>
                    ) : null
                  )}
                </dl>
              </div>
            )}

            {provider && newRegistration && (
              <Alert>
                <AlertDescription>{t('ssoNewRegistrationWarning')}</AlertDescription>
              </Alert>
            )}

            <SwitchField
              label={t('ssoPasswordSysadminOnly')}
              checked={form.passwordSysadminOnly}
              onCheckedChange={(checked) => edit({ passwordSysadminOnly: checked })}
            />
            <p className="-mt-2 text-sm text-muted-foreground">
              {t('ssoPasswordSysadminOnlyHelp')}
            </p>
          </div>
        )}

        {/* Nothing to save or delete until there is an IdP or it is being set up */}
        {(provider || form.enabled) && (
          <>
            <PasswordField
              id="sso-current-password"
              label={t('ssoCurrentPassword')}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              disabled={busy}
              autoComplete="current-password"
              className="max-w-xs"
            />

            <div className="flex flex-wrap items-center gap-4">
              <Button onClick={save} disabled={busy || !complete}>
                {tc('save')}
              </Button>
              {provider && (
                <Button
                  variant="destructive"
                  onClick={() => send('DELETE', {})}
                  disabled={busy || !password}
                >
                  {t('ssoRemove')}
                </Button>
              )}
              {saved && <span className="text-sm text-muted-foreground">{t('saved')}</span>}
            </div>
          </>
        )}

        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
      </CardContent>
    </Card>
  )
}
