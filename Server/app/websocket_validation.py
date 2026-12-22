"""Validate untrusted control messages before querying or forwarding them."""

import base64
import hashlib
from typing import Annotated, Literal

from cryptography.exceptions import UnsupportedAlgorithm
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, model_validator

Id = Annotated[
    str, Field(pattern=r"^[A-Za-z0-9_-]{1,80}$", min_length=1, max_length=80)
]


class Message(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Heartbeat(Message):
    type: Literal["heartbeat"]
    sessionId: Id | None = None


class WakeReceipt(BaseModel):
    model_config = ConfigDict(extra="forbid")
    channel: Literal["sms", "telegram"]
    nonce: str = Field(pattern=r"^[A-Za-z0-9_-]{22}$")


class DeviceHello(Message):
    model_config = ConfigDict(extra="ignore")
    type: Literal["device_hello"]
    capabilities: dict = Field(default_factory=dict)
    wake: WakeReceipt | None = None


class DeviceStop(Message):
    type: Literal["device_local_stop"]
    reason: Literal["local_paused", "local_removed"]


class SessionEnd(Message):
    type: Literal["session_end"]
    sessionId: Id
    reason: str = Field(default="user_closed", max_length=80)


class SessionError(Message):
    type: Literal["session_error"]
    sessionId: Id
    code: str = Field(max_length=80)
    message: str = Field(default="", max_length=1000)


class DeviceList(Message):
    type: Literal["device_list_request"]
    watch: bool = False


class SessionChallenge(Message):
    type: Literal["session_challenge_request"]
    deviceId: Id
    clientNonce: str = Field(pattern=r"^[a-f0-9]{64}$", min_length=64, max_length=64)


class SessionStart(Message):
    type: Literal["session_start_request"]
    deviceId: Id
    challengeId: Id
    proof: str = Field(pattern=r"^[A-Za-z0-9+/]{43}=$", min_length=44, max_length=44)
    # Omitted by v1 browsers. The phone alone selects the screen source.
    videoProtocol: Literal["rp-e2ee-v2"] | None = None


class E2eeSignal(Message):
    type: Literal["e2ee_signal"]
    sessionId: Id
    deviceId: Id
    kind: Literal["offer", "answer"]
    publicKey: str = Field(pattern=r"^[A-Za-z0-9_-]{122}$")
    browserKeyId: str = Field(pattern=r"^[a-f0-9]{64}$")
    nonce: str = Field(pattern=r"^[a-f0-9]{64}$")
    offerHash: str = Field(pattern=r"^[a-f0-9]{64}$")
    sdp: str = Field(min_length=1, max_length=32768)
    signature: str = Field(pattern=r"^[A-Za-z0-9_-]{86}$")

    @model_validator(mode="after")
    def validate_wire_format(self):
        for value, size in ((self.publicKey, 91), (self.signature, 64)):
            decoded = base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))
            if (
                len(decoded) != size
                or base64.urlsafe_b64encode(decoded).decode().rstrip("=") != value
            ):
                raise ValueError("Noncanonical E2EE encoding")
        key_bytes = base64.urlsafe_b64decode(self.publicKey + "==")
        try:
            key = serialization.load_der_public_key(key_bytes)
        except UnsupportedAlgorithm as error:
            raise ValueError("Unsupported E2EE identity") from error
        if not isinstance(key, ec.EllipticCurvePublicKey) or not isinstance(
            key.curve, ec.SECP256R1
        ):
            raise ValueError("E2EE identity must use P-256")
        if (
            key.public_bytes(
                serialization.Encoding.DER,
                serialization.PublicFormat.SubjectPublicKeyInfo,
            )
            != key_bytes
        ):
            raise ValueError("Noncanonical E2EE public key")
        if len(self.sdp.encode("utf-8")) > 32768:
            raise ValueError("SDP too large")
        if self.kind == "offer" and (
            hashlib.sha256(key_bytes).hexdigest() != self.browserKeyId
            or hashlib.sha256(self.sdp.encode("utf-8")).hexdigest() != self.offerHash
        ):
            raise ValueError("E2EE offer context mismatch")
        return self


class E2eeReady(Message):
    type: Literal["e2ee_ready"]
    sessionId: Id


DEVICE = TypeAdapter(
    Annotated[
        Heartbeat
        | DeviceHello
        | DeviceStop
        | SessionEnd
        | SessionError
        | E2eeSignal
        | E2eeReady,
        Field(discriminator="type"),
    ]
)
CONSOLE = TypeAdapter(
    Annotated[
        Heartbeat
        | DeviceList
        | SessionChallenge
        | SessionStart
        | SessionEnd
        | E2eeSignal
        | E2eeReady,
        Field(discriminator="type"),
    ]
)


def parse_control(raw, *, device=False):
    if not isinstance(raw, str) or len(raw.encode("utf-8")) > 64 * 1024:
        raise ValueError("Control message too large")
    return (
        (DEVICE if device else CONSOLE)
        .validate_json(raw)
        .model_dump(exclude_none=True, by_alias=True)
    )
