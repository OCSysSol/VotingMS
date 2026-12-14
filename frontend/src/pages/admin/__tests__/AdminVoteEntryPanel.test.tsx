import { describe, it, expect, vi } from "vitest";
import { render, screen, waitFor, fireEvent, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { http, HttpResponse } from "msw";
import { server } from "../../../../tests/msw/server";
import AdminVoteEntryPanel from "../AdminVoteEntryPanel";
import {
  ADMIN_MEETING_DETAIL,
  ADMIN_LOT_OWNERS,
  ADMIN_MEETING_DETAIL_MC_VOTE_ENTRY,
  ADMIN_MEETING_DETAIL_WITH_ADMIN_VOTES,
  ADMIN_MEETING_DETAIL_MC_WITH_ADMIN_VOTES,
} from "../../../../tests/msw/handlers";
import type { GeneralMeetingDetail } from "../../../api/admin";

function renderPanel(
  props: Partial<{ meeting: GeneralMeetingDetail; onClose: () => void; onSuccess: () => void }> = {}
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const onClose = props.onClose ?? vi.fn();
  const onSuccess = props.onSuccess ?? vi.fn();
  const meeting = props.meeting ?? ADMIN_MEETING_DETAIL;
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <AdminVoteEntryPanel meeting={meeting} onClose={onClose} onSuccess={onSuccess} />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

describe("AdminVoteEntryPanel", () => {
  // Step 1: Lot selection

  it("renders step 1 lot selection dialog", async () => {
    renderPanel();
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Enter Floor Votes/i })).toBeInTheDocument();
    });
    expect(screen.getByText("Proceed to vote entry (0 lots)")).toBeInTheDocument();
  });

  it("shows loading state while fetching lots", () => {
    server.use(
      http.get("http://localhost/api/admin/buildings/:buildingId/lot-owners", () => {
        return HttpResponse.json([], { status: 200 });
      })
    );
    renderPanel();
    // Immediately shows the dialog
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("fetches lot owners with limit=1000 to load all lots regardless of building size", async () => {
    let capturedUrl: string | null = null;
    server.use(
      http.get("http://localhost/api/admin/buildings/:buildingId/lot-owners", ({ request }) => {
        capturedUrl = request.url;
        return HttpResponse.json(ADMIN_LOT_OWNERS);
      })
    );
    renderPanel();
    await waitFor(() => {
      expect(capturedUrl).not.toBeNull();
    });
    const url = new URL(capturedUrl!);
    expect(url.searchParams.get("limit")).toBe("1000");
  });

  it("renders lot checkboxes for pending lots", async () => {
    renderPanel();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    expect(screen.getByLabelText("Select lot 2B")).toBeInTheDocument();
  });

  it("proceed button is disabled when no lots are checked", async () => {
    renderPanel();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    const proceedBtn = screen.getByText(/Proceed to vote entry/);
    expect(proceedBtn).toBeDisabled();
  });

  it("unchecking a lot decrements the proceed count", async () => {
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    expect(screen.getByText("Proceed to vote entry (1 lot)")).toBeInTheDocument();
    // Uncheck it
    await user.click(screen.getByLabelText("Select lot 1A"));
    expect(screen.getByText("Proceed to vote entry (0 lots)")).toBeInTheDocument();
  });

  it("proceed button is enabled after checking a lot", async () => {
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    expect(screen.getByText("Proceed to vote entry (1 lot)")).toBeEnabled();
  });

  it("cancel button calls onClose", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderPanel({ onClose });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalled();
  });

  it("close button (×) calls onClose", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderPanel({ onClose });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalled();
  });

  it("pressing Escape calls onClose in step 1", async () => {
    const onClose = vi.fn();
    renderPanel({ onClose });
    await waitFor(() => {
      expect(screen.getByRole("dialog")).toBeInTheDocument();
    });
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });

  it("shows all lots as selectable in step 1", async () => {
    // The ADMIN_MEETING_DETAIL has voter list entries without lot_number, so no lots are app-submitted.
    // All ADMIN_LOT_OWNERS should appear as enabled checkboxes.
    renderPanel();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    expect(screen.getByLabelText("Select lot 2B")).toBeInTheDocument();
    // Neither should be disabled
    expect(screen.getByLabelText("Select lot 1A")).not.toBeDisabled();
    expect(screen.getByLabelText("Select lot 2B")).not.toBeDisabled();
  });

  it("allows selecting app-submitted lots and preserves their prior motion while enabling unvoted motions", async () => {
    const user = userEvent.setup();
    // Lot 1A has voted on Motion 1; Motion 2 remains available for admin entry.
    const meetingWithSubmittedLot: GeneralMeetingDetail = {
      ...ADMIN_MEETING_DETAIL,
      motions: [
        {
          ...ADMIN_MEETING_DETAIL.motions[0],
          voter_lists: {
            ...ADMIN_MEETING_DETAIL.motions[0].voter_lists,
            yes: [
              { voter_email: "owner1@example.com", lot_number: "1A", entitlement: 100, submitted_by_admin: false },
            ],
          },
        },
        {
          ...ADMIN_MEETING_DETAIL.motions[0],
          id: "m2",
          title: "Motion 2",
          display_order: 2,
          voter_lists: {
            ...ADMIN_MEETING_DETAIL.motions[0].voter_lists,
            yes: [],
            no: [],
            abstained: [],
            absent: [],
            not_eligible: [],
          },
        },
      ],
    };
    renderPanel({ meeting: meetingWithSubmittedLot });
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    expect(screen.getByLabelText("Select lot 1A")).not.toBeDisabled();
    expect(screen.getByText("User votes recorded")).toBeInTheDocument();
    expect(screen.getByLabelText("Select lot 2B")).not.toBeDisabled();
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Submit votes/ })).toBeInTheDocument();
    });
    const priorUserChoice = screen.getByRole("button", { name: "yes for lot 1A motion Motion 1" });
    expect(priorUserChoice).toBeDisabled();
    expect(priorUserChoice).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("User voted")).toBeInTheDocument();
    expect(screen.getByText("User voted").closest("td")).toHaveClass(
      "admin-vote-entry__prior-cell--user"
    );
    expect(screen.getByRole("button", { name: "yes for lot 1A motion Motion 2" })).not.toBeDisabled();
    await user.click(screen.getByRole("button", { name: "yes for lot 1A motion Motion 2" }));
    expect(screen.getByRole("button", { name: "yes for lot 1A motion Motion 2" })).toHaveAttribute("aria-pressed", "true");
  });

  it("hydrates and distinguishes mixed user/admin prior choices per motion in one lot", async () => {
    const user = userEvent.setup();
    const baseMotion = ADMIN_MEETING_DETAIL.motions[0];
    const emptyLists = {
      yes: [],
      no: [],
      abstained: [],
      absent: [],
      not_eligible: [],
      options: {},
    };
    const mixedMeeting: GeneralMeetingDetail = {
      ...ADMIN_MEETING_DETAIL,
      motions: [
        {
          ...baseMotion,
          id: "mixed-m1",
          title: "User Motion 1",
          display_order: 1,
          voter_lists: {
            ...emptyLists,
            yes: [{ voter_email: "owner@example.com", lot_number: "1A", entitlement: 100, submitted_by_admin: false }],
          },
        },
        {
          ...baseMotion,
          id: "mixed-m2",
          title: "User Motion 2",
          display_order: 2,
          voter_lists: {
            ...emptyLists,
            no: [{ voter_email: "owner@example.com", lot_number: "1A", entitlement: 100, submitted_by_admin: false }],
          },
        },
        {
          ...baseMotion,
          id: "mixed-m3",
          title: "Admin Motion 3",
          display_order: 3,
          voter_lists: {
            ...emptyLists,
            yes: [{ voter_email: "admin", lot_number: "1A", entitlement: 100, submitted_by_admin: true }],
          },
        },
        {
          ...baseMotion,
          id: "mixed-m4",
          title: "Admin Motion 4",
          display_order: 4,
          voter_lists: {
            ...emptyLists,
            no: [{ voter_email: "admin", lot_number: "1A", entitlement: 100, submitted_by_admin: true }],
          },
        },
        {
          ...baseMotion,
          id: "mixed-m5",
          title: "Admin Motion 5",
          display_order: 5,
          voter_lists: {
            ...emptyLists,
            abstained: [{ voter_email: "admin", lot_number: "1A", entitlement: 100, submitted_by_admin: true }],
          },
        },
      ],
    };

    renderPanel({ meeting: mixedMeeting });
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    expect(screen.getByText("Mixed user/floor votes")).toBeInTheDocument();
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));

    await waitFor(() => {
      expect(screen.getAllByText("User voted")).toHaveLength(2);
      expect(screen.getAllByText("Floor vote recorded")).toHaveLength(3);
    });
    expect(screen.getByRole("button", { name: "yes for lot 1A motion User Motion 1" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "no for lot 1A motion User Motion 2" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "yes for lot 1A motion Admin Motion 3" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "no for lot 1A motion Admin Motion 4" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "abstained for lot 1A motion Admin Motion 5" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getAllByText("User voted")[0].closest("td")).toHaveClass("admin-vote-entry__prior-cell--user");
    expect(screen.getAllByText("Floor vote recorded")[0].closest("td")).toHaveClass("admin-vote-entry__prior-cell--admin");
  });

  // Step 2: Vote entry grid

  it("advances to step 2 when Proceed is clicked", async () => {
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Enter Floor Votes/i })).toBeInTheDocument();
    });
    expect(screen.getByText(/Submit votes/)).toBeInTheDocument();
  });

  it("shows motion rows in step 2 grid", async () => {
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      // Motion 1 title should appear in the grid
      expect(screen.getByText(/Motion 1/)).toBeInTheDocument();
    });
  });

  it("shows For/Against/Abstain buttons for binary motions in grid", async () => {
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      // Multiple For/Against/Abstain buttons per motion — at least one should exist
      expect(screen.getAllByRole("button", { name: /for lot/i }).length).toBeGreaterThan(0);
    });
  });

  it("can select a vote for a lot in the grid", async () => {
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getAllByRole("button", { name: /for lot/i }).length).toBeGreaterThan(0);
    });
    const forBtn = screen.getAllByRole("button", { name: /for lot/i })[0];
    await user.click(forBtn);
    expect(forBtn).toHaveAttribute("aria-pressed", "true");
  });

  it("can select Abstain vote for a binary motion", async () => {
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      // aria-label is "abstained for lot {lot} motion {motion}"
      expect(screen.getAllByRole("button", { name: /abstained for lot/i }).length).toBeGreaterThan(0);
    });
    const abstainBtn = screen.getAllByRole("button", { name: /abstained for lot/i })[0];
    await user.click(abstainBtn);
    expect(abstainBtn).toHaveAttribute("aria-pressed", "true");
  });

  it("can select Against/no vote for a binary motion", async () => {
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      // aria-label is "no for lot {lot} motion {motion}"
      expect(screen.getAllByRole("button", { name: /no for lot/i }).length).toBeGreaterThan(0);
    });
    const againstBtn = screen.getAllByRole("button", { name: /no for lot/i })[0];
    await user.click(againstBtn);
    expect(againstBtn).toHaveAttribute("aria-pressed", "true");
  });

  it("back button in step 2 returns to step 1", async () => {
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Enter Floor Votes/i })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "← Back" }));
    await waitFor(() => {
      expect(screen.getByText(/Proceed to vote entry/)).toBeInTheDocument();
    });
  });

  it("submit votes button opens confirmation dialog", async () => {
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Submit votes/ })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Submit floor votes/i })).toBeInTheDocument();
    });
    expect(screen.getByText(/Submitting votes for 1 lot/)).toBeInTheDocument();
  });

  it("cancel on confirm dialog dismisses it without submitting", async () => {
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Submit votes/ })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Submit floor votes/i })).toBeInTheDocument();
    });
    const cancelBtn = screen.getAllByRole("button", { name: "Cancel" })[0];
    await user.click(cancelBtn);
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /Submit floor votes/i })).not.toBeInTheDocument();
    });
    // Still on step 2
    expect(screen.getByRole("button", { name: /Submit votes/ })).toBeInTheDocument();
  });

  it("confirms submission calls onSuccess", async () => {
    const user = userEvent.setup();
    const onSuccess = vi.fn();
    renderPanel({ onSuccess });
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Submit votes/ })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Submit floor votes/i })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => {
      expect(onSuccess).toHaveBeenCalled();
    });
  });

  it("shows 409-specific 'already submitted' error message on 409 response (Fix 8)", async () => {
    server.use(
      http.post(
        "http://localhost/api/admin/general-meetings/:meetingId/enter-votes",
        () => HttpResponse.json({ detail: "Already submitted" }, { status: 409 })
      )
    );
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Submit votes/ })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Submit floor votes/i })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(/already.*submitted/i);
    });
  });

  it("shows generic error message on non-409 submission failure (Fix 8 else branch)", async () => {
    server.use(
      http.post(
        "http://localhost/api/admin/general-meetings/:meetingId/enter-votes",
        () => HttpResponse.json({ detail: "Internal server error" }, { status: 500 })
      )
    );
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Submit votes/ })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Submit floor votes/i })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => {
      // Non-409 error: shows the raw error message
      expect(screen.getByRole("alert")).toBeInTheDocument();
    });
  });

  it("shows error message when submission fails", async () => {
    server.use(
      http.post(
        "http://localhost/api/admin/general-meetings/:meetingId/enter-votes",
        () => HttpResponse.json({ detail: "Meeting is not open" }, { status: 409 })
      )
    );
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Submit votes/ })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Submit floor votes/i })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
    });
  });

  it("backdrop click in step 1 calls onClose", async () => {
    const onClose = vi.fn();
    renderPanel({ onClose });
    await waitFor(() => {
      expect(screen.getByRole("dialog")).toBeInTheDocument();
    });
    // Click the overlay (dialog itself, not its children)
    const overlay = screen.getByRole("dialog");
    fireEvent.click(overlay);
    expect(onClose).toHaveBeenCalled();
  });

  it("shows in-arrear badge for in-arrear lots", async () => {
    // Add an in-arrear lot to the fixture
    server.use(
      http.get("http://localhost/api/admin/buildings/:buildingId/lot-owners", () => {
        return HttpResponse.json([
          ...ADMIN_LOT_OWNERS,
          {
            id: "lo-arrear",
            building_id: "b1",
            lot_number: "3C",
            emails: ["arrear@example.com"],
            unit_entitlement: 50,
            financial_position: "in_arrear",
            proxy_email: null,
          },
        ]);
      })
    );
    renderPanel();
    await waitFor(() => {
      expect(screen.getByText("In arrear")).toBeInTheDocument();
    });
  });

  it("Escape closes step 2 without submitting", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderPanel({ onClose });
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Enter Floor Votes/i })).toBeInTheDocument();
    });
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });

  // --- RR4-18: scope="col" on table headers ---
  it("RR4-18: vote grid table headers have scope='col'", async () => {
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Enter Floor Votes/i })).toBeInTheDocument();
    });
    const headers = document.querySelectorAll("th");
    headers.forEach((th) => {
      expect(th).toHaveAttribute("scope", "col");
    });
  });

  // --- RR4-15: ConfirmDialog focus trap ---
  it("RR4-15: ConfirmDialog focuses Cancel button on open", async () => {
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Submit votes/ })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Submit floor votes/i })).toBeInTheDocument();
    });
    // Cancel button should have focus
    const cancelBtn = screen.getAllByRole("button", { name: "Cancel" })[0];
    expect(document.activeElement).toBe(cancelBtn);
  });

  it("RR4-15: Escape closes ConfirmDialog", async () => {
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Submit votes/ })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Submit floor votes/i })).toBeInTheDocument();
    });
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /Submit floor votes/i })).not.toBeInTheDocument();
    });
  });

  it("RR4-15: Tab from last button in ConfirmDialog wraps to first", async () => {
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Submit votes/ })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Submit floor votes/i })).toBeInTheDocument();
    });
    // Focus the Confirm button (last in dialog)
    const confirmBtn = screen.getByRole("button", { name: "Confirm" });
    const cancelBtns = screen.getAllByRole("button", { name: "Cancel" });
    const cancelBtn = cancelBtns[cancelBtns.length - 1]; // last Cancel is in ConfirmDialog
    act(() => { confirmBtn.focus(); });
    expect(document.activeElement).toBe(confirmBtn);
    // Tab from last should wrap to Cancel (first)
    fireEvent.keyDown(document, { key: "Tab", shiftKey: false });
    expect(document.activeElement).toBe(cancelBtn);
  });

  it("RR4-15: Shift+Tab from first button in ConfirmDialog wraps to last", async () => {
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Submit votes/ })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Submit floor votes/i })).toBeInTheDocument();
    });
    // Focus the Cancel button (first in dialog)
    const cancelBtns = screen.getAllByRole("button", { name: "Cancel" });
    const cancelBtn = cancelBtns[cancelBtns.length - 1];
    const confirmBtn = screen.getByRole("button", { name: "Confirm" });
    act(() => { cancelBtn.focus(); });
    expect(document.activeElement).toBe(cancelBtn);
    // Shift+Tab from first should wrap to Confirm (last)
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(confirmBtn);
  });

  it("shows 'all answered' indicator when all motions are voted on", async () => {
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getAllByRole("button", { name: /for lot/i }).length).toBeGreaterThan(0);
    });
    // Click For on the motion
    await user.click(screen.getAllByRole("button", { name: /for lot/i })[0]);
    await waitFor(() => {
      expect(screen.getByText("All answered")).toBeInTheDocument();
    });
  });

  // Fix 7: isLotAnswered includes multi-choice motions
  it("Fix 7: does NOT show 'All answered' when only binary motions are answered (multi-choice left untouched)", async () => {
    const user = userEvent.setup();
    renderPanel({ meeting: ADMIN_MEETING_DETAIL_MC_VOTE_ENTRY });
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByText(/Board Election Entry/)).toBeInTheDocument();
    });
    // ADMIN_MEETING_DETAIL_MC_VOTE_ENTRY only has a multi-choice motion (no binary)
    // Not touching any option should not show "All answered"
    expect(screen.queryByText("All answered")).not.toBeInTheDocument();
  });

  it("Fix 7: shows 'All answered' only after at least one option choice is set on multi-choice motion", async () => {
    const user = userEvent.setup();
    renderPanel({ meeting: ADMIN_MEETING_DETAIL_MC_VOTE_ENTRY });
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "For option Alice lot 1A" })).toBeInTheDocument();
    });
    // Before interaction — no "All answered"
    expect(screen.queryByText("All answered")).not.toBeInTheDocument();
    // Click one option choice
    await user.click(screen.getByRole("button", { name: "For option Alice lot 1A" }));
    await waitFor(() => {
      expect(screen.getByText("All answered")).toBeInTheDocument();
    });
  });
});

