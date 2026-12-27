// OMP 19.8.14 stdout framing. This negotiation has no effect on ACP capabilities.
export type Frame = Record<string, unknown> & { type: string };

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
  if (!value || typeof value.type !== "string" || !value.type || value.type === "rpc_frame_error") {
    throw new Error("Invalid OMP frame");
  }
  return value;
}

type Parts = { id: string; count: number; next: number; written: number; bytes: Buffer };

export class RpcFrames {
  private phase: "ready" | "negotiating" | "v2" = "ready";
  private readonly line = Buffer.allocUnsafe(MAX_LINE);
  private used = 0;
  private parts?: Parts;

  constructor(private readonly negotiationId: string) {}

  *read(input: Buffer): Generator<Frame> {
    for (let start = 0; start < input.length;) {
      const newline = input.indexOf(10, start);
      const end = newline === -1 ? input.length : newline;
      if (this.used + end - start >= MAX_LINE) throw new Error("OMP line too large");
      this.used += input.copy(this.line, this.used, start, end);
      if (newline === -1) return;
      const frame = this.consume(parse(this.line.subarray(0, this.used)));
      this.used = 0;
      start = end + 1;
      if (frame) yield frame;
    }
  }

  end(): void {
    if (this.used || this.parts) throw new Error("Truncated OMP frame");
    if (this.phase !== "v2") throw new Error("Incomplete OMP negotiation");
  }

  private consume(frame: Frame): Frame | undefined {
    if (this.phase === "ready" || frame.type === "ready") {
      if (
        this.phase !== "ready" ||
        frame.type !== "ready" ||
        frame.protocolVersion !== 1 ||
        !Array.isArray(frame.supportedProtocolVersions) ||
        !frame.supportedProtocolVersions.includes(2) ||
        frame.maxFrameBytes !== MAX_LINE ||
        frame.maxReassembledFrameBytes !== MAX_FRAME
      ) {
        throw new Error("Unsupported OMP transport");
      }
      this.phase = "negotiating";
    } else if (frame.type === "response" && frame.id === this.negotiationId) {
      const data = frame.data as { protocolVersion?: unknown } | undefined;
      if (
        this.phase !== "negotiating" ||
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
      typeof count !== "number" ||
      !Number.isInteger(count) ||
      count < 2 ||
      count > MAX_FRAME / MAX_PART ||
      typeof byteLength !== "number" ||
      !Number.isInteger(byteLength) ||
      byteLength < MAX_LINE ||
      byteLength > count * MAX_PART ||
      index !== (this.parts?.next ?? 0) ||
      typeof data !== "string" ||
      !data.length ||
      data.length > 4 * Math.ceil(MAX_PART / 3)
    ) {
      throw new Error("Invalid OMP chunk header");
    }
    const payload = Buffer.from(data, "base64");
    if (payload.length > MAX_PART || payload.toString("base64") !== data) throw new Error("Invalid OMP chunk data");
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
    const result = parse(parts.bytes);
    if (result.type === "rpc_chunk" || result.type === "ready" || result.id === this.negotiationId) {
      throw new Error("Invalid OMP chunk envelope");
    }
    return result;
  }
}
