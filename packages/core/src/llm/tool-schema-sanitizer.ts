const UNSUPPORTED_TOOL_SCHEMA_KEYWORDS = new Set([
  "$defs",
  "allOf",
  "anyOf",
  "contains",
  "dependencies",
  "dependentRequired",
  "dependentSchemas",
  "else",
  "if",
  "not",
  "oneOf",
  "patternProperties",
  "propertyNames",
  "then",
  "unevaluatedItems",
  "unevaluatedProperties"
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sanitizeSchemaType(value: unknown, fallback: string): string {
  if (typeof value === "string" && value.trim()) {
    return value;
  }
  if (Array.isArray(value)) {
    const candidate = value.find((item) => typeof item === "string" && item.trim() && item !== "null");
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate;
    }
  }
  return fallback;
}

function sanitizeSchemaRequired(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      continue;
    }
    const trimmed = item.trim();
    if (!trimmed || out.includes(trimmed)) {
      continue;
    }
    out.push(trimmed);
  }
  return out.length > 0 ? out : undefined;
}

export function sanitizeToolSchemaNode(value: unknown, topLevel = false): Record<string, unknown> {
  if (!isRecord(value)) {
    return {
      type: topLevel ? "object" : "object",
      additionalProperties: true,
      properties: {}
    };
  }

  const sanitized: Record<string, unknown> = {};
  const composedBranches: Record<string, unknown>[] = [];

  for (const [key, raw] of Object.entries(value)) {
    if (UNSUPPORTED_TOOL_SCHEMA_KEYWORDS.has(key)) {
      if ((key === "oneOf" || key === "anyOf" || key === "allOf") && Array.isArray(raw)) {
        for (const branch of raw) {
          if (isRecord(branch)) {
            composedBranches.push(branch);
          }
        }
      }
      continue;
    }
    if (key === "properties") {
      if (!isRecord(raw)) {
        continue;
      }
      const properties: Record<string, unknown> = {};
      for (const [propertyName, propertySchema] of Object.entries(raw)) {
        properties[propertyName] = sanitizeToolSchemaNode(propertySchema, false);
      }
      sanitized.properties = properties;
      continue;
    }
    if (key === "items") {
      sanitized.items = Array.isArray(raw)
        ? raw.map((item) => sanitizeToolSchemaNode(item, false))
        : sanitizeToolSchemaNode(raw, false);
      continue;
    }
    if (key === "additionalProperties") {
      sanitized.additionalProperties = isRecord(raw) ? sanitizeToolSchemaNode(raw, false) : raw;
      continue;
    }
    if (key === "required") {
      const required = sanitizeSchemaRequired(raw);
      if (required) {
        sanitized.required = required;
      }
      continue;
    }
    if (key === "type") {
      sanitized.type = sanitizeSchemaType(raw, topLevel ? "object" : "string");
      continue;
    }
    sanitized[key] = raw;
  }

  if (composedBranches.length > 0) {
    for (const branch of composedBranches) {
      const branchSanitized = sanitizeToolSchemaNode(branch, false);
      for (const [branchKey, branchValue] of Object.entries(branchSanitized)) {
        if (branchKey === "properties" && isRecord(branchValue)) {
          const current = isRecord(sanitized.properties) ? sanitized.properties : {};
          sanitized.properties = {
            ...branchValue,
            ...current
          };
          continue;
        }
        if (branchKey === "required") {
          if (!("required" in sanitized)) {
            sanitized.required = branchValue;
          }
          continue;
        }
        if (!(branchKey in sanitized)) {
          sanitized[branchKey] = branchValue;
        }
      }
    }
  }

  if (topLevel) {
    sanitized.type = "object";
    if (!isRecord(sanitized.properties)) {
      sanitized.properties = {};
    }
    if (!("additionalProperties" in sanitized)) {
      sanitized.additionalProperties = true;
    }
    const required = sanitizeSchemaRequired(sanitized.required);
    if (required) {
      sanitized.required = required.filter((item) => item in (sanitized.properties as Record<string, unknown>));
      if ((sanitized.required as string[]).length === 0) {
        delete sanitized.required;
      }
    } else if ("required" in sanitized) {
      delete sanitized.required;
    }
  }

  return sanitized;
}

export function sanitizeFunctionParameters(value: unknown): Record<string, unknown> {
  return sanitizeToolSchemaNode(
    value ?? {
      type: "object",
      additionalProperties: true,
      properties: {}
    },
    true
  );
}
