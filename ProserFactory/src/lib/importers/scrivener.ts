import { DocumentError } from '@/documents/errors';
import { readZipBuffer, ZipReadError } from '@/lib/zipArchive';
import { attribute, walkXml } from './odt';
import { ActBuilder, cleanText, MAX_SCENES_PER_CHAPTER, normalizeParagraph, richScene, TextBudget, type RichAct, type RichScene } from './richText';
import { parseRtf, type RtfStats } from './rtf';

const MAX_BINDER_ITEMS = 50_000;
const MAX_BINDER_DEPTH = 64;
const MAX_ENTRIES = 50_000;
// Far above any novel, and small enough to bound work on a hostile binder.
const MAX_SCENES = 10_000;
const uuidPattern = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;
const legacyIdPattern = /^\d{1,9}$/;

interface BinderItem { key: string; type: string; title: string; include: boolean; children: BinderItem[] }
export interface ScrivenerStats { excludedFromCompile: number; nonTextItems: number; flattenedFolders: number; emptyDocuments: number; synopses: number; rtf: RtfStats }
export interface ScrivenerManuscript { title: string; byline: null; acts: RichAct[]; projectName: string; stats: ScrivenerStats }

/** Find the project inside the archive: the one .scrivx file at the archive
 * root, in a zipped "Novel.scriv" folder, or one folder further down. */
function projectRoot(names: string[]) {
  const projects = names.filter((name) => /\.scrivx$/i.test(name) && !name.startsWith('__MACOSX/') && name.split('/').length <= 3 && !name.split('/').at(-1)!.startsWith('._'));
  if (projects.length !== 1) throw new DocumentError('DOCUMENT_IMPORT_INVALID', projects.length ? 'The archive holds more than one Scrivener project. Zip one .scriv project and import it again. The original remains preserved.' : 'The archive holds no Scrivener project (.scrivx). Zip the whole .scriv project folder and import it again. The original remains preserved.', 422);
  const path = projects[0];
  const base = path.includes('/') ? `${path.slice(0, path.lastIndexOf('/'))}/` : '';
  const folder = base.replace(/\/$/, '').split('/').at(-1)!.replace(/\.scriv$/i, '');
  return { path, base, projectName: folder || path.split('/').at(-1)!.replace(/\.scrivx$/i, '') };
}

/** Read the binder tree. Only the binder's own items are read: titles, the
 * item type, its key (UUID in Scrivener 3, a number in Scrivener 2) and
 * whether it is included in compile. */
function readBinder(xml: string): BinderItem[] {
  const roots: BinderItem[] = []; const stack: BinderItem[] = [];
  let count = 0; let field: 'title' | 'include' | null = null; let inBinder = false;
  walkXml(xml, {
    open(tag) {
      if (tag.local === 'Binder' && !inBinder) { inBinder = true; return; }
      if (!inBinder) return;
      if (tag.local === 'BinderItem') {
        if (++count > MAX_BINDER_ITEMS) throw new DocumentError('DOCUMENT_IMPORT_TOO_LARGE', 'The Scrivener binder has too many items.', 422);
        if (stack.length >= MAX_BINDER_DEPTH) throw new DocumentError('DOCUMENT_IMPORT_INVALID', 'The Scrivener binder nests too deeply. The original remains preserved.', 422);
        const key = attribute(tag, '', 'UUID') ?? attribute(tag, '', 'ID') ?? '';
        const item: BinderItem = { key, type: attribute(tag, '', 'Type') ?? 'Text', title: '', include: true, children: [] };
        (stack.at(-1)?.children ?? roots).push(item); stack.push(item);
        return;
      }
      // Title and IncludeInCompile belong to the innermost open item.
      if (tag.local === 'Title') field = 'title';
      else if (tag.local === 'IncludeInCompile') field = 'include';
    },
    close(tag) {
      if (!inBinder) return;
      if (tag.local === 'Binder') { inBinder = false; return; }
      if (tag.local === 'BinderItem') stack.pop();
      field = null;
    },
    text(value) {
      const item = stack.at(-1);
      if (!item || !field) return;
      if (field === 'title') item.title = cleanText(item.title + value).slice(0, 2000);
      else if (/^\s*no\s*$/i.test(value)) item.include = false;
    },
  });
  return roots;
}

