import * as fs from 'fs';

export interface FilterCondition {
  colIndex: number;
  operator: 'contains' | 'starts_with' | 'ends_with' | 'equals' | 'not_equals' | 'greater_than' | 'less_than' | 'greater_than_or_equal' | 'less_than_or_equal';
  value: string;
}

export function parseCsvLine(line: string, delimiter = ','): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;
  let quoteChar = '';
  
  if (line.endsWith('\r')) {
    line = line.slice(0, -1);
  }

  const quoteChars = ['"', '“', '”', '\uFFFD'];

  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    
    if (quoteChars.includes(char)) {
      if (inQuotes) {
        if (char === quoteChar || (quoteChar === '“' && char === '”') || (quoteChar === '\uFFFD' && char === '\uFFFD')) {
          if (line[i + 1] === char) {
            current += char;
            i++; // Skip next quote
          } else {
            inQuotes = !inQuotes;
            quoteChar = '';
          }
        } else {
          current += char;
        }
      } else {
        inQuotes = true;
        quoteChar = char;
      }
    } else if (char === delimiter && !inQuotes) {
      result.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  result.push(current);
  
  return result.map(val => val.replace(/\uFFFD/g, ''));
}

export function matchConditions(row: string[], conditions: FilterCondition[]): boolean {
  for (const cond of conditions) {
    const cellVal = row[cond.colIndex] || '';
    const condVal = cond.value;
    
    switch (cond.operator) {
      case 'contains':
        if (!cellVal.toLowerCase().includes(condVal.toLowerCase())) return false;
        break;
      case 'starts_with':
        if (!cellVal.toLowerCase().startsWith(condVal.toLowerCase())) return false;
        break;
      case 'ends_with':
        if (!cellVal.toLowerCase().endsWith(condVal.toLowerCase())) return false;
        break;
      case 'equals':
        if (cellVal.toLowerCase() !== condVal.toLowerCase()) return false;
        break;
      case 'not_equals':
        if (cellVal.toLowerCase() === condVal.toLowerCase()) return false;
        break;
      case 'greater_than': {
        const numCell = Number(cellVal);
        const numCond = Number(condVal);
        if (isNaN(numCell) || isNaN(numCond) || numCell <= numCond) return false;
        break;
      }
      case 'less_than': {
        const numCell = Number(cellVal);
        const numCond = Number(condVal);
        if (isNaN(numCell) || isNaN(numCond) || numCell >= numCond) return false;
        break;
      }
      case 'greater_than_or_equal': {
        const numCell = Number(cellVal);
        const numCond = Number(condVal);
        if (isNaN(numCell) || isNaN(numCond) || numCell < numCond) return false;
        break;
      }
      case 'less_than_or_equal': {
        const numCell = Number(cellVal);
        const numCond = Number(condVal);
        if (isNaN(numCell) || isNaN(numCond) || numCell > numCond) return false;
        break;
      }
    }
  }
  return true;
}

const TWO_POW_32 = 4294967296;
const SCAN_BUFFER_SIZE = 4 * 1024 * 1024;

/**
 * Compact index of row start offsets. Stores the low 32 bits of every offset in a
 * Uint32Array (4 bytes per row) and remembers the few rows where the offset crosses
 * a 4 GB boundary, so files of any size are supported.
 */
class LineIndex {
  private low = new Uint32Array(1024);
  // wraps[k] = first row whose offset is >= (k + 1) * 2^32
  private wraps: number[] = [];
  public length = 0;

  public push(offset: number): void {
    while (offset >= (this.wraps.length + 1) * TWO_POW_32) {
      this.wraps.push(this.length);
    }
    if (this.length === this.low.length) {
      const grown = new Uint32Array(this.low.length * 2);
      grown.set(this.low);
      this.low = grown;
    }
    this.low[this.length++] = offset >>> 0;
  }

  public get(row: number): number {
    const wraps = this.wraps;
    let high = 0;
    while (high < wraps.length && wraps[high] <= row) {
      high++;
    }
    return this.low[row] + high * TWO_POW_32;
  }

  /** Index of the row that contains the given byte offset. */
  public findRow(byteOffset: number): number {
    let lo = 0;
    let hi = this.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (this.get(mid) <= byteOffset) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return lo;
  }

  public trim(): void {
    if (this.low.length > this.length && this.length > 0) {
      this.low = this.low.slice(0, this.length);
    }
  }
}

