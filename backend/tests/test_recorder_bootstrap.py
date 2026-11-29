"""Tests for late recorder subscription codec bootstrap."""
import asyncio
import unittest
from types import SimpleNamespace

from core.recorder_bootstrap import (
    remember_codec_configuration,
    seed_recorder_codec_configurations,
)


def packet(kind, payload):
    return SimpleNamespace(kind=kind, payload=payload)


class RecorderCodecBootstrapTests(unittest.TestCase):
    def setUp(self):
        self.hub = {"codec_configurations": {"video": None, "audio": None}}
        self.recorder = {
            "video": asyncio.Queue(maxsize=8),
            "audio": asyncio.Queue(maxsize=8),
        }
        self.recorder["video"]._recorder_peak_size = 0
        self.recorder["audio"]._recorder_peak_size = 0

    def test_late_subscriber_receives_both_cached_codec_headers(self):
        video_config = packet("configuration", b"h264-sps-pps")
        audio_config = packet("configuration", b"aac-asc")
        remember_codec_configuration(self.hub, "video", video_config)
        remember_codec_configuration(self.hub, "audio", audio_config)

        seed_recorder_codec_configurations(self.hub, self.recorder)

        self.assertIs(self.recorder["video"].get_nowait(), video_config)
        self.assertIs(self.recorder["audio"].get_nowait(), audio_config)
        self.assertEqual(self.recorder["video"]._recorder_peak_size, 1)
        self.assertEqual(self.recorder["audio"]._recorder_peak_size, 1)

    def test_new_configuration_replaces_cached_configuration(self):
        old_config = packet("configuration", b"old")
        new_config = packet("configuration", b"new")
        remember_codec_configuration(self.hub, "audio", old_config)
        remember_codec_configuration(self.hub, "audio", new_config)

        seed_recorder_codec_configurations(self.hub, self.recorder)

        self.assertIs(self.recorder["audio"].get_nowait(), new_config)

    def test_data_packets_do_not_replace_codec_configuration(self):
        config = packet("configuration", b"asc")
        frame = packet("data", b"aac-frame")
        remember_codec_configuration(self.hub, "audio", config)
        remember_codec_configuration(self.hub, "audio", frame)

        seed_recorder_codec_configurations(self.hub, self.recorder)

        self.assertIs(self.recorder["audio"].get_nowait(), config)
        self.assertTrue(self.recorder["video"].empty())

    def test_uninitialized_stream_is_not_seeded(self):
        seed_recorder_codec_configurations(self.hub, self.recorder)
        self.assertTrue(self.recorder["video"].empty())
        self.assertTrue(self.recorder["audio"].empty())


if __name__ == "__main__":
    unittest.main()
