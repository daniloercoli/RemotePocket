# RemotePocket E2EE v1

Profile: `rp-e2ee-v1`. WebRTC DataChannel carries all screen and input content.
WSS carries account/session authorization, complete signed SDP and heartbeats.
No plaintext content fallback exists. PQC is outside this profile's qualification.

## Identities and trust

Each browser profile/account and Android configuration owns a locally generated
ECDSA P-256 identity. Public keys are canonical DER SubjectPublicKeyInfo (91
bytes), encoded as unpadded base64url. Key IDs are lowercase SHA-256 hex of DER.
Signatures use SHA-256 and IEEE P1363 `r || s` (64 bytes), unpadded base64url.
Android converts its signature provider's DER encoding; browser Web Crypto uses
P1363. Keys and session secrets never pass through the backend.

The operator copies/compares the Android identity fingerprint from the phone
into this browser's local device pin before starting a session. The Android app
shows the requesting browser's full fingerprint for comparison with the browser
and requires local approval for a new key. A previous remote-control session is
closed before approval is offered. Existing approved keys need no repeated
consent. Local revocation removes approval and terminates the current session.
Account/password recovery does not recreate either endpoint's trust.

This verifies endpoints with a trusted client. The origin distributing browser
JavaScript remains trusted; modified JavaScript can read plaintext or misuse keys.

## Authorized session and signaling

The existing device-password challenge authorizes a session on the server. It
does not establish E2EE. Server `session_start` (Android) and `session_started`
(browser) include `protocol: "rp-e2ee-v1"`, `sessionId`, `deviceId`, `iceServers`,
`iceTransportPolicy` (`all` or `relay`) and `leaseSeconds: 15`.
Android advertises `capabilities.e2eeProtocol: "rp-e2ee-v1"` in `device_hello`.
An incompatible device cannot start a session.

The browser is the offerer; Android is the answerer. ICE gathering completes
before signing the SDP. There is no trickle ICE or renegotiation in v1. Exactly
one offer and one answer are allowed per server session. On restart a fresh
authorized session, nonce and WebRTC peer connection are required.

Both directions send this control envelope:

```json
{
  "type": "e2ee_signal",
  "sessionId": "ses_...",
  "deviceId": "dev_...",
  "kind": "offer",
  "publicKey": "unpadded-base64url-SPKI",
  "browserKeyId": "64-lowercase-hex",
  "nonce": "64-lowercase-hex",
  "offerHash": "64-lowercase-hex",
  "sdp": "complete SDP",
  "signature": "unpadded-base64url-P1363"
}
```

`kind` is `offer` from the browser and `answer` from Android. `publicKey` is the
sender's identity. `browserKeyId` always identifies the browser. The browser
generates a cryptographically random 32-byte `nonce`. `offerHash` is SHA-256 hex
of the offer SDP's exact UTF-8 bytes. The answer echoes the browserKeyId, nonce
and offerHash; no normalization of SDP line endings occurs.

The signed UTF-8 text is exactly the following, including the final LF:

```text
RP-E2EE-SDP-1
{kind}
{deviceId}
{sessionId}
{browserKeyId}
{nonce}
{offerHash}
{sha256hex(sdp UTF-8)}
```

IDs are bounded ASCII identifiers without newline. Nonces and hashes are exact
lowercase 64-character hex strings. Maximum SDP is 32,768 UTF-8 bytes. Endpoints
verify signatures, role, device, session and transcript binding before accepting
the peer description. The browser also verifies the answer key against its local
device pin. Android verifies the browser key against local approvals, or requests
local approval before signing an answer. Changed keys fail closed.

The backend validates public formats, direction, ownership and transcript
consistency and routes messages only within the authorized session. It cannot
replace endpoint signature verification. It stores no endpoint private key.

## Data channel

Exactly one reliable, ordered channel has label `rp-e2ee-v1`. Control input is
UTF-8 JSON with the existing input_* shape plus `sessionId` and a strictly
increasing positive integer `seq`, starting at 1 per session. Android validates
session, sequence, type, coordinates, text and rate/size limits locally.

In Standard mode, `input_global_action` with `action` set to `WAKE_SCREEN`
requests display wake during a verified session. The agent ignores the request
when the display is already interactive. Android retains control of the lock
screen. The JPEG header reports `displayState` as `off`, `locked` or `on`.

ScreenFramePacket remains uint32LE JSON-header-length, UTF-8 JSON header and
JPEG bytes. Its maximum total packet is 8 MiB. It is sent as binary chunks:

| Offset | Bytes | Value |
| --- | --- | --- |
| 0 | 4 | ASCII `RPF1` |
| 4 | 4 | uint32LE frame ID |
| 8 | 4 | uint32LE total packet bytes |
| 12 | 4 | uint32LE byte offset in packet |
| 16 | up to 16,368 | packet data |

Every binary screen chunk is at most 16 KiB; JSON input is limited to 64 KiB
UTF-8 and 10,000 text characters. Frames are serialized without
interleaving; the receiver keeps at most one bounded frame under assembly and
rejects invalid offsets, lengths and repeated/completed IDs. Senders reserve
buffer space before a frame and drop the whole frame if it exceeds the 2 MiB
queue budget; they do not intentionally send partial frames. The receiver checks
the assembled header and JPEG limits before rendering. DTLS supplies encryption,
integrity and record replay protection; no second custom content cipher is used.

For each frame, after reassembly, validation and handoff to the viewer,
the browser returns `{"type":"frame_ack","sessionId":"…","seq":1,"frameId":1}`
on the same DataChannel. This confirms receipt, before any guarantee of display.
Receipts share the input sequence and never dispatch actions or count against
the user command rate. They never travel over the signaling WebSocket.

While waiting for a receipt Android keeps only the newest complete capture.
Frame IDs can skip. Every send requires a drained local channel. After the first
frame, sending resumes only on receipt of the exact outstanding ID. This rule
applies even when delivery takes many seconds. Closing the session discards the
pending capture.

## Readiness, lease and termination

Each endpoint sends `{"type":"e2ee_ready","sessionId":"..."}` only after
peer authentication and an open DataChannel. The backend tracks readiness of
both peers; readiness is not a substitute for local cryptographic verification.
No screen/input is sent before local authenticated readiness.

During negotiation and use, each endpoint sends WSS heartbeat with sessionId
every 5 seconds. A current authorized route receives `heartbeat_ack` with that
sessionId and `leaseSeconds: 15`. Missing valid acknowledgments for 15 seconds
closes the DataChannel. Negotiation has an overall 120-second deadline, including
local consent. Session end, logout, pause, revocation or WSS loss closes pending
and ready peer connections and stops capture/input. An open peer connection must
not outlive the authorized server session.

Server ICE configuration comes from `MYDESK_WEBRTC_ICE_SERVERS` (JSON array,
default `[]`) and `MYDESK_WEBRTC_ICE_TRANSPORT_POLICY` (`all` by default).
`MYDESK_WEBRTC_TURN_URLS`, `MYDESK_WEBRTC_TURN_SECRET` and
`MYDESK_WEBRTC_TURN_TTL_SECONDS` optionally generate TURN REST credentials using
username `expiryUnix:sessionId` and base64 HMAC-SHA-1. The shared secret remains
on the server; clients receive only temporary credentials. Empty
ICE configuration supports reachable host candidates only; mobile/NAT networks
generally need qualified STUN/TURN. TURN credentials and topology must be operated
and tested separately. SDP/ICE expose connection metadata to the signaling service.