// ---------------------------------------------------------------------------
// US-AVE2-01: For/Against/Abstain per multi-choice option
// ---------------------------------------------------------------------------

describe("AdminVoteEntryPanel — multi-choice For/Against/Abstain (US-AVE2-01)", () => {
  async function goToStepTwo() {
    const user = userEvent.setup();
    renderPanel({ meeting: ADMIN_MEETING_DETAIL_MC_VOTE_ENTRY });
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      // Motion title is rendered as "1. Board Election Entry" in the grid
      expect(screen.getByText(/Board Election Entry/)).toBeInTheDocument();
    });
    return user;
  }

  it("renders For/Against/Abstain buttons for each multi-choice option", async () => {
    await goToStepTwo();
    // 3 options × 3 buttons each = 9 option buttons
    // aria-label format: "For option {text} lot {lot_number}"
    const forBtns = screen.getAllByRole("button", { name: /^For option .+ lot /i });
    const againstBtns = screen.getAllByRole("button", { name: /^Against option .+ lot /i });
    const abstainBtns = screen.getAllByRole("button", { name: /^Abstain option .+ lot /i });
    expect(forBtns.length).toBe(3);
    expect(againstBtns.length).toBe(3);
    expect(abstainBtns.length).toBe(3);
  });

  it("clicking For marks it as pressed (aria-pressed=true)", async () => {
    const user = await goToStepTwo();
    const forAlice = screen.getByRole("button", { name: "For option Alice lot 1A" });
    expect(forAlice).toHaveAttribute("aria-pressed", "false");
    await user.click(forAlice);
    expect(forAlice).toHaveAttribute("aria-pressed", "true");
  });

  it("clicking the same button again deselects it (toggles off)", async () => {
    const user = await goToStepTwo();
    const forAlice = screen.getByRole("button", { name: "For option Alice lot 1A" });
    await user.click(forAlice);
    expect(forAlice).toHaveAttribute("aria-pressed", "true");
    await user.click(forAlice);
    expect(forAlice).toHaveAttribute("aria-pressed", "false");
  });

  it("clicking Against does not affect For state", async () => {
    const user = await goToStepTwo();
    const againstAlice = screen.getByRole("button", { name: "Against option Alice lot 1A" });
    await user.click(againstAlice);
    const forAlice = screen.getByRole("button", { name: "For option Alice lot 1A" });
    expect(forAlice).toHaveAttribute("aria-pressed", "false");
    expect(againstAlice).toHaveAttribute("aria-pressed", "true");
  });

  it("For button is disabled for unselected options when option_limit is reached (Fix 1)", async () => {
    const user = await goToStepTwo();
    // option_limit = 2; vote For on Alice and Bob
    await user.click(screen.getByRole("button", { name: "For option Alice lot 1A" }));
    await user.click(screen.getByRole("button", { name: "For option Bob lot 1A" }));
    // Carol's For button is now disabled — limit reached (Fix 1)
    const forCarol = screen.getByRole("button", { name: "For option Carol lot 1A (limit reached)" });
    expect(forCarol).toBeDisabled();
  });

  it("already-selected For buttons remain enabled after limit reached (deselect toggle)", async () => {
    const user = await goToStepTwo();
    await user.click(screen.getByRole("button", { name: "For option Alice lot 1A" }));
    await user.click(screen.getByRole("button", { name: "For option Bob lot 1A" }));
    // Alice and Bob are already For — their For buttons must remain enabled for toggling off
    expect(screen.getByRole("button", { name: "For option Alice lot 1A" })).not.toBeDisabled();
    expect(screen.getByRole("button", { name: "For option Bob lot 1A" })).not.toBeDisabled();
  });

  it("Against button is always enabled regardless of For count", async () => {
    const user = await goToStepTwo();
    await user.click(screen.getByRole("button", { name: "For option Alice lot 1A" }));
    await user.click(screen.getByRole("button", { name: "For option Bob lot 1A" }));
    // Carol's Against button should remain enabled
    const againstCarol = screen.getByRole("button", { name: "Against option Carol lot 1A" });
    expect(againstCarol).not.toBeDisabled();
  });

  it("shows 'X of Y voted For' counter", async () => {
    const user = await goToStepTwo();
    expect(screen.getByText("0 of 2 voted For")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "For option Alice lot 1A" }));
    expect(screen.getByText("1 of 2 voted For")).toBeInTheDocument();
  });

  it("For button count stays within option_limit after limit is reached (Fix 1)", async () => {
    const user = await goToStepTwo();
    await user.click(screen.getByRole("button", { name: "For option Alice lot 1A" }));
    await user.click(screen.getByRole("button", { name: "For option Bob lot 1A" }));
    // Limit reached — Alice and Bob For buttons remain enabled; Carol's is disabled
    expect(screen.getByRole("button", { name: "For option Alice lot 1A" })).not.toBeDisabled();
    expect(screen.getByRole("button", { name: "For option Bob lot 1A" })).not.toBeDisabled();
    // Carol's button gets (limit reached) label suffix when disabled
    expect(screen.getByRole("button", { name: "For option Carol lot 1A (limit reached)" })).toBeDisabled();
  });

  it("submission sends option_choices array (not option_ids)", async () => {
    let capturedBody: unknown;
    server.use(
      http.post(
        "http://localhost/api/admin/general-meetings/:meetingId/enter-votes",
        async ({ request }) => {
          capturedBody = await request.json();
          return HttpResponse.json({ submitted_count: 1, skipped_count: 0 });
        }
      )
    );
    const user = await goToStepTwo();
    await user.click(screen.getByRole("button", { name: "For option Alice lot 1A" }));
    await user.click(screen.getByRole("button", { name: "Against option Bob lot 1A" }));
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Submit floor votes/i })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => {
      expect(capturedBody).toBeDefined();
    });
    const body = capturedBody as { entries: Array<{ multi_choice_votes: Array<{ option_choices: Array<{ option_id: string; choice: string }> }> }> };
    const optChoices = body.entries[0].multi_choice_votes[0].option_choices;
    const aliceChoice = optChoices.find((oc) => oc.option_id === "mc-entry-opt-a");
    const bobChoice = optChoices.find((oc) => oc.option_id === "mc-entry-opt-b");
    expect(aliceChoice?.choice).toBe("for");
    expect(bobChoice?.choice).toBe("against");
    // Carol not in the array (blank = not sent)
    const carolChoice = optChoices.find((oc) => oc.option_id === "mc-entry-opt-c");
    expect(carolChoice).toBeUndefined();
  });

  it("clicking Abstain marks it as pressed", async () => {
    const user = await goToStepTwo();
    const abstainAlice = screen.getByRole("button", { name: "Abstain option Alice lot 1A" });
    expect(abstainAlice).toHaveAttribute("aria-pressed", "false");
    await user.click(abstainAlice);
    expect(abstainAlice).toHaveAttribute("aria-pressed", "true");
  });

  it("in-arrear lot shows Not eligible for multi-choice motion", async () => {
    server.use(
      http.get("http://localhost/api/admin/buildings/:buildingId/lot-owners", () => {
        return HttpResponse.json([
          {
            id: "lo-arrear2",
            building_id: "b1",
            lot_number: "4D",
            emails: ["arrear2@example.com"],
            unit_entitlement: 50,
            financial_position: "in_arrear",
            proxy_email: null,
          },
        ]);
      })
    );
    const user = userEvent.setup();
    renderPanel({ meeting: ADMIN_MEETING_DETAIL_MC_VOTE_ENTRY });
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 4D")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 4D"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByText("Not eligible")).toBeInTheDocument();
    });
  });

  it("in-arrear lot can vote on special multi-choice motion and submits multi_choice_votes", async () => {
    let capturedBody: unknown;
    server.use(
      http.get("http://localhost/api/admin/buildings/:buildingId/lot-owners", () => {
        return HttpResponse.json([
          {
            id: "lo-arrear-special-mc",
            building_id: "b1",
            lot_number: "4D",
            emails: ["arrear2@example.com"],
            unit_entitlement: 50,
            financial_position: "in_arrear",
            proxy_email: null,
          },
        ]);
      }),
      http.post(
        "http://localhost/api/admin/general-meetings/:meetingId/enter-votes",
        async ({ request }) => {
          capturedBody = await request.json();
          return HttpResponse.json({ submitted_count: 1, skipped_count: 0 });
        }
      )
    );
    const specialMcMeeting: GeneralMeetingDetail = {
      ...ADMIN_MEETING_DETAIL_MC_VOTE_ENTRY,
      motions: [
        {
          ...ADMIN_MEETING_DETAIL_MC_VOTE_ENTRY.motions[0],
          id: "mc-special-m1",
          title: "Special Multi-Choice Motion",
          motion_number: "1",
          display_order: 1,
          motion_type: "special",
          is_multi_choice: true,
        },
      ],
    };
    const onSuccess = vi.fn();
    const user = userEvent.setup();
    renderPanel({ meeting: specialMcMeeting, onSuccess });
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 4D")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 4D"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "For option Alice lot 4D" })).toBeInTheDocument();
    });

    expect(screen.getByText("In arrear")).toBeInTheDocument();
    expect(screen.queryByText("Not eligible")).not.toBeInTheDocument();
    expect(screen.queryByText("—")).not.toBeInTheDocument();

    const forAliceBtn = screen.getByRole("button", { name: "For option Alice lot 4D" });
    const againstAliceBtn = screen.getByRole("button", { name: "Against option Alice lot 4D" });
    const abstainAliceBtn = screen.getByRole("button", { name: "Abstain option Alice lot 4D" });
    expect(forAliceBtn).not.toBeDisabled();
    expect(againstAliceBtn).not.toBeDisabled();
    expect(abstainAliceBtn).not.toBeDisabled();

    await user.click(forAliceBtn);
    expect(forAliceBtn).toHaveAttribute("aria-pressed", "true");

    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    const dialog = await screen.findByRole("dialog", { name: "Submit floor votes?" });
    expect(dialog).toHaveTextContent("1. Special Multi-Choice Motion");
    expect(dialog).toHaveTextContent("Alice: For");
    expect(dialog).not.toHaveTextContent("Not eligible");

    await user.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => {
      expect(capturedBody).toBeDefined();
    });
    const body = capturedBody as {
      entries: Array<{
        lot_owner_id: string;
        votes: unknown[];
        multi_choice_votes: Array<{
          motion_id: string;
          option_choices: Array<{ option_id: string; choice: string }>;
        }>;
      }>;
    };
    expect(body.entries).toHaveLength(1);
    expect(body.entries[0].lot_owner_id).toBe("lo-arrear-special-mc");
    expect(body.entries[0].votes).toHaveLength(0);
    expect(body.entries[0].multi_choice_votes).toEqual([
      {
        motion_id: "mc-special-m1",
        option_choices: [{ option_id: "mc-entry-opt-a", choice: "for" }],
      },
    ]);
    await waitFor(() => {
      expect(onSuccess).toHaveBeenCalled();
    });
  });

  it("blank options are not included in option_choices submission", async () => {
    let capturedBody: unknown;
    server.use(
      http.post(
        "http://localhost/api/admin/general-meetings/:meetingId/enter-votes",
        async ({ request }) => {
          capturedBody = await request.json();
          return HttpResponse.json({ submitted_count: 1, skipped_count: 0 });
        }
      )
    );
    const user = await goToStepTwo();
    // Only vote on Alice; Bob and Carol left blank
    await user.click(screen.getByRole("button", { name: "For option Alice lot 1A" }));
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Submit floor votes/i })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => {
      expect(capturedBody).toBeDefined();
    });
    const body = capturedBody as { entries: Array<{ multi_choice_votes: Array<{ option_choices: Array<unknown> }> }> };
    const optChoices = body.entries[0].multi_choice_votes[0].option_choices;
    // Only 1 entry (Alice); Bob and Carol omitted
    expect(optChoices.length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// RR4-11: React.memo on LotBinaryVoteCell prevents full re-render on vote click
// ---------------------------------------------------------------------------
describe("AdminVoteEntryPanel — RR4-11 memoized LotBinaryVoteCell", () => {
  it("clicking one lot's vote button does not affect the other lot's vote state", async () => {
    // Verify the component structure: clicking one lot's vote does not error
    // and updates only that lot (behavioural test since render-count tracking
    // requires React DevTools integration — we verify the correct aria-pressed state
    // changes only on the clicked lot)
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    // Select both lots so multiple lot columns appear
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByLabelText("Select lot 2B"));
    await user.click(screen.getByText("Proceed to vote entry (2 lots)"));
    await waitFor(() => {
      expect(screen.getAllByRole("button", { name: /for lot/i }).length).toBeGreaterThan(0);
    });

    // Get all "For" buttons for lot 1A and lot 2B (one per motion)
    const forLot1Buttons = screen.getAllByRole("button", { name: /for lot 1A/i });
    const forLot2Buttons = screen.getAllByRole("button", { name: /for lot 2B/i });

    // Use the first button for each lot (first motion)
    const forLot1Btn = forLot1Buttons[0];
    const forLot2Btn = forLot2Buttons[0];

    // Initially both are not pressed
    expect(forLot1Btn).toHaveAttribute("aria-pressed", "false");
    expect(forLot2Btn).toHaveAttribute("aria-pressed", "false");

    // Click lot 1A's button — only lot 1A should change
    await user.click(forLot1Btn);
    expect(forLot1Btn).toHaveAttribute("aria-pressed", "true");
    // Lot 2B must remain unaffected
    expect(forLot2Btn).toHaveAttribute("aria-pressed", "false");
  });
});

