import { beforeEach, describe, expect, test, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  listByFolder: vi.fn(),
  deleteByFolder: vi.fn(),
  deleteFolderById: vi.fn(),
  createFile: vi.fn(),
  findById: vi.fn(),
  findByPath: vi.fn(),
  lockPath: vi.fn(),
  withTargetLock: vi.fn(),
  copyObject: vi.fn(),
  resolveTarget: vi.fn(),
  isResolvedMessageOrdinarilyVisible: vi.fn(),
  archive: vi.fn(),
  deleteFileById: vi.fn(),
  setFavourite: vi.fn(),
  listByWorkspace: vi.fn(),
  countByFolder: vi.fn(),
  createFolder: vi.fn(),
  renameFolder: vi.fn(),
  moveToFolder: vi.fn(),
  touchLastAccessedAt: vi.fn(),
  deleteObject: vi.fn(),
  getPresignedUpload: vi.fn(),
  resolveTenantSettings: vi.fn(),
  createPending: vi.fn(),
  warn: vi.fn(),
}))

vi.mock("@chatbotx.io/database/client", () => ({
  db: {
    transaction: mocks.transaction,
  },
}))

vi.mock("@chatbotx.io/database/repositories", () => ({
  mediaLibraryFileRepository: {
    listByFolder: mocks.listByFolder,
    deleteByFolder: mocks.deleteByFolder,
    create: mocks.createFile,
    findById: mocks.findById,
    findByPath: mocks.findByPath,
    lockPath: mocks.lockPath,
    deleteById: mocks.deleteFileById,
    setFavourite: mocks.setFavourite,
    countByFolder: mocks.countByFolder,
    moveToFolder: mocks.moveToFolder,
    touchLastAccessedAt: mocks.touchLastAccessedAt,
  },
  zaloAccountMediaRepository: { list: mocks.archive },
  zaloAccountMessageRecallRepository: { withTargetLock: mocks.withTargetLock },
  mediaLibraryFolderRepository: {
    deleteById: mocks.deleteFolderById,
    listByWorkspace: mocks.listByWorkspace,
    create: mocks.createFolder,
    rename: mocks.renameFolder,
  },
}))

vi.mock("@chatbotx.io/filesystem", () => ({
  uploader: {
    deleteObject: mocks.deleteObject,
    copyObject: mocks.copyObject,
    getPresignedUpload: mocks.getPresignedUpload,
  },
}))

vi.mock("@chatbotx.io/utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@chatbotx.io/utils")>()
  return {
    ...actual,
    createId: () => "id-1",
  }
})

vi.mock("../src/logger", () => ({
  logger: { warn: mocks.warn, error: vi.fn() },
}))

vi.mock("../src/platform/settings", () => ({
  resolveTenantSettings: mocks.resolveTenantSettings,
}))

vi.mock("../src/zalo-account/message-recall.service", () => ({
  zaloAccountMessageRecallService: {
    resolveTarget: mocks.resolveTarget,
    isResolvedMessageOrdinarilyVisible:
      mocks.isResolvedMessageOrdinarilyVisible,
  },
}))

vi.mock("../src/file/service", () => ({
  fileService: { createPending: mocks.createPending },
}))

const { mediaLibraryService } = await import("../src/media-library/service")

beforeEach(() => {
  vi.clearAllMocks()
  mocks.transaction.mockImplementation(async (fn: (tx: unknown) => unknown) =>
    fn({}),
  )
  mocks.resolveTenantSettings.mockResolvedValue({
    storageUrl: "https://cdn.example.test",
  })
})

