import { createBuildSafeLogger } from "@/lib/logging/build-safe-logger";

import { validationRunner } from "../../../../lib/ai/validation/ContinuousValidationRunner";
import { resolveValidationActor } from "../../../../lib/ai/validation/request-auth";
import { createAuditLog, AuditEventType, AuditEventStatus } from "../../../../lib/audit";

export const GET = async ({
  request,
}: {
  request: Request
}): Promise<Response> => {
  const logger = createBuildSafeLogger("validation-history");

  try {
    const actor = await resolveValidationActor(request);
    if (!actor) {
      return new Response(
        JSON.stringify({
          error: "Unauthorized",
          message: "You must be authenticated to access this endpoint",
        }),
        {
          status: 401,
          headers: {
            "Content-Type": "application/json",
          },
        },
      );
    }
    const { userId, authenticatedViaToken } = actor;

    // Parse query parameters for limit
    const url = new URL(request.url);
    const limitParam = url.searchParams.get("limit");
    const limit = limitParam !== null && /^\d+$/.test(limitParam) ? parseInt(limitParam, 10) : 20;
    if (limit <= 0 || isNaN(limit)) {
      return new Response(JSON.stringify({ error: "Invalid limit parameter" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    // Initialize the validation runner if needed
    await validationRunner.initialize();

    // Get history
    const history = await validationRunner.getRunHistory(limit);

    // Create audit log for successful retrieval
    await createAuditLog(
      AuditEventType.AI_OPERATION,
      "validation-history-get",
      userId,
      "validation-api",
      {
        userId,
        entriesCount: history.length,
        authMethod: authenticatedViaToken ? "api-token" : "session",
      },
      AuditEventStatus.SUCCESS,
    );

    return new Response(
      JSON.stringify({
        success: true,
        history,
        count: history.length,
      }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-cache, no-store, must-revalidate",
        },
      },
    );
  } catch (error: unknown) {
    // Log the error
    const errorMessage = error instanceof Error ? String(error) : "Unknown error";
    logger.error(`Failed to get validation history: ${errorMessage}`);

    // Create audit log for failed retrieval
    await createAuditLog(
      AuditEventType.AI_OPERATION,
      "validation-history-get",
      "system",
      "validation-api",
      {
        error: errorMessage,
      },
      AuditEventStatus.FAILURE,
    );

    return new Response(
      JSON.stringify({
        error: "Internal Server Error",
        message: `Failed to get validation history: ${errorMessage}`,
      }),
      {
        status: 500,
        headers: {
          "Content-Type": "application/json",
        },
      },
    );
  }
};
