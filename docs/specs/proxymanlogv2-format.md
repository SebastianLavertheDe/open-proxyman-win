# ProxymanLogV2 (`.proxymanlogv2`) — Reversed Format Specification

Reverse-engineered from **Proxyman 26.3.0 for Windows**, unpacked asar at
`_re_work/asar_extract/` (main bundle `dist/main/main.js`, a single minified
webpack bundle; offsets below are byte offsets in that file at extraction
time). Implemented in `src/main/proxymanlogv2.ts`; verified by
`Scripts/test_proxymanlogv2.mjs`.

## 1. Executive summary

**The format is not protobuf.** A `.proxymanlogv2` file is a plain **ZIP
archive** whose members are **one minified JSON document per flow**, named
`request_<host>_<8 random chars>`, plus two optional JSON members:

```
request_api.example.com_3f9c21ab     JSON: per-flow "request file"
request_secure.example.net_01bd44e2  JSON: per-flow "request file"
_shared/AppIconStorage               JSON: client path -> icon map (optional)
SharedStorage/ConnectionTraces/trace_0  JSON: connection trace (optional, 0..n)
```

There is **no file magic** beyond the ZIP signatures (`PK\x03\x04` local
header, `PK\x01\x02` central directory, `PK\x05\x06` EOCD). There is no
per-member compression beyond standard ZIP methods and no top-level
compression envelope.

## 2. Evidence map (writer + reader in Proxyman's main.js)

| Claim | Evidence (main.js offset / grep pattern) |
|---|---|
| Export entry `getProxymnanLogV2Buffer(flows, sanitize?, progress?)` | def @ 7791459, grep `getProxymnanLogV2Buffer(e,t=!1,n){return B2` |
| ZIP writer instance `let c = new (L())` with `c.addFile(name, Buffer)` | same function, immediately after def |
| CLI + app export call sites | @ 6848926 (log upload), @ 7791402 (GUI `exportProxyManLogV2`), @ 9128980 and @ 9131188 (MCP/CLI `export-log`, format switch `"proxymanlogv2"===i`) |
| Member name template `` `request_${e.host}_${Fm()}` `` | class `n_` @ 6736050 (`getFileName`); `Fm()` @ 6389461 = `uuid.substring(0,8)` |
| Per-flow JSON built by `class n_` (`buildFlow`/`buildRequest`/`buildResponse`/...) | @ 6736050..~6750000 |
| `_shared/AppIconStorage` member written when icon storage is "shared" | writer: `p.shared && Object.keys(p.icons).length && c.addFile("_shared/AppIconStorage", ...)` |
| `SharedStorage/ConnectionTraces/trace_${n}` members | writer: `Array.from(u.values()).forEach((e,t)=>c.addFile(\`SharedStorage/ConnectionTraces/trace_${t}\`,...))` |
| ZIP library = **adm-zip** | error string `"ADM-ZIP: ZIP File Name Missing"`, `toBufferPromise` @ 427351, `setData` @ 450697 |
| adm-zip writes DEFLATE for non-empty, STORE for empty | `setData` @ 450697: `n.method = r.Constants.DEFLATED` when `u.length` non-zero, else `STORED` |
| adm-zip always sets UTF-8 flag FLG_EFS = 2048 (0x0800) | header module @ ~427810: `n|=i.FLG_EFS`; constant @ 438010 |
| version-made-by = `20 \| (isWin ? 2560 : 768)` = **2580 (0x0A14)** on Windows | header module @ ~427810 (`e=20,t=10; e|=r.isWin?2560:768`) |
| version-needed-to-extract = 10 | same module (`t=10`) |
| external attrs = regular file `0100644<<16`, internal 0 | `addFile` @ ~450600: `c=i.isDirectory?16384:32768; c\|=...420; l=(l\|c<<16)>>>0` |
| Reader `handleOpenProxyManLog(file)` | @ 7447365; call-site dispatch `.proxymanlogv2` @ 7446574 |
| Reader entry filter: skip dirs, `_shared/*`, `SharedStorage/ConnectionTraces*`; JSON.parse every other member | reader body: `!e.isDirectory && !e.entryName.startsWith("_shared/") && "SharedStorage/ConnectionTraces"!==e.entryName && !e.entryName.startsWith("SharedStorage/ConnectionTraces/")` |
| One bad member aborts the whole import (try/catch around the flatMap) | reader body @ 7447365 |
| Reader hard requirement: flow JSON must contain `request` | `zK.buildFlow` @ 7421128: `if(!(e?.request)) return console.warn("Skipping incompatible Proxyman object:", ...)`; plus `new URL(e.fullPath)` inside `zK.buildRequest` (throws otherwise) |
| Flow builder from file JSON = `zK` (constructor `(icons, connections)`) | @ 7421128 |
| Connection traces loader `class FK` (`load`, `decode`, `loadArchive`) | @ 7414233; `loadArchive(e,t)` @ 7416844 (members must start `t+"/"`, `header.size<=131072`) |
| Connection trace + exchange classes (`ConnectionTrace:y`, `FlowConnectionRecord:_`) | export site @ 5784701; class bodies ~5782900..5784700 |
| Body encoding = base64 string (`Nm`) | `Nm` @ 6388460; reader `zK.buildBody`: `Buffer.from(e,"base64")` |
| Default client icon = 1x1 transparent PNG base64 (`Hv`) | @ 6733121: `nativeImage.createFromBitmap(Buffer.alloc(4),{width:1,height:1}).toPNG().toString("base64")` |
| Icon storage builder `Wv` (shared mode) + per-flow client `Vv` | @ 6734368 (`Vv`), `Wv` right after |
| Icon storage JSON shape `{[clientPath]: {imageWrapper:{image}}}` | `Wv`: `r.icons[t.path]={imageWrapper:{image:i}}` |
| Reader icon resolution `zv` | @ 7421524: `t.icons[u.path]?.imageWrapper?.image ?? c.iconWrapper?.image` |

