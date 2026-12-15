"""Tests for POST /api/admin/general-meetings/parse-motions-xlsx and admin_service.parse_excel_rows."""
from __future__ import annotations

import io
import time
import zipfile
from datetime import datetime
from unittest.mock import patch

import openpyxl
import pytest
from fastapi import HTTPException
from httpx import ASGITransport, AsyncClient

from app.rate_limiter import admin_import_limiter
from app.services import admin_service
from tests.conftest import make_excel


_XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
_ENDPOINT = "/api/admin/general-meetings/parse-motions-xlsx"


def _make_raw_xlsx(rows: list[list]) -> bytes:
    """Build an .xlsx file in memory without adding a separate header wrapper."""
    wb = openpyxl.Workbook()
    ws = wb.active
    for row in rows:
        ws.append(row)
    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)
    return buf.read()


def _make_empty_zip() -> bytes:
    """Build a valid ZIP archive missing [Content_Types].xml and xl/workbook.xml."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("dummy.txt", "not a workbook")
    buf.seek(0)
    return buf.read()


class TestParseMotionsXlsxEndpoint:
    """Integration tests for POST /api/admin/general-meetings/parse-motions-xlsx."""

    # --- Happy path ---

    async def test_valid_two_column_xlsx_returns_rows(self, client: AsyncClient):
        excel_data = make_excel(
            ["Motion", "Description"],
            [
                [1, "Confirm minutes of previous AGM"],
                [2, "Adopt audited financial statements"],
            ],
        )
        response = await client.post(
            _ENDPOINT,
            files={"file": ("motions.xlsx", excel_data, _XLSX_MIME)},
        )
        assert response.status_code == 200
        assert response.json() == {
            "rows": [
                ["Motion", "Description"],
                [1, "Confirm minutes of previous AGM"],
                [2, "Adopt audited financial statements"],
            ]
        }

    async def test_valid_four_column_xlsx_returns_rows(self, client: AsyncClient):
        excel_data = make_excel(
            ["Motion", "Agenda Item", "Motion Type", "Description"],
            [
                [1, "Appointment of AGM Chairperson", "general", "Resolve to appoint a chairperson"],
                [2, "By-law Amendment", "special", "Adopt special resolution for by-law update"],
            ],
        )
        response = await client.post(
            _ENDPOINT,
            files={"file": ("motions_4col.xlsx", excel_data, _XLSX_MIME)},
        )
        assert response.status_code == 200
        assert response.json() == {
            "rows": [
                ["Motion", "Agenda Item", "Motion Type", "Description"],
                [1, "Appointment of AGM Chairperson", "general", "Resolve to appoint a chairperson"],
                [2, "By-law Amendment", "special", "Adopt special resolution for by-law update"],
            ]
        }

    async def test_cell_normalization_for_all_types(self, client: AsyncClient):
        """String, int, float, bool, None, and datetime cells normalize cleanly to JSON."""
        dt = datetime(2026, 6, 1, 12, 0, 0)
        excel_data = make_excel(
            ["Str", "Int", "Float", "BoolTrue", "BoolFalse", "Empty", "When"],
            [["Motion A", 1, 2.5, True, False, None, dt]],
        )
        response = await client.post(
            _ENDPOINT,
            files={"file": ("types.xlsx", excel_data, _XLSX_MIME)},
        )
        assert response.status_code == 200
        rows = response.json()["rows"]
        assert rows[0] == ["Str", "Int", "Float", "BoolTrue", "BoolFalse", "Empty", "When"]
        data_row = rows[1]
        assert data_row[0] == "Motion A"
        assert data_row[1] == 1 and type(data_row[1]) is int
        assert data_row[2] == 2.5 and type(data_row[2]) is float
        assert data_row[3] is True
        assert data_row[4] is False
        assert data_row[5] is None
        assert isinstance(data_row[6], str)
        assert data_row[6].startswith("2026-06-01")

    # --- Input validation ---

    async def test_csv_file_returns_415(self, client: AsyncClient):
        response = await client.post(
            _ENDPOINT,
            files={"file": ("motions.csv", b"Motion,Description\n1,Test\n", "text/csv")},
        )
        assert response.status_code == 415
        assert "Excel" in response.json()["detail"]

    async def test_txt_file_returns_415(self, client: AsyncClient):
        response = await client.post(
            _ENDPOINT,
            files={"file": ("motions.txt", b"Motion,Description\n1,Test\n", "text/plain")},
        )
        assert response.status_code == 415
        assert "Excel" in response.json()["detail"]

    async def test_pdf_file_returns_415(self, client: AsyncClient):
        response = await client.post(
            _ENDPOINT,
            files={"file": ("motions.pdf", b"%PDF-1.4", "application/pdf")},
        )
        assert response.status_code == 415

    async def test_corrupt_bytes_returns_422(self, client: AsyncClient):
        response = await client.post(
            _ENDPOINT,
            files={"file": ("corrupt.xlsx", b"not-a-valid-xlsx-file", _XLSX_MIME)},
        )
        assert response.status_code == 422
        assert response.json()["detail"] == "Invalid Excel file"

    async def test_empty_bytes_returns_422(self, client: AsyncClient):
        response = await client.post(
            _ENDPOINT,
            files={"file": ("empty.xlsx", b"", _XLSX_MIME)},
        )
        assert response.status_code == 422
        assert response.json()["detail"] == "Invalid Excel file"

    async def test_zip_missing_workbook_parts_returns_422(self, client: AsyncClient):
        response = await client.post(
            _ENDPOINT,
            files={"file": ("broken.xlsx", _make_empty_zip(), _XLSX_MIME)},
        )
        assert response.status_code == 422
        assert response.json()["detail"] == "Invalid Excel file"

    # --- Boundary values ---

    async def test_oversized_file_over_5mb_returns_413(self, client: AsyncClient):
        oversized = b"PK\x03\x04" + b"x" * (5 * 1024 * 1024 + 1)
        response = await client.post(
            _ENDPOINT,
            files={"file": ("oversized.xlsx", oversized, _XLSX_MIME)},
        )
        assert response.status_code == 413
        assert "5 MB" in response.json()["detail"]

    async def test_file_at_exact_5mb_limit_is_not_rejected_for_size(self, client: AsyncClient):
        exact_limit = b"PK\x03\x04" + b"x" * (5 * 1024 * 1024 - 4)
        response = await client.post(
            _ENDPOINT,
            files={"file": ("exact5mb.xlsx", exact_limit, _XLSX_MIME)},
        )
        assert response.status_code == 422

    # --- State / precondition errors ---

    async def test_unauthenticated_request_returns_401(self):
        from app.main import app as fastapi_app

        excel_data = make_excel(["Motion", "Description"], [[1, "Motion 1"]])
        async with AsyncClient(
            transport=ASGITransport(app=fastapi_app),
            base_url="http://test",
            headers={"X-Requested-With": "XMLHttpRequest"},
        ) as unauthenticated_client:
            response = await unauthenticated_client.post(
                _ENDPOINT,
                files={"file": ("motions.xlsx", excel_data, _XLSX_MIME)},
            )
        assert response.status_code == 401

    async def test_rate_limit_exceeded_returns_429(self, client: AsyncClient):
        admin_import_limiter._timestamps["test-user-id"] = [
            time.monotonic() for _ in range(20)
        ]
        excel_data = make_excel(["Motion", "Description"], [[1, "Motion 1"]])
        response = await client.post(
            _ENDPOINT,
            files={"file": ("motions.xlsx", excel_data, _XLSX_MIME)},
        )
        assert response.status_code == 429

    # --- Edge cases ---

    async def test_empty_workbook_with_no_worksheets_returns_empty_rows(
        self, client: AsyncClient, monkeypatch: pytest.MonkeyPatch
    ):
        class _EmptyWorkbook:
            worksheets: list = []
            closed = False

            def close(self) -> None:
                self.closed = True

        empty_wb = _EmptyWorkbook()
        monkeypatch.setattr(openpyxl, "load_workbook", lambda *args, **kwargs: empty_wb)

        response = await client.post(
            _ENDPOINT,
            files={"file": ("no_sheets.xlsx", b"placeholder", _XLSX_MIME)},
        )
        assert response.status_code == 200
        assert response.json() == {"rows": []}
        assert empty_wb.closed is True

    async def test_workbook_with_empty_worksheet_returns_empty_rows(
        self, client: AsyncClient
    ):
        excel_data = _make_raw_xlsx([])
        response = await client.post(
            _ENDPOINT,
            files={"file": ("empty_sheet.xlsx", excel_data, _XLSX_MIME)},
        )
        assert response.status_code == 200
        assert response.json() == {"rows": []}


class TestParseExcelRowsService:
    """Direct unit tests for admin_service.parse_excel_rows."""

    def test_normalizes_non_scalar_cells_and_closes_workbook(self):
        class _FakeSheet:
            def iter_rows(self, values_only: bool = True):
                assert values_only is True
                return [
                    ("Motion", "When", "Count", "Ratio", "Flag", "Empty"),
                    ("1", datetime(2026, 6, 1, 12, 0, 0), 7, 1.25, True, None),
                ]

        class _FakeWorkbook:
            worksheets = [_FakeSheet()]
            closed = False

            def close(self) -> None:
                self.closed = True

        fake_wb = _FakeWorkbook()
        with patch("app.services.admin_service.openpyxl.load_workbook", return_value=fake_wb) as mock_load:
            rows = admin_service.parse_excel_rows(b"bytes")

        assert mock_load.call_args.kwargs == {"read_only": True, "data_only": True}
        assert fake_wb.closed is True
        assert rows == [
            ["Motion", "When", "Count", "Ratio", "Flag", "Empty"],
            ["1", "2026-06-01 12:00:00", 7, 1.25, True, None],
        ]

    def test_empty_worksheets_returns_empty_list_and_closes(self):
        class _EmptyWorkbook:
            worksheets: list = []
            closed = False

            def close(self) -> None:
                self.closed = True

        empty_wb = _EmptyWorkbook()
        with patch("app.services.admin_service.openpyxl.load_workbook", return_value=empty_wb):
            rows = admin_service.parse_excel_rows(b"bytes")

        assert rows == []
        assert empty_wb.closed is True

    def test_invalid_file_raises_422(self):
        with pytest.raises(HTTPException) as exc_info:
            admin_service.parse_excel_rows(b"not-an-excel-file")
        assert exc_info.value.status_code == 422
        assert exc_info.value.detail == "Invalid Excel file"
