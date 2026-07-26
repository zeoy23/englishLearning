"""Single-user English shadowing application with server-side storage."""

from __future__ import annotations

import hashlib
import hmac
import logging
import os
import secrets
import threading
import time
from collections.abc import Mapping
from functools import lru_cache
from pathlib import Path

from fastapi import Depends, FastAPI, File, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from faster_whisper import WhisperModel
from huggingface_hub.errors import LocalEntryNotFoundError
from pydantic import BaseModel, Field, field_validator, model_validator

from server_store import (
    EmptyUploadError,
    ProjectNotFoundError,
    RevisionConflictError,
    ServerStore,
    UploadTooLargeError,
)

ROOT = Path(__file__).resolve().parent
STATIC = ROOT / "static"
DEFAULT_MODEL_CACHE = ROOT / ".cache" / "huggingface" / "hub"
DEFAULT_DATA_DIR = ROOT / ".data"
SESSION_COOKIE = "tingjian_session"
SESSION_MAX_AGE = 30 * 24 * 60 * 60
LOGGER = logging.getLogger("uvicorn.error")

app = FastAPI(title="听见英语", version="0.3.0")
app.mount("/static", StaticFiles(directory=STATIC), name="static")


@app.middleware("http")
async def security_headers(request: Request, call_next):
    response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Content-Security-Policy"] = (
        "default-src 'self'; "
        "base-uri 'self'; "
        "connect-src 'self'; "
        "form-action 'self'; "
        "frame-ancestors 'none'; "
        "img-src 'self' data:; "
        "media-src 'self' blob:; "
        "object-src 'none'; "
        "script-src 'self'; "
        "style-src 'self'"
    )
    if request.url.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store"
    return response


class LoginPayload(BaseModel):
    password: str = Field(min_length=1, max_length=500)


class SegmentPayload(BaseModel):
    id: str = Field(min_length=1, max_length=128)
    start: float = Field(ge=0, allow_inf_nan=False)
    end: float = Field(gt=0, allow_inf_nan=False)
    text: str = Field(default="", max_length=50_000)
    favorite: bool = False

    @field_validator("id")
    @classmethod
    def validate_id(cls, value: str) -> str:
        if not value.strip() or value != value.strip():
            raise ValueError("片段 ID 不能为空或包含首尾空格")
        return value

    @model_validator(mode="after")
    def validate_range(self) -> "SegmentPayload":
        if self.end <= self.start:
            raise ValueError("片段结束时间必须晚于起点")
        return self


class ProjectStatePayload(BaseModel):
    revision: int = Field(ge=0)
    duration: float = Field(ge=0, allow_inf_nan=False)
    segments: list[SegmentPayload] = Field(max_length=10_000)


def _resolved_path(value: str | Path) -> Path:
    path = Path(value).expanduser()
    return path if path.is_absolute() else ROOT / path


def resolve_model_cache(environ: Mapping[str, str] | None = None) -> Path:
    """Resolve a writable model cache without relying on the process home."""
    values = os.environ if environ is None else environ
    configured = values.get("WHISPER_CACHE_DIR")
    if configured:
        return _resolved_path(configured)
    if values.get("HF_HOME"):
        return _resolved_path(values["HF_HOME"]) / "hub"
    return DEFAULT_MODEL_CACHE


def resolve_data_dir(environ: Mapping[str, str] | None = None) -> Path:
    values = os.environ if environ is None else environ
    return _resolved_path(values.get("TINGJIAN_DATA_DIR", DEFAULT_DATA_DIR))


@lru_cache(maxsize=1)
def get_store() -> ServerStore:
    return ServerStore(resolve_data_dir())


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


def _password_configured() -> bool:
    return bool(os.getenv("TINGJIAN_PASSWORD"))


def _cookie_secure() -> bool:
    return os.getenv("TINGJIAN_COOKIE_SECURE", "0").lower() in {"1", "true", "yes", "on"}


