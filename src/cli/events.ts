import { createClient, NotRunning } from "./client.ts";

export interface EventsOptions {
  portFlag?: number;
  /** Only these Tickets (id, short id or reference), kinds and Stages; each list is any-of, and all must match. */
  tickets: string[];
  kinds: string[];
  stages: string[];
  /** Only these PRs' Events: URL, owner/repo#N, #N or N. */
  prs?: string[];
}

/**
 * `laisso events`: print each Event (CONTEXT.md: Event) as one JSON line, as it happens, until Laisso stops. Live only:
 * nothing from before it connected, and no reconnect: when Laisso stops it exits 1, and retrying is the caller's call.
 * Experimental (LASSO-269): the format may change between minor releases; each Event carries its version.
 */
export async function events(opts: EventsOptions): Promise<number> {
  const client = createClient(opts.portFlag);
  let res: Response;
  try {
    const query = new URLSearchParams([...opts.tickets.map((t) => ["ticket", t]), ...opts.kinds.map((k) => ["kind", k]), ...opts.stages.map((s) => ["stage", s]), ...(opts.prs ?? []).map((p) => ["pr", p])]).toString();
    res = await fetch(`${client.url}/api/event-stream${query ? `?${query}` : ""}`, { headers: { accept: "text/event-stream" } });
    if (!res.headers.has("x-laisso-version")) throw new NotRunning();
  } catch {
    console.error(new NotRunning().message);
    return 1;
  }
  if (!res.ok || !res.body) {
    const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
    console.error(typeof body?.error === "string" ? body.error : `${res.status} /api/event-stream`);
    return 1;
  }
  // A reader that stopped reading (`| head`) is a finish, not a failure.
  let closed = false;
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EPIPE") closed = true;
    else throw error;
  });
  try {
    for await (const message of serverSentEvents(res.body)) {
      if (closed) return 0;
      if (message.event === "hello") console.error(`listening for Events at ${client.url} (format ${(JSON.parse(message.data) as { version: number }).version})`);
      else process.stdout.write(message.data + "\n");
    }
  } catch {
    // The connection dropped mid-read: Laisso went away.
  }
  if (closed) return 0;
  console.error("laisso stopped");
  return 1;
}

/** The messages of a Server-Sent Events body, as they arrive: each one's event name and data, comments skipped. */
export async function* serverSentEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<{ event: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n?/g, "\n");
    let end: number;
    while ((end = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      let event = "message";
      const data: string[] = [];
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
      if (data.length) yield { event, data: data.join("\n") };
    }
  }
}
