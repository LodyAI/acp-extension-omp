import type { PlanUpdate, PlanRemoved } from "acp-sdk-preview/experimental/v2";
import { z } from "zod";
const task = z.object({
  content: z.string().min(1),
  status: z.enum(["pending", "in_progress", "completed", "abandoned"]),
});
const phases = z.array(z.object({ name: z.string(), tasks: z.array(task) }));
const result = z.object({
  toolName: z.literal("todo"),
  toolCallId: z.string().min(1),
  isError: z.literal(false),
  details: z.object({
    op: z.enum(["init", "append", "start", "done", "drop", "rm"]),
    storage: z.literal("session"),
    phases,
    uncommitted: z.never().optional(),
  }),
});
export type PlanEvent =
  | (PlanUpdate & { sessionUpdate: "plan_update" })
  | (PlanRemoved & { sessionUpdate: "plan_removed" });

// The first committed non-empty snapshot after a clear owns the list.
// Native task names, indices and text can all change on replacement.
export class Plans {
  private planId?: string;
  private previous?: string;
  tool(value: unknown) {
    const parsed = result.safeParse(value);
    if (parsed.success) return this.replace("tool:" + parsed.data.toolCallId, parsed.data.details.phases);
  }
  edit(entryId: unknown, value: unknown) {
    const parsed = phases.safeParse(value);
    if (parsed.success && typeof entryId === "string" && entryId)
      return this.replace("edit:" + entryId, parsed.data);
  }
  private replace(anchor: string, snapshot: z.infer<typeof phases>): PlanEvent | undefined {
    const entries = snapshot.flatMap((phase) =>
      phase.tasks.map((item) => ({
        content: phase.name ? phase.name + ": " + item.content : item.content,
        priority: "medium" as const,
        status: item.status === "abandoned" ? ("cancelled" as const) : item.status,
      })),
    );
    if (!entries.length) {
      const planId = this.planId;
      this.planId = undefined;
      this.previous = undefined;
      if (planId) return { sessionUpdate: "plan_removed", planId };
      return;
    }
    const fingerprint = JSON.stringify(entries);
    if (this.previous === fingerprint) return;
    this.previous = fingerprint;
    this.planId ??= "todo:" + anchor;
    return { sessionUpdate: "plan_update", plan: { type: "items", planId: this.planId, entries } };
  }
}
