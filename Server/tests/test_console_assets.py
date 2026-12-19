from html.parser import HTMLParser
from struct import unpack


class ConsoleAssets(HTMLParser):
    def __init__(self):
        super().__init__()
        self.scripts = []
        self.styles = []
        self.inline = []

    def handle_starttag(self, tag, attributes):
        attrs = dict(attributes)
        if tag == "script":
            self.scripts.append(attrs.get("src"))
        if tag == "link" and attrs.get("rel") == "stylesheet":
            self.styles.append(attrs["href"])
        if tag == "style" or "style" in attrs or any(key.startswith("on") for key in attrs):
            self.inline.append(tag)


def test_console_assets_are_compatible_with_csp(client):
    response = client.get("/")
    parser = ConsoleAssets()
    parser.feed(response.text)
    assert parser.scripts and all(parser.scripts)
    assert parser.styles and not parser.inline
    for url in parser.scripts + parser.styles:
        asset = client.get(url)
        assert asset.status_code == 200
        assert asset.text.strip()
        assert "javascript" in asset.headers["content-type"] or "text/css" in asset.headers["content-type"]
    policy = response.headers["content-security-policy"]
    assert "script-src 'self'" in policy
    assert "style-src 'self'" in policy
    assert "img-src 'self' blob:" in policy
    assert "unsafe-inline" not in policy


def test_mobile_console_installation(client):
    manifest = client.get("/console.webmanifest")
    assert manifest.headers["content-type"].startswith("application/manifest+json")
    config = manifest.json()
    assert config["display"] == "standalone"
    assert config["scope"] == "/"
    assert config["start_url"] == "/app/devices"
    assert client.get(config["start_url"]).status_code == 200
    sizes = {icon["sizes"] for icon in config["icons"]}
    assert {"192x192", "512x512"} <= sizes
    for icon in [*config["icons"], {"src": "/static/console-180.png", "sizes": "180x180"}]:
        png = client.get(icon["src"])
        assert png.headers["content-type"] == "image/png"
        width, height = unpack(">II", png.content[16:24])
        assert icon["sizes"] == f"{width}x{height}"
    worker = client.get("/mobile-worker.js")
    assert worker.status_code == 200
    assert "javascript" in worker.headers["content-type"]
    assert "no-store" in worker.headers["cache-control"]
    assert "caches.open" not in worker.text
    for asset in [
        "mobile.js", "mobile-player.js", "mobile-passwords.js",
        "mobile-device-passwords.js", "mobile.css",
    ]:
        assert client.get("/static/" + asset).status_code == 200
