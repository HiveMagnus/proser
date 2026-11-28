import type { ManuscriptAct } from './legacyManuscript';
import { parseManuscriptFiles, type FileAct } from './manuscriptFiles';
import { parseOdt, type OdtStats } from './odt';
import { parsePlainManuscript, type PlainManuscriptFormat } from './plainManuscript';
import { buildRichManuscript, type RichAct } from './richText';
import { parseRtf, type RtfStats } from './rtf';
import { parseScrivener, type ScrivenerStats } from './scrivener';

/** Manuscript formats imported through the append pipeline besides the
 * legacy bundle and single Markdown or text files. */
export type ManuscriptArchiveFormat = 'odt' | 'rtf' | 'scrivener' | 'manuscript-files';
export const manuscriptArchiveFormats: readonly ManuscriptArchiveFormat[] = ['odt', 'rtf', 'scrivener', 'manuscript-files'];

export interface Loss { code: string; message: string; count?: number; fileNames?: string[] }
export interface ParsedManuscriptImport {
  title: string;
  byline: string | null;
  acts: Array<RichAct | FileAct | ManuscriptAct>;
  codec: 'proser-rich-manuscript' | 'proser-plain-manuscript';
  encoding: string;
  paragraphMode: 'blank-line' | 'line' | 'mixed' | 'paragraphs';
  structure: 'headings' | 'chapter-lines' | 'none' | 'binder' | 'files';
  fileNames: string[];
  losses: Loss[];
}

const count = (code: string, value: number, message: string): Loss[] => value > 0 ? [{ code, message, count: value }] : [];
const STYLE_SUBSET: Loss = { code: 'RICH_TEXT_STYLE_SUBSET', message: 'Bold, italic, underline and strikethrough are kept. Fonts, sizes, colours, alignment, indentation, spacing and page layout are not; use Word (.docx) import when layout matters.' };
const WHITESPACE: Loss = { code: 'PARAGRAPH_WHITESPACE_NORMALIZED', message: 'Empty paragraphs are removed, spaces at the start and end of paragraphs are trimmed and tabs become spaces. Line breaks inside a paragraph are kept.' };

function structureLoss(structure: 'headings' | 'chapter-lines' | 'none'): Loss {
  if (structure === 'headings') return { code: 'RICH_HEADING_MAPPING', message: 'Headings start chapters and become their titles; "Part" headings above chapter headings start parts, and a lone first top-level heading or a Title-style paragraph is the book title. Lower headings become ordinary paragraphs. Text before the first chapter becomes an "Opening" chapter.' };
  if (structure === 'chapter-lines') return { code: 'RICH_HEADING_MAPPING', message: 'The file uses no heading styles, so short paragraphs such as "Chapter 1", "Chapter Two: The Storm", "Prologue" or "Part One" start chapters and parts. Text before the first chapter becomes an "Opening" chapter.' };
  return { code: 'RICH_HEADING_MAPPING', message: 'The file has no heading styles or chapter lines, so it becomes one chapter. Split it in Proser, or add heading styles and import again.' };
}
function sharedLosses(details: { sceneBreakCount: number; demotedHeadingCount: number }): Loss[] {
  return [
    ...count('SCENE_BREAK_MARKERS', details.sceneBreakCount, 'Scene-break paragraphs (such as ***, * * * or #) split chapters into scenes and are not kept as text.'),
    ...count('SUBHEADINGS_AS_PARAGRAPHS', details.demotedHeadingCount, 'Headings below chapter level become ordinary paragraphs.'),
  ];
}
function rtfLosses(stats: RtfStats): Loss[] {
  return [
    ...count('FOOTNOTES_NOT_IMPORTED', stats.footnotes, 'Footnotes and endnotes are not imported.'),
    ...count('IMAGES_NOT_IMPORTED', stats.images, 'Pictures are not imported.'),
    ...count('OBJECTS_NOT_IMPORTED', stats.objects, 'Embedded objects, shapes and text boxes are not imported.'),
    ...count('TABLES_FLATTENED', stats.tables, 'Each table cell becomes a paragraph (counted in table rows).'),
    ...count('COMMENTS_NOT_IMPORTED', stats.comments, 'Comments are not imported.'),
    ...count('HIDDEN_TEXT_NOT_IMPORTED', stats.hiddenRuns, 'Hidden text is not imported.'),
    ...count('TRACKED_DELETIONS_APPLIED', stats.deletedRuns, 'Text marked as a tracked deletion is left out, as if the deletion were accepted. Tracked insertions are kept.'),
    ...(stats.unsupportedCodepage ? [{ code: 'UNSUPPORTED_CODEPAGE', message: `Code page ${stats.unsupportedCodepage} is not supported, so its characters were read as Windows-1252. Check accented letters in the preview.` }] : []),
  ];
}
function odtLosses(stats: OdtStats): Loss[] {
  return [
    ...count('FOOTNOTES_NOT_IMPORTED', stats.footnotes, 'Footnotes and endnotes are not imported.'),
    ...count('IMAGES_NOT_IMPORTED', stats.images, 'Pictures are not imported.'),
    ...count('OBJECTS_NOT_IMPORTED', stats.objects, 'Frames, text boxes and drawings are not imported.'),
    ...count('TABLES_FLATTENED', stats.tables, 'Each table cell becomes a paragraph.'),
    ...count('LISTS_AS_PARAGRAPHS', stats.listItems, 'List items become ordinary paragraphs without bullets or numbers.'),
    ...count('LINKS_AS_TEXT', stats.links, 'Links keep their text; the link targets are not imported or opened.'),
    ...count('COMMENTS_NOT_IMPORTED', stats.comments, 'Comments are not imported.'),
    ...count('TRACKED_CHANGES_ACCEPTED', stats.trackedChanges, 'The document has tracked changes. Its current text is imported, as if every change were accepted.'),
    ...count('INDEXES_NOT_IMPORTED', stats.indexes, 'Tables of contents and indexes are not imported.'),
  ];
}