## 3. Container (ZIP) details

| Field | Value in Proxyman's writer | Notes |
|---|---|---|
| Local header signature | `0x04034b50` | standard |
| Version needed | `10` | adm-zip default; technically DEFLATE wants 20, readers don't care |
| General-purpose flags | bit 11 (0x0800, EFS/UTF-8 names) always set; no data-descriptor bit | `n\|=FLG_EFS` |
| Compression method | `8` DEFLATE (raw, zlib window) for non-empty members, `0` STORE for empty | `setData` @ 450697 |
| Version made by (central) | `2580` (0x0A14 = platform 10 "NTFS", spec 2.0) on the Windows build; `788` (0x0314, Unix) elsewhere | `e\|=isWin?2560:768` |
| External attrs (central) | `((32768 \| 420) << 16) = 0x81A40000` | regular file, mode 0644 |
| DOS timestamps | current time at archive creation | `fromDate2DOS(new Date)` |
| Zip64 | not used | sizes well below limits |
| Encryption | none | |

Our writer (`encodeZip` in `src/main/proxymanlogv2.ts`) mirrors these fields
byte-for-byte, using `zlib.deflateRawSync` + `zlib.crc32`.

## 4. Member inventory

1. **`request_<host>_<8 hex chars>`** — one per flow, at the ZIP root, no
   extension. `<host>` is the flow's request host (used raw), `<8 hex chars>`
   is `crypto.randomUUID().slice(0,8)`-equivalent (`Fm`). Name collisions are
   avoided by the random suffix; the reader does **not** look at the name —
   any member not matching the two reserved prefixes is treated as a flow.
2. **`_shared/AppIconStorage`** — written only when every client path maps to
   one identical icon ("shared" mode, see §7). Reader: `zip.getEntry("_shared/AppIconStorage")`.
