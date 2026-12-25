/** Matches the backend's limit for one import. */
const MAX_BYTES = 8 * 1024 * 1024;

/** The text of a CSV file, whichever encoding the spreadsheet saved it in. */
export const readCsvFile = async (file: File): Promise<string> => {
  if (/\.(xlsx?|numbers|ods)$/i.test(file.name)) {
    throw new Error('That is a spreadsheet, not a CSV. Open it and choose File, then Download or Save as, then CSV.');
  }
  if (!/\.(csv|tsv|txt)$/i.test(file.name)) throw new Error('Choose a .csv file.');
  if (file.size > MAX_BYTES) throw new Error('That file is over 8 MB. Split it and import the parts.');
  const bytes = new Uint8Array(await file.arrayBuffer());
  const text = bytes[0] === 0xff && bytes[1] === 0xfe ? new TextDecoder('utf-16le').decode(bytes) : decode(bytes);
  if (countRows(text) === 0) throw new Error('That file has no rows under its header.');
  return text;
};

const decode = (bytes: Uint8Array) => {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    // Older Excel versions save accented letters this way.
    return new TextDecoder('windows-1252').decode(bytes);
  }
};

/** Rows under the header; a line break inside quotes does not start a new one. */
export const countRows = (text: string): number =>
  Math.max(0, text.replace(/"[^"]*"/g, 'x').split(/\r\n|\r|\n/).filter((line) => /[^\s,;]/.test(line)).length - 1);
