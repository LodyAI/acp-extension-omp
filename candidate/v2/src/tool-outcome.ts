import { z } from "zod";

const id = z.string().min(1);
const jobDetails = z.object({
  async: z.object({
    state: z.enum(["running", "failed", "cancelled", "completed"]),
    type: id.optional(),
    jobId: id.optional(),
    jobIds: z.array(id).min(1).optional(),
    wakeOf: id.optional(),
  }),
  exitCode: z.number().int().optional(),
});
type Job = z.infer<typeof jobDetails>;
type Status = Job["async"]["state"];
export type ToolOutcome = {
  status: Status | undefined;
  job?: Job;
  inlineFailed: boolean;
  pendingFailure?: "failed" | "cancelled";
};

/** A later turn has its own native id. Only OMP's registered wake sink can
 * link it back to the original job. Do not infer ancestry from a suffix. */
export function belongsTo(original: Set<string>, job?: Job): boolean {
  const { jobId, jobIds, wakeOf } = job?.async ?? {};
  const owner = wakeOf ?? jobId;
  return (
    !!owner &&
    original.has(owner) &&
    (!jobIds || (jobIds.length === original.size && jobIds.every((id) => original.has(id))))
  );
}
const progress = z.object({ progress: z.array(z.object({ status: id })) });

/** OMP task.batch combines two independent results. isError belongs to the
 * blocking subset, async.state aggregates the detached subset. An inline
 * failure survives a later successful job, without ending running siblings. */
export function toolOutcome(name: string, isError: unknown, details: unknown, inlineFailed = false): ToolOutcome {
  const job = jobDetails.safeParse(details);
  const failed = inlineFailed || isError === true;
  if (!job.success) {
    if (typeof details === "object" && details && "async" in details) throw new Error("Malformed job state");
    return { status: failed ? "failed" : isError === false ? "completed" : undefined, inlineFailed: failed };
  }
  const { state, type, jobId, jobIds, wakeOf } = job.data.async;
  if (type && type !== name) throw new Error("Wrong job kind");
  if (wakeOf && (!jobId || type !== "task")) throw new Error("Missing wake identity");
  if (jobIds && (!jobId || !jobIds.includes(wakeOf ?? jobId) || new Set(jobIds).size !== jobIds.length))
    throw new Error("Wrong job group");
  if (failed && name !== "task" && (state === "completed" || state === "running"))
    throw new Error("Ambiguous job status");
  const rows = name === "task" ? progress.safeParse(details).data?.progress : undefined;
  // An unscheduled spawn has a progress row but no job-manager row. OMP
  // also folds aborted into failed. A genuine failure takes precedence.
  const pendingFailure = rows?.some((r) => r.status === "failed")
    ? "failed"
    : rows?.some((r) => r.status === "aborted")
      ? "cancelled"
      : undefined;
  let status = state;
  if (name === "task" && state !== "running") {
    if (failed) status = "failed";
    else if (state === "failed" && pendingFailure === "cancelled") status = "cancelled";
  }
  return {
    status,
    pendingFailure,
    job: job.data,
    inlineFailed: failed,
  };
}
