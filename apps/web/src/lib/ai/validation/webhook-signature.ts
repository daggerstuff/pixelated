import { createHmac, timingSafeEqual } from 'node:crypto'

export function computeWebhookSignature(secret: string, body: string): string {
  const digest = createHmac('sha256', secret)
    .update(body, 'utf8')
    .digest('hex')
  return `sha256=${digest}`
}

export function verifyWebhookSignature(
  secret: string,
  body: string,
  signatureHeader: string | null,
): boolean {
  if (!secret || !signatureHeader) return false
  const expected = computeWebhookSignature(secret, body)
  const actualBuffer = Buffer.from(signatureHeader.trim(), 'utf8')
  const expectedBuffer = Buffer.from(expected, 'utf8')
  if (actualBuffer.length !== expectedBuffer.length) return false
  return timingSafeEqual(actualBuffer, expectedBuffer)
}
