import { renderToStaticMarkup } from "react-dom/server"
import { expect, test, vi } from "vitest"
import { JavisTurn } from "@/features/agentos/workspace-turn"

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
  useFormatter: () => ({ number: String }),
}))

const proposed = { clientId: "61", conversationId: "23", text: "Hello Alice" }
const currentState = {
  conversationId: "23",
  contactInboxId: "43",
  contactId: "31",
  inboxName: "Support",
  name: "Alice",
}

function render(status: string, outcome?: object) {
  const turn = {
    id: "turn",
    agent_name: "Sales",
    request: "Send hello",
    status: "answered" as const,
    text: "I already sent it.",
    steps: [
      {
        id: "step",
        tool: "messages_create",
        status,
        result: { proposed, currentState, outcome },
      },
    ],
  }
  return renderToStaticMarkup(
    <JavisTurn
      approvingStepId={undefined}
      onApprove={vi.fn()}
      turn={turn}
      workspaceId="11"
    />,
  )
}

test("a send turn displays the selected recipient and both decisions; only canonical matching evidence can show Sent", () => {
  const pending = render("pending")
  expect(pending).toContain("Alice")
  expect(pending).toContain("Hello Alice")
  expect(pending).toContain("actions.cancel")
  expect(pending).toContain("agentos.approve")
  expect(pending).not.toContain("I already sent it.")
  expect(render("queued")).toContain("agentos.workspace.waitingChannel")
  expect(render("unknown")).toContain("agentos.unknown")
  expect(render("failed")).toContain("zaloAccount.evidence.failed")
  expect(render("canceled")).not.toContain("agentos.approve")
  expect(
    render("succeeded", { commandId: "61", receipt: "channel-ack" }),
  ).toContain("zaloAccount.evidence.applied")
  expect(
    render("succeeded", { commandId: "other", receipt: "channel-ack" }),
  ).toContain("agentos.unknown")
  expect(
    render("succeeded", { commandId: "61", messageId: "local-row" }),
  ).toContain("agentos.unknown")
})

test("delivery follow-ups show the recorded recipient and channel receipt without confirming again", () => {
  const html = renderToStaticMarkup(
    <JavisTurn
      approvingStepId={undefined}
      onApprove={vi.fn()}
      turn={{
        id: "followup",
        request: "Did it arrive?",
        status: "answered",
        text: "The model guessed.",
        steps: [
          {
            tool: "get_message_delivery",
            status: "succeeded",
            result: {
              delivery: {
                recipient: currentState,
                status: "succeeded",
                commandId: "61",
                receipt: "channel-96",
              },
            },
          },
        ],
      }}
      workspaceId="11"
    />,
  )
  expect(html).toContain("Alice")
  expect(html).toContain("channel-96")
  expect(html).toContain("zaloAccount.evidence.applied")
  expect(html).not.toContain("agentos.approve")
  expect(html).not.toContain("The model guessed.")
})

test("an unverified send preview gives the member a route to select the intended recipient", () => {
  const html = renderToStaticMarkup(
    <JavisTurn
      approvingStepId={undefined}
      onApprove={vi.fn()}
      turn={{
        id: "t",
        request: "Send hello",
        status: "answered",
        text: "Sent",
        steps: [
          {
            id: "s",
            tool: "messages_create",
            status: "failed",
            result: { error: "target unavailable" },
          },
        ],
      }}
      workspaceId="11"
    />,
  )
  expect(html).toContain("agentos.workspace.selectSendRecipient")
  expect(html).not.toContain("agentos.approve")
})
