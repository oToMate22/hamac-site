// Point d'entrée Supabase du site lancé en mode recette (port 54398).
// - apimo-proxy (catalogue, lecture seule) -> production, pour afficher les fiches biens ;
// - TOUT le reste (submit-form, rest…) -> environnement isolé 127.0.0.1:54399.
// Aucun formulaire ne peut atteindre la production par ce chemin.
import http from "node:http"
import { readFileSync } from "node:fs"

const PROD = "https://lxkhozdshbpdjnanbnzi.supabase.co"
const PROD_ANON = readFileSync(new URL("./.work/prod-anon.txt", import.meta.url), "utf8").trim()
const LOCAL = "http://127.0.0.1:54399"
const ALLOW_PROD = /^\/functions\/v1\/apimo-proxy(\/|\?|$)/

http.createServer(async (req, res) => {
  const chunks = []
  for await (const c of req) chunks.push(c)
  const body = chunks.length ? Buffer.concat(chunks) : undefined
  const toProd = ALLOW_PROD.test(req.url)
  const headers = { ...req.headers }
  delete headers.host
  delete headers["content-length"]
  if (toProd) {
    headers.apikey = PROD_ANON
    headers.authorization = `Bearer ${PROD_ANON}`
  }
  const target = (toProd ? PROD : LOCAL) + req.url
  console.log(`${new Date().toISOString()} ${req.method} ${req.url.split("?")[0]} -> ${toProd ? "PROD(lecture catalogue)" : "ISOLÉ"}`)
  try {
    const r = await fetch(target, { method: req.method, headers, body: ["GET", "HEAD", "OPTIONS"].includes(req.method) ? undefined : body })
    const out = Buffer.from(await r.arrayBuffer())
    const h = Object.fromEntries(r.headers)
    delete h["content-encoding"]
    delete h["content-length"]
    delete h["transfer-encoding"]
    if (toProd) {
      h["access-control-allow-origin"] = req.headers.origin ?? "*"
      h["access-control-allow-headers"] = "authorization, x-client-info, apikey, content-type"
    }
    res.writeHead(r.status, h)
    res.end(out)
  } catch (e) {
    res.writeHead(502)
    res.end("proxy error")
  }
}).listen(54398, "127.0.0.1", () => console.log("front-proxy recette sur 127.0.0.1:54398"))
