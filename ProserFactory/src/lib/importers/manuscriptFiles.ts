import { DocumentError } from '@/documents/errors';
import { readZipBuffer, ZipReadError } from '@/lib/zipArchive';
import type { ManuscriptAct, ManuscriptChapter, ManuscriptScene } from './legacyManuscript';
import { parsePlainManuscript, type PlainManuscript, type PlainManuscriptFormat } from './plainManuscript';
import { MAX_ACTS, MAX_CHAPTERS_PER_ACT } from './richText';

const MAX_FILES = 2000;
export type FileScene = ManuscriptScene & { sourceFormat: PlainManuscriptFormat };
export type FileChapter = Omit<ManuscriptChapter, 'scenes'> & { scenes: FileScene[] };
export type FileAct = Omit<ManuscriptAct, 'chapters'> & { chapters: FileChapter[] };
export interface ManuscriptFiles {
  title: string;
  byline: string | null;
  acts: FileAct[];
  fileNames: string[];
  formats: PlainManuscriptFormat[];
  unconvertedFiles: string[];
  emptyFiles: string[];
  /** Totals over every converted file, for the conversion report. */
  details: Pick<PlainManuscript, 'sceneBreakCount' | 'demotedHeadingCount' | 'frontmatterRemoved'> & { legacyEncodingFiles: number; lineParagraphFiles: number };
}

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
const formatOf = (name: string): PlainManuscriptFormat | null => /\.(md|markdown|mdown|mkd)$/i.test(name) ? 'markdown' : /\.(txt|text)$/i.test(name) ? 'plain-text' : null;
const ignored = (name: string) => name.startsWith('__MACOSX/') || name.split('/').some((part) => part.startsWith('.')) || /(?:^|\/)(?:Thumbs\.db|desktop\.ini)$/i.test(name);
/** "01 - The Gate.md" names the chapter "The Gate". */
export function titleFromFileName(name: string) {
  const stem = name.split('/').at(-1)!.replace(/\.[^.]+$/, '');
  const cleaned = stem.replace(/^\s*\d+\s*(?:[-_.):]\s*)*/, '').replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();
  return (cleaned || stem.replace(/[_]+/g, ' ').trim() || 'Untitled chapter').slice(0, 500);
}

/** Map a ZIP of Markdown and text files, one or several chapters per file,
 * to a manuscript. Files are read in natural name order ("2" before "10");
 * a top-level folder is a part. A file without chapter headings is one
 * chapter named after the file; a file with headings contributes each of
 * its chapters, as a single-file import would. */
