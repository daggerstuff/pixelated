export function isPrivateTrainingPath(url: string): boolean {
  try {
    const path = decodeURIComponent(
      new URL(url, 'https://telemetry.invalid').pathname,
    )
      .replace(/\/{2,}/g, '/')
      .toLowerCase()
    return /^\/(?:api\/)?training(?:\/|$)/.test(path)
  } catch {
    return true
  }
}
