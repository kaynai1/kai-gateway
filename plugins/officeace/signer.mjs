// 华为云两套请求签名（SDK-HMAC-SHA256 / V11-HMAC-SHA256）与 DPoP proof。
// 规则照 Agent2Providers officeace/signer.rs + dpop.rs 重写（JS，不含原代码）：
//   - 未保留集只有 A-Z a-z 0-9 - _ . ~（比 encodeURIComponent 还严：! ' ( ) * 也转义）
//   - canonicalURI 按段「先解码再编码」，并强制补尾斜杠
//   - 查询串按表单语义解码（+ 当空格）后按 (键, 值) 排序再编码
//   - 头名小写、值内连续空白折成一个空格、按名排序；自动补 X-Security-Token /
//     X-Project-ID / X-Sdk-Date / Host
//   - V11：scope = YYYYMMDD/<region>/apic；派生密钥 = HMAC(HMAC(AK, SK), scope+0x01)
//     的前 32 字节的「小写十六进制字符串」，再拿这串字符当 HMAC 密钥
import { createHash, createHmac, randomBytes } from "node:crypto"

const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
export const DEFAULT_REGION = "cn-southwest-2"

const unreserved = (b) => (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) || b === 0x2d || b === 0x5f || b === 0x2e || b === 0x7e
function encodeBytes(bytes) {
  let out = ""
  for (const b of bytes) out += unreserved(b) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, "0")}`
  return out
}
const encodeStr = (s) => encodeBytes(Buffer.from(s, "utf8"))
// 宽松解码：坏的 %xx 原样保留（与 Rust decode_component 一致）
function decodeBytes(s) {
  const src = Buffer.from(s, "utf8")
  const out = []
  for (let i = 0; i < src.length; i++) {
    if (src[i] === 0x25 && i + 2 < src.length) {
      const pair = String.fromCharCode(src[i + 1], src[i + 2])
      if (/^[0-9a-fA-F]{2}$/.test(pair)) {
        out.push(parseInt(pair, 16))
        i += 2
        continue
      }
    }
    out.push(src[i])
  }
  return Buffer.from(out)
}
function canonicalUri(path) {
  const p = path || "/"
  const escaped = p
    .split("/")
    .map((seg) => encodeBytes(decodeBytes(seg)))
    .join("/")
  return escaped.endsWith("/") ? escaped : `${escaped}/`
}
function canonicalQuery(raw) {
  if (!raw) return ""
  const form = (s) => decodeBytes(s.replace(/\+/g, " ")).toString("utf8")
  const pairs = raw
    .split("&")
    .filter(Boolean)
    .map((part) => {
      const i = part.indexOf("=")
      return i < 0 ? [form(part), ""] : [form(part.slice(0, i)), form(part.slice(i + 1))]
    })
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
  return pairs.map(([k, v]) => `${encodeStr(k)}=${encodeStr(v)}`).join("&")
}
function splitUrl(url) {
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)([^?#]*)(?:\?([^#]*))?/i.exec(url)
  if (!m) throw new Error(`地址缺少 scheme：${url}`)
  const authority = m[1].split("@").pop()
  return { authority, path: m[2] || "/", query: m[3] ?? "" }
}
export const sdkDate = (ms = Date.now()) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")
const sha256Hex = (b) => createHash("sha256").update(b).digest("hex")
const hmac = (key, msg) => createHmac("sha256", key).update(msg).digest()

/**
 * sign({algorithm: "sdk"|"v11", method, url, headers: [[name, value]…], body, credential:{accessKeyId, secretAccessKey, securityToken, projectId}, region, date})
 * → 要发出去的全部头（含 Host 与 Authorization；fetch 时去掉 Host 即可，值相同）。
 */
export function sign({ algorithm = "v11", method, url, headers = [], body = "", credential, region = DEFAULT_REGION, date }) {
  if (!credential?.accessKeyId || !credential?.secretAccessKey) throw new Error("凭据不完整：access key 与 secret key 都得有")
  const { authority, path, query } = splitUrl(url)
  const out = []
  const set = (name, value) => {
    const i = out.findIndex(([n]) => n.toLowerCase() === name.toLowerCase())
    if (i >= 0) out[i][1] = value
    else out.push([name, value])
  }
  const has = (name) => out.some(([n]) => n.toLowerCase() === name.toLowerCase())
  for (const [n, v] of headers) set(n, v)
  if (credential.securityToken) set("X-Security-Token", credential.securityToken)
  if (credential.projectId) set("X-Project-ID", credential.projectId)
  if (date) set("X-Sdk-Date", date)
  else if (!has("X-Sdk-Date")) set("X-Sdk-Date", sdkDate())
  if (!has("host")) set("Host", authority)
  const xdate = out.find(([n]) => n.toLowerCase() === "x-sdk-date")[1]
  const canon = out.map(([n, v]) => [n.toLowerCase(), String(v).split(/\s+/).filter(Boolean).join(" ")]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  const canonicalHeaders = canon.map(([n, v]) => `${n}:${v}\n`).join("")
  const signedHeaders = canon.map(([n]) => n).join(";")
  const bodyBuf = typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body ?? [])
  const payloadHash = bodyBuf.length ? sha256Hex(bodyBuf) : EMPTY_SHA256
  const canonicalRequest = [method.toUpperCase(), canonicalUri(path), canonicalQuery(query), canonicalHeaders, signedHeaders, payloadHash].join("\n")
  let authorization
  if (algorithm === "sdk") {
    const sts = ["SDK-HMAC-SHA256", xdate, sha256Hex(canonicalRequest)].join("\n")
    const sig = createHmac("sha256", credential.secretAccessKey).update(sts).digest("hex")
    authorization = `SDK-HMAC-SHA256 Access=${credential.accessKeyId}, SignedHeaders=${signedHeaders}, Signature=${sig}`
  } else {
    const scope = `${xdate.slice(0, 8)}/${region}/apic`
    const sts = ["V11-HMAC-SHA256", xdate, scope, sha256Hex(canonicalRequest)].join("\n")
    const step1 = hmac(credential.accessKeyId, credential.secretAccessKey)
    const derivedHex = hmac(step1, Buffer.concat([Buffer.from(scope, "utf8"), Buffer.from([1])])).subarray(0, 32).toString("hex")
    const sig = createHmac("sha256", Buffer.from(derivedHex, "utf8")).update(sts).digest("hex")
    authorization = `V11-HMAC-SHA256 Credential=${credential.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${sig}`
  }
  set("Authorization", authorization)
  return Object.fromEntries(out)
}

// ── DPoP（RFC 9449，ES256）──────────────────────────────────────────────────

export const b64url = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
export const b64urlDecode = (s) => Buffer.from(String(s).replace(/-/g, "+").replace(/_/g, "/"), "base64")

/** 生成 P-256 密钥对，落盘形态与参考实现相同：{private_key_jwk, public_key_jwk} */
export async function generateDpopKeyPair() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey)
  return {
    private_key_jwk: { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, d: jwk.d },
    public_key_jwk: { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y },
  }
}

/** 一枚 dpop+jwt proof；htu 是令牌端点，iat 秒，jti 32 字节随机 hex */
export async function dpopProof(pair, method, htu, nowMs = Date.now()) {
  const priv = pair?.private_key_jwk ?? pair?.privateKeyJwk
  if (!priv || priv.kty !== "EC" || priv.crv !== "P-256" || !priv.d) throw new Error("DPoP 私钥不完整（需要 EC / P-256 / d）")
  const pub = { kty: "EC", crv: "P-256", x: priv.x, y: priv.y }
  const header = { alg: "ES256", typ: "dpop+jwt", jwk: pub }
  const payload = { htm: method.toUpperCase(), htu, iat: Math.floor(nowMs / 1000), jti: randomBytes(32).toString("hex") }
  const input = `${b64url(Buffer.from(JSON.stringify(header)))}.${b64url(Buffer.from(JSON.stringify(payload)))}`
  const key = await crypto.subtle.importKey("jwk", { ...pub, d: priv.d }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"])
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(input))
  return `${input}.${b64url(new Uint8Array(sig))}` // WebCrypto 给的就是 r||s，正是 JWS ES256 形态
}

export const _internal = { canonicalUri, canonicalQuery, encodeStr }