/**
 * Encodings whose raw bytes can be pre-filtered without decoding. In all of them a
 * newline or an ASCII character of the query is stored as the same single byte.
 * `curlyQuotes` are the byte sequences of the “ ” characters, which parseCsvLine
 * strips, so rows containing them are always checked in full.
 */
const PREFILTER_ENCODINGS: Record<string, { kind: 'utf8' | 'single' | 'multi'; curlyQuotes: number[][] }> = {
  'utf-8': { kind: 'utf8', curlyQuotes: [[0xe2, 0x80, 0x9c], [0xe2, 0x80, 0x9d]] },
  'windows-874': { kind: 'single', curlyQuotes: [[0x93], [0x94]] },
  'windows-1252': { kind: 'single', curlyQuotes: [[0x93], [0x94]] },
  'shift-jis': { kind: 'multi', curlyQuotes: [[0x81, 0x67], [0x81, 0x68]] },
  'gb18030': { kind: 'multi', curlyQuotes: [[0xa1, 0xb0], [0xa1, 0xb1]] }
};

/** Raw bytes -> one-byte string with ASCII case folded, used on both needle and haystack. */
function foldBytes(buffer: Buffer, start: number, end: number): string {
  return buffer.toString('latin1', start, end).toLowerCase();
}

type RowDecoder = InstanceType<typeof TextDecoder>;

interface Prefilter {
  /** Folded byte patterns; a row can only match if it contains at least one of them. */
  patterns: string[];
  needleLength: number;
}

export interface EditedRow {
  id: number;
  values: string[];
}

export class CsvEngine {
  private filePath: string;
  private lineOffsets = new LineIndex();
  private singleByteEncoders = new Map<string, Map<string, number>>();
  private headers: string[] = [];
  private indexingPromise: Promise<void> | null = null;
  private isIndexingComplete = false;
  private onProgressCallback?: (rowsCount: number, isComplete: boolean) => void;
  private delimiter = ',';
  private encoding = 'utf-8';
  private hasHeaders = true;
  
  // Edit tracking
  private pendingEdits = new Map<number, string[]>();
  private editHistory: Array<{rowId: number, oldValues: string[], newValues: string[]}> = [];

  constructor(filePath: string, onProgress?: (rowsCount: number, isComplete: boolean) => void) {
    this.filePath = filePath;
    this.onProgressCallback = onProgress;
  }

  public getHeaders(): string[] {
    return this.headers;
  }

  public getTotalRows(): number {
    if (this.hasHeaders) {
      return Math.max(0, this.lineOffsets.length - 1);
    } else {
      return this.lineOffsets.length;
    }
  }

  public isComplete(): boolean {
    return this.isIndexingComplete;
  }

  public setProgressCallback(callback: (rowsCount: number, isComplete: boolean) => void) {
    this.onProgressCallback = callback;
    if (this.lineOffsets.length > 0 || this.isIndexingComplete) {
      callback(this.getTotalRows(), this.isIndexingComplete);
    }
  }

  public getEncoding(): string {
    return this.encoding;
  }

  public setEncoding(encoding: string): void {
    if (this.encoding !== encoding) {
      this.encoding = encoding;
      this.lineOffsets = new LineIndex();
      this.headers = [];
      this.indexingPromise = null;
      this.isIndexingComplete = false;
    }
  }

  public async startIndexing(): Promise<void> {
    if (this.indexingPromise) {
      return this.indexingPromise;
    }
    this.indexingPromise = this.indexFile();
    return this.indexingPromise;
  }

