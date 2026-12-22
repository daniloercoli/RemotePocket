# End-to-end sessions

RemotePocket uses an authenticated WebRTC DataChannel for control input and
Standard screenshots. Live HD sends a separate video track over DTLS-SRTP.
HTTPS/WSS carries login, device-password authorization, signed
signaling and session leases. The backend no longer accepts screenshot packets
or input commands over WebSocket; incompatible agents must be updated.

The profiles are [rp-e2ee-v1](../../protocol/e2ee-v1.md) and
[rp-e2ee-v2](../../protocol/e2ee-v2.md). The implementation uses
ECDSA P-256 application identities and native WebRTC DTLS/SCTP. PQC qualification
is deferred until E2EE has completed field validation.

## First association

1. Pair Android with the account using the existing pairing code and device password.
2. Open the Android app and read its **device identity fingerprint**.
3. In **Dispositivi**, choose **Autorizza questo browser** on the phone's card.
   Save the entire phone fingerprint obtained from the phone or a trusted channel.
4. Choose **Apri sessione** with the device password while the phone is online.
   Keep Android open. Check that the **browser fingerprint** and **phone
   fingerprint** each match the corresponding value on both ends before approving.
5. In Standard, screen images and control become available after authenticated
   negotiation. In Live HD, confirm sharing on the phone and wait for the first
   decoded frame. Approval of a browser persists across sessions. Approval of
   screen capture applies to a single Live HD session.

## Authorize another browser

Sign in to the same account on the new PC or browser and repeat steps 2–4 on
the existing card. No new pairing code is needed. Several browsers can stay
approved, with one remote session at a time per phone.

Each browser profile/account has its own identity in IndexedDB. Device pins are
local to that profile/account. Android generates its identity in Keystore and
keeps browser approvals locally. Private identity keys never go to the backend.

Clearing browser data requires a new browser approval. Reinstalling the Android
app and losing the device identity requires a new pairing. Email account
recovery does not recreate E2EE trust. On Android 0.3.4+, **Browser autorizzati**
lets you name and revoke browsers individually. Names stay on the phone.
Revocation ends the selected browser's session and leaves other approvals intact.
Replacing a device pin is an explicit action and closes affected sessions.

## Network configuration

With `MYDESK_WEBRTC_ICE_SERVERS=[]`, only reachable host candidates are available.
Use a maintained STUN/TURN service for mobile networks and restrictive NATs.
The service must relay packets without terminating the peers' DTLS connection.

Example backend environment, using TURN REST:

```dotenv
MYDESK_WEBRTC_ICE_SERVERS=[]
MYDESK_WEBRTC_ICE_TRANSPORT_POLICY=relay
MYDESK_WEBRTC_TURN_URLS=["turn:turn.example.com:3478?transport=udp","turn:turn.example.com:3478?transport=tcp"]
MYDESK_WEBRTC_TURN_SECRET=<independent-random-secret-at-least-32-characters>
MYDESK_WEBRTC_TURN_TTL_SECONDS=600
```

Set the same shared secret on the TURN server. Prefer a mounted
`/run/secrets/MYDESK_WEBRTC_TURN_SECRET` file in production; an environment value
takes precedence, so remove an empty environment override when using the file.
Keep clocks synchronized. Clients receive session-bound temporary credentials,
never the shared secret. `relay` requires configured TURN; `all` permits direct
paths and exposes peer addresses to each other. Signaling still sees ICE metadata.