3. **`SharedStorage/ConnectionTraces/trace_<n>`** — one per distinct
   connection trace, `n` = 0-based emission order. Only written when the flow
   had a connection record with a trace; the writer hoists the trace out of
   the flow JSON and replaces it with `connectionRecord.traceID`. Reader
   (`FK.loadArchive`) accepts only members under `SharedStorage/ConnectionTraces/`
   with uncompressed size ≤ 131072 bytes.

## 5. Per-flow JSON document ("request file")

Minified `JSON.stringify` output (no indent). Times are **seconds** (float,
ms epoch / 1000). `undefined` values are dropped by JSON.stringify exactly as
in the real writer (field presence = value existed). Field names are
Proxyman's — including the `createAt` typo (there is no `createdAt` at flow
level).

### 5.1 Top level

| Field | Type | Semantics | Reader use (zK.buildFlow) |
|---|---|---|---|
| `id` | string | flow id, `String(idForFlowFromFile)` | `Number(e.id)` → flow id |
| `name` | string | same as id | not used |
| `isSSL` | bool | TLS flow | flow `isSSL` |
| `summary` | object | HTTPSummary, see §5.4 | `buildHTTPSummary`; default `("",0,443)` when absent |
| `request` | object | **required** — see §5.2 | missing → flow skipped (warn) |
| `response` | object \| absent | see §5.3 | optional |
| `isIntercepted` | bool | went through Proxyman | flow flag |
| `isFromFile` | bool | always `false` in exports | — |
| `fileName` | string | always undefined in exports | — |
| `isRelayed` | bool | relayed (upstream) flow | flow flag |
| `client` | object \| absent | see §5.5 | `zv()` icon/name resolution |
| `remoteDevice` | `{ip,name}` \| absent | non-localhost client device | — |
| `createAt` | number (s) | flow start (sic: typo) | `1e3*e.createAt ?? timing.requestStartedAt` → createdAt |
| `proxyCreatedAt` | number (s) | same value duplicated | not read |
| `endAt` | number (s) \| absent | flow end (only when known) | `1e3*e.endAt ?? timing.responseEndedAt` → endedAt |
| `requestEndAt` | number (s) \| absent | request body end | `1e3*e.requestEndAt ?? timing.requestEndedAt` |
| `websocketMessageStorage` | object \| absent | see §5.6 | `buildWebSocketMessageReceipts` |
| `style` | object \| absent | see §5.7 | comment + flow style |
| `isUnderNetworkCondition` | bool | always `false` in exports | — |
| `toolMetadata` | object \| absent | tool that touched the flow (`{toolType,id,toolName,matchingRule,ruleName,note}`; toolType strings: `breakpoint`,`allowList`,`blockList`,`mapRemote`,`mapLocal`,`networkConditions`,`scripting`) | `sg.initFromJSON` |
| `timezone` | string \| absent | `"GMT+7"`-style, zeros stripped (writer quirk: `GMT` + moment `ZZ` with all `0` chars removed) | not read |
| `timing` | object | `{requestStartedAt,requestEndedAt,responseEndedAt,responseStartedAt}` all seconds | fallback timing source |
| `connectionRecord` | object \| absent | see §6 | `FK.decode` (needs a matching trace) |

Reader timing precedence: top-level `createAt`/`endAt`/`requestEndAt` win over
`timing.*`; response `createdAt` falls back to `createAt`.

### 5.2 `request`

