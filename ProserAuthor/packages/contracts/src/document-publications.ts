// Generated from Factory documents/publication-model.ts; edit Factory and run npm run documents:sync.
import type { DocumentStyleDefinitions } from './document-styles.js';
/** Factory-owned public publication/import contracts, generated into Author. */
import type { ProserDocument } from './document-model.js';
export type DocumentPublicationFormat =
  'docx' | 'epub' | 'pdf' | 'html' | 'markdown' | 'text' | 'json';
export type DocumentPublicationMode = 'retain-review' | 'final' | 'original';
export type DocumentPublicationPreset = 'saved' | 'submission-manuscript' | 'print-book';
export interface DocumentPublicationOptions {
  format: DocumentPublicationFormat;
  mode: DocumentPublicationMode;
  preset: DocumentPublicationPreset;
}
export interface DocumentPublicationCapabilities {
  schemaVersion: 1;
  modes: string[];
  presets: string[];
  formats: Array<{
    format: string;
    mediaType: string;
    extension: string;
    available: boolean;
    reason: string | null;
    review: string;
  }>;
  nativeCommentRanges?: {
    maximum: number;
    contiguousOnly: boolean;
    headerFooterSupported: boolean;
    scope: string;
  };
  codecVersion: string;
  rendererVersion: string;
  wordAcceptance: string;
}
export interface DocumentPublicationFidelity {
  losses: string[];
  fontSubstitutions: Array<{ requested: string; actual: string }>;
  wordAcceptance: string;
}
export interface DocumentPublicationJob {
  id: string;
  sourceRevisionId: string;
  sourceHash: string;
  status: string;
  options: DocumentPublicationOptions;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  artifactId: string | null;
  downloadPath: string | null;
  reviewSidecarPath: string | null;
  fidelity?: DocumentPublicationFidelity;
}
export interface DocumentPublicationRequest {
  operationId: string;
  expectedRevisionId: string;
  options: DocumentPublicationOptions;
}
export interface DocumentImportLoss {
  code: string;
  count: number;
  message: string;
}
export interface DocumentDocxImportReport {
  schemaVersion: 1;
  format: 'docx';
  codecVersion: string;
  originalId: string;
  originalSha256: string;
  convertedSha256: string;
  strategy: string;
  chapterCount: number;
  wordCount: number;
  detected: Array<{ feature: string; count: number }>;
  losses: DocumentImportLoss[];
  externalResourcesFetched: false;
  nativeParagraphRevisionAcceptance: string;
  mapping: Array<{ chapterIndex: number; title: string; sceneCount: number }>;
}
export interface DocumentDocxImportPreview {
  id: string;
  originalId: string;
  sourceBookRevisionId: string;
  reportHash: string;
  report: DocumentDocxImportReport;
  mapping: Array<{ chapterIndex: number; title: string; sceneCount: number }>;
  styles?: DocumentStyleDefinitions;
  documents: ProserDocument[];
  headerFooterStories?: Array<{
    documentIndex: number;
    kind: 'header' | 'footer';
    document: ProserDocument;
  }>;
}
/** Manuscripts preserved byte for byte and converted through the
 * append-import pipeline (`POST import-originals/:id?format=`): single
 * Markdown or text files, RTF, OpenDocument text, zipped Scrivener projects
 * and ZIPs of several Markdown or text files. */
export type DocumentTextImportFormat =
  'markdown' | 'plain-text' | 'rtf' | 'odt' | 'scrivener' | 'manuscript-files';
export interface DocumentTextImportReport {
  schemaVersion: 1;
  /** `proser-rich-manuscript` for RTF, OpenDocument and Scrivener. */
  codec: 'proser-plain-manuscript' | 'proser-rich-manuscript';
  codecVersion: string;
  format: DocumentTextImportFormat;
  originalId: string;
  originalSha256: string;
  sourceBookRevisionId: string;
  strategy: 'append-new-identities';
  convertedSha256: string;
  title: string;
  byline: string | null;
  actCount: number;
  chapterCount: number;
  sceneCount: number;
  wordCount: number;
  codexCount: 0;
  /** The source text encoding: `utf-8`, `windows-1252`, `mixed` for several
   * files, an RTF code page such as `windows-1251`, or `rtf` for Scrivener. */
  encoding: string;
  paragraphMode: 'blank-line' | 'line' | 'mixed' | 'paragraphs';
  /** How chapters were found. Absent on single Markdown and text reports. */
  structure?: 'headings' | 'chapter-lines' | 'none' | 'binder' | 'files';
  fileNames: string[];
  losses: Array<{ code: string; message: string; count?: number; fileNames?: string[] }>;
}
export interface DocumentTextImportPreview {
  id: string;
  originalId: string;
  sourceBookRevisionId: string;
  reportHash: string;
  report: DocumentTextImportReport;
  mapping: {
    acts: Array<{
      title?: string;
      chapters: Array<{ title?: string; summary?: string; scenes: Array<{ summary?: string }> }>;
    }>;
  };
}
export interface DocumentTextImportCommitRequest {
  operationId: string;
  expectedRevisionId: string;
  expectedScopes: { structure: string; canon: string };
  consentReportHash: string;
}
export interface DocumentDocxImportCommitRequest {
  operationId: string;
  expectedRevisionId: string;
  expectedScopes: { structure: string; canon: string; layout: string };
  consentReportHash: string;
}