TURN needs its listening port and configured UDP relay port range reachable.
For `turns:`, configure its trusted TLS certificate and the corresponding port.
Restrict relay destinations, quotas and bandwidth according to the TURN operator's
documentation. Verify a relay-only session on the deployment network; a LAN
session does not establish mobile/TURN compatibility.
[coturn TURN REST configuration](https://github.com/coturn/coturn/blob/master/README.turnserver)

## Session behavior

Negotiation has a 120-second deadline, including first approval. Both peers renew
their authorization every 5 seconds; an unrenewed 15-second lease closes E2EE.
WSS loss, logout, session end, local pause or revocation also closes the data channel.
No fallback sends content through the old plaintext path.

Standard screenshots use bounded 16 KiB binary chunks, with one frame under assembly and a
2 MiB sender queue budget. Input JSON is bounded to 64 KiB and has an increasing
session sequence. Android validates commands locally; the backend cannot inspect
their plaintext. The browser acknowledges each complete screenshot on the
same DataChannel. While a frame is in flight only the newest
pending capture is retained. See the [protocol](../../protocol/e2ee-v1.md#data-channel)
for compatibility with older clients.

Live HD requires the 0.4.0 Android app and a v2-capable server and console.
A stale console or mismatched capabilities can produce `SCREEN_MODE_MISMATCH`.
Android starts capture and accepts control only after local MediaProjection
consent. The console waits for the first decoded video frame before enabling
input. Denial or revocation closes the session. Existing v1 devices still use
Standard. See the [upgrade checks](../README.md#upgrade-to-live-hd).

## Verification

Run the backend and console regression suites and Android unit tests normally.
Additional targets exercise actual native/browser DTLS:

- Android: `./gradlew :app:connectedDebugAndroidTest` with an API 30+ emulator or
  a device. Keystore and a native bidirectional DataChannel are exercised.
- Browser: `node tests/e2ee_browser.integration.cjs`, with `playwright-core`
  available to Node and Chrome installed. Optional `PLAYWRIGHT_MODULE` selects
  the module path. This tests browser peers, signatures, altered SDP, wrong pins
  and lease expiry.
- Browser–Android: `node tests/e2ee_android.integration.cjs`, after installing
  both debug/test APKs and enabling the accessibility service in a disposable
  API 30+ emulator. The target starts a temporary local backend and uses the
  shipped console and Android client. Its instrumentation-only fixture approves
  the test browser; no approval bypass exists in shipped app code.

For Live HD, use a disposable API 35 emulator with a 1080 × 2400 display
and set `E2EE_TEST_VIDEO` to `accept`, `deny`, `lock` or `repeat`. The driver selects
the mode in the app and taps the actual Android system dialog. The positive
cases check video decoding, rotation, gestures, Home and capture shutdown.
The repeat case stops sharing locally and checks that a trusted browser still
needs a fresh decision on the next session.
Leave the variable unset for JPEG. Set `E2EE_TEST_MOBILE=1` for the touch UI.

For an isolated relay test, run a temporary coturn listener bound to host
loopback on TCP port 19348, with ephemeral REST credentials and a fresh
test-only secret. Forward that port to the disposable emulator with
`adb -s emulator-5554 reverse tcp:19348 tcp:19348`. Supply the same temporary
secret through `E2EE_TEST_LOCAL_TURN_SECRET`. The test forces relay-only ICE
and checks the actual selected pair. Remove the mapping with
`adb -s emulator-5554 reverse --remove tcp:19348` after the test. Keep
production TURN credentials out of the test environment.

The Android target defaults to `emulator-5554` and `http://10.0.2.2:8765`; override
`E2EE_TEST_SERIAL`, `E2EE_TEST_PORT`, `E2EE_TEST_PYTHON`, `E2EE_TEST_ADB` or
`E2EE_TEST_CHROME` as needed. Local reports are written under `.e2ee-lab/`.
This target accepts emulator serials only and replaces the test app's configuration.
The emulator's user-mode NAT cannot resolve the host's multicast `.local` ICE
candidates: this laboratory target disables Chrome's mDNS candidate hiding only
for that run. Production clients keep browser defaults and need qualified ICE
configuration. A controlled physical-device pilot is a separate release gate.

## Trust boundary

The relay cannot derive content keys from signed signaling. It can observe
metadata, deny service or withhold revocation updates; leases bound the lifetime
of stale authorization. The origin distributing console JavaScript remains
trusted: malicious replacement code or endpoint compromise can expose plaintext.
Non-exportable keys do not remove that limitation. E2EE is not a security
certification and does not imply post-quantum protection.