// ---------------------------------------------------------------------------
// Fix 5: Admin re-vote UX — AVE-RV-01 through AVE-RV-15
// ---------------------------------------------------------------------------

describe("AdminVoteEntryPanel — Fix 5 admin re-vote UX", () => {
  // Helper: renders with the admin-votes fixture and advances to step 1
  function renderWithAdminVotes(
    props: Partial<{ onClose: () => void; onSuccess: () => void }> = {}
  ) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    const onClose = props.onClose ?? vi.fn();
    const onSuccess = props.onSuccess ?? vi.fn();
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AdminVoteEntryPanel
            meeting={ADMIN_MEETING_DETAIL_WITH_ADMIN_VOTES}
            onClose={onClose}
            onSuccess={onSuccess}
          />
        </MemoryRouter>
      </QueryClientProvider>
    );
    return { onClose, onSuccess };
  }

  // --- AVE-RV-01: Step 1 shows amber badge for admin-submitted lot ---
  it("AVE-RV-01: Step 1 renders 'Floor votes recorded' badge for admin-submitted lot", async () => {
    renderWithAdminVotes();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    // Lot 1A has submitted_by_admin=true — badge must appear
    const badges = screen.getAllByText("Floor votes recorded");
    expect(badges.length).toBeGreaterThan(0);
  });

  // --- AVE-RV-02: No badge for non-admin-submitted lot ---
  it("AVE-RV-02: Step 1 does not show badge for non-admin-submitted lot (lot 2B absent from voter_lists)", async () => {
    // In ADMIN_MEETING_DETAIL_WITH_ADMIN_VOTES, lot 2B is in 'absent' (not admin-submitted)
    // The absent list entry has submitted_by_admin: false, so no badge for 2B
    renderWithAdminVotes();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 2B")).toBeInTheDocument();
    });
    // Only lot 1A should have the badge — lot 2B must not
    const lot1ARow = screen.getByLabelText("Select lot 1A").closest("li");
    const lot2BRow = screen.getByLabelText("Select lot 2B").closest("li");
    expect(lot1ARow).toHaveTextContent("Floor votes recorded");
    expect(lot2BRow).not.toHaveTextContent("Floor votes recorded");
  });

  // --- AVE-RV-03: Step 2 pre-fills prior vote for admin-submitted lot ---
  it("AVE-RV-03: Advancing to step 2 pre-fills prior 'yes' vote for admin-submitted lot 1A", async () => {
    const user = userEvent.setup();
    renderWithAdminVotes();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      // The 'yes' button for lot 1A should be pre-filled (aria-pressed=true)
      expect(screen.getByRole("button", { name: /yes for lot 1A/i })).toHaveAttribute("aria-pressed", "true");
    });
    // The 'no' button for lot 1A should not be pressed
    expect(screen.getByRole("button", { name: /no for lot 1A/i })).toHaveAttribute("aria-pressed", "false");
  });

  // --- AVE-RV-04: Step 2 shows an admin-source summary in the column header ---
  it("AVE-RV-04: Step 2 shows 'Floor votes recorded' in the column header", async () => {
    const user = userEvent.setup();
    renderWithAdminVotes();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByText("Floor votes recorded")).toBeInTheDocument();
    });
  });

  // --- AVE-RV-05: Step 2 shows per-motion source in vote cell ---
  it("AVE-RV-05: Step 2 shows 'Floor vote recorded' above the prefilled vote buttons", async () => {
    const user = userEvent.setup();
    renderWithAdminVotes();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByText("Floor vote recorded")).toBeInTheDocument();
      expect(screen.getByText("Floor vote recorded").closest("td")).toHaveClass(
        "admin-vote-entry__prior-cell--admin"
      );
    });
  });

  // --- AVE-RV-06: Submit with admin-submitted lot shows AdminRevoteWarningDialog ---
  it("AVE-RV-06: Clicking 'Submit votes' with admin-submitted lot shows AdminRevoteWarningDialog", async () => {
    const user = userEvent.setup();
    renderWithAdminVotes();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Submit votes/ })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Some lots have already been entered/i })).toBeInTheDocument();
    });
  });

  // --- AVE-RV-07: AdminRevoteWarningDialog lists affected lot numbers ---
  it("AVE-RV-07: AdminRevoteWarningDialog lists the admin-submitted lot numbers", async () => {
    const user = userEvent.setup();
    renderWithAdminVotes();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Submit votes/ })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Some lots have already been entered/i })).toBeInTheDocument();
    });
    // The lot number must appear in the dialog list (as a <li> element)
    const listItems = screen.getAllByRole("listitem");
    expect(listItems.some((li) => li.textContent === "Lot 1A")).toBe(true);
  });

  // --- AVE-RV-08: 'Go back' dismisses AdminRevoteWarningDialog without proceeding ---
  it("AVE-RV-08: Clicking 'Go back' dismisses AdminRevoteWarningDialog without proceeding to ConfirmDialog", async () => {
    const user = userEvent.setup();
    renderWithAdminVotes();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Submit votes/ })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Some lots have already been entered/i })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "Go back" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /Some lots have already been entered/i })).not.toBeInTheDocument();
    });
    // ConfirmDialog must NOT be shown
    expect(screen.queryByRole("dialog", { name: /Submit floor votes/i })).not.toBeInTheDocument();
    // Still on step 2
    expect(screen.getByRole("button", { name: /Submit votes/ })).toBeInTheDocument();
  });

  // --- AVE-RV-09: 'Continue anyway' advances to ConfirmDialog ---
  it("AVE-RV-09: Clicking 'Continue anyway' in AdminRevoteWarningDialog shows ConfirmDialog", async () => {
    const user = userEvent.setup();
    renderWithAdminVotes();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Submit votes/ })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Some lots have already been entered/i })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "Continue anyway" }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Submit floor votes/i })).toBeInTheDocument();
    });
  });

  // --- AVE-RV-10: No revote warning when no admin-submitted lots selected ---
  it("AVE-RV-10: No AdminRevoteWarningDialog shown when no admin-submitted lots are selected", async () => {
    const user = userEvent.setup();
    // ADMIN_MEETING_DETAIL has no admin-submitted lots at all
    renderPanel();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Submit votes/ })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    // Goes directly to ConfirmDialog — no revote warning
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Submit floor votes/i })).toBeInTheDocument();
    });
    expect(screen.queryByRole("dialog", { name: /Some lots have already been entered/i })).not.toBeInTheDocument();
  });

  // --- AVE-RV-11: skipped_count > 0 shows banner, panel stays open ---
  it("AVE-RV-11: skipped_count > 0 in submit response shows amber banner and keeps panel open", async () => {
    server.use(
      http.post(
        "http://localhost/api/admin/general-meetings/:meetingId/enter-votes",
        () => HttpResponse.json({ submitted_count: 0, skipped_count: 1 })
      )
    );
    const user = userEvent.setup();
    const onSuccess = vi.fn();
    renderWithAdminVotes({ onSuccess });
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Submit votes/ })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    // Skip revote warning — click Continue anyway
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Some lots have already been entered/i })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "Continue anyway" }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Submit floor votes/i })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
    });
    expect(screen.getByRole("alert")).toHaveTextContent(/1 lot\(s\) were skipped/i);
    expect(screen.getByRole("button", { name: "Done" })).toBeInTheDocument();
    // onSuccess must NOT have been called yet (panel stays open)
    expect(onSuccess).not.toHaveBeenCalled();
  });

  // --- AVE-RV-12: skipped_count == 0 calls onSuccess immediately ---
  it("AVE-RV-12: skipped_count == 0 in submit response calls onSuccess immediately", async () => {
    server.use(
      http.post(
        "http://localhost/api/admin/general-meetings/:meetingId/enter-votes",
        () => HttpResponse.json({ submitted_count: 1, skipped_count: 0 })
      )
    );
    const user = userEvent.setup();
    const onSuccess = vi.fn();
    // Use ADMIN_MEETING_DETAIL (no admin-submitted lots) so there's no revote warning
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AdminVoteEntryPanel
            meeting={ADMIN_MEETING_DETAIL}
            onClose={vi.fn()}
            onSuccess={onSuccess}
          />
        </MemoryRouter>
      </QueryClientProvider>
    );
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Submit votes/ })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Submit floor votes/i })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => {
      expect(onSuccess).toHaveBeenCalled();
    });
    // No skipped banner shown
    expect(screen.queryByText(/were skipped/i)).not.toBeInTheDocument();
  });

  // --- AVE-RV-13: Escape closes AdminRevoteWarningDialog ---
  it("AVE-RV-13: Escape key closes AdminRevoteWarningDialog without calling onClose", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderWithAdminVotes({ onClose });
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Submit votes/ })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Some lots have already been entered/i })).toBeInTheDocument();
    });
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /Some lots have already been entered/i })).not.toBeInTheDocument();
    });
    // The outer panel must NOT close (onClose not called)
    expect(onClose).not.toHaveBeenCalled();
  });

  // --- AVE-RV-14: Multi-choice prior votes pre-fill option buttons in step 2 ---
  it("AVE-RV-14: Multi-choice prior votes pre-fill option buttons in step 2 for admin-submitted lot", async () => {
    const user = userEvent.setup();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AdminVoteEntryPanel
            meeting={ADMIN_MEETING_DETAIL_MC_WITH_ADMIN_VOTES}
            onClose={vi.fn()}
            onSuccess={vi.fn()}
          />
        </MemoryRouter>
      </QueryClientProvider>
    );
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "For option Alice lot 1A" })).toBeInTheDocument();
    });
    // Alice: was voted For by admin — should be pre-filled
    expect(screen.getByRole("button", { name: "For option Alice lot 1A" })).toHaveAttribute("aria-pressed", "true");
    // Bob: was voted Against by admin — should be pre-filled
    expect(screen.getByRole("button", { name: "Against option Bob lot 1A" })).toHaveAttribute("aria-pressed", "true");
    // Carol: no prior vote — not pressed
    expect(screen.getByRole("button", { name: "For option Carol lot 1A" })).toHaveAttribute("aria-pressed", "false");
  });

  // --- AVE-RV-15: Focus trap in AdminRevoteWarningDialog ---
  it("AVE-RV-15: Tab from last button in AdminRevoteWarningDialog wraps to first", async () => {
    const user = userEvent.setup();
    renderWithAdminVotes();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Submit votes/ })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Some lots have already been entered/i })).toBeInTheDocument();
    });
    const goBackBtn = screen.getByRole("button", { name: "Go back" });
    const continueBtn = screen.getByRole("button", { name: "Continue anyway" });
    // Tab from last button (Continue anyway) should wrap to first (Go back)
    act(() => { continueBtn.focus(); });
    expect(document.activeElement).toBe(continueBtn);
    fireEvent.keyDown(document, { key: "Tab", shiftKey: false });
    expect(document.activeElement).toBe(goBackBtn);
  });

  // Shift+Tab focus trap (reverse direction)
  it("AVE-RV-15b: Shift+Tab from first button in AdminRevoteWarningDialog wraps to last", async () => {
    const user = userEvent.setup();
    renderWithAdminVotes();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Submit votes/ })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Some lots have already been entered/i })).toBeInTheDocument();
    });
    const goBackBtn = screen.getByRole("button", { name: "Go back" });
    const continueBtn = screen.getByRole("button", { name: "Continue anyway" });
    // Shift+Tab from first button (Go back) should wrap to last (Continue anyway)
    act(() => { goBackBtn.focus(); });
    expect(document.activeElement).toBe(goBackBtn);
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(continueBtn);
  });

  // Initial focus is on "Go back" button when dialog opens
  it("AVE-RV-15c: AdminRevoteWarningDialog initial focus is on 'Go back' button", async () => {
    const user = userEvent.setup();
    renderWithAdminVotes();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Submit votes/ })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Some lots have already been entered/i })).toBeInTheDocument();
    });
    const goBackBtn = screen.getByRole("button", { name: "Go back" });
    expect(document.activeElement).toBe(goBackBtn);
  });

  // Done button calls onSuccess
  it("'Done' button in skipped-count banner calls onSuccess", async () => {
    server.use(
      http.post(
        "http://localhost/api/admin/general-meetings/:meetingId/enter-votes",
        () => HttpResponse.json({ submitted_count: 0, skipped_count: 1 })
      )
    );
    const user = userEvent.setup();
    const onSuccess = vi.fn();
    renderWithAdminVotes({ onSuccess });
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Submit votes/ })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Some lots have already been entered/i })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "Continue anyway" }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Submit floor votes/i })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Done" })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(onSuccess).toHaveBeenCalled();
  });

  // Multi-step sequence: select both lots, submit, see warning, continue, confirm, see skipped banner
  it("Multi-step: admin selects lot with prior entry and new lot, submits, sees warning, continues, sees skipped banner", async () => {
    server.use(
      http.post(
        "http://localhost/api/admin/general-meetings/:meetingId/enter-votes",
        () => HttpResponse.json({ submitted_count: 1, skipped_count: 1 })
      )
    );
    const user = userEvent.setup();
    const onSuccess = vi.fn();
    renderWithAdminVotes({ onSuccess });
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    // Select both lots
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByLabelText("Select lot 2B"));
    await user.click(screen.getByText("Proceed to vote entry (2 lots)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Submit votes/ })).toBeInTheDocument();
    });
    // Submit — should trigger warning dialog because lot 1A is admin-submitted
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Some lots have already been entered/i })).toBeInTheDocument();
    });
    // Lot 1A listed in dialog (as a <li> element), "Lots without prior entries..." shown
    const listItems = screen.getAllByRole("listitem");
    expect(listItems.some((li) => li.textContent === "Lot 1A")).toBe(true);
    expect(screen.getByText(/Lots without prior entries will be submitted normally/i)).toBeInTheDocument();
    // Continue
    await user.click(screen.getByRole("button", { name: "Continue anyway" }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Submit floor votes/i })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
    });
    expect(screen.getByRole("alert")).toHaveTextContent(/1 lot\(s\) were skipped/);
    expect(screen.getByRole("alert")).toHaveTextContent(/1 lot\(s\) were submitted successfully/);
    expect(onSuccess).not.toHaveBeenCalled();
    // Click Done
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(onSuccess).toHaveBeenCalled();
  });

  // Non-admin voter-submitted lot badge (AVE-RV-02 boundary: no badge when submitted_by_admin is false)
  it("keeps app-submitted lots selectable without marking them as prior admin entries", async () => {
    // Build a meeting where lot 1A appears in yes but with submitted_by_admin: false
    const meetingWithVoterSubmitted: GeneralMeetingDetail = {
      ...ADMIN_MEETING_DETAIL,
      motions: [
        {
          ...ADMIN_MEETING_DETAIL.motions[0],
          voter_lists: {
            ...ADMIN_MEETING_DETAIL.motions[0].voter_lists,
            yes: [
              { voter_email: "owner1@example.com", lot_number: "1A", entitlement: 100, submitted_by_admin: false },
            ],
          },
        },
      ],
    };
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AdminVoteEntryPanel
            meeting={meetingWithVoterSubmitted}
            onClose={vi.fn()}
            onSuccess={vi.fn()}
          />
        </MemoryRouter>
      </QueryClientProvider>
    );
    // Prior app votes are preserved per motion, while admins can select the lot to enter other motions.
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    expect(screen.getByLabelText("Select lot 1A")).not.toBeDisabled();
    expect(screen.getByText("User votes recorded")).toBeInTheDocument();
    // 2B has no prior entry and should be enabled
    expect(screen.getByLabelText("Select lot 2B")).not.toBeDisabled();
    expect(screen.queryByText("Floor votes recorded")).not.toBeInTheDocument();
  });

  // Step 2 shows no source label when no motion has a prior vote.
  it("Step 2 does not show a prior-vote label when no motion was previously voted", async () => {
    // Use ADMIN_MEETING_DETAIL which has no admin-submitted lots
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Submit votes/ })).toBeInTheDocument();
    });
    expect(screen.queryByText("Floor vote recorded")).not.toBeInTheDocument();
    expect(screen.queryByText("User voted")).not.toBeInTheDocument();
  });

  // Backdrop click on AdminRevoteWarningDialog dismisses it
  it("Backdrop click on AdminRevoteWarningDialog dismisses it", async () => {
    const user = userEvent.setup();
    renderWithAdminVotes();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Submit votes/ })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Some lots have already been entered/i })).toBeInTheDocument();
    });
    // Click the backdrop (the dialog role element itself)
    const revoteDialog = screen.getByRole("dialog", { name: /Some lots have already been entered/i });
    fireEvent.click(revoteDialog);
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /Some lots have already been entered/i })).not.toBeInTheDocument();
    });
  });

  // Escape on outer panel is blocked when revote warning is open
  it("Escape on outer panel does not call onClose when AdminRevoteWarningDialog is open", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderWithAdminVotes({ onClose });
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Submit votes/ })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Some lots have already been entered/i })).toBeInTheDocument();
    });
    // Pressing Escape closes the revote warning dialog (not the outer panel)
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /Some lots have already been entered/i })).not.toBeInTheDocument();
    });
    // The outer panel onClose must NOT have been called
    expect(onClose).not.toHaveBeenCalled();
  });

  // Submit button is hidden once submitResult is set (panel shows Done instead)
  it("Submit button is hidden after skipped-count banner appears", async () => {
    server.use(
      http.post(
        "http://localhost/api/admin/general-meetings/:meetingId/enter-votes",
        () => HttpResponse.json({ submitted_count: 0, skipped_count: 2 })
      )
    );
    const user = userEvent.setup();
    renderWithAdminVotes();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Submit votes/ })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Some lots have already been entered/i })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "Continue anyway" }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Submit floor votes/i })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
    });
    // Submit votes button should no longer be visible (replaced by Done)
    expect(screen.queryByRole("button", { name: /Submit votes/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Done" })).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Bug 1: Disabled buttons for already-voted motions
// ---------------------------------------------------------------------------

describe("AdminVoteEntryPanel — Bug 1: disabled vote buttons for prior-entered motions", () => {
  it("binary vote buttons are disabled for an already-voted motion (isPriorEntry)", async () => {
    const user = userEvent.setup();
    // ADMIN_MEETING_DETAIL_WITH_ADMIN_VOTES has lot 1A with admin-submitted yes on the only motion
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AdminVoteEntryPanel
            meeting={ADMIN_MEETING_DETAIL_WITH_ADMIN_VOTES}
            onClose={vi.fn()}
            onSuccess={vi.fn()}
          />
        </MemoryRouter>
      </QueryClientProvider>
    );
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      // Wait for vote buttons to appear
      expect(screen.getByRole("button", { name: /yes for lot 1A/i })).toBeInTheDocument();
    });
    // All three vote buttons for lot 1A should be disabled (prior admin entry)
    expect(screen.getByRole("button", { name: /yes for lot 1A/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /no for lot 1A/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /abstained for lot 1A/i })).toBeDisabled();
  });

  it("binary vote buttons remain enabled for a non-prior-entered motion", async () => {
    const user = userEvent.setup();
    // Build a meeting with 2 motions; lot 1A has prior admin vote on M1 only (not M2)
    const meetingWith2Motions: GeneralMeetingDetail = {
      ...ADMIN_MEETING_DETAIL_WITH_ADMIN_VOTES,
      motions: [
        {
          ...ADMIN_MEETING_DETAIL_WITH_ADMIN_VOTES.motions[0],
          id: "two-m1",
          title: "Motion 1 Prior",
          voter_lists: {
            yes: [
              { voter_email: "owner1@example.com", lot_number: "1A", entitlement: 100, submitted_by_admin: true },
            ],
            no: [],
            abstained: [],
            absent: [],
            not_eligible: [],
            options: {},
          },
        },
        {
          ...ADMIN_MEETING_DETAIL_WITH_ADMIN_VOTES.motions[0],
          id: "two-m2",
          title: "Motion 2 New",
          display_order: 2,
          voter_lists: {
            yes: [],
            no: [],
            abstained: [],
            absent: [],
            not_eligible: [],
            options: {},
          },
        },
      ],
    };
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AdminVoteEntryPanel
            meeting={meetingWith2Motions}
            onClose={vi.fn()}
            onSuccess={vi.fn()}
          />
        </MemoryRouter>
      </QueryClientProvider>
    );
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      // The motion title is rendered with display_order prefix: "2. Motion 2 New"
      expect(screen.getByText(/Motion 2 New/)).toBeInTheDocument();
    });
    // M2 has no prior vote for lot 1A — buttons should be enabled
    // The buttons are aria-labelled with the motion title
    const m2ForBtn = screen.getByRole("button", { name: /yes for lot 1A motion Motion 2 New/i });
    expect(m2ForBtn).not.toBeDisabled();
    const m2NoBtn = screen.getByRole("button", { name: /no for lot 1A motion Motion 2 New/i });
    expect(m2NoBtn).not.toBeDisabled();
  });

  it("multi-choice option buttons are disabled for an already-voted motion (isMCPriorEntry)", async () => {
    const user = userEvent.setup();
    // ADMIN_MEETING_DETAIL_MC_WITH_ADMIN_VOTES has lot 1A with admin-submitted For Alice, Against Bob
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AdminVoteEntryPanel
            meeting={ADMIN_MEETING_DETAIL_MC_WITH_ADMIN_VOTES}
            onClose={vi.fn()}
            onSuccess={vi.fn()}
          />
        </MemoryRouter>
      </QueryClientProvider>
    );
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "For option Alice lot 1A" })).toBeInTheDocument();
    });
    // All option buttons for lot 1A should be disabled (prior MC admin entry)
    expect(screen.getByRole("button", { name: "For option Alice lot 1A" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Against option Alice lot 1A" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Abstain option Alice lot 1A" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "For option Bob lot 1A" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Against option Bob lot 1A" })).toBeDisabled();
  });
});