  private async autoDetectEncoding(fd: fs.promises.FileHandle, totalSize: number): Promise<string> {
    const bomBuffer = Buffer.alloc(4);
    await fd.read(bomBuffer, 0, 4, 0);
    
    if (bomBuffer[0] === 0xff && bomBuffer[1] === 0xfe) {
      return 'utf-16le';
    }
    if (bomBuffer[0] === 0xfe && bomBuffer[1] === 0xff) {
      return 'utf-16be';
    }
    
    const sampleSize = Math.min(16384, totalSize);
    const sampleBuffer = Buffer.alloc(sampleSize);
    await fd.read(sampleBuffer, 0, sampleSize, 0);

    let isUtf8 = true;
    let thaiByteCount = 0;
    let i = 0;

    while (i < sampleSize) {
      const b = sampleBuffer[i];
      if (b >= 161 && b <= 251) {
        thaiByteCount++;
      }

      if (b < 128) {
        i++;
        continue;
      }
      
      if ((b & 0xE0) === 0xC0) {
        if (i + 1 >= sampleSize || (sampleBuffer[i + 1] & 0xC0) !== 0x80) {
          isUtf8 = false;
          break;
        }
        i += 2;
      } else if ((b & 0xF0) === 0xE0) {
        if (i + 2 >= sampleSize || (sampleBuffer[i + 1] & 0xC0) !== 0x80 || (sampleBuffer[i + 2] & 0xC0) !== 0x80) {
          isUtf8 = false;
          break;
        }
        i += 3;
      } else if ((b & 0xF8) === 0xF0) {
        if (i + 3 >= sampleSize || (sampleBuffer[i + 1] & 0xC0) !== 0x80 || (sampleBuffer[i + 2] & 0xC0) !== 0x80 || (sampleBuffer[i + 3] & 0xC0) !== 0x80) {
          isUtf8 = false;
          break;
        }
        i += 4;
      } else {
        isUtf8 = false;
        break;
      }
    }

    if (isUtf8) {
      return 'utf-8';
    }

    if (thaiByteCount > 10) {
      return 'windows-874';
    }

    return 'windows-1252';
  }

