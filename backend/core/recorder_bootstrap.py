"""Bootstrap late recorder subscribers with the active Scrcpy codec headers.

The media hub owns one Scrcpy session. Codec configuration packets are emitted
once per stream, so a recorder joining an already-running hub must be seeded
with the current headers before it is registered for live packet fan-out.
"""
from __future__ import annotations


def remember_codec_configuration(hub: dict, stream_name: str, packet) -> None:
    """Remember the latest configuration packet for one media stream."""
    if packet.kind != "configuration":
        return
    configurations = hub.setdefault(
        "codec_configurations", {"video": None, "audio": None}
    )
    if stream_name not in configurations:
        raise ValueError(f"Unknown recorder stream: {stream_name}")
    configurations[stream_name] = packet


def seed_recorder_codec_configurations(hub: dict, recorder: dict) -> None:
    """Put cached codec headers into a not-yet-registered recorder's queues.

    The caller must hold the hub lock and must register the recorder only after
    this function returns. That makes the bootstrap-to-live transition atomic
    relative to packet publication.
    """
    configurations = hub.get("codec_configurations") or {}
    for stream_name in ("video", "audio"):
        packet = configurations.get(stream_name)
        if packet is None:
            continue
        queue = recorder[stream_name]
        queue.put_nowait(packet)
        if hasattr(queue, "_recorder_peak_size"):
            queue._recorder_peak_size = max(queue._recorder_peak_size, queue.qsize())
