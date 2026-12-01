import { type DragEvent, useRef, useState } from 'react';
import { type ImageStatus, isLocal, type Item } from './types';
import { useImages } from './useImages';
import { ACCEPT } from './validateFile';

const STATUS_LABEL: Record<ImageStatus, string> = {
  uploading: 'Uploading…',
  pending: 'Checking…',
  processing: 'Checking…',
  accepted: 'Accepted',
  rejected: 'Rejected',
  failed: 'Failed',
};
const BUSY: ReadonlySet<ImageStatus> = new Set<ImageStatus>(['uploading', 'pending', 'processing']);

function Dropzone({ onFiles }: { onFiles: (files: FileList) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const drop = (event: DragEvent<HTMLButtonElement>) => {
    event.preventDefault();
    setOver(false);
    if (event.dataTransfer.files.length) onFiles(event.dataTransfer.files);
  };
  return (
    <button
      type="button"
      className={`dropzone${over ? ' is-over' : ''}`}
      onClick={() => input.current?.click()}
      onDragOver={(event) => {
        event.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={drop}
    >
      <strong>Drop photos here or click to choose</strong>
      <span>JPG, PNG or HEIC · up to 15 MB each · one person per photo</span>
      <input
        ref={input}
        type="file"
        accept={ACCEPT}
        multiple
        hidden
        onChange={(event) => {
          if (event.target.files?.length) onFiles(event.target.files);
          event.target.value = '';
        }}
      />
    </button>
  );
}

function Card({ item, onRemove }: { item: Item; onRemove: (item: Item) => void }) {
  const busy = BUSY.has(item.status);
  return (
    <li className={`card is-${item.status}`}>
      <div className="thumb">
        {item.preview ? <img src={item.preview} alt={item.name} loading="lazy" /> : <span className="thumb-empty">{busy ? 'Preparing preview…' : 'No preview'}</span>}
        {busy && (
          <div className="thumb-overlay">
            <span className="spinner" aria-hidden="true" />
          </div>
        )}
      </div>
      <div className="card-body">
        <p className="name" title={item.name}>{item.name}</p>
        <p className={`pill pill-${item.status}`}>{STATUS_LABEL[item.status]}</p>
        {item.reasons.length > 0 && (
          <ul className="reasons">
            {item.reasons.map((reason) => <li key={reason.code + reason.message}>{reason.message}</li>)}
          </ul>
        )}
      </div>
      {!busy && <button type="button" className="remove" onClick={() => onRemove(item)} aria-label={`Remove ${item.name}`}>×</button>}
    </li>
  );
}

interface SectionProps {
  title: string;
  items: Item[];
  onRemove: (item: Item) => void;
  hint?: string;
  empty?: string;
}

function Section({ title, hint, items, onRemove, empty }: SectionProps) {
  return (
    <section>
      <h2>{title} <span className="count">{items.length}</span></h2>
      {hint && <p className="hint">{hint}</p>}
      {items.length ? (
        <ul className="grid">
          {items.map((item) => <Card key={isLocal(item) ? item.key : item.id} item={item} onRemove={onRemove} />)}
        </ul>
      ) : (
        <p className="empty">{empty}</p>
      )}
    </section>
  );
}

export default function App() {
  const { working, accepted, rejected, error, addFiles, remove } = useImages();
  return (
    <main>
      <header>
        <h1>Upload your photos</h1>
        <p>We check every photo so only good headshots are used.</p>
      </header>
      <Dropzone onFiles={(files) => void addFiles(files)} />
      {error && <p className="banner" role="alert">{error}</p>}
      <p className="sr-only" aria-live="polite">{working.length ? `${working.length} photos being checked` : `${accepted.length} accepted, ${rejected.length} rejected`}</p>
      {working.length > 0 && <Section title="In progress" items={working} onRemove={(item) => void remove(item)} />}
      <Section title="Accepted" items={accepted} onRemove={(item) => void remove(item)} empty="No accepted photos yet." />
      <Section title="Rejected" hint="These photos will not be used. Each one shows why." items={rejected} onRemove={(item) => void remove(item)} empty="Nothing rejected." />
    </main>
  );
}
