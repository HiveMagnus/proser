import { DocumentError } from '@/documents/errors';
import { appendRun, cleanText, TextBudget, type RichParagraph, type RichStyle } from './richText';

/** What an RTF file contained that the import does not carry over. */
export interface RtfStats {
  footnotes: number;
  images: number;
  objects: number;
  tables: number;
  hiddenRuns: number;
  deletedRuns: number;
  comments: number;
  unsupportedCodepage: string | null;
}
export interface RtfDocument { paragraphs: RichParagraph[]; title: string | null; author: string | null; codepage: string; stats: RtfStats }

const MAX_GROUP_DEPTH = 512;
const MAX_PARAGRAPHS = 500_000;

// Charset numbers in a font table and the code page each selects.
const charsetCodepages = new Map<number, number>([[77, 10000], [128, 932], [129, 949], [134, 936], [136, 950], [161, 1253], [162, 1254], [163, 1258], [177, 1255], [178, 1256], [186, 1257], [204, 1251], [222, 874], [238, 1250]]);
const codepageLabels = new Map<number, string>([[437, 'ibm866'], [708, 'iso-8859-6'], [850, 'ibm866'], [866, 'ibm866'], [874, 'windows-874'], [932, 'shift_jis'], [936, 'gbk'], [949, 'euc-kr'], [950, 'big5'], [1250, 'windows-1250'], [1251, 'windows-1251'], [1252, 'windows-1252'], [1253, 'windows-1253'], [1254, 'windows-1254'], [1255, 'windows-1255'], [1256, 'windows-1256'], [1257, 'windows-1257'], [1258, 'windows-1258'], [10000, 'macintosh'], [20866, 'koi8-r'], [28591, 'iso-8859-1'], [28592, 'iso-8859-2'], [28605, 'iso-8859-15'], [65001, 'utf-8']]);

// Destinations whose text is never manuscript prose.
const skippedDestinations = new Set(['colortbl', 'pict', 'object', 'header', 'headerl', 'headerr', 'headerf', 'footer', 'footerl', 'footerr', 'footerf', 'footnote', 'annotation', 'atnid', 'atnauthor', 'atndate', 'atnref', 'xe', 'tc', 'txe', 'rxe', 'listtable', 'listoverridetable', 'revtbl', 'rsidtbl', 'generator', 'filetbl', 'pntext', 'pntxta', 'pntxtb', 'listtext', 'themedata', 'colorschememapping', 'latentstyles', 'datastore', 'xmlnstbl', 'fldinst', 'nonshppict', 'shppict', 'shp', 'shpinst', 'sp', 'bkmkstart', 'bkmkend', 'template', 'userprops', 'docvar', 'pgdsctbl', 'expandedcolortbl', 'mmathPr', 'wgrffmtfilter', 'ftnsep', 'ftnsepc', 'aftnsep', 'aftnsepc', 'pn', 'fldtype', 'formfield', 'datafield']);

type Destination = 'body' | 'skip' | 'fonttbl' | 'fonttbl-entry' | 'stylesheet' | 'stylesheet-entry' | 'info' | 'info-entry' | 'info-title' | 'info-author';
interface Group {
  destination: Destination;
  style: RichStyle;
  hidden: boolean;
  deleted: boolean;
  uc: number;
  font: number | null;
  styleIndex: number | null;
  outlineLevel: number | null;
  /** Text and settings of one style or font table entry, or one info field. */
  entry: { text: string; index: number | null; outlineLevel: number | null; charset: number | null } | null;
}

/** Read the manuscript text of an RTF file: paragraphs with bold, italic,
 * underline and strikethrough runs, and heading levels from outline levels
 * or "heading N" styles. Table cells become paragraphs. Pictures, objects,
 * footnotes, comments, hidden and deleted text are counted, not read. The
 * parser never follows links, loads objects or evaluates fields. */
