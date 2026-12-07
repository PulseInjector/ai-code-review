import type { RuntimeHost } from "./opencode-v227"

export async function openSessionEventBus(host: Pick<RuntimeHost, "events">) {
  const controller = new AbortController()
  const ready = Promise.withResolvers<void>()
  const waiters = new Map<string, Set<() => void>>()
  const wake = (id: string) => {
    for (const resolve of [...waiters.get(id) ?? []]) resolve()
  }
  const task = (async () => {
    try {
      for await (const event of host.events.subscribe({
        types: ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.status"],
        signal: controller.signal,
      })) {
        if (event.type === "server.connected") ready.resolve()
        else wake(event.data.sessionID)
      }
    } catch { /* Durable message polling remains available when the event stream closes. */ }
    finally {
      ready.resolve()
      for (const id of waiters.keys()) wake(id)
    }
  })()
  await ready.promise
  return {
    wait(sessionId: string, signal: AbortSignal): Promise<void> {
      return new Promise((resolve) => {
        const listeners = waiters.get(sessionId) ?? new Set<() => void>()
        waiters.set(sessionId, listeners)
        const finish = () => {
          clearTimeout(timer)
          signal.removeEventListener("abort", finish)
          listeners.delete(finish)
          if (!listeners.size) waiters.delete(sessionId)
          resolve()
        }
        const timer = setTimeout(finish, 1_000)
        listeners.add(finish)
        signal.addEventListener("abort", finish, { once: true })
        if (signal.aborted) finish()
      })
    },
    async close() { controller.abort(); await task },
  }
}
export type SessionEventBus = Awaited<ReturnType<typeof openSessionEventBus>>
