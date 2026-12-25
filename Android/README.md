# RemotePocket Android app

The Android app connects a device to the RemotePocket server. It uses an accessibility service for remote input and Standard screenshots. Live HD uses Android MediaProjection for video.

## Requirements

- Android Studio, JDK 17 and Android SDK Platform 35.
- An Android device or emulator. Standard screenshots require Android 11 / API 30 or newer. The minimum install version is Android 8 / API 26.
- A running [RemotePocket server](../Server/README.md).

The project includes the Gradle Wrapper, so a separate Gradle installation is not required.

## Install from a portal

On the Android phone, select **Scarica per Android** on the login page or in
**Panoramica**. From a computer, scan the QR code with the phone. It contains
only the public APK URL. Check the domain before opening the file and confirm
installation on the phone. The download does not pair the device or grant access.

The official build suggests `https://app.remotepocket.ercoliconsulting.eu`.
You can edit it for another server. An existing pairing keeps its stored URL.
The debug and release builds use the same application ID and different signing
keys. Switching between them requires removing the previous build and pairing
again.

## Sign a portal release on Windows

Use PowerShell 7.2+, JDK 17 or 21, `ANDROID_HOME` and Build Tools 35.0.0.
Run from the repository root.

```powershell
# Only for the first release of a new distribution
.\Android\scripts\Build-Release.ps1 -InitializeKey
# Subsequent releases, after increasing versionCode and versionName
.\Android\scripts\Build-Release.ps1
```

