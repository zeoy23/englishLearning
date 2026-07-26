"""Local-first English shadowing application."""

from __future__ import annotations

import os
import logging
import shutil
import tempfile
from collections.abc import Mapping
from functools import lru_cache
from pathlib import Path

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from faster_whisper import WhisperModel
from huggingface_hub.errors import LocalEntryNotFoundError

ROOT = Path(__file__).resolve().parent
STATIC = ROOT / "static"
DEFAULT_MODEL_CACHE = ROOT / ".cache" / "huggingface" / "hub"
LOGGER = logging.getLogger("uvicorn.error")

app = FastAPI(title="听见英语", version="0.2.0")
app.mount("/static", StaticFiles(directory=STATIC), name="static")


def resolve_model_cache(environ: Mapping[str, str] | None = None) -> Path:
    """Resolve a writable model cache without relying on the process home."""
    values = os.environ if environ is None else environ
    configured = values.get("WHISPER_CACHE_DIR")
    if configured:
        path = Path(configured).expanduser()
    elif values.get("HF_HOME"):
        path = Path(values["HF_HOME"]).expanduser() / "hub"
    else:
        path = DEFAULT_MODEL_CACHE
    return path if path.is_absolute() else ROOT / path


@lru_cache(maxsize=1)
def get_model() -> WhisperModel:
    model_name = os.getenv("WHISPER_MODEL", "base.en")
    device = os.getenv("WHISPER_DEVICE", "cpu")
    compute_type = os.getenv(
        "WHISPER_COMPUTE_TYPE",
        "int8" if device == "cpu" else "float16",
    )
    model_cache = resolve_model_cache()
    model_cache.mkdir(parents=True, exist_ok=True)
    LOGGER.info(
        "Loading Whisper model=%s device=%s compute_type=%s cache=%s",
        model_name,
        device,
        compute_type,
        model_cache,
    )
    model_options = {
        "device": device,
        "compute_type": compute_type,
        "download_root": str(model_cache),
    }
    try:
        return WhisperModel(model_name, local_files_only=True, **model_options)
    except LocalEntryNotFoundError:
        LOGGER.info("Whisper model is not cached yet; downloading it from Hugging Face")
        return WhisperModel(model_name, local_files_only=False, **model_options)


def transcription_error_detail(stage: str, exc: Exception) -> str:
    labels = {
        "save_upload": "保存上传音频",
        "load_model": "加载语音模型",
        "transcribe": "解码或转写音频",
    }
    label = labels.get(stage, "语音转文字")
    message = " ".join(str(exc).split())
    if len(message) > 240:
        message = f"{message[:237]}…"
    reason = f"{type(exc).__name__}: {message}" if message else type(exc).__name__
    return f"{label}失败（{reason}），终端中已记录完整错误。"


@app.get("/")
def index() -> FileResponse:
    return FileResponse(STATIC / "index.html")


@app.get("/api/health")
def health() -> dict[str, str]:
    return {
        "status": "ok",
        "model": os.getenv("WHISPER_MODEL", "base.en"),
        "device": os.getenv("WHISPER_DEVICE", "cpu"),
        "model_cache": str(resolve_model_cache()),
    }


@app.post("/api/transcribe")
def transcribe(audio: UploadFile = File(...)) -> dict[str, object]:
    if not audio.filename:
        raise HTTPException(status_code=400, detail="没有收到音频文件")

    suffix = Path(audio.filename).suffix or ".mp3"
    temporary_path: Path | None = None
    stage = "save_upload"
    try:
        with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as temporary:
            shutil.copyfileobj(audio.file, temporary)
            temporary_path = Path(temporary.name)

        stage = "load_model"
        model = get_model()
        stage = "transcribe"
        whisper_segments, _ = model.transcribe(
            str(temporary_path),
            language="en",
            beam_size=5,
            vad_filter=True,
            condition_on_previous_text=True,
        )

        segments = [
            {
                "start": round(float(segment.start), 3),
                "end": round(float(segment.end), 3),
                "text": segment.text.strip(),
            }
            for segment in whisper_segments
            if segment.text.strip()
        ]
        return {"segments": segments}
    except Exception as exc:
        LOGGER.exception(
            "Transcription failed at stage=%s filename=%r content_type=%r",
            stage,
            audio.filename,
            audio.content_type,
        )
        raise HTTPException(
            status_code=500,
            detail=transcription_error_detail(stage, exc),
        ) from exc
    finally:
        audio.file.close()
        if temporary_path:
            temporary_path.unlink(missing_ok=True)
