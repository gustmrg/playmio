import { test } from "node:test"
import assert from "node:assert/strict"
import type { Library, Preferences, PreferencesUpdate } from "./types.ts"
import {
  applyPreferencesPatch, diffPreferences, pendingPatch, receiveDiscover, receiveLibrary, receiveMoves, receivePreferences, remapTrackIds,
  saveFailed, saveFinished, saveStarted, type ClientLibrary,
} from "./preferences.ts"

const library = (value: Partial<Library> = {}): Library => ({
  tracks: [], liked: ["a", "b"], recent: ["a", "b", "c"], tagEdits: { a: { album: "A" }, b: { year: 1999 } },
  playlists: [{ id: "p1", name: "Um", trackIds: ["a", "b"] }, { id: "p2", name: "Dois", trackIds: ["c"] }],
  volume: 0.7, viewMode: "list", saveFolder: "", watchedFolders: [], revision: 1,
  discover: { provider: "torznab", url: "", apiKey: "", categories: "3000", profiles: {}, noticeAccepted: false }, ...value,
})
const preferences = ({ tracks: _t, saveFolder: _s, watchedFolders: _w, revision: _r, ...value }: Library): Preferences => value
const client = (value = library()): ClientLibrary => receiveLibrary({ ...value, base: null, sent: null }, value)
const update = (value: Partial<PreferencesUpdate>): PreferencesUpdate => {
  const { liked, recent, playlists, tagEdits } = library()
  return { liked, recent, playlists, tagEdits, revision: 2, ...value }
}
const play = (value: ClientLibrary, id: string): ClientLibrary => ({ ...value, recent: [id, ...value.recent.filter((item) => item !== id)] })

test("applying a diff reproduces every kind of change", () => {
  const base = preferences(library())
  const next: Preferences = {
    ...base,
    liked: ["b", "d"],
    recent: ["d", "c", "a", "b"],
    playlists: [{ id: "p2", name: "Dois!", trackIds: ["c", "a"] }, { id: "p3", name: "Três", trackIds: [] }],
    tagEdits: { b: { year: 1999, album: "B" }, c: { artist: "" } },
    volume: 0.2,
    viewMode: "grid",
    discover: { ...base.discover, url: "http://indexer.test" },
  }
  const patch = diffPreferences(base, next)
  assert.deepEqual(patch, {
    liked: { add: ["d"], remove: ["a"] },
    recent: ["d", "c"],
    playlists: { set: next.playlists, remove: ["p1"] },
    tagEdits: { set: next.tagEdits, remove: ["a"] },
    volume: 0.2, viewMode: "grid", discover: next.discover,
  })
  assert.deepEqual(applyPreferencesPatch(base, patch), next)
  assert.deepEqual(applyPreferencesPatch(next, patch), next)
  assert.deepEqual(diffPreferences(next, { ...structuredClone(next), discover: next.discover }), {})
})

test("playing a track sends only that track, even with a full history", () => {
  const recent = Array.from({ length: 100 }, (_, index) => `t${index}`)
  const base = preferences(library({ recent }))
  const next = { ...base, recent: ["new", ...recent].slice(0, 100) }
  assert.deepEqual(diffPreferences(base, next), { recent: ["new"] })
  assert.deepEqual(applyPreferencesPatch(base, { recent: ["new"] }).recent, next.recent)
})

test("an incoming update leaves nothing to save and keeps device settings", () => {
  const before = client(library({ volume: 0.4, viewMode: "grid" }))
  const after = receivePreferences(before, update({ playlists: [], liked: ["c"] }))
  assert.deepEqual(after.playlists, [])
  assert.deepEqual(after.liked, ["c"])
  assert.equal(after.volume, 0.4)
  assert.equal(after.viewMode, "grid")
  assert.equal(pendingPatch(after), null)

  const refetched = receiveLibrary(after, library({ volume: 0.9, viewMode: "list", tracks: [{ id: "a" } as Library["tracks"][number]], revision: 3 }))
  assert.equal(refetched.tracks.length, 1)
  assert.equal(refetched.playlists.length, 2)
  assert.equal(refetched.volume, 0.4)
  assert.equal(pendingPatch(refetched), null)
})

test("unsaved edits are rebased on top of an incoming update", () => {
  const edited = { ...play(client(), "c"), liked: ["b"], volume: 0.1 }
  const after = receivePreferences(edited, update({ liked: ["a", "b", "x"], recent: ["x", "a", "b"], playlists: [{ id: "new", name: "Novo", trackIds: [] }] }))
  assert.deepEqual(after.liked, ["b", "x"])
  assert.deepEqual(after.recent, ["c", "x", "a", "b"])
  assert.deepEqual(after.playlists.map((playlist) => playlist.id), ["new"])
  assert.deepEqual(pendingPatch(after), { liked: { add: [], remove: ["a"] }, recent: ["c"], volume: 0.1 })
})

test("an edit undone while its save is in progress stays undone", () => {
  let value: ClientLibrary = { ...client(), liked: ["a", "b", "x"] }
  value = saveStarted(value, pendingPatch(value)!)
  assert.equal(pendingPatch(value), null)
  value = { ...value, liked: ["a", "b"] }
  // The update with the saved edit arrives before the reply to the save.
  value = receivePreferences(value, update({ liked: ["a", "b", "x"], revision: 2 }))
  assert.deepEqual(value.liked, ["a", "b"])
  value = saveFinished(value, 2)
  assert.deepEqual(value.liked, ["a", "b"])
  assert.deepEqual(pendingPatch(value), { liked: { add: [], remove: ["x"] } })
})

