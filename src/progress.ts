export type ProgressEvent = {
  runId: string
  sequence: number
  at: string
  phase: "capture" | "preparation" | "initialization" | "discovery" | "verification" | "cleanup" | "handoff" | "publish"
  event: "start" | "progress" | "end" | "failure"
  changedFilesIncluded: number | null
  changedFilesTotal: number | null
  candidatesDiscovered: number | null
  candidatesVerified: number | null
  remainingMs: number
  runUrl: string | null
}

export type ProgressSink = (event: ProgressEvent) => void
