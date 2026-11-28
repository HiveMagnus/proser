import { DocumentError } from '@/documents/errors';
import { defaultLayout, type DocumentParagraph, type ProserDocument, type TextStyle } from '@/documents/model';
import { summarize, type ManuscriptAct, type ManuscriptChapter, type ManuscriptScene } from './legacyManuscript';
import { partHeading, textChapterHeading, textSceneBreak } from './plainManuscript';

/** The inline styles rich-text imports keep. Fonts, sizes, colours and
 * paragraph layout are not carried over. */
export type RichStyle = Pick<TextStyle, 'bold' | 'italic' | 'underline' | 'strikeout'>;
export interface RichRun { text: string; style: RichStyle }
/** One paragraph read from a word-processor file. `heading` is the outline
 * level the file itself declares; `title` marks a "Title" paragraph style. */
export interface RichParagraph { runs: RichRun[]; heading?: number; title?: boolean }
export type RichScene = ManuscriptScene & { blocks: RichParagraph[] };
export type RichChapter = Omit<ManuscriptChapter, 'scenes'> & { scenes: RichScene[] };
export type RichAct = Omit<ManuscriptAct, 'chapters'> & { chapters: RichChapter[] };

// The outline append bounds (structureCommands.ts).
export const MAX_ACTS = 20;
export const MAX_CHAPTERS_PER_ACT = 100;
export const MAX_SCENES_PER_CHAPTER = 100;
const HEADING_TEXT_LIMIT = 500;
// A paragraph longer than this is prose, never a chapter line.
const HEADING_LINE_LIMIT = 120;

/** Bounds on what one import may produce, checked while parsing so a small
 * hostile file cannot expand into gigabytes. A scene document holds at most
 * 2 MiB and 20,000 runs per paragraph, so no real manuscript nears these. */
export const MAX_IMPORT_TEXT_CHARS = 32 * 1024 * 1024;
export const MAX_PARAGRAPH_CHARS = 1024 * 1024;
export const MAX_PARAGRAPH_RUNS = 20000;
const tooLarge = (message: string) => new DocumentError('DOCUMENT_IMPORT_TOO_LARGE', `${message} The original remains preserved.`, 422);
/** The characters one import may still produce, shared by every file it reads. */
export class TextBudget {
  private used = 0;
  constructor(private readonly limit = MAX_IMPORT_TEXT_CHARS) {}
  take(count: number) {
    this.used += count;
    if (this.used > this.limit) throw tooLarge(`The converted text exceeds ${Math.round(this.limit / (1024 * 1024))} million characters.`);
  }
}
/** Append text to a paragraph's runs within the paragraph and import bounds. */
export function appendRun(runs: RichRun[], text: string, style: RichStyle, budget: TextBudget, length: { chars: number }) {
  if (!text) return;
  budget.take(text.length);
  length.chars += text.length;
  if (length.chars > MAX_PARAGRAPH_CHARS) throw tooLarge('A paragraph exceeds one million characters.');
  const last = runs.at(-1);
  if (last && sameStyle(last.style, style)) { last.text += text; return; }
  if (runs.length >= MAX_PARAGRAPH_RUNS) throw tooLarge(`A paragraph changes formatting more than ${MAX_PARAGRAPH_RUNS} times.`);
  runs.push({ text, style: { ...style } });
}

const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
/** Canonical text: no NUL or other C0 controls except tab and line feed, and
 * no unpaired surrogates (both are rejected by document validation). */
export function cleanText(text: string) {
  return text.replace(lone, '\uFFFD').replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '');
}
export function paragraphText(paragraph: RichParagraph) { return paragraph.runs.map((run) => run.text).join(''); }
function words(text: string) { return text.trim().split(/\s+/).filter(Boolean).length; }
function headingTitle(text: string) { return text.replace(/\s+/g, ' ').trim().slice(0, HEADING_TEXT_LIMIT); }
const sameStyle = (a: RichStyle, b: RichStyle) => !!a.bold === !!b.bold && !!a.italic === !!b.italic && !!a.underline === !!b.underline && !!a.strikeout === !!b.strikeout;

/** Merge adjacent runs with the same style and trim the paragraph's outer
 * whitespace. Tabs become spaces; line breaks inside a paragraph stay. */
