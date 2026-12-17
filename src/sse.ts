/**
 * Minimal Server-Sent Events parser (the Horizon stream's framing): feed it
 * text chunks as they arrive, get back complete messages. `data` lines of one
 * message are joined with `\n`; comments and `retry` are skipped.
 */
export interface SseMessage {
  id: string | null;
  event: string | null;
  data: string;
}

export class SseParser {
  private buffer = '';
  private data: string[] = [];
  private id: string | null = null;
  private event: string | null = null;

  push(chunk: string): SseMessage[] {
    this.buffer += chunk;
    const out: SseMessage[] = [];
    let nl: number;
    while ((nl = this.buffer.search(/\r\n|\n|\r/)) >= 0) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + (this.buffer.startsWith('\r\n', nl) ? 2 : 1));
      if (line === '') {
        if (this.data.length) out.push({ id: this.id, event: this.event, data: this.data.join('\n') });
        this.data = [];
        this.event = null;
        continue;
      }
      if (line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'data') this.data.push(value);
      else if (field === 'id') this.id = value;
      else if (field === 'event') this.event = value;
    }
    // A runaway line without a newline is not an event stream: drop it.
    if (this.buffer.length > 1_000_000) this.buffer = '';
    return out;
  }
}

/** A Horizon stream message -> the payment record it carries, or null (hello, byebye, other). */
export function horizonStreamRecord(m: SseMessage): any | null {
  if (!m.data || m.data === '"hello"' || m.data === '"byebye"') return null;
  try {
    const v = JSON.parse(m.data);
    return v && typeof v === 'object' && (v.paging_token || v.id) ? v : null;
  } catch {
    return null;
  }
}
