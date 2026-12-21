import type { FormEvent, KeyboardEvent } from 'react';
import { LoaderCircle, Sparkles } from 'lucide-react';

type Props = {
  contact: string;
  value: string;
  submitting: boolean;
  onChange: (value: string) => void;
  onSubmit: () => void;
};

/** Where a person pastes the lead's reply; ⌘/Ctrl+Enter classifies it. */
export default function ReplyComposer({ contact, value, submitting, onChange, onSubmit }: Props) {
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onSubmit();
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      onSubmit();
    }
  };

  return (
    <form className="rp-composer" onSubmit={handleSubmit}>
      <label htmlFor="rp-reply">Log a reply from {contact}</label>
      <textarea
        id="rp-reply"
        rows={5}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={handleKeyDown}
        placeholder="Paste the reply exactly as received…"
        disabled={submitting}
      />
      <footer>
        <span>The model reads the reply, labels the intent and updates the lead and its score.</span>
        <button type="submit" className="btn btn-primary" disabled={!value.trim() || submitting}>
          {submitting ? <><LoaderCircle size={15} className="animate-spin" /> Classifying…</> : <><Sparkles size={15} /> Classify reply <kbd>⌘↵</kbd></>}
        </button>
      </footer>
    </form>
  );
}
