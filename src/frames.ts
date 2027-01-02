// Adapted from #27 (98a4106). Only OMP stdout changes framing. ACP negotiation is independent.
export type Frame = Record<string, unknown> & { type: string };

// Presence alone disqualifies a root event, even if the child identifier is malformed.
export function isChildFrame(frame: Record<string, unknown>): boolean {
  return "parentToolCallId" in frame || "subagentId" in frame || "parentTaskId" in frame;
}

const MAX_LINE = 1 << 20;
const MAX_FRAME = 64 << 20;
const MAX_PART = 256 << 10;
const utf8 = new TextDecoder("utf-8", { fatal: true });

function parse(bytes: Uint8Array): Frame {
  let value;
  try {
    value = JSON.parse(utf8.decode(bytes));
  } catch {
    // JSON.parse errors can contain model text or credentials.
    throw new Error("Malformed OMP frame");
  }
  // These two loss markers revoke subagent access or mark incomplete output in the owning projection.
  if (!value || typeof value.type !== "string" || !value.type || (value.type === "rpc_frame_error" &&
    value.originalType !== "subagent_event" && value.originalType !== "subagent_lifecycle")) {
    throw new Error("Invalid OMP frame");
  }
  return value;
}

type Parts = { id: string; count: number; next: number; written: number; bytes: Buffer };

export class RpcFrames {
  private phase: "ready" | "v1" | "negotiating" | "v2" = "ready";
  private readonly line = Buffer.allocUnsafe(MAX_LINE);
  private used = 0;
  private parts?: Parts;
  // Backpressure can reorder or skip chunk IDs. Correlate by value, never by a counter.
  private readonly recent = new Set<string>();

  constructor(private readonly negotiationId: string) {}

  get chunked(): boolean { return this.phase === "v2"; }
  get negotiating(): boolean { return this.phase === "negotiating"; }
  get incomplete(): boolean { return this.used !== 0 || this.parts !== undefined; }

  *read(bytes: Uint8Array): Generator<Frame> {
    const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let start = 0; start < input.length;) {
      const newline = input.indexOf(10, start);
      const end = newline === -1 ? input.length : newline;
      if (this.used + end - start >= MAX_LINE) throw new Error("OMP line too large");
      this.used += input.copy(this.line, this.used, start, end);
      if (newline === -1) return;
      if (!this.used && !this.parts) { start = end + 1; continue; }
      const frame = this.consume(parse(this.line.subarray(0, this.used)));
      this.used = 0;
      start = end + 1;
      if (frame) yield frame;
    }
  }

  discard(): void {
    this.parts = undefined;
    this.used = 0;
    this.recent.clear();
  }

  end(): void {
    if (this.used || this.parts) throw new Error("Truncated OMP frame");
    if (this.negotiating) throw new Error("Incomplete OMP negotiation");
  }

  private consume(frame: Frame): Frame | undefined {
    // The first response commits a non-advertising peer to JSONL. A late ready cannot
    // introduce a command gate behind an already-established session or reorder Stop.
    if (this.phase === "ready" && frame.type === "response") this.phase = "v1";
    if (frame.type === "ready") {
      if (this.phase !== "ready" || (frame.protocolVersion !== undefined && frame.protocolVersion !== 1)) {
        throw new Error("Unsupported OMP transport");
      }
      this.phase = frame.protocolVersion === 1 && Array.isArray(frame.supportedProtocolVersions) &&
        frame.supportedProtocolVersions.includes(2) && frame.maxFrameBytes === MAX_LINE &&
        frame.maxReassembledFrameBytes === MAX_FRAME ? "negotiating" : "v1";
    } else if (frame.type === "response" && (frame.id === this.negotiationId || frame.command === "negotiate_protocol")) {
      const data = frame.data as { protocolVersion?: unknown } | undefined;
      if (
        this.phase !== "negotiating" ||
        frame.id !== this.negotiationId || frame.error !== undefined ||
        frame.command !== "negotiate_protocol" ||
        frame.success !== true ||
        data?.protocolVersion !== 2
      )
        throw new Error("Invalid OMP negotiation");
      this.phase = "v2";
    }
    if (frame.type !== "rpc_chunk") {
      if (this.parts) throw new Error("Interrupted OMP chunks");
      return frame;
    }

    const { chunkId, index, count, byteLength, data } = frame;
    if (
      this.phase !== "v2" ||
      typeof chunkId !== "string" ||
      !chunkId ||
      chunkId.length > 128 ||
      this.recent.has(chunkId) ||
      typeof count !== "number" ||
      !Number.isInteger(count) ||
      count < 2 ||
      count > MAX_FRAME / MAX_PART ||
      typeof byteLength !== "number" ||
      !Number.isInteger(byteLength) ||
      byteLength < MAX_LINE ||
      count !== Math.ceil(byteLength / MAX_PART) ||
      index !== (this.parts?.next ?? 0) ||
      typeof data !== "string" ||
      !data.length ||
      data.length > 4 * Math.ceil(MAX_PART / 3)
    ) {
      throw new Error("Invalid OMP chunk header");
    }
    const payload = Buffer.from(data, "base64");
    if (payload.length !== Math.min(MAX_PART, byteLength - Number(index) * MAX_PART) ||
      payload.toString("base64") !== data) throw new Error("Invalid OMP chunk data");
    const parts = (this.parts ??= {
      id: chunkId,
      count,
      next: 0,
      written: 0,
      bytes: Buffer.allocUnsafe(byteLength),
    });
    if (
      parts.id !== chunkId ||
      parts.count !== count ||
      parts.bytes.length !== byteLength ||
      parts.written + payload.length > byteLength
    )
      throw new Error("Inconsistent OMP chunks");
    parts.written += payload.copy(parts.bytes, parts.written);
    if (++parts.next < count) return;
    if (parts.written !== byteLength) throw new Error("Incomplete OMP chunks");
    this.parts = undefined;
    this.recent.add(chunkId);
    if (this.recent.size > 256) this.recent.delete(this.recent.values().next().value!);
    const result = parse(parts.bytes);
    if (result.type === "rpc_chunk" || result.type === "ready" || result.id === this.negotiationId ||
      (result.type === "response" && result.command === "negotiate_protocol")) {
      throw new Error("Invalid OMP chunk envelope");
    }
    return result;
  }
}