| Field | Type | Semantics |
|---|---|---|
| `method` | `{name: string}` | HTTP method |
| `version` | `{major: number, minor: number}` | HTTP/1.0→{1,0}, HTTP/1.1→{1,1}, HTTP/2→{2,0}; **HTTP/3→{1,0}** (writer quirk, `getVersion`) |
| `header` | `{entries: [{key:{name,nameInLowercase}, value, isNewEntry}]}` | header list; duplicates allowed; reader groups by `nameInLowercase` into string-or-array |
| `scheme` | string | `http`/`https`/`ws`/`wss` (inferred from writer context — reader ignores it) |
| `fullPath` | string | **absolute URL** (`https://host:port/path?query`). Reader does `new URL(fullPath)` and the whole import aborts on throw — this is the one hard format requirement |
| `uri` | string | CONNECT: URL minus `scheme://`; otherwise `pathname+search` (reader parses queries from `fullPath`, not `uri`) |
| `host` | string | request host (URL hostname form) |
| `port` | number | request port |
| `isSSL` | bool | same as flow `isSSL` |
| `bodyData` | string | **base64 of the body bytes** (empty string when no body); reader `Buffer.from(e,"base64")` |
| `isWebSocketUpgrade` | bool | true when the flow has WS messages |
| `compressedBodyDataCount` | number \| absent | wire (still-compressed) body byte count; reader: `connectionLogDecoded = count>0 && has content-encoding` |
| `bodyCaptureTruncated` | bool | body capture hit a size cap |

### 5.3 `response`

| Field | Type | Semantics |
|---|---|---|
| `version` | `{major,minor}` | as above |
| `status` | `{code: number, phrase: string, strict: false}` | `strict` always `false` |
| `header` | `{entries: [...]}` | as request |
| `bodyData` | string | base64 |
| `error` | undefined | dropped (writer passes `void 0`) |
| `createdAt` | number (s) | response start (reader ignores) |
| `compressedBodyDataCount`, `bodyCaptureTruncated` | as request | |

### 5.4 `summary` (HTTPSummary)

`{serverIpAddress: string ("" when unknown), clientPort?, clientIpAddress?, serverPort?, clientPid?, clientName?, clientPath?, clientTLS?, serverTLS?, serverCertificate?}`.
Reader: `new HTTPSummary(clientIpAddress, clientPort, serverPort)` + setters;
all fields optional.

### 5.5 `client`

| Field | Type | Semantics |
|---|---|---|
| `pid` | number | process id (`-1` when unknown, reader coerces non-integers to -1) |
| `name` | string | process/app name — **reader requires a string**, else the client is dropped |
| `path` | string | executable/app path — **reader requires a string**; also the icon-storage key |
| `isSimulator` | bool | Apple-simulator flag (Windows exports: `false`) |
| `iconImagePath` | string \| null | legacy icon path |
| `bundleIdentifier` | string \| null | |
| `simulatorDevice` | object \| null | |
| `executablePath` | string | optional (stripped in sanitized exports) |
| `iconWrapper` | `{image: string}` | base64 PNG. Shared mode: the default 1x1 transparent PNG (`Hv`, generated by Electron — our writer embeds the equivalent standard PNG; exact byte content is *not* format-relevant since any base64 PNG string round-trips). Non-shared mode: the client's own icon |

### 5.6 `websocketMessageStorage`

```json
{ "receipts": [ {
    "message": { "maskBit": true, "payload": PAYLOAD, "finBit": true, "opcode": 1 },
    "from": "client" | "server",
    "createdAt": 1700000002.1,
    "scriptAction": "...",            // optional
    "originalMessage": { ... }        // optional, pre-scripting message
} ] }
```

`opcode`: `1` text, `2` binary, `8` close, `9` ping, `10` pong
(writer `buildOpCodeForWebSocketMessageProxymanLog`). `PAYLOAD` is exactly one
of:

- `{"text": ["<utf-8 message>"]}` (opcode 1)
- `{"binary": ["<base64>"]}` (opcode 2)
- `{"close": {"code": number, "reason": string}}` (opcode 8; code defaults 1000)
- `{"none": {}}` (ping/pong and anything else)

Reader (`zK.buildWebSocketMessageReceipts`): picks payload by shape,
`from==="client"` → FROM_CLIENT direction, `createdAt` × 1000 → timestamp.

### 5.7 `style`