describe("mediaLibraryService.createFile", () => {
  test("rejects a path outside both workspace prefixes", async () => {
    await expect(
      mediaLibraryService.createFile({
        workspaceId: "ws-1",
        name: "logo.png",
        path: "someone-elses/ws-2/logo.png",
        mimeType: "image/png",
        size: 100,
      }),
    ).rejects.toMatchObject({ code: "invalidPath", httpStatusCode: 400 })

    expect(mocks.createFile).not.toHaveBeenCalled()
  })

  test("accepts a workspaces/<id>/ scoped path", async () => {
    mocks.createFile.mockResolvedValue({
      id: "file-1",
      path: "workspaces/ws-1/logo.png",
    })

    await mediaLibraryService.createFile({
      workspaceId: "ws-1",
      name: "logo.png",
      path: "workspaces/ws-1/logo.png",
      mimeType: "image/png",
      size: 100,
    })

    expect(mocks.createFile).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "ws-1",
        path: "workspaces/ws-1/logo.png",
      }),
    )
  })

  test("accepts a public/space/<id>/ scoped path", async () => {
    mocks.createFile.mockResolvedValue({
      id: "file-1",
      path: "public/space/ws-1/logo.png",
    })

    await mediaLibraryService.createFile({
      workspaceId: "ws-1",
      name: "logo.png",
      path: "public/space/ws-1/logo.png",
      mimeType: "image/png",
      size: 100,
    })

    expect(mocks.createFile).toHaveBeenCalled()
  })

  test("returns the created file with a resolved public url", async () => {
    mocks.createFile.mockResolvedValue({
      id: "file-1",
      path: "public/space/ws-1/logo.png",
    })

    const result = await mediaLibraryService.createFile({
      workspaceId: "ws-1",
      name: "logo.png",
      path: "public/space/ws-1/logo.png",
      mimeType: "image/png",
      size: 100,
    })

    expect(result).toEqual({
      id: "file-1",
      path: "public/space/ws-1/logo.png",
      url: "https://cdn.example.test/public/space/ws-1/logo.png",
    })
  })
})

describe("mediaLibraryService.deleteFolder", () => {
  test("swallows an S3 delete failure and still deletes both tables inside one transaction", async () => {
    mocks.listByFolder.mockResolvedValue([
      { id: "file-1", path: "workspaces/ws-1/a.png" },
    ])
    mocks.deleteObject.mockRejectedValue(new Error("S3 down"))

    await mediaLibraryService.deleteFolder({
      workspaceId: "ws-1",
      folderId: "folder-1",
    })

    expect(mocks.warn).toHaveBeenCalled()
    expect(mocks.deleteByFolder).toHaveBeenCalledWith(
      { workspaceId: "ws-1", folderId: "folder-1" },
      expect.anything(),
    )
    expect(mocks.deleteFolderById).toHaveBeenCalledWith(
      { folderId: "folder-1", workspaceId: "ws-1" },
      expect.anything(),
    )
  })

  test("deletes files and the folder in the same transaction on the happy path", async () => {
    mocks.listByFolder.mockResolvedValue([])
    mocks.deleteObject.mockResolvedValue(undefined)

    await mediaLibraryService.deleteFolder({
      workspaceId: "ws-1",
      folderId: "folder-1",
    })

    expect(mocks.transaction).toHaveBeenCalledTimes(1)
    expect(mocks.deleteByFolder).toHaveBeenCalled()
    expect(mocks.deleteFolderById).toHaveBeenCalled()
  })
})

describe("mediaLibraryService.deleteFile", () => {
  test("throws notFound when the file does not exist", async () => {
    mocks.findById.mockResolvedValue(null)

    await expect(
      mediaLibraryService.deleteFile({
        workspaceId: "ws-1",
        fileId: "missing",
      }),
    ).rejects.toMatchObject({ code: "notFound" })

    expect(mocks.deleteFileById).not.toHaveBeenCalled()
  })

  test("best-effort deletes the S3 object then the row", async () => {
    mocks.findById.mockResolvedValue({
      id: "file-1",
      path: "workspaces/ws-1/a.png",
    })
    mocks.deleteObject.mockRejectedValue(new Error("S3 down"))

    await mediaLibraryService.deleteFile({
      workspaceId: "ws-1",
      fileId: "file-1",
    })

    expect(mocks.warn).toHaveBeenCalled()
    expect(mocks.deleteFileById).toHaveBeenCalledWith({
      id: "file-1",
      workspaceId: "ws-1",
    })
  })
})

describe("mediaLibraryService.toggleFavourite", () => {
  test("throws notFound when the file does not exist", async () => {
    mocks.findById.mockResolvedValue(null)

    await expect(
      mediaLibraryService.toggleFavourite({
        workspaceId: "ws-1",
        fileId: "missing",
      }),
    ).rejects.toMatchObject({ code: "notFound" })
  })

  test("flips isFavourite from false to true", async () => {
    mocks.findById.mockResolvedValue({
      id: "file-1",
      path: "workspaces/ws-1/a.png",
      isFavourite: false,
    })

    await mediaLibraryService.toggleFavourite({
      workspaceId: "ws-1",
      fileId: "file-1",
    })

    expect(mocks.setFavourite).toHaveBeenCalledWith({
      id: "file-1",
      workspaceId: "ws-1",
      isFavourite: true,
    })
  })

  test("flips isFavourite from true to false", async () => {
    mocks.findById.mockResolvedValue({
      id: "file-1",
      path: "workspaces/ws-1/a.png",
      isFavourite: true,
    })

    await mediaLibraryService.toggleFavourite({
      workspaceId: "ws-1",
      fileId: "file-1",
    })

    expect(mocks.setFavourite).toHaveBeenCalledWith({
      id: "file-1",
      workspaceId: "ws-1",
      isFavourite: false,
    })
  })
})

