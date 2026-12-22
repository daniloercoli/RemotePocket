# RemotePocket

RemotePocket lets you control mobile devices from a web browser. The current version supports Android and includes a Python server, a web console and an Android app. Use it on devices you own or have permission to manage.

## Developer guides (Italian)

- [How RemotePocket connects Android to the browser](docs/architettura-connessioni.it.md) follows a session from login to remote control and explains the roles of HTTPS, WSS, WebRTC and TURN.
- [Troubleshooting a connection](docs/debug-connessione.it.md) helps you find where a session stops in Chrome or Edge, including on managed networks. The [printable PDF](docs/debug-connessione.it.pdf) includes a fillable diagnostic worksheet.
- [Near-real-time streaming in RemotePocket](docs/streaming-near-real-time.it.md) compares JPEG and Live HD, explains the limits on latency and describes how to measure them.

## Screen sharing in Android 0.4.0

Choose **Modalità di trasmissione** on the paired phone while the session is closed. The app remembers the selection.

| Mode | Screen transport | When to use it |
|---|---|---|
| **Standard** (default) | [JPEG over the WebRTC DataChannel](protocol/e2ee-v1.md) | Occasional checks, including access from a previously approved browser when nobody is at the phone. |
| **Live HD** | [WebRTC video from MediaProjection](protocol/e2ee-v2.md) | Scrolling and moving content when someone can approve screen sharing on the phone for each session. |