`{comment?: string, color?: number, textStyle?: number}` — `color` is
Proxyman's persisted palette index; `textStyle` `0` = strike-through (only
value the writer emits). Reader maps `color` via the persisted-color table and
`textStyle!==undefined` → STRIKE_THROUGH. Comment is `style.comment`.

## 6. `connectionRecord` + trace members

Writer emits `{traceID: string, exchange: {...}}` when a trace was hoisted to
`SharedStorage/ConnectionTraces/trace_<n>`, or `{trace: {...}, exchange: {...}}`
inline. Structure (from `FlowConnectionRecord.toJSON` / `ConnectionTrace.toJSON`
@ ~5784700, and reader `FK.load`/`decode` @ 7414233):

```json
{
  "traceID": "<id>",
  "exchange": {
    "reused": false, "informational": [], "requestSent": true,
    "responseComplete": true, "truncated": false, "responseModified": false,
    "connectionClosing": false,                      // optional bool
    "startedAt": 1700000000000, "requestSentAt": 1700000000000, "completedAt": 1700000000000,
    "error": "optional string",
    "request":   { "line": "POST /v1 HTTP/1.1", "headers": [{key,value}...], "time": 1700000000000 },
    "informational": [ {line,headers,time} ],        // ≤ 8
    "response":  { "line": "HTTP/1.1 200 OK",   "headers": [...], "time": ... },
    "trailers":  { ... }                             // optional
  }
}
```

Trace JSON (per-connection, ≤128 events, header sizes bounded):

```json
{
  "id": "<id>", "number": 12, "host": "api.example.com", "port": 443,
  "state": "connecting|connected|closed|failed|...",
  "attemptCount": 0, "truncated": false,
  "events": [ { "kind": "trying|attemptFailed|connected|alpnOffer|tlsComplete|route|error|closed",
                "time": 1700000000000, "detail": "optional", "code"?: n, "version"?: n, "outgoing"?: bool } ],
  // optional string fields: resolvedHost, remoteAddress, localAddress,
  // selectedALPN, tlsVersion, cipher, verification, hostnameVerification,
  // trustRoots, state; optional numbers: connectedPort, dnsDuration,
  // dnsCompletedAt, attemptCount; optional arrays: ipv4, ipv6, offeredALPN;
  "certificate": { "connectionSubject", "connectionIssuer", "dnsName",
                   "notValidBefore", "notValidAfter" }   // all optional strings
}
```

Reader rules (`FK.load`): trace must be an object with string `id`, string
`host`, integer `port`, array `events`; `decode()` returns undefined unless
`exchange` is an object AND a trace with matching `traceID` was loaded —
a `connectionRecord` without its trace member is silently dropped.

**Our exporter omits `connectionRecord` entirely** (the engine keeps no
connection traces). This is the reader-tolerated absence; Proxyman opens such
flows without a Connection panel entry.

## 7. App icon storage ("shared mode")

Writer `Wv`: collect the first icon per client `path`. If any later flow with
the same path has a *different* icon, `shared = false`. When `shared` and at
least one icon exists, write `_shared/AppIconStorage` as
`{ "<client path>": { "imageWrapper": { "image": "<base64 png>" } } }` and give
every flow's `client.iconWrapper.image` the default 1x1 PNG. Otherwise no
storage member is written and each flow carries its own image
(reader fallback chain: storage[path] → own `iconWrapper.image`).

## 8. Reader algorithm (Proxyman `handleOpenProxyManLog`)

```
zip = adm-zip(file)
icons = JSON.parse(zip.readEntry("_shared/AppIconStorage"))   // optional, errors swallowed
traces = FK.loadArchive(zip, "SharedStorage/ConnectionTraces") // members under prefix, size ≤ 131072
for each zip entry:
    skip directories, "_shared/*", "SharedStorage/ConnectionTraces" (+ "/...")
    flow = zK.buildFlow(JSON.parse(entry))     // throws on bad JSON
return flows                                   // any throw aborts the whole import (error toast)
```

