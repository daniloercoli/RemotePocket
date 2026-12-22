# RemotePocket E2EE v2 · Live HD

I use `rp-e2ee-v2` for one screen video track from Android and one ordered,
reliable control DataChannel. Both share the same WebRTC peer connection.
The [v1 profile](e2ee-v1.md) still defines Standard mode, identity formats,
pinning, signature encoding, the device password challenge and lease renewal.
The following rules apply to v2.

## Selection and compatibility

1. On the paired phone I select Live HD with the session closed. Android sends
   `device_hello` with `capabilities.e2eeProtocol = "rp-e2ee-v2"` and
   `capabilities.mediaProjection = true`. The latter advertises the selected
   mode. Screen access still requires a local decision.
2. The browser snapshots those capabilities before requesting a challenge and
   includes `videoProtocol: "rp-e2ee-v2"` in `session_start_request`. Omitting
   the field selects v1. The server checks the current Android socket and
   rejects a mismatch with `SCREEN_MODE_MISMATCH`. A stale database entry
   cannot authorize a session.
3. I bind the protocol to the route and send it as `protocol` in both
   `session_start` and `session_started`. Both peers check the agreed value
   before accepting signaling. Changing mode requires a new session.
   I never retry a failed v2 session with JPEG.

## Signed offer and answer

I keep the v1 envelope and signature input layout, replacing the first line
of the signed text with `RP-E2EE-SDP-2`. I sign the complete SDP after ICE
gathering, including its original line endings, with one offer and one answer.
The browser verifies the pinned Android key. Android checks its local browser
approval. A known browser still needs a new screen-sharing grant.

I require exactly one `m=application` section for UDP/DTLS/SCTP and one
`m=video` section for UDP/TLS/RTP/SAVPF. Both have active ports, distinct
MIDs in one BUNDLE group and the same SHA-256 DTLS fingerprint. The browser
offers `recvonly` video and Android answers `sendonly`. I reject audio,
additional media, reversed directions and renegotiation. The data channel
label is `rp-e2ee-v2`. Media uses SRTP with DTLS key negotiation. ICE and
TURN policies remain unchanged.

Applying the BUNDLE answer can move SCTP onto the video transport. For
diagnostics I follow the current `pc.sctp.transport` and detach the listener
from the previous transport when it changes.

## Local consent and termination

I negotiate an idle video source. Once the authenticated data channel opens,
Android waits for outstanding gestures to finish and shows the browser
fingerprint in RemotePocket. Local confirmation launches the system capture
dialog. I bind its result to a single in-memory request ID. I start the
`mediaProjection` foreground service only after a positive result, then
start capture while the device is unlocked. I never persist the grant.

The browser sends `e2ee_ready` after authentication. Android sends its own
`e2ee_ready` only after capture starts. The server acknowledges readiness
after both. Until then Android drops remote input. The console also waits
for a decoded frame before enabling controls. I keep renewing the 15-second
lease every 5 seconds throughout the 120-second negotiation window.

Denial, local stop, a screen-off event, projection revocation, expired
authorization, peer failure or loss of the signaling connection closes the
session. I release the virtual display, encoder resources and foreground
service. A new session requires a fresh grant.

## Video and control

I prefer H.264 when the peers support it and allow VP8. WebRTC adapts the
rate within the selected limits. The browser displays the negotiated codec
and inbound frame rate when the receiver reports them.

| Profile | Maximum short edge | FPS limit | Bitrate limit |
|---|---:|---:|---:|
| Economy | 540 px | 15 | 2 Mbit/s |
| Auto | 720 px | 30 | 4 Mbit/s |
| Smooth | 720 px | 60 | 6 Mbit/s |

I preserve aspect ratio, round to even pixels and cap the long edge at
1920 px. I resize the current capture on rotation. The browser uses the
decoded video dimensions for input, including when WebRTC scales down.

Control messages keep v1 sequencing, type and length limits. For both
`input_tap` and `input_swipe` I include integer `screenWidth` and
`screenHeight` in the top-level message. Android maps each coordinate from
the decoded frame to the full display, preserving the first and last pixel.
I ignore a gesture if the frame's aspect ratio differs from the current
display by more than 3.5%. There are no JPEG chunks or `frame_ack` messages
in v2. WSS carries signaling, presence and authorization only.

For reproducible emulator runs see [verification](../Server/docs/e2ee.md#verification).