Use the 0.4.0 app with the matching server and console for Live HD. The updated server also accepts 0.3.6 phones in Standard mode. See [Android setup and video profiles](Android/README.md#choose-the-screen-mode).

## What you need

- Python 3.12 for the server.
- Android Studio, JDK 17 and Android SDK 35 for the mobile app.
- An Android 11 or newer device or emulator for Standard screenshots. The app installs from Android 8. Live HD uses MediaProjection and has been tested on an Android 15 emulator.

The web console is served by the backend. It does not need a separate build or web server.

## Start the server

From the repository folder, on macOS or Linux:

```bash
cd Server
python3.12 -m venv .venv
source .venv/bin/activate
python -m pip install --upgrade 'pip>=26.2'
python -m pip install --require-hashes -r requirements.lock
python -m pip install --no-deps -e .
cp .env.example .env
```

Copy `.env.example` only on the first setup. Keep your existing `.env` on later runs.

Generate a signing key once:

```bash
python -c "import secrets; print(secrets.token_urlsafe(48))"
```

Save the result as `MYDESK_SECRET_KEY` in `.env`. SMS/Telegram activation also requires
`MYDESK_ENCRYPTION_KEY`: generate it once with
`python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"`
and keep it across restarts. Then start the server:

```bash
python -m uvicorn app.main:app --reload --host 0.0.0.0 --port 8000
```

The key is required even in development. Empty or short keys and the old development placeholder prevent startup. Keep the generated key across restarts; replace the old placeholder if upgrading an existing installation.

Open [the console](http://localhost:8000/) on the computer running the server. Create the first account with a username and a strong password. Email is optional in local development. On a [public server](Server/README.md#public-registration), everyone must confirm their email address before signing in, including the first user.

Usernames must be 3–30 letters, numbers or underscores. Account passwords need at least 8 characters, uppercase and lowercase letters, a number and a symbol. Common, weak or breached passwords are rejected. The server needs internet access for the password breach check.

This setup uses a local SQLite database. Docker, PostgreSQL and Redis are not needed for the default development setup. `0.0.0.0` makes the server reachable from your local network; use `127.0.0.1` if you only need access from the computer itself.

For Windows commands, configuration and HTTPS deployment, see the [server guide](Server/README.md).

## Run the mobile app

If your portal offers **Scarica per Android**, open it on the phone or scan the
QR code on the login page or dashboard. The signed APK includes the portal
address. Check it before pairing. To build a development version, follow the
steps below.

1. Open the `Android` folder in Android Studio.
2. Set the Gradle JDK to 17 and install Android SDK Platform 35 in the SDK Manager.
3. Connect an Android device with USB debugging enabled, or start an Android 11 or newer emulator.
4. Select the `app` run configuration and click **Run** to install and open the debug app.

You can also build and install it from a terminal on macOS or Linux:

```bash
cd Android
./gradlew :app:installDebug
```

On Windows, use `.\gradlew.bat :app:installDebug`. Open **RemotePocket Agent** on the device after installation. See the [Android guide](Android/README.md) for SDK setup and APK builds.

## Connect the device

1. In the web console, create a pairing code.
2. In the Android app, check the server URL, then enter a device name, the pairing code and a device password of at least 8 characters.
3. Pair the device, then tap **Accessibilità** in the app and enable **RemotePocket – Controllo remoto** in Android settings.
4. Connection is **on demand by default**. Open the Android app and choose **Connetti** when prompted to make the device available for support. You can also configure SMS reception and/or Telegram notification access: in the console, use **Attiva tramite SMS o Telegram**, copy the signed command and send it to the device. Alternatively enable **Mantieni connessione al server** for continuous availability.
5. In **Dispositivi**, choose **Autorizza questo browser** on the phone's card. Copy the full device fingerprint from **Identità e console autorizzate** in the Android app and save it in the browser.
6. When the device is online, enter its device password and choose **Apri sessione**. Keep the app open. Compare both fingerprints on the phone and computer, then approve on Android if both match.
7. For Live HD, tap **Continua con Android** and confirm screen sharing in the system dialog. The console enables input after receiving the first video frame. Refusing ends the session. To use JPEG, select Standard before opening a new session.

**Using another PC or browser?** Sign in to the same account, find the existing device and repeat steps 5 and 6. You can authorize several browsers and use one session at a time. Pairing again creates a second device card and clears the phone's previous browser approvals.

For SMS, send the copied text unchanged as an actual SMS to the device's SIM number. For Telegram, send it to the account used on that Android device; Telegram must produce a notification containing the command. The console generates the message for manual delivery. It does not send it automatically. An offline device is normal while the agent waits locally.

The message expires ten minutes after generation. Valid receipt or confirmation in the Android app opens a ten-minute connection window; an active session keeps the connection open, followed by five minutes of availability after it ends. The app only offers a manual connection when continuous mode is OFF, control is not paused and no connection is already open or being attempted. See the [complete activation workflow and timing example](Server/docs/wake-activation.md#everyday-workflow-from-an-offline-device-to-a-session).

Use the right server URL in the app:

| Device | Server URL |
| --- | --- |
| Android Studio emulator | `http://10.0.2.2:8000` |
| Phone on the same local network | `http://<computer-lan-ip>:8000` |
| HTTPS deployment | `https://<your-domain>` |

`localhost` on the phone refers to the phone itself. For a physical device, use the computer's local IP address and allow port 8000 through its firewall. HTTP works only in debug builds; release builds require HTTPS with a trusted certificate.

Pairing codes are single-use and expire after 10 minutes by default. Keep the device password: it is separate from your account password and is needed to open remote sessions.

The console supports taps, swipes, text input and the Back, Home and Recent apps buttons. Keep the device unlocked. You can close a session from the console or pause control from the Android app.

Open the console over HTTPS or on `localhost`: device session authentication uses browser Web Crypto to answer a one-time challenge without sending the device password over WebSocket. Plain HTTP at a LAN IP cannot open device sessions.

Input and Standard screenshots use an authenticated WebRTC DataChannel.
Live HD adds an encrypted, one-way video track on the same connection.
WSS carries signaling and authorization. Screen content stays on WebRTC.
Mobile/NAT networks generally need configured STUN/TURN. See the
[E2EE guide](Server/docs/e2ee.md) for network setup, browser replacement and the
trusted JavaScript distribution boundary. Physical-device field validation
remains a release gate.

## More information

- [Server setup and operation](Server/README.md)
- [Android setup and use](Android/README.md)
- [SMS and Telegram activation, upgrade and acceptance tests](Server/docs/wake-activation.md)
- [Monitoring alerts](Server/docs/alert-rules.md)
- [Development Redis relay](Server/docs/websocket-relay.md)
- [Security policy](SECURITY.md)
- [End-to-end setup and verification](Server/docs/e2ee.md)
- [E2EE design and implementation plan (Italian; current priority)](docs/e2ee-plan.it.md)
- [Introduction to post-quantum cryptography (Italian)](docs/post-quantum-introduction.it.md)
- [Post-quantum roadmap (Italian; deferred until E2EE field validation)](docs/post-quantum-plan.it.md)
- [Static website](Website/README.md)

Run the backend with one worker and one instance. Live device connections and remote sessions are managed by that process.

## License

RemotePocket is free software, licensed under the GNU General Public License, version 3 or, at your option, any later version (`GPL-3.0-or-later`). It is distributed without any warranty. See [LICENSE](LICENSE) for the full terms. Third-party components retain their own licenses and notices.
