"""Regression tests for authenticated server-side project storage."""

from __future__ import annotations

import io
import os
import sqlite3
import tempfile
from pathlib import Path
from unittest import TestCase
from unittest.mock import patch

from fastapi.testclient import TestClient

from app import (
    _login_attempts,
    _session_secret,
    app,
    get_store,
)
from server_store import (
    EmptyUploadError,
    RevisionConflictError,
    ServerStore,
)


class ServerStoreTests(TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.store = ServerStore(Path(self.temporary.name))

    def tearDown(self) -> None:
        self.temporary.cleanup()

    def create_project(self, content: bytes = b"audio-source") -> dict[str, object]:
        project, duplicate = self.store.create_project(
            io.BytesIO(content),
            "lesson.mp3",
            "audio/mpeg",
            1024,
        )
        self.assertFalse(duplicate)
        return project

    def test_project_state_preserves_spaces_and_revision_history(self) -> None:
        project = self.create_project()
        updated = self.store.replace_state(
            str(project["id"]),
            0,
            12.5,
            [
                {
                    "id": "clip-1",
                    "start": 1,
                    "end": 2,
                    "text": "  keep  every space  ",
                    "favorite": True,
                }
            ],
        )

        self.assertEqual(updated["revision"], 1)
        self.assertEqual(updated["segments"][0]["text"], "  keep  every space  ")
        with sqlite3.connect(self.store.database_path) as connection:
            revision_count = connection.execute(
                "SELECT COUNT(*) FROM project_revisions WHERE project_id = ?",
                (project["id"],),
            ).fetchone()[0]
        self.assertEqual(revision_count, 2)

    def test_stale_revision_cannot_overwrite_newer_state(self) -> None:
        project = self.create_project()
        self.store.replace_state(str(project["id"]), 0, 3, [])

        with self.assertRaises(RevisionConflictError) as raised:
            self.store.replace_state(str(project["id"]), 0, 3, [])

        self.assertEqual(raised.exception.current_revision, 1)

    def test_duplicate_upload_reuses_project_and_restore_after_delete(self) -> None:
        original = self.create_project()
        duplicate, is_duplicate = self.store.create_project(
            io.BytesIO(b"audio-source"),
            "renamed.mp3",
            "audio/mpeg",
            1024,
        )
        self.assertTrue(is_duplicate)
        self.assertEqual(duplicate["id"], original["id"])

        self.store.soft_delete_project(str(original["id"]))
        restored, is_duplicate = self.store.create_project(
            io.BytesIO(b"audio-source"),
            "lesson.mp3",
            "audio/mpeg",
            1024,
        )
        self.assertTrue(is_duplicate)
        self.assertEqual(restored["id"], original["id"])
        self.assertEqual(len(self.store.list_projects()), 1)

    def test_empty_upload_is_rejected_without_creating_project(self) -> None:
        with self.assertRaises(EmptyUploadError):
            self.store.create_project(
                io.BytesIO(b""),
                "empty.mp3",
                "audio/mpeg",
                1024,
            )
        self.assertEqual(self.store.list_projects(), [])


class AuthenticatedProjectApiTests(TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.environment = patch.dict(
            os.environ,
            {
                "TINGJIAN_PASSWORD": "correct horse battery staple",
                "TINGJIAN_DATA_DIR": self.temporary.name,
                "TINGJIAN_COOKIE_SECURE": "0",
            },
        )
        self.environment.start()
        get_store.cache_clear()
        _session_secret.cache_clear()
        _login_attempts.clear()
        self.client = TestClient(app)

    def tearDown(self) -> None:
        self.client.close()
        get_store.cache_clear()
        _session_secret.cache_clear()
        _login_attempts.clear()
        self.environment.stop()
        self.temporary.cleanup()

    def login(self):
        response = self.client.post(
            "/api/login",
            json={"password": "correct horse battery staple"},
        )
        self.assertEqual(response.status_code, 200)
        return response

    def test_project_apis_require_login(self) -> None:
        response = self.client.get("/api/projects")
        self.assertEqual(response.status_code, 401)
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertIn("frame-ancestors 'none'", response.headers["content-security-policy"])
        self.assertEqual(
            self.client.post(
                "/api/login",
                json={"password": "wrong password"},
            ).status_code,
            401,
        )

    def test_login_cookie_and_upload_validation(self) -> None:
        login = self.login()
        cookie = login.headers["set-cookie"]
        self.assertIn("HttpOnly", cookie)
        self.assertIn("SameSite=strict", cookie)

        unsupported = self.client.post(
            "/api/projects",
            files={"audio": ("notes.txt", b"not audio", "text/plain")},
        )
        self.assertEqual(unsupported.status_code, 415)
        empty = self.client.post(
            "/api/projects",
            files={"audio": ("empty.mp3", b"", "audio/mpeg")},
        )
        self.assertEqual(empty.status_code, 400)

    def test_login_upload_edit_read_and_conflict(self) -> None:
        self.login()
        created_response = self.client.post(
            "/api/projects",
            files={"audio": ("lesson.mp3", b"test-audio-bytes", "audio/mpeg")},
        )
        self.assertEqual(created_response.status_code, 200)
        project = created_response.json()["project"]
        project_id = project["id"]

        state = {
            "revision": project["revision"],
            "duration": 9.5,
            "segments": [
                {
                    "id": "clip-1",
                    "start": 1.0,
                    "end": 2.5,
                    "text": "word  with spaces ",
                    "favorite": True,
                }
            ],
        }
        updated = self.client.put(f"/api/projects/{project_id}/state", json=state)
        self.assertEqual(updated.status_code, 200)
        self.assertEqual(
            updated.json()["project"]["segments"][0]["text"],
            "word  with spaces ",
        )

        conflict = self.client.put(f"/api/projects/{project_id}/state", json=state)
        self.assertEqual(conflict.status_code, 409)
        self.assertEqual(conflict.json()["detail"]["currentRevision"], 1)

        audio_response = self.client.get(f"/api/projects/{project_id}/audio")
        self.assertEqual(audio_response.status_code, 200)
        self.assertEqual(audio_response.content, b"test-audio-bytes")

    def test_changing_password_invalidates_existing_session(self) -> None:
        self.login()
        self.assertEqual(self.client.get("/api/projects").status_code, 200)

        with patch.dict(os.environ, {"TINGJIAN_PASSWORD": "a new password"}):
            self.assertEqual(self.client.get("/api/projects").status_code, 401)