export function normalizeParagraph(paragraph: RichParagraph): RichParagraph {
  const runs: RichRun[] = [];
  for (const run of paragraph.runs) {
    const text = cleanText(run.text.replace(/\t/g, ' '));
    if (!text) continue;
    const style: RichStyle = {};
    for (const key of ['bold', 'italic', 'underline', 'strikeout'] as const) if (run.style[key]) style[key] = true;
    const last = runs.at(-1);
    if (last && sameStyle(last.style, style)) last.text += text; else runs.push({ text, style });
  }
  if (runs.length) { runs[0].text = runs[0].text.replace(/^[ \u00A0]+/, ''); runs[runs.length - 1].text = runs[runs.length - 1].text.replace(/[ \u00A0]+$/, ''); }
  return { ...paragraph, runs: runs.filter((run) => run.text) };
}

/** A canonical document for one imported scene. Each paragraph keeps its
 * bold, italic, underline and strikethrough runs. */
export function documentFromRichParagraphs(paragraphs: RichParagraph[], id: () => string): ProserDocument {
  const blocks: DocumentParagraph[] = paragraphs.map((paragraph) => ({
    type: 'paragraph', id: id(), style: {},
    runs: paragraph.runs.length ? paragraph.runs.map((run) => ({ id: id(), text: run.text, style: { ...run.style } })) : [{ id: id(), text: '', style: {} }],
  }));
  return { schemaVersion: 1, blocks: blocks.length ? blocks : [{ type: 'paragraph', id: id(), style: {}, runs: [{ id: id(), text: '', style: {} }] }], changes: [], comments: [], layout: defaultLayout() };
}

export function richScene(number: number, chapterTitle: string, blocks: RichParagraph[], summary?: string): RichScene {
  const prose = blocks.map(paragraphText).join('\n\n');
  return { number, prose, blocks, summary: summary ? summarize(summary, 180) : summarize(prose, 180), outline: `Imported manuscript content for ${chapterTitle}.`, wordCount: words(prose) };
}
export function richChapter(number: number, title: string, scenes: RichScene[]): RichChapter {
  if (scenes.length > MAX_SCENES_PER_CHAPTER) throw new DocumentError('DOCUMENT_IMPORT_TOO_LARGE', `"${title}" has more than ${MAX_SCENES_PER_CHAPTER} scenes. Split it into chapters and import again.`, 422);
  const list = scenes.length ? scenes : [richScene(1, title, [])];
  list.forEach((scene, index) => { scene.number = index + 1; });
  const prose = list.map((scene) => scene.prose).filter(Boolean).join('\n\n');
  return { number, title: headingTitle(title) || 'Untitled chapter', prose, summary: summarize(prose), wordCount: words(prose), scenes: list };
}

/** Place chapters into acts within the outline bounds: an act holds at most
 * 100 chapters, so a longer one continues in a further act. */
export class ActBuilder {
  readonly acts: RichAct[] = [];
  private act: RichAct | null = null;
  startAct(title: string) { this.act = { number: this.acts.length + 1, title: headingTitle(title) || 'Untitled part', chapters: [] }; this.acts.push(this.act); }
  addChapter(title: string, scenes: RichScene[]) {
    if (!this.act) this.startAct('Imported Manuscript');
    if (this.act!.chapters.length >= MAX_CHAPTERS_PER_ACT) this.startAct(`${this.act!.title.replace(/ \(continued \d+\)$/, '')} (continued ${this.acts.length + 1})`);
    // Refuse a 21st part as soon as it gets a chapter, not after reading it all.
    if (!this.act!.chapters.length && this.acts.filter((act) => act.chapters.length).length >= MAX_ACTS) throw new DocumentError('DOCUMENT_IMPORT_TOO_LARGE', `The manuscript has more than ${MAX_ACTS} parts. Merge some parts and import again.`, 422);
    this.act!.chapters.push(richChapter(this.act!.chapters.length + 1, title, scenes));
  }
  finish(emptyMessage: string): RichAct[] {
    const filled = this.acts.filter((act) => act.chapters.length);
    if (!filled.length) throw new DocumentError('DOCUMENT_IMPORT_EMPTY', emptyMessage, 422);
    if (filled.length > MAX_ACTS) throw new DocumentError('DOCUMENT_IMPORT_TOO_LARGE', `The manuscript has more than ${MAX_ACTS} parts. Merge some parts and import again.`, 422);
    filled.forEach((act, index) => { act.number = index + 1; });
    return filled;
  }
}

export interface RichManuscript {
  title: string;
  byline: string | null;
  acts: RichAct[];
  /** Where chapters came from: the file's heading styles, "Chapter 1" style
   * lines, or nothing (one chapter). */
  structure: 'headings' | 'chapter-lines' | 'none';
  sceneBreakCount: number;
  demotedHeadingCount: number;
}

