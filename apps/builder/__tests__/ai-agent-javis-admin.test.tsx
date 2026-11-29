import { NextIntlClientProvider } from "next-intl"
import { renderToStaticMarkup } from "react-dom/server"
import { expect, test } from "vitest"
import { JavisWorkspaceStatus } from "@/features/ai-agents/components/javis-workspace-settings"
import {
  assertJavisSendSettingAccess,
  canManageJavis,
} from "@/features/ai-agents/lib/javis-admin-access"
import { javisOpenAIModel } from "@/features/ai-agents/lib/javis-model"
import {
  createPublicAIAgentRequest,
  updatePublicAIAgentRequest,
} from "@/features/ai-agents/schema/public-action"
import { openAISettingsResource } from "@/features/integration-openai/schema/request"
import messages from "../messages/en.json"

test("only real workspace admins can change Javis sending", () => {
  const member = { role: "agent" as const, permissions: {} }
  const ordinary = { workspaceMember: member, isSupportSession: false }
  const admin = {
    ...ordinary,
    workspaceMember: { ...member, permissions: { superAdmin: true } },
  }
  const owner = {
    ...ordinary,
    workspaceMember: { ...member, role: "owner" as const },
  }
  for (const context of [admin, owner]) {
    expect(canManageJavis(context)).toBe(true)
    expect(() => assertJavisSendSettingAccess(true, context)).not.toThrow()
  }
  for (const context of [ordinary, { ...admin, isSupportSession: true }]) {
    expect(canManageJavis(context)).toBe(false)
    expect(() => assertJavisSendSettingAccess(false, context)).toThrow()
    expect(() => assertJavisSendSettingAccess(true, context)).toThrow()
    expect(() => assertJavisSendSettingAccess(undefined, context)).not.toThrow()
  }
})

test("workspace API tokens cannot set Javis sending on creation or update", () => {
  const agent = {
    name: "Support",
    prompt: "Help",
    messages: [],
    models: [],
    temperature: 0.4,
    maxOutputTokens: 512,
    tools: [],
    isDefault: false,
  }
  expect(createPublicAIAgentRequest.safeParse(agent).success).toBe(true)
  expect(
    createPublicAIAgentRequest.safeParse({ ...agent, javisCanSend: true })
      .success,
  ).toBe(false)
  expect(
    updatePublicAIAgentRequest.safeParse({ javisCanSend: true }).success,
  ).toBe(false)
  expect(updatePublicAIAgentRequest.parse({ introduction: "Welcome" })).toEqual(
    { introduction: "Welcome" },
  )
})

test("Javis readiness uses the runtime's native OpenAI model syntax", () => {
  const compatible = {
    kind: "openaiCompatible",
    integrationId: "11",
    model: "other",
  }
  expect(javisOpenAIModel([compatible])).toBeUndefined()
  expect(
    javisOpenAIModel([{ provider: "openai", model: "gpt/invalid" }]),
  ).toBeUndefined()
  expect(
    javisOpenAIModel([
      compatible,
      { provider: "openai", model: "gpt-5.4-mini" },
    ]),
  ).toBe("gpt-5.4-mini")
})

test("rollout, OpenAI status and admin links reflect the selected workspace", () => {
  const render = (enabled: boolean, openAIConnected: boolean) =>
    renderToStaticMarkup(
      <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
        <JavisWorkspaceStatus
          settings={{ enabled, openAIConnected }}
          workspaceId="11"
        />
      </NextIntlClientProvider>,
    )
  const off = render(false, false)
  expect(off).toContain("Javis is disabled")
  expect(off).toContain("Disconnected")
  expect(off).toContain("/space/11/settings/integrations/openai")
  expect(off).not.toContain('href="/space/11/javis"')
  const on = render(true, true)
  expect(on).toContain("Javis is available from the workspace sidebar.")
  expect(on).toContain("Connected")
  expect(on).toContain('href="/space/11/javis"')
})

test("OpenAI settings serialize only the fields used by the form", () => {
  const record = {
    id: "123",
    autoReply: false,
    auth: { secretText: "private-fixture" },
  }
  expect(openAISettingsResource(record)).toEqual({
    id: "123",
    autoReply: false,
  })
})
