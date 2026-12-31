/**
 * @file src/pages/api/ai/embeddings/search.ts
 * @description API endpoint for similarity search in clinical knowledge.
 *
 * This endpoint accepts POST requests with a query and returns
 * the most similar knowledge items based on embedding similarity.
 */

import type { APIContext, APIRoute } from "astro";

import { z } from "zod";

import {
  createEmbeddingAgentClient,
  EmbeddingAgentError,
  SimilaritySearchRequestSchema,
} from "@/lib/ai/embedding-agent";
import type { SimilaritySearchRequest } from "@/lib/ai/embedding-agent";
import { getSession } from "@/lib/auth/session";
import { createBuildSafeLogger } from "@/lib/logging/build-safe-logger";

const logger = createBuildSafeLogger("embeddings-search");

/**
 * GET handler - returns information about the search endpoint.
 */
export const GET: APIRoute = async ({ request }: APIContext) => {
  try {
    const session = await getSession(request);
    if (!session?.user) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }

    return new Response(
      JSON.stringify({
        name: "Similarity Search API",
        description: "Endpoint for searching similar items in clinical knowledge",
        methods: ["POST"],
        version: "1.0.0",
        status: "active",
        authentication: "required",
        parameters: {
          required: ["query"],
          optional: [
            "queryEmbedding",
            "topK",
            "knowledgeTypes",
            "minSimilarity",
            "includeMetadata",
          ],
        },
        knowledgeTypes: [
          "dsm5",
          "pdm2",
          "clinical",
          "therapeutic_technique",
          "therapeutic_conversation",
          "general",
        ],
        features: [
          "Semantic similarity search",
          "Knowledge type filtering",
          "Configurable result count",
          "Metadata inclusion",
        ],
        defaultTopK: 10,
        maxTopK: 100,
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  } catch (error: unknown) {
    logger.error("Search API info error:", error);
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
 * POST handler - performs similarity search.
 */
export const POST: APIRoute = async ({ request }: APIContext) => {
  const startTime = Date.now();

  try {
    const session = await getSession(request);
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

    const validation = SimilaritySearchRequestSchema.safeParse(body);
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

    const searchRequest: SimilaritySearchRequest = validation.data;

    const agentUrl = import.meta.env["EMBEDDING_AGENT_URL"] ?? "http://localhost:8001";
    const client = createEmbeddingAgentClient(agentUrl);

    const response = await client.searchSimilar(searchRequest);

    logger.info("Similarity search completed", {
      userId: session.user.id,
      queryLength: searchRequest.query.length,
      matchCount: response.matches.length,
      totalSearched: response.totalSearched,
      processingTimeMs: response.processingTimeMs,
    });

    return new Response(JSON.stringify(response), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "X-Processing-Time-Ms": String(Date.now() - startTime),
        "X-Match-Count": String(response.matches.length),
      },
    });
  } catch (error: unknown) {
    logger.error("Search endpoint error:", error);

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
