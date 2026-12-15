const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";

interface GeminiPrompt {
  apiKey: string;
  prompt: string;
  jsonMode?: boolean;
  responseJsonSchema?: Record<string, unknown>;
  temperature?: number;
  maxOutputTokens?: number;
}

export function requestGemini(model: string, params: GeminiPrompt, timeoutMs: number): Promise<Response> {
  const interactions = /^gemini-4-/.test(model);
  const structured = params.jsonMode || Boolean(params.responseJsonSchema);
  const headers: Record<string, string> = { "Content-Type": "application/json", "x-goog-api-key": params.apiKey };
  if (interactions) headers["Api-Revision"] = "2026-05-20";
  const body = interactions ? {
    model, input: params.prompt, store: false,
    generation_config: { thinking_level: "low", ...(params.maxOutputTokens ? { max_output_tokens: params.maxOutputTokens } : {}) },
    ...(structured ? { response_format: { type: "text", mime_type: "application/json", schema: params.responseJsonSchema } } : {}),
  } : {
    contents: [{ role: "user", parts: [{ text: params.prompt }] }],
    generationConfig: {
      ...(structured ? { responseMimeType: "application/json" } : {}),
      ...(params.responseJsonSchema ? { responseJsonSchema: params.responseJsonSchema } : {}),
      temperature: params.temperature ?? 0.2,
      ...(params.maxOutputTokens ? { maxOutputTokens: params.maxOutputTokens } : {}),
    },
  };
  const path = interactions ? "interactions" : `models/${encodeURIComponent(model)}:generateContent`;
  return fetch(`${GEMINI_BASE}/${path}`, {
    method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
  });
}

export async function readGeminiText(response: Response, model: string): Promise<string> {
  if (/^gemini-4-/.test(model)) {
    const data = await response.json() as { status?: string; steps?: Array<{ type: string; content?: Array<{ type: string; text?: string }> }> };
    if (data.status !== "completed") return "";
    return (data.steps ?? []).filter((step) => step.type === "model_output")
      .flatMap((step) => step.content ?? []).filter((part) => part.type === "text").map((part) => part.text ?? "").join("").trim();
  }
  const data = await response.json() as { candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ text?: string; thought?: boolean }> } }> };
  const candidate = data.candidates?.[0];
  if (!candidate || (candidate.finishReason && candidate.finishReason !== "STOP")) return "";
  return (candidate.content?.parts ?? []).filter((part) => !part.thought).map((part) => part.text ?? "").join("").trim();
}
