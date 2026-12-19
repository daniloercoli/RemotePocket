# RemotePocket website

The RemotePocket website is a static site in English and Italian. Its HTML and CSS source files are in `dist/`; no build step is required.

Both home pages link directly to the [portal APK](../Server/README.md#android-download).
Publish these pages only after the HTTPS download works on the public portal.
The website hosts no copy of the APK or signing material.

## Preview locally

From the repository root:

```bash
python3 -m http.server 8765 --bind 127.0.0.1 --directory Website/dist
```

Open [the local preview](http://127.0.0.1:8765/). The English pages are at `/` and the Italian pages at `/it/`.

## Console screenshots

Both languages share the illustration in `dist/connection.svg` and WebP files
in `dist/screenshots/`. The gallery shows the Italian console with a fictional
account, devices, events and connection measurements. Each preview links to
the full screenshot for the layout on display. The mobile console section
also links directly to the device card and full-screen touch view.

To refresh the gallery, render `Server/app/static/console.html` in a clean local
browser profile with mock API and WebSocket responses. Capture at 2× resolution.
Use 1320 × 978 CSS pixels for desktop and 400 × 668 for mobile, scrolling to
the device list, device card or activity feed as appropriate. Load a fresh
touch profile with an Android user agent before navigating to the console.
For the session use 400 × 714 on mobile. Show a simulated verified session with
the fictional phone screen from the illustration (`#display`). Capture the mobile
`#connectionStats` element after reducing the full-screen player. Keep image
dimensions in both languages in sync with the files.

## Publish

Copy the contents of `dist/` to your static hosting provider or web server. Preserve its directory structure so that page, language and stylesheet links continue to work.

This public site is a standalone showcase for `remotepocket.ercoliconsulting.eu`.
Its six HTML pages cover the product, use cases and security in both languages.
Sign-in and registration link to the public RemotePocket portal. Source-code links
point to [the public RemotePocket project](https://github.com/daniloercoli/RemotePocket).
Hosting these static files requires no backend, database or Android service.

Before publishing, check /login, /register and the signed APK on the portal. Verify the email confirmation flow and contact links in both languages.

The [English security page](dist/security.html) and its
[Italian version](dist/it/security.html) present E2EE, browser approval and local
control in product language. Test results, qualification status and protocol
details belong in the developer documentation.

See the [validation report](../docs/e2ee-validation.it.md) for technical evidence.
PQC remains deferred, with no public protection claim. The longer
[Italian PQC introduction](../docs/post-quantum-introduction.it.md) is source copy
for a possible future article, not part of this deployment.

For deployment, copy only `dist/` into the verified RemotePocket document root,
keep a rollback copy, then check HTTPS and file hashes in both languages. Static
content updates do not require restarting nginx or deploying the backend.

## License

The website is licensed under `GPL-3.0-or-later`. See [LICENSE](../LICENSE). The copy in `dist/license.txt` is included for website visitors.
