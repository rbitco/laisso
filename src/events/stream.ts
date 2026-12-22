import type { LaissoEvent } from "./event.ts";

/** How many Events one listener may have waiting to be written before it is skipped for new ones. */
export const LISTENER_BACKLOG = 256;

/**
 * Where Events are announced and heard (CONTEXT.md: Event). An Event is told once, to the listeners there at that
 * moment, and never kept. A listener that throws is dropped from that one Event, never the write that caused it.
 * It sits beside the dashboard's Changes and replaces nothing.
 */
export class EventStream {
  private listeners = new Set<(event: LaissoEvent) => void>();
  private closers = new Set<() => void>();
  private closed = false;

  announce(event: LaissoEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A broken listener must not fail the write that announced the Event.
      }
    }
  }

  /** Listen until the returned function is called, or until `close`, which calls `onClose`. */
  subscribe(listener: (event: LaissoEvent) => void, onClose: () => void = () => undefined): () => void {
    if (this.closed) {
      onClose();
      return () => undefined;
    }
    this.listeners.add(listener);
    this.closers.add(onClose);
    return () => {
      this.listeners.delete(listener);
      this.closers.delete(onClose);
    };
  }

  /** Shutdown: every listener is told to finish, so open streams do not hold the server open. */
  close(): void {
    this.closed = true;
    const closers = [...this.closers];
    this.listeners.clear();
    this.closers.clear();
    for (const close of closers) close();
  }
}

/**
 * Write Events one after another with `write`, which may be slow; while `LISTENER_BACKLOG` are waiting, a new one is
 * skipped rather than queued, so a listener that falls behind costs Laisso nothing. `failed` hears the first error.
 */
export function inOrder(write: (event: LaissoEvent) => Promise<void>, failed: (error: unknown) => void): (event: LaissoEvent) => void {
  let chain = Promise.resolve();
  let waiting = 0;
  let broken = false;
  return (event) => {
    if (broken || waiting >= LISTENER_BACKLOG) return;
    waiting++;
    chain = chain
      .then(() => (broken ? undefined : write(event)))
      .catch((error: unknown) => {
        if (!broken) failed(error);
        broken = true;
      })
      .finally(() => {
        waiting--;
      });
  };
}
