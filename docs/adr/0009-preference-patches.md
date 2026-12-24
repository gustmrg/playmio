# 9. Clients send preference patches instead of the whole document

- Status: accepted
- Date: 2026-12-23

## Context

[ADR 7](0007-headless-server-and-pwa.md) let the PWA save preferences with `PUT /api/preferences`, which replaced the stored favorites, history, playlists, and tag edits with the client's copy. The PWA saves whenever a track starts, and it was never told about changes made elsewhere. Any client that had loaded the library before another one changed it silently erased that change. Phones made this common, because the system suspends PWAs and their event streams.

The desktop window had the same problem in a smaller window: a debounced save of the whole document could overwrite a remote edit that had just arrived.

## Decision

1. Clients send a `PreferencesPatch` with only what changed since the state they last synced: favorites added and removed, tracks to move to the front of the history, playlists and tag edits set and removed by id, and changed scalar settings. The writer applies it to the current preferences inside the single-writer queue. The PWA uses `PATCH /api/preferences` and the desktop window uses the `library:preferences` IPC channel.
2. This replaces the `PUT /api/preferences` route of ADR 7, which is removed so that a PWA tab still running the previous version fails to save instead of overwriting data. The rest of ADR 7 stands.
3. Patches with the wrong shape are rejected as a whole. `discover` is ignored when it comes from an HTTP client.
4. Every change to favorites, history, playlists, or tag edits is pushed as `library:preferences` over SSE, whether it came from the PWA, a Subsonic client, or the desktop window. Changes made over HTTP are also pushed to the desktop window. The event carries the resulting lists, without the volume and view mode, which belong to each device, or `discover`, which holds the indexer API key.
5. Clients keep the last synced state next to the visible one. An incoming update replaces the former, and unsaved edits are reapplied on top. After an interruption of the event stream, the PWA loads the library again by the same rules.
6. Library writes increment an in-memory `revision`, returned with the library, updates, and saves, so clients can discard updates that arrive late. It is not stored.

The diff, patch, and client rules are pure functions in `shared/preferences.ts`.

## Consequences

- A stale client no longer erases playlists, favorites, or tag edits it does not know about, and a deleted playlist does not return because another client still shows it.
- Conflicts are resolved per item, and the last write wins. Two clients editing the same playlist, or the tags of the same track, at the same time keep only the later version. Editing a playlist that another client has just deleted creates it again.
- A track id that changed while a client was disconnected is unknown to the server, so an edit made before that client catches up loses the reference to that track.
- Every change sends the full lists to connected clients. This is small next to the audio, and it lets a client recover from any missed event with the next one.
- The library file format does not change.

## Alternatives considered

- **Reject stale saves with a version check (`If-Match`).** Prevents the loss, but every client would still need to merge and retry, and a track start would conflict with unrelated edits.
- **Push events but keep saving the whole document.** Narrows the race without closing it: a suspended phone still saves before it catches up.
- **A CRDT or a generic sync library.** Merges concurrent edits of one playlist, at the cost of a dependency and a new storage format that a single-user library does not justify.
