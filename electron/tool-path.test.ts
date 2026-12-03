import { test } from "node:test"
import assert from "node:assert/strict"
import { macToolPath } from "./tool-path.ts"

const launchd = "/usr/bin:/bin:/usr/sbin:/sbin"

test("appends Homebrew, MacPorts and pipx folders to the launchd PATH", () => {
  assert.equal(
    macToolPath(launchd, "/Users/ana"),
    `${launchd}:/opt/homebrew/bin:/usr/local/bin:/opt/local/bin:/Users/ana/.local/bin`,
  )
})

test("keeps the existing order and skips folders already on the PATH", () => {
  assert.equal(
    macToolPath("/usr/local/bin:/opt/homebrew/bin:/usr/bin", "/Users/ana"),
    "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/opt/local/bin:/Users/ana/.local/bin",
  )
})

test("builds a PATH when none is set", () => {
  assert.equal(macToolPath(undefined, "/Users/ana"), "/opt/homebrew/bin:/usr/local/bin:/opt/local/bin:/Users/ana/.local/bin")
})
