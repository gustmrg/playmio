import { test } from "node:test"
import assert from "node:assert/strict"
import {
  TailscaleService,
  TAILSCALE_DOWNLOAD_URL,
  extractTailscaleActionUrl,
  isAllowedTailscaleUrl,
  parseTailscaleStatus,
  type ExecTailscale,
} from "./tailscale.ts"

test("isAllowedTailscaleUrl and extractTailscaleActionUrl allow only official Tailscale setup URLs", () => {
  assert.equal(isAllowedTailscaleUrl(TAILSCALE_DOWNLOAD_URL), true)
  assert.equal(isAllowedTailscaleUrl("https://login.tailscale.com/f/serve?node=abc123"), true)
  assert.equal(isAllowedTailscaleUrl("https://evil.example/f/serve"), false)
  assert.equal(isAllowedTailscaleUrl("http://login.tailscale.com/f/serve"), false)

  assert.equal(
    extractTailscaleActionUrl("Serve is not enabled on your tailnet.\nTo enable, visit: https://login.tailscale.com/f/serve?node=n123."),
    "https://login.tailscale.com/f/serve?node=n123",
  )
  assert.equal(extractTailscaleActionUrl("visit https://evil.example/steal"), undefined)
})

test("parseTailscaleStatus detects running state, DNS name, HTTPS certs, and active Serve port", () => {
  const statusJson = JSON.stringify({
    BackendState: "Running",
    Self: { DNSName: "meu-pc.tail1234.ts.net." },
    CertDomains: ["meu-pc.tail1234.ts.net"],
  })
  const serveJson = JSON.stringify({
    Web: {
      "meu-pc.tail1234.ts.net:443": {
        Handlers: {
          "/": { Proxy: "http://127.0.0.1:3847" },
        },
      },
    },
  })

  const matching = parseTailscaleStatus(statusJson, serveJson, 3847)
  assert.equal(matching.installed, true)
  assert.equal(matching.running, true)
  assert.equal(matching.dnsName, "meu-pc.tail1234.ts.net")
  assert.equal(matching.servingPort, 3847)
  assert.equal(matching.httpsUrl, "https://meu-pc.tail1234.ts.net")
  assert.equal(matching.needsHttpsCert, false)

  // Different target port does not claim Playmio's port is published.
  const otherPort = parseTailscaleStatus(statusJson, serveJson, 4000)
  assert.equal(otherPort.servingPort, 3847)
  assert.equal(otherPort.httpsUrl, undefined)
})

test("TailscaleService enables and disables Serve via execFile and surfaces actionUrl or Linux operator hint", async () => {
  let serving = false
  const calls: string[][] = []
  const exec: ExecTailscale = async (_bin, args) => {
    calls.push(args)
    if (args[0] === "status") {
      return {
        stdout: JSON.stringify({
          BackendState: "Running",
          Self: { DNSName: "desktop.tail99.ts.net." },
          CertDomains: ["desktop.tail99.ts.net"],
        }),
        stderr: "",
      }
    }
    if (args[0] === "serve" && args[1] === "status") {
      return {
        stdout: serving
          ? JSON.stringify({ Web: { "desktop.tail99.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3847" } } } } })
          : "{}",
        stderr: "",
      }
    }
    if (args[0] === "serve" && args[1] === "--bg") {
      serving = true
      return { stdout: "Available within your tailnet:\nhttps://desktop.tail99.ts.net/", stderr: "" }
    }
    if (args[0] === "serve" && args[1] === "--https=443" && args[2] === "off") {
      serving = false
      return { stdout: "", stderr: "" }
    }
    throw new Error(`Unexpected args: ${args.join(" ")}`)
  }

  const service = new TailscaleService({ exec, platform: "linux", username: () => "gustavo" })
  const before = await service.status(3847)
  assert.equal(before.httpsUrl, undefined)

  const enabled = await service.enableServe(3847)
  assert.equal(enabled.httpsUrl, "https://desktop.tail99.ts.net")
  assert.deepEqual(calls[2], ["serve", "--bg", "3847"])

  const disabled = await service.disableServe(3847)
  assert.equal(disabled.httpsUrl, undefined)

  // Missing tailscale binary reports installed: false cleanly.
  const missing = new TailscaleService({
    exec: async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }) },
    platform: "linux",
  })
  const missingStatus = await missing.status(3847)
  assert.equal(missingStatus.installed, false)

  // Tailnet Serve-not-enabled response extracts actionUrl.
  const needsSetup = new TailscaleService({
    exec: async (_bin, args) => {
      if (args[0] === "status") return { stdout: JSON.stringify({ BackendState: "Running", Self: { DNSName: "pc.ts.net." }, CertDomains: ["pc.ts.net"] }), stderr: "" }
      if (args[1] === "status") return { stdout: "{}", stderr: "" }
      throw Object.assign(new Error("failed"), { stderr: "Serve is not enabled on your tailnet. Visit https://login.tailscale.com/f/serve?node=xyz" })
    },
    platform: "darwin",
  })
  const setupRes = await needsSetup.enableServe(3847)
  assert.equal(setupRes.actionUrl, "https://login.tailscale.com/f/serve?node=xyz")
  assert.ok(setupRes.error)

  // Linux operator permission denial surfaces one-time operator hint.
  const denied = new TailscaleService({
    exec: async (_bin, args) => {
      if (args[0] === "status") return { stdout: JSON.stringify({ BackendState: "Running", Self: { DNSName: "pc.ts.net." }, CertDomains: ["pc.ts.net"] }), stderr: "" }
      if (args[1] === "status") return { stdout: "{}", stderr: "" }
      throw Object.assign(new Error("failed"), { stderr: "Access denied: serve config denied" })
    },
    platform: "linux",
    username: () => "gustavo",
  })
  const deniedRes = await denied.enableServe(3847)
  assert.equal(deniedRes.operatorHint, "sudo tailscale set --operator=gustavo")
})