export async function parseManuscriptFiles(bytes: Uint8Array, fallbackTitle: string): Promise<ManuscriptFiles> {
  const names: string[] = [];
  let files: Map<string, Buffer>;
  try {
    files = await readZipBuffer(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), {
      maxEntries: MAX_FILES * 2, maxEntryBytes: 32 * 1024 * 1024, maxTotalBytes: 64 * 1024 * 1024,
      include: (name) => { names.push(name); return !ignored(name) && formatOf(name) !== null; },
    });
  } catch (error) {
    if (error instanceof ZipReadError) throw new DocumentError('DOCUMENT_IMPORT_INVALID', `The file is not a readable ZIP of manuscript files: ${error.message} The original remains preserved.`, 422);
    throw error;
  }
  const sources = [...files.keys()].sort((a, b) => collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0));
  if (!sources.length) throw new DocumentError('DOCUMENT_IMPORT_EMPTY', 'The archive holds no Markdown (.md) or text (.txt) files. The original remains preserved.', 422);
  if (sources.length > MAX_FILES) throw new DocumentError('DOCUMENT_IMPORT_TOO_LARGE', `The archive holds more than ${MAX_FILES} manuscript files.`, 422);
  // A single folder around every file (a zipped "Novel" folder) is not a part.
  const first = sources[0].split('/');
  const shared = first.length > 1 && sources.every((name) => name.startsWith(`${first[0]}/`)) ? `${first[0]}/` : '';
  const acts: FileAct[] = [];
  let act: FileAct | null = null; let folder: string | null = null;
  const details: ManuscriptFiles['details'] = { sceneBreakCount: 0, demotedHeadingCount: 0, frontmatterRemoved: false, legacyEncodingFiles: 0, lineParagraphFiles: 0 };
  const emptyFiles: string[] = []; const formats = new Set<PlainManuscriptFormat>();
  const startAct = (title: string) => { act = { number: acts.length + 1, title: title.slice(0, 500), chapters: [] }; acts.push(act); };
  const addChapter = (chapter: FileChapter) => {
    if (!act) startAct('Imported Manuscript');
    if (act!.chapters.length >= MAX_CHAPTERS_PER_ACT) startAct(`${act!.title.replace(/ \(continued \d+\)$/, '')} (continued ${acts.length + 1})`);
    act!.chapters.push({ ...chapter, number: act!.chapters.length + 1 });
  };
  for (const name of sources) {
    const relative = name.slice(shared.length);
    const segments = relative.split('/');
    const nextFolder = segments.length > 1 ? segments[0] : null;
    if (nextFolder !== folder) { folder = nextFolder; startAct(nextFolder ? titleFromFileName(`${nextFolder}.dir`) : 'Imported Manuscript'); }
    const format = formatOf(name)!;
    const fileTitle = titleFromFileName(relative);
    let parsed: PlainManuscript;
    try { parsed = parsePlainManuscript(files.get(name)!, format, fileTitle); }
    catch (error) {
      if (error instanceof DocumentError && error.code === 'DOCUMENT_IMPORT_EMPTY') { emptyFiles.push(relative); continue; }
      if (error instanceof DocumentError) throw new DocumentError(error.code, `${relative}: ${error.message}`, error.status);
      throw error;
    }
    formats.add(format);
    details.sceneBreakCount += parsed.sceneBreakCount; details.demotedHeadingCount += parsed.demotedHeadingCount;
    details.frontmatterRemoved ||= parsed.frontmatterRemoved;
    if (parsed.encoding === 'windows-1252') details.legacyEncodingFiles += 1;
    if (parsed.paragraphMode === 'line') details.lineParagraphFiles += 1;
    const named = (title: string) => title === 'Imported Chapter' ? parsed.title !== fileTitle ? parsed.title : fileTitle : title;
    for (const fileAct of parsed.acts) {
      // A file's own part headings start parts; its default act does not.
      if (!/^Imported Manuscript(?: \(continued \d+\))?$/.test(fileAct.title)) startAct(fileAct.title);
      for (const chapter of fileAct.chapters) {
        const title = named(chapter.title);
        addChapter({ ...chapter, title, scenes: chapter.scenes.map((scene) => ({ ...scene, outline: `Imported manuscript content for ${title}.`, sourceFormat: format })) });
      }
    }
  }
  const filled = acts.filter((item) => item.chapters.length);
  if (!filled.length) throw new DocumentError('DOCUMENT_IMPORT_EMPTY', 'The manuscript files contain no text. The original remains preserved.', 422);
  if (filled.length > MAX_ACTS) throw new DocumentError('DOCUMENT_IMPORT_TOO_LARGE', `The manuscript has more than ${MAX_ACTS} parts. Merge some folders or parts and import again.`, 422);
  filled.forEach((item, index) => { item.number = index + 1; });
  const unconvertedFiles = names.filter((name) => !name.endsWith('/') && !files.has(name) && !ignored(name)).map((name) => name.slice(name.startsWith(shared) ? shared.length : 0));
  return { title: shared ? titleFromFileName(`${shared.slice(0, -1)}.dir`) : fallbackTitle, byline: null, acts: filled, fileNames: sources.map((name) => name.slice(shared.length)), formats: [...formats], unconvertedFiles, emptyFiles, details };
}
