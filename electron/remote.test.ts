import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { LocalLibrary, type SecretCodec } from "./library.ts"
import { RemoteServerManager, cleanRemotePort, cleanTranscodeMaxMb } from "./remote.ts"

function fakeSecretCodec(): SecretCodec {
  return {
    encrypt: (plain) => `enc:${Buffer.from(plain, "utf8").toString("base64")}`,
    decrypt: (value) => value.startsWith("enc:") ? Buffer.from(value.slice(4), "base64").toString("utf8") : value,
  }
}

test("cleanRemotePort and cleanTranscodeMaxMb bound user values safely", () => {
  assert.equal(cleanRemotePort(3847), 3847)
  assert.equal(cleanRemotePort(80), 3847)
  assert.equal(cleanRemotePort(70000), 3847)
  assert.equal(cleanRemotePort("abc"), 3847)
  assert.equal(cleanTranscodeMaxMb(32), 64)
  assert.equal(cleanTranscodeMaxMb(99999), 4096)
  assert.equal(cleanTranscodeMaxMb(1024), 1024)
})

test("RemoteServerManager validates password, encrypts config, serves HTTP, and manages powerSaveBlocker", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "playmio-remote-test-"))
  const dataDir = path.join(root, "data")
  const coversDir = path.join(dataDir, "covers")
  await fs.mkdir(coversDir, { recursive: true })
  const library = new LocalLibrary(path.join(dataDir, "library.json"), { coversDir })
  await library.load()

  let blockerStarted = false
  const powerSaveBlocker = {
    start: () => { blockerStarted = true; return 42 },
    stop: () => { blockerStarted = false },
    isStarted: () => blockerStarted,
  }

  let savedPrefsCount = 0
  const manager = new RemoteServerManager({
    dataDir,
    coversDir,
    library,
    enqueue: (action) => Promise.resolve().then(action),
    secretCodec: fakeSecretCodec(),
    powerSaveBlocker,
    onPreferencesSaved: () => { savedPrefsCount++ },
    checkFfmpeg: async () => true,
    allowZeroPort: true,
  })

  try {
    const initial = await manager.load()
    assert.equal(initial.running, false)
    assert.equal(initial.settings.enabled, false)
    assert.equal(initial.settings.passwordSet, false)
    assert.equal(initial.preventingSleep, false)
    assert.equal(initial.ffmpegAvailable, true)

    // Cannot enable without a password of at least 4 characters.
    await assert.rejects(
      () => manager.update({ enabled: true, port: 0, bindLan: false, preventSleep: true, transcodeMaxMb: 512, password: "123" }),
      /pelo menos 4 caracteres/,
    )

    // Enabling starts the embedded server and engages powerSaveBlocker.
    const started = await manager.update({
      enabled: true,
      port: 0,
      bindLan: false,
      preventSleep: true,
      transcodeMaxMb: 256,
      password: "my-gym-password",
    })
    assert.equal(started.running, true)
    assert.equal(started.settings.passwordSet, true)
    assert.equal(started.preventingSleep, true)
    assert.equal(blockerStarted, true)
    assert.ok(started.urls[0]?.startsWith("http://127.0.0.1:"))

    // Password is encrypted on disk and never stored in library.json.
    const rawConfig = await fs.readFile(path.join(dataDir, "remote-access.json"), "utf8")
    assert.ok(!rawConfig.includes("my-gym-password"))
    assert.ok(rawConfig.includes("enc:"))

    // Embedded server requires login and triggers onPreferencesSaved when remote edits preferences.
    const baseUrl = started.urls[0]!
    assert.equal((await fetch(`${baseUrl}/api/library`)).status, 401)
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "my-gym-password" }),
    })
    assert.equal(login.status, 200)
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!
    const put = await fetch(`${baseUrl}/api/preferences`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify(library.snapshot()),
    })
    assert.equal(put.status, 204)
    assert.equal(savedPrefsCount, 1)

    // Toggling preventSleep off releases the blocker without dropping password.
    const noBlock = await manager.update({
      enabled: true,
      port: 0,
      bindLan: false,
      preventSleep: false,
      transcodeMaxMb: 256,
    })
    assert.equal(noBlock.running, true)
    assert.equal(noBlock.settings.passwordSet, true)
    assert.equal(noBlock.preventingSleep, false)
    assert.equal(blockerStarted, false)

    // Disabling stops the HTTP server.
    const stopped = await manager.update({
      enabled: false,
      port: 0,
      bindLan: false,
      preventSleep: false,
      transcodeMaxMb: 256,
    })
    assert.equal(stopped.running, false)
  } finally {
    await manager.close()
    await fs.rm(root, { recursive: true, force: true })
  }
})
