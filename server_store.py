"""Server-side project storage for the single-user application."""

from __future__ import annotations

import hashlib
import json
import math
import os
import sqlite3
import time
import uuid
from pathlib import Path
from typing import BinaryIO, Iterable


class ProjectNotFoundError(LookupError):
    pass


class RevisionConflictError(RuntimeError):
    def __init__(self, current_revision: int):
        super().__init__(f"project revision is {current_revision}")
        self.current_revision = current_revision


class UploadTooLargeError(ValueError):
    pass


class EmptyUploadError(ValueError):
    pass


class ServerStore:
    """SQLite metadata plus filesystem audio sources."""

    def __init__(self, data_dir: Path):
        self.data_dir = Path(data_dir)
        self.audio_dir = self.data_dir / "audio"
        self.database_path = self.data_dir / "tingjian.sqlite3"
        self.audio_dir.mkdir(parents=True, exist_ok=True)
        self._initialize()

    def _connect(self) -> sqlite3.Connection:
        connection = sqlite3.connect(self.database_path, timeout=30)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys = ON")
        connection.execute("PRAGMA journal_mode = WAL")
        return connection

    def _initialize(self) -> None:
        with self._connect() as connection:
            connection.executescript(
                """
                CREATE TABLE IF NOT EXISTS projects (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    content_type TEXT NOT NULL,
                    suffix TEXT NOT NULL,
                    size INTEGER NOT NULL CHECK (size >= 0),
                    source_hash TEXT NOT NULL UNIQUE,
                    duration REAL NOT NULL DEFAULT 0 CHECK (duration >= 0),
                    revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
                    imported_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    deleted_at INTEGER
                );

                CREATE TABLE IF NOT EXISTS segments (
                    id TEXT NOT NULL,
                    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    start REAL NOT NULL CHECK (start >= 0),
                    end REAL NOT NULL CHECK (end > start),
                    text TEXT NOT NULL DEFAULT '',
                    favorite INTEGER NOT NULL DEFAULT 0 CHECK (favorite IN (0, 1)),
                    sort_order INTEGER NOT NULL CHECK (sort_order >= 0),
                    updated_at INTEGER NOT NULL,
                    PRIMARY KEY (project_id, id)
                );

                CREATE TABLE IF NOT EXISTS project_revisions (
                    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    revision INTEGER NOT NULL,
                    duration REAL NOT NULL,
                    segments_json TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    PRIMARY KEY (project_id, revision)
                );

                CREATE INDEX IF NOT EXISTS idx_segments_project_order
                    ON segments(project_id, sort_order);
                CREATE INDEX IF NOT EXISTS idx_projects_updated
                    ON projects(updated_at DESC);
                """
            )

    @staticmethod
    def _safe_suffix(filename: str) -> str:
        suffix = Path(filename).suffix.lower()
        if (
            not suffix
            or len(suffix) > 12
            or not suffix[1:].replace("-", "").isalnum()
        ):
            return ".audio"
        return suffix

    @staticmethod
    def _project_summary(row: sqlite3.Row) -> dict[str, object]:
        return {
            "id": row["id"],
            "name": row["name"],
            "type": row["content_type"],
            "size": row["size"],
            "duration": row["duration"],
            "revision": row["revision"],
            "importedAt": row["imported_at"],
            "updatedAt": row["updated_at"],
            "segmentCount": row["segment_count"],
            "favoriteCount": row["favorite_count"],
        }

    def list_projects(self) -> list[dict[str, object]]:
        with self._connect() as connection:
            rows = connection.execute(
                """
                SELECT p.*,
                       COUNT(s.id) AS segment_count,
                       COALESCE(SUM(s.favorite), 0) AS favorite_count
                  FROM projects p
             LEFT JOIN segments s ON s.project_id = p.id
                 WHERE p.deleted_at IS NULL
              GROUP BY p.id
              ORDER BY p.updated_at DESC, p.imported_at DESC
                """
            ).fetchall()
        return [self._project_summary(row) for row in rows]

    def get_project(self, project_id: str) -> dict[str, object]:
        with self._connect() as connection:
            row = connection.execute(
                """
                SELECT p.*,
                       COUNT(s.id) AS segment_count,
                       COALESCE(SUM(s.favorite), 0) AS favorite_count
                  FROM projects p
             LEFT JOIN segments s ON s.project_id = p.id
                 WHERE p.id = ? AND p.deleted_at IS NULL
              GROUP BY p.id
                """,
                (project_id,),
            ).fetchone()
            if row is None:
                raise ProjectNotFoundError(project_id)
            segments = connection.execute(
                """
                SELECT id, start, end, text, favorite
                  FROM segments
                 WHERE project_id = ?
              ORDER BY sort_order
                """,
                (project_id,),
            ).fetchall()
        project = self._project_summary(row)
        project["segments"] = [
            {
                "id": segment["id"],
                "start": segment["start"],
                "end": segment["end"],
                "text": segment["text"],
                "favorite": bool(segment["favorite"]),
            }
            for segment in segments
        ]
        return project

    def audio_path(self, project_id: str) -> tuple[Path, str, str]:
        with self._connect() as connection:
            row = connection.execute(
                """
                SELECT name, content_type, suffix
                  FROM projects
                 WHERE id = ? AND deleted_at IS NULL
                """,
                (project_id,),
            ).fetchone()
        if row is None:
            raise ProjectNotFoundError(project_id)
        path = self.audio_dir / f"{project_id}{row['suffix']}"
        if not path.is_file():
            raise ProjectNotFoundError(project_id)
        return path, row["name"], row["content_type"]

    def create_project(
        self,
        source: BinaryIO,
        filename: str,
        content_type: str,
        max_bytes: int,
    ) -> tuple[dict[str, object], bool]:
        project_id = str(uuid.uuid4())
        suffix = self._safe_suffix(filename)
        temporary_path = self.audio_dir / f".{project_id}.upload"
        digest = hashlib.sha256()
        size = 0
        try:
            with temporary_path.open("xb") as destination:
                while True:
                    chunk = source.read(1024 * 1024)
                    if not chunk:
                        break
                    size += len(chunk)
                    if size > max_bytes:
                        raise UploadTooLargeError(max_bytes)
                    digest.update(chunk)
                    destination.write(chunk)
                destination.flush()
                os.fsync(destination.fileno())

            if size == 0:
                raise EmptyUploadError("音频文件为空")
            source_hash = digest.hexdigest()
            now = int(time.time() * 1000)
            created_path: Path | None = None
            try:
                with self._connect() as connection:
                    connection.execute("BEGIN IMMEDIATE")
                    existing = connection.execute(
                        "SELECT id, suffix FROM projects WHERE source_hash = ?",
                        (source_hash,),
                    ).fetchone()
                    if existing is not None:
                        project_id = str(existing["id"])
                        existing_path = self.audio_dir / f"{project_id}{existing['suffix']}"
                        if not existing_path.is_file():
                            os.replace(temporary_path, existing_path)
                        connection.execute(
                            """
                            UPDATE projects
                               SET deleted_at = NULL, updated_at = ?
                             WHERE id = ?
                            """,
                            (now, project_id),
                        )
                        duplicate = True
                    else:
                        created_path = self.audio_dir / f"{project_id}{suffix}"
                        os.replace(temporary_path, created_path)
                        connection.execute(
                            """
                            INSERT INTO projects (
                                id, name, content_type, suffix, size, source_hash,
                                duration, revision, imported_at, updated_at
                            ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
                            """,
                            (
                                project_id,
                                filename[:500] or "未命名音频",
                                content_type[:200] or "application/octet-stream",
                                suffix,
                                size,
                                source_hash,
                                now,
                                now,
                            ),
                        )
                        connection.execute(
                            """
                            INSERT INTO project_revisions (
                                project_id, revision, duration, segments_json, created_at
                            ) VALUES (?, 0, 0, '[]', ?)
                            """,
                            (project_id, now),
                        )
                        duplicate = False
            except Exception:
                if created_path is not None:
                    created_path.unlink(missing_ok=True)
                raise
        finally:
            temporary_path.unlink(missing_ok=True)
        return self.get_project(project_id), duplicate

    @staticmethod
    def _normalize_segments(
        segments: Iterable[dict[str, object]],
        duration: float,
    ) -> list[dict[str, object]]:
        normalized: list[dict[str, object]] = []
        seen_ids: set[str] = set()
        for item in segments:
            try:
                segment_id = str(item.get("id", ""))
                start = float(item.get("start", -1))
                end = float(item.get("end", -1))
            except (AttributeError, TypeError, ValueError) as exc:
                raise ValueError("片段格式无效") from exc
            text = str(item.get("text", ""))
            if (
                not segment_id
                or segment_id != segment_id.strip()
                or len(segment_id) > 128
                or segment_id in seen_ids
            ):
                raise ValueError("片段 ID 无效或重复")
            if not math.isfinite(start) or not math.isfinite(end) or start < 0 or end <= start:
                raise ValueError("片段时间范围无效")
            if duration > 0 and end > duration + 1:
                raise ValueError("片段结束时间超出音频长度")
            if len(text) > 50_000:
                raise ValueError("片段文字过长")
            seen_ids.add(segment_id)
            normalized.append(
                {
                    "id": segment_id,
                    "start": start,
                    "end": end,
                    "text": text,
                    "favorite": bool(item.get("favorite", False)),
                }
            )
        normalized.sort(key=lambda item: (item["start"], item["end"]))
        return normalized

    def replace_state(
        self,
        project_id: str,
        expected_revision: int,
        duration: float,
        segments: Iterable[dict[str, object]],
    ) -> dict[str, object]:
        try:
            duration = float(duration)
        except (TypeError, ValueError) as exc:
            raise ValueError("音频时长无效") from exc
        if not math.isfinite(duration) or duration < 0:
            raise ValueError("音频时长无效")
        normalized = self._normalize_segments(segments, duration)
        now = int(time.time() * 1000)
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute(
                "SELECT revision FROM projects WHERE id = ? AND deleted_at IS NULL",
                (project_id,),
            ).fetchone()
            if row is None:
                raise ProjectNotFoundError(project_id)
            current_revision = int(row["revision"])
            if current_revision != expected_revision:
                raise RevisionConflictError(current_revision)
            next_revision = current_revision + 1
            connection.execute("DELETE FROM segments WHERE project_id = ?", (project_id,))
            connection.executemany(
                """
                INSERT INTO segments (
                    id, project_id, start, end, text, favorite, sort_order, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                [
                    (
                        segment["id"],
                        project_id,
                        segment["start"],
                        segment["end"],
                        segment["text"],
                        int(segment["favorite"]),
                        index,
                        now,
                    )
                    for index, segment in enumerate(normalized)
                ],
            )
            connection.execute(
                """
                UPDATE projects
                   SET duration = ?, revision = ?, updated_at = ?
                 WHERE id = ?
                """,
                (duration, next_revision, now, project_id),
            )
            connection.execute(
                """
                INSERT INTO project_revisions (
                    project_id, revision, duration, segments_json, created_at
                ) VALUES (?, ?, ?, ?, ?)
                """,
                (
                    project_id,
                    next_revision,
                    duration,
                    json.dumps(normalized, ensure_ascii=False, separators=(",", ":")),
                    now,
                ),
            )
        return self.get_project(project_id)

    def soft_delete_project(self, project_id: str) -> None:
        now = int(time.time() * 1000)
        with self._connect() as connection:
            cursor = connection.execute(
                "UPDATE projects SET deleted_at = ?, updated_at = ? "
                "WHERE id = ? AND deleted_at IS NULL",
                (now, now, project_id),
            )
            if cursor.rowcount != 1:
                raise ProjectNotFoundError(project_id)
