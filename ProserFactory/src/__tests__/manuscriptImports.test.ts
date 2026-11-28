import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { createZipBuffer, type ZipEntry } from '@/lib/zipArchive';
import { parseRtf } from '@/lib/importers/rtf';
import { parseOdt, walkXml } from '@/lib/importers/odt';
import { parseScrivener } from '@/lib/importers/scrivener';
import { parseManuscriptFiles, titleFromFileName } from '@/lib/importers/manuscriptFiles';
import { parseManuscriptImport } from '@/lib/importers/manuscriptImports';
import { buildRichManuscript, documentFromRichParagraphs, paragraphText, TextBudget, type RichAct, type RichParagraph } from '@/lib/importers/richText';
import { validateDocument } from '@/documents/validation';

const fixtures = join(__dirname, 'fixtures', 'manuscript-imports');
const fixture = (name: string) => readFileSync(join(fixtures, name));
function walk(directory: string, root = directory): ZipEntry[] {
  return readdirSync(directory).sort().flatMap((name) => {
    const path = join(directory, name);
    return statSync(path).isDirectory() ? walk(path, root) : [{ name: relative(root, path).split('\\').join('/'), content: readFileSync(path) }];
  });
}
const odtFixture = () => createZipBuffer(walk(join(fixtures, 'glass-orchard.odt.d')).sort((a, b) => (a.name === 'mimetype' ? -1 : b.name === 'mimetype' ? 1 : 0)).map((entry) => entry.name === 'mimetype' ? { ...entry, store: true } : entry));
const scrivFixture = (prefix = 'Copper Kettle.scriv/') => createZipBuffer(walk(join(fixtures, 'Copper Kettle.scriv')).map((entry) => ({ ...entry, name: prefix + entry.name })));
const outline = (acts: RichAct[] | Array<{ title: string; chapters: Array<{ title: string; scenes: Array<{ prose: string }> }> }>) => acts.map((act) => ({ act: act.title, chapters: act.chapters.map((chapter) => ({ title: chapter.title, scenes: chapter.scenes.map((scene) => scene.prose) })) }));
const styled = (paragraph: RichParagraph) => paragraph.runs.map((run) => `${run.style.bold ? 'B' : ''}${run.style.italic ? 'I' : ''}${run.style.underline ? 'U' : ''}${run.style.strikeout ? 'S' : ''}:${run.text}`);

/** A ZIP whose local and central entries name an arbitrary path, as hostile
 * archives do; yazl refuses to write such names. */
function rawZip(entries: Array<{ name: string; content: Buffer }>): Buffer {
  const locals: Buffer[] = []; const centrals: Buffer[] = []; let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = deflateRawSync(entry.content);
    const crc = crc32(entry.content);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(8, 8); local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(entry.content.length, 22); local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x0800, 8); central.writeUInt16LE(8, 10); central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(entry.content.length, 24); central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, name, data); centrals.push(central, name); offset += 30 + name.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
