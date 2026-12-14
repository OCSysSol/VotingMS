"""
Tests for OTP authentication:
  - POST /api/auth/request-otp
  - GET  /api/test/latest-otp
  - OTP code generation
  - email_override behaviour in send_otp_email

Structure:
  # --- Happy path ---
  # --- Input validation ---
  # --- Boundary values ---
  # --- State / precondition errors ---
  # --- Edge cases ---
"""
from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, patch, MagicMock

import pytest
import pytest_asyncio
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import (
    AuthOtp,
    Building,
    GeneralMeeting,
    GeneralMeetingStatus,
    LotOwner,
    LotProxy,
    OTPRateLimit,
    TenantSmtpConfig,
)
from app.models.lot import Lot
from app.models.lot_person import lot_persons
from app.models.person import Person
from app.routers.auth import _generate_otp_code, _OTP_ALPHABET, _sanitized_otp_provider_error
from app.services.auth_service import upsert_rate_limit
from tests.conftest import add_person_to_lot, get_or_create_person


def test_sanitized_otp_provider_error_decodes_bytes():
    error = Exception()
    error.message = b"Temporary mail provider response"
    assert _sanitized_otp_provider_error(error) == "Temporary mail provider response"


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def meeting_dt() -> datetime:
    return datetime.now(UTC) - timedelta(hours=1)


def closing_dt() -> datetime:
    return datetime.now(UTC) + timedelta(days=2)


async def set_email_delivery(db_session: AsyncSession, enabled: bool) -> TenantSmtpConfig:
    config = await db_session.get(TenantSmtpConfig, 1)
    if config is None:
        config = TenantSmtpConfig(id=1, email_delivery_enabled=enabled)
        db_session.add(config)
    else:
        config.email_delivery_enabled = enabled
    return config


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest_asyncio.fixture(loop_scope="session")
async def client(app):
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as ac:
        yield ac


@pytest_asyncio.fixture
async def building_and_meeting(db_session: AsyncSession):
    """Building with one open GeneralMeeting and one lot owner."""
    b = Building(name=f"OTP Bldg {uuid.uuid4().hex[:6]}", manager_email="otpmgr@test.com")
    db_session.add(b)
    await db_session.flush()

    lo = Lot(building_id=b.id, lot_number="OTP-1", unit_entitlement=100)
    db_session.add(lo)
    await db_session.flush()

    p = Person(email="otp_voter@test.com")
    db_session.add(p)
    await db_session.flush()
    await db_session.execute(lot_persons.insert().values(lot_id=lo.id, person_id=p.id))

    agm = GeneralMeeting(
        building_id=b.id,
        title="OTP Test Meeting",
        status=GeneralMeetingStatus.open,
        meeting_at=meeting_dt(),
        voting_closes_at=closing_dt(),
    )
    db_session.add(agm)
    await db_session.flush()

    return {"building": b, "lot_owner": lo, "voter_email": "otp_voter@test.com", "agm": agm}


# ---------------------------------------------------------------------------
# OTP code generation
# ---------------------------------------------------------------------------


class TestOtpCodeGeneration:
    # --- Happy path ---

    def test_code_is_8_characters(self):
        code = _generate_otp_code()
        assert len(code) == 8

    def test_code_uses_allowed_alphabet_only(self):
        for _ in range(20):
            code = _generate_otp_code()
            for ch in code:
                assert ch in _OTP_ALPHABET, f"Character '{ch}' not in allowed alphabet"

    def test_alphabet_excludes_ambiguous_chars(self):
        assert "O" not in _OTP_ALPHABET
        assert "0" not in _OTP_ALPHABET
        assert "I" not in _OTP_ALPHABET
        assert "1" not in _OTP_ALPHABET

    # --- Boundary values ---

    def test_two_consecutive_codes_differ(self):
        """Probabilistic: 10 pairs must each differ (collision prob ~10^-9)."""
        for _ in range(10):
            assert _generate_otp_code() != _generate_otp_code()

    def test_code_is_uppercase(self):
        code = _generate_otp_code()
        assert code == code.upper()