/** What a Markdown or plain-text conversion changes, so the writer can
 * consent to the exact mapping. The original file is always kept. */
export function plainManuscriptLosses(format: PlainManuscriptFormat, details: Pick<ReturnType<typeof parsePlainManuscript>, 'paragraphMode' | 'sceneBreakCount' | 'demotedHeadingCount' | 'frontmatterRemoved' | 'encoding'>, codeSuffix = '') {
  const losses: Loss[] = [
    format === 'markdown'
      ? { code: 'PLAIN_HEADING_MAPPING', message: 'Each chapter-level heading starts a new chapter and becomes its title; a lone first top-level heading is the book title, and "Part" headings above chapters start new parts. Text before the first chapter becomes an "Opening" chapter. Underlined (setext) headings are not detected.' }
      : { code: 'PLAIN_HEADING_MAPPING', message: 'Lines such as "Chapter 1", "Chapter Two: The Storm", "Prologue" or "Epilogue" on their own start chapters, and "Part One" lines start parts. Text before the first chapter becomes an "Opening" chapter.' },
    { code: 'PARAGRAPH_WHITESPACE_NORMALIZED', message: details.paragraphMode === 'line' ? 'This file has one paragraph per line, so each line becomes a paragraph. Indentation and blank lines are not kept.' : format === 'markdown' ? 'Blank lines separate paragraphs. Other line breaks inside a paragraph become spaces, except Markdown hard breaks. Indentation is not kept.' : 'Blank lines separate paragraphs. Line breaks inside a paragraph become spaces, and indentation is not kept.' },
    format === 'markdown'
      ? { code: 'MARKDOWN_INLINE_STYLE_SUBSET', message: 'Emphasis, strong emphasis, strikethrough and code spans become native text styles. Links, HTML, image references, lists, block quotes, code blocks and tables stay as text. No external resources are fetched.' }
      : { code: 'PLAIN_TEXT_NO_STYLES', message: 'Plain text has no formatting, so asterisks and underscores stay as typed.' },
  ];
  if (details.sceneBreakCount) losses.push({ code: 'SCENE_BREAK_MARKERS', message: 'Scene-break lines (such as ***, * * * or #) split chapters into scenes and are not kept as text.', count: details.sceneBreakCount });
  if (details.demotedHeadingCount) losses.push({ code: 'SUBHEADINGS_AS_PARAGRAPHS', message: 'Headings below chapter level become ordinary paragraphs.', count: details.demotedHeadingCount });
  if (details.frontmatterRemoved) losses.push({ code: 'FRONTMATTER_NOT_CONVERTED', message: 'The YAML front matter block is not converted. Only its title is shown in this report.' });
  if (details.encoding === 'windows-1252') losses.push({ code: 'LEGACY_TEXT_ENCODING', message: 'This file is not UTF-8, so it was read as Windows-1252 (Western European). Check accented letters and quotation marks in the preview.' });
  return losses.map((loss) => ({ ...loss, code: loss.code + codeSuffix }));
}

/** Parse a preserved original of one of the archive or word-processor
 * formats. Parsers read only bounded, named entries and never write files,
 * fetch resources or expand XML entities. */
