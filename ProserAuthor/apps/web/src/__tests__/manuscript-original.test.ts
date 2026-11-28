import { crc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { manuscriptOriginal, textImportFormat } from '@/lib/publication-api';
import { createStoredZip, zipEntryNames } from '@/lib/stored-zip';

/** Read a stored ZIP's central directory back into names and exact bytes. */
function readStoredZip(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = bytes.byteLength - 22;
  expect(view.getUint32(end, true)).toBe(0x06054b50);
  const count = view.getUint16(end + 10, true);
  let position = view.getUint32(end + 16, true);
  const files: Array<{ name: string; bytes: Uint8Array; crc: number }> = [];
  for (let index = 0; index < count; index += 1) {
    expect(view.getUint32(position, true)).toBe(0x02014b50);
    expect(view.getUint16(position + 10, true)).toBe(0); // stored
    const crc = view.getUint32(position + 16, true);
    const size = view.getUint32(position + 20, true);
    const nameLength = view.getUint16(position + 28, true);
    const offset = view.getUint32(position + 42, true);
    const name = new TextDecoder().decode(
      bytes.subarray(position + 46, position + 46 + nameLength),
    );
    const local = offset + 30 + view.getUint16(offset + 26, true);
    files.push({ name, bytes: bytes.slice(local, local + size), crc });
    position += 46 + nameLength;
  }
  return files;
}
const file = (content: string | Uint8Array, name: string, relative?: string) => {
  const value = new File([content as BlobPart], name);
  if (relative) Object.defineProperty(value, 'webkitRelativePath', { value: relative });
  return value;
};
const blobBytes = async (blob: Blob) => new Uint8Array(await blob.arrayBuffer());

describe('manuscript originals', () => {
  it('stores each file byte for byte with a correct checksum and UTF-8 names', () => {
    const entries = [
      { name: '01 Café.md', bytes: new TextEncoder().encode('# Chapter 1\r\n\r\nText.') },
      { name: 'Part 2/02.txt', bytes: new Uint8Array([0xe9, 0x0a, 0x00, 0xff]) },
    ];
    const archive = createStoredZip(entries);
    const files = readStoredZip(archive);
    expect(files.map((item) => item.name)).toEqual(['01 Café.md', 'Part 2/02.txt']);
    files.forEach((item, index) => {
      expect([...item.bytes]).toEqual([...entries[index]!.bytes]);
      expect(item.crc).toBe(crc32(entries[index]!.bytes));
    });
    expect([...createStoredZip(entries)]).toEqual([...archive]);
  });
  it('refuses unsafe and duplicate names', () => {
    for (const name of ['../x.md', '/x.md', 'a\\b.md', 'a//b.md', './a.md', ''])
      expect(() => createStoredZip([{ name, bytes: new Uint8Array(1) }])).toThrow();
    expect(() =>
      createStoredZip([
        { name: 'a.md', bytes: new Uint8Array(1) },
        { name: 'a.md', bytes: new Uint8Array(1) },
      ]),
    ).toThrow(/duplicate/);
  });
  it('chooses the import format from the files', async () => {
    expect(
      ['a.md', 'b.TXT', 'c.rtf', 'd.odt', 'e.scriv.zip', 'f.zip', 'g.docx'].map((name) =>
        textImportFormat(file('x', name)),
      ),
    ).toEqual(['markdown', 'plain-text', 'rtf', 'odt', 'scrivener', 'zip', null]);
    const single = file('{\\rtf1 x}', 'novel.rtf');
    expect(await manuscriptOriginal([single])).toEqual({ format: 'rtf', body: single });
    const scrivenerZip = createStoredZip([
      { name: 'Novel.scriv/Novel.scrivx', bytes: new Uint8Array(1) },
    ]);
    expect((await manuscriptOriginal([file(scrivenerZip, 'Novel.zip')])).format).toBe('scrivener');
    const textZip = createStoredZip([{ name: '1.md', bytes: new Uint8Array(1) }]);
    expect((await manuscriptOriginal([file(textZip, 'chapters.zip')])).format).toBe(
      'manuscript-files',
    );
    // Only entry names count: ".scrivx" inside a chapter's text, or a macOS
    // resource fork, does not make a Scrivener project.
    const mentions = createStoredZip([
      { name: '1.md', bytes: new TextEncoder().encode('See Novel.scrivx for notes.') },
      { name: '__MACOSX/._Novel.scrivx', bytes: new Uint8Array(1) },
    ]);
    expect((await manuscriptOriginal([file(mentions, 'chapters.zip')])).format).toBe(
      'manuscript-files',
    );
    expect(zipEntryNames(mentions)).toEqual(['1.md', '__MACOSX/._Novel.scrivx']);
    expect(zipEntryNames(new Uint8Array([1, 2, 3]))).toBeNull();
  });
  it('packages several Markdown and text files as one exact original', async () => {
    const original = await manuscriptOriginal([file('One', '1 One.md'), file('Two', '2 Two.txt')]);
    expect(original.format).toBe('manuscript-files');
    const files = readStoredZip(await blobBytes(original.body));
    expect(files.map((item) => [item.name, new TextDecoder().decode(item.bytes)])).toEqual([
      ['1 One.md', 'One'],
      ['2 Two.txt', 'Two'],
    ]);
    await expect(manuscriptOriginal([file('x', 'a.md'), file('x', 'b.rtf')])).rejects.toThrow(
      /b\.rtf on its own/,
    );
  });
  it('packages only the binder and document text of a chosen Scrivener folder', async () => {
    const chosen = [
      file('<ScrivenerProject/>', 'Novel.scrivx', 'Novel.scriv/Novel.scrivx'),
      file('{\\rtf1 a}', 'content.rtf', 'Novel.scriv/Files/Data/AAA/content.rtf'),
      file('Synopsis', 'synopsis.txt', 'Novel.scriv/Files/Data/AAA/synopsis.txt'),
      file('png', 'image.png', 'Novel.scriv/Files/Data/BBB/content.png'),
      file('snap', 'old.rtf', 'Novel.scriv/Snapshots/AAA.snapshots/old.rtf'),
      file('{}', 'ui.xml', 'Novel.scriv/Settings/ui.xml'),
    ];
    const original = await manuscriptOriginal(chosen);
    expect(original.format).toBe('scrivener');
    expect(readStoredZip(await blobBytes(original.body)).map((item) => item.name)).toEqual([
      'Novel.scriv/Novel.scrivx',
      'Novel.scriv/Files/Data/AAA/content.rtf',
      'Novel.scriv/Files/Data/AAA/synopsis.txt',
    ]);
    await expect(
      manuscriptOriginal([file('x', 'content.rtf', 'Other.scriv/Files/Data/A/content.rtf')]),
    ).rejects.toThrow(/not a Scrivener project/);
  });
});