/** Map a zipped Scrivener project (.scriv folder, Scrivener 2 or 3) to parts,
 * chapters and scenes from its binder. Only the Draft (Manuscript) folder is
 * imported. A top-level folder that contains folders is a part; every other
 * top-level folder or document is a chapter, and the documents inside it are
 * its scenes in binder order. Each scene's text comes from its RTF file and
 * its synopsis becomes the scene summary. */
export async function parseScrivener(bytes: Uint8Array, fallbackTitle: string): Promise<ScrivenerManuscript> {
  const names: string[] = [];
  let files: Map<string, Buffer>;
  try {
    files = await readZipBuffer(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), {
      maxEntries: MAX_ENTRIES, maxEntryBytes: 32 * 1024 * 1024, maxTotalBytes: 64 * 1024 * 1024,
      // Read the binder and the text of each document only. Research files,
      // images, snapshots and settings are never decompressed.
      include: (name) => { names.push(name); return /\.scrivx$/i.test(name) || /(?:^|\/)Files\/Data\/[^/]+\/(?:content\.rtf|synopsis\.txt)$/.test(name) || /(?:^|\/)Files\/Docs\/\d+(?:\.rtf|_synopsis\.txt)$/.test(name); },
    });
  } catch (error) {
    if (error instanceof ZipReadError) throw new DocumentError('DOCUMENT_IMPORT_INVALID', `The file is not a readable ZIP of a Scrivener project: ${error.message} The original remains preserved.`, 422);
    throw error;
  }
  const root = projectRoot(names);
  let binder: BinderItem[];
  try { binder = readBinder(new TextDecoder('utf-8', { fatal: true }).decode(files.get(root.path)!)); }
  catch (error) { if (error instanceof DocumentError) throw error; throw new DocumentError('DOCUMENT_IMPORT_INVALID', 'The Scrivener project file (.scrivx) could not be read. The original remains preserved.', 422); }
  const draft = binder.find((item) => item.type === 'DraftFolder');
  if (!draft) throw new DocumentError('DOCUMENT_IMPORT_INVALID', 'The Scrivener project has no Draft (Manuscript) folder. The original remains preserved.', 422);
  // Every binder item names its own document. A key used twice would read
  // and hold one file many times, so such a binder is refused.
  const keys = new Set<string>();
  const visit = (items: BinderItem[]) => { for (const item of items) { if (item.key) { if (keys.has(item.key)) throw new DocumentError('DOCUMENT_IMPORT_INVALID', 'The Scrivener binder names the same document more than once. The original remains preserved.', 422); keys.add(item.key); } visit(item.children); } };
  visit(binder);
  const budget = new TextBudget();
  let sceneCount = 0;

  const rtf: RtfStats = { footnotes: 0, images: 0, objects: 0, tables: 0, hiddenRuns: 0, deletedRuns: 0, comments: 0, unsupportedCodepage: null };
  const stats: ScrivenerStats = { excludedFromCompile: 0, nonTextItems: 0, flattenedFolders: 0, emptyDocuments: 0, synopses: 0, rtf };
  const path = (item: BinderItem, kind: 'content' | 'synopsis') => {
    // Keys only ever select archive entries by exact name; nothing is
    // written to disk, and malformed keys select nothing.
    if (uuidPattern.test(item.key)) return `${root.base}Files/Data/${item.key}/${kind === 'content' ? 'content.rtf' : 'synopsis.txt'}`;
    if (legacyIdPattern.test(item.key)) return `${root.base}Files/Docs/${item.key}${kind === 'content' ? '.rtf' : '_synopsis.txt'}`;
    return null;
  };
  /** The scene for one document or folder text, or null when it has none. */
  const sceneOf = (item: BinderItem, chapterTitle: string, required: boolean): RichScene | null => {
    const contentPath = path(item, 'content');
    const content = contentPath ? files.get(contentPath) : undefined;
    const synopsisPath = path(item, 'synopsis');
    const synopsisBytes = synopsisPath ? files.get(synopsisPath) : undefined;
    let synopsis: string | undefined;
    if (synopsisBytes?.byteLength) { try { synopsis = cleanText(new TextDecoder('utf-8', { fatal: true }).decode(synopsisBytes)).trim() || undefined; } catch { synopsis = undefined; } }
    // Scrivener writes no content file for an empty document.
    if (!content) { if (required) stats.emptyDocuments += 1; return required ? counted(richScene(1, chapterTitle, [], synopsis)) : null; }
    const parsed = parseRtf(content, budget);
    for (const key of ['footnotes', 'images', 'objects', 'tables', 'hiddenRuns', 'deletedRuns', 'comments'] as const) rtf[key] += parsed.stats[key];
    rtf.unsupportedCodepage ??= parsed.stats.unsupportedCodepage;
    // Inside a document every paragraph is prose; the binder is the structure.
    const blocks = parsed.paragraphs.map((paragraph) => normalizeParagraph({ runs: paragraph.runs })).filter((paragraph) => paragraph.runs.length);
    if (!blocks.length) { if (!required) return null; stats.emptyDocuments += 1; }
    if (synopsis) stats.synopses += 1;
    return counted(richScene(1, chapterTitle, blocks, synopsis));
  };
  function counted(scene: RichScene) {
    if (++sceneCount > MAX_SCENES) throw new DocumentError('DOCUMENT_IMPORT_TOO_LARGE', `The Scrivener Draft folder has more than ${MAX_SCENES} documents. Import it in parts. The original remains preserved.`, 422);
    return scene;
  }
  const isFolder = (item: BinderItem) => item.type === 'Folder' || item.type === 'DraftFolder';
  const included = (items: BinderItem[]) => items.filter((item) => {
    if (!item.include) { stats.excludedFromCompile += 1; return false; }
    if (!isFolder(item) && item.type !== 'Text') { stats.nonTextItems += 1; return false; }
    return true;
  });
  /** The scenes of a chapter: its own text, then every document below it in
   * binder order. Folders below chapter level are flattened into scenes. */
  const scenesOf = (item: BinderItem, chapterTitle: string, depth: number, scenes: RichScene[] = []): RichScene[] => {
    const own = sceneOf(item, chapterTitle, !isFolder(item));
    if (own) {
      scenes.push(own);
      // Checked as scenes are read, so an oversized chapter stops at once.
      if (scenes.length > MAX_SCENES_PER_CHAPTER) throw new DocumentError('DOCUMENT_IMPORT_TOO_LARGE', `"${chapterTitle}" has more than ${MAX_SCENES_PER_CHAPTER} scenes. Split it into chapters and import again. The original remains preserved.`, 422);
    }
    for (const child of included(item.children)) {
      if (isFolder(child) && depth >= 1) stats.flattenedFolders += 1;
      scenesOf(child, chapterTitle, depth + 1, scenes);
    }
    return scenes;
  };

  const builder = new ActBuilder();
  for (const item of included(draft.children)) {
    const children = included(item.children);
    if (isFolder(item) && children.some(isFolder)) {
      builder.startAct(item.title || 'Untitled part');
      const intro = sceneOf(item, item.title, false);
      if (intro) builder.addChapter(item.title || 'Untitled part', [intro]);
      for (const child of children) builder.addChapter(child.title || 'Untitled chapter', scenesOf(child, child.title, 1));
      // Chapters after a part stay in that part; a later part starts anew.
      continue;
    }
    builder.addChapter(item.title || 'Untitled chapter', scenesOf(item, item.title, 1));
  }
  const acts = builder.finish('The Scrivener Draft folder contains no documents. The original remains preserved.');
  if (acts.every((act) => act.chapters.every((chapter) => !chapter.wordCount))) throw new DocumentError('DOCUMENT_IMPORT_EMPTY', 'The Scrivener Draft folder contains no text. Check that the whole .scriv folder was zipped. The original remains preserved.', 422);
  return { title: root.projectName || fallbackTitle, byline: null, acts, projectName: root.projectName, stats };
}
