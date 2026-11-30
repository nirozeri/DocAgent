import type { ApiDoc, ApiEndpoint, ParsedFile } from "../models/index.js";

const ROUTE_PATTERNS = [
  // Express/Fastify: app.get("/path", handler) or router.post(...)
  /(?:app|router)\.(get|post|put|delete|patch)\s*\(\s*["'`]([^"'`]+)["'`]/g,
  // Decorator-based: @Get("/path"), @Post("/path")
  /@(Get|Post|Put|Delete|Patch)\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g,
  // Flask: @app.route("/path", methods=["GET"])
  /@app\.route\s*\(\s*["'`]([^"'`]+)["'`](?:.*?methods\s*=\s*\[["'`](\w+)["'`])?/g,
  // Spring: @GetMapping("/path"), @PostMapping("/path")
  /@(Get|Post|Put|Delete|Patch)Mapping\s*\(\s*(?:value\s*=\s*)?["'`]([^"'`]+)["'`]\s*\)/g,
];

export function executeApiPass(parsedFiles: ParsedFile[]): ApiDoc | undefined {
  const endpoints: ApiEndpoint[] = [];

  for (const file of parsedFiles) {
    const fileEndpoints = extractEndpoints(file);
    endpoints.push(...fileEndpoints);
  }

  if (endpoints.length === 0) return undefined;
  return { endpoints };
}

function extractEndpoints(file: ParsedFile): ApiEndpoint[] {
  const endpoints: ApiEndpoint[] = [];

  // Search in function bodies and raw source via comments
  const allText = [
    ...file.functions.map((f) => f.body),
    ...file.classes.flatMap((c) => c.methods.map((m) => m.body)),
  ].join("\n");

  for (const pattern of ROUTE_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(allText)) !== null) {
      const method = (match[1] ?? "GET").toUpperCase();
      const routePath = match[2] ?? "/";

      endpoints.push({
        method,
        path: routePath,
        description: `${method} ${routePath}`,
        params: extractPathParams(routePath),
        example: `curl -X ${method} ${routePath}`,
      });
    }
  }

  // Check for GraphQL schema files
  if (file.path.endsWith(".graphql") || file.path.endsWith(".gql")) {
    endpoints.push({
      method: "GRAPHQL",
      path: file.path,
      description: `GraphQL schema: ${file.path}`,
      params: [],
    });
  }

  // Check for proto files
  if (file.path.endsWith(".proto")) {
    endpoints.push({
      method: "GRPC",
      path: file.path,
      description: `gRPC service definition: ${file.path}`,
      params: [],
    });
  }

  return endpoints;
}

function extractPathParams(routePath: string): string[] {
  const params: string[] = [];
  const matches = routePath.matchAll(/:(\w+)|{(\w+)}/g);
  for (const m of matches) {
    params.push(m[1] ?? m[2] ?? "");
  }
  return params;
}