export async function parseManuscriptImport(bytes: Uint8Array, format: ManuscriptArchiveFormat, fallbackTitle: string): Promise<ParsedManuscriptImport> {
  if (format === 'rtf') {
    const parsed = parseRtf(bytes);
    const manuscript = buildRichManuscript(parsed.paragraphs, parsed.title ?? fallbackTitle);
    return { ...manuscript, codec: 'proser-rich-manuscript', encoding: parsed.codepage, paragraphMode: 'paragraphs', fileNames: [], losses: [structureLoss(manuscript.structure), STYLE_SUBSET, WHITESPACE, ...sharedLosses(manuscript), ...rtfLosses(parsed.stats)] };
  }
  if (format === 'odt') {
    const parsed = await parseOdt(bytes);
    const manuscript = buildRichManuscript(parsed.paragraphs, parsed.title ?? fallbackTitle);
    return { ...manuscript, codec: 'proser-rich-manuscript', encoding: 'utf-8', paragraphMode: 'paragraphs', fileNames: [], losses: [structureLoss(manuscript.structure), STYLE_SUBSET, WHITESPACE, ...sharedLosses(manuscript), ...odtLosses(parsed.stats)] };
  }
  if (format === 'scrivener') {
    const parsed = await parseScrivener(bytes, fallbackTitle);
    const stats: ScrivenerStats = parsed.stats;
    return {
      title: parsed.title, byline: null, acts: parsed.acts, codec: 'proser-rich-manuscript', encoding: 'rtf', paragraphMode: 'paragraphs', structure: 'binder', fileNames: [],
      losses: [
        { code: 'SCRIVENER_BINDER_MAPPING', message: 'Only the Draft (Manuscript) folder is imported, in binder order. A top-level folder that holds folders is a part; every other top-level folder or document is a chapter named after its binder title, and the documents inside it are its scenes. Research, trash, notes, snapshots, comments, keywords and compile settings stay in the original.' },
        STYLE_SUBSET, WHITESPACE,
        ...count('SCRIVENER_EXCLUDED_FROM_COMPILE', stats.excludedFromCompile, 'Items not included in compile are left out.'),
        ...count('SCRIVENER_NON_TEXT_ITEMS', stats.nonTextItems, 'Pictures, PDFs and web pages in the Draft folder are not imported.'),
        ...count('SCRIVENER_NESTED_FOLDERS_FLATTENED', stats.flattenedFolders, 'Folders below chapter level are flattened: their documents become scenes of the chapter.'),
        ...count('SCRIVENER_EMPTY_DOCUMENTS', stats.emptyDocuments, 'These documents have no text and become empty scenes.'),
        ...count('SCRIVENER_SYNOPSES_AS_SUMMARIES', stats.synopses, 'Synopses become scene summaries.'),
        ...rtfLosses(stats.rtf),
      ],
    };
  }
  const parsed = await parseManuscriptFiles(bytes, fallbackTitle);
  const markdown = parsed.formats.includes('markdown'); const text = parsed.formats.includes('plain-text');
  const shared = { sceneBreakCount: parsed.details.sceneBreakCount, demotedHeadingCount: parsed.details.demotedHeadingCount, frontmatterRemoved: parsed.details.frontmatterRemoved, encoding: parsed.details.legacyEncodingFiles ? 'windows-1252' as const : 'utf-8' as const };
  const formatLosses = [
    ...(markdown ? plainManuscriptLosses('markdown', { ...shared, paragraphMode: 'blank-line' }) : []),
    ...(text ? plainManuscriptLosses('plain-text', { ...shared, paragraphMode: parsed.details.lineParagraphFiles ? 'line' : 'blank-line' }, markdown ? '_TEXT_FILES' : '').filter((loss) => !markdown || /^(PLAIN_HEADING_MAPPING|PARAGRAPH_WHITESPACE_NORMALIZED|PLAIN_TEXT_NO_STYLES)/.test(loss.code)) : []),
  ];
  return {
    title: parsed.title, byline: null, acts: parsed.acts, codec: 'proser-plain-manuscript', encoding: parsed.details.legacyEncodingFiles ? parsed.details.legacyEncodingFiles === parsed.fileNames.length - parsed.emptyFiles.length ? 'windows-1252' : 'mixed' : 'utf-8', paragraphMode: !parsed.details.lineParagraphFiles ? 'blank-line' : parsed.details.lineParagraphFiles === parsed.fileNames.length - parsed.emptyFiles.length ? 'line' : 'mixed', structure: 'files', fileNames: parsed.fileNames,
    losses: [
      { code: 'MANUSCRIPT_FILES_MAPPING', message: 'Files are read in name order, with numbers in natural order ("2" before "10"). A file without chapter headings is one chapter named after the file, leading numbers removed; a file with chapter headings adds each of its chapters. Each top-level folder is a part.' },
      ...formatLosses,
      ...(parsed.emptyFiles.length ? [{ code: 'EMPTY_FILES_SKIPPED', message: 'These files contain no text and are skipped.', fileNames: parsed.emptyFiles }] : []),
      ...(parsed.unconvertedFiles.length ? [{ code: 'UNCONVERTED_SOURCE_FILES', message: 'These files are not Markdown or text. They are kept in the original but not converted.', fileNames: parsed.unconvertedFiles }] : []),
    ],
  };
}
