import { SaxesParser, type SaxesTagNS } from 'saxes';
import { DocumentError } from '@/documents/errors';
import { readZipBuffer, ZipReadError } from '@/lib/zipArchive';
import { appendRun, TextBudget, type RichParagraph, type RichStyle } from './richText';

const OFFICE = 'urn:oasis:names:tc:opendocument:xmlns:office:1.0';
const TEXT = 'urn:oasis:names:tc:opendocument:xmlns:text:1.0';
const STYLE = 'urn:oasis:names:tc:opendocument:xmlns:style:1.0';
const FO = 'urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0';
const TABLE = 'urn:oasis:names:tc:opendocument:xmlns:table:1.0';
const DRAW = 'urn:oasis:names:tc:opendocument:xmlns:drawing:1.0';
const DC = 'http://purl.org/dc/elements/1.1/';

const MAX_XML_DEPTH = 256;
const MAX_PARAGRAPHS = 500_000;
// <text:s text:c="N"/> repeats spaces; a manuscript never needs more than a few.
const MAX_SPACES = 100;
const ODT_MIME_TYPES = new Set(['application/vnd.oasis.opendocument.text', 'application/vnd.oasis.opendocument.text-template']);

/** Parse XML without a document type: no DTD, no custom or external
 * entities (saxes resolves only the five predefined entities and character
 * references), and a bounded element depth. */
export function walkXml(xml: string, handlers: { open?: (tag: SaxesTagNS, depth: number) => void; close?: (tag: SaxesTagNS, depth: number) => void; text?: (text: string) => void }) {
  const parser = new SaxesParser({ xmlns: true });
  let depth = 0;
  parser.on('doctype', () => { throw new Error('XML document types are not accepted.'); });
  parser.on('error', (error) => { throw error; });
  parser.on('opentag', (tag) => { depth += 1; if (depth > MAX_XML_DEPTH) throw new Error('XML nesting is too deep.'); handlers.open?.(tag, depth); });
  parser.on('closetag', (tag) => { handlers.close?.(tag, depth); depth -= 1; });
  if (handlers.text) { const text = handlers.text; parser.on('text', (value) => text(value)); parser.on('cdata', (value) => text(value)); }
  parser.write(xml).close();
}
export const attribute = (tag: SaxesTagNS, uri: string, local: string) => Object.values(tag.attributes).find((item) => item.uri === uri && item.local === local)?.value;

export interface OdtStats { footnotes: number; images: number; objects: number; tables: number; comments: number; trackedChanges: number; listItems: number; links: number; indexes: number }
export interface OdtDocument { paragraphs: RichParagraph[]; title: string | null; stats: OdtStats }

interface TextProperties { bold?: boolean; italic?: boolean; underline?: boolean; strikeout?: boolean }
interface StyleDefinition { parent?: string; props: TextProperties; title: boolean }

function readStyles(xml: string, styles: Map<string, StyleDefinition>) {
  let current: StyleDefinition | null = null;
  walkXml(xml, {
    open(tag) {
      if (tag.uri === STYLE && tag.local === 'style') {
        const name = attribute(tag, STYLE, 'name'); const family = attribute(tag, STYLE, 'family');
        if (!name || family !== 'paragraph' && family !== 'text') { current = null; return; }
        const display = attribute(tag, STYLE, 'display-name') ?? name;
        current = { parent: attribute(tag, STYLE, 'parent-style-name'), props: {}, title: /^title$/i.test(display) || /^title$/i.test(name) };
        styles.set(`${family}:${name}`, current);
      } else if (current && tag.uri === STYLE && tag.local === 'text-properties') {
        const weight = attribute(tag, FO, 'font-weight');
        if (weight) current.props.bold = weight === 'bold' || /^\d+$/.test(weight) && Number(weight) >= 600;
        const fontStyle = attribute(tag, FO, 'font-style');
        if (fontStyle) current.props.italic = fontStyle === 'italic' || fontStyle === 'oblique';
        const underline = attribute(tag, STYLE, 'text-underline-style');
        if (underline) current.props.underline = underline !== 'none';
        const strike = attribute(tag, STYLE, 'text-line-through-style');
        if (strike) current.props.strikeout = strike !== 'none';
      }
    },
    close(tag) { if (tag.uri === STYLE && tag.local === 'style') current = null; },
  });
}