  private detectHeaderRow(firstRow: string[]): boolean {
    for (const val of firstRow) {
      const cleanVal = val.replace(/[“”"]/g, '').trim();
      if (cleanVal === '') continue;
      
      if (!isNaN(Number(cleanVal)) && cleanVal.length > 0) {
        return false;
      }
      if (cleanVal.includes('@') && cleanVal.includes('.')) {
        return false;
      }
      if (cleanVal.startsWith('http://') || cleanVal.startsWith('https://')) {
        return false;
      }
    }
    return true;
  }

  private async indexFile(): Promise<void> {
    const fd = await fs.promises.open(this.filePath, 'r');
    const stats = await fd.stat();
    const totalSize = stats.size;

    if (totalSize === 0) {
      this.headers = [];
      this.lineOffsets = new LineIndex();
      this.lineOffsets.push(0);
      this.isIndexingComplete = true;
      this.onProgressCallback?.(0, true);
      await fd.close();
      return;
    }

    if (this.encoding === 'utf-8') {
      this.encoding = await this.autoDetectEncoding(fd, totalSize);
    }

    const initialBufferSize = Math.min(65536, totalSize);
    const initialBuffer = Buffer.alloc(initialBufferSize);
    await fd.read(initialBuffer, 0, initialBufferSize, 0);
    
    const decoder = new TextDecoder(this.encoding, { fatal: false });
    let initialText = decoder.decode(initialBuffer);
    
    if (initialText.startsWith('\uFEFF')) {
      initialText = initialText.slice(1);
    }

    const firstLineEnd = initialText.indexOf('\n');
    const firstLine = firstLineEnd === -1 ? initialText : initialText.slice(0, firstLineEnd);
    this.delimiter = this.detectDelimiter(firstLine);
    
    const parsedFirstLine = parseCsvLine(firstLine, this.delimiter);
    this.hasHeaders = this.detectHeaderRow(parsedFirstLine);

    if (this.hasHeaders) {
      this.headers = parsedFirstLine;
    } else {
      this.headers = Array.from({ length: parsedFirstLine.length }, (_, i) => `Col ${i + 1}`);
    }

    const index = new LineIndex();
    index.push(0);
    this.lineOffsets = index;
    const bufferSize = SCAN_BUFFER_SIZE;
    const buffer = Buffer.allocUnsafe(bufferSize);
    let offset = 0;
    let inQuotes = false;
    let lastReported = 0;

    const isUtf16Le = this.encoding === 'utf-16le';
    const isUtf16Be = this.encoding === 'utf-16be';

    while (offset < totalSize) {
      const bytesToRead = Math.min(bufferSize, totalSize - offset);
      const { bytesRead } = await fd.read(buffer, 0, bytesToRead, offset);
      if (bytesRead === 0) {
        break;
      }

      if (isUtf16Le) {
        for (let i = 0; i < bytesRead; i += 2) {
          const charCode = buffer[i] | (buffer[i + 1] << 8);
          if (charCode === 34) {
            inQuotes = !inQuotes;
          } else if (charCode === 10 && !inQuotes) {
            const nextLineOffset = offset + i + 2;
            if (nextLineOffset < totalSize) {
              index.push(nextLineOffset);
            }
          }
        }
      } else if (isUtf16Be) {
        for (let i = 0; i < bytesRead; i += 2) {
          const charCode = (buffer[i] << 8) | buffer[i + 1];
          if (charCode === 34) {
            inQuotes = !inQuotes;
          } else if (charCode === 10 && !inQuotes) {
            const nextLineOffset = offset + i + 2;
            if (nextLineOffset < totalSize) {
              index.push(nextLineOffset);
            }
          }
        }
      } else {
        inQuotes = this.indexChunk(buffer.subarray(0, bytesRead), offset, totalSize, inQuotes, index);
      }

      offset += bytesRead;

      if (index.length - lastReported >= 50000) {
        lastReported = index.length;
        this.onProgressCallback?.(this.getTotalRows(), false);
      }
    }

    await fd.close();
    index.trim();
    this.isIndexingComplete = true;
    this.onProgressCallback?.(this.getTotalRows(), true);
  }

  /**
   * Records the row starts of one chunk (encodings where '\n' and '"' are single bytes).
   * Stretches without quotes are skipped with native Buffer.indexOf; around quotes it
   * falls back to a short byte loop so quote-heavy files stay fast too.
   */
  private indexChunk(chunk: Buffer, chunkOffset: number, totalSize: number, inQuotes: boolean, index: LineIndex): boolean {
    const n = chunk.length;
    const slowWindow = 2048;
    let pos = 0;
    let nextNewline = -1;
    let nextQuote = -1;

    while (pos < n) {
      if (!inQuotes) {
        if (nextQuote < pos) {
          nextQuote = chunk.indexOf(34, pos);
          if (nextQuote === -1) {
            nextQuote = n;
          }
        }
        for (;;) {
          if (nextNewline < pos) {
            nextNewline = chunk.indexOf(10, pos);
            if (nextNewline === -1) {
              nextNewline = n;
            }
          }
          if (nextNewline >= nextQuote) {
            break;
          }
          pos = nextNewline + 1;
          const nextLineOffset = chunkOffset + pos;
          if (nextLineOffset < totalSize) {
            index.push(nextLineOffset);
          }
        }
        pos = nextQuote;
        if (pos >= n) {
          break;
        }
      }

      const end = Math.min(n, pos + slowWindow);
      for (; pos < end; pos++) {
        const charCode = chunk[pos];
        if (charCode === 34) {
          inQuotes = !inQuotes;
        } else if (charCode === 10 && !inQuotes) {
          const nextLineOffset = chunkOffset + pos + 1;
          if (nextLineOffset < totalSize) {
            index.push(nextLineOffset);
          }
        }
      }
    }

    return inQuotes;
  }

  private detectDelimiter(line: string): string {
    const delimiters = [',', '\t', ';', '|'];
    let bestDelimiter = ',';
    let maxCount = -1;
    for (const d of delimiters) {
      const count = line.split(d).length - 1;
      if (count > maxCount) {
        maxCount = count;
        bestDelimiter = d;
      }
    }
    return bestDelimiter;
  }

  /** Decodes the bytes of one indexed row and splits it into cells. */
  private parseRowBytes(buffer: Buffer, start: number, end: number, decoder: RowDecoder | null, isFirstRow: boolean): string[] {
    let text = decoder
      ? decoder.decode(buffer.subarray(start, end))
      : buffer.toString('utf8', start, end);
    if (isFirstRow && text.charCodeAt(0) === 0xfeff) {
      text = text.slice(1);
    }
    if (text.endsWith('\n')) {
      text = text.slice(0, -1);
    }
    return parseCsvLine(text, this.delimiter);
  }

  /** utf-8 is decoded by Buffer directly; other encodings need a TextDecoder. */
  private createRowDecoder(): RowDecoder | null {
    return this.encoding === 'utf-8' ? null : new TextDecoder(this.encoding, { fatal: false });
  }

  private rowEnd(row: number, totalSize: number): number {
    return row + 1 < this.lineOffsets.length ? this.lineOffsets.get(row + 1) : totalSize;
  }

  public async readPage(pageIndex: number, pageSize: number): Promise<EditedRow[]> {
    await this.startIndexing();

    const index = this.lineOffsets;
    const startRow = pageIndex * pageSize + (this.hasHeaders ? 1 : 0);
    if (startRow >= index.length) {
      return [];
    }

    const endRow = Math.min(startRow + pageSize, index.length);
    const startByte = index.get(startRow);

    const fd = await fs.promises.open(this.filePath, 'r');
    let buffer: Buffer;
    let bytesRead: number;
    try {
      const stats = await fd.stat();
      const finalByte = this.rowEnd(endRow - 1, stats.size);
      const lengthToRead = finalByte - startByte;
      if (lengthToRead <= 0) {
        return [];
      }
      buffer = Buffer.allocUnsafe(lengthToRead);
      ({ bytesRead } = await fd.read(buffer, 0, lengthToRead, startByte));
    } finally {
      await fd.close();
    }

    const decoder = this.createRowDecoder();
    const parsedRows: EditedRow[] = [];
    let rowId = pageIndex * pageSize;

    for (let row = startRow; row < endRow; row++, rowId++) {
      const rowStartInBuffer = index.get(row) - startByte;
      if (rowStartInBuffer >= bytesRead) {
        break;
      }
      const edited = this.pendingEdits.get(rowId);
      if (edited) {
        parsedRows.push({ id: rowId, values: edited });
        continue;
      }
      const rowEndInBuffer = row + 1 < endRow ? index.get(row + 1) - startByte : bytesRead;
      parsedRows.push({
        id: rowId,
        values: this.parseRowBytes(buffer, rowStartInBuffer, Math.min(rowEndInBuffer, bytesRead), decoder, row === 0)
      });
    }

    return parsedRows;
  }

  /** Byte value of each character in a single-byte encoding (built once per encoding). */
  private getSingleByteEncoder(): Map<string, number> {
    let encoder = this.singleByteEncoders.get(this.encoding);
    if (!encoder) {
      encoder = new Map<string, number>();
      const decoder = new TextDecoder(this.encoding, { fatal: false });
      const one = new Uint8Array(1);
      for (let b = 0; b < 256; b++) {
        one[0] = b;
        const ch = decoder.decode(one);
        if (ch.length === 1 && ch !== '�' && !encoder.has(ch)) {
          encoder.set(ch, b);
        }
      }
      this.singleByteEncoders.set(this.encoding, encoder);
    }
    return encoder;
  }

  /**
   * Builds the byte patterns used to skip rows without decoding them. `text` is a
   * string a matching row must contain (ignoring case). Only the longest stretch of
   * it that is stored byte-for-byte in the file is used: ASCII characters, plus
   * non-ASCII characters that have no upper/lower case form. Characters that the CSV
   * parser rewrites (quotes, delimiters, line breaks) end a stretch.
   * Returns null when no reliable pattern exists; the caller then checks every row.
   */
  private buildPrefilter(text: string, extraBreakChars = ''): Prefilter | null {
    const info = PREFILTER_ENCODINGS[this.encoding.toLowerCase()];
    if (!info) {
      return null;
    }

    const breakChars = this.delimiter + '"“”�\r\n' + extraBreakChars;
    const singleByte = info.kind === 'single' ? this.getSingleByteEncoder() : null;
    let best: number[] = [];
    let current: number[] = [];

    for (const ch of text) {
      let bytes: number[] | null = null;
      const code = ch.codePointAt(0)!;
      if (!breakChars.includes(ch)) {
        if (code < 128) {
          bytes = [code];
        } else if (ch.toLowerCase() === ch && ch.toUpperCase() === ch && !(code >= 0xd800 && code <= 0xdfff)) {
          if (info.kind === 'utf8') {
            bytes = Array.from(Buffer.from(ch, 'utf8'));
          } else if (singleByte && singleByte.has(ch)) {
            bytes = [singleByte.get(ch)!];
          }
        }
      }

      if (bytes) {
        current.push(...bytes);
        if (current.length > best.length) {
          best = current.slice();
        }
      } else {
        current = [];
      }
    }

    if (best.length === 0) {
      return null;
    }

    const fold = (bytes: number[]) => {
      const b = Buffer.from(bytes);
      return foldBytes(b, 0, b.length);
    };
    const patterns = [fold(best), ...info.curlyQuotes.map(fold)];
    if (info.kind === 'utf8') {
      // 'İ' and the Kelvin sign lower-case to ASCII letters, so rows containing them
      // can match an ASCII query without containing its bytes.
      const lower = text.toLowerCase();
      if (lower.includes('i')) {
        patterns.push(fold([0xc4, 0xb0]));
      }
      if (lower.includes('k')) {
        patterns.push(fold([0xe2, 0x84, 0xaa]));
      }
    }
    return { patterns, needleLength: best.length };
  }

  /**
   * Returns the rows (in file order, at most maxResults) for which `test` passes.
   * With a prefilter, only rows whose raw bytes contain one of its patterns are
   * decoded and parsed; rows with pending edits are always tested on the edited values.
   */
  private async scanRows(prefilter: Prefilter | null, test: (values: string[]) => boolean, maxResults: number): Promise<EditedRow[]> {
    const results: EditedRow[] = [];
    const index = this.lineOffsets;
    const firstDataRow = this.hasHeaders ? 1 : 0;
    if (maxResults <= 0 || index.length <= firstDataRow) {
      return results;
    }

    const fd = await fs.promises.open(this.filePath, 'r');
    try {
      const totalSize = (await fd.stat()).size;
      const decoder = this.createRowDecoder();
      const buffer = Buffer.allocUnsafe(SCAN_BUFFER_SIZE);

      const readRow = async (row: number, start: number, end: number): Promise<string[]> => {
        const rowBuffer = Buffer.allocUnsafe(end - start);
        const { bytesRead } = await fd.read(rowBuffer, 0, end - start, start);
        return this.parseRowBytes(rowBuffer, 0, bytesRead, decoder, row === 0);
      };

      if (!prefilter) {
        // Every row has to be parsed.
        let row = firstDataRow;
        while (row < index.length && results.length < maxResults) {
          const chunkStart = index.get(row);
          const { bytesRead } = await fd.read(buffer, 0, Math.min(buffer.length, totalSize - chunkStart), chunkStart);
          const chunkEnd = chunkStart + bytesRead;
          const firstRowInChunk = row;

          while (row < index.length && results.length < maxResults) {
            const start = index.get(row);
            const end = this.rowEnd(row, totalSize);
            if (end > chunkEnd) {
              break;
            }
            const rowId = row - firstDataRow;
            const values = this.pendingEdits.get(rowId)
              ?? this.parseRowBytes(buffer, start - chunkStart, end - chunkStart, decoder, row === 0);
            if (test(values)) {
              results.push({ id: rowId, values });
            }
            row++;
          }

          if (row === firstRowInChunk && results.length < maxResults) {
            // Row is larger than the scan buffer (or the file shrank): read it on its own.
            const rowId = row - firstDataRow;
            const values = this.pendingEdits.get(rowId)
              ?? await readRow(row, index.get(row), this.rowEnd(row, totalSize));
            if (test(values)) {
              results.push({ id: rowId, values });
            }
            row++;
          }
        }
        return results;
      }

      // Edited rows may match (or stop matching) regardless of the bytes on disk.
      const editedIds = Array.from(this.pendingEdits.keys()).sort((a, b) => a - b);
      let editPtr = 0;
      const flushEditsBefore = (rowId: number) => {
        while (editPtr < editedIds.length && editedIds[editPtr] < rowId && results.length < maxResults) {
          const id = editedIds[editPtr++];
          const values = this.pendingEdits.get(id)!;
          if (test(values)) {
            results.push({ id, values });
          }
        }
      };

      const patterns = prefilter.patterns;
      const overlap = Math.max(...patterns.map(p => p.length)) - 1;
      const nextHit: number[] = new Array(patterns.length);
      let filePos = index.get(firstDataRow);
      let nextRow = firstDataRow; // rows before this one are already handled

      while (filePos < totalSize && results.length < maxResults) {
        const { bytesRead } = await fd.read(buffer, 0, Math.min(buffer.length, totalSize - filePos), filePos);
        if (bytesRead === 0) {
          break;
        }
        const haystack = foldBytes(buffer, 0, bytesRead);
        nextHit.fill(-2);
        let pos = 0;
        let resumeAt = 0;

        while (pos < bytesRead && results.length < maxResults) {
          let hit = -1;
          for (let p = 0; p < patterns.length; p++) {
            if (nextHit[p] !== -1 && nextHit[p] < pos) {
              nextHit[p] = haystack.indexOf(patterns[p], pos);
            }
            if (nextHit[p] !== -1 && (hit === -1 || nextHit[p] < hit)) {
              hit = nextHit[p];
            }
          }
          if (hit === -1) {
            break;
          }

          const row = index.findRow(filePos + hit);
          const start = index.get(row);
          const end = this.rowEnd(row, totalSize);

          if (row >= nextRow) {
            const rowId = row - firstDataRow;
            flushEditsBefore(rowId);
            if (results.length >= maxResults) {
              break;
            }
            let values: string[];
            if (editPtr < editedIds.length && editedIds[editPtr] === rowId) {
              editPtr++;
              values = this.pendingEdits.get(rowId)!;
            } else if (start >= filePos && end <= filePos + bytesRead) {
              values = this.parseRowBytes(buffer, start - filePos, end - filePos, decoder, row === 0);
            } else {
              values = await readRow(row, start, end);
            }
            if (test(values)) {
              results.push({ id: rowId, values });
            }
            nextRow = row + 1;
          }

          // Continue after this row; it has been fully decided.
          resumeAt = end;
          pos = end - filePos;
        }

        const chunkEnd = filePos + bytesRead;
        const nextPos = chunkEnd >= totalSize ? totalSize : chunkEnd - overlap;
        filePos = Math.max(nextPos, resumeAt, filePos + 1);
      }

      flushEditsBefore(Infinity);
      return results;
    } finally {
      await fd.close();
    }
  }

  public async search(query: string, maxResults = 1000, columnIndices?: number[]): Promise<{ rows: EditedRow[] }> {
    await this.startIndexing();

    const lowercaseQuery = query.toLowerCase();
    const columns = columnIndices && columnIndices.length > 0 ? columnIndices : null;
    const delimiter = this.delimiter;

    // Search in specific columns or all columns
    const test = (values: string[]) => {
      const searchText = columns
        ? columns.map(i => values[i] || '').join(' ').toLowerCase()
        : values.join(delimiter).toLowerCase();
      return searchText.includes(lowercaseQuery);
    };

    // Selected columns are joined with a space, so a space in the query may span two cells.
    const prefilter = this.buildPrefilter(query, columns ? ' ' : '');
    return { rows: await this.scanRows(prefilter, test, maxResults) };
  }

  public async filter(conditions: FilterCondition[], maxResults = 1000): Promise<{ rows: EditedRow[] }> {
    await this.startIndexing();

    // A row can only pass a contains/starts/ends/equals condition if it contains the
    // condition's text, so the most selective of those texts drives the byte prefilter.
    let prefilter: Prefilter | null = null;
    for (const cond of conditions) {
      if (cond.operator === 'contains' || cond.operator === 'starts_with' || cond.operator === 'ends_with' || cond.operator === 'equals') {
        const candidate = this.buildPrefilter(cond.value);
        if (candidate && (!prefilter || candidate.needleLength > prefilter.needleLength)) {
          prefilter = candidate;
        }
      }
    }

    const rows = await this.scanRows(prefilter, values => matchConditions(values, conditions), maxResults);
    return { rows };
  }

  // Edit methods
  public async editCell(rowId: number, colIndex: number, newValue: string): Promise<{ oldValues: string[], newValues: string[] }> {
    if (rowId < 0 || rowId >= this.getTotalRows()) {
      throw new Error(`Invalid row ID: ${rowId}`);
    }
    if (colIndex < 0 || colIndex >= this.headers.length) {
      throw new Error(`Invalid column index: ${colIndex}`);
    }

    // Get current values (either from pending edits or from file)
    const currentValues = this.pendingEdits.has(rowId) 
      ? [...this.pendingEdits.get(rowId)!]
      : await this.getRowValues(rowId);

    const oldValues = [...currentValues];
    currentValues[colIndex] = newValue;
    
    // Store the edit
    this.pendingEdits.set(rowId, currentValues);
    
    // Record history for undo/redo
    this.editHistory.push({ rowId, oldValues, newValues: currentValues });
    
    return { oldValues, newValues: currentValues };
  }

  private async getRowValues(rowId: number): Promise<string[]> {
    await this.startIndexing();
    
    const adjustedRowId = rowId + (this.hasHeaders ? 1 : 0);
    if (adjustedRowId >= this.lineOffsets.length) {
      throw new Error(`Row ID out of bounds: ${rowId}`);
    }

    const startByte = this.lineOffsets.get(adjustedRowId);

    const fd = await fs.promises.open(this.filePath, 'r');
    try {
      const stats = await fd.stat();
      const lengthToRead = this.rowEnd(adjustedRowId, stats.size) - startByte;
      const buffer = Buffer.allocUnsafe(Math.max(0, lengthToRead));
      const { bytesRead } = await fd.read(buffer, 0, buffer.length, startByte);
      return this.parseRowBytes(buffer, 0, bytesRead, this.createRowDecoder(), adjustedRowId === 0);
    } finally {
      await fd.close();
    }
  }

  public hasPendingEdits(): boolean {
    return this.pendingEdits.size > 0;
  }

  public clearEdits(): void {
    this.pendingEdits.clear();
    this.editHistory = [];
  }

  public async saveEdits(): Promise<void> {
    if (this.pendingEdits.size === 0) {
      return;
    }

    // Create a temporary file and write all lines with edits
    const tempPath = this.filePath + '.tmp';
    const input = fs.createReadStream(this.filePath);
    const output = fs.createWriteStream(tempPath);
    const decoder = new TextDecoder(this.encoding, { fatal: false });
    
    let lineNumber = -1;
    let buffer = '';
    
    return new Promise((resolve, reject) => {
      input.on('data', (chunk) => {
        if (typeof chunk === 'string') {
          buffer += chunk;
        } else {
          const uint8Array = chunk instanceof Buffer ? new Uint8Array(chunk) : chunk;
          buffer += decoder.decode(uint8Array, { stream: true });
        }
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';
        
        for (const line of lines) {
          lineNumber++;
          const isHeader = lineNumber === 0 && this.hasHeaders;
          
          if (isHeader) {
            output.write(line + '\n');
          } else {
            const rowId = lineNumber - (this.hasHeaders ? 1 : 0);
            if (this.pendingEdits.has(rowId)) {
              const editedRow = this.pendingEdits.get(rowId)!;
              output.write(editedRow.join(this.delimiter) + '\n');
            } else {
              output.write(line + '\n');
            }
          }
        }
      });

      input.on('end', () => {
        if (buffer) {
          lineNumber++;
          const rowId = lineNumber - (this.hasHeaders ? 1 : 0);
          if (this.pendingEdits.has(rowId)) {
            const editedRow = this.pendingEdits.get(rowId)!;
            output.write(editedRow.join(this.delimiter));
          } else {
            output.write(buffer);
          }
        }
        output.end();
      });

      output.on('finish', async () => {
        await fs.promises.unlink(this.filePath);
        await fs.promises.rename(tempPath, this.filePath);
        this.pendingEdits.clear();
        this.editHistory = [];
        resolve();
      });

      input.on('error', reject);
      output.on('error', reject);
    });
  }

  public async saveEditsAs(destinationPath: string): Promise<void> {
    // Similar to saveEdits but writes to a different location
    const input = fs.createReadStream(this.filePath);
    const output = fs.createWriteStream(destinationPath);
    const decoder = new TextDecoder(this.encoding, { fatal: false });
    
    let lineNumber = -1;
    let buffer = '';
    
    return new Promise((resolve, reject) => {
      input.on('data', (chunk) => {
        if (typeof chunk === 'string') {
          buffer += chunk;
        } else {
          const uint8Array = chunk instanceof Buffer ? new Uint8Array(chunk) : chunk;
          buffer += decoder.decode(uint8Array, { stream: true });
        }
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';
        
        for (const line of lines) {
          lineNumber++;
          const isHeader = lineNumber === 0 && this.hasHeaders;
          
          if (isHeader) {
            output.write(line + '\n');
          } else {
            const rowId = lineNumber - (this.hasHeaders ? 1 : 0);
            if (this.pendingEdits.has(rowId)) {
              const editedRow = this.pendingEdits.get(rowId)!;
              output.write(editedRow.join(this.delimiter) + '\n');
            } else {
              output.write(line + '\n');
            }
          }
        }
      });

      input.on('end', () => {
        if (buffer) {
          lineNumber++;
          const rowId = lineNumber - (this.hasHeaders ? 1 : 0);
          if (this.pendingEdits.has(rowId)) {
            const editedRow = this.pendingEdits.get(rowId)!;
            output.write(editedRow.join(this.delimiter));
          } else {
            output.write(buffer);
          }
        }
        output.end();
      });

      output.on('finish', resolve);
      output.on('error', reject);
      input.on('error', reject);
    });
  }

  public async createBackup(backupPath: string): Promise<string> {
    const backupFile = backupPath + '.backup';
    await this.saveEditsAs(backupFile);
    return backupFile;
  }

  public undo(): { rowId: number, oldValues: string[], newValues: string[] } | null {
    if (this.editHistory.length === 0) {
      return null;
    }
    
    const lastEdit = this.editHistory.pop()!;
    this.pendingEdits.set(lastEdit.rowId, lastEdit.oldValues);
    
    return lastEdit;
  }

  public redo(): { rowId: number, oldValues: string[], newValues: string[] } | null {
    // For simplicity, we'll just return null for now
    // In a full implementation, we'd maintain separate redo history
    return null;
  }
}
