import type {
  ClientCapabilities, CreateElicitationRequest, CreateElicitationResponse, ElicitationPropertySchema,
} from "@agentclientprotocol/sdk";
import type { LodyElicitationMeta, LodyElicitationOption } from "acp-extension-core";
import { z } from "zod";

export type FormHost = {
  core: boolean;
  request(params: CreateElicitationRequest, signal: AbortSignal): Promise<CreateElicitationResponse>;
};

export function formHost(capabilities: ClientCapabilities | undefined, request: FormHost["request"]): FormHost | undefined {
  if (!capabilities?.elicitation?.form) return;
  const core = z.object({ elicitation: z.object({ version: z.literal(1) }) }).safeParse(capabilities._meta?.lody).success;
  return { core, request };
}

const text = z.string().refine((s) => !!s.trim());
const option = z.strictObject({ label: text, description: z.string().optional(), preview: z.string().optional() });
const question = z.strictObject({
  id: text, question: text, header: z.string().optional(), options: z.array(option),
  multi: z.boolean().optional(), recommended: z.number().int().nonnegative().optional(),
});
const common = {
  type: z.literal("extension_ui_request"), id: text, sessionId: text.optional(), sessionFile: text.optional(),
  timeout: z.number().int().positive().max(2_147_483_647).optional(),
};
const dialog = z.discriminatedUnion("method", [
  z.strictObject({ ...common, method: z.literal("ask"), questions: z.array(question).min(1) }),
  z.strictObject({
    ...common, method: z.literal("select"), approval: z.literal(false).optional(), title: text,
    options: z.array(text).min(1), optionDetails: z.array(z.strictObject({ description: z.string().optional() })).optional(),
    initialIndex: z.number().int().nonnegative().optional(),
  }),
  z.strictObject({ ...common, method: z.literal("confirm"), title: text, message: z.string() }),
  z.strictObject({ ...common, method: z.literal("input"), title: text, placeholder: z.string().optional(), secret: z.boolean().optional() }),
  z.strictObject({ ...common, method: z.literal("editor"), title: text, prefill: z.string().optional(), promptStyle: z.boolean().optional() }),
]);

type Answer = { id: string; selectedOptions: string[]; customInput?: string };
export type FormReply = { value: string } | { confirmed: boolean } | { answers: Answer[] } | { cancelled: true };
type Field = {
  key: string; nativeId: string; title: string; description: string; options: LodyElicitationOption[];
  multi?: boolean; custom?: string; secret?: boolean; prefill?: string;
};
const cancelled = { cancelled: true } as const;
const meta = (details: Omit<LodyElicitationMeta, "version">) =>
  ({ lody: { elicitation: { version: 1, ...details } satisfies LodyElicitationMeta } });

function fieldsOf(d: z.infer<typeof dialog>, core: boolean): Field[] | undefined {
  if (d.method === "ask") {
    if (!core || new Set(d.questions.map((q) => q.id)).size !== d.questions.length ||
      d.questions.some((q) => q.recommended !== undefined && q.recommended >= q.options.length)) return;
    // Synthetic property names preserve source order and keep native ids out of object keys.
    return d.questions.map((q, i) => ({
      key: "question_" + i, nativeId: q.id, title: q.header || q.question, description: q.question,
      options: q.options, multi: !!q.multi && !!q.options.length, custom: q.options.length ? "custom_" + i : undefined,
    }));
  }
  const field = { key: "answer", nativeId: "answer", title: d.title, description: d.title };
  switch (d.method) {
    case "select":
      if ((d.optionDetails && d.optionDetails.length !== d.options.length) ||
        (d.initialIndex !== undefined && d.initialIndex >= d.options.length)) return;
      return [{ ...field, options: d.options.map((label, i) => ({ label, ...d.optionDetails?.[i] })) }];
    case "confirm":
      return [{ ...field, description: d.message || d.title, options: [{ label: "Yes" }, { label: "No" }] }];
    case "input":
      if (d.secret && !core) return;
      return [{ ...field, options: [], secret: d.secret, description: d.placeholder ? d.title + "\n" + d.placeholder : d.title }];
    case "editor":
      return [{ ...field, options: [], prefill: d.prefill }];
  }
}

function answerFor(f: Field, content: Record<string, unknown>): Answer | undefined {
  const value = Object.hasOwn(content, f.key) ? content[f.key] : undefined;
  const custom = f.custom && Object.hasOwn(content, f.custom) ? content[f.custom] : undefined;
  if (custom !== undefined) {
    if (value !== undefined || typeof custom !== "string" || !custom.trim()) return;
    return { id: f.nativeId, selectedOptions: [], customInput: custom };
  }
  if (!f.options.length) {
    if (typeof value !== "string") return;
    return { id: f.nativeId, selectedOptions: [], customInput: value };
  }
  const selected = f.multi ? value : [value];
  if (!Array.isArray(selected) || !selected.length || new Set(selected).size !== selected.length ||
    selected.some((s) => !f.options.some((o) => o.label === s))) return;
  return { id: f.nativeId, selectedOptions: selected };
}

/** A form only answers the original dialog. Neither HTML nor a provider's default answer is executed. */
export function prepareForm(frame: Record<string, unknown>, sessionId: string, host: FormHost, askEnabled: boolean) {
  const parsed = dialog.safeParse(frame);
  if (!parsed.success) return;
  const d = parsed.data;
  if (d.method === "ask" && !askEnabled) return;
  const fields = fieldsOf(d, host.core);
  if (!fields) return;
  const properties: Record<string, ElicitationPropertySchema> = {};
  const required: string[] = [];
  for (const field of fields) {
    const { key, title, description, options, multi, custom } = field;
    if (new Set(options.map((o) => o.label.trim())).size !== options.length) return;
    const choices = options.map(({ label, description, preview }) => ({
      const: label, title: label, ...(description ? { description } : {}),
      ...(host.core && preview ? { _meta: meta({ preview }) } : {}),
    }));
    properties[key] = multi
      ? { type: "array", title, description, minItems: 1, items: { anyOf: choices } }
      : { type: "string", title, description, ...(choices.length ? { oneOf: choices } : {}),
          ...(field.secret ? { _meta: meta({ secret: true }) } : {}),
          ...(field.prefill !== undefined ? { default: field.prefill } : {}) };
    if (custom) properties[custom] = { type: "string", title: "Other", _meta: meta({ customAnswerFor: key }) };
    else required.push(key);
  }
  const request: CreateElicitationRequest = {
    sessionId, mode: "form", message: d.method === "ask" ? fields[0].description :
      d.method === "confirm" && d.message ? d.title + "\n" + d.message : d.title,
    requestedSchema: { type: "object", properties, required },
    ...(host.core ? { _meta: meta({}) } : {}),
  };
  return {
    timeout: d.timeout,
    async ask(signal: AbortSignal): Promise<FormReply> {
      const result = await host.request(request, signal);
      if (result.action !== "accept") return cancelled;
      const content = result.content;
      if (!content || typeof content !== "object" || Array.isArray(content) ||
        Object.keys(content).some((key) => !Object.hasOwn(properties, key))) return cancelled;
      const answers: Answer[] = [];
      for (const field of fields) {
        const answer = answerFor(field, content as Record<string, unknown>);
        if (!answer || (d.method === "ask" && !answer.selectedOptions.length && !answer.customInput?.trim())) return cancelled;
        answers.push(answer);
      }
      if (d.method === "ask") return { answers };
      if (d.method === "confirm") return { confirmed: answers[0].selectedOptions[0] === "Yes" };
      return { value: answers[0].customInput ?? answers[0].selectedOptions[0] };
    },
  };
}