Implications our implementation honors:
- every flow member must contain a top-level `request`;
- `request.fullPath` must be an absolute URL parseable by `new URL`
  (IPv6 hosts need brackets);
- no file naming constraint on flow members.

## 9. Our implementation mapping (`src/main/proxymanlogv2.ts`)

`encodeProxymanLogV2(transactions)` → `Transaction[]` from
`src/shared/protocol.ts`:

- flow `id`/`name` = `String(t.seq)` (numeric string, reader `Number()`-safe);
- `createAt`/`proxyCreatedAt`/`timing.*` = ms → seconds float;
- `request.fullPath` = rebuilt absolute URL from scheme/host/port/path
  (IPv6 bracketed; `tunnel` flows get `https` on :443, `http` otherwise);
- `uri` mirrors `buildURI` (CONNECT → authority form; else `pathname+search`);
- `bodyData` = our base64 wire body verbatim;
  `compressedBodyDataCount` = decoded byte length (omitted when no body);
- `version` pair from our `httpVersion` string, including the HTTP/3 quirk;
- `summary` from `remoteAddress`/`request.port`/client pid/name;
- `client` from `ClientInfo` (`processName ?? displayName` as name/path,
  `pid ?? -1`, `bundleId`, own or default icon per §7);
- `wsFrames` → receipts with exact payload/opcode mapping (close frames are
  decoded into `{code,reason}` per RFC 6455: 2-byte code + utf-8 reason);
- `style` from `comment`/`highlight`/`strike`.

### Documented deviations / unknowns (inference marked)

- **No `connectionRecord`/trace members.** The engine does not keep
  connection traces; a trace-less `connectionRecord` is dropped by Proxyman's
  reader anyway (§6), so we omit the field. *Verified reader behavior; our
  data simply lacks the source.*
- **`style.color` semantics**: we pass our `highlight` (0–5) index through as
  Proxyman's persisted color index. The palette mapping is an **assumption** —
  worst case a wrong-but-valid color; no structural risk.
- **Default icon bytes**: Proxyman generates its 1x1 PNG via Electron
  `nativeImage` at runtime; the literal bytes are not recoverable from the
  bundle. We embed a standard 1x1 transparent PNG. *Any* base64 string is
  accepted by the reader (verified in `zv`), so this cannot break imports.
- **`request.scheme` value set** for `tunnel` flows is normalized to
  `https`/`http` in the JSON (Proxyman's exact stored value for CONNECT flows
  was not observable from static data; the field is ignored by the reader).
- **Sanitized export mode** (`t` parameter of `getProxymnanLogV2Buffer`,
  which strips client paths/headers) is not implemented — our CLI has no
  privacy-sanitized export mode.
- `timezone` mirrors the writer's zero-stripping quirk; the reader ignores it.

## 10. Verification

`Scripts/test_proxymanlogv2.mjs` (86 assertions, all passing) encodes a
fixture set (HTTP POST with JSON body + headers, HTTPS/h2, WS flow with
text/binary/ping/pong/close frames, no-response flow), decodes it back with
the codec's reader, and asserts:

- container bytes: LFH/CD/EOCD signatures, version-needed 10, EFS flag
  0x0800, version-made-by 2580, external attrs 0x81A40000, DEFLATE/STORE
  selection, CRC-32, inflate of a member payload;
- member layout: `request_<host>_<8hex>` names, minified JSON,
  `_shared/AppIconStorage` shared/non-shared behavior;
- round-trip fidelity of every field listed in §5 for each fixture flow;
- the reader hard requirement (`new URL(fullPath)`) for every flow;
- an independent strict ZIP reader (`yauzl`, already in node_modules) opens
  the archive with the same entry table;
- a Proxyman-authored archive shape (trace + icon storage + flow) is routed
  to the right buckets by our reader.
