"use client"

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { useState } from "react"
import type { z } from "zod"
import { channelLabel } from "@/features/inboxes/lib/channel-label"
import { client } from "@/lib/orpc/orpc"
import { orpc } from "@/lib/orpc/query"
import { useInvalidateAIAgents } from "../hooks/use-ai-agents"
import type { agentRoutingInput } from "../schema/routing"

const selectClass = "min-w-0 rounded-md border bg-background px-2 py-1 text-sm"

export function AgentRouting({
  workspaceId,
  showJavis,
}: {
  workspaceId: string
  showJavis: boolean
}) {
  const t = useTranslations("aiAgent.routing")
  const router = useRouter()
  const cache = useQueryClient()
  const invalidateAgents = useInvalidateAIAgents()
  const [inboxId, setInboxId] = useState("")
  const options = orpc.aiAgentsAPI.routing.queryOptions({
    input: { workspaceId },
  })
  const routing = useQuery(options)
  const save = useMutation({
    mutationFn: (input: z.infer<typeof agentRoutingInput>) =>
      client.aiAgentsAPI.updateRouting({ workspaceId, ...input }),
    onSuccess: (result) => {
      cache.setQueryData(options.queryKey, result)
      invalidateAgents()
      router.refresh()
    },
  })

  const data = routing.data
  const inbox = data?.inboxes.find(({ id }) => id === inboxId)

  return (
    <section className="mb-5 grid gap-3 rounded-md border p-4">
      <div>
        <h2 className="font-semibold">{t("title")}</h2>
        <p className="text-muted-foreground text-sm">{t("description")}</p>
      </div>
      {routing.isPending && (
        <p className="text-sm" role="status">
          {t("loading")}
        </p>
      )}
      {routing.isError && (
        <p className="text-destructive text-sm" role="alert">
          {t("loadError")}
        </p>
      )}
      {data && (
        <fieldset
          className="grid min-w-0 gap-3 sm:grid-cols-2"
          disabled={save.isPending}
        >
          <label className="grid min-w-0 gap-1 text-sm">
            {t("workspaceDefault")}
            <select
              className={selectClass}
              onChange={(event) =>
                save.mutate({
                  target: "default",
                  agentId: event.target.value || null,
                })
              }
              value={data.defaultAgentId ?? ""}
            >
              <option value="">{t("unassigned")}</option>
              {data.agents.map(({ id, name }) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          {showJavis && (
            <label className="grid min-w-0 gap-1 text-sm">
              {t("javisDefault")}
              <select
                className={selectClass}
                onChange={(event) =>
                  save.mutate({
                    target: "javis",
                    agentId: event.target.value || null,
                  })
                }
                value={data.javisAgentId ?? ""}
              >
                <option value="">{t("javisFallback")}</option>
                {data.agents
                  .filter(
                    (agent) =>
                      agent.javisModel || agent.id === data.javisAgentId,
                  )
                  .map(({ id, name, javisModel }) => (
                    <option disabled={!javisModel} key={id} value={id}>
                      {name}
                      {!javisModel && ` · ${t("modelUnavailable")}`}
                    </option>
                  ))}
              </select>
            </label>
          )}
          <label className="grid min-w-0 gap-1 text-sm">
            {t("inbox")}
            <select
              className={selectClass}
              onChange={(event) => setInboxId(event.target.value)}
              value={inboxId}
            >
              <option value="">{t("selectInbox")}</option>
              {data.inboxes.map(({ id, name, channel }) => (
                <option key={id} value={id}>
                  {name || id} · {channelLabel(channel)}
                </option>
              ))}
            </select>
          </label>
          {inbox && (
            <label className="grid min-w-0 gap-1 text-sm">
              {t("inboxAgent")}
              <select
                className={selectClass}
                onChange={(event) =>
                  save.mutate({
                    target: "inbox",
                    inboxId: inbox.id,
                    agentId: event.target.value || null,
                  })
                }
                value={inbox.autoReplyAgentId ?? ""}
              >
                <option value="">{t("inherit")}</option>
                {data.agents.map(({ id, name }) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
          )}
        </fieldset>
      )}
      {save.isError && (
        <p className="text-destructive text-sm" role="alert">
          {t("saveError")}
        </p>
      )}
    </section>
  )
}
