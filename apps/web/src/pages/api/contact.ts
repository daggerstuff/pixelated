import type { APIContext } from 'astro'

import { createBuildSafeLogger } from '../../lib/logging/build-safe-logger'
import { rateLimit } from '../../lib/middleware/rate-limit'

interface ContactFormData {
  name: string
  email: string
  subject: string
  message: string
}

const FIELD_LIMITS = {
  name: 100,
  email: 254,
  subject: 200,
  message: 2000,
} as const

const CONTACT_RATE_LIMIT = { anonymous: 5, user: 5, therapist: 5, admin: 5 }
const CONTACT_RATE_WINDOW_MS = 60_000
const RESEND_TIMEOUT_MS = 10_000

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const parseJsonBody = (bodyText: string): unknown => {
  if (!bodyText) {
    return null
  }

  try {
    return JSON.parse(bodyText)
  } catch {
    return null
  }
}

const toContactFormData = (
  value: Record<string, unknown>,
): ContactFormData | null => {
  const { name, email, subject, message } = value
  if (
    typeof name !== 'string' ||
    typeof email !== 'string' ||
    typeof subject !== 'string' ||
    typeof message !== 'string'
  ) {
    return null
  }

  return { name, email, subject, message }
}

const getHeaderValue = (request: Request, headerName: string): string =>
  request.headers.get(headerName) ?? ''

const logger = createBuildSafeLogger('api/contact')

const CONTACT_INBOX = 'info@pixelatedempathy.com'
const DEFAULT_FROM = 'Pixelated Empathy <noreply@pixelatedempathy.com>'
const RESEND_ENDPOINT = 'https://api.resend.com/emails'

const jsonResponse = (body: unknown, status: number): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

const escapeHtml = (value: string): string =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')

async function sendContactEmail(
  data: ContactFormData,
  apiKey: string,
  from: string,
): Promise<{ ok: boolean; id?: string; error?: string }> {
  let response: Response
  try {
    response = await fetch(RESEND_ENDPOINT, {
      method: 'POST',
      signal: AbortSignal.timeout(RESEND_TIMEOUT_MS),
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: [CONTACT_INBOX],
        reply_to: data.email,
        subject: `[Contact] ${data.subject}`,
        text: [
          `Name: ${data.name}`,
          `Email: ${data.email}`,
          `Subject: ${data.subject}`,
          '',
          data.message,
        ].join('\n'),
        html: [
          `<p><strong>Name:</strong> ${escapeHtml(data.name)}</p>`,
          `<p><strong>Email:</strong> ${escapeHtml(data.email)}</p>`,
          `<p><strong>Subject:</strong> ${escapeHtml(data.subject)}</p>`,
          `<p>${escapeHtml(data.message).replaceAll('\n', '<br />')}</p>`,
        ].join(''),
      }),
    })
  } catch (error: unknown) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Network error',
    }
  }

  const payload: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const detail =
      isRecord(payload) && typeof payload['message'] === 'string'
        ? payload['message']
        : `Resend responded with ${response.status}`
    return { ok: false, error: detail }
  }

  const id =
    isRecord(payload) && typeof payload['id'] === 'string'
      ? payload['id']
      : undefined
  return { ok: true, id }
}

export const POST = async ({ request }: APIContext) => {
  try {
    const clientIp =
      getHeaderValue(request, 'x-forwarded-for').split(',')[0].trim() ||
      getHeaderValue(request, 'cf-connecting-ip') ||
      getHeaderValue(request, 'x-real-ip') ||
      'anonymous'
    const limit = rateLimit.check(
      `contact:${clientIp}`,
      'anonymous',
      CONTACT_RATE_LIMIT,
      CONTACT_RATE_WINDOW_MS,
    )
    if (!limit.allowed) {
      return jsonResponse(
        {
          success: false,
          message: 'Too many submissions. Please try again later.',
        },
        429,
      )
    }

    const requestBodyText = await request.text()
    const requestBody = parseJsonBody(requestBodyText)
    if (!isRecord(requestBody)) {
      return jsonResponse(
        {
          success: false,
          message:
            'Invalid request format. Please check your data and try again.',
        },
        400,
      )
    }

    const requiredFields = ['name', 'email', 'subject', 'message']
    for (const field of requiredFields) {
      const value = requestBody[field]
      if (typeof value !== 'string' || !value.trim()) {
        return jsonResponse(
          {
            success: false,
            message: `Missing or invalid field: ${field}`,
          },
          400,
        )
      }
      if (value.length > FIELD_LIMITS[field as keyof typeof FIELD_LIMITS]) {
        return jsonResponse(
          {
            success: false,
            message: `${field} is too long.`,
          },
          400,
        )
      }
    }

    const contactFormData = toContactFormData(requestBody)
    if (!contactFormData) {
      return jsonResponse(
        {
          success: false,
          message: 'Invalid request payload format.',
        },
        400,
      )
    }

    const apiKey = process.env['RESEND_API_KEY']
    if (!apiKey) {
      logger.error('Contact form unavailable: RESEND_API_KEY is not configured')
      return jsonResponse(
        {
          success: false,
          message:
            'The contact form is temporarily unavailable. Please email info@pixelatedempathy.com directly.',
        },
        503,
      )
    }

    const from = process.env['EMAIL_FROM'] ?? DEFAULT_FROM
    const result = await sendContactEmail(contactFormData, apiKey, from)
    if (!result.ok) {
      logger.error('Contact form delivery failed', {
        error: result.error,
        userAgent: getHeaderValue(request, 'user-agent'),
      })
      return jsonResponse(
        {
          success: false,
          message:
            'Your message could not be sent. Please email info@pixelatedempathy.com directly.',
        },
        502,
      )
    }

    logger.info('Contact form delivered', {
      resendId: result.id,
    })

    return jsonResponse(
      {
        success: true,
        message:
          'Your message has been sent. We aim to reply within two business days.',
      },
      200,
    )
  } catch (error: unknown) {
    logger.error('Contact form submission failed with unexpected error', {
      error: error instanceof Error ? String(error) : 'Unknown error',
      stack: error instanceof Error ? error.stack : undefined,
      userAgent: getHeaderValue(request, 'user-agent'),
    })

    return jsonResponse(
      {
        success: false,
        message:
          'An unexpected error occurred. Please try again later or email info@pixelatedempathy.com directly.',
      },
      500,
    )
  }
}

export const OPTIONS = async () => {
  return new Response(null, {
    status: 200,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '86400',
    },
  })
}
