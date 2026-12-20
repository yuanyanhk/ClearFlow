export interface DocumentChunk {
  headerPrefix: string;
  records: string[];
  text: string;
}

export interface DocumentChunkOptions {
  maxRecordsPerChunk?: number;
  maxCharsPerChunk?: number;
}

const DEFAULT_MAX_RECORDS_PER_CHUNK = 15;
const DEFAULT_MAX_CHARS_PER_CHUNK = 3_500;
const MAX_HEADER_SCAN_LINES = 25;
const MAX_PREAMBLE_CHARS = 800;

const HEADER_KEYWORD_RE =
  /(?:日期|时间|金额|收支|交易|商户|对方|摘要|备注|类型|账户|余额|币种|date|time|amount|type|merchant|description|memo|balance|debit|credit|currency)/i;

const DATA_VALUE_HINT_RE =
  /(?:\b\d{4}[-/]\d{1,2}[-/]\d{1,2}\b|[+-]?\d+\.\d{2}(?:\b|[^\d]))/;

/**
 * Splits a CSV or plain text document into logical records while keeping
 * multi-line double-quoted CSV fields intact.
 */
export function splitLogicalDocumentRecords(content: string): string[] {
  const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);
  const records: string[] = [];
  let buffer: string[] = [];
  let inQuotes = false;

  for (const line of lines) {
    if (!inQuotes && line.trim().length === 0) {
      continue;
    }

    buffer.push(line);

    // Track quote parity across the line (escaped "" flips twice -> no net change)
    for (let i = 0; i < line.length; i += 1) {
      if (line[i] === '"') {
        inQuotes = !inQuotes;
      }
    }

    if (!inQuotes) {
      const joined = buffer.join('\n').trim();
      if (joined.length > 0) {
        records.push(joined);
      }
      buffer = [];
    }
  }

  if (buffer.length > 0) {
    const joined = buffer.join('\n').trim();
    if (joined.length > 0) {
      records.push(joined);
    }
  }

  return records;
}

function countDelimiters(line: string, delimiter: string): number {
  let count = 0;
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes && ch === delimiter) {
      count += 1;
    }
  }
  return count;
}

function detectTabularHeader(records: readonly string[]): {
  headerPrefix: string;
  dataRecords: string[];
} {
  if (records.length <= 1) {
    return { headerPrefix: '', dataRecords: [...records] };
  }

  const scanLimit = Math.min(records.length - 1, MAX_HEADER_SCAN_LINES);
  for (let i = 0; i < scanLimit; i += 1) {
    const candidate = records[i]!;
    if (candidate.includes('\n')) {
      continue;
    }
    const commaCount = countDelimiters(candidate, ',');
    const tabCount = countDelimiters(candidate, '\t');
    const hasTabularCols = commaCount >= 2 || tabCount >= 2;
    if (hasTabularCols && HEADER_KEYWORD_RE.test(candidate) && !DATA_VALUE_HINT_RE.test(candidate)) {
      const preambleLines = records.slice(0, i);
      const preambleText = preambleLines.join('\n');
      const headerPrefix =
        preambleText && preambleText.length <= MAX_PREAMBLE_CHARS
          ? `${preambleText}\n${candidate}`
          : candidate;
      return {
        headerPrefix,
        dataRecords: records.slice(i + 1),
      };
    }
  }

  // Fallback: first line looks like a header when it has matching delimiter counts with line 2
  // and does not contain date/decimal money values
  const first = records[0]!;
  const second = records[1]!;
  if (!first.includes('\n') && !DATA_VALUE_HINT_RE.test(first)) {
    const c0 = countDelimiters(first, ',');
    const c1 = countDelimiters(second, ',');
    const t0 = countDelimiters(first, '\t');
    const t1 = countDelimiters(second, '\t');
    if ((c0 >= 2 && c0 === c1) || (t0 >= 2 && t0 === t1)) {
      return {
        headerPrefix: first,
        dataRecords: records.slice(1),
      };
    }
  }

  return {
    headerPrefix: '',
    dataRecords: [...records],
  };
}

function buildChunk(headerPrefix: string, records: string[]): DocumentChunk {
  const body = records.join('\n');
  return {
    headerPrefix,
    records,
    text: headerPrefix ? `${headerPrefix}\n${body}` : body,
  };
}

export function chunkDocumentContent(
  content: string,
  options?: DocumentChunkOptions,
): DocumentChunk[] {
  const maxRecords = Math.max(1, options?.maxRecordsPerChunk ?? DEFAULT_MAX_RECORDS_PER_CHUNK);
  const maxChars = Math.max(200, options?.maxCharsPerChunk ?? DEFAULT_MAX_CHARS_PER_CHUNK);

  const allRecords = splitLogicalDocumentRecords(content);
  if (allRecords.length === 0) {
    return [];
  }

  const { headerPrefix, dataRecords } = detectTabularHeader(allRecords);
  if (dataRecords.length === 0) {
    return [buildChunk('', allRecords)];
  }

  const chunks: DocumentChunk[] = [];
  let current: string[] = [];
  let currentChars = 0;

  for (const record of dataRecords) {
    const nextChars = currentChars + record.length + (current.length > 0 ? 1 : 0);
    if (current.length > 0 && (current.length >= maxRecords || nextChars > maxChars)) {
      chunks.push(buildChunk(headerPrefix, current));
      current = [record];
      currentChars = record.length;
    } else {
      current.push(record);
      currentChars = nextChars;
    }
  }

  if (current.length > 0) {
    chunks.push(buildChunk(headerPrefix, current));
  }

  return chunks;
}

export function splitDocumentChunkInHalf(
  chunk: DocumentChunk,
): [DocumentChunk, DocumentChunk] | null {
  if (chunk.records.length <= 1) {
    return null;
  }
  const mid = Math.ceil(chunk.records.length / 2);
  return [
    buildChunk(chunk.headerPrefix, chunk.records.slice(0, mid)),
    buildChunk(chunk.headerPrefix, chunk.records.slice(mid)),
  ];
}
