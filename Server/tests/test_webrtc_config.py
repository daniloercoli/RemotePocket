import base64
import hashlib
import hmac

import pytest
from pydantic import ValidationError

from app.config import Settings
from app.webrtc_config import ice_configuration


def settings(**overrides):
    return Settings(secret_key="e2ee-config-test-key-with-32-characters", **overrides)


def test_default_configuration_has_no_external_ice_dependencies():
    assert ice_configuration(settings(), "ses_test", timestamp=100) == {
        "protocol": "rp-e2ee-v1", "iceServers": [], "iceTransportPolicy": "all", "leaseSeconds": 15,
    }


def test_turn_rest_credentials_are_time_and_session_bound():
    config = settings(
        webrtc_ice_servers=[{"urls": "stun:stun.example.test:3478"}],
        webrtc_turn_urls=["turn:turn.example.test:3478?transport=udp"],
        webrtc_turn_secret="test-only-turn-shared-secret-with-32-chars",
        webrtc_turn_ttl_seconds=600,
        webrtc_ice_transport_policy="relay",
    )
    result = ice_configuration(config, "ses_alpha", timestamp=1000)
    turn = result["iceServers"][1]
    assert turn["username"] == "1600:ses_alpha"
    expected = base64.b64encode(hmac.digest(config.webrtc_turn_secret.encode(), b"1600:ses_alpha", hashlib.sha1)).decode()
    assert turn["credential"] == expected
    assert turn["credential"] != ice_configuration(config, "ses_beta", timestamp=1000)["iceServers"][1]["credential"]
    assert turn["credential"] != ice_configuration(config, "ses_alpha", timestamp=1001)["iceServers"][1]["credential"]
    assert config.webrtc_turn_secret not in str(result)
    assert result["iceServers"][0] == {"urls": "stun:stun.example.test:3478"}


@pytest.mark.parametrize("overrides", [
    {"webrtc_turn_urls": ["turn:turn.example.test"]},
    {"webrtc_turn_secret": "test-secret-without-url"},
    {"webrtc_turn_urls": ["https://turn.example.test"], "webrtc_turn_secret": "test-secret"},
    {"webrtc_ice_transport_policy": "relay"},
])
def test_invalid_or_incomplete_ice_configuration_is_rejected(overrides):
    with pytest.raises(ValidationError):
        settings(**overrides)
