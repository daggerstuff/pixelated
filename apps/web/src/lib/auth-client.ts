/**
 * Custom Auth Client for Pixelated Empathy
 * Single reactive client-side session store backed by `/api/auth/*`.
 */

import React from 'react'

import { sanitizeAuthRedirectPath } from '@/lib/auth/auth0-redirect'
import { createBuildSafeLogger } from '@/lib/logging/build-safe-logger'

const logger = createBuildSafeLogger('auth-client')

const DEFAULT_SESSION_TTL_MS = 3_600_000

interface User {
  id: string
  email: string
  role: string
  roles?: string[]
  fullName?: string
  avatarUrl?: string
}

interface Session {
  user: User
  expiresAt: string
  token?: string
}

interface AuthResponse {
  user?: User
  token?: string
  error?: string
}

interface SignInRequest {
  email: string
  password: string
  rememberMe?: boolean
}

interface SignUpRequest {
  email: string
  password: string
  fullName?: string
  role?: string
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function getString(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  return typeof value === 'string' ? value : ''
}

function getOptionalString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function parseUserRecord(value: unknown): User | null {
  const record = asRecord(value)
  if (!record) return null

  const id = getString(record, 'id')
  const email = getString(record, 'email')
  if (!id) return null

  const profile = asRecord(record['profile'])
  const rolesRaw = record['roles']
  const roles = Array.isArray(rolesRaw)
    ? rolesRaw.filter((r): r is string => typeof r === 'string' && r.length > 0)
    : undefined

  return {
    id,
    email,
    role: getOptionalString(record, 'role') ?? 'user',
    ...(roles ? { roles } : {}),
    fullName:
      getOptionalString(record, 'fullName') ??
      (profile ? getOptionalString(profile, 'name') : undefined),
    avatarUrl:
      getOptionalString(record, 'avatarUrl') ??
      (profile ? getOptionalString(profile, 'picture') : undefined),
  }
}

async function readJsonRecord(
  response: Response,
): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = await response.json()
    return asRecord(parsed) ?? {}
  } catch {
    return {}
  }
}

class AuthClient {
  private currentSession: Session | null = null
  private readonly listeners = new Set<(session: Session | null) => void>()
  private inflightSession: Promise<{
    data: { session: Session; user: User } | null
    error: Error | null
  }> | null = null

  private setSession(session: Session | null): void {
    this.currentSession = session
    for (const listener of this.listeners) {
      listener(session)
    }
  }

  private isSessionFresh(session: Session | null): session is Session {
    if (!session) return false
    const expiresAtMs = Date.parse(session.expiresAt)
    return Number.isFinite(expiresAtMs) && expiresAtMs > Date.now()
  }

  clearSessionCache(): void {
    this.setSession(null)
  }

  /**
   * Subscribe to the shared client session store, deduplicating concurrent fetches.
   */
  useSession() {
    const [session, setSessionState] = React.useState<Session | null>(() =>
      this.isSessionFresh(this.currentSession) ? this.currentSession : null,
    )
    const [isLoading, setIsLoading] = React.useState(
      () => !this.isSessionFresh(this.currentSession),
    )

    React.useEffect(() => {
      const listener = (nextSession: Session | null) => {
        setSessionState(nextSession)
      }
      this.listeners.add(listener)

      let active = true
      if (!this.isSessionFresh(this.currentSession)) {
        void this.getSession().then(({ data }) => {
          if (!active) return
          setSessionState(data?.session ?? null)
          setIsLoading(false)
        })
      } else {
        setSessionState(this.currentSession)
        setIsLoading(false)
      }

      return () => {
        active = false
        this.listeners.delete(listener)
      }
    }, [])

    return {
      data: session,
      isPending: isLoading,
      error: null,
    }
  }

  async getSession(options?: { forceRefresh?: boolean }): Promise<{
    data: { session: Session; user: User } | null
    error: Error | null
  }> {
    if (!options?.forceRefresh && this.isSessionFresh(this.currentSession)) {
      return {
        data: {
          session: this.currentSession,
          user: this.currentSession.user,
        },
        error: null,
      }
    }

    if (!options?.forceRefresh && this.inflightSession) {
      return this.inflightSession
    }

    const requestPromise = (async () => {
      try {
        const response = await fetch('/api/auth/auth0-profile', {
          credentials: 'same-origin',
        })
        if (response.ok) {
          const data = await readJsonRecord(response)
          const user = parseUserRecord(data['user'])
          if (user) {
            const nextSession: Session = {
              user,
              expiresAt: new Date(
                Date.now() + DEFAULT_SESSION_TTL_MS,
              ).toISOString(),
              token: 'cookie-based',
            }
            this.setSession(nextSession)
            return {
              data: {
                session: nextSession,
                user: nextSession.user,
              },
              error: null,
            }
          }
        } else if (response.status === 401 || response.status === 403) {
          this.setSession(null)
        }
      } catch {
        // Ignore transient network errors and fall through to null session
      }

      return {
        data: null,
        error: null,
      }
    })().finally(() => {
      if (this.inflightSession === requestPromise) {
        this.inflightSession = null
      }
    })

    this.inflightSession = requestPromise
    return requestPromise
  }