For a self-hosted build add `-ServerUrl https://portal.example.org`. Gradle
also accepts `-PremotePocketServerUrl=https://portal.example.org`. Use a bare
HTTPS origin. The script runs release unit tests, checks alignment, signs the
APK, verifies its signature and stages the [two public files](../Server/README.md#android-download).

Keep `%USERPROFILE%\.android\RemotePocket\release.p12` and the signing password
in separate secure backups. The local `release.password.dpapi` is encrypted for
the current Windows account. Copying that file alone to another computer does
not recover the password. Keep the original key for [future Android updates](https://developer.android.com/studio/publish/app-signing).
Never ship the key or its password to the server or commit them to Git.

## RemotePocket Beta

The [test portal](https://test.remotepocket.ercoliconsulting.eu/) distributes
**RemotePocket Beta** (`com.ercoliconsulting.mydesk.beta`). Install it alongside
the stable app. Create a test account, verify its email address and generate a
pairing code on the test portal. On the phone, enable **RemotePocket Beta –
Controllo remoto** and pair the device in the Beta app. The stable app keeps
its existing pairing. To test video, select **Live HD** in **Modalità di
trasmissione** and approve Android's screen capture prompt.

To sign a Beta update on the original Windows account, increase the version
and run from the repository root.

```powershell
.\Android\scripts\Build-Release.ps1 -Beta
```

The Beta build sets the test portal as its default server. The script reuses
`%USERPROFILE%\.android\RemotePocketBeta\release.p12` and its DPAPI-protected
password. Keep separate secure backups of this key and password. If either is
missing, recover the original signing credentials before building an update.

Deploy `RemotePocket.apk` and `release.json` together from
`Android/app/build/outputs/apk/beta/publish/` to the test portal only.
The stable download directory stays unchanged.

## Run from Android Studio

1. Open this `Android` folder as a project.
2. Set the Gradle JDK to 17 in Android Studio settings.
3. Install Android SDK Platform 35 through the SDK Manager and let Gradle sync finish.
4. Connect a device with USB debugging enabled and accept its authorization prompt, or start an emulator.
5. Select the `app` run configuration and click **Run**.

Android Studio builds, installs and opens the debug app.

## Build from a terminal

Run these commands from the `Android` folder. Set `JAVA_HOME` to your JDK 17 installation. Set `ANDROID_HOME` to your Android SDK directory, or let Android Studio create `local.properties` with the SDK path. That file is ignored by Git because the path is specific to your computer.

On macOS or Linux:

```bash
./gradlew :app:assembleDebug
```

On Windows, in PowerShell:

```powershell
.\gradlew.bat :app:assembleDebug
```

The APK is written to `app/build/outputs/apk/debug/app-debug.apk`.

To install it on a connected device or running emulator:

```bash
./gradlew :app:installDebug
```

On Windows, use `.\gradlew.bat :app:installDebug`. Open **RemotePocket Agent** from the device's app list after installation.

The application ID is `com.ercoliconsulting.mydesk`. Android installs this build alongside any earlier build with a different ID. Pair again, grant permissions to the new app and verify its new fingerprint. The old installation retains its own settings and permissions.

## Pair with the server

1. Open the web console on your computer and log in. On a new server, create the first owner account first.
2. Create a pairing code in the console. It has 8 characters, works once and expires after 10 minutes by default.
3. Check that the server URL matches your console. Enter a device name, the code and a device password of at least 8 characters.
4. Tap **Associa dispositivo**.
5. Tap **Accessibilità** below the status panel and enable **RemotePocket – Controllo remoto** in Android settings. The shortcut is available before and after pairing. Check its status when you return to the app.
6. Confirm **Connetti** when the app offers to connect, or configure SMS/Telegram activation below. Before the first session, complete the endpoint identity checks below; then enter the device password in the console and open a session.

The device password is separate from the account password. The app does not save the pairing code or device password. It saves the server URL, device ID and name, and stores the device token and dedicated wake key encrypted with Android Keystore.

## After removal from the console

From 0.3.3, a rejected connection prompts the app to [confirm removal with the paired server](../Server/docs/device-authentication.md#device-removal). An offline phone checks when it tries to reconnect. If the check fails, the app retries when reopened after rejection. A revocation alone, network failure or unsupported server leaves the local pairing intact.

On confirmation, **Dispositivo rimosso dalla console** replaces the dashboard. The app clears the token, wake settings, device signing key and approved browsers. It keeps the server address for **Associa dispositivo**. Generate a new code in the console, pair again and verify the new fingerprints. Android permissions, personal files and other apps are unaffected.

## Verify the browser and phone identities

The app generates a P-256 signing identity locally in Android Keystore. Its
private key is never sent to the server. In **Identità e console autorizzate**,
tap **Copia impronta** (app 0.3.5+) to copy the phone's 64-character SHA-256
fingerprint without spaces. You can paste it into a private message to yourself
and copy it from the computer. The app only writes to the clipboard.
On the new PC or browser, sign in to the same account, open **Dispositivi** and
choose **Autorizza questo browser** on the existing phone's card. Paste the
fingerprint, compare it with the phone and save it. When the phone is online,
enter the device password and choose **Apri sessione**.

When a new browser requests a session, open the Android app to see **Verifica
le impronte**. Compare every group under **Browser** and **Questo dispositivo**
with the corresponding browser and pinned phone fingerprints. Optionally enter
a local name such as “PC ufficio”. Approve only if both match. The 90-second
countdown continues across rotation and app switches. Rejecting, cancelling
or letting the request expire denies the
session. No screenshots or input are enabled while approval is pending.
Previously approved browser keys can reconnect without repeating local approval.
Changing browser/profile, clearing its storage or recovering an account does not
recreate endpoint trust.

From Android app 0.3.4, **Browser autorizzati** lists each approved browser with
its full fingerprint. Use **Rinomina** to change its local name or **Revoca** to
remove just that browser and end its session if active. Existing approvals
survive the update. **Revoca tutte le console** removes all approvals and ends
remote control. To add another browser, keep the current pairing. If you tap
**Associa di nuovo**, **Mostra istruzioni** takes you back to the fingerprint.
Completing a replacement pairing creates a new card in the console, replaces
the phone's signing identity and clears all previous browser approvals.

Signed WebRTC descriptions bind the endpoint identities to the native DTLS
DataChannel. Standard screenshots and commands use that channel. Live HD
sends screen video over SRTP. WSS carries signaling, authorization and
heartbeats. No plaintext content fallback exists. An expired
15-second authorization lease, WSS loss, pause, revocation or session end closes
the peer connection. The browser's JavaScript origin remains trusted.

This profile is classical E2EE; it makes no post-quantum qualification claim.
See the [Standard protocol](../protocol/e2ee-v1.md) and [Live HD protocol](../protocol/e2ee-v2.md) for wire formats and limits.

### Choose the screen mode

In Android app 0.4.0, open **Modalità di trasmissione** on the paired phone with the session closed. The phone remembers the selection and video profile. Live HD requires a server and console that support `rp-e2ee-v2`.

- **Standard · Screenshot JPEG** is the default. It remains suitable for a trusted browser when nobody is at the phone.
- **Live HD · Video WebRTC** offers **Automatica** (up to 30 fps), **Risparmio dati** (15 fps) and **Fluida** (60 fps). These are upper limits. Open RemotePocket on the unlocked phone after starting the session. Verify the browser, choose **Continua con Android** and confirm screen sharing in the system dialog. The browser can then see the entire display and control the device. No audio is sent.

Use **Interrompi sessione** in the app or the foreground notification to stop sharing. On Android 13 and later the app offers an optional button to enable the notification. Locking the display also ends Live HD. The next connection requires fresh consent, including after an SMS or Telegram wake. Refusing ends the session. To switch to JPEG, select Standard on the phone before reopening the session.
Remote networks generally require a configured and qualified STUN/TURN service;
the default empty ICE list supports reachable host candidates only.

## Connect by opening the app

With **Mantieni connessione al server** OFF, opening or returning to the app offers
**Connettersi al server?** when the paired device is idle and accessibility is ready.
Check the URL under **Indirizzo del server** and choose **Connetti** to make the
phone available for interactive support. If the address requires a VPN, connect
the VPN separately first.

Choose **Non ora** to keep waiting locally. While waiting, tap **Connetti al server**
at the top of the screen to reopen the dialog. After **Sospendi controllo**,
tapping **Riprendi controllo** also brings back the dialog. Only **Connetti**
in the dialog starts a manual connection.

This option needs no SMS/Telegram permissions or wake key. It opens the existing
authenticated WebSocket for up to 10 minutes, keeps it open during a session, then
allows 5 minutes after the session ends. The operator still opens the session from
the console using the device password. The app records **Conferma nell’app** as the
last activation channel; it sends no SMS/Telegram wake receipt to the server.

There is no prompt while continuous mode is ON, the agent is connecting, online,
in a session or reconnecting, or control is paused. The offer waits for pairing
and accessibility to be ready. After you decline or dismiss the dialog, it
won't appear automatically again until you reopen the app, even if you rotate
the screen. If an SMS or Telegram activation arrives while the dialog is visible,
the dialog closes without opening a second connection or extending the existing
window.

## SMS and Telegram activation

After pairing, open **Connessione → Attivazione e batteria** for the optional permissions and the last activation channel.

**Mantieni connessione al server** defaults to OFF, including after an upgrade without a saved preference. Until a local confirmation or wake command, the agent waits locally, with no server socket, heartbeat or polling. Enable it to keep the old continuous connection behavior.

1. Ensure the server has `MYDESK_ENCRYPTION_KEY` configured. Pairing or the first run of an upgraded agent provisions its wake key without changing the existing pairing. A failed setup remains visible; use **Riprova configurazione attivazione** after correcting it. No automatic retry loop runs.
2. For SMS, tap **Abilita ricezione SMS** and grant the permission. Use a SIM that can receive SMS. Android classifies `RECEIVE_SMS` as hard restricted: the APK installer must allowlist it as well as the user granting it. Verify your enterprise installation procedure on the actual device; no inbox-reading or SMS-sending permission is requested.
3. For Telegram, tap **Abilita accesso notifiche Telegram** and allow RemotePocket. The official Telegram/Telegram X app must receive and publish the message text in its notification. There is no installation check and no bot requirement. Disabled notifications, hidden previews, an open conversation, work-profile restrictions or delivery suppression can prevent activation.
4. On sideloaded APKs, Android may require **Allow restricted settings** in app information before accessibility/notification access can be enabled. Exclude RemotePocket from battery optimization using the app's settings button; verify any additional manufacturer background restrictions during provisioning.

Once setup is complete, **In attesa di connessione dall’app, SMS o Telegram** is the expected idle state with continuous connection OFF. The console can show the device as offline while it is waiting. You may enable either reception channel or both; no preferred-channel selection is required.

### Each time support is needed

1. In the console, choose **Attiva tramite SMS o Telegram** on the target device, then **Copia**. The console generates a signed command but does not send it.
2. For **SMS**, send exactly that text, without additions, to the target device's SIM number. Make sure the messaging app sends an SMS, not RCS or another chat format.
3. For **Telegram** instead, paste the same text into a conversation with the account used on the target Android device. Telegram must produce a notification containing it there. Opening the chat on another computer is not enough, and the recipient does not need to tap the notification.
4. Wait for the console to report the device online. Enter its device password and choose **Apri sessione**. The wake message enables a connection; session authentication remains required.

The command must be received before its expiry, ten minutes after generation. Once accepted, it opens a separate ten-minute connection window measured from receipt. The same command can activate only once, even across restarts or delivery through both channels. Neither sender name nor phone number replaces signature verification. The app shows the last activation channel. A wake command connects the agent to the server. Live HD still requires someone at the phone to approve screen sharing for each session.

No local tap is needed to connect. The device still needs internet for the server connection, and accessibility must already be enabled. If no session starts, connection attempts stop 10 minutes after receipt. After a session ends or loses its connection, the agent remains available/retries for at most 5 minutes; a new session cancels that deadline. Additional messages while awake do not extend it. A reboot returns on-demand mode to local waiting.

Turning continuous mode OFF disconnects immediately when idle, or 5 minutes after the current session ends. Pausing always disconnects and ignores wake messages. A wake command does not unlock the screen, enable accessibility, or bypass the device password.

See the [complete workflow, timing example, troubleshooting and hardware checklist](../Server/docs/wake-activation.md).

## Server address

| Setup | URL to enter in the app |
| --- | --- |
| Android Studio emulator, server on your computer | `http://10.0.2.2:8000` |
| Physical device on the same network | `http://<computer-lan-ip>:8000` |
| Deployed server | `https://<your-domain>` |

For a physical device, start the development server with `--host 0.0.0.0`, connect both devices to the same network and allow inbound port 8000 on the computer. Do not enter `localhost` as the phone's server address.

Debug builds allow HTTP for local development. Release builds require HTTPS with a trusted certificate.

## During a session

Keep the device unlocked and the accessibility service enabled. The console displays JPEG screenshots in Standard and a video stream in Live HD. In both modes you can send taps and swipes, enter text in supported fields and use Android navigation buttons. Text input depends on the app and field being controlled.

Use the pause button in RemotePocket Agent to disconnect and stop remote control. The pause stays active after a restart; resume restores local waiting or the continuous connection, according to the saved preference. Removing the local configuration lets you pair again. To revoke access on the server, use the device's revoke button in the console.

If the network connection drops, the app tries to reconnect. Open a new remote session once it is online again. Invalid or revoked credentials require a new pairing.

## ICE diagnostics on Android

On the paired phone, turn on **Diagnostica → Log di debug ICE** before opening
a session. Close the session, then turn logging off. From an authorized computer
with USB debugging enabled, copy the file with ADB.

```sh
adb pull /sdcard/Android/data/com.ercoliconsulting.mydesk/files/remotepocket-ice.log .
```

Logging starts off. Each recording replaces the previous file and stops after
15 minutes, at 128 KiB or when the app process exits. The file stays on the
phone until replaced or deleted with **Elimina log**. Controls are disabled
during remote control. The app never uploads this file.

Each `peer` number identifies one attempt within the recording. Compare the
candidate counts in `answer` (sent for signing) and `close` (last local SDP).
`selected` shows the candidate pair, which can change during negotiation.
Times are milliseconds from recording start. The log omits addresses, raw
SDP, identifiers, credentials, screen content and commands.

Android can report ICE completion before STUN or TURN candidates arrive.
With these services configured, the app rechecks the native SDP and waits
for 250 ms of stable candidate types once the expected types appear. The
extra wait is capped at 3 seconds from the first nonempty complete answer.
Local-only setups skip this wait. Empty answers are never signed and
relay-only mode never falls back to direct candidates.

## Troubleshooting

| Problem | Check |
| --- | --- |
| Gradle cannot find Java or the SDK | Select JDK 17 and check `JAVA_HOME`, `ANDROID_HOME` or `local.properties`. |
| Pairing fails | Check the server address, network, unused pairing code and device password length. Generate a new code if it has expired. |
| Device is offline while waiting | This is normal with continuous connection OFF. Open the app and choose **Connetti**, or send a fresh signed SMS or Telegram message, then wait for online presence. |
| Device stays offline after a wake message | Check expiry, SMS permission or Telegram notification text/access, accessibility, pause, internet and battery restrictions. See the [activation troubleshooting guide](../Server/docs/wake-activation.md#if-activation-does-not-work). |
| No Standard screenshots | Use Android 11 or newer, enable accessibility and keep the device unlocked. |
| Live HD waits for confirmation | Open RemotePocket on the unlocked phone and approve screen sharing for this session. A previously approved browser still needs capture consent. |
| Live HD starts but the screen stays blank | Check the [Live HD diagnostics](../docs/debug-connessione.it.md#se-usi-live-hd) for the first decoded frame. To switch modes, close the session first. |
| Session stays pending | Verify the phone fingerprint in the browser, open Android to approve a new browser key, and check ICE/STUN/TURN reachability. There is no unencrypted fallback. |
| HTTP URL is rejected | Install a debug build for local HTTP testing, or use an HTTPS server. |

## Tests

```bash
./gradlew :app:testDebugUnitTest
```

On Windows, use `.\gradlew.bat :app:testDebugUnitTest`.

With an emulator or test device connected, run `:app:connectedDebugAndroidTest`
for real Android Keystore signing and native WebRTC DTLS/SCTP round trips.
The test runner uses Android's native test libraries; no approval bypass is
included in the app. A separate instrumentation-only harness accepts explicit
test identity/configuration arguments for browser/backend/emulator integration.
