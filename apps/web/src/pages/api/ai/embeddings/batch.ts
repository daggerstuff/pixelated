/**
 * @file src/pages/api/ai/embeddings/batch.ts
 * @description API endpoint for batch text embeddings.
 *
 * This endpoint accepts POST requests with multiple texts to embed
 * and returns vector embeddings for all texts efficiently.
 */

import type { APIContext, APIRoute } from "astro";

import { z } from "zod";

import {
  createEmbeddingAgentClient,
  EmbeddingAgentError,
  BatchEmbeddingRequestSchema,
} from "@/lib/ai/embedding-agent";
import type { BatchEmbeddingRequest } from "@/lib/ai/embedding-agent";
import { getSession } from "@/lib/auth/session";
import { createBuildSafeLogger } from "@/lib/logging/build-safe-logger";

// Local Session interface - getSession returns null in this codebase
interface Session {
  user?: {
    id: string;
    email?: string;
    role?: string;
    name?: string;
  };
  session?: {
    sessionId?: string;
  };
  expires?: string;
}

const logger = createBuildSafeLogger("embeddings-batch");

/**
 * GET handler - returns information about the batch embed endpoint.
 */
export const GET: APIRoute = async ({ request }: APIContext) => {
  try {
    const session: Session | null = await getSession(request);
    if (!session?.user) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }

    return new Response(
      JSON.stringify({
        name: "Batch Text Embedding API",
        description: "Endpoint for generating embeddings for multiple texts",
        methods: ["POST"],
        version: "1.0.0",
        status: "active",
        authentication: "required",
        parameters: {
          required: ["texts"],
          optional: ["knowledgeTypes", "metadataList", "model"],
        },
        limits: {
          maxTexts: 100,
          maxTextLength: 10000,
        },
        features: ["Batch processing optimization", "Per-item caching", "Progress tracking"],
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  } catch (error: unknown) {
    logger.error("Batch embed API info error:", error);
    return new Response(
      JSON.stringify({
        error: "Failed to get endpoint information",
        message:
          error instanceof Error
            ? error instanceof Error
              ? error.message
              : "Unknown error"
            : "Unknown error",
      }),
      {
        status: 500,
        headers: { "Content-Type": "application/json" },
      },
    );
  }
};

/**
 * POST handler - generates embeddings for multiple texts.
 */
export const POST: APIRoute = async ({ request }: APIContext) => {
  const startTime = Date.now();

  try {
    const session: Session | null = await getSession(request);
    if (!session?.user) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return new Response(
        JSON.stringify({
          error: "Invalid JSON",
          message: "Request body must be valid JSON",
        }),
        {
          status: 400,
          headers: { "Content-Type": "application/json" },
        },
      );
    }

    const validation = BatchEmbeddingRequestSchema.safeParse(body);
    if (!validation.success) {
      return new Response(
        JSON.stringify({
          error: "Validation error",
          message: "Invalid request format",
          details: z.flattenError(validation.error),
        }),
        {
          status: 400,
          headers: { "Content-Type": "application/json" },
        },
      );
    }

    const batchRequest: BatchEmbeddingRequest = validation.data;

    const agentUrl = import.meta.env["EMBEDDING_AGENT_URL"] ?? "http://localhost:8001";
    const client = createEmbeddingAgentClient(agentUrl);

    const response = await client.embedBatch(batchRequest);

    logger.info("Generated batch embeddings", {
      userId: session.user.id,
      totalCount: response.totalCount,
      cachedCount: response.cachedCount,
      generatedCount: response.generatedCount,
      processingTimeMs: response.processingTimeMs,
    });

    return new Response(JSON.stringify(response), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "X-Processing-Time-Ms": String(Date.now() - startTime),
        "X-Total-Count": String(response.totalCount),
        "X-Cached-Count": String(response.cachedCount),
      },
    });
  } catch (error: unknown) {
    logger.error("Batch embed endpoint error:", error);

    if (error instanceof EmbeddingAgentError) {
      const unavailable =
        error.statusCode === 0 ||
        error.statusCode === 408 ||
        error.statusCode >= 500;
      const status = unavailable ? 503 : error.statusCode || 500;
      const body: Record<string, unknown> = {
        error: unavailable
          ? "Embedding service unavailable"
          : "Embedding service error",
        code: unavailable
          ? "EMBEDDING_AGENT_UNAVAILABLE"
          : "EMBEDDING_AGENT_ERROR",
        message: error instanceof Error ? error.message : "Unknown error",
        statusCode: error.statusCode,
      };
      if (unavailable) body["available"] = false;
      return new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    }

    return new Response(
      JSON.stringify({
        error: "Internal server error",
        message:
          error instanceof Error
            ? error instanceof Error
              ? error.message
              : "Unknown error"
            : "Unknown error",
      }),
      {
        status: 500,
        headers: { "Content-Type": "application/json" },
      },
    );
  }
};