describe("mediaLibraryService.setFavourite", () => {
  test("throws notFound when the file does not exist", async () => {
    mocks.findById.mockResolvedValue(null)

    await expect(
      mediaLibraryService.setFavourite({
        workspaceId: "ws-1",
        fileId: "missing",
        isFavourite: true,
      }),
    ).rejects.toMatchObject({ code: "notFound" })

    expect(mocks.setFavourite).not.toHaveBeenCalled()
  })

  test("sets the explicit value regardless of the file's current state", async () => {
    mocks.findById.mockResolvedValue({
      id: "file-1",
      path: "workspaces/ws-1/a.png",
      isFavourite: true,
    })

    const result = await mediaLibraryService.setFavourite({
      workspaceId: "ws-1",
      fileId: "file-1",
      isFavourite: true,
    })

    expect(mocks.setFavourite).toHaveBeenCalledWith({
      id: "file-1",
      workspaceId: "ws-1",
      isFavourite: true,
    })
    expect(result).toEqual({
      id: "file-1",
      path: "workspaces/ws-1/a.png",
      isFavourite: true,
      url: "https://cdn.example.test/workspaces/ws-1/a.png",
    })
  })
})

describe("mediaLibraryService.findFile", () => {
  test("throws notFound when the file does not exist", async () => {
    mocks.findById.mockResolvedValue(null)

    await expect(
      mediaLibraryService.findFile({
        workspaceId: "ws-1",
        fileId: "missing",
      }),
    ).rejects.toMatchObject({ code: "notFound" })
  })

  test("returns the file scoped to the workspace with a resolved url", async () => {
    mocks.findById.mockResolvedValue({
      id: "file-1",
      path: "workspaces/ws-1/a.png",
    })

    const result = await mediaLibraryService.findFile({
      workspaceId: "ws-1",
      fileId: "file-1",
    })

    expect(mocks.findById).toHaveBeenCalledWith({
      id: "file-1",
      workspaceId: "ws-1",
    })
    expect(result).toEqual({
      id: "file-1",
      path: "workspaces/ws-1/a.png",
      url: "https://cdn.example.test/workspaces/ws-1/a.png",
    })
  })
})

describe("mediaLibraryService.presignUpload", () => {
  test("derives a workspace-scoped key and records a pending file with a null userId", async () => {
    mocks.getPresignedUpload.mockResolvedValue(
      "https://s3.example.test/presigned",
    )

    const result = await mediaLibraryService.presignUpload({
      workspaceId: "ws-1",
      fileName: "cat.png",
      mimeType: "image/png",
    })

    expect(mocks.getPresignedUpload).toHaveBeenCalledWith(
      "public/space/ws-1/media-library/id-1",
    )
    expect(result).toEqual({
      path: "public/space/ws-1/media-library/id-1",
      uploadUrl: "https://s3.example.test/presigned",
      publicUrl:
        "https://cdn.example.test/public/space/ws-1/media-library/id-1",
    })
    expect(mocks.createPending).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      userId: null,
      contextType: "generic",
      subType: "generic",
      path: "public/space/ws-1/media-library/id-1",
      fileName: "cat.png",
      mimeType: "image/png",
    })
  })
})