function crc32(bytes: Buffer) {
  let crc = 0xFFFFFFFF;
  for (const byte of bytes) { crc ^= byte; for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xEDB88320 : crc >>> 1; }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

describe('RTF manuscripts', () => {
  test('Word-style RTF: heading styles start chapters, the Title style names the book, styles and code pages are read', () => {
    const parsed = parseRtf(fixture('word-heading-styles.rtf'));
    expect(parsed).toMatchObject({ title: 'The Lighthouse Keeper', author: 'A. Writer', codepage: 'windows-1252' });
    expect(parsed.stats).toMatchObject({ footnotes: 1, images: 1, tables: 1, hiddenRuns: 1, deletedRuns: 1, unsupportedCodepage: null });
    const manuscript = buildRichManuscript(parsed.paragraphs, 'Fallback');
    expect(manuscript).toMatchObject({ title: 'The Lighthouse Keeper', structure: 'headings', sceneBreakCount: 1, demotedHeadingCount: 1 });
    expect(outline(manuscript.acts)).toEqual([{ act: 'Imported Manuscript', chapters: [
      { title: 'Chapter One', scenes: ['It was a dark and stormy night. \u201CHello,\u201D she said.\n\nCaf\u00E9 au lait\u2014and more.', 'Second scene with underlined and struck words.\n\nA subheading\n\nVisible. Kept.\n\nlink text'] },
      { title: 'Chapter Two', scenes: ['\u041F\u0440\u0438\u0432\u0435\u0442\n\nCell A\n\nCell B\n\nLine one\nline two'] },
    ] }]);
    const [first, second] = manuscript.acts[0].chapters[0].scenes;
    expect(styled(first.blocks[0])).toEqual([':It was a ', 'I:dark', ': and ', 'B:stormy', ': night. \u201CHello,\u201D she said.']);
    expect(styled(second.blocks[0])).toEqual([':Second scene with ', 'U:underlined', ': and ', 'S:struck', ': words.']);
    // Footnote, picture data, hidden and deleted text and field codes never reach prose.
    expect(JSON.stringify(manuscript)).not.toMatch(/Footnote text|89504e47|hidden note|removed words|HYPERLINK|Times New Roman|Example/);
  });
  test('Cocoa RTF (TextEdit, Scrivener): backslash-newline paragraphs, unicode escapes and chapter lines', () => {
    const manuscript = buildRichManuscript(parseRtf(fixture('cocoa-textedit.rtf')).paragraphs, 'Fallback');
    expect(manuscript).toMatchObject({ title: 'Fallback', structure: 'chapter-lines', sceneBreakCount: 1 });
    expect(outline(manuscript.acts)).toEqual([{ act: 'Imported Manuscript', chapters: [
      { title: 'Chapter 1', scenes: ['The door opened. \u201CWho\u2019s there?\u201D asked Mara.\n\nItalic thoughts ended.', 'Next scene.'] },
      { title: 'Chapter 2: The Road', scenes: ['On the road.'] },
    ] }]);
    expect(styled(manuscript.acts[0].chapters[0].scenes[0].blocks[1])).toEqual(['I:Italic thoughts', ': ended.']);
  });
  test('unicode skip counts, surrogate pairs, \\bin data and lone surrogates', () => {
    const source = '{\\rtf1\\ansi\\uc2 A\\u20320\\\'c4\\\'e3B \\uc1\\u-10179\\u-8704?C{\\*\\unknown skipped}\\bin4 \x00\x01\x02\x03D\\u-10179?E\\par}';
    expect(paragraphText(parseRtf(Buffer.from(source, 'latin1')).paragraphs[0])).toBe('A\u4F60B \uD83D\uDE00CD\uFFFDE');
  });
  test('rejects non-RTF input and hostile nesting without reading it', () => {
    expect(() => parseRtf(Buffer.from('plain text'))).toThrow(expect.objectContaining({ code: 'DOCUMENT_IMPORT_INVALID' }));
    expect(() => parseRtf(Buffer.from(`{\\rtf1 ${'{'.repeat(5000)}x${'}'.repeat(5000)}}`))).toThrow(expect.objectContaining({ code: 'DOCUMENT_IMPORT_INVALID' }));
  });
  test('the import report lists what RTF conversion leaves out', async () => {
    const result = await parseManuscriptImport(fixture('word-heading-styles.rtf'), 'rtf', 'Fallback');
    expect(result).toMatchObject({ codec: 'proser-rich-manuscript', structure: 'headings', encoding: 'windows-1252' });
    expect(result.losses.map((loss) => [loss.code, loss.count])).toEqual(expect.arrayContaining([['RICH_HEADING_MAPPING', undefined], ['RICH_TEXT_STYLE_SUBSET', undefined], ['FOOTNOTES_NOT_IMPORTED', 1], ['IMAGES_NOT_IMPORTED', 1], ['TABLES_FLATTENED', 1], ['HIDDEN_TEXT_NOT_IMPORTED', 1], ['TRACKED_DELETIONS_APPLIED', 1], ['SCENE_BREAK_MARKERS', 1], ['SUBHEADINGS_AS_PARAGRAPHS', 1]]));
    expect(new Set(result.losses.map((loss) => loss.code)).size).toBe(result.losses.length);
  });
});

describe('OpenDocument text manuscripts', () => {
  test('headings map to parts and chapters; spans, paragraph styles and spacing are read', async () => {
    const parsed = await parseOdt(await odtFixture());
    expect(parsed.title).toBe('The Glass Orchard (metadata)');
    expect(parsed.stats).toMatchObject({ footnotes: 1, images: 1, objects: 0, tables: 1, comments: 1, listItems: 1, links: 1, indexes: 1 });
    const manuscript = buildRichManuscript(parsed.paragraphs, parsed.title!);
    expect(manuscript).toMatchObject({ title: 'The Glass Orchard', structure: 'headings', sceneBreakCount: 1 });
    expect(outline(manuscript.acts)).toEqual([
      { act: 'Part One', chapters: [
        { title: 'Chapter One', scenes: ['She ran fast,  faster than ever.\n\nBold paragraph\nsecond line', 'Item one\n\nAfter the picture, a link and under struck.\n\nCell text'] },
        { title: 'Chapter Two', scenes: ['Entities & \u2014 done.'] },
      ] },
      { act: 'Part Two', chapters: [{ title: 'Chapter Three', scenes: ['The end.'] }] },
    ]);
    const scenes = manuscript.acts[0].chapters[0].scenes;
    expect(styled(scenes[0].blocks[0])).toEqual([':She ran ', 'I:fast', ':,  faster than ', 'I:ever', ':.']);
    expect(styled(scenes[0].blocks[1])).toEqual(['B:Bold paragraph\nsecond line']);
    expect(styled(scenes[1].blocks[1])).toEqual([':After the picture, a link and ', 'U:under', ': ', 'S:struck', ':.']);
    expect(JSON.stringify(manuscript)).not.toMatch(/A note|Cut this|Editor|orchard\.png|Chapter One\s*1/);
    const document = validateDocument(documentFromRichParagraphs(scenes[0].blocks, (() => { let id = 0; return () => `id-${++id}`; })()));
    expect(document.blocks).toHaveLength(2);
  });
  test('refuses document types and entities: no expansion, no external fetch', async () => {
    const hostile = (content: string) => createZipBuffer([{ name: 'mimetype', content: 'application/vnd.oasis.opendocument.text', store: true }, { name: 'content.xml', content }]);
    const body = '<office:body><office:text><text:p>&lol9;</text:p></office:text></office:body>';
    const laughs = `<?xml version="1.0"?><!DOCTYPE x [<!ENTITY lol "lol"><!ENTITY lol9 "&lol;&lol;&lol;&lol;">]><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">${body}</office:document-content>`;
    await expect(parseOdt(await hostile(laughs))).rejects.toMatchObject({ code: 'DOCUMENT_IMPORT_INVALID' });
    const external = '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY ext SYSTEM "file:///etc/passwd">]><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text><text:p>&ext;</text:p></office:text></office:body></office:document-content>';
    await expect(parseOdt(await hostile(external))).rejects.toMatchObject({ code: 'DOCUMENT_IMPORT_INVALID' });
    const undeclared = '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text><text:p>&custom;</text:p></office:text></office:body></office:document-content>';
    await expect(parseOdt(await hostile(undeclared))).rejects.toMatchObject({ code: 'DOCUMENT_IMPORT_INVALID' });
  });
  test('refuses traversal names, expansion bombs, encrypted packages and other OpenDocument types', async () => {
    await expect(parseOdt(rawZip([{ name: '../content.xml', content: Buffer.from('<x/>') }]))).rejects.toMatchObject({ code: 'DOCUMENT_IMPORT_INVALID' });
    await expect(parseOdt(rawZip([{ name: 'content.xml', content: Buffer.alloc(8 * 1024 * 1024, 0x20) }]))).rejects.toMatchObject({ code: 'DOCUMENT_IMPORT_INVALID' });
    await expect(parseOdt(await createZipBuffer([{ name: 'mimetype', content: 'application/vnd.oasis.opendocument.spreadsheet', store: true }, { name: 'content.xml', content: '<x/>' }]))).rejects.toMatchObject({ code: 'DOCUMENT_IMPORT_INVALID', message: expect.stringContaining('not a text document') });
    await expect(parseOdt(await createZipBuffer([{ name: 'mimetype', content: 'application/vnd.oasis.opendocument.text', store: true }, { name: 'content.xml', content: 'garbage' }, { name: 'META-INF/manifest.xml', content: '<manifest:encryption-data/>' }]))).rejects.toMatchObject({ message: expect.stringContaining('password-protected') });
    await expect(parseOdt(Buffer.from('not a zip'))).rejects.toMatchObject({ code: 'DOCUMENT_IMPORT_INVALID' });
  });
});

describe('Scrivener projects', () => {
  test('the Draft binder maps to parts, chapters and scenes; other folders and excluded items stay out', async () => {
    const manuscript = await parseScrivener(await scrivFixture(), 'Fallback');
    expect(manuscript.title).toBe('Copper Kettle');
    expect(outline(manuscript.acts)).toEqual([
      { act: 'Imported Manuscript', chapters: [{ title: 'Prologue', scenes: ['The lighthouse had been dark for nine years.\n\nNobody in the valley spoke of it.'] }] },
      { act: 'Part One: The Coast', chapters: [
        { title: 'Chapter 1: Arrival', scenes: ['The train shuddered into the station at midnight. Mara pressed her face to the glass and saw nothing at all.\n\nChapter 9\n\nShe waited.', 'On the platform a man held up a lantern. \u201CYou\u2019re late,\u201D he said.'] },
        { title: 'Chapter 2', scenes: ['The old house smelled of salt and cedar.'] },
        { title: 'Epilogue', scenes: [''] },
      ] },
    ]);
    expect(manuscript.stats).toMatchObject({ excludedFromCompile: 1, nonTextItems: 1, flattenedFolders: 1, emptyDocuments: 1, synopses: 1 });
    expect(manuscript.acts[1].chapters[0].scenes[0].summary).toBe('Mara arrives by the night train.');
    expect(JSON.stringify(manuscript)).not.toMatch(/timeline|High tide|snapshot/);
    expect(manuscript.acts[1].chapters[1].scenes[0].blocks[0].runs.map((run) => [run.text, !!run.style.bold])).toEqual([['The old house smelled of salt and ', false], ['cedar', true], ['.', false]]);
  });
  test('a project zipped without its folder, and Scrivener 2 numbered documents', async () => {
    expect((await parseScrivener(await scrivFixture(''), 'Fallback')).acts).toHaveLength(2);
    expect((await parseScrivener(await scrivFixture('Backups/Copper Kettle.scriv/'), 'Fallback')).title).toBe('Copper Kettle');
    const binder = '<?xml version="1.0" encoding="UTF-8"?><ScrivenerProject Version="1.0"><Binder><BinderItem ID="0" Type="DraftFolder"><Title>Draft</Title><Children><BinderItem ID="3" Type="Text"><Title>One</Title></BinderItem><BinderItem ID="4" Type="Text"><Title>Two</Title></BinderItem></Children></BinderItem></Binder></ScrivenerProject>';
    const legacy = await createZipBuffer([{ name: 'Old.scriv/project.scrivx', content: binder }, { name: 'Old.scriv/Files/Docs/3.rtf', content: '{\\rtf1\\ansi First.\\par}' }, { name: 'Old.scriv/Files/Docs/4.rtf', content: '{\\rtf1\\ansi Second.\\par}' }, { name: 'Old.scriv/Files/Docs/4_synopsis.txt', content: 'The second.' }]);
    const manuscript = await parseScrivener(legacy, 'Fallback');
    expect(manuscript.title).toBe('Old');
    expect(outline(manuscript.acts)).toEqual([{ act: 'Imported Manuscript', chapters: [{ title: 'One', scenes: ['First.'] }, { title: 'Two', scenes: ['Second.'] }] }]);
    expect(manuscript.acts[0].chapters[1].scenes[0].summary).toBe('The second.');
  });
  test('binder keys never select paths outside the project; hostile archives are refused', async () => {
    const binder = (key: string) => `<ScrivenerProject><Binder><BinderItem UUID="00000000-0000-4000-8000-000000000001" Type="DraftFolder"><Children><BinderItem UUID="${key}" Type="Text"><Title>Escape</Title></BinderItem><BinderItem UUID="00000000-0000-4000-8000-000000000002" Type="Text"><Title>Real</Title></BinderItem></Children></BinderItem></Binder></ScrivenerProject>`;
    const archive = await createZipBuffer([{ name: 'P.scriv/P.scrivx', content: binder('../../secret') }, { name: 'secret/content.rtf', content: '{\\rtf1 leaked\\par}' }, { name: 'P.scriv/Files/Data/00000000-0000-4000-8000-000000000002/content.rtf', content: '{\\rtf1 Real text.\\par}' }]);
    const manuscript = await parseScrivener(archive, 'Fallback');
    expect(JSON.stringify(manuscript)).not.toContain('leaked');
    expect(outline(manuscript.acts)[0].chapters).toEqual([{ title: 'Escape', scenes: [''] }, { title: 'Real', scenes: ['Real text.'] }]);
    await expect(parseScrivener(rawZip([{ name: 'P.scriv/../../evil.scrivx', content: Buffer.from('<x/>') }]), 'Fallback')).rejects.toMatchObject({ code: 'DOCUMENT_IMPORT_INVALID' });
    await expect(parseScrivener(await createZipBuffer([{ name: 'a.txt', content: 'x' }]), 'Fallback')).rejects.toMatchObject({ message: expect.stringContaining('no Scrivener project') });
    await expect(parseScrivener(await createZipBuffer([{ name: 'A.scriv/A.scrivx', content: '<x/>' }, { name: 'B.scriv/B.scrivx', content: '<x/>' }]), 'Fallback')).rejects.toMatchObject({ message: expect.stringContaining('more than one') });
    await expect(parseScrivener(await createZipBuffer([{ name: 'A.scriv/A.scrivx', content: '<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><ScrivenerProject><Binder>&e;</Binder></ScrivenerProject>' }]), 'Fallback')).rejects.toMatchObject({ code: 'DOCUMENT_IMPORT_INVALID' });
  });
  test('research files and pictures in the archive are never decompressed', async () => {
    // A highly compressible research file beyond the per-entry ratio bound
    // would fail the archive if it were read.
    const withResearch = rawZip([...walk(join(fixtures, 'Copper Kettle.scriv')).map((entry) => ({ name: `Copper Kettle.scriv/${entry.name}`, content: entry.content as Buffer })), { name: 'Copper Kettle.scriv/Files/Data/00000000-0000-4000-8000-00000000000e/research.pdf', content: Buffer.alloc(40 * 1024 * 1024, 0) }]);
    expect(withResearch.length).toBeLessThan(1024 * 1024);
    await expect(parseScrivener(withResearch, 'Fallback')).resolves.toMatchObject({ title: 'Copper Kettle' });
  });
});

describe('several Markdown and text files', () => {
  test('files map to chapters in natural order; folders are parts; headings inside files still start chapters', async () => {
    const archive = await createZipBuffer([
      { name: 'Novel/Part 1/10 - The Return.md', content: 'She came *home*.' },
      { name: 'Novel/Part 1/2_The_Gate.txt', content: 'Plain *text*.\n\n* * *\n\nLater.' },
      { name: 'Novel/Part 1/1 Opening.md', content: '# Chapter 1\n\nOne.\n\n# Chapter 2\n\nTwo.' },
      { name: 'Novel/Part 2/01.md', content: '' },
      { name: 'Novel/Part 2/02 Ending.md', content: 'The end.' },
      { name: 'Novel/cover.png', content: Buffer.from([0x89, 0x50]) },
      { name: 'Novel/.DS_Store', content: 'x' },
      { name: '__MACOSX/Novel/._1 Opening.md', content: 'x' },
    ]);
    const parsed = await parseManuscriptFiles(archive, 'Fallback');
    expect(parsed).toMatchObject({ title: 'Novel', emptyFiles: ['Part 2/01.md'], unconvertedFiles: ['cover.png'], fileNames: ['Part 1/1 Opening.md', 'Part 1/2_The_Gate.txt', 'Part 1/10 - The Return.md', 'Part 2/01.md', 'Part 2/02 Ending.md'] });
    expect(parsed.details.sceneBreakCount).toBe(1);
    expect(outline(parsed.acts)).toEqual([
      { act: 'Part 1', chapters: [{ title: 'Chapter 1', scenes: ['One.'] }, { title: 'Chapter 2', scenes: ['Two.'] }, { title: 'The Gate', scenes: ['Plain *text*.', 'Later.'] }, { title: 'The Return', scenes: ['She came *home*.'] }] },
      { act: 'Part 2', chapters: [{ title: 'Ending', scenes: ['The end.'] }] },
    ]);
    expect(parsed.acts[0].chapters.map((chapter) => chapter.scenes[0].sourceFormat)).toEqual(['markdown', 'markdown', 'plain-text', 'markdown']);
    const report = await parseManuscriptImport(archive, 'manuscript-files', 'Fallback');
    expect(report.losses.map((loss) => loss.code)).toEqual(expect.arrayContaining(['MANUSCRIPT_FILES_MAPPING', 'PLAIN_HEADING_MAPPING', 'PLAIN_HEADING_MAPPING_TEXT_FILES', 'EMPTY_FILES_SKIPPED', 'UNCONVERTED_SOURCE_FILES']));
    expect(new Set(report.losses.map((loss) => loss.code)).size).toBe(report.losses.length);
  });
  test('file names become chapter titles without their ordering numbers', () => {
    expect(['01 - The Gate.md', '2_The_Gate.txt', 'chapter-03.md', '007.md', 'Chapter 4.txt'].map(titleFromFileName)).toEqual(['The Gate', 'The Gate', 'chapter-03', '007', 'Chapter 4']);
  });
  test('refuses archives with no manuscript files, traversal names and expansion bombs', async () => {
    await expect(parseManuscriptFiles(await createZipBuffer([{ name: 'a.png', content: 'x' }]), 'F')).rejects.toMatchObject({ code: 'DOCUMENT_IMPORT_EMPTY' });
    await expect(parseManuscriptFiles(rawZip([{ name: '../../chapter.md', content: Buffer.from('x') }]), 'F')).rejects.toMatchObject({ code: 'DOCUMENT_IMPORT_INVALID' });
    await expect(parseManuscriptFiles(rawZip([{ name: 'chapter.md', content: Buffer.alloc(16 * 1024 * 1024, 0x61) }]), 'F')).rejects.toMatchObject({ code: 'DOCUMENT_IMPORT_INVALID' });
  });
});

// Regression tests for amplification found in review: small inputs must not
// expand into gigabytes or minutes of work inside the API request.
describe('bounded parsing of hostile manuscripts', () => {
  const odt = (body: string) => createZipBuffer([{ name: 'mimetype', content: 'application/vnd.oasis.opendocument.text', store: true }, { name: 'content.xml', content: `<?xml version="1.0"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text>${body}</office:text></office:body></office:document-content>` }]);
  const tooLarge = expect.objectContaining({ code: 'DOCUMENT_IMPORT_TOO_LARGE', status: 422 });
  test('ODT repeated spaces are clamped and bounded per paragraph and per import', async () => {
    const clamped = await parseOdt(await odt('<text:p>a<text:s text:c="1000000"/>b</text:p>'));
    expect(paragraphText(clamped.paragraphs[0])).toBe(`a${' '.repeat(100)}b`);
    const started = Date.now();
    await expect(parseOdt(await odt(`<text:p>${'<text:s text:c="100"/>'.repeat(11_000)}</text:p>`))).rejects.toEqual(tooLarge);
    await expect(parseOdt(await odt(`<text:p>${'<text:s text:c="100"/>'.repeat(50)}</text:p>`.repeat(10)), new TextBudget(20_000))).rejects.toEqual(tooLarge);
    await expect(parseOdt(await odt(`<text:p>${'<text:span text:style-name="x">a</text:span><text:span text:style-name="y">b</text:span>'.repeat(10)}</text:p>`))).resolves.toBeTruthy();
    expect(Date.now() - started).toBeLessThan(10_000);
  });
  test('RTF escaped bytes, style changes and total text are bounded', () => {
    expect(() => parseRtf(Buffer.from(`{\\rtf1\\ansi ${"\\'41".repeat(1_100_000)}}`))).toThrow(tooLarge);
    expect(() => parseRtf(Buffer.from(`{\\rtf1\\ansi ${'{\\b x}y'.repeat(20_001)}\\par}`))).toThrow(tooLarge);
    expect(() => parseRtf(Buffer.from(`{\\rtf1\\ansi ${'abcdefghij\\par '.repeat(5_000)}}`), new TextBudget(20_000))).toThrow(tooLarge);
    expect(parseRtf(Buffer.from(`{\\rtf1\\ansi ${"\\'41".repeat(1_000)}\\par}`)).paragraphs[0].runs[0].text).toBe('A'.repeat(1_000));
  });
  test('RTF control characters are removed and \\bin lengths cannot overrun', () => {
    const parsed = parseRtf(Buffer.from('{\\rtf1\\ansi{\\info{\\title A\\u0 B\\u7 C}}\\uc0 x\\u0 y\\u8238 z\\par\\bin2000000000 }'));
    expect(parsed.title).toBe('ABC');
    expect(parsed.paragraphs.map(paragraphText)).toEqual(['xy\u202Ez']);
  });
  test('XML document types, undeclared entities and control character references are refused', () => {
    for (const xml of ['<!DOCTYPE a [<!ENTITY x "boom">]><a>&x;</a>', '<a>&x;</a>', '<a>&#1;&#x0;</a>', '<a>x</a><!DOCTYPE a>']) expect(() => walkXml(xml, { text: () => undefined })).toThrow();
  });
  const scrivener = (children: string, files: Array<{ name: string; content: string }> = []) => createZipBuffer([{ name: 'P.scriv/P.scrivx', content: `<ScrivenerProject><Binder><BinderItem UUID="00000000-0000-4000-8000-000000000000" Type="DraftFolder"><Children>${children}</Children></BinderItem></Binder></ScrivenerProject>` }, ...files]);
  const key = (index: number) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`;
  test('a Scrivener binder that names one document many times is refused before any document is read', async () => {
    const shared = key(0);
    const items = Array.from({ length: 2_000 }, (_, index) => `<BinderItem UUID="${shared}" Type="Text"><Title>S${index}</Title></BinderItem>`).join('');
    const started = Date.now();
    await expect(parseScrivener(await scrivener(`<BinderItem UUID="${key(9999)}" Type="Folder"><Title>C</Title><Children>${items}</Children></BinderItem>`, [{ name: `P.scriv/Files/Data/${shared}/content.rtf`, content: `{\\rtf1\\ansi ${'word '.repeat(3_000)}\\par}` }]), 'F')).rejects.toMatchObject({ code: 'DOCUMENT_IMPORT_INVALID', message: expect.stringContaining('same document more than once') });
    expect(Date.now() - started).toBeLessThan(5_000);
  });
  test('Scrivener scene, part and document caps stop while the binder is read', async () => {
    const texts = (count: number, offset = 0) => Array.from({ length: count }, (_, index) => `<BinderItem UUID="${key(offset + index)}" Type="Text"><Title>S</Title></BinderItem>`).join('');
    await expect(parseScrivener(await scrivener(`<BinderItem UUID="${key(50_000)}" Type="Folder"><Title>Big</Title><Children>${texts(101)}</Children></BinderItem>`), 'F')).rejects.toMatchObject({ code: 'DOCUMENT_IMPORT_TOO_LARGE', message: expect.stringContaining('more than 100 scenes') });
    const parts = Array.from({ length: 21 }, (_, index) => `<BinderItem UUID="${key(60_000 + index)}" Type="Folder"><Title>Part ${index}</Title><Children><BinderItem UUID="${key(61_000 + index)}" Type="Folder"><Title>C</Title></BinderItem></Children></BinderItem>`).join('');
    await expect(parseScrivener(await scrivener(parts), 'F')).rejects.toMatchObject({ code: 'DOCUMENT_IMPORT_TOO_LARGE', message: expect.stringContaining('more than 20 parts') });
    const chapters = Array.from({ length: 101 }, (_, chapter) => `<BinderItem UUID="${key(70_000 + chapter)}" Type="Folder"><Title>C${chapter}</Title><Children>${texts(100, chapter * 100)}</Children></BinderItem>`).join('');
    await expect(parseScrivener(await scrivener(chapters), 'F')).rejects.toMatchObject({ code: 'DOCUMENT_IMPORT_TOO_LARGE', message: expect.stringContaining('more than 10000 documents') });
  });
});
