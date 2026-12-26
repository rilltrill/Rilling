import type { ParsedActivity, SourceKind } from '../types';

/**
 * CONTRACT for everything under src/core/parse.
 *
 * Parsers are pure TypeScript with no DOM: they run inside a Web Worker (where `DOMParser` does not
 * exist) and under Node in the unit tests. They must never throw on malformed input from the wild;
 * a file that cannot be understood is reported through `ImportSink.skip` and the import continues.
 */

/** A user-selected file. `Blob` is available in browsers, workers and Node ≥ 18. */
export interface ImportFile {
  /** File name including extension, possibly with a path for archive members. */
  name: string;
  blob: Blob;
}

export interface ImportSkip {
  name: string;
  /** Short human-readable reason, shown to the user as-is. */
  reason: string;
}

/**
 * Something the report has to say that is not one unusable file: a limit that cut the import
 * short, a folder that was left out on purpose. Kept apart from the skipped files, so that it is
 * neither counted as one nor pushed out of the report by a long list of them.
 */
export interface ImportNote {
  /** The file or archive the note is about. */
  name: string;
  /** Shown to the user as-is. */
  text: string;
}

export interface ImportProgress {
  /** What is happening, e.g. "Reading export.zip". Shown to the user as-is. */
  label: string;
  done: number;
  /** 0 when the total is not known. */
  total: number;
}

/** Receives results while an import runs, so huge archives never have to be held in memory. */
export interface ImportSink {
  /** Called once per activity found. If it returns a promise the importer awaits it. */
  activity(parsed: ParsedActivity, source: SourceKind): void | Promise<void>;
  skip(skip: ImportSkip): void;
  /** See `ImportNote`. A sink without a place for notes gets them through `skip` (see `tell`). */
  note?(note: ImportNote): void;
  progress(progress: ImportProgress): void;
  /** Importers should poll this between files and stop quietly when it returns true. */
  cancelled?(): boolean;
}

/** Hands a note to the sink, as a line among the skipped files when it keeps no notes. */
export function tell(sink: ImportSink, note: ImportNote): void {
  if (sink.note) sink.note(note);
  else sink.skip({ name: note.name, reason: note.text });
}

/** One member of a ZIP archive, as listed in its central directory. */
export interface ZipEntry {
  /** Path inside the archive, forward slashes, as stored (not normalised for case). */
  name: string;
  compressedSize: number;
  uncompressedSize: number;
  /** True for directory entries. */
  isDirectory: boolean;
}

/**
 * Random-access ZIP reader over a Blob. It reads the central directory from the end of the file and
 * then only the byte ranges of the members asked for, so a multi-gigabyte archive can be mined for
 * a few small files without loading it.
 */
export interface ZipArchive {
  readonly entries: readonly ZipEntry[];
  /** Whole member, decompressed. Use only for members known to be small (tens of MB at most). */
  read(entry: ZipEntry): Promise<Uint8Array>;
  /**
   * Decompress a member in chunks without ever holding it whole. `onChunk` receives consecutive
   * pieces of the decompressed bytes; return `false` from it to stop early.
   */
  stream(entry: ZipEntry, onChunk: (chunk: Uint8Array) => void | boolean): Promise<void>;
}