@lru_cache(maxsize=1)
def _session_secret() -> bytes:
    configured = os.getenv("TINGJIAN_SESSION_SECRET")
    if configured:
        return configured.encode()
    data_dir = resolve_data_dir()
    data_dir.mkdir(parents=True, exist_ok=True)
    secret_path = data_dir / ".session-secret"
    try:
        descriptor = os.open(secret_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        return secret_path.read_text(encoding="utf-8").strip().encode()
    secret = secrets.token_hex(32)
    with os.fdopen(descriptor, "w", encoding="utf-8") as target:
        target.write(secret)
    return secret.encode()


def _create_session_token() -> str:
    expires = int(time.time()) + SESSION_MAX_AGE
    payload = str(expires)
    signature = hmac.new(_session_signing_key(), payload.encode(), hashlib.sha256).hexdigest()
    return f"{payload}.{signature}"


def _session_signing_key() -> bytes:
    """Tie sessions to both the server secret and the configured password."""
    password = os.getenv("TINGJIAN_PASSWORD", "").encode()
    return hmac.new(_session_secret(), password, hashlib.sha256).digest()


def _valid_session_token(token: str | None) -> bool:
    if not token:
        return False
    try:
        payload, signature = token.split(".", 1)
        expires = int(payload)
    except (TypeError, ValueError):
        return False
    if expires < int(time.time()):
        return False
    expected = hmac.new(_session_signing_key(), payload.encode(), hashlib.sha256).hexdigest()
    return hmac.compare_digest(signature, expected)


def require_auth(request: Request) -> None:
    if not _password_configured():
        raise HTTPException(status_code=503, detail="服务器尚未配置 TINGJIAN_PASSWORD")
    if not _valid_session_token(request.cookies.get(SESSION_COOKIE)):
        raise HTTPException(status_code=401, detail="请先登录")


_login_attempts: dict[str, list[float]] = {}
_login_lock = threading.Lock()


def _record_login_attempt(client: str, success: bool) -> None:
    now = time.monotonic()
    cutoff = now - 300
    with _login_lock:
        attempts = [timestamp for timestamp in _login_attempts.get(client, []) if timestamp > cutoff]
        if success:
            _login_attempts.pop(client, None)
            return
        if len(attempts) >= 5:
            raise HTTPException(status_code=429, detail="登录失败次数过多，请五分钟后重试")
        attempts.append(now)
        _login_attempts[client] = attempts


def _transcribe_path(path: Path) -> list[dict[str, object]]:
    stage = "load_model"
    try:
        model = get_model()
        stage = "transcribe"
        whisper_segments, _ = model.transcribe(
            str(path),
            language="en",
            beam_size=5,
            vad_filter=True,
            condition_on_previous_text=True,
        )
        return [
            {
                "start": round(float(segment.start), 3),
                "end": round(float(segment.end), 3),
                "text": segment.text.strip(),
            }
            for segment in whisper_segments
            if segment.text.strip()
        ]
    except Exception as exc:
        LOGGER.exception("Transcription failed at stage=%s path=%s", stage, path)
        raise HTTPException(
            status_code=500,
            detail=transcription_error_detail(stage, exc),
        ) from exc


def _project_not_found() -> HTTPException:
    return HTTPException(status_code=404, detail="没有找到这段音频")


@app.get("/")
def index() -> FileResponse:
    return FileResponse(
        STATIC / "index.html",
        headers={"Cache-Control": "no-cache, no-store, must-revalidate"},
    )


@app.get("/api/health")
def health() -> dict[str, object]:
    return {
        "status": "ok",
        "version": app.version,
        "model": os.getenv("WHISPER_MODEL", "base.en"),
        "device": os.getenv("WHISPER_DEVICE", "cpu"),
        "model_cache": str(resolve_model_cache()),
        "data_dir": str(resolve_data_dir()),
        "auth_configured": _password_configured(),
    }


@app.get("/api/session")
def session_info(request: Request) -> dict[str, bool]:
    return {
        "configured": _password_configured(),
        "authenticated": _valid_session_token(request.cookies.get(SESSION_COOKIE)),
        "secureCookie": _cookie_secure(),
    }


@app.post("/api/login")
def login(payload: LoginPayload, request: Request) -> JSONResponse:
    if not _password_configured():
        raise HTTPException(status_code=503, detail="请先在服务器配置 TINGJIAN_PASSWORD")
    client = request.client.host if request.client else "unknown"
    password_matches = hmac.compare_digest(payload.password, os.environ["TINGJIAN_PASSWORD"])
    _record_login_attempt(client, password_matches)
    if not password_matches:
        raise HTTPException(status_code=401, detail="密码不正确")
    response = JSONResponse({"authenticated": True})
    response.set_cookie(
        SESSION_COOKIE,
        _create_session_token(),
        max_age=SESSION_MAX_AGE,
        httponly=True,
        secure=_cookie_secure(),
        samesite="strict",
        path="/",
    )
    return response


@app.post("/api/logout")
def logout() -> JSONResponse:
    response = JSONResponse({"authenticated": False})
    response.delete_cookie(SESSION_COOKIE, path="/", samesite="strict")
    return response


@app.get("/api/projects")
def list_projects(_: None = Depends(require_auth)) -> dict[str, object]:
    return {"projects": get_store().list_projects()}


@app.post("/api/projects")
def create_project(
    audio: UploadFile = File(...),
    _: None = Depends(require_auth),
) -> dict[str, object]:
    if not audio.filename:
        raise HTTPException(status_code=400, detail="没有收到音频文件")
    supported_suffixes = {
        ".aac",
        ".flac",
        ".m4a",
        ".mp3",
        ".mp4",
        ".mpeg",
        ".ogg",
        ".opus",
        ".wav",
        ".webm",
    }
    suffix = Path(audio.filename).suffix.lower()
    if not (audio.content_type or "").startswith("audio/") and suffix not in supported_suffixes:
        raise HTTPException(status_code=415, detail="请选择 MP3、M4A、WAV 等音频文件")
    max_bytes = int(os.getenv("TINGJIAN_MAX_UPLOAD_MB", "500")) * 1024 * 1024
    try:
        project, duplicate = get_store().create_project(
            audio.file,
            audio.filename,
            audio.content_type or "application/octet-stream",
            max_bytes,
        )
        return {"project": project, "duplicate": duplicate}
    except UploadTooLargeError as exc:
        raise HTTPException(
            status_code=413,
            detail=f"音频超过服务器 {int(exc.args[0]) // 1024 // 1024} MB 限制",
        ) from exc
    except EmptyUploadError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    finally:
        audio.file.close()


@app.get("/api/projects/{project_id}")
def get_project(project_id: str, _: None = Depends(require_auth)) -> dict[str, object]:
    try:
        return {"project": get_store().get_project(project_id)}
    except ProjectNotFoundError as exc:
        raise _project_not_found() from exc


@app.get("/api/projects/{project_id}/audio")
def get_project_audio(project_id: str, _: None = Depends(require_auth)) -> FileResponse:
    try:
        path, filename, content_type = get_store().audio_path(project_id)
    except ProjectNotFoundError as exc:
        raise _project_not_found() from exc
    return FileResponse(path, media_type=content_type, filename=filename)


@app.put("/api/projects/{project_id}/state")
def update_project_state(
    project_id: str,
    payload: ProjectStatePayload,
    _: None = Depends(require_auth),
) -> dict[str, object]:
    try:
        project = get_store().replace_state(
            project_id,
            payload.revision,
            payload.duration,
            [segment.model_dump() for segment in payload.segments],
        )
        return {"project": project}
    except ProjectNotFoundError as exc:
        raise _project_not_found() from exc
    except RevisionConflictError as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "message": "这段音频已在另一台设备更新，请重新打开后再编辑",
                "currentRevision": exc.current_revision,
            },
        ) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@app.post("/api/projects/{project_id}/transcribe")
def transcribe_project(
    project_id: str,
    _: None = Depends(require_auth),
) -> dict[str, object]:
    try:
        path, _, _ = get_store().audio_path(project_id)
    except ProjectNotFoundError as exc:
        raise _project_not_found() from exc
    return {"segments": _transcribe_path(path)}


@app.delete("/api/projects/{project_id}")
def delete_project(project_id: str, _: None = Depends(require_auth)) -> dict[str, bool]:
    try:
        get_store().soft_delete_project(project_id)
    except ProjectNotFoundError as exc:
        raise _project_not_found() from exc
    return {"deleted": True}
