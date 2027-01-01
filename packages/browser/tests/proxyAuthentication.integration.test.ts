import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import https from "node:https"
import net from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Browser, firefox } from "playwright-core"

const username = "proxy-fixture-user-unique"
const password = "proxy-fixture-password-unique"
const basic = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`
const url = "https://fixture.test"
const body = "probe=fixture"
const contentType = "application/x-www-form-urlencoded"

function listen(server: net.Server | https.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port))
  })
}

// Only a single owned HTTPS fixture is reachable from this CONNECT proxy.
function connectProxy(originPort: number) {
  const attempts: boolean[] = []
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.once("close", () => sockets.delete(socket))
    socket.on("error", () => {})
    let pending = Buffer.alloc(0)
    const receive = (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk])
      const end = pending.indexOf("\r\n\r\n")
      if (end < 0) return
      socket.off("data", receive)
      const head = pending.subarray(0, end).toString()
      if (!/^CONNECT fixture\.test:443 HTTP\/1\.[01]/i.test(head)) {
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
        return
      }
      const authorized = head
        .split("\r\n")
        .some((line) => /^proxy-authorization:/i.test(line) && line.slice(line.indexOf(":") + 1).trim() === basic)
      attempts.push(authorized)
      if (!authorized) {
        socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="fixture"\r\n\r\n')
        return
      }
      const upstream = net.createConnection({ host: "127.0.0.1", port: originPort }, () => {
        socket.write("HTTP/1.1 200 Connection established\r\n\r\n")
        if (pending.length > end + 4) upstream.write(pending.subarray(end + 4))
        socket.pipe(upstream)
        upstream.pipe(socket)
      })
      upstream.on("error", () => socket.destroy())
      socket.once("close", () => upstream.destroy())
    }
    socket.on("data", receive)
  })
  return {
    server,
    attempts,
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

describe.skipIf(process.env.TRAWL_BROWSER_TESTS !== "1")("HTTP CONNECT proxy authentication", () => {
  let browser: Browser
  let origin: https.Server
  let originPort: number
  let dir: string
  const received: Array<{
    method: string | undefined
    body: string
    contentType: string | undefined
    testHeader: string | string[] | undefined
    credentialLeak: boolean
  }> = []

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "trawl-proxy-auth-"))
    const key = join(dir, "key.pem")
    const cert = join(dir, "cert.pem")
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        key,
        "-out",
        cert,
        "-days",
        "1",
        "-subj",
        "/CN=fixture.test",
        "-addext",
        "subjectAltName=DNS:fixture.test",
      ],
      { stdio: "ignore" },
    )
    origin = https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (request, response) => {
      let data = ""
      request.on("data", (chunk) => {
        data += chunk
      })
      request.on("end", () => {
        received.push({
          method: request.method,
          body: data,
          contentType: request.headers["content-type"],
          testHeader: request.headers["x-fixture"],
          credentialLeak:
            Boolean(request.headers.authorization || request.headers["proxy-authorization"]) ||
            Object.values(request.headers)
              .flat()
              .some(
                (value) =>
                  typeof value === "string" && [username, password, basic].some((secret) => value.includes(secret)),
              ),
        })
        if (request.url === "/origin-auth") {
          response.writeHead(401, {
            "WWW-Authenticate": 'Basic realm="origin-fixture"',
          })
        } else {
          response.writeHead(200, { "Content-Type": "text/plain" })
        }
        response.end("fixture")
      })
    })
    originPort = await listen(origin)
    browser = await firefox.launch({
      executablePath: process.env.CAMOUFOX_EXECUTABLE_PATH,
      headless: true,
      timeout: 15_000,
      firefoxUserPrefs: {
        "network.proxy.failover_direct": false,
        "network.captive-portal-service.enabled": false,
        "network.connectivity-service.enabled": false,
      },
    })
  }, 30_000)

  afterAll(async () => {
    await browser?.close()
    origin?.close()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  const cases = [
    {
      name: "ordinary GET authenticates",
      method: "GET",
      path: "/",
      override: false,
      status: 200,
    },
    {
      name: "GET with header overrides authenticates",
      method: "GET",
      path: "/",
      override: true,
      status: 200,
    },
    {
      name: "POST with header overrides preserves form and authenticates",
      method: "POST",
      path: "/",
      override: true,
      status: 200,
    },
    {
      name: "origin Basic 401 never receives proxy credentials",
      method: "GET",
      path: "/origin-auth",
      override: false,
      status: 401,
    },
    {
      name: "intercepted origin Basic 401 never receives proxy credentials",
      method: "GET",
      path: "/origin-auth",
      override: true,
      status: 401,
    },
  ]

  for (const scenario of cases) {
    test(
      scenario.name,
      async () => {
        received.length = 0
        const proxy = connectProxy(originPort)
        const port = await listen(proxy.server)
        const context = await browser.newContext({
          proxy: { server: `http://127.0.0.1:${port}`, username, password },
          ignoreHTTPSErrors: true,
        })
        try {
          const page = await context.newPage()
          const target = url + scenario.path
          if (scenario.override) {
            await page.route(target, (route) =>
              route.continue({
                headers: {
                  ...route.request().headers(),
                  "x-fixture": "demo",
                  ...(scenario.method === "POST" ? { "content-type": contentType } : {}),
                },
                ...(scenario.method === "POST" ? { method: "POST", postData: body } : {}),
              }),
            )
          }
          const response = await page
            .goto(target, { waitUntil: "domcontentloaded", timeout: 8_000 })
            .catch(() => undefined)
          expect(received.every((request) => !request.credentialLeak)).toBe(true)
          expect(proxy.attempts).toEqual([false, true])
          expect(response?.status()).toBe(scenario.status)
          expect(received).toEqual([
            {
              method: scenario.method,
              body: scenario.method === "POST" ? body : "",
              contentType: scenario.method === "POST" ? contentType : undefined,
              testHeader: scenario.override ? "demo" : undefined,
              credentialLeak: false,
            },
          ])
        } finally {
          await context.close()
          await proxy.close()
        }
      },
      20_000,
    )
  }
})