export function parseRtf(bytes: Uint8Array, budget = new TextBudget()): RtfDocument {
  const source = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!/^\s*\{\\rtf/.test(source.subarray(0, 64).toString('latin1'))) throw new DocumentError('DOCUMENT_IMPORT_INVALID', 'This file is not an RTF document. The original remains preserved.', 422);
  const stats: RtfStats = { footnotes: 0, images: 0, objects: 0, tables: 0, hiddenRuns: 0, deletedRuns: 0, comments: 0, unsupportedCodepage: null };
  let codepage = 1252;
  const fontCodepages = new Map<number, number>();
  const styles = new Map<number, { name: string; outlineLevel: number | null }>();
  const paragraphs: RichParagraph[] = [];
  let runs: RichParagraph['runs'] = [];
  let title: string | null = null; let author: string | null = null;
  let group: Group = { destination: 'body', style: {}, hidden: false, deleted: false, uc: 1, font: null, styleIndex: null, outlineLevel: null, entry: null };
  const stack: Group[] = [];
  // Bytes awaiting decoding, in one growing buffer (never one object per byte).
  let pending = Buffer.alloc(4096); let pendingLength = 0;
  const reserve = (count: number) => {
    if (pendingLength + count <= pending.length) return;
    const grown = Buffer.alloc(Math.max(pending.length * 2, pendingLength + count)); pending.copy(grown, 0, 0, pendingLength); pending = grown;
  };
  const pushBytes = (bytes: Uint8Array) => { reserve(bytes.length); pending.set(bytes, pendingLength); pendingLength += bytes.length; };
  const pushByte = (value: number) => { reserve(1); pending[pendingLength++] = value; };
  let paragraphLength = { chars: 0 };
  let unicodeSkip = 0;
  let binarySkip = 0;
  let groupStart = false;
  let starred = false;

  const decoders = new Map<number, InstanceType<typeof TextDecoder>>();
  const decoder = (page: number) => {
    let value = decoders.get(page);
    if (!value) {
      const label = codepageLabels.get(page);
      try { value = new TextDecoder(label ?? 'windows-1252'); } catch { value = new TextDecoder('windows-1252'); }
      if (!label || value.encoding === 'windows-1252' && page !== 1252 && page !== 28591) stats.unsupportedCodepage ??= String(page);
      decoders.set(page, value);
    }
    return value;
  };
  const commitFont = () => {
    const entry = group.entry;
    if (entry && entry.index !== null && entry.charset !== null && charsetCodepages.has(entry.charset)) fontCodepages.set(entry.index, charsetCodepages.get(entry.charset)!);
    if (entry) { entry.index = null; entry.charset = null; }
  };
  const emit = (text: string) => {
    if (!text) return;
    switch (group.destination) {
      case 'body': break;
      case 'stylesheet-entry': case 'info-title': case 'info-author': if (group.entry!.text.length < 2000) group.entry!.text += text.slice(0, 2000); return;
      case 'fonttbl': case 'fonttbl-entry': if (text.includes(';')) commitFont(); return;
      default: return;
    }
    if (group.hidden) { stats.hiddenRuns += 1; return; }
    if (group.deleted) { stats.deletedRuns += 1; return; }
    appendRun(runs, text, group.style, budget, paragraphLength);
  };
  const flush = () => {
    if (!pendingLength) return;
    const page = group.font !== null && fontCodepages.has(group.font) ? fontCodepages.get(group.font)! : codepage;
    const raw = pending.subarray(0, pendingLength); pendingLength = 0;
    emit(decoder(page).decode(raw));
  };
  const endParagraph = () => {
    flush();
    if (group.destination !== 'body') return;
    const style = group.styleIndex !== null ? styles.get(group.styleIndex) : undefined;
    const outline = group.outlineLevel ?? style?.outlineLevel ?? null;
    const named = style?.name.match(/^heading\s*([1-9])$/i);
    const heading = outline !== null && outline >= 0 && outline < 9 ? outline + 1 : named ? Number(named[1]) : undefined;
    const paragraph: RichParagraph = { runs: runs.map((run) => ({ ...run, text: cleanText(run.text) })) };
    if (heading) paragraph.heading = heading;
    if (style && /^title$/i.test(style.name)) paragraph.title = true;
    paragraphs.push(paragraph); runs = []; paragraphLength = { chars: 0 };
    if (paragraphs.length > MAX_PARAGRAPHS) throw new DocumentError('DOCUMENT_IMPORT_TOO_LARGE', 'The RTF file has too many paragraphs. The original remains preserved.', 422);
  };
  /** The first control word of a group names its destination. */
  const classify = (word: string) => {
    if (group.destination === 'info-entry') {
      group.destination = word === 'title' ? 'info-title' : word === 'author' ? 'info-author' : 'skip';
      return;
    }
    if (group.destination !== 'body') return;
    if (word === 'pict' || word === 'shppict') stats.images += 1;
    else if (word === 'object' || word === 'shp') stats.objects += 1;
    else if (word === 'footnote') stats.footnotes += 1;
    else if (word === 'annotation') stats.comments += 1;
    if (word === 'fonttbl' || word === 'stylesheet' || word === 'info') { group.destination = word; group.entry = { text: '', index: null, outlineLevel: null, charset: null }; }
    else if (starred || skippedDestinations.has(word)) group.destination = 'skip';
  };
  const control = (word: string, param: number | null) => {
    if (groupStart) { groupStart = false; classify(word); }
    if (word === 'bin') { if (param && param > 0) binarySkip = param; return; }
    const destination = group.destination;
    if (destination === 'skip' || destination === 'info' || destination === 'info-title' || destination === 'info-author') return;
    if (destination === 'fonttbl' || destination === 'fonttbl-entry') {
      if (word === 'f') group.entry!.index = param;
      else if (word === 'fcharset') group.entry!.charset = param;
      return;
    }
    if (destination === 'stylesheet' || destination === 'stylesheet-entry') {
      if (destination === 'stylesheet-entry' && word === 's') group.entry!.index = param;
      // Character, section and table styles never name a paragraph's level.
      else if (destination === 'stylesheet-entry' && (word === 'cs' || word === 'ds' || word === 'ts' || word === 'tsrowd')) group.entry!.index = -1;
      else if (destination === 'stylesheet-entry' && word === 'outlinelevel') group.entry!.outlineLevel = param;
      return;
    }
    switch (word) {
      case 'ansicpg': if (param !== null && param > 0) codepage = param; return;
      case 'mac': codepage = 10000; return;
      case 'pc': codepage = 437; return;
      case 'pca': codepage = 850; return;
      case 'uc': if (param !== null && param >= 0 && param <= 8) group.uc = param; return;
      case 'u': if (param !== null) { emit(String.fromCharCode(param < 0 ? param + 65536 : param & 0xFFFF)); unicodeSkip = group.uc; } return;
      case 'par': case 'sect': case 'page': case 'cell': case 'row': case 'nestcell': case 'nestrow': endParagraph(); return;
      case 'line': emit('\n'); return;
      case 'tab': emit('\t'); return;
      case 'emdash': emit('\u2014'); return;
      case 'endash': emit('\u2013'); return;
      case 'emspace': case 'enspace': case 'qmspace': emit(' '); return;
      case 'bullet': emit('\u2022'); return;
      case 'lquote': emit('\u2018'); return;
      case 'rquote': emit('\u2019'); return;
      case 'ldblquote': emit('\u201C'); return;
      case 'rdblquote': emit('\u201D'); return;
      case 'trowd': stats.tables += 1; return;
      case 'pard': group.styleIndex = null; group.outlineLevel = null; return;
      case 'plain': group.style = {}; group.hidden = false; group.deleted = false; return;
      case 'b': group.style = { ...group.style, bold: param !== 0 }; return;
      case 'i': group.style = { ...group.style, italic: param !== 0 }; return;
      case 'ulnone': group.style = { ...group.style, underline: false }; return;
      case 'strike': case 'striked': group.style = { ...group.style, strikeout: param !== 0 }; return;
      case 'v': group.hidden = param !== 0; return;
      case 'deleted': group.deleted = param !== 0; return;
      case 'f': group.font = param; return;
      case 's': group.styleIndex = param; return;
      case 'outlinelevel': group.outlineLevel = param; return;
      default:
        if (/^ul(?:d|dash|dashd|dashdd|db|th|w|wave|hwave|uldbwave|thd|thdash|ldash|thldash|thdashd|thdashdd)?$/.test(word)) group.style = { ...group.style, underline: param !== 0 };
    }
  };

  let index = 0;
  const length = source.length;
  let sawRtf = false;
  while (index < length) {
    if (binarySkip) { const take = Math.min(binarySkip, length - index); index += take; binarySkip -= take; continue; }
    const byte = source[index];
    if (byte === 0x7B) { // {
      flush();
      if (stack.length >= MAX_GROUP_DEPTH) throw new DocumentError('DOCUMENT_IMPORT_INVALID', 'The RTF file nests groups too deeply. The original remains preserved.', 422);
      stack.push(group);
      const parent = group.destination;
      const destination: Destination = parent === 'fonttbl' ? 'fonttbl-entry' : parent === 'stylesheet' ? 'stylesheet-entry' : parent === 'info' ? 'info-entry' : parent === 'body' ? 'body' : 'skip';
      group = { ...group, destination, style: { ...group.style }, entry: destination === 'body' || destination === 'skip' ? null : { text: '', index: null, outlineLevel: null, charset: null } };
      groupStart = true; starred = false; unicodeSkip = 0; index += 1; continue;
    }
    if (byte === 0x7D) { // }
      flush();
      const closing = group;
      const restored = stack.pop();
      if (!restored) break;
      // A paragraph style without \s is style 0, the normal style.
      if (closing.destination === 'stylesheet-entry' && (closing.entry!.index ?? 0) >= 0) styles.set(closing.entry!.index ?? 0, { name: cleanText(closing.entry!.text.replace(/;[\s\S]*$/, '')).trim(), outlineLevel: closing.entry!.outlineLevel });
      else if (closing.destination === 'fonttbl-entry') commitFont();
      else if (closing.destination === 'info-title') title = cleanText(closing.entry!.text).trim() || null;
      else if (closing.destination === 'info-author') author = cleanText(closing.entry!.text).trim() || null;
      group = restored; groupStart = false; starred = false; unicodeSkip = 0; index += 1; continue;
    }
    if (byte === 0x5C) { // backslash
      const next = source[index + 1];
      if (next === undefined) break;
      if (next === 0x27) { // \'hh
        const hex = source.subarray(index + 2, index + 4).toString('latin1');
        const valid = /^[0-9a-fA-F]{2}$/.test(hex);
        index += valid ? 4 : 2; groupStart = false;
        if (unicodeSkip > 0) { unicodeSkip -= 1; continue; }
        if (valid) pushByte(parseInt(hex, 16));
        continue;
      }
      if (isLetter(next)) {
        let end = index + 1;
        while (end < length && end - index <= 32 && isLetter(source[end])) end += 1;
        const word = source.subarray(index + 1, end).toString('latin1');
        let paramText = '';
        if (source[end] === 0x2D || isDigit(source[end])) { const start = end; end += 1; while (end < length && end - start <= 11 && isDigit(source[end])) end += 1; paramText = source.subarray(start, end).toString('latin1'); }
        if (source[end] === 0x20) end += 1;
        index = end;
        const param = /\d/.test(paramText) ? Math.max(-2147483648, Math.min(2147483647, Number(paramText))) : null;
        if (word === 'rtf') sawRtf = true;
        if (word !== 'u' && unicodeSkip > 0) { unicodeSkip = 0; }
        flush();
        control(word, param);
        continue;
      }
      // Control symbols.
      index += 2;
      if (next === 0x2A) { if (groupStart) starred = true; continue; } // \*
      groupStart = false;
      if (unicodeSkip > 0) { unicodeSkip -= 1; continue; }
      flush();
      if (next === 0x0A || next === 0x0D) endParagraph(); // \<newline> is \par
      else if (next === 0x7E) emit('\u00A0');
      else if (next === 0x5F) emit('\u2011');
      else if (next === 0x5C || next === 0x7B || next === 0x7D) emit(String.fromCharCode(next));
      continue;
    }
    if (byte === 0x0A || byte === 0x0D) { index += 1; continue; }
    // Literal text up to the next control character.
    let end = index;
    while (end < length && source[end] !== 0x5C && source[end] !== 0x7B && source[end] !== 0x7D && source[end] !== 0x0A && source[end] !== 0x0D) end += 1;
    groupStart = false;
    let start = index;
    if (unicodeSkip > 0) { const drop = Math.min(unicodeSkip, end - start); unicodeSkip -= drop; start += drop; }
    if (end > start) pushBytes(source.subarray(start, end));
    index = end;
  }
  flush();
  if (!sawRtf) throw new DocumentError('DOCUMENT_IMPORT_INVALID', 'This file is not an RTF document. The original remains preserved.', 422);
  if (runs.length) endParagraph();
  return { paragraphs, title, author, codepage: codepageLabels.get(codepage) ?? String(codepage), stats };
}

function isLetter(value: number | undefined) { return value !== undefined && (value >= 0x41 && value <= 0x5A || value >= 0x61 && value <= 0x7A); }
function isDigit(value: number | undefined) { return value !== undefined && value >= 0x30 && value <= 0x39; }
