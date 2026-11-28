import { mediaLibraryFileRepository } from "@chatbotx.io/database/repositories"
import { uploader } from "@chatbotx.io/filesystem"
import { ScheduleJobData, scheduleQueue } from "@chatbotx.io/worker-config"
import { WorkspacePurgeIncompleteError } from "../errors"
import { zaloLibraryImagePrefix } from "../media-library/zalo-library-image-prefix"
import { zaloAccountMediaService } from "./service"

async function purgeLibraryCopies(workspaceId: string, deadlineAt: number) {
  const prefix = zaloLibraryImagePrefix(workspaceId)
  if (!(await mediaLibraryFileRepository.hasPathPrefix(workspaceId, prefix))) {
    return 0
  }
  const timeout = () => {
    const remaining = deadlineAt - Date.now()
    if (remaining <= 0) {
      throw new WorkspacePurgeIncompleteError(workspaceId, "ZaloLibraryImages")
    }
    return { abortSignal: AbortSignal.timeout(Math.min(remaining, 5000)) }
  }
  try {
    const page = await uploader.listObjects(prefix, { MaxKeys: 25 }, timeout())
    const keys = (page.Contents ?? []).flatMap(({ Key }) =>
      Key?.startsWith(prefix) ? [Key] : [],
    )
    for (const key of keys) {
      await uploader.deleteObject(key, timeout())
    }
    if (page.IsTruncated) {
      throw new WorkspacePurgeIncompleteError(workspaceId, "ZaloLibraryImages")
    }
    return keys.length
  } catch {
    throw new WorkspacePurgeIncompleteError(workspaceId, "ZaloLibraryImages")
  }
}

/** Keep the object manifest until the existing low worker confirms remote deletion. */
export async function purgeZaloAccountMediaForWorkspace(
  workspaceId: string,
  options: { deadlineAt: number; batchSize?: number },
): Promise<number> {
  const scopes = await zaloAccountMediaService.workspaceScopes({
    workspaceId,
    limit: 50,
  })
  if (!scopes.length) {
    return await purgeLibraryCopies(workspaceId, options.deadlineAt)
  }
  for (const scope of scopes) {
    if (Date.now() >= options.deadlineAt) {
      throw new WorkspacePurgeIncompleteError(
        workspaceId,
        "ZaloAccountMediaAsset",
      )
    }
    await zaloAccountMediaService.close(scope)
    await zaloAccountMediaService.releaseOwners(scope)
  }
  const count = await zaloAccountMediaService.drainConfirmed({
    workspaceId,
    limit: Math.max(1, Math.min(100, options.batchSize ?? 100)),
  })
  if (await zaloAccountMediaService.workspaceRemaining({ workspaceId })) {
    await scheduleQueue.add(
      ScheduleJobData.recoverZaloAccountMedia,
      { type: ScheduleJobData.recoverZaloAccountMedia, data: {} },
      {
        jobId: `recover-zalo-media-${workspaceId}-${Math.floor(Date.now() / 60_000)}`,
        removeOnComplete: true,
        removeOnFail: true,
      },
    )
    throw new WorkspacePurgeIncompleteError(
      workspaceId,
      "ZaloAccountMediaAsset",
    )
  }
  return count + (await purgeLibraryCopies(workspaceId, options.deadlineAt))
}