/** Map word-processor paragraphs to parts, chapters and scenes. Heading
 * styles start chapters when the file has them; otherwise short "Chapter 1",
 * "Prologue" or "Part One" paragraphs do. Scene-break paragraphs (***, #)
 * split chapters into scenes. Text before the first chapter becomes an
 * "Opening" chapter, so no prose is dropped. */
export function buildRichManuscript(input: RichParagraph[], fallbackTitle: string): RichManuscript {
  const paragraphs = input.map(normalizeParagraph).filter((paragraph) => paragraph.runs.length);
  const text = paragraphs.map((paragraph) => headingTitle(paragraphText(paragraph)));
  const levels = new Map<number, number>();
  paragraphs.forEach((paragraph, index) => { if (paragraph.heading && paragraph.heading >= 1 && paragraph.heading <= 9) levels.set(index, paragraph.heading); });
  let structure: RichManuscript['structure'] = levels.size ? 'headings' : 'none';
  if (!levels.size) {
    text.forEach((line, index) => {
      if (line.length > HEADING_LINE_LIMIT) return;
      if (partHeading.test(line)) levels.set(index, 1);
      else if (textChapterHeading.test(line)) levels.set(index, 2);
    });
    if (levels.size) structure = 'chapter-lines';
  }
  const consumed = new Set<number>();
  const firstHeading = Math.min(...levels.keys(), paragraphs.length);
  let title = fallbackTitle;
  const styledTitle = paragraphs.findIndex((paragraph, index) => paragraph.title && index < firstHeading);
  if (styledTitle >= 0) { title = text[styledTitle] || fallbackTitle; consumed.add(styledTitle); }
  else if (structure === 'headings' && levels.size > 1) {
    const top = Math.min(...levels.values());
    const atTop = [...levels].filter(([, level]) => level === top);
    if (atTop.length === 1 && atTop[0][0] === firstHeading) { title = text[firstHeading]; consumed.add(firstHeading); levels.delete(firstHeading); }
  }
  const structural = [...levels].filter(([index]) => !consumed.has(index));
  let partLevel: number | null = null; let chapterLevel: number | null = null;
  if (structural.length) {
    const distinct = [...new Set(structural.map(([, level]) => level))].sort((a, b) => a - b);
    const top = structural.filter(([, level]) => level === distinct[0]);
    if (distinct.length > 1 && top.every(([index]) => text[index].length <= HEADING_LINE_LIMIT && partHeading.test(text[index]))) { partLevel = distinct[0]; chapterLevel = distinct[1]; }
    else chapterLevel = distinct[0];
  }
  const firstStructural = structural.length ? Math.min(...structural.map(([index]) => index)) : paragraphs.length;
  const bylineIndex = text.findIndex((line, index) => index < firstStructural && !consumed.has(index) && /^by\s+\S/i.test(line) && line.length <= 200);
  if (bylineIndex >= 0) consumed.add(bylineIndex);

  const builder = new ActBuilder();
  let chapter: { title: string; scenes: RichParagraph[][]; implicit: boolean } | null = null;
  let sceneBreakCount = 0; let demotedHeadingCount = 0;
  const close = () => {
    if (!chapter) return;
    const scenes = chapter.scenes.filter((scene) => scene.length);
    if (scenes.length || !chapter.implicit) { const title = chapter.title; builder.addChapter(title, scenes.map((blocks, index) => richScene(index + 1, title, blocks))); }
    chapter = null;
  };
  paragraphs.forEach((paragraph, index) => {
    if (consumed.has(index)) return;
    const level = levels.get(index);
    if (level !== undefined && level === partLevel) { close(); builder.startAct(text[index]); return; }
    if (level !== undefined && level === chapterLevel) { close(); chapter = { title: text[index], scenes: [[]], implicit: false }; return; }
    if (!chapter) chapter = { title: structural.length ? 'Opening' : 'Imported Chapter', scenes: [[]], implicit: true };
    if (textSceneBreak.test(paragraphText(paragraph))) { sceneBreakCount += 1; chapter.scenes.push([]); return; }
    if (level !== undefined) demotedHeadingCount += 1;
    chapter.scenes.at(-1)!.push({ runs: paragraph.runs });
  });
  close();
  return { title: headingTitle(title) || fallbackTitle, byline: bylineIndex >= 0 ? text[bylineIndex] : null, acts: builder.finish('The manuscript contains no text. The original remains preserved.'), structure, sceneBreakCount, demotedHeadingCount };
}