describe("mediaLibraryService.listFolders", () => {
  test("scopes both the folder list and the grouped file count to workspaceId", async () => {
    mocks.listByWorkspace.mockResolvedValue([])
    mocks.countByFolder.mockResolvedValue([])

    await mediaLibraryService.listFolders({ workspaceId: "ws-1" })

    expect(mocks.listByWorkspace).toHaveBeenCalledWith({ workspaceId: "ws-1" })
    expect(mocks.countByFolder).toHaveBeenCalledWith({ workspaceId: "ws-1" })
  })

  test("merges the matching fileCount onto each folder", async () => {
    mocks.listByWorkspace.mockResolvedValue([
      { id: "folder-1", name: "A" },
      { id: "folder-2", name: "B" },
    ])
    mocks.countByFolder.mockResolvedValue([
      { folderId: "folder-1", count: 3 },
      { folderId: "folder-2", count: 0 },
    ])

    const result = await mediaLibraryService.listFolders({
      workspaceId: "ws-1",
    })

    expect(result).toEqual([
      { id: "folder-1", name: "A", fileCount: 3 },
      { id: "folder-2", name: "B", fileCount: 0 },
    ])
  })

  test("defaults fileCount to 0 for a folder missing from the grouped counts", async () => {
    mocks.listByWorkspace.mockResolvedValue([
      { id: "folder-empty", name: "Empty" },
    ])
    mocks.countByFolder.mockResolvedValue([])

    const result = await mediaLibraryService.listFolders({
      workspaceId: "ws-1",
    })

    expect(result).toEqual([
      { id: "folder-empty", name: "Empty", fileCount: 0 },
    ])
  })

  test("ignores a count row whose folder is not in the workspace list", async () => {
    mocks.listByWorkspace.mockResolvedValue([])
    mocks.countByFolder.mockResolvedValue([{ folderId: "orphan", count: 5 }])

    const result = await mediaLibraryService.listFolders({
      workspaceId: "ws-1",
    })

    expect(result).toEqual([])
  })
})

describe("mediaLibraryService.createFolder", () => {
  test("mints the id and scopes the row to the workspace", async () => {
    mocks.createFolder.mockResolvedValue({ id: "id-1" })

    await mediaLibraryService.createFolder({
      workspaceId: "ws-1",
      name: "Campaign assets",
    })

    expect(mocks.createFolder).toHaveBeenCalledWith({
      id: "id-1",
      name: "Campaign assets",
      workspaceId: "ws-1",
    })
  })
})

describe("mediaLibraryService.renameFolder", () => {
  test("scopes the rename by workspaceId so a foreign folderId matches nothing", async () => {
    await mediaLibraryService.renameFolder({
      workspaceId: "ws-1",
      folderId: "folder-1",
      name: "Renamed",
    })

    expect(mocks.renameFolder).toHaveBeenCalledWith({
      folderId: "folder-1",
      workspaceId: "ws-1",
      name: "Renamed",
    })
  })
})

describe("mediaLibraryService.moveFiles", () => {
  test("passes the target folder through", async () => {
    await mediaLibraryService.moveFiles({
      workspaceId: "ws-1",
      fileIds: ["file-1", "file-2"],
      folderId: "folder-9",
    })

    expect(mocks.moveToFolder).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      fileIds: ["file-1", "file-2"],
      folderId: "folder-9",
    })
  })

  test("normalises an omitted folderId to null so files move to the root", async () => {
    await mediaLibraryService.moveFiles({
      workspaceId: "ws-1",
      fileIds: ["file-1"],
    })

    expect(mocks.moveToFolder).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      fileIds: ["file-1"],
      folderId: null,
    })
  })
})

describe("mediaLibraryService.recordFileAccess", () => {
  test("scopes the touch by workspaceId", async () => {
    await mediaLibraryService.recordFileAccess({
      workspaceId: "ws-1",
      fileId: "file-1",
    })

    expect(mocks.touchLastAccessedAt).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      fileId: "file-1",
    })
  })
})

