import { getSession } from '../../auth/session'
import { createBuildSafeLogger } from '../../logging/build-safe-logger'
import { getAiValidationSecret, verifyAiValidationToken } from './token'

const logger = createBuildSafeLogger('validation-auth')

export interface ValidationActor {
  userId: string
  authenticatedViaToken: boolean
}

export async function resolveValidationActor(
  request: Request,
): Promise<ValidationActor | null> {
  const authHeader = request.headers.get('authorization')
  if (authHeader?.startsWith('Bearer ')) {
    const token = authHeader.slice('Bearer '.length).trim()
    const secret = getAiValidationSecret()
    if (!secret) {
      logger.warn(
        'Bearer token presented but AI_VALIDATION_SECRET is not configured',
      )
    } else {
      const payload = verifyAiValidationToken(token, secret)
      if (payload) {
        logger.info('Authenticated via API token for validation API')
        return { userId: 'github-actions', authenticatedViaToken: true }
      }
      logger.warn('Invalid API token provided for validation API')
    }
  }

  const sessionData = await getSession(request)
  if (!sessionData?.user) return null
  return {
    userId: sessionData.user.id || 'system',
    authenticatedViaToken: false,
  }
}