// ---------------------------------------------------------------------------
// Bug 2: handleSubmit only sends explicitly set motions (no auto-abstain)
// ---------------------------------------------------------------------------

describe("AdminVoteEntryPanel — Bug 2: handleSubmit excludes motions without explicit choices", () => {
  it("payload omits binary motions the admin did not touch (no auto-abstain)", async () => {
    let capturedBody: unknown;
    server.use(
      http.post(
        "http://localhost/api/admin/general-meetings/:meetingId/enter-votes",
        async ({ request }) => {
          capturedBody = await request.json();
          return HttpResponse.json({ submitted_count: 1, skipped_count: 0 });
        }
      )
    );
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getAllByRole("button", { name: /for lot/i }).length).toBeGreaterThan(0);
    });
    // Do NOT click any vote button — submit without touching any motion
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Submit floor votes/i })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => {
      expect(capturedBody).toBeDefined();
    });
    const body = capturedBody as { entries: Array<{ votes: unknown[]; multi_choice_votes: unknown[] }> };
    // No vote was explicitly set — votes array must be empty (no auto-abstain)
    expect(body.entries[0].votes).toHaveLength(0);
    expect(body.entries[0].multi_choice_votes).toHaveLength(0);
  });

  it("payload includes only the binary motions the admin explicitly set", async () => {
    let capturedBody: unknown;
    server.use(
      http.post(
        "http://localhost/api/admin/general-meetings/:meetingId/enter-votes",
        async ({ request }) => {
          capturedBody = await request.json();
          return HttpResponse.json({ submitted_count: 1, skipped_count: 0 });
        }
      )
    );
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getAllByRole("button", { name: /for lot/i }).length).toBeGreaterThan(0);
    });
    // Click For on the only motion
    await user.click(screen.getAllByRole("button", { name: /yes for lot 1A/i })[0]);
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Submit floor votes/i })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => {
      expect(capturedBody).toBeDefined();
    });
    const body = capturedBody as { entries: Array<{ votes: Array<{ motion_id: string; choice: string }> }> };
    expect(body.entries[0].votes).toHaveLength(1);
    expect(body.entries[0].votes[0].choice).toBe("yes");
  });

  it("multi-choice payload omits MC motions the admin did not interact with", async () => {
    let capturedBody: unknown;
    server.use(
      http.post(
        "http://localhost/api/admin/general-meetings/:meetingId/enter-votes",
        async ({ request }) => {
          capturedBody = await request.json();
          return HttpResponse.json({ submitted_count: 1, skipped_count: 0 });
        }
      )
    );
    const user = userEvent.setup();
    // ADMIN_MEETING_DETAIL_MC_VOTE_ENTRY has only one MC motion (no binary motions)
    renderPanel({ meeting: ADMIN_MEETING_DETAIL_MC_VOTE_ENTRY });
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByText(/Board Election Entry/)).toBeInTheDocument();
    });
    // Do NOT interact with any option button — submit without touching MC motion
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Submit floor votes/i })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => {
      expect(capturedBody).toBeDefined();
    });
    const body = capturedBody as { entries: Array<{ votes: unknown[]; multi_choice_votes: unknown[] }> };
    // MC motion was not touched — must not appear in multi_choice_votes
    expect(body.entries[0].multi_choice_votes).toHaveLength(0);
  });

  it("formats long option text with word wrapping and truncates aria-label to 80 chars", async () => {
    const longOptionText = "A".repeat(100);
    const meetingWithLongOption: GeneralMeetingDetail = {
      ...ADMIN_MEETING_DETAIL_MC_VOTE_ENTRY,
      motions: [
        {
          ...ADMIN_MEETING_DETAIL_MC_VOTE_ENTRY.motions[0],
          options: [
            { id: "opt-long-1", text: longOptionText, display_order: 1 },
            { id: "opt-short-2", text: "Bob", display_order: 2 },
          ],
        },
      ],
    };
    const user = userEvent.setup();
    renderPanel({ meeting: meetingWithLongOption });
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByText(longOptionText)).toBeInTheDocument();
    });

    const truncated = `${"A".repeat(80)}...`;
    expect(screen.getByRole("button", { name: `For option ${truncated} lot 1A` })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: `Against option ${truncated} lot 1A` })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: `Abstain option ${truncated} lot 1A` })).toBeInTheDocument();

    // Short option remains untruncated
    expect(screen.getByRole("button", { name: "For option Bob lot 1A" })).toBeInTheDocument();
  });

  it("ConfirmDialog shows binary choices and 'No new votes selected for this lot.' when empty", async () => {
    const meetingTwoMotions: GeneralMeetingDetail = {
      ...ADMIN_MEETING_DETAIL,
      motions: [
        {
          ...ADMIN_MEETING_DETAIL.motions[0],
          id: "m-bin-1",
          title: "Approve Budget",
          motion_number: "M1",
          motion_type: "general",
          is_multi_choice: false,
        },
        {
          ...ADMIN_MEETING_DETAIL.motions[0],
          id: "m-bin-2",
          title: "Appoint Auditor",
          motion_number: null,
          display_order: 2,
          motion_type: "special",
          is_multi_choice: false,
        },
        {
          ...ADMIN_MEETING_DETAIL.motions[0],
          id: "m-bin-3",
          title: "Special Levy",
          motion_number: "M3",
          display_order: 3,
          motion_type: "special",
          is_multi_choice: false,
        },
      ],
    };
    const user = userEvent.setup();
    renderPanel({ meeting: meetingTwoMotions });
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByLabelText("Select lot 2B"));
    await user.click(screen.getByText("Proceed to vote entry (2 lots)"));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "yes for lot 1A motion Approve Budget" })).toBeInTheDocument();
    });

    // Lot 1A votes For, Against, Abstain; Lot 2B leaves all blank
    await user.click(screen.getByRole("button", { name: "yes for lot 1A motion Approve Budget" }));
    await user.click(screen.getByRole("button", { name: "no for lot 1A motion Appoint Auditor" }));
    await user.click(screen.getByRole("button", { name: "abstained for lot 1A motion Special Levy" }));

    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    const dialog = await screen.findByRole("dialog", { name: "Submit floor votes?" });

    expect(dialog).toHaveTextContent("Lot 1A");
    expect(dialog).toHaveTextContent("M1. Approve Budget");
    expect(dialog).toHaveTextContent("For");
    expect(dialog).toHaveTextContent("2. Appoint Auditor");
    expect(dialog).toHaveTextContent("Against");
    expect(dialog).toHaveTextContent("M3. Special Levy");
    expect(dialog).toHaveTextContent("Abstain");

    expect(dialog).toHaveTextContent("Lot 2B");
    expect(dialog).toHaveTextContent("No new votes selected for this lot.");
  });

  it("ConfirmDialog shows multi-choice option choices and Not eligible for in-arrear lots", async () => {
    server.use(
      http.get("http://localhost/api/admin/buildings/:buildingId/lot-owners", () => {
        return HttpResponse.json([
          { id: "lo-normal", building_id: "b1", lot_number: "1A", financial_position: "normal", unit_entitlement: 100, emails: [] },
          { id: "lo-arrear", building_id: "b1", lot_number: "2B", financial_position: "in_arrear", unit_entitlement: 50, emails: [] },
        ]);
      })
    );
    const meetingMixed: GeneralMeetingDetail = {
      ...ADMIN_MEETING_DETAIL_MC_VOTE_ENTRY,
      motions: [
        {
          ...ADMIN_MEETING_DETAIL_MC_VOTE_ENTRY.motions[0],
          id: "mc-1",
          title: "Board Election",
          motion_number: "M1",
          display_order: 1,
          motion_type: "general",
          is_multi_choice: true,
          option_limit: 2,
          options: [
            { id: "opt-1", text: "Alice", display_order: 1 },
            { id: "opt-2", text: "Bob", display_order: 2 },
            { id: "opt-3", text: "Carol", display_order: 3 },
          ],
        },
        {
          ...ADMIN_MEETING_DETAIL.motions[0],
          id: "sp-1",
          title: "By-law Change",
          motion_number: "M2",
          display_order: 2,
          motion_type: "special",
          is_multi_choice: false,
          options: [],
        },
      ],
    };
    const user = userEvent.setup();
    renderPanel({ meeting: meetingMixed });
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByLabelText("Select lot 2B"));
    await user.click(screen.getByText("Proceed to vote entry (2 lots)"));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "For option Alice lot 1A" })).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "For option Alice lot 1A" }));
    await user.click(screen.getByRole("button", { name: "Against option Bob lot 1A" }));
    await user.click(screen.getByRole("button", { name: "Abstain option Carol lot 1A" }));
    // In-arrear lot 2B can still vote on Special motion M2
    await user.click(screen.getByRole("button", { name: "yes for lot 2B motion By-law Change" }));

    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    const dialog = await screen.findByRole("dialog", { name: "Submit floor votes?" });

    expect(dialog).toHaveTextContent("Alice: For");
    expect(dialog).toHaveTextContent("Bob: Against");
    expect(dialog).toHaveTextContent("Carol: Abstain");
    expect(dialog).toHaveTextContent("In arrear");
    expect(dialog).toHaveTextContent("M1. Board Election");
    expect(dialog).toHaveTextContent("Not eligible");
    expect(dialog).toHaveTextContent("M2. By-law Change");
  });

  it("ConfirmDialog excludes prior locked votes and shows only newly entered votes", async () => {
    const meetingWithPrior: GeneralMeetingDetail = {
      ...ADMIN_MEETING_DETAIL_WITH_ADMIN_VOTES,
      motions: [
        ADMIN_MEETING_DETAIL_WITH_ADMIN_VOTES.motions[0],
        {
          ...ADMIN_MEETING_DETAIL_WITH_ADMIN_VOTES.motions[0],
          id: "m-new-2",
          title: "New Motion",
          motion_number: "M2",
          display_order: 2,
          voter_lists: {
            yes: [],
            no: [],
            abstained: [],
            absent: [],
            not_eligible: [],
            options: {},
          },
        },
      ],
    };
    const user = userEvent.setup();
    renderPanel({ meeting: meetingWithPrior });
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "no for lot 1A motion New Motion" })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "no for lot 1A motion New Motion" }));
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));

    // Revote warning appears first because lot 1A has prior admin vote
    await user.click(await screen.findByRole("button", { name: "Continue anyway" }));

    const dialog = await screen.findByRole("dialog", { name: "Submit floor votes?" });
    expect(dialog).toHaveTextContent("M2. New Motion");
    expect(dialog).toHaveTextContent("Against");
    // Prior motion title should not appear in ConfirmDialog summary
    expect(dialog).not.toHaveTextContent(ADMIN_MEETING_DETAIL_WITH_ADMIN_VOTES.motions[0].title);
  });

  it("ConfirmDialog preserves focus trap, Escape, and backdrop close accessibility", async () => {
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Submit votes/ })).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    const dialog = await screen.findByRole("dialog", { name: "Submit floor votes?" });
    const cancelBtn = screen.getByRole("button", { name: "Cancel" });
    const confirmBtn = screen.getByRole("button", { name: "Confirm" });

    // Initial focus on Cancel
    expect(cancelBtn).toHaveFocus();

    // Shift+Tab wraps from Cancel to Confirm
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(confirmBtn).toHaveFocus();

    // Tab wraps from Confirm to Cancel
    fireEvent.keyDown(document, { key: "Tab" });
    expect(cancelBtn).toHaveFocus();

    // Escape closes
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Submit floor votes?" })).not.toBeInTheDocument();
    });

    // Re-open and click backdrop to close
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    const reopened = await screen.findByRole("dialog", { name: "Submit floor votes?" });
    fireEvent.click(reopened);
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Submit floor votes?" })).not.toBeInTheDocument();
    });
    expect(dialog).not.toBeInTheDocument();
  });

  it("renders .vote-grid-modal, .vote-grid-scroll, and .vote-grid-table in Step 2", async () => {
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /Enter Floor Votes — Vote Grid/i })).toBeInTheDocument();
    });
    expect(document.querySelector(".vote-grid-modal")).toBeInTheDocument();
    expect(document.querySelector(".vote-grid-scroll")).toBeInTheDocument();
    expect(document.querySelector(".vote-grid-table")).toBeInTheDocument();
  });

  it("Step 2 lot header does not render 'Already submitted' alongside 'User votes recorded'", async () => {
    const user = userEvent.setup();
    const meetingWithUserVote: GeneralMeetingDetail = {
      ...ADMIN_MEETING_DETAIL,
      motions: [
        {
          ...ADMIN_MEETING_DETAIL.motions[0],
          voter_lists: {
            ...ADMIN_MEETING_DETAIL.motions[0].voter_lists,
            yes: [
              { voter_email: "owner1@example.com", lot_number: "1A", entitlement: 100, submitted_by_admin: false },
            ],
          },
        },
      ],
    };
    renderPanel({ meeting: meetingWithUserVote });
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByText("User votes recorded")).toBeInTheDocument();
    });
    expect(screen.queryByText("Already submitted")).not.toBeInTheDocument();
  });

  it("multi-choice with 2+ selected lots renders each option label once in the left column", async () => {
    const user = userEvent.setup();
    renderPanel({ meeting: ADMIN_MEETING_DETAIL_MC_VOTE_ENTRY });
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByLabelText("Select lot 2B"));
    await user.click(screen.getByText("Proceed to vote entry (2 lots)"));
    await waitFor(() => {
      expect(screen.getByText(/Board Election Entry/)).toBeInTheDocument();
    });
    const optionTexts = ADMIN_MEETING_DETAIL_MC_VOTE_ENTRY.motions[0].options.map((o) => o.text);
    for (const optText of optionTexts) {
      expect(screen.getAllByText(optText)).toHaveLength(1);
    }
  });

  it("shows Not eligible for in-arrear lot on binary general motion, handles not_eligible voter_lists and hidden motions", async () => {
    server.use(
      http.get("http://localhost/api/admin/buildings/:buildingId/lot-owners", () => {
        return HttpResponse.json([
          ...ADMIN_LOT_OWNERS,
          {
            id: "lo-arrear-bin",
            building_id: "b1",
            lot_number: "3C",
            emails: ["arrear@example.com"],
            unit_entitlement: 50,
            financial_position: "in_arrear",
            proxy_email: null,
          },
        ]);
      })
    );
    const meetingWithNotEligibleAndHidden: GeneralMeetingDetail = {
      ...ADMIN_MEETING_DETAIL,
      motions: [
        {
          ...ADMIN_MEETING_DETAIL.motions[0],
          id: "m-gen-bin",
          title: "General Binary Motion",
          motion_type: "general",
          is_multi_choice: false,
          is_visible: true,
          voter_lists: {
            ...ADMIN_MEETING_DETAIL.motions[0].voter_lists,
            not_eligible: [
              { voter_email: "arrear@example.com", lot_number: "1A", entitlement: 100, submitted_by_admin: false },
              { voter_email: "unknown@example.com", lot_number: "UNKNOWN", entitlement: 50, submitted_by_admin: false },
            ],
          },
        },
        {
          ...ADMIN_MEETING_DETAIL.motions[0],
          id: "m-hidden",
          title: "Hidden Motion",
          is_visible: false,
        },
      ],
    };
    const user = userEvent.setup();
    renderPanel({ meeting: meetingWithNotEligibleAndHidden });
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 3C")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 3C"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByText("Not eligible")).toBeInTheDocument();
    });
    expect(screen.queryByText(/Hidden Motion/)).not.toBeInTheDocument();
  });

  it("multi-choice header row shows display_order when motion_number is null and 'User voted' for prior user MC vote", async () => {
    const meetingWithUserMCVote: GeneralMeetingDetail = {
      ...ADMIN_MEETING_DETAIL_MC_VOTE_ENTRY,
      motions: [
        {
          ...ADMIN_MEETING_DETAIL_MC_VOTE_ENTRY.motions[0],
          motion_number: null,
          display_order: 4,
          voter_lists: {
            ...ADMIN_MEETING_DETAIL_MC_VOTE_ENTRY.motions[0].voter_lists,
            options_for: {
              "mc-entry-opt-a": [
                { voter_email: "user@example.com", lot_number: "1A", entitlement: 100, submitted_by_admin: false },
              ],
            },
          },
        },
      ],
    };
    const user = userEvent.setup();
    renderPanel({ meeting: meetingWithUserMCVote });
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByText("4. Board Election Entry")).toBeInTheDocument();
    });
    expect(screen.getByText("User voted")).toBeInTheDocument();
  });

  it("shows 'Submitting...' while vote submission is pending", async () => {
    let resolvePost!: () => void;
    server.use(
      http.post(
        "http://localhost/api/admin/general-meetings/:meetingId/enter-votes",
        async () => {
          await new Promise<void>((r) => {
            resolvePost = r;
          });
          return HttpResponse.json({ submitted_count: 1, skipped_count: 0 });
        }
      )
    );
    const user = userEvent.setup();
    renderPanel();
    await waitFor(() => {
      expect(screen.getByLabelText("Select lot 1A")).toBeInTheDocument();
    });
    await user.click(screen.getByLabelText("Select lot 1A"));
    await user.click(screen.getByText("Proceed to vote entry (1 lot)"));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Submit votes/ })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /Submit votes/ }));
    const confirmBtn = await screen.findByRole("button", { name: "Confirm" });
    await user.click(confirmBtn);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Submitting..." })).toBeDisabled();
    });
    resolvePost();
  });
});