describe("mediaLibraryService.saveZaloImages", () => {
  const createdAt = new Date("2026-04-17T10:30:00Z")
  const workspaceId = "ws-1"
  const accountId = "za-1"
  const conversationId = "c-1"
  const target = { messageId: "m-1", attachmentId: "a-1", createdAt }
  const second = { ...target, attachmentId: "a-2" }
  const archivePath = `workspace/${workspaceId}/zalo-account/${accountId}/first.jpg`
  const secondPath = `public/space/${workspaceId}/upload/second.jpg`

  beforeEach(() => {
    mocks.resolveTarget.mockResolvedValue({
      target: { workspaceId, accountId, providerMessageId: "provider-1" },
      message: {
        id: target.messageId,
        attachments: [
          {
            ...target,
            id: target.attachmentId,
            fileType: "image",
            workspaceId,
            conversationId,
            messageCreatedAt: createdAt,
            mimeType: "image/jpeg",
            size: 1024,
            originPath: "https://example.test/first.jpg",
          },
          {
            ...second,
            id: second.attachmentId,
            fileType: "image",
            workspaceId,
            conversationId,
            messageCreatedAt: createdAt,
            mimeType: "image/jpeg",
            size: 2048,
            originPath: secondPath,
          },
        ],
      },
    })
    mocks.archive.mockImplementation(
      async ({ attachmentIds }: { attachmentIds: string[] }) =>
        attachmentIds.includes(target.attachmentId)
          ? [
              {
                reference: { role: "original", messageCreatedAt: createdAt },
                asset: {
                  kind: "image",
                  state: "stored",
                  deletionPhase: "active",
                  mimeType: "image/jpeg",
                  objectKey: archivePath,
                },
              },
            ]
          : [],
    )
    mocks.isResolvedMessageOrdinarilyVisible.mockResolvedValue(true)
    mocks.withTargetLock.mockImplementation(async (_target, fn) => fn({}))
    mocks.findByPath.mockResolvedValue(null)
    mocks.createFile.mockImplementation(async (file) => file)
  })

  test("deduplicates a repeated save and keeps the library and Inbox objects independent", async () => {
    const objects = new Set([archivePath, secondPath])
    mocks.copyObject.mockImplementation((source, destination) => {
      expect(objects.has(source)).toBe(true)
      objects.add(destination)
    })
    mocks.deleteObject.mockImplementation(async (path) => objects.delete(path))
    const input = {
      workspaceId,
      accountId,
      conversationId,
      images: [target, target],
    }
    const [item] = await mediaLibraryService.saveZaloImages(input)
    expect(item).toMatchObject({ status: "saved", fileId: "id-1" })
    expect(mocks.copyObject).toHaveBeenCalledTimes(1)

    const destination = mocks.copyObject.mock.calls[0][1] as string
    expect(
      destination.startsWith("public/space/ws-1/media-library/zalo-inbox/"),
    ).toBe(true)
    mocks.findByPath.mockResolvedValue({ id: item.fileId, path: destination })
    await expect(mediaLibraryService.saveZaloImages(input)).resolves.toEqual([
      { ...target, status: "alreadySaved", fileId: "id-1" },
    ])
    expect(mocks.copyObject).toHaveBeenCalledTimes(1)

    mocks.findById.mockResolvedValue({ id: item.fileId, path: destination })
    await mediaLibraryService.deleteFile({ workspaceId, fileId: "id-1" })
    expect(objects.has(archivePath)).toBe(true)
    expect(objects.has(destination)).toBe(false)

    mocks.findByPath.mockResolvedValue(null)
    await mediaLibraryService.saveZaloImages(input)
    objects.delete(archivePath)
    expect(objects.has(destination)).toBe(true)
  })

  test("deduplicates a saved attachment across the archive path transition", async () => {
    const input = { workspaceId, accountId, conversationId, images: [second] }
    await mediaLibraryService.saveZaloImages(input)
    const destination = mocks.copyObject.mock.calls[0][1]
    mocks.archive.mockResolvedValueOnce([
      {
        reference: { role: "original", messageCreatedAt: createdAt },
        asset: {
          kind: "image",
          state: "stored",
          deletionPhase: "active",
          mimeType: "image/jpeg",
          objectKey: archivePath,
        },
      },
    ])
    mocks.findByPath.mockImplementation(async ({ path }) =>
      path === destination ? { id: "id-1", path } : null,
    )

    await expect(
      mediaLibraryService.saveZaloImages(input),
    ).resolves.toMatchObject([{ status: "alreadySaved", fileId: "id-1" }])
    expect(mocks.copyObject).toHaveBeenCalledTimes(1)
  })

  test("preserves successful photos when one copy fails and retries only the failed photo", async () => {
    mocks.copyObject
      .mockReset()
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValue(undefined)
    const input = {
      workspaceId,
      accountId,
      conversationId,
      images: [target, second],
    }
    await expect(
      mediaLibraryService.saveZaloImages(input),
    ).resolves.toMatchObject([
      { attachmentId: target.attachmentId, status: "failed" },
      { attachmentId: second.attachmentId, status: "saved" },
    ])
    await expect(
      mediaLibraryService.saveZaloImages({ ...input, images: [target] }),
    ).resolves.toMatchObject([
      { attachmentId: target.attachmentId, status: "saved" },
    ])
    expect(mocks.copyObject.mock.calls.map(([source]) => source)).toEqual([
      archivePath,
      secondPath,
      archivePath,
    ])
  })

  test("rejects missing, cross-scope and recalled attachments before copying", async () => {
    mocks.isResolvedMessageOrdinarilyVisible.mockResolvedValue(false)
    const result = await mediaLibraryService.saveZaloImages({
      workspaceId,
      accountId,
      conversationId,
      images: [target, { ...target, attachmentId: "other-attachment" }],
    })
    expect(result.map(({ status }) => status)).toEqual([
      "unavailable",
      "unavailable",
    ])
    expect(mocks.copyObject).not.toHaveBeenCalled()
  })
})