test("a late save reply does not bring back what another client changed since", () => {
  const mine = [{ id: "p1", name: "Meu", trackIds: ["a"] }]
  const theirs = [{ id: "p1", name: "Deles", trackIds: ["b"] }]
  let value: ClientLibrary = { ...client(), playlists: mine }
  value = saveStarted(value, pendingPatch(value)!)
  value = receivePreferences(value, update({ playlists: mine, revision: 2 }))
  value = receivePreferences(value, update({ playlists: theirs, revision: 3 }))
  value = saveFinished(value, 2)
  assert.deepEqual(value.playlists, theirs)
  assert.equal(pendingPatch(value), null)
})

test("without events, a confirmed save becomes the base and older updates are ignored", () => {
  let value = play(client(), "c")
  value = saveFinished(saveStarted(value, pendingPatch(value)!), 5)
  assert.equal(pendingPatch(value), null)
  assert.equal(receivePreferences(value, update({ recent: [], revision: 4 })), value)
})

test("a failed save stays pending through a reconnection", () => {
  let value: ClientLibrary = { ...client(), playlists: library().playlists.slice(1) }
  value = saveFailed(saveStarted(value, pendingPatch(value)!))
  value = receiveLibrary({ ...value, revision: 0 }, library({ liked: ["z"], revision: 1 }))
  assert.deepEqual(value.liked, ["z"])
  assert.deepEqual(pendingPatch(value), { playlists: { set: [], remove: ["p1"] } })
})

test("moved files leave nothing to save and keep pending edits on the new ids", () => {
  const moved = { a: "a2" }
  assert.equal(pendingPatch(receiveMoves(client(), moved)), null)

  const edited: ClientLibrary = { ...client(), playlists: [{ id: "p1", name: "Um", trackIds: ["b", "a"] }, library().playlists[1]] }
  const after = receiveMoves(edited, moved)
  const patch = pendingPatch(after)
  assert.deepEqual(patch, { playlists: { set: [{ id: "p1", name: "Um", trackIds: ["b", "a2"] }], remove: [] } })
  const stored = remapTrackIds(preferences(library()), moved)
  assert.deepEqual(applyPreferencesPatch(stored, patch!), { ...stored, playlists: after.playlists })

  // The same holds while a save is in progress.
  const saving = receiveMoves(saveStarted(edited, pendingPatch(edited)!), moved)
  assert.equal(pendingPatch(saving), null)
  assert.equal(pendingPatch(saveFinished(saving, 9)), null)
})

test("receiveDiscover updates stored discover settings without leaving a pending patch", () => {
  const nextDiscover = {
    provider: "prowlarr" as const,
    url: "http://prowlarr.local:9696/",
    apiKey: "abc123",
    categories: "3000",
    profiles: { prowlarr: { url: "http://prowlarr.local:9696/", apiKey: "abc123", categories: "3000" } },
    noticeAccepted: true,
  }
  const after = receiveDiscover(client(), nextDiscover, 4)
  assert.deepEqual(after.discover, nextDiscover)
  assert.equal(after.revision, 4)
  assert.equal(pendingPatch(after), null)

  // Preserves an unrelated in-flight preferences save.
  const inflight = saveStarted({ ...client(), liked: ["a", "b", "x"] }, { liked: { add: ["x"], remove: [] } })
  const updated = receiveDiscover(inflight, nextDiscover, 5)
  assert.deepEqual(updated.discover, nextDiscover)
  assert.equal(pendingPatch(updated), null)
  assert.equal(pendingPatch(saveFinished(updated, 6)), null)
})

test("a save reply arriving after an SSE update does not revert device-local viewMode or volume", () => {
  let value: ClientLibrary = { ...client(), viewMode: "grid", volume: 0.35 }
  value = saveStarted(value, pendingPatch(value)!)
  // The server broadcasts library:preferences (without viewMode/volume) before the HTTP reply arrives.
  value = receivePreferences(value, update({ revision: 2 }))
  assert.equal(value.viewMode, "grid")
  assert.equal(value.volume, 0.35)

  value = saveFinished(value, 2)
  assert.equal(value.viewMode, "grid")
  assert.equal(value.volume, 0.35)
  assert.equal(pendingPatch(value), null)
})

test("rapid viewMode toggles while saving stay on the latest choice after SSE and save reply", () => {
  let value: ClientLibrary = { ...client(), viewMode: "grid" }
  value = saveStarted(value, pendingPatch(value)!)
  // User toggles back to list while the grid save is still in flight.
  value = { ...value, viewMode: "list" }
  value = receivePreferences(value, update({ playlists: [{ id: "p3", name: "Outro", trackIds: [] }], revision: 2 }))
  value = saveFinished(value, 2)
  assert.equal(value.viewMode, "list")
  assert.deepEqual(value.playlists.map((p) => p.id), ["p3"])
  assert.deepEqual(pendingPatch(value), { viewMode: "list" })
})
