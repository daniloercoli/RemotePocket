# RemotePocket website

The RemotePocket website is a static site in English and Italian. Its HTML and CSS source files are in `dist/`; no build step is required.

## Preview locally

From the repository root:

```bash
python3 -m http.server 8765 --bind 127.0.0.1 --directory Website/dist
```

Open [the local preview](http://127.0.0.1:8765/). The English pages are at `/` and the Italian pages at `/it/`.

## Publish

Copy the contents of `dist/` to your static hosting provider or web server. Preserve its directory structure so that page, language and stylesheet links continue to work.

This public site is a standalone showcase for `remotepocket.ercoliconsulting.eu`.
Its six HTML pages cover the product, use cases and security in both languages.
Service buttons remain disabled and marked as coming soon. Source-code links
point to [the public RemotePocket project](https://github.com/daniloercoli/RemotePocket).
Hosting these static files requires no backend, database or Android service.

Registration and sign-in will be enabled in a later release, once the application is deployed separately and ready for external use. At that point, update the buttons, availability notices and launch copy in both languages. Verify contact links before publishing.

The [English security page](dist/security.html) and its
[Italian version](dist/it/security.html) present E2EE, browser approval and local
control in product language. Test results, qualification status and protocol
details belong in the developer documentation. The site does not announce a
public-service launch.

See the [validation report](../docs/e2ee-validation.it.md) for technical evidence.
PQC remains deferred, with no public protection claim. The longer
[Italian PQC introduction](../docs/post-quantum-introduction.it.md) is source copy
for a possible future article, not part of this deployment.

For deployment, copy only `dist/` into the verified RemotePocket document root,
keep a rollback copy, then check HTTPS and file hashes in both languages. Static
content updates do not require restarting nginx or deploying the backend.

## License

The website is licensed under `GPL-3.0-or-later`. See [LICENSE](../LICENSE). The copy in `dist/license.txt` is included for website visitors.