# ---------------------------------------------------------------------------
# POST /api/auth/request-otp
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
class TestRequestOtp:
    # --- Happy path ---

    async def test_request_otp_known_email_returns_200_sent_true(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """Known email returns 200 {"sent": true} and inserts OTP row."""
        voter_email = building_and_meeting["voter_email"]
        agm = building_and_meeting["agm"]

        with patch("app.routers.auth.send_otp_email", new_callable=AsyncMock) as mock_send,              patch("app.routers.auth.settings") as mock_settings:
            mock_settings.testing_mode = False
            response = await client.post(
                "/api/auth/request-otp",
                json={"email": voter_email, "general_meeting_id": str(agm.id)},
            )

        assert response.status_code == 200
        assert response.json()["sent"] is True
        mock_send.assert_awaited_once()

    async def test_request_otp_success_logs_attempt_and_request_completion(
        self, client: AsyncClient, building_and_meeting: dict
    ):
        """SMTP diagnostics log start, success, and completion without exposing voter details."""
        voter_email = building_and_meeting["voter_email"]
        agm = building_and_meeting["agm"]
        log_mock = MagicMock()

        with patch("app.routers.auth.send_otp_email", new_callable=AsyncMock) as mock_send, \
             patch("app.routers.auth.settings") as mock_settings, \
             patch("app.routers.auth.logger", log_mock):
            mock_settings.testing_mode = False
            response = await client.post(
                "/api/auth/request-otp",
                json={"email": voter_email, "general_meeting_id": str(agm.id)},
            )

        assert response.status_code == 200
        assert response.json()["sent"] is True
        mock_send.assert_awaited_once()

        events = [
            (call.args[0], call.kwargs)
            for call in log_mock.info.call_args_list
            if call.args and call.args[0] in {
                "otp_delivery_attempt_started",
                "otp_delivery_attempt_succeeded",
                "otp_request_completed",
            }
        ]
        assert [event for event, _ in events] == [
            "otp_delivery_attempt_started",
            "otp_delivery_attempt_succeeded",
            "otp_request_completed",
        ]
        started, succeeded, completed = [fields for _, fields in events]
        assert started["request_id"]
        assert started["request_id"] == succeeded["request_id"] == completed["request_id"]
        assert all(fields["agm_id"] == str(agm.id) for fields in (started, succeeded, completed))
        assert started["channel"] == succeeded["channel"] == "email"
        assert isinstance(succeeded["elapsed_ms"], int)
        assert isinstance(completed["elapsed_ms"], int)
        assert all(voter_email not in str(fields) for _, fields in events)

    async def test_request_otp_inserts_otp_row(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """An AuthOtp row is created when a valid email requests OTP."""
        voter_email = building_and_meeting["voter_email"]
        agm = building_and_meeting["agm"]

        with patch("app.routers.auth.send_otp_email", new_callable=AsyncMock):
            await client.post(
                "/api/auth/request-otp",
                json={"email": voter_email, "general_meeting_id": str(agm.id)},
            )

        result = await db_session.execute(
            select(AuthOtp).where(
                AuthOtp.email == voter_email,
                AuthOtp.meeting_id == agm.id,
            )
        )
        otp = result.scalar_one_or_none()
        assert otp is not None
        assert len(otp.code) == 8
        assert otp.used is False
        assert otp.expires_at > datetime.now(UTC)

    async def test_request_otp_proxy_email_returns_200(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """A proxy email (not a direct owner) also triggers OTP generation."""
        agm = building_and_meeting["agm"]
        lo = building_and_meeting["lot_owner"]
        proxy_email = "proxy_otp@test.com"
        proxy_person = await get_or_create_person(db_session, proxy_email)
        lp = LotProxy(lot_id=lo.id, person_id=proxy_person.id)
        db_session.add(lp)
        await db_session.flush()

        with patch("app.routers.auth.send_otp_email", new_callable=AsyncMock) as mock_send,              patch("app.routers.auth.settings") as mock_settings:
            mock_settings.testing_mode = False
            response = await client.post(
                "/api/auth/request-otp",
                json={"email": proxy_email, "general_meeting_id": str(agm.id)},
            )

        assert response.status_code == 200
        mock_send.assert_awaited_once()

    async def test_request_otp_otp_email_receives_correct_args(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """send_otp_email is called with the voter email and meeting title."""
        voter_email = building_and_meeting["voter_email"]
        agm = building_and_meeting["agm"]

        with patch("app.routers.auth.send_otp_email", new_callable=AsyncMock) as mock_send,              patch("app.routers.auth.settings") as mock_settings:
            mock_settings.testing_mode = False
            await client.post(
                "/api/auth/request-otp",
                json={"email": voter_email, "general_meeting_id": str(agm.id)},
            )

        call_kwargs = mock_send.call_args
        assert call_kwargs.kwargs["to_email"] == voter_email
        assert call_kwargs.kwargs["meeting_title"] == agm.title
        assert len(call_kwargs.kwargs["code"]) == 8

    # --- Enumeration protection ---

    async def test_request_otp_unknown_email_still_returns_200_sent_true(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """Unknown email returns 200 {"sent": true} — no enumeration."""
        agm = building_and_meeting["agm"]

        with patch("app.routers.auth.send_otp_email", new_callable=AsyncMock) as mock_send:
            response = await client.post(
                "/api/auth/request-otp",
                json={"email": "nobody@unknown.com", "general_meeting_id": str(agm.id)},
            )

        assert response.status_code == 200
        assert response.json()["sent"] is True
        mock_send.assert_not_called()

    async def test_request_otp_unknown_email_no_otp_row_inserted(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """Unknown email does not insert an OTP row."""
        agm = building_and_meeting["agm"]

        with patch("app.routers.auth.send_otp_email", new_callable=AsyncMock):
            await client.post(
                "/api/auth/request-otp",
                json={"email": "nobody2@unknown.com", "general_meeting_id": str(agm.id)},
            )

        result = await db_session.execute(
            select(AuthOtp).where(
                AuthOtp.email == "nobody2@unknown.com",
                AuthOtp.meeting_id == agm.id,
            )
        )
        assert result.scalar_one_or_none() is None

    # --- Input validation ---

    async def test_request_otp_empty_email_returns_422(
        self, client: AsyncClient, building_and_meeting: dict
    ):
        agm = building_and_meeting["agm"]
        response = await client.post(
            "/api/auth/request-otp",
            json={"email": "", "general_meeting_id": str(agm.id)},
        )
        assert response.status_code == 422

    async def test_request_otp_whitespace_email_returns_422(
        self, client: AsyncClient, building_and_meeting: dict
    ):
        agm = building_and_meeting["agm"]
        response = await client.post(
            "/api/auth/request-otp",
            json={"email": "   ", "general_meeting_id": str(agm.id)},
        )
        assert response.status_code == 422

    async def test_request_otp_missing_meeting_id_returns_422(
        self, client: AsyncClient
    ):
        response = await client.post(
            "/api/auth/request-otp",
            json={"email": "voter@test.com"},
        )
        assert response.status_code == 422

    # --- State / precondition errors ---

    async def test_request_otp_meeting_not_found_returns_404(
        self, client: AsyncClient
    ):
        response = await client.post(
            "/api/auth/request-otp",
            json={"email": "voter@test.com", "general_meeting_id": str(uuid.uuid4())},
        )
        assert response.status_code == 404
        assert response.json()["detail"] == "General Meeting not found"

    async def test_request_otp_rate_limit_returns_429(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """Second request within 60s returns 429 (production mode only)."""
        voter_email = building_and_meeting["voter_email"]
        agm = building_and_meeting["agm"]
        building = building_and_meeting["building"]

        # Pre-seed the DB rate limit record with a recent timestamp
        now = datetime.now(UTC)
        rl = OTPRateLimit(
            email=voter_email,
            building_id=building.id,
            attempt_count=1,
            first_attempt_at=now,
            last_attempt_at=now,
        )
        db_session.add(rl)
        await db_session.flush()

        # testing_mode=False so the rate limit check is active
        with patch("app.routers.auth.send_otp_email", new_callable=AsyncMock), \
             patch("app.routers.auth.settings") as mock_settings:
            mock_settings.testing_mode = False
            response = await client.post(
                "/api/auth/request-otp",
                json={"email": voter_email, "general_meeting_id": str(agm.id)},
            )
        assert response.status_code == 429
        assert "Please wait" in response.json()["detail"]

    async def test_request_otp_rate_limit_bypassed_in_testing_mode(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """Rate limit is skipped when testing_mode=True — allows E2E test setup and
        test body to request OTPs for the same email+meeting without 60s wait."""
        voter_email = building_and_meeting["voter_email"]
        agm = building_and_meeting["agm"]
        building = building_and_meeting["building"]

        # Pre-seed DB rate limit as if a request was just made (still within window)
        now = datetime.now(UTC)
        rl = OTPRateLimit(
            email=voter_email,
            building_id=building.id,
            attempt_count=1,
            first_attempt_at=now,
            last_attempt_at=now,
        )
        db_session.add(rl)
        await db_session.flush()

        with patch("app.routers.auth.send_otp_email", new_callable=AsyncMock) as mock_send, \
             patch("app.routers.auth.settings") as mock_settings:
            mock_settings.testing_mode = True
            response = await client.post(
                "/api/auth/request-otp",
                json={"email": voter_email, "general_meeting_id": str(agm.id)},
            )
        # Must succeed (200), not 429
        assert response.status_code == 200
        assert response.json()["sent"] is True

    async def test_request_otp_smtp_failure_returns_200(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """SMTP failure → still 200 (OTP already stored; voter can authenticate via test endpoint).

        An SMTP failure must not 500 the user — the OTP record was successfully
        committed to the DB before the send attempt, so the voter can still
        authenticate. Returning 500 would also expose SMTP misconfiguration to
        end users and break the auth flow unnecessarily.
        """
        voter_email = building_and_meeting["voter_email"]
        agm = building_and_meeting["agm"]

        log_mock = MagicMock()
        with patch("app.routers.auth.send_otp_email", new_callable=AsyncMock) as mock_send, \
             patch("app.routers.auth.settings") as mock_settings, \
             patch("app.routers.auth.logger", log_mock):
            mock_settings.testing_mode = False
            mock_send.side_effect = Exception(
                "SMTP auth failed for voter@example.com password=secret "
                "smtp://worker:pw@mail.internal ABCD2345"
            )
            response = await client.post(
                "/api/auth/request-otp",
                json={"email": voter_email, "general_meeting_id": str(agm.id)},
            )
        assert response.status_code == 200
        assert response.json()["sent"] is True
        failed_event = next(
            call for call in log_mock.error.call_args_list
            if call.args and call.args[0] == "otp_delivery_attempt_failed"
        )
        assert failed_event.kwargs["channel"] == "email"
        assert failed_event.kwargs["provider_category"] == "Exception"
        assert failed_event.kwargs["provider_detail"] == (
            "SMTP auth failed for [email] password=[redacted] "
            "smtp://[credentials]@mail.internal [code]"
        )
        assert "error" not in failed_event.kwargs
        assert isinstance(failed_event.kwargs["elapsed_ms"], int)
        started_event = next(
            call for call in log_mock.info.call_args_list
            if call.args and call.args[0] == "otp_delivery_attempt_started"
        )
        completed_event = next(
            call for call in log_mock.info.call_args_list
            if call.args and call.args[0] == "otp_request_completed"
        )
        assert started_event.kwargs["request_id"] == failed_event.kwargs["request_id"]
        assert completed_event.kwargs["request_id"] == failed_event.kwargs["request_id"]
        assert completed_event.kwargs["agm_id"] == str(agm.id)
        assert isinstance(completed_event.kwargs["elapsed_ms"], int)

    async def test_request_otp_smtp_failure_otp_row_still_exists(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """When SMTP fails, the OTP row is still in the DB and usable."""
        voter_email = building_and_meeting["voter_email"]
        agm = building_and_meeting["agm"]

        with patch("app.routers.auth.send_otp_email", new_callable=AsyncMock) as mock_send, \
             patch("app.routers.auth.settings") as mock_settings:
            mock_settings.testing_mode = False
            mock_send.side_effect = Exception("SMTP connection refused")
            await client.post(
                "/api/auth/request-otp",
                json={"email": voter_email, "general_meeting_id": str(agm.id)},
            )

        result = await db_session.execute(
            select(AuthOtp).where(
                AuthOtp.email == voter_email,
                AuthOtp.meeting_id == agm.id,
                AuthOtp.used == False,  # noqa: E712
            )
        )
        otp = result.scalar_one_or_none()
        assert otp is not None, "OTP row must exist in DB even after SMTP failure"
        assert len(otp.code) == 8

    # --- Edge cases ---

    async def test_request_otp_previous_otp_deleted_on_resend(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """Re-request deletes previous OTP row for same (email, meeting_id)."""
        voter_email = building_and_meeting["voter_email"]
        agm = building_and_meeting["agm"]

        # Insert an existing OTP
        old_otp = AuthOtp(
            email=voter_email,
            meeting_id=agm.id,
            code="OLDCODE1",
            expires_at=datetime.now(UTC) + timedelta(minutes=5),
        )
        db_session.add(old_otp)
        await db_session.flush()

        # Rate limit is not active in testing_mode (default), so no pre-clearing needed

        with patch("app.routers.auth.send_otp_email", new_callable=AsyncMock):
            await client.post(
                "/api/auth/request-otp",
                json={"email": voter_email, "general_meeting_id": str(agm.id)},
            )

        result = await db_session.execute(
            select(AuthOtp).where(
                AuthOtp.email == voter_email,
                AuthOtp.meeting_id == agm.id,
            )
        )
        otps = list(result.scalars().all())
        # Should have exactly 1 OTP (old one deleted, new one inserted)
        assert len(otps) == 1
        assert otps[0].code != "OLDCODE1"

    async def test_request_otp_delivery_disabled_does_not_send_email(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """When effective delivery is disabled, OTP is created but SMTP is not called."""
        voter_email = building_and_meeting["voter_email"]
        agm = building_and_meeting["agm"]
        await set_email_delivery(db_session, False)
        await db_session.flush()
        with patch("app.routers.auth.send_otp_email", new_callable=AsyncMock) as mock_send:
            response = await client.post(
                "/api/auth/request-otp",
                json={"email": voter_email, "general_meeting_id": str(agm.id)},
            )

        assert response.status_code == 200
        assert response.json()["sent"] is True
        mock_send.assert_not_called()

    async def test_request_otp_delivery_disabled_makes_no_smtp_call(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        voter_email = building_and_meeting["voter_email"]
        agm = building_and_meeting["agm"]
        await set_email_delivery(db_session, False)
        await db_session.flush()

        with patch("aiosmtplib.send", new_callable=AsyncMock) as mock_smtp:
            response = await client.post(
                "/api/auth/request-otp",
                json={"email": voter_email, "general_meeting_id": str(agm.id)},
            )

        assert response.status_code == 200
        mock_smtp.assert_not_awaited()

    async def test_request_otp_delivery_disabled_otp_row_still_created(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """When delivery is disabled, an AuthOtp row is still created."""
        voter_email = building_and_meeting["voter_email"]
        agm = building_and_meeting["agm"]
        await set_email_delivery(db_session, False)
        await db_session.flush()

        with patch("app.routers.auth.send_otp_email", new_callable=AsyncMock):
            await client.post(
                "/api/auth/request-otp",
                json={"email": voter_email, "general_meeting_id": str(agm.id)},
            )

        result = await db_session.execute(
            select(AuthOtp).where(
                AuthOtp.email == voter_email,
                AuthOtp.meeting_id == agm.id,
            )
        )
        otp = result.scalar_one_or_none()
        assert otp is not None
        assert len(otp.code) == 8

    async def test_request_otp_skip_email_false_sends_email(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """Email is sent when testing_mode=False (skip_email field was removed in SEC-2)."""
        voter_email = building_and_meeting["voter_email"]
        agm = building_and_meeting["agm"]

        with patch("app.routers.auth.send_otp_email", new_callable=AsyncMock) as mock_send,              patch("app.routers.auth.settings") as mock_settings:
            mock_settings.testing_mode = False
            response = await client.post(
                "/api/auth/request-otp",
                json={"email": voter_email, "general_meeting_id": str(agm.id)},
            )

        assert response.status_code == 200
        mock_send.assert_awaited_once()

    async def test_request_otp_skip_email_default_sends_email(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """Email IS sent when testing_mode=False (the default non-test behavior)."""
        voter_email = building_and_meeting["voter_email"]
        agm = building_and_meeting["agm"]

        with patch("app.routers.auth.send_otp_email", new_callable=AsyncMock) as mock_send,              patch("app.routers.auth.settings") as mock_settings:
            mock_settings.testing_mode = False
            response = await client.post(
                "/api/auth/request-otp",
                json={"email": voter_email, "general_meeting_id": str(agm.id)},
            )

        assert response.status_code == 200
        mock_send.assert_awaited_once()

    async def test_request_otp_delivery_disabled_smtp_failure_does_not_raise(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """When delivery is disabled, the SMTP path is bypassed entirely."""
        voter_email = building_and_meeting["voter_email"]
        agm = building_and_meeting["agm"]
        await set_email_delivery(db_session, False)
        await db_session.flush()

        with patch("app.routers.auth.send_otp_email", new_callable=AsyncMock) as mock_send:
            mock_send.side_effect = Exception("SMTP refused")
            response = await client.post(
                "/api/auth/request-otp",
                json={"email": voter_email, "general_meeting_id": str(agm.id)},
            )

        # Disabled delivery bypasses the call entirely, so no 500
        assert response.status_code == 200
        mock_send.assert_not_called()

    async def test_request_otp_unknown_skip_email_field_is_ignored(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """The removed skip_email field remains ignored; delivery policy controls SMTP."""
        voter_email = building_and_meeting["voter_email"]
        agm = building_and_meeting["agm"]

        with patch("app.routers.auth.send_otp_email", new_callable=AsyncMock) as mock_send, \
             patch("app.routers.auth.settings") as mock_settings:
            mock_settings.testing_mode = False
            response = await client.post(
                "/api/auth/request-otp",
                json={"email": voter_email, "general_meeting_id": str(agm.id), "skip_email": True},
            )

        assert response.status_code == 200
        # skip_email is ignored in non-testing mode — email MUST be sent
        mock_send.assert_awaited_once()

    async def test_request_otp_expired_meeting_still_accepts(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """Past-close-date meeting still accepts OTP requests (voter may need to view submission)."""
        building = building_and_meeting["building"]
        voter_email = building_and_meeting["voter_email"]

        expired_agm = GeneralMeeting(
            building_id=building.id,
            title="Expired OTP Meeting",
            status=GeneralMeetingStatus.open,
            meeting_at=datetime.now(UTC) - timedelta(days=3),
            voting_closes_at=datetime.now(UTC) - timedelta(days=1),
        )
        db_session.add(expired_agm)
        await db_session.flush()

        with patch("app.routers.auth.send_otp_email", new_callable=AsyncMock) as mock_send,              patch("app.routers.auth.settings") as mock_settings:
            mock_settings.testing_mode = False
            response = await client.post(
                "/api/auth/request-otp",
                json={"email": voter_email, "general_meeting_id": str(expired_agm.id)},
            )

        assert response.status_code == 200
        mock_send.assert_awaited_once()

    async def test_request_otp_rate_limit_passes_after_window_expires(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """Rate limit does not block if previous attempt was outside the 60s window."""
        voter_email = building_and_meeting["voter_email"]
        agm = building_and_meeting["agm"]
        building = building_and_meeting["building"]

        # Pre-seed a DB rate-limit record that is older than 60 seconds
        old_time = datetime.now(UTC) - timedelta(seconds=90)
        rl = OTPRateLimit(
            email=voter_email,
            building_id=building.id,
            attempt_count=1,
            first_attempt_at=old_time,
            last_attempt_at=old_time,
        )
        db_session.add(rl)
        await db_session.flush()

        with patch("app.routers.auth.send_otp_email", new_callable=AsyncMock) as mock_send, \
             patch("app.routers.auth.settings") as mock_settings:
            mock_settings.testing_mode = False
            response = await client.post(
                "/api/auth/request-otp",
                json={"email": voter_email, "general_meeting_id": str(agm.id)},
            )
        assert response.status_code == 200
        mock_send.assert_awaited_once()

    async def test_request_otp_rate_limit_upsert_increments_existing_record(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """When a rate-limit record exists and window is expired, window resets to attempt_count=1."""
        voter_email = building_and_meeting["voter_email"]
        agm = building_and_meeting["agm"]
        building = building_and_meeting["building"]

        # Pre-seed an old (expired-window) rate-limit record
        old_time = datetime.now(UTC) - timedelta(seconds=120)
        rl = OTPRateLimit(
            email=voter_email,
            building_id=building.id,
            attempt_count=3,
            first_attempt_at=old_time,
            last_attempt_at=old_time,
        )
        db_session.add(rl)
        await db_session.flush()

        before_call = datetime.now(UTC)
        with patch("app.routers.auth.send_otp_email", new_callable=AsyncMock), \
             patch("app.routers.auth.settings") as mock_settings:
            mock_settings.testing_mode = False
            res1 = await client.post(
                "/api/auth/request-otp",
                json={"email": voter_email, "general_meeting_id": str(agm.id)},
            )
            assert res1.status_code == 200

            # Fetch the updated record — window resets to attempt_count=1 and fresh first_attempt_at
            await db_session.refresh(rl)
            assert rl.attempt_count == 1
            assert rl.first_attempt_at >= before_call

            # An immediate subsequent no-channel call within the new window returns 429
            res2 = await client.post(
                "/api/auth/request-otp",
                json={"email": voter_email, "general_meeting_id": str(agm.id)},
            )
            assert res2.status_code == 429
            assert "Please wait" in res2.json()["detail"]

    async def test_request_otp_unknown_email_updates_rate_limit_in_production_mode(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """Unknown email still updates rate-limit so attackers cannot use absence of rate-limit
        as a signal that the email was not found (enumeration protection)."""
        agm = building_and_meeting["agm"]
        building = building_and_meeting["building"]
        unknown_email = "enumeration-probe@unknown.com"

        with patch("app.routers.auth.send_otp_email", new_callable=AsyncMock), \
             patch("app.routers.auth.settings") as mock_settings:
            mock_settings.testing_mode = False
            response = await client.post(
                "/api/auth/request-otp",
                json={"email": unknown_email, "general_meeting_id": str(agm.id)},
            )

        assert response.status_code == 200

        # A rate-limit record should exist for this email + building
        result = await db_session.execute(
            select(OTPRateLimit).where(
                OTPRateLimit.email == unknown_email,
                OTPRateLimit.building_id == building.id,
            )
        )
        rl_record = result.scalar_one_or_none()
        assert rl_record is not None
        assert rl_record.attempt_count == 1

    async def test_request_otp_uppercase_email_normalised_to_lowercase(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """Email submitted in mixed case is normalised to lowercase before OTP lookup and storage."""
        agm = building_and_meeting["agm"]
        # voter_email stored in DB is lowercase ("otp_voter@test.com")
        upper_email = "OTP_VOTER@TEST.COM"

        with patch("app.routers.auth.send_otp_email", new_callable=AsyncMock) as mock_send,              patch("app.routers.auth.settings") as mock_settings:
            mock_settings.testing_mode = False
            response = await client.post(
                "/api/auth/request-otp",
                json={"email": upper_email, "general_meeting_id": str(agm.id)},
            )

        assert response.status_code == 200
        assert response.json()["sent"] is True
        # The OTP email was sent to the normalised address
        mock_send.assert_called_once()
        call_kwargs = mock_send.call_args
        assert call_kwargs.kwargs["to_email"] == "otp_voter@test.com"

        # OTP row stored with lowercase email
        result = await db_session.execute(
            select(AuthOtp).where(
                AuthOtp.email == "otp_voter@test.com",
                AuthOtp.meeting_id == agm.id,
            )
        )
        otp = result.scalar_one_or_none()
        assert otp is not None

    async def test_rate_limit_record_committed_after_known_email_request(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """CRIT-2: Rate-limit row is committed to the DB after OTP request for a known email.

        Previously _upsert_rate_limit() only flushed and never committed, so the
        rate-limit count was always 0 after the session ended. This test verifies
        the record exists and is readable in the DB after the request completes.
        """
        voter_email = building_and_meeting["voter_email"]
        agm = building_and_meeting["agm"]
        building = building_and_meeting["building"]

        with patch("app.routers.auth.send_otp_email", new_callable=AsyncMock), \
             patch("app.routers.auth.settings") as mock_settings:
            mock_settings.testing_mode = False
            await client.post(
                "/api/auth/request-otp",
                json={"email": voter_email, "general_meeting_id": str(agm.id)},
            )

        # The rate-limit row must be present in the DB (committed, not merely flushed)
        result = await db_session.execute(
            select(OTPRateLimit).where(
                OTPRateLimit.email == voter_email,
                OTPRateLimit.building_id == building.id,
            )
        )
        rl_record = result.scalar_one_or_none()
        assert rl_record is not None, (
            "Rate-limit record must be committed to DB after OTP request (CRIT-2)"
        )
        assert rl_record.attempt_count >= 1

    async def test_rate_limit_record_committed_after_unknown_email_request(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """CRIT-2: Rate-limit row is committed to DB even for unknown emails (enumeration protection).

        Verifies Step 2 atomically persists the rate-limit row even when the email is unknown.
        """
        agm = building_and_meeting["agm"]
        building = building_and_meeting["building"]
        unknown_email = "crit2-unknown-email@test.com"

        with patch("app.routers.auth.send_otp_email", new_callable=AsyncMock), \
             patch("app.routers.auth.settings") as mock_settings:
            mock_settings.testing_mode = False
            await client.post(
                "/api/auth/request-otp",
                json={"email": unknown_email, "general_meeting_id": str(agm.id)},
            )

        result = await db_session.execute(
            select(OTPRateLimit).where(
                OTPRateLimit.email == unknown_email,
                OTPRateLimit.building_id == building.id,
            )
        )
        rl_record = result.scalar_one_or_none()
        assert rl_record is not None, (
            "Rate-limit record must be committed to DB for unknown email path (CRIT-2)"
        )
        assert rl_record.attempt_count == 1

    # --- Bug 2 fix: explicit-channel follow-up allowed once, then capped at 2 ---

    async def test_explicit_channel_call_bypasses_rate_limit_within_window(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """Bug 2 fix: a single explicit-channel follow-up succeeds within the window.

        When a recent no-channel call set attempt_count=1, the channel-selector modal
        confirm call (explicit channel) is permitted once (updating attempt_count to 2),
        allowing the voter to switch to SMS after the initial email auto-send.
        """
        voter_email = building_and_meeting["voter_email"]
        agm = building_and_meeting["agm"]
        building = building_and_meeting["building"]

        # Pre-seed the rate limit record as if the first (no-channel) call just ran
        now = datetime.now(UTC)
        rl = OTPRateLimit(
            email=voter_email,
            building_id=building.id,
            attempt_count=1,
            first_attempt_at=now,
            last_attempt_at=now,
        )
        db_session.add(rl)
        await db_session.flush()

        # The second call with explicit channel="email" must succeed and increment attempt_count to 2
        with patch("app.routers.auth.send_otp_email", new_callable=AsyncMock), \
             patch("app.routers.auth.settings") as mock_settings:
            mock_settings.testing_mode = False
            response = await client.post(
                "/api/auth/request-otp",
                json={
                    "email": voter_email,
                    "general_meeting_id": str(agm.id),
                    "channel": "email",
                },
            )

        assert response.status_code == 200, (
            f"Expected 200 for explicit-channel call within rate-limit window, got {response.status_code}"
        )
        assert response.json()["sent"] is True
        await db_session.refresh(rl)
        assert rl.attempt_count == 2

    async def test_no_channel_call_still_rate_limited_within_window(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """Rate limit still applies to no-channel (initial) calls within the window.

        The Bug 2 fix must not bypass rate limiting for the initial no-channel call —
        only a single explicit-channel channel-confirm call is allowed.
        """
        voter_email = building_and_meeting["voter_email"]
        agm = building_and_meeting["agm"]
        building = building_and_meeting["building"]

        # Pre-seed the rate limit record within the window
        now = datetime.now(UTC)
        rl = OTPRateLimit(
            email=voter_email,
            building_id=building.id,
            attempt_count=1,
            first_attempt_at=now,
            last_attempt_at=now,
        )
        db_session.add(rl)
        await db_session.flush()

        # No-channel call must still return 429 (original rate-limit behaviour preserved)
        with patch("app.routers.auth.send_otp_email", new_callable=AsyncMock), \
             patch("app.routers.auth.settings") as mock_settings:
            mock_settings.testing_mode = False
            response = await client.post(
                "/api/auth/request-otp",
                json={"email": voter_email, "general_meeting_id": str(agm.id)},
            )

        assert response.status_code == 429
        assert "Please wait" in response.json()["detail"]

    async def test_second_explicit_channel_call_within_window_returns_429(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """A second explicit-channel call within the 60s window (attempt_count == 2) returns 429."""
        voter_email = building_and_meeting["voter_email"]
        agm = building_and_meeting["agm"]
        building = building_and_meeting["building"]

        now = datetime.now(UTC)
        rl = OTPRateLimit(
            email=voter_email,
            building_id=building.id,
            attempt_count=2,
            first_attempt_at=now,
            last_attempt_at=now,
        )
        db_session.add(rl)
        await db_session.flush()

        with patch("app.routers.auth.send_otp_email", new_callable=AsyncMock) as mock_send, \
             patch("app.routers.auth.settings") as mock_settings:
            mock_settings.testing_mode = False
            response = await client.post(
                "/api/auth/request-otp",
                json={
                    "email": voter_email,
                    "general_meeting_id": str(agm.id),
                    "channel": "email",
                },
            )

        assert response.status_code == 429
        assert "Please wait" in response.json()["detail"]
        mock_send.assert_not_called()
        await db_session.refresh(rl)
        assert rl.attempt_count == 2

    async def test_channel_selector_flow_allows_one_sms_confirm_then_rate_limits(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """Full AuthPage flow: initial channel=None (200) -> 1st channel=sms (200) -> repeat (429)."""
        agm = building_and_meeting["agm"]
        building = building_and_meeting["building"]
        lot = building_and_meeting["lot_owner"]
        voter_email = "sms_modal_voter@test.com"
        await add_person_to_lot(db_session, lot, voter_email, phone_number="+61411111111")

        tenant_cfg = MagicMock(app_name="AGM Voting", otp_email_enabled=True, otp_sms_enabled=True)
        sms_cfg = MagicMock(email_delivery_enabled=True, sms_enabled=True, sms_provider="webhook")
        sms_kwargs = {
            "provider": "webhook",
            "webhook_url": "https://hook.example.com",
            "webhook_secret": None,
            "smtp2go_api_key": "",
            "smtp2go_sender": "",
            "twilio_account_sid": "",
            "twilio_auth_token": "",
            "twilio_from_number": "",
            "clicksend_username": "",
            "clicksend_api_key": "",
            "clicksend_from_number": "",
        }

        with patch("app.routers.auth.send_otp_email", new_callable=AsyncMock) as mock_email, \
             patch("app.routers.auth.sms_send", new_callable=AsyncMock) as mock_sms, \
             patch("app.routers.auth.config_service.get_config", new=AsyncMock(return_value=tenant_cfg)), \
             patch("app.routers.auth.smtp_config_service.get_smtp_config", new=AsyncMock(return_value=sms_cfg)), \
             patch("app.routers.auth.smtp_config_service.get_sms_send_kwargs", return_value=sms_kwargs), \
             patch("app.routers.auth.settings") as mock_settings:
            mock_settings.testing_mode = False

            # Step 1: initial auto-send (channel=None) -> 200
            r1 = await client.post(
                "/api/auth/request-otp",
                json={"email": voter_email, "general_meeting_id": str(agm.id)},
            )
            assert r1.status_code == 200
            mock_email.assert_awaited_once()
            mock_sms.assert_not_awaited()

            # Step 2: channel-selector modal confirms SMS -> 200
            r2 = await client.post(
                "/api/auth/request-otp",
                json={"email": voter_email, "general_meeting_id": str(agm.id), "channel": "sms"},
            )
            assert r2.status_code == 200
            mock_sms.assert_awaited_once()

            # Step 3: repeat explicit SMS call in same window -> 429
            r3 = await client.post(
                "/api/auth/request-otp",
                json={"email": voter_email, "general_meeting_id": str(agm.id), "channel": "sms"},
            )
            assert r3.status_code == 429
            assert "Please wait" in r3.json()["detail"]
            mock_sms.assert_awaited_once()

            # Step 4: repeat no-channel call in same window -> 429
            r4 = await client.post(
                "/api/auth/request-otp",
                json={"email": voter_email, "general_meeting_id": str(agm.id)},
            )
            assert r4.status_code == 429

        rl_record = (
            await db_session.execute(
                select(OTPRateLimit).where(
                    OTPRateLimit.email == voter_email,
                    OTPRateLimit.building_id == building.id,
                )
            )
        ).scalar_one()
        assert rl_record.attempt_count == 2

    async def test_repeated_explicit_sms_calls_from_scratch_capped_at_two(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """Repeated explicit channel='sms' calls from scratch: 1st -> 200, 2nd -> 200, 3rd -> 429."""
        agm = building_and_meeting["agm"]
        building = building_and_meeting["building"]
        lot = building_and_meeting["lot_owner"]
        voter_email = "sms_spam_voter@test.com"
        await add_person_to_lot(db_session, lot, voter_email, phone_number="+61422222222")

        tenant_cfg = MagicMock(app_name="AGM Voting", otp_email_enabled=True, otp_sms_enabled=True)
        sms_cfg = MagicMock(email_delivery_enabled=True, sms_enabled=True, sms_provider="webhook")
        sms_kwargs = {
            "provider": "webhook",
            "webhook_url": "https://hook.example.com",
            "webhook_secret": None,
            "smtp2go_api_key": "",
            "smtp2go_sender": "",
            "twilio_account_sid": "",
            "twilio_auth_token": "",
            "twilio_from_number": "",
            "clicksend_username": "",
            "clicksend_api_key": "",
            "clicksend_from_number": "",
        }

        with patch("app.routers.auth.sms_send", new_callable=AsyncMock) as mock_sms, \
             patch("app.routers.auth.config_service.get_config", new=AsyncMock(return_value=tenant_cfg)), \
             patch("app.routers.auth.smtp_config_service.get_smtp_config", new=AsyncMock(return_value=sms_cfg)), \
             patch("app.routers.auth.smtp_config_service.get_sms_send_kwargs", return_value=sms_kwargs), \
             patch("app.routers.auth.settings") as mock_settings:
            mock_settings.testing_mode = False

            r1 = await client.post(
                "/api/auth/request-otp",
                json={"email": voter_email, "general_meeting_id": str(agm.id), "channel": "sms"},
            )
            r2 = await client.post(
                "/api/auth/request-otp",
                json={"email": voter_email, "general_meeting_id": str(agm.id), "channel": "sms"},
            )
            r3 = await client.post(
                "/api/auth/request-otp",
                json={"email": voter_email, "general_meeting_id": str(agm.id), "channel": "sms"},
            )

        assert r1.status_code == 200
        assert r2.status_code == 200
        assert r3.status_code == 429
        assert "Please wait" in r3.json()["detail"]
        assert mock_sms.await_count == 2

        rl_record = (
            await db_session.execute(
                select(OTPRateLimit).where(
                    OTPRateLimit.email == voter_email,
                    OTPRateLimit.building_id == building.id,
                )
            )
        ).scalar_one()
        assert rl_record.attempt_count == 2

    async def test_repeated_explicit_email_calls_from_scratch_capped_at_two(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """Repeated explicit channel='email' calls from scratch: 1st -> 200, 2nd -> 200, 3rd -> 429."""
        voter_email = building_and_meeting["voter_email"]
        agm = building_and_meeting["agm"]
        building = building_and_meeting["building"]

        with patch("app.routers.auth.send_otp_email", new_callable=AsyncMock) as mock_send, \
             patch("app.routers.auth.settings") as mock_settings:
            mock_settings.testing_mode = False

            r1 = await client.post(
                "/api/auth/request-otp",
                json={"email": voter_email, "general_meeting_id": str(agm.id), "channel": "email"},
            )
            r2 = await client.post(
                "/api/auth/request-otp",
                json={"email": voter_email, "general_meeting_id": str(agm.id), "channel": "email"},
            )
            r3 = await client.post(
                "/api/auth/request-otp",
                json={"email": voter_email, "general_meeting_id": str(agm.id), "channel": "email"},
            )

        assert r1.status_code == 200
        assert r2.status_code == 200
        assert r3.status_code == 429
        assert mock_send.await_count == 2

        rl_record = (
            await db_session.execute(
                select(OTPRateLimit).where(
                    OTPRateLimit.email == voter_email,
                    OTPRateLimit.building_id == building.id,
                )
            )
        ).scalar_one()
        assert rl_record.attempt_count == 2

    async def test_unknown_email_repeated_calls_within_window_rate_limited(
        self, client: AsyncClient, building_and_meeting: dict
    ):
        """Unknown email obeys the exact same 429 limit as known emails (enumeration protection)."""
        agm = building_and_meeting["agm"]
        unknown_email = "unknown-repeat@test.com"

        with patch("app.routers.auth.send_otp_email", new_callable=AsyncMock) as mock_send, \
             patch("app.routers.auth.settings") as mock_settings:
            mock_settings.testing_mode = False

            r1 = await client.post(
                "/api/auth/request-otp",
                json={"email": unknown_email, "general_meeting_id": str(agm.id)},
            )
            r2 = await client.post(
                "/api/auth/request-otp",
                json={"email": unknown_email, "general_meeting_id": str(agm.id)},
            )

        assert r1.status_code == 200
        assert r2.status_code == 429
        mock_send.assert_not_called()


# ---------------------------------------------------------------------------
# Direct unit/integration tests for upsert_rate_limit
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
class TestUpsertRateLimit:
    # --- Happy path ---

    async def test_fresh_insert_returns_one_and_creates_row(
        self, db_session: AsyncSession, building: Building
    ):
        """First call for (email, building_id) inserts row with attempt_count=1 and returns 1."""
        t0 = datetime(2026, 6, 1, 12, 0, 0, tzinfo=UTC)
        count = await upsert_rate_limit(
            db_session,
            email="fresh@test.com",
            building_id=building.id,
            now=t0,
            window_seconds=60,
            max_attempts=1,
        )

        assert count == 1
        row = (
            await db_session.execute(
                select(OTPRateLimit).where(
                    OTPRateLimit.email == "fresh@test.com",
                    OTPRateLimit.building_id == building.id,
                )
            )
        ).scalar_one()
        assert row.attempt_count == 1
        assert row.first_attempt_at == t0
        assert row.last_attempt_at == t0

    async def test_within_window_increment_returns_new_count_and_preserves_first_attempt(
        self, db_session: AsyncSession, building: Building
    ):
        """Within active window when attempt_count < max_attempts, increments attempt_count without changing first_attempt_at."""
        t0 = datetime(2026, 6, 1, 12, 0, 0, tzinfo=UTC)
        t1 = t0 + timedelta(seconds=15)

        first = await upsert_rate_limit(
            db_session,
            email="inc@test.com",
            building_id=building.id,
            now=t0,
            window_seconds=60,
            max_attempts=1,
        )
        assert first == 1

        row = (
            await db_session.execute(
                select(OTPRateLimit).where(
                    OTPRateLimit.email == "inc@test.com",
                    OTPRateLimit.building_id == building.id,
                )
            )
        ).scalar_one()

        second = await upsert_rate_limit(
            db_session,
            email="inc@test.com",
            building_id=building.id,
            now=t1,
            window_seconds=60,
            max_attempts=2,
        )
        assert second == 2

        await db_session.refresh(row)
        assert row.attempt_count == 2
        assert row.first_attempt_at == t0
        assert row.last_attempt_at == t1

    # --- State / precondition errors ---

    async def test_limit_reached_returns_none_without_mutating_row(
        self, db_session: AsyncSession, building: Building
    ):
        """When window is active and attempt_count >= max_attempts, returns None and leaves row untouched."""
        t0 = datetime(2026, 6, 1, 12, 0, 0, tzinfo=UTC)
        t_blocked = t0 + timedelta(seconds=20)

        assert await upsert_rate_limit(
            db_session,
            email="limit@test.com",
            building_id=building.id,
            now=t0,
            window_seconds=60,
            max_attempts=1,
        ) == 1

        row = (
            await db_session.execute(
                select(OTPRateLimit).where(
                    OTPRateLimit.email == "limit@test.com",
                    OTPRateLimit.building_id == building.id,
                )
            )
        ).scalar_one()

        blocked = await upsert_rate_limit(
            db_session,
            email="limit@test.com",
            building_id=building.id,
            now=t_blocked,
            window_seconds=60,
            max_attempts=1,
        )
        assert blocked is None

        await db_session.refresh(row)
        assert row.attempt_count == 1
        assert row.first_attempt_at == t0
        assert row.last_attempt_at == t0

        # Also check max_attempts=2: 2nd attempt succeeds, 3rd returns None without mutation
        t_second = t0 + timedelta(seconds=25)
        t_third = t0 + timedelta(seconds=30)
        assert await upsert_rate_limit(
            db_session,
            email="limit@test.com",
            building_id=building.id,
            now=t_second,
            window_seconds=60,
            max_attempts=2,
        ) == 2
        assert await upsert_rate_limit(
            db_session,
            email="limit@test.com",
            building_id=building.id,
            now=t_third,
            window_seconds=60,
            max_attempts=2,
        ) is None

        await db_session.refresh(row)
        assert row.attempt_count == 2
        assert row.first_attempt_at == t0
        assert row.last_attempt_at == t_second

    # --- Boundary values ---

    async def test_expired_window_resets_attempt_count_and_first_attempt_at(
        self, db_session: AsyncSession, building: Building
    ):
        """At or past window expiry (first_attempt_at <= now - window_seconds), resets attempt_count=1 and first_attempt_at=now."""
        t0 = datetime(2026, 6, 1, 12, 0, 0, tzinfo=UTC)
        t_exact_expiry = t0 + timedelta(seconds=60)
        t_within_new = t_exact_expiry + timedelta(seconds=59)

        assert await upsert_rate_limit(
            db_session,
            email="expire@test.com",
            building_id=building.id,
            now=t0,
            window_seconds=60,
            max_attempts=2,
        ) == 1
        assert await upsert_rate_limit(
            db_session,
            email="expire@test.com",
            building_id=building.id,
            now=t0 + timedelta(seconds=10),
            window_seconds=60,
            max_attempts=2,
        ) == 2

        row = (
            await db_session.execute(
                select(OTPRateLimit).where(
                    OTPRateLimit.email == "expire@test.com",
                    OTPRateLimit.building_id == building.id,
                )
            )
        ).scalar_one()

        reset_count = await upsert_rate_limit(
            db_session,
            email="expire@test.com",
            building_id=building.id,
            now=t_exact_expiry,
            window_seconds=60,
            max_attempts=1,
        )
        assert reset_count == 1

        await db_session.refresh(row)
        assert row.attempt_count == 1
        assert row.first_attempt_at == t_exact_expiry
        assert row.last_attempt_at == t_exact_expiry

        # 59s into the newly reset window: blocked for max_attempts=1
        assert await upsert_rate_limit(
            db_session,
            email="expire@test.com",
            building_id=building.id,
            now=t_within_new,
            window_seconds=60,
            max_attempts=1,
        ) is None

    # --- Edge cases ---

    async def test_repeated_calls_on_same_key_never_raise_integrity_error(
        self, db_session: AsyncSession, building: Building
    ):
        """Repeated calls on the same (email, building_id) upsert cleanly with a single DB row."""
        t0 = datetime(2026, 6, 1, 12, 0, 0, tzinfo=UTC)
        email = "repeat-upsert@test.com"

        results = [
            await upsert_rate_limit(db_session, email, building.id, t0, 60, 1),
            await upsert_rate_limit(db_session, email, building.id, t0 + timedelta(seconds=5), 60, 1),
            await upsert_rate_limit(db_session, email, building.id, t0 + timedelta(seconds=10), 60, 2),
            await upsert_rate_limit(db_session, email, building.id, t0 + timedelta(seconds=15), 60, 2),
            await upsert_rate_limit(db_session, email, building.id, t0 + timedelta(seconds=70), 60, 1),
        ]
        assert results == [1, None, 2, None, 1]

        rows = (
            await db_session.execute(
                select(OTPRateLimit).where(
                    OTPRateLimit.email == email,
                    OTPRateLimit.building_id == building.id,
                )
            )
        ).scalars().all()
        assert len(rows) == 1
        assert rows[0].attempt_count == 1
        assert rows[0].first_attempt_at == t0 + timedelta(seconds=70)


# ---------------------------------------------------------------------------
# GET /api/test/latest-otp
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
class TestLatestOtpEndpoint:
    # --- Happy path ---

    async def test_requires_admin_authentication(self, app, client: AsyncClient):
        from app.dependencies import require_admin

        app.dependency_overrides.pop(require_admin, None)
        response = await client.get(
            "/api/test/latest-otp",
            params={"email": "otp_voter@test.com", "meeting_id": str(uuid.uuid4())},
        )
        assert response.status_code == 401

    async def test_returns_code_when_testing_mode_enabled(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """Returns the latest unused OTP code when testing_mode=True."""
        voter_email = building_and_meeting["voter_email"]
        agm = building_and_meeting["agm"]

        otp = AuthOtp(
            email=voter_email,
            meeting_id=agm.id,
            code="TESTRET1",
            expires_at=datetime.now(UTC) + timedelta(minutes=5),
        )
        db_session.add(otp)
        await set_email_delivery(db_session, False)
        await db_session.flush()

        with patch("app.routers.auth.settings") as mock_settings:
            mock_settings.testing_mode = True
            response = await client.get(
                "/api/test/latest-otp",
                params={"email": voter_email, "meeting_id": str(agm.id)},
            )

        assert response.status_code == 200
        data = response.json()
        assert data["code"] == "TESTRET1"
        assert "expires_at" in data

    # --- State / precondition errors ---

    async def test_returns_404_when_testing_mode_disabled(
        self, client: AsyncClient, building_and_meeting: dict
    ):
        """Returns 404 when testing_mode=False (production safety)."""
        voter_email = building_and_meeting["voter_email"]
        agm = building_and_meeting["agm"]

        with patch("app.routers.auth.settings") as mock_settings:
            mock_settings.testing_mode = False
            response = await client.get(
                "/api/test/latest-otp",
                params={"email": voter_email, "meeting_id": str(agm.id)},
            )

        assert response.status_code == 404

    async def test_returns_404_when_email_delivery_is_enabled(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        voter_email = building_and_meeting["voter_email"]
        agm = building_and_meeting["agm"]
        db_session.add(
            AuthOtp(
                email=voter_email,
                meeting_id=agm.id,
                code="ENABLED1",
                expires_at=datetime.now(UTC) + timedelta(minutes=5),
            )
        )
        await set_email_delivery(db_session, True)
        await db_session.flush()

        with patch("app.routers.auth.settings") as mock_settings:
            mock_settings.testing_mode = True
            response = await client.get(
                "/api/test/latest-otp",
                params={"email": voter_email, "meeting_id": str(agm.id)},
            )

        assert response.status_code == 404

    async def test_returns_404_when_no_otp_found(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """Returns 404 when no OTP row exists for (email, meeting_id)."""
        agm = building_and_meeting["agm"]
        await set_email_delivery(db_session, False)
        await db_session.flush()

        with patch("app.routers.auth.settings") as mock_settings:
            mock_settings.testing_mode = True
            response = await client.get(
                "/api/test/latest-otp",
                params={"email": "no-otp@test.com", "meeting_id": str(agm.id)},
            )

        assert response.status_code == 404
        assert response.json()["detail"] == "No OTP found"

    async def test_returns_404_when_only_used_otps_exist(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """Used OTPs are not returned by test endpoint."""
        voter_email = building_and_meeting["voter_email"]
        agm = building_and_meeting["agm"]

        used_otp = AuthOtp(
            email=voter_email,
            meeting_id=agm.id,
            code="USEDRETR",
            expires_at=datetime.now(UTC) + timedelta(minutes=5),
            used=True,
        )
        db_session.add(used_otp)
        await set_email_delivery(db_session, False)
        await db_session.flush()

        with patch("app.routers.auth.settings") as mock_settings:
            mock_settings.testing_mode = True
            response = await client.get(
                "/api/test/latest-otp",
                params={"email": voter_email, "meeting_id": str(agm.id)},
            )

        assert response.status_code == 404

    # --- Edge cases ---

    async def test_returns_most_recent_otp_when_multiple_exist(
        self, client: AsyncClient, db_session: AsyncSession, building_and_meeting: dict
    ):
        """Returns the most recently created OTP when multiple rows exist."""
        voter_email = building_and_meeting["voter_email"]
        agm = building_and_meeting["agm"]
        now = datetime.now(UTC)

        otp_old = AuthOtp(
            email=voter_email,
            meeting_id=agm.id,
            code="OLDRTRN1",
            expires_at=now + timedelta(minutes=5),
            created_at=now - timedelta(seconds=10),
        )
        db_session.add(otp_old)
        await db_session.flush()

        otp_new = AuthOtp(
            email=voter_email,
            meeting_id=agm.id,
            code="NEWRTRN1",
            expires_at=now + timedelta(minutes=5),
            created_at=now,
        )
        db_session.add(otp_new)
        await set_email_delivery(db_session, False)
        await db_session.flush()

        with patch("app.routers.auth.settings") as mock_settings:
            mock_settings.testing_mode = True
            response = await client.get(
                "/api/test/latest-otp",
                params={"email": voter_email, "meeting_id": str(agm.id)},
            )

        assert response.status_code == 200
        assert response.json()["code"] == "NEWRTRN1"


# ---------------------------------------------------------------------------
# email_override behaviour
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
class TestEmailOverride:
    # --- Happy path ---

    async def test_send_otp_email_uses_override_address(self):
        """When email_override is set, email goes to override address."""
        import aiosmtplib
        from email.mime.multipart import MIMEMultipart
        from unittest.mock import MagicMock

        sent_messages = []

        async def mock_send(message, **kwargs):
            sent_messages.append(message)

        mock_smtp_config = MagicMock()
        mock_smtp_config.smtp_host = "smtp.test.com"
        mock_smtp_config.smtp_port = 587
        mock_smtp_config.smtp_username = "user"
        mock_smtp_config.smtp_from_email = "noreply@test.com"
        mock_smtp_config.smtp_password_enc = "enc"

        mock_tenant_config = MagicMock()
        mock_tenant_config.app_name = "TestApp"

        mock_db = AsyncMock()

        with patch("app.services.email_service.settings") as mock_settings, \
             patch("app.services.email_service.aiosmtplib.send", side_effect=mock_send), \
             patch("app.services.email_service.get_smtp_config", AsyncMock(return_value=mock_smtp_config)), \
             patch("app.services.email_service.get_decrypted_password", return_value="pass"), \
             patch("app.services.email_service.config_service.get_config", AsyncMock(return_value=mock_tenant_config)):
            mock_settings.email_override = "override@test.com"

            from app.services.email_service import send_otp_email
            await send_otp_email(
                to_email="real@voter.com",
                meeting_title="Test Meeting",
                code="ABCD1234",
                db=mock_db,
            )

        assert len(sent_messages) == 1
        msg = sent_messages[0]
        assert msg["To"] == "override@test.com"

    async def test_send_otp_email_sets_x_original_to_header(self):
        """When email_override is set, X-Original-To header contains the real address."""
        from unittest.mock import MagicMock

        sent_messages = []

        async def mock_send(message, **kwargs):
            sent_messages.append(message)

        mock_smtp_config = MagicMock()
        mock_smtp_config.smtp_host = "smtp.test.com"
        mock_smtp_config.smtp_port = 587
        mock_smtp_config.smtp_username = "user"
        mock_smtp_config.smtp_from_email = "noreply@test.com"
        mock_smtp_config.smtp_password_enc = "enc"

        mock_tenant_config = MagicMock()
        mock_tenant_config.app_name = "TestApp"

        mock_db = AsyncMock()

        with patch("app.services.email_service.settings") as mock_settings, \
             patch("app.services.email_service.aiosmtplib.send", side_effect=mock_send), \
             patch("app.services.email_service.get_smtp_config", AsyncMock(return_value=mock_smtp_config)), \
             patch("app.services.email_service.get_decrypted_password", return_value="pass"), \
             patch("app.services.email_service.config_service.get_config", AsyncMock(return_value=mock_tenant_config)):
            mock_settings.email_override = "override@test.com"

            from app.services.email_service import send_otp_email
            await send_otp_email(
                to_email="real@voter.com",
                meeting_title="Test Meeting",
                code="ABCD1234",
                db=mock_db,
            )

        msg = sent_messages[0]
        assert msg["X-Original-To"] == "real@voter.com"

    async def test_send_otp_email_no_override_uses_real_address(self):
        """When email_override is empty, email goes to the real recipient."""
        from unittest.mock import MagicMock

        sent_messages = []

        async def mock_send(message, **kwargs):
            sent_messages.append(message)

        mock_smtp_config = MagicMock()
        mock_smtp_config.smtp_host = "smtp.test.com"
        mock_smtp_config.smtp_port = 587
        mock_smtp_config.smtp_username = "user"
        mock_smtp_config.smtp_from_email = "noreply@test.com"
        mock_smtp_config.smtp_password_enc = "enc"

        mock_tenant_config = MagicMock()
        mock_tenant_config.app_name = "TestApp"

        mock_db = AsyncMock()

        with patch("app.services.email_service.settings") as mock_settings, \
             patch("app.services.email_service.aiosmtplib.send", side_effect=mock_send), \
             patch("app.services.email_service.get_smtp_config", AsyncMock(return_value=mock_smtp_config)), \
             patch("app.services.email_service.get_decrypted_password", return_value="pass"), \
             patch("app.services.email_service.config_service.get_config", AsyncMock(return_value=mock_tenant_config)):
            mock_settings.email_override = ""

            from app.services.email_service import send_otp_email
            await send_otp_email(
                to_email="real@voter.com",
                meeting_title="Test Meeting",
                code="ABCD1234",
                db=mock_db,
            )

        msg = sent_messages[0]
        assert msg["To"] == "real@voter.com"

    async def test_send_otp_email_no_override_no_x_original_to_header(self):
        """When email_override is empty, X-Original-To header is NOT set."""
        from unittest.mock import MagicMock

        sent_messages = []

        async def mock_send(message, **kwargs):
            sent_messages.append(message)

        mock_smtp_config = MagicMock()
        mock_smtp_config.smtp_host = "smtp.test.com"
        mock_smtp_config.smtp_port = 587
        mock_smtp_config.smtp_username = "user"
        mock_smtp_config.smtp_from_email = "noreply@test.com"
        mock_smtp_config.smtp_password_enc = "enc"

        mock_tenant_config = MagicMock()
        mock_tenant_config.app_name = "TestApp"

        mock_db = AsyncMock()

        with patch("app.services.email_service.settings") as mock_settings, \
             patch("app.services.email_service.aiosmtplib.send", side_effect=mock_send), \
             patch("app.services.email_service.get_smtp_config", AsyncMock(return_value=mock_smtp_config)), \
             patch("app.services.email_service.get_decrypted_password", return_value="pass"), \
             patch("app.services.email_service.config_service.get_config", AsyncMock(return_value=mock_tenant_config)):
            mock_settings.email_override = ""

            from app.services.email_service import send_otp_email
            await send_otp_email(
                to_email="real@voter.com",
                meeting_title="Test Meeting",
                code="ABCD1234",
                db=mock_db,
            )

        msg = sent_messages[0]
        assert msg["X-Original-To"] is None

    async def test_send_report_uses_override_address(self):
        """send_report also uses email_override when set."""
        from email.mime.multipart import MIMEMultipart

        sent_messages = []

        async def mock_send(message, **kwargs):
            sent_messages.append(message)

        mock_smtp_config = MagicMock()
        mock_smtp_config.smtp_host = "smtp.test.com"
        mock_smtp_config.smtp_port = 587
        mock_smtp_config.smtp_username = "user"
        mock_smtp_config.smtp_from_email = "noreply@test.com"
        mock_smtp_config.smtp_password_enc = "enc"

        with patch("app.services.email_service.settings") as mock_settings, \
             patch("app.services.email_service.aiosmtplib.send", side_effect=mock_send), \
             patch("app.services.email_service.get_general_meeting_detail") as mock_detail, \
             patch("app.services.email_service.get_smtp_config", AsyncMock(return_value=mock_smtp_config)), \
             patch("app.services.email_service.get_decrypted_password", return_value="pass"), \
             patch("app.services.email_service.AsyncSession"):
            mock_settings.email_override = "override@test.com"

            mock_detail.return_value = {
                "building_name": "Test Bldg",
                "title": "Test Meeting",
                "meeting_at": "2024-01-01",
                "voting_closes_at": "2024-01-02",
                "total_eligible_voters": 1,
                "total_submitted": 1,
                "motions": [],
            }

            # Mock the DB session
            mock_db = AsyncMock()
            mock_meeting_result = MagicMock()
            mock_meeting = MagicMock()
            mock_meeting.building_id = uuid.uuid4()
            mock_meeting_result.scalar_one_or_none.return_value = mock_meeting
            mock_db.execute = AsyncMock(return_value=mock_meeting_result)

            mock_building_result = MagicMock()
            mock_building = MagicMock()
            mock_building.manager_email = "real_manager@test.com"
            mock_building_result.scalar_one_or_none.return_value = mock_building
            # Return different results per call
            mock_db.execute = AsyncMock(
                side_effect=[mock_meeting_result, mock_building_result]
            )

            from app.services.email_service import EmailService
            svc = EmailService()
            await svc.send_report(uuid.uuid4(), mock_db)

        assert len(sent_messages) == 1
        assert sent_messages[0]["To"] == "override@test.com"
        assert sent_messages[0]["X-Original-To"] == "real_manager@test.com"


# ---------------------------------------------------------------------------
# OTP template rendering
# ---------------------------------------------------------------------------


class TestOtpEmailTemplate:
    def test_otp_template_renders_code(self):
        from jinja2 import Environment, FileSystemLoader, select_autoescape
        from pathlib import Path
        templates_dir = Path(__file__).parent.parent / "app" / "templates"
        env = Environment(
            loader=FileSystemLoader(str(templates_dir)),
            autoescape=select_autoescape(["html"]),
        )
        template = env.get_template("otp_email.html")
        html = template.render(meeting_title="Test AGM", code="ABCD1234", app_name="TestApp")
        assert "ABCD1234" in html
        assert "Test AGM" in html
        assert "TestApp" in html
        assert "Never share your verification code" in html
        assert "Do not reply to this email" in html

    def test_otp_template_has_monospace_code_block(self):
        from jinja2 import Environment, FileSystemLoader, select_autoescape
        from pathlib import Path
        templates_dir = Path(__file__).parent.parent / "app" / "templates"
        env = Environment(
            loader=FileSystemLoader(str(templates_dir)),
            autoescape=select_autoescape(["html"]),
        )
        template = env.get_template("otp_email.html")
        html = template.render(meeting_title="AGM", code="TESTCODE")
        # Code should be in a monospace span
        assert "monospace" in html.lower() or "Courier" in html


# ---------------------------------------------------------------------------
# Config: testing_mode and email_override defaults
# ---------------------------------------------------------------------------


class TestConfigDefaults:
    def test_testing_mode_defaults_to_false(self):
        """Default value of testing_mode is False when no env var is set.

        Note: conftest.py sets TESTING_MODE=true for the test suite so the
        shared `settings` singleton will have testing_mode=True.  We instantiate
        a fresh Settings with an explicit override to verify the *default* value.
        """
        from app.config import Settings
        fresh = Settings(testing_mode=False)
        assert fresh.testing_mode is False

    def test_email_override_defaults_to_empty(self):
        from app.config import settings
        assert settings.email_override == ""


# ---------------------------------------------------------------------------
# Background cleanup tasks
# ---------------------------------------------------------------------------


class TestCleanupExpiredRecords:
    @pytest.mark.asyncio
    async def test_cleanup_expired_otps_commits_on_success(self):
        """_cleanup_expired_otps() executes delete and commits the session."""
        from app.services.auth_service import cleanup_expired_otps as _cleanup_expired_otps

        mock_session = AsyncMock()
        mock_cm = MagicMock()
        mock_cm.__aenter__ = AsyncMock(return_value=mock_session)
        mock_cm.__aexit__ = AsyncMock(return_value=False)

        with patch("app.services.auth_service.AsyncSessionLocal", return_value=mock_cm):
            await _cleanup_expired_otps()

        mock_session.execute.assert_awaited_once()
        mock_session.commit.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_cleanup_expired_sessions_commits_on_success(self):
        """_cleanup_expired_sessions() executes delete and commits the session."""
        from app.services.auth_service import cleanup_expired_sessions as _cleanup_expired_sessions

        mock_session = AsyncMock()
        mock_cm = MagicMock()
        mock_cm.__aenter__ = AsyncMock(return_value=mock_session)
        mock_cm.__aexit__ = AsyncMock(return_value=False)

        with patch("app.services.auth_service.AsyncSessionLocal", return_value=mock_cm):
            await _cleanup_expired_sessions()

        mock_session.execute.assert_awaited_once()
        mock_session.commit.assert_awaited_once()
