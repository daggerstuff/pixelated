/**
 * @file src/pages/api/ai/embeddings/embed.ts
 * @description API endpoint for generating text embeddings.
 *
 * This endpoint accepts POST requests with text to embed and returns
 * vector embeddings. It proxies to the Python embedding agent service
 * or falls back to a local implementation.
 */

import type { APIContext, APIRoute } from "astro";

import { z } from "zod";

import {
  createEmbeddingAgentClient,
  EmbeddingAgentError,
  EmbeddingRequestSchema,
} from "@/lib/ai/embedding-agent";
import type { EmbeddingRequest, EmbeddingResponse } from "@/lib/ai/embedding-agent";
import {
  embedTextCompat,
  isCompatEmbeddingsEnabled,
} from "@/lib/ai/cloudflare-compat-embeddings";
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

const logger = createBuildSafeLogger("embeddings-embed");

/**
 * GET handler - returns information about the embed endpoint.
 */
export const GET: APIRoute = async ({ request }: APIContext) => {
  try {
    // Verify session for security
    const session: Session | null = await getSession(request);
    if (!session?.user) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }

    const compatEnabled = isCompatEmbeddingsEnabled();

    return new Response(
      JSON.stringify({
        name: "Text Embedding API",
        description: "Endpoint for generating text embeddings",
        methods: ["POST"],
        version: "1.0.0",
        status: "active",
        authentication: "required",
        compatEndpoint: compatEnabled
          ? {
              enabled: true,
              gatewayId: import.meta.env["KIMIFLARE_AI_GATEWAY_ID"] ?? process.env["KIMIFLARE_AI_GATEWAY_ID"],
              provider: "cloudflare-ai-gateway",
              path: "/openai/compat/embeddings",
            }
          : { enabled: false },
        supportedModels: [
          "all-MiniLM-L6-v2",
          "all-MiniLM-L12-v2",
          "all-mpnet-base-v2",
          "BAAI/bge-small-en-v1.5",
          "BAAI/bge-base-en-v1.5",
          "emilyalsentzer/Bio_ClinicalBERT",
          ...(compatEnabled ? ["@cf/baai/bge-small-en-v1.5", "@cf/baai/bge-base-en-v1.5"] : []),
        ],
        parameters: {
          required: ["text"],
          optional: ["knowledgeType", "metadata", "model"],
        },
        features: [
          "Single text embedding",
          "Multiple embedding models",
          "Caching support",
          "Clinical knowledge optimization",
          ...(compatEnabled ? ["Cloudflare AI Gateway compat endpoint"] : []),
        ],
        defaultModel: compatEnabled ? "@cf/baai/bge-small-en-v1.5" : "all-MiniLM-L6-v2",
        defaultDimension: 384,
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  } catch (error: unknown) {
    logger.error("Embed API info error:", error);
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
 * POST handler - generates embedding for provided text.
 */
export const POST: APIRoute = async ({ request }: APIContext) => {
  const startTime = Date.now();

  try {
    // Verify session
    const session: Session | null = await getSession(request);
    if (!session?.user) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }

    // Parse and validate request body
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

    // Validate request schema
    const validation = EmbeddingRequestSchema.safeParse(body);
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

    const embeddingRequest: EmbeddingRequest = validation.data;

    // -----------------------------------------------------------------
    // Local bypass: use Cloudflare AI Gateway OpenAI-compatible endpoint
    // when KIMIFLARE_AI_GATEWAY_ID is set. This avoids the buggy
    // workers-ai-provider code that puts the model in the URL path.
    // -----------------------------------------------------------------
    if (isCompatEmbeddingsEnabled()) {
      try {
        const vector = await embedTextCompat(
          embeddingRequest.text,
          embeddingRequest.model,
        );
        const response: EmbeddingResponse = {
          embedding: vector,
          embeddingId: `cf_compat_${Date.now()}`,
          modelUsed: embeddingRequest.model ?? "@cf/baai/bge-small-en-v1.5",
          dimension: vector.length,
          textHash: "",
          cached: false,
          processingTimeMs: Date.now() - startTime,
          createdAt: new Date().toISOString(),
        };
        logger.info("Generated embedding via Cloudflare compat endpoint", {
          userId: session.user.id,
          textLength: embeddingRequest.text.length,
          model: response.modelUsed,
          dimension: response.dimension,
        });
        return new Response(JSON.stringify(response), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "X-Processing-Time-Ms": String(Date.now() - startTime),
            "X-Model-Used": response.modelUsed,
            "X-Cached": "false",
            "X-Compat-Endpoint": "cloudflare-ai-gateway",
          },
        });
      } catch (error: unknown) {
        logger.error("Cloudflare compat embeddings failed, falling back to agent service", error);
        // Fall through to the Python embedding agent service
      }
    }

    // Try to use the Python embedding agent service
    const agentUrl = import.meta.env["EMBEDDING_AGENT_URL"] ?? "http://localhost:8001";
    const client = createEmbeddingAgentClient(agentUrl);

    const response = await client.embedText(embeddingRequest);

    logger.info("Generated embedding", {
      userId: session.user.id,
      textLength: embeddingRequest.text.length,
      model: response.modelUsed,
      dimension: response.dimension,
      cached: response.cached,
      processingTimeMs: response.processingTimeMs,
    });

    return new Response(JSON.stringify(response), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "X-Processing-Time-Ms": String(Date.now() - startTime),
        "X-Model-Used": response.modelUsed,
        "X-Cached": String(response.cached),
      },
    });
  } catch (error: unknown) {
    logger.error("Embed endpoint error:", error);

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
