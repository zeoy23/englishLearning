"""Regression tests for model cache and transcription diagnostics."""

from pathlib import Path
from unittest import TestCase
from unittest.mock import patch

from huggingface_hub.errors import LocalEntryNotFoundError

from app import (
    DEFAULT_MODEL_CACHE,
    ROOT,
    get_model,
    resolve_model_cache,
    transcription_error_detail,
)


class ModelCacheTests(TestCase):
    def test_project_cache_is_the_default(self) -> None:
        self.assertEqual(resolve_model_cache({}), DEFAULT_MODEL_CACHE)

    def test_huggingface_home_uses_its_hub_directory(self) -> None:
        self.assertEqual(
            resolve_model_cache({"HF_HOME": "/tmp/tingjian-hf"}),
            Path("/tmp/tingjian-hf/hub"),
        )

    def test_explicit_relative_cache_is_resolved_from_project(self) -> None:
        self.assertEqual(
            resolve_model_cache({"WHISPER_CACHE_DIR": "models/whisper"}),
            ROOT / "models/whisper",
        )


class TranscriptionErrorTests(TestCase):
    def test_error_identifies_stage_and_exception(self) -> None:
        detail = transcription_error_detail("load_model", OSError("cache is read-only"))
        self.assertIn("加载语音模型失败", detail)
        self.assertIn("OSError: cache is read-only", detail)

    def test_error_message_is_bounded(self) -> None:
        detail = transcription_error_detail("transcribe", RuntimeError("x" * 500))
        self.assertLess(len(detail), 310)


class ModelLoadingTests(TestCase):
    def tearDown(self) -> None:
        get_model.cache_clear()

    @patch("app.WhisperModel")
    def test_cached_model_is_loaded_without_network(self, whisper_model) -> None:
        expected = object()
        whisper_model.return_value = expected

        self.assertIs(get_model(), expected)
        self.assertTrue(whisper_model.call_args.kwargs["local_files_only"])

    @patch("app.WhisperModel")
    def test_missing_cached_model_falls_back_to_download(self, whisper_model) -> None:
        expected = object()
        whisper_model.side_effect = [
            LocalEntryNotFoundError("not cached"),
            expected,
        ]

        self.assertIs(get_model(), expected)
        self.assertEqual(
            [item.kwargs["local_files_only"] for item in whisper_model.call_args_list],
            [True, False],
        )