/** A style's effective properties through its parent chain. */
function resolveStyle(styles: Map<string, StyleDefinition>, family: 'paragraph' | 'text', name: string | undefined): { props: TextProperties; title: boolean } {
  const chain: StyleDefinition[] = []; const seen = new Set<string>();
  let key = name;
  while (key && !seen.has(key) && chain.length < 64) { seen.add(key); const style = styles.get(`${family}:${key}`); if (!style) break; chain.unshift(style); key = style.parent; }
  return { props: Object.assign({}, ...chain.map((style) => style.props)) as TextProperties, title: chain.some((style) => style.title) };
}

/** Read an OpenDocument text file (.odt): paragraphs and headings in body
 * order with bold, italic, underline and strikethrough runs. Footnotes,
 * comments, frames, images, indexes and deleted tracked text are counted
 * and not read. Table cells and list items become paragraphs. */
export async function parseOdt(bytes: Uint8Array, budget = new TextBudget()): Promise<OdtDocument> {
  let files: Map<string, Buffer>;
  try {
    files = await readZipBuffer(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), { maxEntries: 5000, maxEntryBytes: 64 * 1024 * 1024, maxTotalBytes: 128 * 1024 * 1024, include: (name) => ['mimetype', 'content.xml', 'styles.xml', 'meta.xml', 'META-INF/manifest.xml'].includes(name) });
  } catch (error) {
    if (error instanceof ZipReadError) throw new DocumentError('DOCUMENT_IMPORT_INVALID', `The file is not a readable OpenDocument text file: ${error.message} The original remains preserved.`, 422);
    throw error;
  }
  const mime = files.get('mimetype')?.toString('utf8').trim();
  if (mime !== undefined && !ODT_MIME_TYPES.has(mime)) throw new DocumentError('DOCUMENT_IMPORT_INVALID', 'This OpenDocument file is not a text document (.odt). Spreadsheets and presentations are not manuscripts. The original remains preserved.', 422);
  if (files.get('META-INF/manifest.xml')?.toString('utf8').includes('encryption-data')) throw new DocumentError('DOCUMENT_IMPORT_INVALID', 'This document is password-protected. Save it without a password and import it again. The original remains preserved.', 422);
  const content = files.get('content.xml');
  if (!content) throw new DocumentError('DOCUMENT_IMPORT_INVALID', 'The OpenDocument file has no content.xml. The original remains preserved.', 422);
  const decode = (value: Buffer) => new TextDecoder('utf-8', { fatal: true }).decode(value);

  const styles = new Map<string, StyleDefinition>();
  const stats: OdtStats = { footnotes: 0, images: 0, objects: 0, tables: 0, comments: 0, trackedChanges: 0, listItems: 0, links: 0, indexes: 0 };
  const paragraphs: RichParagraph[] = [];
  let title: string | null = null;
  try {
    // Named styles first, so automatic styles in content.xml override them.
    const stylesXml = files.get('styles.xml');
    if (stylesXml) readStyles(decode(stylesXml), styles);
    const contentXml = decode(content);
    readStyles(contentXml, styles);
    let inBody = false; let skipDepth = 0;
    let paragraph: RichParagraph | null = null; let paragraphDepth = 0;
    const spans: TextProperties[] = [];
    let paragraphLength = { chars: 0 };
    const append = (text: string) => {
      if (!paragraph || !text) return;
      const props = Object.assign({}, ...spans) as TextProperties;
      const style: RichStyle = {};
      if (props.bold) style.bold = true; if (props.italic) style.italic = true; if (props.underline) style.underline = true; if (props.strikeout) style.strikeout = true;
      appendRun(paragraph.runs, text, style, budget, paragraphLength);
    };
    walkXml(contentXml, {
      open(tag, depth) {
        if (inBody && tag.uri === DRAW && tag.local === 'image') stats.images += 1;
        if (skipDepth) return;
        if (tag.uri === OFFICE && tag.local === 'text') { inBody = true; return; }
        if (!inBody) return;
        const skip = (counter?: keyof OdtStats) => { if (counter) stats[counter] += 1; skipDepth = depth; };
        if (tag.uri === TEXT) {
          switch (tag.local) {
            case 'note': return skip('footnotes');
            case 'tracked-changes': return skip('trackedChanges');
            case 'table-of-content': case 'alphabetical-index': case 'bibliography': case 'illustration-index': case 'table-index': case 'object-index': case 'user-index': return skip('indexes');
            case 'sequence-decls': case 'variable-decls': case 'user-field-decls': case 'dde-connection-decls': case 'ruby-text': return skip();
            case 'list-item': stats.listItems += 1; return;
            case 'a': stats.links += 1; return;
            case 'p': case 'h': {
              if (paragraph) return; // A paragraph cannot nest outside skipped frames and notes.
              const resolved = resolveStyle(styles, 'paragraph', attribute(tag, TEXT, 'style-name'));
              paragraph = { runs: [] }; paragraphLength = { chars: 0 }; paragraphDepth = depth; spans.length = 0; spans.push(resolved.props);
              if (tag.local === 'h') { const level = Number(attribute(tag, TEXT, 'outline-level') ?? '1'); paragraph.heading = Number.isInteger(level) && level >= 1 && level <= 9 ? level : 1; }
              if (resolved.title) paragraph.title = true;
              return;
            }
            case 'span': spans.push(resolveStyle(styles, 'text', attribute(tag, TEXT, 'style-name')).props); return;
            case 's': { const count = Number(attribute(tag, TEXT, 'c') ?? '1'); append(' '.repeat(Number.isInteger(count) && count > 0 ? Math.min(count, MAX_SPACES) : 1)); return; }
            case 'tab': append('\t'); return;
            case 'line-break': append('\n'); return;
            default: return;
          }
        }
        if (tag.uri === OFFICE && (tag.local === 'annotation' || tag.local === 'forms')) return skip(tag.local === 'annotation' ? 'comments' : undefined);
        if (tag.uri === TABLE && tag.local === 'table') { stats.tables += 1; return; }
        if (tag.uri === DRAW) {
          return skip(tag.local === 'frame' ? 'objects' : undefined);
        }
      },
      close(tag, depth) {
        if (skipDepth) { if (depth === skipDepth) skipDepth = 0; return; }
        if (tag.uri === OFFICE && tag.local === 'text') { inBody = false; return; }
        if (!paragraph) return;
        if (tag.uri === TEXT && tag.local === 'span') { if (spans.length > 1) spans.pop(); return; }
        if (depth === paragraphDepth && tag.uri === TEXT && (tag.local === 'p' || tag.local === 'h')) {
          paragraphs.push(paragraph); paragraph = null;
          if (paragraphs.length > MAX_PARAGRAPHS) throw new DocumentError('DOCUMENT_IMPORT_TOO_LARGE', 'The document has too many paragraphs. The original remains preserved.', 422);
        }
      },
      // ODF collapses white space inside paragraphs; <text:s/> carries extra spaces.
      text(value) { if (!skipDepth && paragraph) append(value.replace(/[ \t\r\n]+/g, ' ')); },
    });
    const meta = files.get('meta.xml');
    if (meta) {
      let inTitle = false; let value = '';
      walkXml(decode(meta), { open(tag) { inTitle = tag.uri === DC && tag.local === 'title'; }, close() { inTitle = false; }, text(text) { if (inTitle) value += text; } });
      title = value.trim() || null;
    }
  } catch (error) {
    if (error instanceof DocumentError) throw error;
    throw new DocumentError('DOCUMENT_IMPORT_INVALID', 'The OpenDocument XML could not be read. The original remains preserved.', 422);
  }
  // Frames that hold pictures are reported as images, the rest as objects.
  stats.objects = Math.max(0, stats.objects - stats.images);
  return { paragraphs, title, stats };
}
