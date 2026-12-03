import { useEffect, useRef, useState, type FormEvent, type JSX, type KeyboardEvent } from 'react';

import type { ImageAccessibility, ImageCapability } from '@pdf-editor/pdf-engine';

import type { EditorImageAccessibilityDraft } from '../model/editor-state';

export function ImageAccessibilityDialog({
  draft,
  capability,
  onCancel,
  onConfirm,
}: Readonly<{
  draft: EditorImageAccessibilityDraft | null;
  capability: ImageCapability | null;
  onCancel(): void;
  onConfirm(accessibility: ImageAccessibility): boolean;
}>): JSX.Element | null {
  const [kind, setKind] = useState<'decorative' | 'meaningful' | null>(null);
  const [alt, setAlt] = useState('');
  const [anchorId, setAnchorId] = useState('');
  const [side, setSide] = useState<'before' | 'after'>('before');
  const [error, setError] = useState('');
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const draftId = draft?.id ?? null;

  useEffect(() => {
    if (draft === null) return;
    const initial = draft.initialAccessibility;
    setKind(initial?.kind ?? null);
    setAlt(initial?.kind === 'meaningful' ? initial.alt : '');
    setAnchorId(initial?.kind === 'meaningful' ? initial.anchorId : '');
    setSide(initial?.kind === 'meaningful' ? initial.side : 'before');
    setError('');
  }, [draftId]);
  useEffect(() => {
    if (draftId === null) return;
    const dialog = dialogRef.current;
    if (dialog === null) return;
    if (typeof dialog.showModal === 'function' && typeof dialog.close === 'function') {
      if (dialog.open) dialog.close();
      dialog.showModal();
    }
    titleRef.current?.focus();
    return () => {
      if (dialog.open && typeof dialog.close === 'function') dialog.close();
    };
  }, [draftId]);

  if (draft === null || capability?.kind !== 'tagged') return null;
  const anchors = capability.anchors;
  const hasCurrentAnchor = anchors.some(({ id }) => id === anchorId);
  const staleAnchor = kind === 'meaningful' && anchorId !== '' && !hasCurrentAnchor;
  const valid = kind === 'decorative'
    || kind === 'meaningful'
      && alt.trim().length > 0
      && hasCurrentAnchor
      && (side === 'before' || side === 'after');

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (!valid) return;
    const accessibility: ImageAccessibility = kind === 'decorative'
      ? Object.freeze({ kind: 'decorative' })
      : Object.freeze({ kind: 'meaningful', alt, anchorId, side });
    if (!onConfirm(accessibility)) {
      setError('That reading anchor is no longer available. Choose another anchor and try again.');
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDialogElement>): void => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    onCancel();
  };

  return (
    <dialog
      ref={dialogRef}
      open
      className="image-accessibility-dialog"
      aria-modal="true"
      aria-labelledby="image-accessibility-title"
      onKeyDown={handleKeyDown}
    >
      <form onSubmit={submit}>
        <h2 id="image-accessibility-title" ref={titleRef} tabIndex={-1}>
          {draft.editingImageId === null ? 'Place image' : 'Edit image accessibility'}
        </h2>
        <p>
          Choose whether readers should hear this image, and where it belongs in the reading order.
        </p>
        <fieldset className="image-purpose-options">
          <legend>Image purpose</legend>
          <label>
            <input
              type="radio"
              name="image-purpose"
              value="decorative"
              checked={kind === 'decorative'}
              onChange={() => {
                setKind('decorative');
                setError('');
              }}
            />
            Decorative image
          </label>
          <label>
            <input
              type="radio"
              name="image-purpose"
              value="meaningful"
              checked={kind === 'meaningful'}
              onChange={() => {
                setKind('meaningful');
                setError('');
              }}
            />
            Meaningful image
          </label>
        </fieldset>
        <label className="image-accessibility-field">
          Alternative text
          <input
            type="text"
            value={alt}
            disabled={kind !== 'meaningful'}
            onChange={(event) => {
              setAlt(event.currentTarget.value);
              setError('');
            }}
          />
        </label>
        <label className="image-accessibility-field">
          Reading anchor
          <select
            value={anchorId}
            disabled={kind !== 'meaningful'}
            aria-invalid={staleAnchor || undefined}
            aria-describedby={staleAnchor ? 'image-anchor-stale-message' : undefined}
            onChange={(event) => {
              setAnchorId(event.currentTarget.value);
              setError('');
            }}
          >
            <option value="">Choose a reading anchor</option>
            {anchors.map(({ id, role, label }) => (
              <option key={id} value={id}>{role}: {label}</option>
            ))}
          </select>
        </label>
        <label className="image-accessibility-field">
          Position in reading order
          <select
            value={side}
            disabled={kind !== 'meaningful'}
            onChange={(event) => {
              setSide(event.currentTarget.value as 'before' | 'after');
              setError('');
            }}
          >
            <option value="before">Before this anchor</option>
            <option value="after">After this anchor</option>
          </select>
        </label>
        {kind === 'meaningful' && anchors.length === 0 && (
          <p className="image-accessibility-help">
            There are no safe reading anchors on this page. Mark the image decorative instead.
          </p>
        )}
        {staleAnchor && (
          <p id="image-anchor-stale-message" className="image-accessibility-error" role="alert">
            That reading anchor is no longer available. Choose another anchor and try again.
          </p>
        )}
        {error !== '' && <p className="image-accessibility-error" role="alert">{error}</p>}
        <div className="dialog-actions">
          <button type="button" onClick={onCancel}>Cancel</button>
          <button type="submit" disabled={!valid}>
            {draft.editingImageId === null ? 'Add image' : 'Save accessibility'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
