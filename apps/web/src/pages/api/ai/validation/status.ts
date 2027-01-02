import { validationRunner } from '@/lib/ai/validation/ContinuousValidationRunner'
import { resolveValidationActor } from '@/lib/ai/validation/request-auth'
import { createBuildSafeLogger } from '@/lib/logging/build-safe-logger'

export const GET = async ({
  request,
}: {
  request: Request
}): Promise<Response> => {
  const logger = createBuildSafeLogger('validation-status')

  try {
    const actor = await resolveValidationActor(request)
    if (!actor) {
      return new Response(
        JSON.stringify({
          error: 'Unauthorized',
          message: 'You must be authenticated to access this endpoint',
        }),
        {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        },
      )
    }

    await validationRunner.initialize()

    const url = new URL(request.url)
    const runId = url.searchParams.get('runId')
    const run = runId
      ? validationRunner.getRun(runId)
      : validationRunner.getLatestRun()

    if (runId && !run) {
      return new Response(
        JSON.stringify({
          error: 'Not Found',
          message: `Validation run '${runId}' was not found`,
        }),
        {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        },
      )
    }

    const status = run?.status ?? 'idle'
    return new Response(
      JSON.stringify({
        success: true,
        status,
        runId: run?.runId ?? null,
        isRunning: status === 'running',
        run: run ?? null,
        timestamp: new Date().toISOString(),
      }),
      {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-cache, no-store, must-revalidate',
        },
      },
    )
  } catch (error: unknown) {
    const errorMessage =
      error instanceof Error ? String(error) : 'Unknown error'
    logger.error(`Failed to get validation status: ${errorMessage}`)

    return new Response(
      JSON.stringify({
        error: 'Internal Server Error',
        message: `Failed to get validation status: ${errorMessage}`,
      }),
      {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      },
    )
  }
}
