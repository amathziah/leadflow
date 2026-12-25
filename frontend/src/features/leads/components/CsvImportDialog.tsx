import { useEffect, useRef, useState, type DragEvent } from 'react';
import { FileSpreadsheet, Upload, X } from 'lucide-react';
import { countRows, readCsvFile } from '@/features/leads/csvFile';

type Props = {
  value: string;
  busy: boolean;
  /** Why the last import failed. */
  error: string | null;
  onChange: (value: string) => void;
  onClose: () => void;
  onImport: () => void;
};

const CSV_HEADER = 'Company Name,Domain,Industry,Employees,Country,Role,Contact Name,Email';

export default function CsvImportDialog({ value, busy, error, onChange, onClose, onImport }: Props) {
  const fileRef = useRef<HTMLInputElement>(null);
  const chooseRef = useRef<HTMLButtonElement>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    chooseRef.current?.focus();
  }, []);

  const openFile = async (file: File | undefined) => {
    if (!file || busy) return;
    setFileError(null);
    try {
      onChange(await readCsvFile(file));
      setFileName(file.name);
    } catch (err) {
      onChange('');
      setFileName(null);
      setFileError(err instanceof Error ? err.message : 'That file could not be read.');
    }
  };
  const handleDrop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    void openFile(event.dataTransfer.files[0]);
  };
  const rows = countRows(value);
  const problem = fileError || error;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose]);

  return (
    <div className="li-modal-backdrop" onDragOver={(event) => event.preventDefault()} onDrop={(event) => event.preventDefault()} onMouseDown={(event) => event.target === event.currentTarget && !busy && onClose()}>
      <section className="li-import-dialog" role="dialog" aria-modal="true" aria-labelledby="li-import-title" aria-describedby="li-import-description">
        <header className="li-dialog-header">
          <span className="li-dialog-icon"><FileSpreadsheet size={18} /></span>
          <div><h2 id="li-import-title">Import leads</h2><p id="li-import-description">Add companies and contacts from a CSV file.</p></div>
          <button type="button" className="li-dialog-close" onClick={onClose} disabled={busy} aria-label="Close import dialog"><X size={17} /></button>
        </header>
        <div className="li-dialog-body">
          <div
            className={`li-file-drop${dragging ? ' is-over' : ''}`}
            onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
            onDragLeave={() => setDragging(false)}
            onDrop={handleDrop}
          >
            <Upload size={20} aria-hidden="true" />
            <strong>{fileName ?? 'Drop your CSV file here'}</strong>
            <span role="status">{fileName ? `${rows.toLocaleString()} row${rows === 1 ? '' : 's'} ready to import` : 'or choose it from your computer'}</span>
            <button ref={chooseRef} type="button" className="btn btn-secondary" disabled={busy} onClick={() => fileRef.current?.click()}>{fileName ? 'Choose another file' : 'Choose file'}</button>
            <input
              ref={fileRef} type="file" accept=".csv,.tsv,.txt,text/csv" hidden aria-label="CSV file"
              onChange={(event) => { void openFile(event.target.files?.[0]); event.target.value = ''; }}
            />
          </div>
          {problem && <p className="li-file-error" role="alert">{problem}</p>}
          {!fileName && (
            <details className="li-paste">
              <summary>Paste rows instead</summary>
              <textarea
                aria-label="CSV data"
                value={value}
                onChange={(event) => { setFileError(null); onChange(event.target.value); }}
                placeholder={CSV_HEADER}
                rows={7}
                spellCheck={false}
                disabled={busy}
              />
            </details>
          )}
          <p className="li-dialog-help">The first row must hold the column names: Company Name, Domain, Industry, Employees, Country, Role, Contact Name, Email. Any other columns are kept for your own rules.</p>
        </div>
        <footer className="li-dialog-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="button" className="btn btn-primary" onClick={onImport} disabled={!rows || busy}>
            <FileSpreadsheet size={15} />{busy ? 'Importing…' : 'Import and process'}
          </button>
        </footer>
      </section>
    </div>
  );
}
