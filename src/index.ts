#!/usr/bin/env node
/**
 * Codemend MCP Server
 * Connects Claude Code and other AI tools to Codemend production error monitoring.
 * https://codemend.ai
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as https from "https";
import * as http from "http";
import { z } from "zod";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function getApiKey(): string {
  // CLI flag: --api-key <value>
  const flagIndex = process.argv.indexOf("--api-key");
  if (flagIndex !== -1 && process.argv[flagIndex + 1]) {
    return process.argv[flagIndex + 1];
  }
  // Environment variable
  if (process.env.CODEMEND_API_KEY) {
    return process.env.CODEMEND_API_KEY.trim();
  }
  throw new Error(
    "Codemend API key not found. Set the CODEMEND_API_KEY environment variable or pass --api-key <key>."
  );
}

function getApiBase(): string {
  return (process.env.CODEMEND_API_URL || "https://codemend.ai").replace(
    /\/+$/,
    ""
  );
}

// ---------------------------------------------------------------------------
// HTTP helper
// ---------------------------------------------------------------------------

interface ApiResponse<T = unknown> {
  ok: boolean;
  status: number;
  data: T;
}

function apiRequest<T = unknown>(
  method: "GET" | "POST",
  path: string,
  apiKey: string,
  body?: Record<string, unknown>
): Promise<ApiResponse<T>> {
  return new Promise((resolve, reject) => {
    const base = getApiBase();
    const url = new URL(path, base + "/");
    const isHttps = url.protocol === "https:";
    const lib: typeof https = isHttps ? https : (http as unknown as typeof https);

    const bodyStr = body ? JSON.stringify(body) : undefined;

    const options: https.RequestOptions = {
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: url.pathname + url.search,
      method,
      headers: {
        "x-api-key": apiKey,
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": "codemend-mcp/0.1.0",
        ...(bodyStr ? { "Content-Length": Buffer.byteLength(bodyStr) } : {}),
      },
    };

    const req = lib.request(options, (res) => {
      let raw = "";
      res.on("data", (chunk) => (raw += chunk));
      res.on("end", () => {
        let data: T;
        try {
          data = JSON.parse(raw) as T;
        } catch {
          data = raw as unknown as T;
        }
        resolve({
          ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300,
          status: res.statusCode ?? 0,
          data,
        });
      });
    });

    req.on("error", reject);

    if (bodyStr) {
      req.write(bodyStr);
    }
    req.end();
  });
}

// ---------------------------------------------------------------------------
// Tool result helpers
// ---------------------------------------------------------------------------

type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
};

function okResult(data: unknown): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

function errResult(message: string): ToolResult {
  return {
    content: [{ type: "text", text: `Error: ${message}` }],
    isError: true,
  };
}

// ---------------------------------------------------------------------------
// Server setup
// ---------------------------------------------------------------------------

const server = new McpServer({
  name: "codemend",
  version: "0.1.0",
});

// ---------------------------------------------------------------------------
// Tool 1: codemend_list_errors
// ---------------------------------------------------------------------------

server.tool(
  "codemend_list_errors",
  "List recent production errors from your Codemend project",
  {
    limit: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .default(10)
      .describe("Number of errors to return (1–50, default 10)"),
    status: z
      .enum(["new", "analyzing", "analyzed", "fixed", "ignored"])
      .optional()
      .describe(
        'Filter by status: "new" | "analyzing" | "analyzed" | "fixed" | "ignored"'
      ),
  },
  async ({ limit, status }): Promise<ToolResult> => {
    try {
      const apiKey = getApiKey();
      const params = new URLSearchParams({ limit: String(limit ?? 10) });
      if (status) params.set("status", status);

      const res = await apiRequest<unknown>(
        "GET",
        `/api/errors?${params.toString()}`,
        apiKey
      );

      if (!res.ok) {
        const msg =
          typeof res.data === "object" && res.data !== null && "error" in res.data
            ? String((res.data as Record<string, unknown>).error)
            : `HTTP ${res.status}`;
        return errResult(msg);
      }

      return okResult(res.data);
    } catch (err) {
      return errResult(err instanceof Error ? err.message : String(err));
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 2: codemend_get_fix
// ---------------------------------------------------------------------------

server.tool(
  "codemend_get_fix",
  "Get the AI-generated fix for a specific production error",
  {
    error_id: z.string().min(1).describe("The error ID to retrieve the fix for"),
  },
  async ({ error_id }): Promise<ToolResult> => {
    try {
      const apiKey = getApiKey();
      const res = await apiRequest<unknown>(
        "GET",
        `/api/errors/${encodeURIComponent(error_id)}/fix`,
        apiKey
      );

      if (!res.ok) {
        const msg =
          typeof res.data === "object" && res.data !== null && "error" in res.data
            ? String((res.data as Record<string, unknown>).error)
            : `HTTP ${res.status}`;
        return errResult(msg);
      }

      return okResult(res.data);
    } catch (err) {
      return errResult(err instanceof Error ? err.message : String(err));
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 3: codemend_apply_fix
// ---------------------------------------------------------------------------

server.tool(
  "codemend_apply_fix",
  "Create a GitHub PR with the AI-generated fix for an error",
  {
    fix_id: z
      .string()
      .min(1)
      .describe("The fix ID to apply (creates a GitHub PR)"),
  },
  async ({ fix_id }): Promise<ToolResult> => {
    try {
      const apiKey = getApiKey();
      const res = await apiRequest<unknown>(
        "POST",
        `/api/fixes/${encodeURIComponent(fix_id)}/apply`,
        apiKey
      );

      if (!res.ok) {
        const msg =
          typeof res.data === "object" && res.data !== null && "error" in res.data
            ? String((res.data as Record<string, unknown>).error)
            : `HTTP ${res.status}`;
        return errResult(msg);
      }

      return okResult(res.data);
    } catch (err) {
      return errResult(err instanceof Error ? err.message : String(err));
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 4: codemend_copy_fix
// ---------------------------------------------------------------------------

server.tool(
  "codemend_copy_fix",
  "Get the copy-paste fix prompt for an error (for vibe coders using Lovable, Replit, v0, Cursor, etc.)",
  {
    error_id: z
      .string()
      .min(1)
      .describe("The error ID to retrieve the fix prompt for"),
  },
  async ({ error_id }): Promise<ToolResult> => {
    try {
      const apiKey = getApiKey();
      const res = await apiRequest<unknown>(
        "GET",
        `/api/errors/${encodeURIComponent(error_id)}/fix`,
        apiKey
      );

      if (!res.ok) {
        const msg =
          typeof res.data === "object" && res.data !== null && "error" in res.data
            ? String((res.data as Record<string, unknown>).error)
            : `HTTP ${res.status}`;
        return errResult(msg);
      }

      // Extract the copy-paste relevant parts
      const raw = res.data as Record<string, unknown>;
      const fix = (raw.fix ?? raw) as Record<string, unknown>;

      const result = {
        fix_prompt: fix.fix_prompt ?? null,
        explanation: fix.explanation ?? null,
        root_cause: fix.root_cause ?? null,
        confidence: fix.confidence ?? null,
      };

      return okResult(result);
    } catch (err) {
      return errResult(err instanceof Error ? err.message : String(err));
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 5: codemend_project_health
// ---------------------------------------------------------------------------

server.tool(
  "codemend_project_health",
  "Check the health and status of your Codemend monitoring setup",
  {},
  async (): Promise<ToolResult> => {
    try {
      const apiKey = getApiKey();
      const res = await apiRequest<unknown>("GET", "/api/health", apiKey);

      if (!res.ok) {
        const msg =
          typeof res.data === "object" && res.data !== null && "error" in res.data
            ? String((res.data as Record<string, unknown>).error)
            : `HTTP ${res.status}`;
        return errResult(msg);
      }

      return okResult(res.data);
    } catch (err) {
      return errResult(err instanceof Error ? err.message : String(err));
    }
  }
);

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

async function main() {
  // Validate API key exists before starting — gives a clear error message
  // rather than failing silently on the first tool call.
  try {
    getApiKey();
  } catch (err) {
    process.stderr.write(
      `[codemend-mcp] ${err instanceof Error ? err.message : String(err)}\n`
    );
    process.exit(1);
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write("[codemend-mcp] Server started. Listening via stdio.\n");
}

main().catch((err) => {
  process.stderr.write(
    `[codemend-mcp] Fatal error: ${err instanceof Error ? err.message : String(err)}\n`
  );
  process.exit(1);
});
