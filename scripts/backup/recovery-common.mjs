/**
 * Shared error helpers for the backup recovery test job.
 */

const MAX_ERROR_MESSAGE_LENGTH = 500

class RecoveryJobError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'RecoveryJobError'
    this.code = code
  }
}

function truncateMessage(value) {
  const message = typeof value === 'string' ? value : String(value ?? '')
  return message.length > MAX_ERROR_MESSAGE_LENGTH
    ? `${message.slice(0, MAX_ERROR_MESSAGE_LENGTH)}...`
    : message
}

export { RecoveryJobError, truncateMessage }
