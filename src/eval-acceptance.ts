import { constants } from "node:fs"
import { lstat, mkdir, open } from "node:fs/promises"
import { dirname, join } from "node:path"
import { randomUUID } from "node:crypto"
import { z } from "zod"
import { canonicalJson, hashJson } from "./canonical-json"
import { digestSchema } from "./identity"
import type { StoreLocation } from "./local-store"

export const acceptanceReservationSchema = z.strictObject({
  schemaVersion: z.literal(1), reservationId: z.uuidv4(), truthDigest: digestSchema,
  configDigest: digestSchema, registryDigest: digestSchema, slots: z.int().min(1).max(8)
})
type Reservation = z.infer<typeof acceptanceReservationSchema>
async function syncDirectory(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try { await file.sync() } finally { await file.close() }
}
async function privateDirectory(path: string) {
  const parent=dirname(path)
  if (parent !== path && !await lstat(parent).catch(error=>{if(error.code === "ENOENT") return null;throw error})) await privateDirectory(parent)
  let created = true
  await mkdir(path, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; created=false })
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0) throw new Error("acceptance reservation directory must be private and regular")
  if (created) await syncDirectory(parent)
}
async function exclusiveJson(path: string, value: unknown) {
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  try { await file.writeFile(canonicalJson(value) + "\n"); await file.sync() } finally { await file.close() }
}
async function directoryFor(location: StoreLocation, truthDigest: string) {
  digestSchema.parse(truthDigest)
  await privateDirectory(location.root)
  const parent = join(location.root,"acceptance-reservations")
  await privateDirectory(parent)
  const directory = join(parent,truthDigest)
  await privateDirectory(directory)
  await syncDirectory(location.root); await syncDirectory(parent)
  return directory
}
function isExists(error: unknown) { return error instanceof Error && "code" in error && error.code === "EEXIST" }
export async function hasAcceptanceReservation(location: StoreLocation, identity: string): Promise<boolean> {
  const path = join(location.root, "acceptance-reservations", digestSchema.parse(identity), "reservation.json")
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const info = await file.stat()
      if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error("invalid reservation file")
      const reservation = acceptanceReservationSchema.parse(JSON.parse(await file.readFile("utf8")))
      if (reservation.truthDigest !== identity) throw new Error("acceptance reservation binding mismatch")
      return true
    } finally { await file.close() }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false
    throw error
  }
}
export async function reserveAcceptance(input: {
  location: StoreLocation; truthDigest: string; configDigest: string; registryDigest: string; slots: number; previouslyObserved: boolean
}) {
  if (input.previouslyObserved) throw new Error("acceptance truth is previously observed")
  const reservation = acceptanceReservationSchema.parse({schemaVersion:1,reservationId:randomUUID(),truthDigest:input.truthDigest,configDigest:input.configDigest,registryDigest:input.registryDigest,slots:input.slots})
  const directory = await directoryFor(input.location,reservation.truthDigest)
  try { await exclusiveJson(join(directory,"reservation.json"),reservation) }
  catch(error) { if (isExists(error)) throw new Error("acceptance truth is already reserved"); throw error }
  await syncDirectory(directory)
  return { reservationId:reservation.reservationId, exposureReceipt:hashJson(reservation), slots:reservation.slots }
}
export async function claimAcceptance(input: {
  location: StoreLocation; truthDigest: string; configDigest: string; registryDigest: string; previouslyObserved: boolean; reservationId?: string
}) {
  const previous = { acceptance:"previously-observed" as const, exposureReceipt:null }
  if (!input.reservationId) {
    if (input.previouslyObserved) return previous
    try { const reserved = await reserveAcceptance({...input,slots:1}); input = {...input,reservationId:reserved.reservationId} }
    catch(error) { if (error instanceof Error && error.message === "acceptance truth is already reserved") return previous; throw error }
  }
  z.uuidv4().parse(input.reservationId)
  const directory = await directoryFor(input.location,input.truthDigest)
  const file = await open(join(directory,"reservation.json"),constants.O_RDONLY | constants.O_NOFOLLOW)
  let reservation: Reservation
  try { const info = await file.stat(); if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error("invalid reservation file"); reservation = acceptanceReservationSchema.parse(JSON.parse(await file.readFile("utf8"))) } finally { await file.close() }
  if (reservation.reservationId !== input.reservationId || reservation.truthDigest !== input.truthDigest || reservation.configDigest !== input.configDigest || reservation.registryDigest !== input.registryDigest) throw new Error("acceptance reservation binding mismatch")
  for (let slot=1;slot<=reservation.slots;slot++) {
    try { await exclusiveJson(join(directory,`slot-${slot}.json`),{reservationId:reservation.reservationId,slot}); await syncDirectory(directory); return {acceptance:"first-observation" as const,exposureReceipt:hashJson(reservation)} }
    catch(error) { if (!isExists(error)) throw error }
  }
  throw new Error("acceptance reservation has no unclaimed slots")
}