  /**
   * Fetch a fresh CSRF token from the minting endpoint.
   */
  private async fetchCsrfToken(): Promise<string> {
    try {
      const response = await fetch('/api/auth/csrf', {
        credentials: 'same-origin',
      })
      if (response.ok) {
        const data = await readJsonRecord(response)
        const token = getOptionalString(data, 'csrfToken')
        if (token) {
          return token
        }
      }
    } catch {
      // Fall through to empty token
    }
    return ''
  }

  /**
   * Sign in with email and password
   */
  async signInEmail({ email, password, rememberMe }: SignInRequest): Promise<{
    data: AuthResponse | null
    error: Error | null
  }> {
    try {
      const csrfToken = await this.fetchCsrfToken()
      const response = await fetch('/api/auth/signin', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken,
        },
        body: JSON.stringify({ email, password, rememberMe }),
      })

      const data = await readJsonRecord(response)

      if (!response.ok) {
        return {
          data: null,
          error: new Error(getOptionalString(data, 'error') ?? 'Login failed'),
        }
      }

      const user = parseUserRecord(data['user'])
      const token = getOptionalString(data, 'token')
      if (user) {
        this.setSession({
          user,
          expiresAt: new Date(
            Date.now() + DEFAULT_SESSION_TTL_MS,
          ).toISOString(),
          ...(token ? { token } : {}),
        })
      }

      return {
        data: {
          ...(user ? { user } : {}),
          ...(token ? { token } : {}),
        },
        error: null,
      }
    } catch (error) {
      return {
        data: null,
        error:
          error instanceof Error
            ? error
            : new Error('An unexpected error occurred'),
      }
    }
  }

  /**
   * Sign up a new user
   */
  async signUpEmail({
    email,
    password,
    fullName,
    role,
  }: SignUpRequest): Promise<{
    data: AuthResponse | null
    error: Error | null
  }> {
    try {
      const csrfToken = await this.fetchCsrfToken()
      const response = await fetch('/api/auth/signup', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrfToken,
        },
        body: JSON.stringify({ email, password, fullName, role }),
      })

      const data = await readJsonRecord(response)

      if (!response.ok) {
        return {
          data: null,
          error: new Error(
            getOptionalString(data, 'error') ?? 'Registration failed',
          ),
        }
      }

      const user = parseUserRecord(data['user'])
      return {
        data: {
          ...(user ? { user } : {}),
        },
        error: null,
      }
    } catch (error) {
      return {
        data: null,
        error:
          error instanceof Error
            ? error
            : new Error('An unexpected error occurred'),
      }
    }
  }

  /**
   * Sign out the current user
   */
  async signOut(): Promise<void> {
    try {
      await fetch('/api/auth/signout', {
        method: 'POST',
        credentials: 'same-origin',
      })
    } catch (error: unknown) {
      logger.error('Sign out request failed:', error)
    } finally {
      this.setSession(null)
      window.location.href = '/'
    }
  }

  get signIn() {
    return {
      email: this.signInEmail.bind(this),
      social: async ({
        provider,
        callbackURL,
      }: {
        provider: string
        callbackURL?: string
      }) => {
        logger.info(`Social login with ${provider} initiated`)
        const origin =
          typeof window !== 'undefined'
            ? window.location.origin
            : 'https://pixelatedempathy.com'
        const fallback =
          typeof window !== 'undefined'
            ? window.location.pathname
            : '/dashboard'
        const returnTo = sanitizeAuthRedirectPath(
          callbackURL ?? fallback,
          origin,
          '/dashboard',
        )
        const connection = provider === 'google' ? 'google-oauth2' : provider
        window.location.href = `/api/auth/login?connection=${encodeURIComponent(connection)}&returnTo=${encodeURIComponent(returnTo)}`
      },
    }
  }

  get signUp() {
    return {
      email: this.signUpEmail.bind(this),
    }
  }

  async forgetPassword({
    email,
    redirectTo,
  }: {
    email: string
    redirectTo?: string
  }): Promise<{ success: boolean }> {
    const csrfToken = await this.fetchCsrfToken()
    const response = await fetch('/api/auth/forgot-password', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({ email, redirectTo }),
    })

    const data = await readJsonRecord(response)
    if (!response.ok) {
      throw new Error(
        getOptionalString(data, 'error') ??
          'Failed to send password reset email',
      )
    }

    return { success: data['success'] !== false }
  }

  get resetPassword() {
    return {
      send: this.forgetPassword.bind(this),
    }
  }
}

export const authClient = new AuthClient()
