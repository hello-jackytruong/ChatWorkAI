import { afterEach, describe, expect, it, vi } from 'vitest';
import { access, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import {
  normalizeMediaReceipt,
  prepareMedia,
  sendMedia,
} from '../src/modules/chatbot/delivery-media.js';

const bytes = Buffer.from('89504e470d0a1a0a', 'hex');
const contentHash = createHash('sha256').update(bytes).digest('hex');
const image = (filename: string) => ({
  filename,
  kind: 'image' as const,
  mimeType: 'image/png',
  sizeBytes: bytes.length,
  minioKey: 'private/one.png',
  contentHash,
});
const pdf = Buffer.from('%PDF-fixture');
const file = {
  ...image('Bảng giá tháng 12.pdf'), kind: 'file' as const, mimeType: 'application/pdf',
  sizeBytes: pdf.length, contentHash: createHash('sha256').update(pdf).digest('hex'),
};

describe('bot media transport', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  it('makes one pinned call with all album attachments in order and no caption', async () => {
    const media = await prepareMedia('image_album', [image('two.png'), image('one.png')], async () => bytes);
    cleanups.push(media.cleanup);
    const sendMessage = vi.fn(async () => ({ message: null, attachment: [{ msgId: '205' }, { msgId: '216' }] }));
    const session = { sendMessage };
    const response = await sendMedia(session, media.paths, 'group-thread', true);
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith({ msg: '', attachments: media.paths }, 'group-thread', 1);
    expect(media.paths.map(p => basename(p))).toEqual(['two.png', 'one.png']);
    const receipt = normalizeMediaReceipt('attempt', 2, response);
    expect(receipt).toMatchObject({
      source: 'sdk',
      attemptId: 'attempt',
      expected: 2,
      attachmentIds: ['205', '216'],
      items: [{ remoteId: '205' }, { remoteId: '216' }],
    });
    expect(receipt.items.every(item => item.index === undefined)).toBe(true);
  });

  it('preserves the recipient file name and removes temporary bytes after cleanup', async () => {
    const media = await prepareMedia('file', [file], async () => pdf);
    cleanups.push(media.cleanup);
    expect(basename(media.paths[0])).toBe(file.filename);
    expect(await readFile(media.paths[0])).toEqual(pdf);
    await media.cleanup();
    await expect(access(media.paths[0])).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps exact distinct IDs through missing, duplicate or unsafe numeric IDs', () => {
    const receipt = normalizeMediaReceipt('attempt', 4, {
      message: { msgId: 'text' },
      attachment: [{ msgId: '8132345678901234567' }, null, { msgId: '8132345678901234567' }, { msgId: 8132345678901234567 }],
    });
    expect(receipt).toEqual({
      source: 'sdk',
      attemptId: 'attempt',
      expected: 4,
      textId: 'text',
      attachmentIds: ['8132345678901234567'],
      items: [{ remoteId: '8132345678901234567' }],
    });
  });

  it('does not use a text receipt as evidence for an attachment', () => {
    expect(normalizeMediaReceipt('attempt', 1, { message: { msgId: '123' } }).items).toEqual([]);
    expect(normalizeMediaReceipt('attempt', 1, { attachment: [{ msgId: '456' }] }).items)
      .toEqual([{ remoteId: '456', index: 0 }]);
  });

  it('keeps excess attachment receipt IDs for review without treating them as full confirmation', () => {
    const receipt = normalizeMediaReceipt('attempt', 2, {
      attachment: [{ msgId: '701' }, { msgId: '701' }, { msgId: '702' }],
    });
    expect(receipt.attachmentIds).toEqual(['701', '702']);
    expect(receipt.items).toEqual([]);
  });

  it('rejects unavailable and altered bytes before a path can reach the SDK', async () => {
    await expect(prepareMedia('file', [file], async () => null)).rejects.toThrow('media_object_unavailable');
    await expect(prepareMedia('file', [file], async () => Buffer.from('changed'))).rejects.toThrow('media_object_invalid');
    await expect(prepareMedia('file', [{ ...file, filename: '../private.pdf' }], async () => bytes))
      .rejects.toThrow('media_object_invalid');
  });
});
